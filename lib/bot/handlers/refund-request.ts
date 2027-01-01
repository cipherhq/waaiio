import type { SupabaseClient } from '@supabase/supabase-js';
import type { MessageSender } from '@/lib/channels/message-sender';
import type { BotSession } from '../bot-types';
import { logger } from '@/lib/logger';
import { sanitizeFilterValue } from '@/lib/utils/sanitize';
import { COUNTRIES, formatCurrencyCode } from '@/lib/constants';
import { createNotification } from '../flows/shared/notifications';
import { notifyOwnerGeneric } from '../flows/shared/notify-owner';
import { getPoweredByHtml } from '@/lib/whitelabel';
import { esc } from '@/lib/email/templates';
import { getFlowCopy } from '../flows/flow-localization';
import { withBillingPurpose, type BillingPurpose } from '@/lib/messaging/reply-fair-use';

/** A stored amount (major units) in its own currency, with that currency's local symbol (₦5,000, $20). */
function showAmount(amount: number, currency: string): string {
  return formatCurrencyCode(amount, currency, Object.values(COUNTRIES).find(c => c.currencyCode === currency)?.currencyLocale);
}

/** What is left of a payment, to the cent: subtracting two amounts in floats can leave 15.049999999999999 for 15.05. */
function remainingToCent(amount: unknown, refunded: unknown): number {
  return Math.round((Number(amount) - (Number(refunded) || 0)) * 100) / 100;
}

/**
 * Handle the refund request flow inline (no full flow executor needed).
 * Steps:
 *   refund_select — show recent payments, wait for selection
 *   refund_reason — ask for reason, then insert request
 */
export async function handleRefundRequest(
  supabase: SupabaseClient,
  messageSender: MessageSender,
  /** M598: callers pass the purpose on to the sender (bot.service sendText, keyword-actions sendText). */
  sendText: (to: string, text: string, opts?: { billingPurpose?: BillingPurpose }) => Promise<void>,
  session: BotSession,
  from: string,
  input: string,
  lang?: string,
): Promise<void> {
  const step = session.current_step;
  // M598: every reply of the refund request is a refund message: never counted, never refused (R-X1).
  // Texts go through the caller's sendText with the purpose; buttons and lists through the tagged sender.
  const refundSender = withBillingPurpose(messageSender, 'refund');
  const refundText = (to: string, text: string) => sendText(to, text, { billingPurpose: 'refund' });

  if (step === 'refund_select') {
    await handleRefundSelect(supabase, refundSender, refundText, session, from, input, lang);
  } else if (step === 'refund_reason') {
    await handleRefundReason(supabase, refundSender, refundText, session, from, input, lang);
  }
}

/**
 * Entry point: look up recent payments and show list.
 * Called when user first triggers "refund" keyword (input is empty).
 * Also called when user selects a payment from the list.
 */
