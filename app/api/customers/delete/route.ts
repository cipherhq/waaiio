import { NextResponse, type NextRequest } from 'next/server';
import { authenticateRequest } from '@/lib/api-auth';
import { logAudit } from '@/lib/audit/log';
import { logger } from '@/lib/logger';
import { scanToPayConfirmationInFlight } from '@/lib/customers/scan-to-pay-in-flight';
import * as crypto from 'crypto';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

/**
 * GDPR Article 17 — Right to Erasure
 *
 * Anonymizes (not hard-deletes) a customer's PII across all tables
 * for a specific business. Financial records are preserved for
 * accounting/legal compliance — only PII fields are nulled.
 */
export async function POST(request: NextRequest) {
  let body: Record<string, unknown>;
  try {
    body = await request.json();
  } catch {
    return NextResponse.json({ error: 'Invalid JSON body' }, { status: 400 });
  }

  // Rename business_id to businessId for authenticateRequest
  if (body.business_id && !body.businessId) {
    body.businessId = body.business_id;
  }

  const auth = await authenticateRequest(request, {
    requireBusinessOwnership: true,
    businessIdKey: 'businessId',
    body,
  });
  if (auth instanceof NextResponse) return auth;
  const { user, businessId, service } = auth;

  const customerPhone = body.customer_phone as string | undefined;
  if (!customerPhone || typeof customerPhone !== 'string') {
    return NextResponse.json({ error: 'customer_phone is required' }, { status: 400 });
  }

  // Hash the phone so we can prevent re-creation but can't reverse to PII
  const phoneHash = crypto.createHash('sha256').update(customerPhone).digest('hex').slice(0, 16);
  const anonymizedPhone = `deleted_${phoneHash}`;

  const counts: Record<string, number> = {};

  try {
    // Orders first, so a failure here leaves everything untouched and the
    // shop can simply try again. Clear the order contact fields only; totals,
    // status, items, custom_order_data and the package fields stay. Orders
    // save the phone as "+digits", so match it with and without "+".
    const barePhone = customerPhone.replace(/^\+/, '');
    const orderPhones = [barePhone, `+${barePhone}`];

    // Refuse while this customer has open orders here, before anything changes
    // (Owner 2026-12-08: "Block until orders finish"). Final order_status
    // values are 'delivered' and 'cancelled'; every other status is open.
    const { data: openOrders, error: openError } = await service
      .from('orders')
      .select('id')
      .eq('business_id', businessId)
      .in('delivery_phone', orderPhones)
      .not('status', 'in', '(delivered,cancelled)')
      .limit(1);
    if (openError) {
      logger.error('[CUSTOMER-DELETE] Open-order check failed:', openError);
      return NextResponse.json({ error: 'Internal server error' }, { status: 500 });
    }
    if (openOrders && openOrders.length > 0) {
      return NextResponse.json(
        { error: "Finish or cancel this customer's open orders first." },
        { status: 409 },
      );
    }

    // #1764 (Owner 2027-01-01, "Ask to wait"): refuse, before anything changes, while one of this
    // customer's Scan to Pay payments here is still being confirmed. Clearing its email then would
    // break the confirmation's retries. The shop tries again once it has been sent.
    // Scan to Pay stores the phone as "+digits" (pay-link route). Only formatting (spaces, dashes,
    // brackets, dots, one leading "+") is removed here; anything else can't be a stored phone, so the
    // Scan to Pay steps are skipped for it rather than stripped down to some other customer's digits.
    const s2pCandidate = customerPhone.trim().replace(/[\s\-().]/g, '').replace(/^\+/, '');
    const s2pDigits = /^\d{6,15}$/.test(s2pCandidate) ? s2pCandidate : null;
    let s2pInFlight = false;
    try {
      if (s2pDigits) s2pInFlight = await scanToPayConfirmationInFlight(service, businessId!, s2pDigits);
    } catch (inFlightError) {
      logger.error('[CUSTOMER-DELETE] Scan to Pay confirmation check failed:', inFlightError);
      return NextResponse.json({ error: 'Internal server error' }, { status: 500 });
    }
    if (s2pInFlight) {
      return NextResponse.json(
        { error: 'A payment from this customer is still being confirmed. Try again in a few minutes.' },
        { status: 409 },
      );
    }

    // Scan to Pay payments (#1764, Owner 2027-01-01 "Clear on request"): remove only the customer's
    // name, phone and email from this shop's Scan to Pay payment metadata (M722). Amounts,
    // references, status and fee records stay. It is the first write: M722 locks the payments and
    // re-checks "Ask to wait" itself, so a confirmation that starts after the check above still
    // stops the delete here, before anything has changed. It also runs before the profile's phone
    // is replaced, so after a failure the shop can still find this customer by their number and
    // retry (every step can run again). It takes the digits worked out above.
    counts.scan_to_pay_payments = 0;
    if (s2pDigits) {
      const { data: s2pCleared, error: s2pError } = await service.rpc('svc_erase_scan_to_pay_contacts', {
        p_business_id: businessId,
        p_phone: s2pDigits,
      });
      if (s2pError?.code === '55006') {
        return NextResponse.json(
          { error: 'A payment from this customer is still being confirmed. Try again in a few minutes.' },
          { status: 409 },
        );
      }
      if (s2pError) {
        logger.error('[CUSTOMER-DELETE] Clearing Scan to Pay contact details failed:', s2pError);
        return NextResponse.json({ error: 'Internal server error' }, { status: 500 });
      }
      counts.scan_to_pay_payments = typeof s2pCleared === 'number' ? s2pCleared : 0;
    }

    // Waaiio Delivery (M604): erase the drop-off text, notes and point on this
    // customer's delivery records and quotes here first. Its address guard then
    // lets the order update below clear delivery_address.
    const { error: wdError } = await service.rpc('svc_wdq_erase_customer', {
      p_business_id: businessId,
      p_phone: barePhone,
    });
    if (wdError) {
      logger.error('[CUSTOMER-DELETE] Erasing Waaiio Delivery drop-offs failed:', wdError);
      return NextResponse.json({ error: 'Internal server error' }, { status: 500 });
    }

    const { data: orderData, error: orderError } = await service
      .from('orders')
      .update({
        delivery_phone: null,
        delivery_address: null,
        pickup_address: null,
        dropoff_address: null,
        notes: null,
        // Waaiio Pay (#1757, M727): the first name shown on a table bill. M727's guard lets the
        // server clear it on a finished order only.
        table_orderer_first_name: null,
      })
      .eq('business_id', businessId)
      .in('delivery_phone', orderPhones)
      // Only final orders: one that opens after the check above is left untouched.
      .in('status', ['delivered', 'cancelled'])
      .select('id');
    if (orderError) {
      logger.error('[CUSTOMER-DELETE] Clearing order contact fields failed:', orderError);
      return NextResponse.json({ error: 'Internal server error' }, { status: 500 });
    }
    counts.orders = orderData?.length ?? 0;

    // 1. Anonymize customer_profiles
    const { data: profileData } = await service
      .from('customer_profiles')
      .update({
        name: null,
        email: null,
        phone: anonymizedPhone,
        notes: null,
        tags: null,
      })
      .eq('business_id', businessId)
      .eq('phone', customerPhone)
      .select('id');
    counts.customer_profiles = profileData?.length ?? 0;

    // 2. Anonymize bookings — keep financial data (deposit_amount, status)
    const { data: bookingData } = await service
      .from('bookings')
      .update({
        guest_name: null,
        guest_email: null,
        guest_phone: null,
      })
      .eq('business_id', businessId)
      .eq('guest_phone', customerPhone)
      .select('id');
    counts.bookings = bookingData?.length ?? 0;

    // 4. Clean chat_conversations — delete messages, anonymize name
    const { data: convData } = await service
      .from('chat_conversations')
      .select('id')
      .eq('business_id', businessId)
      .eq('customer_phone', customerPhone);

    if (convData && convData.length > 0) {
      const convIds = convData.map((c: { id: string }) => c.id);
      await service
        .from('chat_messages')
        .delete()
        .in('conversation_id', convIds);

      await service
        .from('chat_conversations')
        .update({ customer_name: null })
        .in('id', convIds);

      counts.chat_conversations = convData.length;
    } else {
      counts.chat_conversations = 0;
    }

    // 5. Deactivate bot sessions
    const { data: sessionData } = await service
      .from('bot_sessions')
      .update({ is_active: false })
      .eq('business_id', businessId)
      .eq('phone', customerPhone)
      .eq('is_active', true)
      .select('id');
    counts.bot_sessions = sessionData?.length ?? 0;

    // 6. Forget when this customer last started a chat here (M625, visit triggers): the record holds the number.
    const { data: visitStartData } = await service
      .from('bot_visit_starts')
      .delete()
      .eq('business_id', businessId)
      .eq('customer_phone', customerPhone.replace(/\D/g, ''))
      .select('business_id');
    counts.bot_visit_starts = visitStartData?.length ?? 0;

    // Audit log
    await logAudit(service, {
      businessId: businessId!,
      userId: user.id,
      action: 'delete',
      entityType: 'customer',
      changes: {
        customer_phone_hash: phoneHash,
        anonymized_records: counts,
      },
    });

    const totalAnonymized = Object.values(counts).reduce((s, n) => s + n, 0);
    logger.info(`[CUSTOMER-DELETE] Anonymized ${totalAnonymized} records for phone hash ${phoneHash} in business ${businessId}`);

    return NextResponse.json({
      success: true,
      anonymized: counts,
      total: totalAnonymized,
    });
  } catch (error) {
    logger.error('[CUSTOMER-DELETE] Error:', error);
    return NextResponse.json({ error: 'Internal server error' }, { status: 500 });
  }
}