async function handleRefundSelect(
  supabase: SupabaseClient,
  messageSender: MessageSender,
  sendText: (to: string, text: string) => Promise<void>,
  session: BotSession,
  from: string,
  input: string,
  lang?: string,
): Promise<void> {
  const l = lang || 'en';
  const phoneP = from.startsWith('+') ? from : `+${from}`;
  const phoneN = from.startsWith('+') ? from.slice(1) : from;

  // If input is empty, show the list of recent payments
  if (!input) {
    // Query payments via bookings that match the customer phone
    const { data: payments } = await supabase
      .from('payments')
      .select(`
        id, amount, currency, status, refund_amount, created_at, business_id, booking_id, order_id, invoice_id, tax_allocation,
        bookings:booking_id (guest_phone, guest_name, service_id, event_id, services:service_id (name), events:event_id (name, refund_policy))
      `)
      .eq('status', 'success')
      .order('created_at', { ascending: false })
      .limit(20);

    if (!payments || payments.length === 0) {
      await sendText(from, getFlowCopy(l, 'refund.no_eligible'));
      await supabase.rpc('deactivate_session_atomic', { p_session_id: session.id });
      return;
    }

    // Filter to only payments where the booking guest_phone matches
    const eligible = payments.filter((p) => {
      const booking = p.bookings as unknown as {
        guest_phone?: string;
        guest_name?: string;
        service_id?: string;
        event_id?: string;
        services?: { name: string } | null;
        events?: { name: string; refund_policy?: string } | null;
      } | null;
      if (!booking?.guest_phone) return false;
      const bp = booking.guest_phone.replace(/\D/g, '');
      const pp = phoneP.replace(/\D/g, '');
      const pn = phoneN.replace(/\D/g, '');
      if (bp !== pp && bp !== pn) return false;

      // Skip if event has no_refund policy
      if (booking.events?.refund_policy === 'no_refund') return false;

      // Skip if already fully refunded
      const refunded = Number(p.refund_amount) || 0;
      if (refunded >= p.amount) return false;

      return true;
    }).slice(0, 5);

    if (eligible.length === 0) {
      await sendText(from, getFlowCopy(l, 'refund.no_eligible'));
      await supabase.rpc('deactivate_session_atomic', { p_session_id: session.id });
      return;
    }

    // Store eligible payment IDs in session data for validation
    const paymentMap: Record<string, { id: string; amount: number; currency: string; refundAmount: number; businessId: string; bookingId: string | null; taxed?: boolean }> = {};
    const items: { title: string; description: string; postbackText: string }[] = [];

    for (let i = 0; i < eligible.length; i++) {
      const p = eligible[i];
      const booking = p.bookings as unknown as {
        guest_name?: string;
        services?: { name: string } | null;
        events?: { name: string } | null;
      } | null;
      const serviceName = booking?.events?.name || booking?.services?.name || 'Payment';
      const refundable = remainingToCent(p.amount, p.refund_amount);
      const dateStr = new Date(p.created_at).toLocaleDateString('en-US', { month: 'short', day: 'numeric' });
      // payments.amount is in major units; shown in the payment's own currency.
      const amountDisplay = p.tax_allocation ? new Intl.NumberFormat('en',{style:'currency',currency:p.currency}).format(refundable) : showAmount(refundable, p.currency || 'NGN');

      const key = `refund_${i + 1}`;
      paymentMap[key] = {
        id: p.id,
        amount: refundable,
        currency: p.currency || 'NGN',
        refundAmount: Number(p.refund_amount) || 0,
        businessId: p.business_id,
        bookingId: p.booking_id || null,
        taxed: !!p.tax_allocation,
      };

      items.push({
        title: serviceName.slice(0, 24),
        description: `${amountDisplay} • ${dateStr}`.slice(0, 72),
        postbackText: key,
      });
    }

    // Save payment map to session (CAS 7a)
    const { data: cas7a, error: cas7aError } = await supabase.rpc('update_session_cas', {
      p_session_id: session.id,
      p_expected_version: session.version ?? 0,
      p_current_step: session.current_step,
      p_session_data: { ...session.session_data, refund_payments: paymentMap },
    });
    if (cas7aError) {
      logger.error('[REFUND_REQUEST] CAS 7a RPC error:', cas7aError.message);
      throw cas7aError;
    }
    if (!cas7a?.success) {
      if (cas7a?.reason === 'version_conflict') return;
      logger.error('[REFUND_REQUEST] CAS 7a unexpected:', cas7a?.reason);
      throw new Error(`CAS failure: ${cas7a?.reason || 'unknown'}`);
    }
    session.version = cas7a.version;

    if (items.length === 1) {
      // Use buttons for single item
      await messageSender.sendButtons({
        to: from,
        body: getFlowCopy(l, 'refund.which_payment'),
        buttons: [{ id: 'refund_1', title: items[0].title }],
      });
    } else {
      await messageSender.sendList({
        to: from,
        title: getFlowCopy(l, 'refund.title'),
        body: getFlowCopy(l, 'refund.select_body'),
        buttonLabel: getFlowCopy(l, 'refund.view_payments'),
        items,
      });
    }
    return;
  }

  // User selected a payment — validate and move to reason step
  const paymentMap = session.session_data.refund_payments as Record<string, { id: string; amount: number; currency: string; refundAmount: number; businessId: string; bookingId: string | null; taxed?: boolean }> | undefined;
  if (!paymentMap || !paymentMap[input]) {
    await sendText(from, getFlowCopy(l, 'refund.invalid_selection'));
    return;
  }

  const selected = paymentMap[input];

  // Store selected payment and move to reason step (CAS 7b — uses version from 7a)
  const { data: cas7b, error: cas7bError } = await supabase.rpc('update_session_cas', {
    p_session_id: session.id,
    p_expected_version: session.version, // from 7a's returned version
    p_current_step: 'refund_reason',
    p_session_data: {
      ...session.session_data,
      refund_selected: selected,
    },
  });
  if (cas7bError) {
    logger.error('[REFUND_REQUEST] CAS 7b RPC error:', cas7bError.message);
    throw cas7bError;
  }
  if (!cas7b?.success) {
    if (cas7b?.reason === 'version_conflict') return;
    logger.error('[REFUND_REQUEST] CAS 7b unexpected:', cas7b?.reason);
    throw new Error(`CAS failure: ${cas7b?.reason || 'unknown'}`);
  }
  session.version = cas7b.version;

  await sendText(from, getFlowCopy(l, 'refund.enter_reason'));
}

/**
 * Collect the reason and submit the refund request.
 */
async function handleRefundReason(
  supabase: SupabaseClient,
  messageSender: MessageSender,
  sendText: (to: string, text: string) => Promise<void>,
  session: BotSession,
  from: string,
  input: string,
  lang?: string,
): Promise<void> {
  const l = lang || 'en';
  if (!input || input.trim().length < 3) {
    await sendText(from, getFlowCopy(l, 'refund.reason_too_short'));
    return;
  }

  const selected = session.session_data.refund_selected as {
    id: string;
    amount: number;
    currency: string;
    refundAmount: number;
    businessId: string;
    bookingId: string | null;
    taxed?: boolean;
  } | undefined;

  if (!selected) {
    await sendText(from, getFlowCopy(l, 'refund.error'));
    await supabase.rpc('deactivate_session_atomic', { p_session_id: session.id });
    return;
  }

  const reason = input.trim().slice(0, 500);
  const phoneP = from.startsWith('+') ? from : `+${from}`;
  const phoneN = from.startsWith('+') ? from.slice(1) : from;

  // Get customer name from booking
  let customerName: string | null = null;
  if (selected.bookingId) {
    const { data: booking } = await supabase
      .from('bookings')
      .select('guest_name')
      .eq('id', selected.bookingId)
      .maybeSingle();
    customerName = booking?.guest_name || null;
  }
  if (!customerName) {
    const { data: profile } = await supabase
      .from('profiles')
      .select('first_name, last_name')
      .or(`phone.eq.${sanitizeFilterValue(phoneP)},phone.eq.${sanitizeFilterValue(phoneN)}`)
      .limit(1)
      .maybeSingle();
    if (profile?.first_name) {
      customerName = `${profile.first_name}${profile.last_name ? ' ' + profile.last_name : ''}`;
    }
  }

  // Check for duplicate request (same payment_id, still open: pending, or being refunded)
  const { data: existing } = await supabase
    .from('refund_requests')
    .select('id')
    .eq('payment_id', selected.id)
    .in('status', ['pending', 'processing'])
    .limit(1)
    .maybeSingle();

  if (existing) {
    await sendText(from, getFlowCopy(l, 'refund.already_pending'));
    await supabase.rpc('deactivate_session_atomic', { p_session_id: session.id });
    return;
  }

  if(selected.taxed){
    const {data:current,error}=await supabase.from('payments').select('amount,refund_amount,tax_allocation,currency')
      .eq('id',selected.id).eq('business_id',selected.businessId).single();
    if(error||!current?.tax_allocation){await sendText(from,getFlowCopy(l,'refund.generic_error'));return;}
    const remaining=remainingToCent(current.amount,current.refund_amount);
    if(!Number.isFinite(remaining)||remaining<=0){await sendText(from,getFlowCopy(l,'refund.no_eligible'));return;}
    // The bot requests the entire remaining payment. Partial item refunds are
    // selected by the merchant/admin in the refund form before authorization.
    selected.amount=remaining;selected.currency=current.currency;
  }
  const requestedDisplay=selected.taxed
    ? new Intl.NumberFormat('en',{style:'currency',currency:selected.currency}).format(selected.amount)
    : showAmount(selected.amount, selected.currency);

  // Insert refund request
  const { data: refundRow, error: insertError } = await supabase.from('refund_requests').insert({
    business_id: selected.businessId,
    payment_id: selected.id,
    booking_id: selected.bookingId,
    customer_phone: phoneP,
    customer_name: customerName,
    amount: selected.amount,
    reason,
    status: 'pending',
  }).select('id').single();

  if (insertError) {
    logger.error('[REFUND-REQUEST] Failed to insert refund request:', insertError);
    await sendText(from, getFlowCopy(l, 'refund.generic_error'));
    await supabase.rpc('deactivate_session_atomic', { p_session_id: session.id });
    return;
  }

  // Create notification for business owner
  await createNotification(supabase, {
    businessId: selected.businessId,
    bookingId: selected.bookingId || undefined,
    recipientPhone: phoneP,
    type: 'refund_request',
    channel: 'system',
    subject: 'New Refund Request',
    body: `${customerName || phoneP} has requested a refund of ${requestedDisplay}.`,
    metadata: { payment_id: selected.id, reason },
  });

  // Notify business owner via email/WhatsApp. White-label shops get no Powered by line.
  const { data: refundShop } = await supabase.from('businesses')
    .select('subscription_tier, is_whitelabel').eq('id', selected.businessId).maybeSingle();
  notifyOwnerGeneric({
    supabase,
    sender: messageSender,
    businessId: selected.businessId,
    subject: 'New Refund Request',
    // The name and reason are typed by the customer: escaped, so they show as text in the email.
    emailHtml: `<p><strong>${esc(customerName || phoneP)}</strong> has requested a refund of ${esc(requestedDisplay)}.</p><p><strong>Reason:</strong> ${esc(reason)}</p><p>Review this request in your dashboard.</p>${getPoweredByHtml(refundShop?.subscription_tier, refundShop?.is_whitelabel)}`,
    whatsappText: `💰 *New Refund Request*\n\nFrom: ${customerName || phoneP}\nAmount: ${requestedDisplay}\nReason: ${reason}\n\nReview in your dashboard.`,
    // #1193 F12 item 10: paid template alert, sent only if the owner switched refund requests on.
    whatsappAlert: { kind: 'refund_request', eventKey: `refund:${refundRow?.id ?? selected.id}`, title: 'New refund request',
      reference: customerName || 'A customer', detail: `Refund of ${requestedDisplay} requested. Review it in your dashboard.` },
  }).catch(err => logger.error('[REFUND-REQUEST] Failed to notify owner:', err));

  // Confirm to customer
  await sendText(from, getFlowCopy(l, 'refund.submitted'));

  // Deactivate session
  await supabase.rpc('deactivate_session_atomic', { p_session_id: session.id });
}
