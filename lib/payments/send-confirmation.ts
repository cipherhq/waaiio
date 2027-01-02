import { buildReceiptTax, type ReceiptTaxSource } from '@/lib/tax/receipt';
import { hasMerchantNotificationIntent } from '@/lib/merchant-notifications/compatibility';
import type { SupabaseClient } from '@supabase/supabase-js';
import * as Sentry from '@sentry/nextjs';
import { formatCurrency, type CountryCode } from '@/lib/constants';
import { logger } from '@/lib/logger';
import { reportFailure } from '@/lib/observability/report-failure';
import { safeLogErrorContext } from '@/lib/errors';
import { stripPlus } from '@/lib/utils/phone';
import { getCustomerName } from '@/lib/bot/flows/shared/user';
import { tableOfferLines } from '@/lib/bot/flows/shared/table-offer';
import type { TablePackage } from '@/lib/bot/flows/table-reservation.flow';
import { getCalendarLinksText } from '@/lib/calendar/generate-links';
import { sanitizeFilterValue } from '@/lib/utils/sanitize';
import type { ResolvedChannel } from '@/lib/channels/channel-resolver';
import { getEntityBalance } from '@/lib/payments/entity-balance';
import { loadInvoiceLineItems, loadTicketLine, ORDER_ITEMS_SELECT, toOrderLineItems } from '@/lib/receipts/line-items';
import type { ReceiptLineItem } from '@/lib/pdf/receipt-generator';
import { resolveProactiveLocalization } from '@/lib/payments/proactive-localization';
import { getFlowCopy } from '@/lib/bot/flows/flow-localization';
import { awaitWhatsAppDelivery, CONFIRMATION_DELIVERY_BUDGET_MS, DeliveryWaitBudget, trackMediaDeliveries } from '@/lib/channels/delivery-wait';

/** Log a non-fatal error with safe structured metadata. */
function logSafeError(prefix: string, label: string, error: unknown): void {
  logger.withContext({ op: `send-confirmation.${label}`, ...safeLogErrorContext(error) })
    .error(`${prefix} ${label.replace(/-/g, ' ')} error`);
  reportFailure(error, { area: 'payment_success', op: `send_confirmation.${label}` });
}

// ── Centralized lifecycle RPC helpers ──
// Every helper inspects both { data, error } and validates the semantic result.

type LifecycleResult = { ok: boolean; reason?: string };

async function renewConfirmationClaim(
  supabase: SupabaseClient, paymentId: string, claimToken: string, logPrefix: string,
): Promise<LifecycleResult> {
  const { data, error } = await supabase.rpc('renew_payment_confirmation_claim', {
    p_payment_id: paymentId, p_claim_token: claimToken,
  });
  if (error) {
    logSafeError(logPrefix, 'renew-rpc', error);
    Sentry.captureException(error, { tags: { component: 'send-confirmation', operation: 'renew' } });
    return { ok: false, reason: 'rpc_error' };
  }
  if (!data?.renewed) {
    return { ok: false, reason: data?.reason || 'unknown' };
  }
  return { ok: true };
}

async function releaseConfirmationClaim(
  supabase: SupabaseClient, paymentId: string, claimToken: string, logPrefix: string,
): Promise<LifecycleResult> {
  const { data, error } = await supabase.rpc('release_payment_confirmation', {
    p_payment_id: paymentId, p_claim_token: claimToken,
  });
  if (error) {
    logSafeError(logPrefix, 'release-rpc', error);
    return { ok: false, reason: 'rpc_error' };
  }
  if (!data?.released) {
    return { ok: false, reason: data?.reason || 'unknown' };
  }
  logger.info(`${logPrefix} Confirmation claim released for retry`);
  return { ok: true };
}

async function leftNumberReceiptState(supabase: SupabaseClient, paymentId: string) {
  const { leftReceiptState } = await import('@/lib/channels/own-number-receipt');
  return leftReceiptState(supabase, paymentId);
}

/**
 * r5 §6.1 (S6a, review B BC2(c)): a receipt that can no longer go out on the shop's left own number. The shop
 * owner and Waaiio are told once, then the confirmation ends as not_deliverable (claim-fenced, never marked
 * sent), so reconciliation stops retrying it. If telling failed and tries remain, the claim is released and
 * the next run tries again; after the last try the payment ends anyway.
 */
async function endLeftNumberReceipt(
  supabase: SupabaseClient,
  r: { paymentId: string; businessId: string; claimToken: string; logPrefix: string; customer: string; amount: string; reference: string },
): Promise<ConfirmationResult> {
  const renewed = await renewConfirmationClaim(supabase, r.paymentId, r.claimToken, r.logPrefix);
  if (!renewed.ok) return { status: 'processing', retryable: true };
  const { tellReceiptNotSent } = await import('@/lib/channels/own-number-receipt');
  const told = await tellReceiptNotSent(supabase, { paymentId: r.paymentId, businessId: r.businessId, customer: r.customer, amount: r.amount, reference: r.reference });
  if (told === 'retry') {
    await releaseConfirmationClaim(supabase, r.paymentId, r.claimToken, r.logPrefix);
    return { status: 'retryable_failed', retryable: true, reason: 'left_number_alert_pending' };
  }
  // Telling may have taken a while: the claim lasts 5 minutes.
  const again = await renewConfirmationClaim(supabase, r.paymentId, r.claimToken, r.logPrefix);
  if (!again.ok) return { status: 'processing', retryable: true };
  const { data, error } = await supabase.rpc('terminate_payment_confirmation', {
    p_payment_id: r.paymentId, p_claim_token: r.claimToken, p_terminal_reason: 'not_deliverable',
  });
  if (error || !data) {
    logger.error(`${r.logPrefix} terminate_payment_confirmation RPC failed`, error);
    return { status: 'retryable_failed', retryable: true, reason: 'termination_rpc_failed' };
  }
  if (data.terminated === true || data.already_terminated === true) {
    logger.warn(`${r.logPrefix} Receipt not sent: the shop's left WhatsApp number cannot carry it`);
    return { status: 'not_deliverable', retryable: false, reason: 'left_number_receipt_not_sent' };
  }
  return { status: 'retryable_failed', retryable: true, reason: data.reason || 'termination_unexpected' };
}

async function finalizeConfirmationClaim(
  supabase: SupabaseClient, paymentId: string, claimToken: string, logPrefix: string,
): Promise<LifecycleResult> {
  // First attempt
  let { data, error } = await supabase.rpc('finalize_payment_confirmation', {
    p_payment_id: paymentId, p_claim_token: claimToken,
  });

  // Retry once on RPC/db error (idempotent operation)
  if (error) {
    logSafeError(logPrefix, 'finalize-rpc-attempt1', error);
    const retry = await supabase.rpc('finalize_payment_confirmation', {
      p_payment_id: paymentId, p_claim_token: claimToken,
    });
    data = retry.data;
    error = retry.error;
  }

  if (error) {
    logSafeError(logPrefix, 'finalize-rpc-attempt2', error);
    Sentry.captureException(error, { tags: { component: 'send-confirmation', operation: 'finalize' } });
    // Leave claim in place — do NOT release after sends occurred.
    // Stale recovery or reconciliation will handle.
    return { ok: false, reason: 'rpc_error' };
  }
  if (data?.finalized) {
    if (data.already_finalized) {
      logger.info(`${logPrefix} Confirmation already finalized`);
    } else {
      logger.info(`${logPrefix} Confirmation finalized`);
    }
    return { ok: true };
  }
  // token_mismatch or unexpected state — claim may belong to another worker
  logger.warn(`${logPrefix} Finalization not confirmed: ${data?.reason || 'unknown'}`);
  return { ok: false, reason: data?.reason || 'unknown' };
}

interface PaymentForConfirmation {
  id: string;
  amount: number;
  booking_id: string | null;
  invoice_id: string | null;
  campaign_id: string | null;
  reservation_id?: string | null;
  order_id?: string | null;
  payment_authority_version?: number | null;
}

/** Explicit result from sendProactiveConfirmation for callers that need to distinguish outcomes. */
export type ConfirmationResult =
  | { status: 'completed' }
  | { status: 'already_completed' }
  | { status: 'processing'; retryable: true }
  | { status: 'retryable_failed'; retryable: true; reason: string }
  | { status: 'not_deliverable'; retryable: false; reason: string };

/**
 * Send proactive WhatsApp confirmation after a successful payment.
 * Shared across all 5 gateway webhooks + payment-success page.
 *
 * Handles:
 * 1. Find customer phone + business info from booking/invoice/order
 * 2. Resolve the WhatsApp channel (prefer inbound channel from session)
 * 3. Send confirmation message with emojis
 * 4. Run post-completion (loyalty, feedback, referral)
 * 5. Send tickets for ticketing bookings
 * 6. Reset session to select_capability (keep user with business)
 */
export async function sendProactiveConfirmation(
  supabase: SupabaseClient,
  payment: PaymentForConfirmation,
  logPrefixOrOpts: string | { logPrefix?: string; exactEntityFamily?: boolean; titanDva?: boolean; skipOwnerAlerts?: boolean } = '[WEBHOOK]',
): Promise<ConfirmationResult> {
  const logPrefix = typeof logPrefixOrOpts === 'string' ? logPrefixOrOpts : (logPrefixOrOpts.logPrefix ?? '[WEBHOOK]');
  // When true, this payment is linked to a booking/order/reservation family whose session
  // lifecycle is owned by Stage 2.5 exact-origin terminalization. Stage 3 must NOT run the
  // broad business+phone heuristic for these families — even for legacy_null origins.
  // Only invoice/campaign families (exactEntityFamily=false) retain the broad heuristic.
  const exactEntityFamily = typeof logPrefixOrOpts === 'object' ? (logPrefixOrOpts.exactEntityFamily ?? false) : false;
  // #1813 (Owner 2027-01-02): a bank transfer the shop itself just confirmed or approved on Pending
  // Transfers gets everything a card payer gets, but no owner "payment received" alert (in-app,
  // WhatsApp, email): the owner just pressed Confirm. Only confirmDirectTicketPayment sets this.
  const skipOwnerAlerts = typeof logPrefixOrOpts === 'object' ? (logPrefixOrOpts.skipOwnerAlerts ?? false) : false;
  // ── Atomic claim: only one concurrent caller wins processing rights ──
  const { data: claim, error: claimError } = await supabase.rpc('claim_payment_confirmation', {
    p_payment_id: payment.id,
  });

  if (claimError) {
    logSafeError(logPrefix, 'claim-rpc', claimError);
    Sentry.captureException(claimError, { tags: { component: 'send-confirmation', operation: 'claim' } });
    return { status: 'retryable_failed', retryable: true, reason: 'claim_rpc_error' };
  }

  if (!claim?.claimed) {
    if (claim?.reason === 'already_terminated' &&
        claim.terminal_reason === 'event_cancelled_followup_recorded') {
      return { status: 'not_deliverable', retryable: false, reason: 'event_cancelled_followup_recorded' };
    }
    if (claim?.already_completed) {
      logger.info(`${logPrefix} Confirmation already sent for payment ${payment.id} — skipping`);
      try {
        const { resumePaidTransactionFollowup } = await import('@/lib/payments/transaction-followup');
        await resumePaidTransactionFollowup(supabase, payment.id);
      } catch (followupError) { logSafeError(logPrefix, 'transaction-followup', followupError); }
      return { status: 'already_completed' };
    }
    logger.info(`${logPrefix} Confirmation claim not granted for payment ${payment.id}: ${claim?.reason || 'unknown'}`);
    return { status: 'processing', retryable: true };
  }

  const claimToken = claim.claim_token as string;
  if (!claimToken || !claim.payment_id) {
    logger.error(`${logPrefix} Claim succeeded but returned incomplete data for payment ${payment.id}`);
    return { status: 'retryable_failed', retryable: true, reason: 'claim_incomplete_data' };
  }

  // Use the claim's authoritative payment data (includes payment_authority_version for Phase-A detection)
  payment = {
    id: claim.payment_id,
    amount: claim.amount,
    booking_id: claim.booking_id || null,
    invoice_id: claim.invoice_id || null,
    campaign_id: claim.campaign_id || null,
    reservation_id: claim.reservation_id || null,
    order_id: claim.order_id || null,
    payment_authority_version: claim.payment_authority_version ?? null,
  };

  // Track whether any external sends have occurred (affects release safety)
  // Conservative: set BEFORE attempting any external/non-idempotent operation.
  // Once true, never returns to false. Prevents claim release after indeterminate sends.
  let sideEffectsMayHaveOccurred = false;

  try {
  // ── Post-claim processing: any failure releases the claim for retry ──

  let customerPhone: string | null = null;
  let customerEmail: string | null = null;
  let donationReceiptEmailAddress: string | null = null;
  let businessId: string | null = null;
  let businessName = 'Business';
  let serviceName = 'Payment';
  let referenceCode = '';
  let countryCode: CountryCode = 'US';
  // Read authoritative payment identity: currency + campaign_id for canonical context validation
  let paymentCurrencyCode: string | undefined;
  let canonicalPaymentCampaignId: string | null = null;
  try {
    const { data: payRow } = await supabase.from('payments').select('currency, campaign_id').eq('id', payment.id).maybeSingle();
    paymentCurrencyCode = payRow?.currency || undefined;
    canonicalPaymentCampaignId = payRow?.campaign_id || null;
  } catch { /* non-blocking — campaign_id fallback is payment.campaign_id from claim */ }
  let bookingDate: string | undefined;
  let bookingTime: string | undefined;
  let bookingAddress: string | undefined;
  let bookingDuration: number | undefined;
  let balanceRemaining = 0;
  let bookingFlowType: string | undefined;
  let bookingServiceType: string | undefined;
  // #889: receipt-only details. Never used for the CRM/loyalty name or for any amount charged.
  let receiptBuyerName: string | null = null;
  let receiptItems: ReceiptLineItem[] = [];
  let receiptTotalDue: number | undefined;
  let receiptBalanceDue: number | undefined;
  // M557: a table booking names its package and minimum spend (empty for other bookings).
  let tableOfferText: string[] = [];
  // #1760 S16a: a Scan to Pay payment (payment link, no entity, no payer profile). Its shop is the
  // payment row's own business; its only customer message is the email receipt, when one was typed.
  let scanToPay = false;
  let scanToPayEmail: string | null = null;
  let scanToPayLogoUrl: string | undefined;

  // ── 1. Resolve customer + business from booking ──
  if (payment.booking_id) {
    const { data: booking, error: bookingError } = await supabase
      .from('bookings')
      .select('guest_phone, guest_email, guest_name, quantity, event_id, reference_code, business_id, date, time, flow_type, total_amount, deposit_amount, metadata, businesses(name, country_code, address, payment_gateway), services(name, duration_minutes, service_type)')
      .eq('id', payment.booking_id)
      .single();

    if (bookingError) {
      logSafeError(logPrefix, 'booking-lookup', bookingError);
    }

    if (booking) {
      customerPhone = booking.guest_phone;
      customerEmail = booking.guest_email || null;
      businessId = booking.business_id;
      referenceCode = booking.reference_code || '';
      const biz = booking.businesses as unknown as { name: string; country_code?: string; address?: string; payment_gateway?: string } | null;
      const svc = booking.services as unknown as { name: string; duration_minutes?: number; service_type?: string } | null;
      bookingFlowType = booking.flow_type || undefined;
      // M481: resolve a cancelled ticket event before success-only messaging.
      // This RPC checks authoritative booking/event state and is a no-op for other payments.
      if (bookingFlowType === 'ticketing') {
        const { data: cancellation, error: cancellationError } = await supabase.rpc(
          'terminate_cancelled_event_confirmation',
          { p_payment_id: payment.id, p_claim_token: claimToken },
        );
        if (cancellationError || !cancellation) {
          await releaseConfirmationClaim(supabase, payment.id, claimToken, logPrefix);
          return { status: 'retryable_failed', retryable: true, reason: 'event_cancellation_resolution_failed' };
        }
        if (cancellation.terminated === true) {
          return { status: 'not_deliverable', retryable: false, reason: 'event_cancelled_followup_recorded' };
        }
        if (cancellation.reason !== 'not_cancelled') {
          await releaseConfirmationClaim(supabase, payment.id, claimToken, logPrefix);
          return { status: 'retryable_failed', retryable: true, reason: cancellation.reason || 'event_cancellation_resolution_failed' };
        }
      }


      bookingServiceType = svc?.service_type || undefined;
      const offer = (booking.metadata as { table_offer?: { payment_mode?: string; minimum_spend?: number | null; package?: TablePackage | null } } | null)?.table_offer;
      if (bookingFlowType === 'table_reservation' && offer) {
        const pkg = offer.package ?? null;
        tableOfferText = tableOfferLines({
          packages: pkg ? [pkg] : [],
          minimumSpend: typeof offer.minimum_spend === 'number' ? offer.minimum_spend : null,
          paymentMode: offer.payment_mode === 'full' ? 'full' : 'deposit',
          deposit: Number(booking.deposit_amount || 0),
          hasOffer: true,
          selectedPackage: pkg,
        }, ((biz?.country_code || countryCode) as CountryCode));
      }
      if (biz?.name) businessName = biz.name;
      if (biz?.country_code) countryCode = biz.country_code as CountryCode;
      if (svc?.name) serviceName = svc.name;
      receiptBuyerName = booking.guest_name || null;
      if (bookingFlowType === 'ticketing') {
        // #889: ticket bookings have no service; name the event and list the tickets.
        const ticket = await loadTicketLine(supabase, { id: payment.booking_id, event_id: booking.event_id, quantity: booking.quantity, total_amount: booking.total_amount });
        if (ticket.eventName) serviceName = ticket.eventName;
        receiptItems = ticket.items;
      }
      if (booking.date && booking.time && booking.flow_type !== 'ordering') {
        bookingDate = booking.date;
        bookingTime = booking.time;
        bookingAddress = biz?.address || undefined;
        bookingDuration = svc?.duration_minutes || undefined;
      }
      // #381: Outstanding balance is based on actual successful payment
      // history, not configured deposit_amount. This prevents a successful
      // balance payment from spawning another balance link.
      const total = Number(booking.total_amount || 0);
      if (total > 0) {
        const balance = await getEntityBalance(supabase, {
          bookingId: payment.booking_id!,
          totalAmount: total,
        });
        if (balance && balance.balanceDue > 0) {
          balanceRemaining = balance.balanceDue;
          receiptTotalDue = total;
          receiptBalanceDue = balance.balanceDue;
        }
      }
    }
  }

  // ── 1b. Try reservation ──
  if (!customerPhone && payment.reservation_id) {
    const { data: reservation } = await supabase
      .from('reservations')
      .select('guest_phone, reference_code, business_id, guest_name, check_in, check_out, total_amount, deposit_amount, businesses:business_id(name, country_code, payment_gateway)')
      .eq('id', payment.reservation_id)
      .single();

    if (reservation) {
      customerPhone = reservation.guest_phone;
      businessId = reservation.business_id;
      referenceCode = reservation.reference_code || '';
      receiptBuyerName = reservation.guest_name || null;
      const biz = reservation.businesses as unknown as { name: string; country_code?: string; payment_gateway?: string } | null;
      if (biz?.name) businessName = biz.name;
      if (biz?.country_code) countryCode = biz.country_code as CountryCode;
      const checkIn = new Date(reservation.check_in + 'T00:00').toLocaleDateString('en-US', { day: 'numeric', month: 'short' });
      const checkOut = new Date(reservation.check_out + 'T00:00').toLocaleDateString('en-US', { day: 'numeric', month: 'short' });
      serviceName = `Reservation ${checkIn} - ${checkOut}`;
      // #381: Same canonical payment-history balance authority for reservations.
      const total = Number(reservation.total_amount || 0);
      if (total > 0) {
        const balance = await getEntityBalance(supabase, {
          reservationId: payment.reservation_id!,
          totalAmount: total,
        });
        if (balance && balance.balanceDue > 0) {
          balanceRemaining = balance.balanceDue;
          receiptTotalDue = total;
          receiptBalanceDue = balance.balanceDue;
        }
      }
    }
  }

  // ── 2. Try invoice ──
  if (!customerPhone && payment.invoice_id) {
    const { data: invoice } = await supabase
      .from('invoices')
      // #889: invoices have no description column (it is on invoice_items); selecting it failed the whole lookup.
      .select('customer_phone, customer_name, reference_code, business_id, businesses:business_id(name, country_code)')
      .eq('id', payment.invoice_id)
      .single();

    if (invoice) {
      customerPhone = invoice.customer_phone;
      businessId = invoice.business_id;
      referenceCode = invoice.reference_code || '';
      const biz = invoice.businesses as unknown as { name: string; country_code?: string } | null;
      if (biz?.name) businessName = biz.name;
      if (biz?.country_code) countryCode = biz.country_code as CountryCode;
      serviceName = `Invoice ${referenceCode}`;
      receiptBuyerName = invoice.customer_name || null;
      receiptItems = await loadInvoiceLineItems(supabase, payment.invoice_id);
    }
  }

  // ── 2b. Try campaign donation ──
  // Authoritative identity binding: donation must match both payment_id AND campaign_id
  // from the canonical payment read, with status='success'. On ANY failure in this branch
  // (error, missing, inconsistent), release claim and return retryable — no fallthrough
  // to order/profile fallback after entering the campaign path.
  if (!customerPhone && payment.campaign_id) {
    // Use canonical payment-read campaign_id when available; fall back to claim's
    const effectiveCampaignId = canonicalPaymentCampaignId || payment.campaign_id;

    const { data: donation, error: donationError } = await supabase
      .from('campaign_donations')
      .select('donor_phone, donor_name, reference_code, business_id, campaign_id, campaigns(title, business_id, businesses(name, country_code))')
      .eq('payment_id', payment.id)
      .eq('campaign_id', effectiveCampaignId)
      .eq('status', 'success')
      .maybeSingle();

    if (donationError) {
      logSafeError(logPrefix, 'campaign-donation-lookup', donationError);
      await releaseConfirmationClaim(supabase, payment.id, claimToken, logPrefix);
      return { status: 'retryable_failed', retryable: true, reason: 'campaign_donation_lookup_error' };
    }

    if (!donation) {
      logger.warn(`${logPrefix} No matching campaign donation for payment=${payment.id} campaign=${effectiveCampaignId}`);
      await releaseConfirmationClaim(supabase, payment.id, claimToken, logPrefix);
      return { status: 'retryable_failed', retryable: true, reason: 'campaign_donation_not_found' };
    }

    // Validate canonical context: joined campaign must exist and its business_id
    // must match the donation's own business_id
    const campaign = donation.campaigns as unknown as { title: string; business_id: string; businesses: { name: string; country_code?: string } | null } | null;
    const campaignBizId = campaign?.business_id;

    if (!campaign || !campaignBizId) {
      logger.warn(`${logPrefix} Campaign join missing for donation payment=${payment.id}`);
      await releaseConfirmationClaim(supabase, payment.id, claimToken, logPrefix);
      return { status: 'retryable_failed', retryable: true, reason: 'campaign_context_missing' };
    }

    if (campaignBizId !== donation.business_id) {
      logger.warn(`${logPrefix} Campaign/donation business_id mismatch — campaign=${campaignBizId} donation=${donation.business_id}`);
      await releaseConfirmationClaim(supabase, payment.id, claimToken, logPrefix);
      return { status: 'retryable_failed', retryable: true, reason: 'campaign_business_mismatch' };
    }

    if (!donation.donor_phone) {
      logger.warn(`${logPrefix} Donation has no donor_phone for payment=${payment.id}`);
      await releaseConfirmationClaim(supabase, payment.id, claimToken, logPrefix);
      return { status: 'retryable_failed', retryable: true, reason: 'campaign_donor_phone_missing' };
    }

    customerPhone = donation.donor_phone;
    businessId = donation.business_id;
    referenceCode = donation.reference_code || '';
    if (campaign.businesses?.name) businessName = campaign.businesses.name;
    if (campaign.businesses?.country_code) countryCode = campaign.businesses.country_code as CountryCode;
    serviceName = campaign.title || 'Campaign Donation';
    receiptBuyerName = donation.donor_name || null;
  }

  // ── 3. Fallback: orders via payment metadata ──
  if (!customerPhone) {
    const { data: paymentFull } = await supabase
      .from('payments')
      .select('user_id, metadata')
      .eq('id', payment.id)
      .single();

    const meta = (paymentFull?.metadata || {}) as Record<string, unknown>;
    // M394/Phase 2D: canonical order identity — real payment.order_id first, metadata fallback for legacy
    const canonicalOrderId = payment.order_id || (meta.order_id as string) || null;
    if (canonicalOrderId) {
      const { data: order } = await supabase
        .from('orders')
        .select(`delivery_phone, reference_code, business_id, total_amount, businesses(name, country_code), ${ORDER_ITEMS_SELECT}`)
        .eq('id', canonicalOrderId)
        .maybeSingle();
      if (order) {
        customerPhone = order.delivery_phone;
        businessId = order.business_id;
        referenceCode = order.reference_code || '';
        const biz = order.businesses as unknown as { name: string; country_code?: string } | null;
        if (biz?.name) businessName = biz.name;
        if (biz?.country_code) countryCode = biz.country_code as CountryCode;
        serviceName = `Order ${referenceCode}`;
        receiptItems = toOrderLineItems(order.order_items);
        // WD-F23: a Waaiio Delivery payment's receipt has the delivery as its own line, "Delivery service by Waaiio".
        if (payment.order_id) {
          const { data: wdPay } = await supabase.from('payments')
            .select('waaiio_delivery_amount').eq('id', payment.id).maybeSingle();
          const wdAmount = wdPay?.waaiio_delivery_amount == null ? 0 : Number(wdPay.waaiio_delivery_amount);
          if (wdAmount > 0) {
            receiptItems = [...receiptItems,
              { name: 'Delivery service by Waaiio', quantity: 1, unitPrice: wdAmount, lineTotal: wdAmount }];
          }
        }
        const orderTotal = Number(order.total_amount || 0);
        // #889: an order deposit shows what is still owed, from payment history (#381 rule).
        // Only for payments linked by payments.order_id: a legacy metadata-only link would be
        // missing from that history and overstate the balance.
        if (payment.order_id && orderTotal > Number(payment.amount || 0)) {
          const balance = await getEntityBalance(supabase, { orderId: payment.order_id, totalAmount: orderTotal }).catch(() => null);
          if (balance && balance.balanceDue > 0) {
            receiptTotalDue = orderTotal;
            receiptBalanceDue = balance.balanceDue;
          }
        }
      }
    }

    // #1760 S16a: Scan to Pay link-only case.
    if (!canonicalOrderId && !paymentFull?.user_id && isLinkOnlyPayment(payment, meta)) {
      const linkOnly = await resolveScanToPay(supabase, payment.id, meta);
      if (linkOnly.status === 'lookup_failed') {
        logger.warn(`${logPrefix} Scan to Pay confirmation lookup failed — releasing for retry`);
        await releaseConfirmationClaim(supabase, payment.id, claimToken, logPrefix);
        return { status: 'retryable_failed', retryable: true, reason: 'scan_to_pay_lookup_failed' };
      }
      if (linkOnly.status === 'mismatch') {
        // Critical: the payment's business and its link's business disagree, or the link is
        // missing. Nothing is sent to anyone; the confirmation ends without a message.
        logger.error(`${logPrefix} Scan to Pay payment/link business mismatch — nothing sent`);
        reportFailure(new Error('scan_to_pay_business_mismatch'), {
          area: 'payment_success', op: 'scan_to_pay_confirmation', paymentId: payment.id, level: 'error',
        });
        const { data: term, error: termError } = await supabase.rpc('terminate_payment_confirmation', {
          p_payment_id: payment.id, p_claim_token: claimToken, p_terminal_reason: 'not_deliverable',
        });
        if (termError || !term || !(term.terminated === true || term.already_terminated === true)) {
          return { status: 'retryable_failed', retryable: true, reason: 'termination_rpc_failed' };
        }
        return { status: 'not_deliverable', retryable: false, reason: 'scan_to_pay_business_mismatch' };
      }
      scanToPay = true;
      businessId = linkOnly.businessId;
      businessName = linkOnly.businessName || businessName;
      if (linkOnly.countryCode) countryCode = linkOnly.countryCode as CountryCode;
      serviceName = linkOnly.linkTitle || 'Payment';
      referenceCode = linkOnly.reference;
      scanToPayEmail = linkOnly.customerEmail;
      scanToPayLogoUrl = linkOnly.logoUrl;
      receiptBuyerName = linkOnly.customerName;
    }

    if (!customerPhone && paymentFull?.user_id) {
      const { data: profile } = await supabase
        .from('profiles')
        .select('phone')
        .eq('id', paymentFull.user_id)
        .single();
      customerPhone = profile?.phone || null;
    }
  }

  if (!businessId) {
    logger.warn(`${logPrefix} Proactive confirmation skipped — no business`);
    await releaseConfirmationClaim(supabase, payment.id, claimToken, logPrefix);
    return { status: 'retryable_failed', retryable: true, reason: 'no_business_resolved' };
  }

  // Fetch subscription tier for white-label checks on emails
  let isWl = false;
  let subscriptionTier: string | null = null;
  let businessIsWhitelabel: boolean | null = null;
  // Set only when this lookup succeeds: the updates opt-in names Waaiio only
  // when the business's branding is known.
  let optInBusinessName: string | null = null;
  try {
    const { data: bizTier } = await supabase.from('businesses').select('name, subscription_tier, is_whitelabel').eq('id', businessId).single();
    const { isBusinessWhiteLabel } = await import('@/lib/whitelabel');
    subscriptionTier = (bizTier?.subscription_tier as string | null | undefined) ?? null;
    businessIsWhitelabel = (bizTier?.is_whitelabel as boolean | null | undefined) ?? null;
    optInBusinessName = (bizTier?.name as string | null | undefined) ?? null;
    isWl = isBusinessWhiteLabel(subscriptionTier, businessIsWhitelabel);
  } catch { /* non-critical */ }

  // Read DVA origin even if the current recipient is absent. An explicitly
  // non-WhatsApp payment retains the ordinary no-contact/email-only path.
  const { data: payChMeta } = await supabase.from('payments').select('metadata, gateway, payment_method').eq('id', payment.id).single();
  const payMeta = (payChMeta?.metadata || {}) as Record<string, unknown>;
  const confirmationOrigin = payMeta._confirmation_origin as string | undefined;
  const titanDva = ((typeof logPrefixOrOpts === 'object' && logPrefixOrOpts.titanDva === true)
    || payChMeta?.payment_method === 'dedicated_nuban') && (!confirmationOrigin || confirmationOrigin === 'whatsapp');

  // For web channel bookings, we may not have a phone but should still send email
  if (!customerPhone) {
    if (titanDva) {
      await releaseConfirmationClaim(supabase, payment.id, claimToken, logPrefix);
      return { status: 'retryable_failed', retryable: true, reason: 'dva_recipient_not_authorized' };
    }
    // Try to send email-only confirmation for web channel bookings
    let guestEmail: string | null = null;
    if (payment.booking_id) {
      const { data: emailBooking } = await supabase
        .from('bookings')
        .select('guest_email, channel')
        .eq('id', payment.booking_id)
        .single();
      guestEmail = emailBooking?.guest_email || null;
      customerEmail = guestEmail;
    }
    // #1760 S16a: a Scan to Pay payment still owes the shop its notices, with or without an email.
    if (!guestEmail && !scanToPay) {
      logger.warn(`${logPrefix} Proactive confirmation skipped — no phone or email`);
      // Atomic claim-fenced termination (v13): sets confirmation_terminal_reason + clears claim
      const { data: termResult, error: termError } = await supabase.rpc('terminate_payment_confirmation', {
        p_payment_id: payment.id,
        p_claim_token: claimToken,
        p_terminal_reason: 'not_deliverable',
      });
      if (termError || !termResult) {
        logger.error(`${logPrefix} terminate_payment_confirmation RPC failed`, termError);
        return { status: 'retryable_failed', retryable: true, reason: 'termination_rpc_failed' };
      }
      if (termResult.terminated === true || termResult.already_terminated === true) {
        return { status: 'not_deliverable', retryable: false, reason: 'no_phone_or_email' };
      }
      return { status: 'retryable_failed', retryable: true, reason: termResult.reason || 'termination_unexpected' };
    }
    // We have email but no phone — send email-only below
    logger.info(`${logPrefix} No phone found, will attempt email-only confirmation`);
  }

  logger.info(`${logPrefix} Sending proactive confirmation for ${businessName}`);

  // ── 4. Build confirmation message (local string work — no external calls) ──
  // #389: Capability-aware Stage-3 confirmation title (phrase-book key, Owner decision C 2026-12-14)
  let confirmationTitleKey = 'confirm.payment_confirmed';
  if (payment.booking_id && bookingFlowType) {
    if (bookingFlowType === 'scheduling' || bookingFlowType === 'appointment') confirmationTitleKey = 'confirm.appointment_confirmed';
    else if (bookingFlowType === 'ticketing') confirmationTitleKey = 'confirm.ticket_confirmed';
    else if (bookingFlowType === 'payment' && bookingServiceType === 'giving') confirmationTitleKey = 'confirm.donation_confirmed';
    else confirmationTitleKey = 'confirm.payment_confirmed';
  } else if (payment.order_id) {
    confirmationTitleKey = 'confirm.order_confirmed';
  } else if (payment.reservation_id) {
    confirmationTitleKey = 'confirm.reservation_confirmed';
  } else if (payment.campaign_id) {
    confirmationTitleKey = 'confirm.donation_confirmed';
  } else if (payment.invoice_id) {
    confirmationTitleKey = 'confirm.invoice_payment_confirmed';
  }

  // Slice 5A: Resolve proactive localization once for reuse in confirmation + post-completion
  let proactiveTranslate: ((text: string, pv?: string[]) => Promise<string>) | undefined;
  let proactiveLanguage = 'en';
  if (customerPhone && businessId) {
    try {
      const proactiveL10n = await resolveProactiveLocalization(supabase, customerPhone, businessId);
      proactiveLanguage = proactiveL10n.language || 'en';
      if (proactiveL10n.language !== 'en') {
        proactiveTranslate = proactiveL10n.translate;
      }
    } catch (err) {
      logger.warn(`${logPrefix} Proactive localization setup failed (non-fatal):`, err);
    }
  }

  // Owner decision C (2026-12-14): the confirmation uses reviewed phrase-book wording in the
  // customer's language at this shop. getFlowCopy gives English for a language that is not
  // certified; this message is never machine-translated.
  const copy = (key: string) => getFlowCopy(proactiveLanguage, key);
  const lines = [
    copy(confirmationTitleKey),
    '',
    `🏢 ${businessName}`,
    `📋 ${serviceName}`,
    ...tableOfferText,
    `💰 ${copy('confirm.lbl_amount')} ${formatCurrency(payment.amount, countryCode)}`,
    referenceCode ? `🔑 ${copy('confirm.lbl_ref')} *${referenceCode}*` : '',
    '',
    copy('confirm.thank_payment'),
  ].filter(Boolean);

  // ── CHECKPOINT 1: Renew ownership before ANY external/non-idempotent operation ──
  // This must happen before balance-payment initialization (which contacts a payment provider)
  // and before the customer WhatsApp send.
  const preExternal = await renewConfirmationClaim(supabase, payment.id, claimToken, logPrefix);
  if (!preExternal.ok) {
    logger.warn(`${logPrefix} Ownership lost before external operations: ${preExternal.reason}`);
    return { status: 'processing', retryable: true }; // claim may belong to another worker
  }

  // Resolve the actual WhatsApp sender before freezing optional manifest effects.
  // A customer phone is only a destination; it is not evidence that a usable
  // sender/channel exists. The resolved channel is reused by the send phase.
  let resolved: ResolvedChannel | null = null;
  let inboundChId = payMeta._inbound_channel_id as string | undefined;
  let titanRecipientBlocked = false;
  const authorizeCustomerSend = async (recipient: string | null | undefined = customerPhone) => {
    if (!titanDva) return true;
    if (titanRecipientBlocked) return false;
    const { authorizeTitanDvaRecipient } = await import('./titan-dva/confirmation-recipient');
    const allowed = await authorizeTitanDvaRecipient(supabase, payment.id, recipient, resolved?.channel.id, claimToken);
    if (!allowed) titanRecipientBlocked = true;
    return allowed;
  };
  let whatsappOriginMissingChannel = false;
  // r5 §6.1 (S6a): the payment started on an own number its shop has since left, and that number can no
  // longer carry the receipt. Ends the confirmation (not_deliverable) instead of retrying it without end.
  let leftNumberReceiptEnded = false;
  if (customerPhone) {
    const { ChannelResolver } = await import('@/lib/channels/channel-resolver');
    const resolver = new ChannelResolver(supabase);
    // Non-WhatsApp origin or legacy (no _confirmation_origin) may use the
    // existing business fallback; WhatsApp origin never borrows another channel.
    if (!inboundChId && confirmationOrigin !== 'whatsapp' && !titanDva) {
      const { data: bizSession } = await supabase
        .from('bot_sessions').select('session_data')
        .eq('whatsapp_number', customerPhone).eq('business_id', businessId)
        .order('created_at', { ascending: false }).limit(1).maybeSingle();
      inboundChId = (bizSession?.session_data as Record<string, unknown>)?._inbound_channel_id as string | undefined;
    }
    // A WhatsApp-origin receipt may use the shop's left own number inside its receipt window (M593).
    if (inboundChId) resolved = await resolver.resolveByChannelIdForBusiness(inboundChId, businessId!, { allowRetired: confirmationOrigin === 'whatsapp' });
    if (!resolved && (confirmationOrigin === 'whatsapp' || titanDva)) {
      whatsappOriginMissingChannel = true;
      // Left number whose window is over or key erased ('closed'): ends below. 'none' or 'open': today's retry.
      // Only a 'closed' answer ends it: 'open' with the number unresolved may be a passing read error, so it is
      // retried as today, until the window ends (review B P2-2).
      if (inboundChId) {
        const { leftNumberWindow } = await import('@/lib/channels/own-number-receipt');
        leftNumberReceiptEnded = (await leftNumberWindow(supabase, inboundChId, businessId)) === 'closed';
      }
    } else if (!resolved) {
      resolved = await resolver.resolveByBusinessId(businessId);
    }
  }

  // ── M394/Phase 2D: Derive direct order transfer status from durable payment provenance ──
  let isDirectOrderTransfer = false;
  {
    const { data: gwMetaData } = await supabase.from('payments').select('gateway, metadata').eq('id', payment.id).single();
    const directMeta = ((gwMetaData as any)?.metadata || {}) as Record<string, unknown>;
    if ((gwMetaData as any)?.gateway === 'direct' && payment.order_id
        && directMeta._direct_transfer === true && payment.payment_authority_version != null) {
      isDirectOrderTransfer = true;
    }
  }

  // R4-B1: Resolve customer email for direct order transfers before manifest freeze
  let directOrderCustomerEmail: string | null = null;
  if (isDirectOrderTransfer && customerPhone && businessId) {
    try {
      const { managedTender } = await import('@/lib/shop/web-bank-service');
      const managed = payment.order_id ? await managedTender(supabase, payment.order_id) : null;
      if (managed && payment.order_id) {
        const { loadManagedReceiptEmail } = await import('@/lib/shop/web-order-receipt-email');
        directOrderCustomerEmail = await loadManagedReceiptEmail(supabase, managed, payment.id);
      } else {
        const { findCustomerEmail } = await import('@/lib/channels/send-or-email');
        directOrderCustomerEmail = await findCustomerEmail(supabase, customerPhone, businessId);
      }
    } catch { /* non-critical — customer_order_email simply won't be in manifest */ }
  }

  // Web shop (#1201 step 2, Owner Q9): a paid web order's receipt goes by email only to an
  // address confirmed with a code at checkout. Never a direct transfer (bank transfer is a later PR).
  let webOrderReceiptEmailTo: string | null = null;
  if (!isDirectOrderTransfer && payment.order_id) {
    try {
      const { loadWebOrderReceiptEmail } = await import('@/lib/shop/web-order-receipt-email');
      webOrderReceiptEmailTo = await loadWebOrderReceiptEmail(supabase, payment.id, payment.order_id);
    } catch { /* non-critical — the receipt stays downloadable on the order page */ }
  }

  // ── MANIFEST INITIALIZATION: Register all applicable Stage-3 effects ──
  // Fail-closed for Phase-A payments (payment_authority_version >= 1).
  // Historical payments without authority version use legacy path.
  let manifestInitialized = false;
  const effectTokens: Record<string, string> = {};
  const isPhaseAPayment = payment.payment_authority_version != null;
  try {
    const { computeApplicableEffects, initializeManifest } = await import('@/lib/payments/terminal-effects');

    // Derive loyalty applicability from canonical capability resolver + business config
    let hasLoyalty = false;
    let hasReferral = false;
    let hasMembership = false;
    let hasFeedback = false;
    let skipLoyaltyFlag = false;
    if (businessId) {
      try {
        const { getEnabledCapabilities } = await import('@/lib/capabilities/service');
        const caps = await getEnabledCapabilities(supabase, businessId);
        const { data: bizMeta } = await supabase.from('businesses').select('metadata').eq('id', businessId).single();
        const meta = (bizMeta?.metadata || {}) as Record<string, unknown>;
        const loyaltyEnabled = meta.loyalty_earning_enabled === true;
        hasLoyalty = caps.includes('loyalty') && loyaltyEnabled;
        hasReferral = caps.includes('referral');
        hasMembership = caps.includes('membership');
        hasFeedback = caps.includes('feedback');
        // Giving/ambiguous classification from booking data
        const isPaymentFamily = bookingFlowType === 'payment';
        const isGivingPayment = isPaymentFamily && bookingServiceType === 'giving';
        const isAmbiguousPayment = isPaymentFamily && bookingServiceType !== 'booking' && bookingServiceType !== 'giving';
        skipLoyaltyFlag = isGivingPayment || isAmbiguousPayment;
      } catch (capabilityError) {
        // Applicability is part of the frozen manifest. An unreadable capability
        // snapshot is not equivalent to a legitimate all-disabled snapshot.
        throw new Error(`effect_capability_discovery_failed:${String(capabilityError)}`);
      }
    }

    if (payment.campaign_id) {
      const { data: donation, error: donationError } = await supabase
        .from('campaign_donations')
        .select('donor_phone')
        .eq('payment_id', payment.id)
        .eq('status', 'success')
        .maybeSingle();
      if (donationError) throw new Error(`donation_email_discovery_failed:${donationError.message}`);
      if (donation?.donor_phone) {
        const phoneP = donation.donor_phone.startsWith('+') ? donation.donor_phone : `+${donation.donor_phone}`;
        const phoneN = donation.donor_phone.startsWith('+') ? donation.donor_phone.slice(1) : donation.donor_phone;
        const { data: donorProfile, error: donorProfileError } = await supabase
          .from('profiles')
          .select('email')
          .or(`phone.eq.${sanitizeFilterValue(phoneP)},phone.eq.${sanitizeFilterValue(phoneN)}`)
          .limit(1)
          .maybeSingle();
        if (donorProfileError) throw new Error(`donation_email_profile_lookup_failed:${donorProfileError.message}`);
        donationReceiptEmailAddress = donorProfile?.email || null;
      }
    }

    const applicableEffects = computeApplicableEffects(payment, {
      hasCustomerPhone: !!customerPhone,
      hasGuestEmail: !!customerEmail,
      hasDonationEmail: !!donationReceiptEmailAddress,
      hasSender: !!resolved?.sender,
      whatsappOriginMissingChannel,
      hasLoyalty,
      hasReferral,
      hasMembership,
      hasFeedback,
      isTicketing: bookingFlowType === 'ticketing',
      skipLoyalty: skipLoyaltyFlag,
      skipAutomation: !!payment.order_id || !!payment.campaign_id || !!payment.invoice_id,
      amountPaid: payment.amount,
      isDirectOrderTransfer,  // M394/Phase 2D
      hasCustomerEmail: !!directOrderCustomerEmail || !!customerEmail,  // M394/Phase 2D
      hasWebOrderEmail: !!webOrderReceiptEmailTo,  // #1201 step 2: web shop emailed receipt
      // #1760 S16a: exact Scan to Pay step list; the payer's phone never enters it.
      isScanToPay: scanToPay,
      hasScanToPayEmail: !!scanToPayEmail,
    });

    const initResult = await initializeManifest(supabase, payment.id, claimToken, applicableEffects);
    manifestInitialized = initResult.ok;
    // #1760: a Scan to Pay payment is sent only inside the manifest's fences, never on the legacy path.
    if (!initResult.ok && (isPhaseAPayment || scanToPay)) {
      // Fail-closed: Phase-A payments MUST have a manifest to finalize
      logger.error(`${logPrefix} Manifest initialization failed (fail-closed for Phase-A): ${initResult.error}`);
      await releaseConfirmationClaim(supabase, payment.id, claimToken, logPrefix);
      return { status: 'retryable_failed', retryable: true, reason: 'manifest_init_failed' };
    }
  } catch (manifestErr) {
    if (isPhaseAPayment || scanToPay) {
      logger.error(`${logPrefix} Manifest initialization error (fail-closed):`, manifestErr);
      await releaseConfirmationClaim(supabase, payment.id, claimToken, logPrefix);
      return { status: 'retryable_failed', retryable: true, reason: 'manifest_init_error' };
    }
    logger.warn(`${logPrefix} Manifest initialization error (legacy bypass):`, manifestErr);
  }

  // #391: A successful deposit ends this payment journey. Stage 3 may tell the
  // customer what remains due, but it must never create a second provider
  // Checkout as a side effect of confirming the deposit. Balance collection is
  // a separate explicit action (for example, the dashboard Request Balance flow).
  if (balanceRemaining > 0) {
    lines.push('', `💳 ${copy('confirm.lbl_remaining_balance')} *${formatCurrency(balanceRemaining, countryCode)}*`);
  }

  const nextStepsKind = payment.order_id ? 'ordering' : payment.campaign_id ? 'crowdfunding' : payment.invoice_id ? 'invoice' : bookingFlowType || 'payment';
  // #1070: this text only reaches WhatsApp with a resolved sender, and then
  // post-completion sends the receipt PDF itself for any amount above zero.
  if (!(payment.amount > 0)) lines.push('', copy('post.receipt_hint'));

  // Add calendar links for bookings with specific date+time (not orders, invoices, donations)
  if (bookingDate && bookingTime && referenceCode) {
    const calLinks = getCalendarLinksText({
      businessName,
      businessAddress: bookingAddress,
      serviceName,
      referenceCode,
      date: bookingDate,
      time: bookingTime,
      durationMinutes: bookingDuration || 60,
    });
    if (calLinks) {
      lines.push(calLinks);
    }
  }

  // Show "save card" tip only for Paystack + first payment or new card (not on every confirmation)
  let saveCardOffer: { type: 'save'; cardLabel: string; paymentId: string } | { type: 'replace'; oldLabel: string; newLabel: string; paymentId: string; methodId: string } | null = null;
  if (businessId) {
    // G4/G5/G6: Post-payment Save/Replace offer with full eligibility checks
    const { data: paymentGw } = await supabase.from('payments').select('gateway, metadata').eq('id', payment.id).single();
    if (paymentGw?.gateway === 'paystack' && customerPhone) {
      const { canonicalSavedCardPhone, isSharedPlatformPaystackCompatible } = await import('@/lib/payments/saved-card-compat');
      const canonPhone = canonicalSavedCardPhone(customerPhone);
      const payMeta = (paymentGw.metadata || {}) as Record<string, unknown>;
      const auth = payMeta._card_authorization as Record<string, unknown> | undefined;

      // Full eligibility: platform origin, reusable, auth code + email, canonical phone, compatible business.
      // Web shop payments never offer Save Card (Owner decision Q16, #1065 exception).
      if (canonPhone && payMeta.source !== 'web_shop' && auth?.reusable === true && auth?.authorization_code && auth?.email
          && payMeta.payment_origin === 'platform' && businessId) {
        const compat = await isSharedPlatformPaystackCompatible(supabase, businessId);
        if (compat.compatible) {
          const phoneN = stripPlus(canonPhone);
          const { data: existingSaved } = await supabase
            .from('saved_payment_methods')
            .select('id, card_last4, authorization_code')
            .in('customer_phone', [canonPhone, phoneN])
            .eq('is_active', true)
            .eq('gateway', 'paystack')
            .maybeSingle();

          if (!existingSaved) {
            // No saved card → Save Card offer
            const cardLabel = `${((auth.brand as string) || 'Card').toUpperCase()} ****${(auth.last4 as string) || '????'}`;
            saveCardOffer = { type: 'save' as const, cardLabel, paymentId: payment.id };
          } else if (existingSaved.authorization_code !== (auth.authorization_code as string)) {
            // Different card → Replace Card offer
            const oldLabel = `****${existingSaved.card_last4 || '????'}`;
            const newLabel = `${((auth.brand as string) || 'Card').toUpperCase()} ****${(auth.last4 as string) || '????'}`;
            saveCardOffer = { type: 'replace' as const, oldLabel, newLabel, paymentId: payment.id, methodId: existingSaved.id };
          }
          // Same authorization → no offer (correct)
        }
      }
    }
  }

  // Save/Replace Card CTA is now a separate button message sent AFTER finalization.
  // See checkAndOfferSavedCard() called after finalizeConfirmationClaim.

  // ── 4b. The confirmation text is already in the customer's language (phrase book above). ──
  // Owner decision C (2026-12-14): no runtime AI translation for this message.
  const localizedText = lines.join('\n');

  // ── PRE-DELIVERY RENEWAL: Revalidate claim after translation, before delivery claim/send ──
  // This is additive to existing CHECKPOINT 1 — if ownership was lost during translation,
  // do not proceed to claim/authorize/send the customer WhatsApp delivery.
  const preDelivery = await renewConfirmationClaim(supabase, payment.id, claimToken, logPrefix);
  if (!preDelivery.ok) {
    logger.warn(`${logPrefix} Ownership lost after translation, before delivery: ${preDelivery.reason}`);
    return { status: 'processing', retryable: true };
  }

  // ── 5. Resolve channel + send (protected by checkpoint 1 + pre-delivery renewal above) ──
  try {
    if (whatsappOriginMissingChannel) {
      logger.warn(`${logPrefix} Customer WhatsApp send skipped — no origin channel for WhatsApp-originated payment ${payment.id}`);
    }

    // ── Customer WhatsApp delivery via delivery-attempt authority (#197) ──
    // The delivery-attempt table owns ONLY the customer WhatsApp send effect.
    // Stage-3 master claim (claim_payment_confirmation) still owns the full lifecycle.
    if (resolved && customerPhone && await authorizeCustomerSend()) {
      const phone = stripPlus(customerPhone);

      // Check/claim delivery attempt (payment-wide, source is provenance only)
      const { data: deliveryClaim, error: deliveryClaimErr } = await supabase.rpc('claim_confirmation_delivery', {
        p_payment_id: payment.id,
        p_attempt_source: 'webhook_stage3',
      });

      if (deliveryClaimErr) {
        logSafeError(logPrefix, 'delivery-claim-rpc', deliveryClaimErr);
      }

      if (deliveryClaim?.claimed) {
        const attemptId = deliveryClaim.attempt_id as string;
        const deliveryToken = deliveryClaim.claim_token as string;

        // Authorize send (claiming → sending)
        const { data: sendAuth, error: sendAuthErr } = await supabase.rpc('begin_confirmation_send', {
          p_attempt_id: attemptId,
          p_claim_token: deliveryToken,
        });

        if (sendAuthErr) {
          logSafeError(logPrefix, 'begin-send-rpc', sendAuthErr);
        }

        if (sendAuth?.authorized) {
          sideEffectsMayHaveOccurred = true;
          const recipientAllowed = await authorizeCustomerSend(phone);
          try {
            if (!recipientAllowed) throw new Error('dva_recipient_not_authorized');
            const sendResult = await resolved.sender.sendText({ to: phone, text: localizedText, messageCategory: 'service', billingPurpose: 'payment_receipt' });
            const wamid = sendResult?.messageId;

            if (wamid) {
              // Record Meta acceptance with WAMID (sending → accepted)
              // Retry once on DB write failure — losing the WAMID attachment creates
              // a permanently uncorrelated attempt (#197 WAMID-race contract)
              const { data: completeResult, error: completeErr } = await supabase.rpc('complete_confirmation_send', {
                p_attempt_id: attemptId,
                p_claim_token: deliveryToken,
                p_meta_message_id: wamid,
                p_accepted_at: new Date().toISOString(),
              });

              if (completeErr || !completeResult?.completed) {
                // Retry once — idempotent for same attempt/WAMID
                logSafeError(logPrefix, 'complete-send-rpc-attempt1', completeErr || completeResult);
                const { data: retryResult, error: retryErr } = await supabase.rpc('complete_confirmation_send', {
                  p_attempt_id: attemptId,
                  p_claim_token: deliveryToken,
                  p_meta_message_id: wamid,
                  p_accepted_at: new Date().toISOString(),
                });
                if (retryErr || !retryResult?.completed) {
                  logSafeError(logPrefix, 'complete-send-rpc-attempt2', retryErr || retryResult);
                  // #197: Automatic WAMID recovery via recover_wamid_attachment RPC.
                  // Uses the same advisory-lock + atomic drain semantics as complete_confirmation_send.
                  // Does NOT bypass the approved DB authority or skip unmatched-callback drain.
                  const { data: recoveryResult, error: recoveryErr } = await supabase.rpc('recover_wamid_attachment', {
                    p_attempt_id: attemptId,
                    p_meta_message_id: wamid,
                    p_accepted_at: new Date().toISOString(),
                  });
                  if (recoveryErr || !recoveryResult?.recovered) {
                    // Truly unrecoverable — emit high-severity alert
                    logSafeError(logPrefix, 'wamid-recovery-rpc', recoveryErr || recoveryResult);
                    Sentry.captureException(
                      new Error(`WAMID attachment permanently failed: payment=${payment.id} wamid=${wamid}`),
                      { tags: { component: 'send-confirmation', operation: 'wamid-attach-permanent-failure' } },
                    );
                  } else {
                    logger.info(`${logPrefix} WAMID recovery succeeded for payment ${payment.id} (already_attached=${recoveryResult.already_attached})`);
                  }
                }
              }

            } else {
              // No WAMID returned but no error thrown — indeterminate
              await supabase.rpc('fail_confirmation_send', {
                p_attempt_id: attemptId,
                p_claim_token: deliveryToken,
                p_failure_type: 'indeterminate',
                p_failure_reason: 'no_wamid_in_response',
              });
              Sentry.captureException(
                new Error(`Confirmation send returned no WAMID for payment ${payment.id}`),
                { tags: { component: 'send-confirmation', operation: 'indeterminate-no-wamid' } },
              );
            }
          } catch (sendErr) {
            sideEffectsMayHaveOccurred = true;
            // #197: Only explicit provider rejection (Meta error response with code/title)
            // can be known 'failed'. All ambiguous transport/network errors (timeout,
            // ECONNRESET, fetch failed, DNS, TLS, abort) must be 'indeterminate' because
            // Meta may have accepted the request despite the local failure.
            const sendErrorDescription = sendErr instanceof Error ? sendErr.message : String(sendErr);
            // #197: Only explicit provider rejection (Meta 4xx error response) can be
            // known 'failed'. 5xx/transport/timeout/DNS/ECONNRESET = indeterminate
            // because Meta may have accepted the request despite the local failure.
            const { MetaApiError } = await import('@/lib/channels/meta-api-error');
            const isExplicitProviderRejection = sendErr instanceof MetaApiError && sendErr.httpStatus < 500;
            let failureType = isExplicitProviderRejection || !recipientAllowed ? 'failed' : 'indeterminate';
            // r5 §6.1 (S6a): a refusal for good on a left number is marked, so a later run (an alert retry)
            // still knows it (review B P2-3). S6a follow-up 1: a rate limit, or a pass check that blocked the
            // send before any Meta call, is marked to be tried again while attempts and the window last.
            let refusedMark = '';
            if (resolved?.retiredPass) {
              const { metaRefusedForGood, LEFT_NUMBER_REFUSED, LEFT_NUMBER_RETRY } = await import('@/lib/channels/own-number-receipt');
              const { GateBlockError } = await import('@/lib/channels/attempt-recording');
              if (metaRefusedForGood(sendErr)) refusedMark = LEFT_NUMBER_REFUSED;
              else if (isExplicitProviderRejection) refusedMark = LEFT_NUMBER_RETRY;
              else if (sendErr instanceof GateBlockError) { refusedMark = LEFT_NUMBER_RETRY; failureType = 'failed'; }
            }

            await supabase.rpc('fail_confirmation_send', {
              p_attempt_id: attemptId,
              p_claim_token: deliveryToken,
              p_failure_type: failureType,
              p_failure_reason: (refusedMark + sendErrorDescription).slice(0, 500),
            });
            if (failureType === 'indeterminate') {
              Sentry.captureException(sendErr, { tags: { component: 'send-confirmation', operation: 'indeterminate-send-error' } });
            }
          }
        }
        // else: send not authorized (expired claim) — skip customer send
      } else if (deliveryClaim?.reason === 'already_delivered') {
        logger.info(`${logPrefix} Customer message already delivered for payment ${payment.id}`);
      } else if (deliveryClaim?.reason?.startsWith('active_delivery_')) {
        // sending/accepted/sent/indeterminate exists — DO NOT resend
        logger.info(`${logPrefix} Active delivery exists (${deliveryClaim.reason}) for payment ${payment.id} — skipping resend`);
      } else if (deliveryClaim?.reason === 'max_attempts_exceeded') {
        // Delivery exhausted — customer delivery terminally failed
        // Allow Stage-3 to complete remaining safe work and finalize master claim
        logger.warn(`${logPrefix} Customer delivery exhausted (max attempts) for payment ${payment.id}`);
      }
    } else {
      logger.info(`${logPrefix} No WhatsApp channel resolved — will attempt email-only confirmation`);
    }

    // ── #1070: customer media order — confirmation → tickets → receipt → follow-up ──
    // WhatsApp delivers images/documents asynchronously, so each media group is awaited
    // (bounded per wait and per confirmation) before the next customer message.
    const mediaWaitBudget = new DeliveryWaitBudget(CONFIRMATION_DELIVERY_BUDGET_MS);
    const trackedMedia = resolved?.sender ? trackMediaDeliveries(resolved.sender, supabase) : null;
    const awaitMediaGroup = async () => {
      if (trackedMedia) await awaitWhatsAppDelivery(supabase, trackedMedia.take(), { budget: mediaWaitBudget });
    };

    // ── CHECKPOINT 4a: Renew before tickets (#1070: tickets now precede the receipt) ──
    const preTicketDelivery = await renewConfirmationClaim(supabase, payment.id, claimToken, logPrefix);
    if (!preTicketDelivery.ok) {
      logger.warn(`${logPrefix} Ownership lost before tickets: ${preTicketDelivery.reason}`);
      return { status: 'processing', retryable: true };
    }
    sideEffectsMayHaveOccurred = true; // tickets

    // ── 8. Ticketing bookings: finalize inventory, create ticket rows, deliver ──
    // Sequence: inventory finalization → canonical ticket rows → delivery
    // Inventory finalization and ticket rows must succeed before confirmation is marked complete.
    let ticketStateComplete = true; // non-ticketing bookings are "complete" by default
    try {
      if (payment.booking_id) {
        const { data: ticketBooking, error: ticketBookingError } = await supabase
          .from('bookings')
          .select('flow_type, event_id, bot_session_id, date, time, party_size, guest_name, guest_phone, guest_email, notes')
          .eq('id', payment.booking_id)
          .single();

        // BLOCKER 2: booking lookup error → fail closed
        if (ticketBookingError) {
          logSafeError(logPrefix, 'ticket-booking-lookup', ticketBookingError);
          ticketStateComplete = false;
        } else if (ticketBooking?.flow_type === 'ticketing' && ticketBooking.event_id) {
          ticketStateComplete = false; // must be proven complete
          const ticketQty = ticketBooking.party_size || 1;

          // ── 8a. Determine if event is typed (has event_ticket_types) ──
          // Query ALL types (not just active) — a type purchased before deactivation is still valid
          const { data: ticketTypes, error: typeQueryError } = await supabase
            .from('event_ticket_types')
            .select('id')
            .eq('event_id', ticketBooking.event_id)
            .limit(1);

          // BLOCKER 1: type query error → fail closed (don't treat as untyped)
          if (typeQueryError) {
            logSafeError(logPrefix, 'ticket-type-query', typeQueryError);
            // ticketStateComplete stays false → retryable
          } else {
            const isTypedEvent = (ticketTypes?.length ?? 0) > 0;

            // ── 8b. Resolve ticket_type_id from EXACT originating bot session ──
            let ticketTypeId: string | null = null;
            let typeResolutionFailed = false;
            if (ticketBooking.bot_session_id) {
              const { data: originSession, error: sessionError } = await supabase
                .from('bot_sessions')
                .select('session_data')
                .eq('id', ticketBooking.bot_session_id)
                .single();
              if (sessionError) {
                logSafeError(logPrefix, 'ticket-type-session-lookup', sessionError);
                typeResolutionFailed = true;
              } else {
                ticketTypeId = (originSession?.session_data as Record<string, unknown>)?.ticket_type_id as string || null;
              }
            } else if (isTypedEvent) {
              typeResolutionFailed = true;
            }

            // ── 8c. For typed events, validate ticket_type_id belongs to this event ──
            if (isTypedEvent && ticketTypeId && !typeResolutionFailed) {
              const { data: typeOwnership, error: ownershipError } = await supabase
                .from('event_ticket_types')
                .select('id')
                .eq('id', ticketTypeId)
                .eq('event_id', ticketBooking.event_id)
                .maybeSingle();
              if (ownershipError || !typeOwnership) {
                logger.error(`${logPrefix} ticket_type_id ${ticketTypeId} does not belong to event ${ticketBooking.event_id}`);
                typeResolutionFailed = true;
              }
            }

            if (isTypedEvent && (!ticketTypeId || typeResolutionFailed)) {
              logger.error(`${logPrefix} Typed event ${ticketBooking.event_id} — cannot resolve ticket_type_id, failing closed`);
              // ticketStateComplete stays false
            } else {
              const ticketModule = await import('@/lib/bot/flows/shared/send-tickets');
              const finalizeInventory = async () => {
                const { data: finResult, error: finError } = await supabase.rpc('finalize_free_ticket_booking', {
                  p_booking_id: payment.booking_id,
                  p_event_id: ticketBooking.event_id,
                  p_ticket_type_id: ticketTypeId,
                  p_quantity: ticketQty,
                });
                if (finError || finResult?.success !== true) {
                  throw new Error(`ticket_counter_finalize_failed:${finError?.message || finResult?.reason || 'unknown'}`);
                }
              };

              if (manifestInitialized) {
                const te = await import('@/lib/payments/terminal-effects');
                const inventoryEffect = await te.driveInternalEffect(
                  supabase, payment.id, 'ticket_inventory_finalization', claimToken, finalizeInventory,
                );
                if (!inventoryEffect.ok) throw new Error(inventoryEffect.error);
              } else {
                await finalizeInventory();
              }

              const { data: event, error: eventError } = await supabase
                .from('events')
                .select('id, name, date, time, venue, image_url, price')
                .eq('id', ticketBooking.event_id)
                .single();
              if (eventError) throw new Error(`ticket_event_lookup_failed:${eventError.message}`);

              // Resolve ticket type name + authoritative per-ticket price (display-only)
              let ticketTypeName: string | undefined;
              let ticketPrice: number | undefined;
              if (ticketTypeId) {
                const { data: ttRow } = await supabase.from('event_ticket_types')
                  .select('name, price').eq('id', ticketTypeId).maybeSingle();
                ticketTypeName = ttRow?.name || undefined;
                ticketPrice = ttRow?.price != null ? Number(ttRow.price) : undefined;
              }
              // For untyped events, use the event's own price if available
              if (ticketPrice === undefined && (event as any)?.price != null) {
                ticketPrice = Number((event as any).price);
              }

              // Use authoritative payment currency read at top of function

              const ticketOptions = {
                supabase,
                // #1070: tracked so the ticket media group can be awaited before the receipt.
                sender: trackedMedia?.sender ?? resolved?.sender,
                businessId,
                bookingId: payment.booking_id,
                eventId: ticketBooking.event_id,
                eventName: event?.name || ticketBooking.notes?.replace('Tickets for: ', '') || 'Event',
                eventDate: new Date((event?.date || ticketBooking.date) + 'T00:00').toLocaleDateString('en-US', {
                  weekday: 'long', day: 'numeric', month: 'long',
                }),
                eventTime: event?.time || ticketBooking.time || undefined,
                venue: event?.venue || '',
                guestName: ticketBooking.guest_name || 'Guest',
                guestPhone: ticketBooking.guest_phone || customerPhone || '',
                guestEmail: ticketBooking.guest_email || undefined,
                referenceCode,
                quantity: ticketQty,
                amount: payment.amount,
                countryCode,
                // Presentation-only fields for enhanced ticket PDF
                flyerUrl: (event as any)?.image_url || undefined,
                ticketTypeName,
                ticketPrice,
                currencyCode: paymentCurrencyCode,
                translate: proactiveTranslate ? ((text: string) => proactiveTranslate!(text, [
                  event?.name, ticketBooking.guest_name, referenceCode, event?.venue,
                ].filter(Boolean) as string[])) : undefined,
              };

              let ticketResult: Awaited<ReturnType<typeof ticketModule.ensureCanonicalTicketRows>> | null = null;
              const convergeRows = async () => {
                ticketResult = await ticketModule.ensureCanonicalTicketRows(ticketOptions);
                if (!ticketResult.success || ticketResult.tickets.length !== ticketQty) {
                  throw new Error(`ticket_rows_incomplete:${ticketResult.error || ticketResult.tickets.length}`);
                }
              };
              if (manifestInitialized) {
                const te = await import('@/lib/payments/terminal-effects');
                const rowEffect = await te.driveInternalEffect(
                  supabase, payment.id, 'ticket_row_creation', claimToken, convergeRows,
                );
                if (!rowEffect.ok) throw new Error(rowEffect.error);
                if (!ticketResult) await convergeRows(); // terminal retry: authoritative row re-read/convergence

                if (resolved?.sender) {
                  const whatsappEffect = await te.driveExternalEffect(
                    supabase, payment.id, 'ticket_delivery_whatsapp', claimToken,
                    async () => {
                      await ticketModule.deliverTicketsWhatsApp({ ...ticketOptions, tickets: ticketResult!.tickets });
                      return true;
                    },
                  );
                  if (!whatsappEffect.ok) throw new Error(whatsappEffect.error);
                } else if (!whatsappOriginMissingChannel) {
                  // Genuine non-WhatsApp flow: skip is valid
                  const whatsappEffect = await te.skipOptionalEffect(
                    supabase, payment.id, 'ticket_delivery_whatsapp', claimToken, 'no_resolved_whatsapp_sender',
                  );
                  if (!whatsappEffect.ok) throw new Error(whatsappEffect.error);
                }
                // else: WhatsApp-origin missing channel — leave pending for retry
                if (ticketBooking.guest_email) {
                  const emailEffect = await te.driveExternalEffect(
                    supabase, payment.id, 'ticket_delivery_email', claimToken,
                    async () => {
                      await ticketModule.deliverTicketsEmail({ ...ticketOptions, tickets: ticketResult!.tickets });
                      return true;
                    },
                  );
                  if (!emailEffect.ok) throw new Error(emailEffect.error);
                }
              } else {
                const legacyResult = await ticketModule.sendTicketsAfterPurchase(ticketOptions);
                ticketResult = legacyResult;
              }
              ticketStateComplete = !!ticketResult?.success && ticketResult.tickets.length === ticketQty;
            }
          }
        }
      }
    } catch (ticketErr) {
      logSafeError(logPrefix, 'ticket-send', ticketErr);
      Sentry.captureException(ticketErr, { tags: { component: 'send-confirmation', operation: 'ticket-send' } });
      ticketStateComplete = false;
    }

    await awaitMediaGroup();

    // ── Renew ownership before post-completion mutations ──
    const prePostCompletion = await renewConfirmationClaim(supabase, payment.id, claimToken, logPrefix);
    if (!prePostCompletion.ok) {
      logger.warn(`${logPrefix} Ownership lost before post-completion: ${prePostCompletion.reason}`);
      return { status: 'processing', retryable: true };
    }

    // ── 6. Post-completion (loyalty, feedback, referral, customer profile) ──
    sideEffectsMayHaveOccurred = true; // loyalty points, referral codes, feedback — non-idempotent
    if (customerPhone) {
      try {
        const { handlePostCompletion } = await import('@/lib/bot/flows/shared/post-completion');
        const customerName = await getCustomerName(supabase, customerPhone);
        // #889: the receipt (and the owner's order alert) use the name the buyer gave first.
        receiptBuyerName = receiptBuyerName || customerName;
        // All entity types: pass real payment.amount so receipts are generated.
        // Stage 2 owns durable spend for bookings/reservations/orders via RPCs;
        // skipCustomerSpend prevents double-counting in post-completion.
        const isOrderPayment = !!payment.order_id;
        const isBookingPayment = !!payment.booking_id;
        const isReservationPayment = !!payment.reservation_id;
        const isCampaignPayment = !!payment.campaign_id;
        const isInvoicePayment = !!payment.invoice_id;
        // #167: Two-dimensional Giving classifier (fail-closed for ambiguous payment)
        const isPaymentFamily = bookingFlowType === 'payment';
        const isGivingPayment = isPaymentFamily && bookingServiceType === 'giving';
        const isAmbiguousPayment = isPaymentFamily && bookingServiceType !== 'booking' && bookingServiceType !== 'giving';
        if (isAmbiguousPayment) {
          logger.warn(`${logPrefix} Ambiguous payment classification: flow_type=payment, service_type=${bookingServiceType ?? 'null'}, booking_id=${payment.booking_id}`);
        }
        let receiptTax: ReceiptTaxSource | undefined;
        const taxTable = payment.order_id ? 'orders' : payment.booking_id ? 'bookings' : payment.invoice_id ? 'invoices' : null;
        if (taxTable) {
          const { data: original, error: taxError } = await supabase.from(taxTable).select('tax_snapshot')
            .eq('id', payment.order_id || payment.booking_id || payment.invoice_id).eq('business_id', businessId).single();
          if (taxError) throw new Error('Receipt original tax terms unavailable');
          if (original?.tax_snapshot) {
            const { data: paid, error: allocationError } = await supabase.from('payments').select('tax_allocation')
              .eq('id', payment.id).eq('business_id', businessId).single();
            if (allocationError || !paid?.tax_allocation) throw new Error('Receipt payment tax allocation unavailable');
            receiptTax = { snapshot: original.tax_snapshot, allocations: [paid.tax_allocation] };
            buildReceiptTax(receiptTax, payment.amount);
          }
        }
        await handlePostCompletion({
          supabase, businessId, customerPhone, customerName,
          paymentId: payment.id,
          claimToken: manifestInitialized ? claimToken : undefined,
          whatsappOriginMissingChannel: manifestInitialized ? whatsappOriginMissingChannel : undefined,
          receiptOnly: resolved?.retiredPass === true,
          // Entity-correct serviceType: reservation uses booking semantics (#173)
          serviceType: (isBookingPayment || isReservationPayment) ? 'booking' : 'order',
          referenceId: payment.booking_id || payment.reservation_id || undefined,
          sender: trackedMedia?.sender ?? resolved?.sender, cloud: resolved?.cloud,
          // #1070: receipt reaches the phone before any later message.
          afterReceipt: awaitMediaGroup,
          authorizeCustomerSend: titanDva ? authorizeCustomerSend : undefined,
          amountPaid: payment.amount,
          // Skip automation for entities that don't have booking/order semantics (#173)
          skipAutomation: isOrderPayment || isCampaignPayment || isInvoicePayment,
          // Stage 2 owns durable spend for bookings, reservations, and orders.
          skipCustomerSpend: isBookingPayment || isReservationPayment || isOrderPayment,
          // #167: Direct Giving skips loyalty; ambiguous payment-family fails closed
          skipLoyalty: isGivingPayment || isAmbiguousPayment,
          serviceName, referenceCode,
          currencyCode: paymentCurrencyCode,
          receiptCustomerName: receiptBuyerName,
          receiptItems,
          receiptTax,
          receiptTotalDue,
          receiptBalanceDue,
          translate: proactiveTranslate ? ((text: string) => proactiveTranslate!(text, [businessName, serviceName, referenceCode].filter(Boolean))) : undefined,
        });
      } catch (pcErr) {
        logSafeError(logPrefix, 'post-completion', pcErr);
        Sentry.captureException(pcErr, { tags: { component: 'send-confirmation', operation: 'post-completion' } });
      }
    }
    // #1070: settle (and clean up) any customer media wait not yet awaited.
    await awaitMediaGroup();

    // Post-completion internal effects (loyalty, CRM visit, referral, etc.) are driven
    // by exactly-once RPCs inside handlePostCompletion. The manifest completion for these
    // is atomically coupled: apply_payment_loyalty_once succeeds → loyalty_award is completed
    // in the manifest by post-completion.ts after the RPC returns.
    // Other internal effects (membership, feedback, automation, receipt) are tracked after
    // their actual mutations in post-completion.ts.

    // ── CHECKPOINT 3: Renew before owner notifications and email ──
    const preOwnerNotify = await renewConfirmationClaim(supabase, payment.id, claimToken, logPrefix);
    if (!preOwnerNotify.ok) {
      logger.warn(`${logPrefix} Ownership lost before owner notify: ${preOwnerNotify.reason}`);
      return { status: 'processing', retryable: true };
    }

    // ── 7. Owner notification ──
    // For manifest-initialized payments: each channel runs inside its lifecycle driver.
    // For legacy payments: original code runs unchanged (preserving mock test behavior).
    sideEffectsMayHaveOccurred = true; // owner WhatsApp + email
    if (manifestInitialized) {
      // ── MANIFEST PATH: real effects inside lifecycle drivers ──
      try {
        const te = await import('@/lib/payments/terminal-effects');
        const { data: ownerNotifBooking } = payment.booking_id
          ? await supabase.from('bookings').select('date, time, party_size, guest_name, flow_type, services(name)').eq('id', payment.booking_id).single()
          : { data: null };

        // 7a. owner_notif_inapp — REAL INSERT inside lifecycle
        await te.driveInternalEffect(supabase, payment.id, 'owner_notif_inapp', claimToken, async () => {
          if (skipOwnerAlerts) {
            // #1813: completes with no alert
          } else if (payment.booking_id && ownerNotifBooking?.flow_type === 'payment') {
            const svc = ownerNotifBooking.services as unknown as { name: string } | null;
            await supabase.from('notifications').insert({ business_id: businessId, booking_id: payment.booking_id, type: 'payment', channel: 'whatsapp',
              body: `Payment received: ${svc?.name || 'Payment'} ${referenceCode}. Amount: ${formatCurrency(payment.amount, countryCode)}`, status: 'delivered', delivered_at: new Date().toISOString() });
          } else if (payment.reservation_id && !payment.booking_id) {
            const { createNotification } = await import('@/lib/bot/flows/shared/notifications');
            await createNotification(supabase, { businessId, type: 'booking_confirmation', channel: 'whatsapp', body: `Reservation confirmed (paid): ${serviceName} ${referenceCode}. Amount: ${formatCurrency(payment.amount, countryCode)}` });
          } else if (payment.campaign_id) {
            const { data: don } = await supabase.from('campaign_donations').select('donor_name, reference_code, campaigns(title)').eq('payment_id', payment.id).eq('status', 'success').maybeSingle();
            const ct = (don?.campaigns as unknown as { title: string } | null)?.title || 'Campaign';
            const { createNotification } = await import('@/lib/bot/flows/shared/notifications');
            await createNotification(supabase, { businessId, type: 'payment', channel: 'whatsapp', body: `New donation of ${formatCurrency(payment.amount, countryCode)} for ${ct}${don?.donor_name ? ` from ${don.donor_name}` : ''}. Ref: ${don?.reference_code || referenceCode}` });
          } else if (scanToPay) {
            // #1760 S16a: today's wording for a paid payment, with the link title.
            const { createPaymentNotification } = await import('@/lib/payments/payment-notification');
            await createPaymentNotification(supabase, {
              businessId, paymentId: payment.id,
              body: `Payment received: ${serviceName} ${referenceCode}. Amount: ${formatCurrency(payment.amount, countryCode)}`,
            });
          } else if (isDirectOrderTransfer && payment.order_id) {
            // M394/Phase 2D: Direct order bank transfer → dashboard notification.
            // 'transfer_confirmed'/'dashboard' are not notification_type/channel enum values, so that insert never landed.
            const { createPaymentNotification } = await import('@/lib/payments/payment-notification');
            await createPaymentNotification(supabase, {
              businessId, paymentId: payment.id,
              body: `Bank transfer of ${formatCurrency(payment.amount, countryCode)} confirmed. Ref: ${referenceCode}`,
            });
          }
        });

        // 7b. owner_notif_whatsapp — REAL notifyOwner* inside emission fence
        await te.driveExternalEffect(supabase, payment.id, 'owner_notif_whatsapp', claimToken, async () => {
          // #1760 S16a/S16b: the shop's WhatsApp alert for a Scan to Pay payment comes only from the
          // #511 queue (capture_merchant_notification, M721). This step completes with no send.
          if (scanToPay) return true;
          if (skipOwnerAlerts) return true; // #1813: completes with no alert
          if (!resolved) return false;
          if (payment.booking_id && ownerNotifBooking) {
            if (ownerNotifBooking.flow_type === 'payment') {
              const svc = ownerNotifBooking.services as unknown as { name: string } | null;
              const { notifyOwnerNewPayment } = await import('@/lib/bot/flows/shared/notify-owner');
              await notifyOwnerNewPayment({ paymentId: payment.id, supabase, sender: resolved.sender, businessId, businessName, countryCode, referenceCode, customerName: ownerNotifBooking.guest_name || 'Customer', amount: payment.amount, categoryName: svc?.name || 'Payment' });
            } else {
              const { notifyOwnerNewBooking } = await import('@/lib/bot/flows/shared/notify-owner');
              await notifyOwnerNewBooking({ supabase, sender: resolved.sender, businessId, businessName, countryCode, referenceCode, customerName: ownerNotifBooking.guest_name || 'Customer', date: ownerNotifBooking.date, time: ownerNotifBooking.time, quantity: ownerNotifBooking.party_size || 1, quantityLabel: 'guest(s)', amount: payment.amount });
            }
          } else if (payment.reservation_id && !payment.booking_id) {
            const { data: res } = await supabase.from('reservations').select('guest_name, check_in, check_out, guest_count').eq('id', payment.reservation_id).single();
            if (res) { const ci = new Date(res.check_in + 'T00:00').toLocaleDateString('en-US', { day: 'numeric', month: 'short' }); const co = new Date(res.check_out + 'T00:00').toLocaleDateString('en-US', { day: 'numeric', month: 'short' }); const { notifyOwnerNewBooking } = await import('@/lib/bot/flows/shared/notify-owner'); await notifyOwnerNewBooking({ supabase, sender: resolved.sender, businessId, businessName, countryCode, referenceCode, customerName: res.guest_name || 'Guest', date: ci, time: `→ ${co}`, quantity: res.guest_count || 1, quantityLabel: 'guest(s)', amount: payment.amount }); }
          } else if (payment.invoice_id) {
            const { data: inv } = await supabase.from('invoices').select('reference_code, customer_name').eq('id', payment.invoice_id).single();
            if (inv) { const { notifyOwnerNewInvoicePayment } = await import('@/lib/bot/flows/shared/notify-owner'); await notifyOwnerNewInvoicePayment({ paymentId: payment.id, supabase, sender: resolved.sender, businessId, businessName, countryCode, referenceCode: inv.reference_code || referenceCode, customerName: inv.customer_name || 'Customer', amount: payment.amount, invoiceNumber: inv.reference_code || referenceCode }); }
          } else if (payment.campaign_id) {
            const { data: don } = await supabase.from('campaign_donations').select('donor_name, reference_code, campaigns(title)').eq('payment_id', payment.id).eq('status', 'success').maybeSingle();
            const ct = (don?.campaigns as unknown as { title: string } | null)?.title || 'Campaign';
            const { notifyOwnerNewDonation } = await import('@/lib/bot/flows/shared/notify-owner');
            await notifyOwnerNewDonation({ paymentId: payment.id, supabase, sender: resolved.sender, businessId, businessName, countryCode, referenceCode: don?.reference_code || referenceCode, donorName: don?.donor_name || null, amount: payment.amount, campaignTitle: ct });
          } else if (payment.order_id) {
            // #889: orders have no delivery_name and order_items no product_name; the old select failed.
            const { data: ord } = await supabase.from('orders').select(`reference_code, delivery_address, ${ORDER_ITEMS_SELECT}`).eq('id', payment.order_id).single();
            if (ord) { const its = toOrderLineItems(ord.order_items).map(i => ({ name: i.name, quantity: i.quantity, price: i.lineTotal })); const { notifyOwnerNewOrder } = await import('@/lib/bot/flows/shared/notify-owner'); await notifyOwnerNewOrder({ supabase, sender: resolved.sender, businessId, businessName, countryCode, referenceCode: ord.reference_code || referenceCode, customerName: receiptBuyerName || 'Customer', items: its, totalAmount: payment.amount, deliveryAddress: ord.delivery_address || undefined }); }
          }
          return true;
        });

        // 7c. owner_notif_email — REAL sendEmail inside emission fence
        await te.driveExternalEffect(supabase, payment.id, 'owner_notif_email', claimToken, async () => {
          if (skipOwnerAlerts) return true; // #1813: completes with no alert
          const { data: biz } = await supabase.from('businesses').select('owner_id').eq('id', businessId).single();
          if (biz?.owner_id) {
            const { data: ownerProfile } = await supabase.from('profiles').select('email').eq('id', biz.owner_id).single();
            if (ownerProfile?.email && !await hasMerchantNotificationIntent(supabase, { businessId, channel: 'email', address: ownerProfile.email, event: 'payment', sourceTable: 'payments', sourceId: payment.id })) {
              const { sendEmail } = await import('@/lib/email/client');
              const { paymentReceivedEmail } = await import('@/lib/email/templates');
              await sendEmail({ to: ownerProfile.email, ...paymentReceivedEmail(businessName, formatCurrency(payment.amount, countryCode), serviceName) });
            }
          }
          return true;
        });
      } catch (err) { logSafeError(logPrefix, 'owner-notification-manifest', err); }

      // R4-B1: customer_order_email — direct order bank transfer confirmation email
      if (!titanDva && isDirectOrderTransfer && directOrderCustomerEmail) {
        try {
          const teEmail = await import('@/lib/payments/terminal-effects');
          await teEmail.driveExternalEffect(supabase, payment.id, 'customer_order_email', claimToken, async () => {
            const { sendEmail } = await import('@/lib/email/client');
            const { businessNotificationEmail } = await import('@/lib/email/templates');
            const amtFmt = formatCurrency(payment.amount, countryCode);
            const { html } = businessNotificationEmail({
              businessName: businessName || 'Business',
              title: 'Payment Confirmed',
              message: `Your bank transfer has been verified and your order is confirmed. Thank you!`,
              details: { 'Amount': amtFmt, 'Reference': referenceCode },
            });
            // R5-B1: Inspect sendEmail result — failed delivery must NOT be recorded as completed
            const emailResult = await sendEmail({
              to: directOrderCustomerEmail!,
              subject: `Payment Confirmed - ${businessName || 'Business'}`,
              html,
            });
            if (!(emailResult as any)?.success) {
              throw new Error(`customer_order_email delivery failed: ${JSON.stringify((emailResult as any)?.error || 'unknown')}`);
            }
            return true;
          });
        } catch (emailErr) { logSafeError(logPrefix, 'customer-order-email', emailErr); }
      }

      // #1760 S16a: Scan to Pay emailed receipt (wording approved by the Owner at #1760 r6), same
      // effect key as the other single emailed receipts. Only to the address the customer typed.
      if (!titanDva && scanToPay && scanToPayEmail) {
        try {
          const teScan = await import('@/lib/payments/terminal-effects');
          await teScan.driveExternalEffect(supabase, payment.id, 'customer_order_email', claimToken, async () => {
            const { sendEmail } = await import('@/lib/email/client');
            const { scanToPayReceiptEmail } = await import('@/lib/email/templates');
            const emailResult = await sendEmail({
              to: scanToPayEmail!,
              ...scanToPayReceiptEmail({
                businessName: businessName || 'Business',
                amount: formatCurrency(payment.amount, countryCode),
                reference: referenceCode,
                businessLogoUrl: scanToPayLogoUrl,
                whitelabel: isWl,
              }),
            });
            // Failed delivery is never recorded as sent.
            if (!emailResult?.success) throw new Error('scan_to_pay_receipt_email_send_failed');
            return true;
          });
        } catch (emailErr) { logSafeError(logPrefix, 'scan-to-pay-receipt-email', emailErr); }
      }

      // #1201 step 2: web shop emailed receipt (wording approved 2026-12-17), same effect key.
      if (!titanDva && !isDirectOrderTransfer && webOrderReceiptEmailTo && payment.order_id) {
        try {
          const teWeb = await import('@/lib/payments/terminal-effects');
          await teWeb.driveExternalEffect(supabase, payment.id, 'customer_order_email', claimToken, async () => {
            const { sendWebOrderReceiptEmail } = await import('@/lib/shop/web-order-receipt-email');
            await sendWebOrderReceiptEmail({
              to: webOrderReceiptEmailTo!, paymentId: payment.id, orderId: payment.order_id!,
              businessName: businessName || 'Business', amount: formatCurrency(payment.amount, countryCode), referenceCode,
            });
            return true;
          });
        } catch (emailErr) { logSafeError(logPrefix, 'web-order-receipt-email', emailErr); }
      }
    } else if (!skipOwnerAlerts) {
      // ── LEGACY PATH: original section 7 code unchanged for mock test compatibility ──
      try {
        if (payment.booking_id) {
          const { data: ownerNotifBooking } = await supabase.from('bookings')
            .select('date, time, party_size, guest_name, flow_type, services(name)')
            .eq('id', payment.booking_id).single();

          if (ownerNotifBooking && ownerNotifBooking.flow_type === 'payment') {
            const svc = ownerNotifBooking.services as unknown as { name: string } | null;
            try {
              const { error: notifErr } = await supabase.from('notifications').insert({
                business_id: businessId, booking_id: payment.booking_id, type: 'payment', channel: 'whatsapp',
                body: `Payment received: ${svc?.name || 'Payment'} ${referenceCode}. Amount: ${formatCurrency(payment.amount, countryCode)}`,
                status: 'delivered', delivered_at: new Date().toISOString(),
              });
              if (notifErr) logSafeError(logPrefix, 'payment-in-app-notification-insert', notifErr);
            } catch (notifEx) { logSafeError(logPrefix, 'payment-in-app-notification', notifEx); }

            if (resolved) {
              const { notifyOwnerNewPayment } = await import('@/lib/bot/flows/shared/notify-owner');
              await notifyOwnerNewPayment({ paymentId: payment.id, supabase, sender: resolved.sender, businessId, businessName, countryCode,
                referenceCode, customerName: ownerNotifBooking.guest_name || 'Customer', amount: payment.amount, categoryName: svc?.name || 'Payment' });
            }
          } else if (ownerNotifBooking && resolved) {
            const { notifyOwnerNewBooking } = await import('@/lib/bot/flows/shared/notify-owner');
            await notifyOwnerNewBooking({ supabase, sender: resolved.sender, businessId, businessName, countryCode,
              referenceCode, customerName: ownerNotifBooking.guest_name || 'Customer',
              date: ownerNotifBooking.date, time: ownerNotifBooking.time,
              quantity: ownerNotifBooking.party_size || 1, quantityLabel: 'guest(s)', amount: payment.amount });
          }
        }
        if (payment.reservation_id && !payment.booking_id && resolved) {
          const { notifyOwnerNewBooking } = await import('@/lib/bot/flows/shared/notify-owner');
          const { data: reservation } = await supabase.from('reservations').select('guest_name, check_in, check_out, guest_count').eq('id', payment.reservation_id).single();
          if (reservation) {
            const checkIn = new Date(reservation.check_in + 'T00:00').toLocaleDateString('en-US', { day: 'numeric', month: 'short' });
            const checkOut = new Date(reservation.check_out + 'T00:00').toLocaleDateString('en-US', { day: 'numeric', month: 'short' });
            await notifyOwnerNewBooking({ supabase, sender: resolved.sender, businessId, businessName, countryCode, referenceCode, customerName: reservation.guest_name || 'Guest', date: checkIn, time: `→ ${checkOut}`, quantity: reservation.guest_count || 1, quantityLabel: 'guest(s)', amount: payment.amount });
          }
          const { createNotification } = await import('@/lib/bot/flows/shared/notifications');
          createNotification(supabase, { businessId, type: 'booking_confirmation', channel: 'whatsapp', body: `Reservation confirmed (paid): ${serviceName} ${referenceCode}. Amount: ${formatCurrency(payment.amount, countryCode)}` }).catch(err => logSafeError(logPrefix, 'reservation-in-app-notification', err));
        }
        if (payment.invoice_id && resolved) {
          const { notifyOwnerNewInvoicePayment } = await import('@/lib/bot/flows/shared/notify-owner');
          const { data: invoice } = await supabase.from('invoices').select('reference_code, customer_name, customer_phone').eq('id', payment.invoice_id).single();
          if (invoice) { notifyOwnerNewInvoicePayment({ paymentId: payment.id, supabase, sender: resolved.sender, businessId, businessName, countryCode, referenceCode: invoice.reference_code || referenceCode, customerName: invoice.customer_name || 'Customer', amount: payment.amount, invoiceNumber: invoice.reference_code || referenceCode }).catch(err => logSafeError(logPrefix, 'invoice-owner-notify', err)); }
        }
        if (payment.campaign_id && resolved) {
          const { notifyOwnerNewDonation } = await import('@/lib/bot/flows/shared/notify-owner');
          const { data: donation } = await supabase.from('campaign_donations').select('donor_name, reference_code, campaigns(title)').eq('payment_id', payment.id).eq('status', 'success').maybeSingle();
          const campaignTitle = (donation?.campaigns as unknown as { title: string } | null)?.title || 'Campaign';
          notifyOwnerNewDonation({ paymentId: payment.id, supabase, sender: resolved.sender, businessId, businessName, countryCode, referenceCode: donation?.reference_code || referenceCode, donorName: donation?.donor_name || null, amount: payment.amount, campaignTitle }).catch(err => logSafeError(logPrefix, 'donation-owner-notify', err));
          const { createNotification } = await import('@/lib/bot/flows/shared/notifications');
          createNotification(supabase, { businessId, type: 'payment', channel: 'whatsapp', body: `New donation of ${formatCurrency(payment.amount, countryCode)} for ${campaignTitle}${donation?.donor_name ? ` from ${donation.donor_name}` : ''}. Ref: ${donation?.reference_code || referenceCode}` }).catch(err => logSafeError(logPrefix, 'campaign-in-app-notification', err));
        }
        if (payment.order_id && resolved) {
          const { notifyOwnerNewOrder } = await import('@/lib/bot/flows/shared/notify-owner');
          // #889: same fix as the manifest path above.
          const { data: order } = await supabase.from('orders').select(`reference_code, delivery_address, ${ORDER_ITEMS_SELECT}`).eq('id', payment.order_id).single();
          if (order) {
            const items = toOrderLineItems(order.order_items).map(i => ({ name: i.name, quantity: i.quantity, price: i.lineTotal }));
            notifyOwnerNewOrder({ supabase, sender: resolved.sender, businessId, businessName, countryCode, referenceCode: order.reference_code || referenceCode, customerName: receiptBuyerName || 'Customer', items, totalAmount: payment.amount, deliveryAddress: order.delivery_address || undefined }).catch(err => logSafeError(logPrefix, 'order-owner-notify', err));
          }
        }
        try {
          const { data: biz } = await supabase.from('businesses').select('owner_id').eq('id', businessId).single();
          if (biz?.owner_id) {
            const { data: ownerProfile } = await supabase.from('profiles').select('email').eq('id', biz.owner_id).single();
            if (ownerProfile?.email && !await hasMerchantNotificationIntent(supabase, { businessId, channel: 'email', address: ownerProfile.email, event: 'payment', sourceTable: 'payments', sourceId: payment.id })) {
              const { sendEmail } = await import('@/lib/email/client');
              const { paymentReceivedEmail } = await import('@/lib/email/templates');
              await sendEmail({ to: ownerProfile.email, ...paymentReceivedEmail(businessName, formatCurrency(payment.amount, countryCode), serviceName) });
            }
          }
        } catch (emailErr) { logSafeError(logPrefix, 'owner-email', emailErr); }
      } catch (notifyErr) { logSafeError(logPrefix, 'owner-notification', notifyErr); }
    }

    // ── 7d. In-app notification for paid families the section above does not cover ──
    // Orders (card, saved card, bank transfer), invoices and non-payment-flow bookings
    // (appointments, scheduling, tickets, classes). Outside the manifest so the manifest
    // contents stay unchanged; idempotent per payment, never throws.
    const inappCoveredAbove = (payment.booking_id && bookingFlowType === 'payment')
      || (payment.reservation_id && !payment.booking_id)
      || payment.campaign_id
      || isDirectOrderTransfer;
    if (!skipOwnerAlerts && !inappCoveredAbove && businessId && (payment.order_id || payment.invoice_id || payment.booking_id)) {
      const { createPaymentNotification } = await import('@/lib/payments/payment-notification');
      const label = payment.order_id ? 'Order' : payment.invoice_id ? 'Invoice' : serviceName;
      await createPaymentNotification(supabase, {
        businessId, paymentId: payment.id, bookingId: payment.booking_id,
        body: `Payment received: ${label} ${referenceCode}. Amount: ${formatCurrency(payment.amount, countryCode)}`,
      });
    }

    // ── CHECKPOINT 4: Renew before customer emails, donation receipt (tickets: 4a above) ──
    const preTickets = await renewConfirmationClaim(supabase, payment.id, claimToken, logPrefix);
    if (!preTickets.ok) {
      logger.warn(`${logPrefix} Ownership lost before tickets/emails: ${preTickets.reason}`);
      return { status: 'processing', retryable: true };
    }
    sideEffectsMayHaveOccurred = true; // customer email, donation receipt

    // ── 8b. Send email confirmation — always send if guest has email (WhatsApp + email) ──
    if (payment.booking_id && bookingFlowType !== 'ticketing') {
      try {
        const { data: emailBooking } = await supabase
          .from('bookings')
          .select('guest_email, guest_name, date, time, party_size')
          .eq('id', payment.booking_id)
          .single();
        const guestEmail = emailBooking?.guest_email || null;
        if (guestEmail) {
          const { sendEmail } = await import('@/lib/email/client');
          const { bookingConfirmationEmail } = await import('@/lib/email/templates');
          // Generate Google Calendar URL for the email button
          let googleCalUrl: string | undefined;
          if (emailBooking?.date && emailBooking?.time) {
            const { generateGoogleCalendarUrl, buildCalendarEvent } = await import('@/lib/calendar/generate-links');
            const calEvent = buildCalendarEvent({
              businessName,
              businessAddress: bookingAddress,
              serviceName,
              referenceCode,
              date: emailBooking.date,
              time: emailBooking.time,
              durationMinutes: bookingDuration || 60,
            });
            if (calEvent) {
              googleCalUrl = generateGoogleCalendarUrl(calEvent);
            }
          }
          // Slice 5B: Translate email labels if non-English customer
          let bookingEmailLabels: import('@/lib/email/localize-email').BookingEmailLabels | undefined;
          let bookingWrapperLabels: import('@/lib/email/localize-email').EmailWrapperLabels | undefined;
          if (proactiveTranslate) {
            try {
              const { translateLabels, DEFAULT_BOOKING_LABELS, DEFAULT_WRAPPER_LABELS } = await import('@/lib/email/localize-email');
              const l10n = await resolveProactiveLocalization(supabase, customerPhone!, businessId!);
              if (l10n.language !== 'en') {
                bookingEmailLabels = await translateLabels(DEFAULT_BOOKING_LABELS, l10n, [businessName, referenceCode]) as unknown as typeof DEFAULT_BOOKING_LABELS;
                const { localizeWrapperLabels } = await import('@/lib/email/localize-email');
                bookingWrapperLabels = await localizeWrapperLabels(l10n);
              }
            } catch { /* fail closed to English */ }
          }
          const emailContent = bookingConfirmationEmail({
            firstName: emailBooking?.guest_name?.split(' ')[0] || 'there',
            businessName,
            date: emailBooking?.date || '',
            time: emailBooking?.time || '',
            quantity: emailBooking?.party_size || 1,
            referenceCode,
            amount: payment.amount,
            formattedAmount: formatCurrency(payment.amount, countryCode),
            quantityLabel: 'Guest(s)',
            confirmationEmoji: '✅',
            googleCalendarUrl: googleCalUrl,
            whitelabel: isWl,
            labels: bookingEmailLabels,
            wrapperLabels: bookingWrapperLabels,
          });
          const sendBookingEmail = async () => {
            const result = await sendEmail({ to: guestEmail, ...emailContent });
            if (!result.success) throw new Error('booking_email_send_failed');
            return true;
          };
          if (manifestInitialized) {
            const te = await import('@/lib/payments/terminal-effects');
            const effect = await te.driveExternalEffect(
              supabase, payment.id, 'customer_booking_email', claimToken, sendBookingEmail,
            );
            if (!effect.ok) throw new Error(effect.error);
          } else {
            await sendBookingEmail();
          }
          logger.info(`${logPrefix} Email confirmation sent`);
        }
      } catch (emailErr) {
        logSafeError(logPrefix, 'email-confirmation', emailErr);
      }
    }

    // ── 8c. Send email receipt for campaign donations ──
    if (payment.campaign_id) {
      try {
        // Payment-scoped lookup (#173)
        const { data: donation } = await supabase
          .from('campaign_donations')
          .select('donor_name, donor_phone, reference_code, campaigns(title)')
          .eq('payment_id', payment.id)
          .eq('status', 'success')
          .maybeSingle();

        if (donation?.donor_phone) {
          // Look up donor email from profiles via phone
          const phoneP = donation.donor_phone.startsWith('+') ? donation.donor_phone : `+${donation.donor_phone}`;
          const phoneN = donation.donor_phone.startsWith('+') ? donation.donor_phone.slice(1) : donation.donor_phone;
          const { data: donorProfile } = await supabase
            .from('profiles')
            .select('email')
            .or(`phone.eq.${sanitizeFilterValue(phoneP)},phone.eq.${sanitizeFilterValue(phoneN)}`)
            .limit(1)
            .maybeSingle();

          const donorEmail = donorProfile?.email || null;
          if (donorEmail) {
            const campaignTitle = (donation.campaigns as unknown as { title: string } | null)?.title || 'Campaign';
            const { sendEmail } = await import('@/lib/email/client');
            const { donationReceiptEmail } = await import('@/lib/email/templates');
            // Slice 5B: Translate donation email labels
            let donationEmailLabels: import('@/lib/email/localize-email').DonationEmailLabels | undefined;
            let donationWrapperLabels: import('@/lib/email/localize-email').EmailWrapperLabels | undefined;
            if (proactiveTranslate) {
              try {
                const { translateLabels: tl, DEFAULT_DONATION_LABELS, DEFAULT_WRAPPER_LABELS: DWL } = await import('@/lib/email/localize-email');
                const l10n = await resolveProactiveLocalization(supabase, customerPhone!, businessId!);
                if (l10n.language !== 'en') {
                  donationEmailLabels = await tl(DEFAULT_DONATION_LABELS, l10n, [businessName, campaignTitle, referenceCode]) as unknown as typeof DEFAULT_DONATION_LABELS;
                  const { localizeWrapperLabels: lwl } = await import('@/lib/email/localize-email');
                  donationWrapperLabels = await lwl(l10n);
                }
              } catch { /* fail closed to English */ }
            }
            const emailContent = donationReceiptEmail({
              donorName: donation.donor_name || 'Donor',
              businessName,
              campaignTitle,
              formattedAmount: formatCurrency(payment.amount, countryCode),
              referenceCode: donation.reference_code || referenceCode,
              whitelabel: isWl,
              labels: donationEmailLabels,
              wrapperLabels: donationWrapperLabels,
            });
            const sendDonationEmail = async () => {
              const result = await sendEmail({ to: donorEmail, ...emailContent });
              if (!result.success) throw new Error('donation_receipt_email_send_failed');
              return true;
            };
            if (manifestInitialized) {
              const te = await import('@/lib/payments/terminal-effects');
              const effect = await te.driveExternalEffect(
                supabase, payment.id, 'donation_receipt_email', claimToken, sendDonationEmail,
              );
              if (!effect.ok) throw new Error(effect.error);
            } else {
              await sendDonationEmail();
            }
            logger.info(`${logPrefix} Donation receipt email sent`);
          }
        }
      } catch (donationEmailErr) {
        logSafeError(logPrefix, 'donation-receipt-email', donationEmailErr);
      }
    }

    // ── Bridge the customer delivery subsystem's durable outcome ──
    // Migration 342 owns the customer WhatsApp emission fence. The manifest mirrors
    // its persisted outcome and never calls the provider a second time.
    // CRITICAL: Do NOT terminalize customer_whatsapp when whatsappOriginMissingChannel
    // is true — the claim is about to be released for retry. Bridging an empty delivery
    // set to "failed" would create a stale terminal state that survives the retry.
    if (manifestInitialized && !whatsappOriginMissingChannel) {
      try {
        const te = await import('@/lib/payments/terminal-effects');
        const { data: deliveryRows, error: deliveryReadError } = await supabase
          .from('payment_confirmation_deliveries')
          .select('delivery_status')
          .eq('payment_id', payment.id);
        if (deliveryReadError) throw new Error(`customer_delivery_read_failed:${deliveryReadError.message}`);
        const statuses = (deliveryRows || []).map(row => row.delivery_status as string);
        // Only bridge a terminal outcome when there are actual delivery attempts.
        // An empty delivery set means the send was never attempted (channel unavailable
        // or non-WhatsApp flow) — NOT a delivery failure.
        if (statuses.length > 0) {
          const outcome = statuses.some(s => ['accepted', 'sent', 'delivered', 'read'].includes(s))
            ? 'completed'
            : statuses.some(s => ['sending', 'indeterminate'].includes(s))
              ? 'indeterminate'
              : 'failed';
          // A DVA recipient denial before the provider call is known no-send.
          // Preserve the pending manifest for canonical retry, while retaining
          // any already accepted or indeterminate delivery evidence.
          if (!titanRecipientBlocked || outcome !== 'failed') {
            const bridge = await te.bridgeExternalEffect(
              supabase, payment.id, 'customer_whatsapp', claimToken, outcome, 'delivery_subsystem_terminal_state',
            );
            if (!bridge.ok) throw new Error(bridge.error);
          }
        }
        // If no delivery rows AND customer_whatsapp is not in the manifest
        // (non-WhatsApp flow without sender), this is a no-op — correct behavior.
      } catch (effectErr) {
        logger.warn(`${logPrefix} Customer delivery bridge failed:`, effectErr);
      }
    }

    // ── CHECKPOINT 5: Renew before session mutation and finalization ──
    const preFinalize = await renewConfirmationClaim(supabase, payment.id, claimToken, logPrefix);
    if (!preFinalize.ok) {
      logger.warn(`${logPrefix} Ownership lost before session/finalize: ${preFinalize.reason}`);
      return { status: 'processing', retryable: true };
    }

    // ── 9. Deactivate the payment-waiting session ──
    // The REAL session mutation happens inside the manifest lifecycle driver.
    if (manifestInitialized) {
      try {
        const te = await import('@/lib/payments/terminal-effects');
        await te.driveInternalEffect(supabase, payment.id, 'session_deactivation', claimToken, async () => {
          // REAL MUTATION inside lifecycle authority
          if (customerPhone && !exactEntityFamily) {
            await supabase
              .from('bot_sessions')
              .update({ is_active: false, current_step: 'complete' })
              .or(`whatsapp_number.eq.${sanitizeFilterValue(stripPlus(customerPhone))},whatsapp_number.eq.+${sanitizeFilterValue(stripPlus(customerPhone))}`)
              .eq('business_id', businessId)
              .eq('is_active', true)
              .in('current_step', ['await_invoice_payment', 'await_donation_payment']);
          }
        });
      } catch { /* non-fatal */ }
    } else {
      // Legacy path: no manifest, execute directly
      if (customerPhone && !exactEntityFamily) {
        await supabase
          .from('bot_sessions')
          .update({ is_active: false, current_step: 'complete' })
          .or(`whatsapp_number.eq.${sanitizeFilterValue(stripPlus(customerPhone))},whatsapp_number.eq.+${sanitizeFilterValue(stripPlus(customerPhone))}`)
          .eq('business_id', businessId)
          .eq('is_active', true)
          .in('current_step', ['await_invoice_payment', 'await_donation_payment']);
      }
    }

    // ── 10. Finalize: mark confirmation as successfully completed ──
    // #219: WhatsApp-origin missing channel — do NOT finalize (would falsely set confirmation_sent_at).
    // Release the claim so a later retry (after channel context is repaired) can succeed.
    if ((whatsappOriginMissingChannel || titanRecipientBlocked) && !leftNumberReceiptEnded) {
      logger.warn(`${logPrefix} WhatsApp-origin missing channel — releasing claim for retry, not finalizing`);
      await releaseConfirmationClaim(supabase, payment.id, claimToken, logPrefix);
      return { status: 'retryable_failed', retryable: true, reason: 'whatsapp_origin_missing_channel' };
    }

    // For ticketing bookings, only finalize if ticket inventory + rows are complete.
    if (!ticketStateComplete) {
      logger.warn(`${logPrefix} Ticket state incomplete — not finalizing confirmation claim`);
      return { status: 'retryable_failed', retryable: true, reason: 'ticket_state_incomplete' };
    }

    // r5 §6.1 (S6a): the receipt cannot go out on the shop's left number — its window is over or its key is
    // gone, Meta refused it there for good, or it was only rate-limited (or blocked before sending) on every
    // attempt allowed (S6a follow-up 1). Everything else above has run; never marked sent. Rate-limited with
    // attempts left: released and tried again, never finalized without the receipt or the alert.
    const leftState = resolved?.retiredPass && !leftNumberReceiptEnded ? await leftNumberReceiptState(supabase, payment.id) : 'other';
    if (leftState === 'retry') {
      logger.warn(`${logPrefix} Receipt on the left number not sent yet — releasing claim to try again`);
      await releaseConfirmationClaim(supabase, payment.id, claimToken, logPrefix);
      return { status: 'retryable_failed', retryable: true, reason: 'left_number_receipt_retry' };
    }
    if (leftNumberReceiptEnded || leftState === 'refused' || leftState === 'exhausted') {
      return endLeftNumberReceipt(supabase, {
        paymentId: payment.id, businessId: businessId!, claimToken, logPrefix,
        customer: (customerPhone ? await getCustomerName(supabase, customerPhone) : null) || customerPhone || 'your customer',
        amount: formatCurrency(payment.amount, countryCode), reference: referenceCode || payment.id,
      });
    }
    // #963: after-booking client intake form (separate lifecycle, non-blocking).
    // Sent once, only for a confirmed booking whose service links an after-booking
    // form, and only inside the client's 24-hour window, on the channel the
    // confirmation just used. Never affects the confirmation result.
    // A left number carries the receipt only (r5 §6.1): no intake form.
    if (payment.booking_id && !resolved?.retiredPass) {
      try {
        const { deliverAfterBookingIntake } = await import('@/lib/intake/send');
        const sameChannel = resolved;
        await deliverAfterBookingIntake(supabase, payment.booking_id, sameChannel
          ? { resolver: { resolveByBusinessId: async () => sameChannel } }
          : {});
      } catch (intakeErr) {
        logSafeError(logPrefix, 'booking-intake', intakeErr);
      }
    }


    // A left number carries the receipt only (r5 §6.1): no follow-up or card offer on it.
    if (resolved && customerPhone && businessId && !resolved.retiredPass && await authorizeCustomerSend()) {
      const { startTransactionFollowup } = await import('@/lib/bot/transaction-followups');
      await startTransactionFollowup(supabase, {
        completionKey: `payment:${payment.id}`, businessId, phone: customerPhone,
        channelId: resolved.channel.id, kind: nextStepsKind, lang: proactiveLanguage,
        paymentId: payment.id, waitForCard: true,
      });
    }

    const finalizeResult = await finalizeConfirmationClaim(supabase, payment.id, claimToken, logPrefix);
    if (!finalizeResult.ok) {
      return { status: 'retryable_failed', retryable: true, reason: 'confirmation_finalize_failed' };
    }

    // A left number carries the receipt only (r5 §6.1): nothing resumes on it.
    if (!resolved?.retiredPass) {
      try {
        const { resumePaidTransactionFollowup } = await import('@/lib/payments/transaction-followup');
        await resumePaidTransactionFollowup(supabase, payment.id);
      } catch (followupError) { logSafeError(logPrefix, 'transaction-followup', followupError); }
    }

    return { status: 'completed' };

  } catch (err) {
    logSafeError(logPrefix, 'send-confirmation', err);
    Sentry.captureException(err, { tags: { component: 'send-confirmation', operation: 'send-confirmation' } });

    if (!sideEffectsMayHaveOccurred) {
      await releaseConfirmationClaim(supabase, payment.id, claimToken, logPrefix);
    } else {
      logger.warn(`${logPrefix} External sends occurred — leaving claim for stale recovery, not releasing`);
    }
    return { status: 'retryable_failed', retryable: true, reason: 'send_confirmation_error' };
  }

  } catch (outerErr) {
    logSafeError(logPrefix, 'confirmation-outer', outerErr);
    Sentry.captureException(outerErr, { tags: { component: 'send-confirmation', operation: 'confirmation-outer' } });

    if (!sideEffectsMayHaveOccurred) {
      await releaseConfirmationClaim(supabase, payment.id, claimToken, logPrefix);
    } else {
      logger.warn(`${logPrefix} Side effects may have occurred — leaving claim for stale recovery, not releasing`);
    }
    return { status: 'retryable_failed', retryable: true, reason: 'confirmation_outer_error' };
  }
}

// ─── #1760 S16a: Scan to Pay (payment link) confirmation context ───

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

/** A payment made through a payment link and linked to no booking, order, invoice, reservation or campaign. */
function isLinkOnlyPayment(payment: PaymentForConfirmation, meta: Record<string, unknown>): boolean {
  return typeof meta.payment_link_id === 'string' && meta.payment_link_id.length > 0
    && !payment.booking_id && !payment.invoice_id && !payment.campaign_id
    && !payment.reservation_id && !payment.order_id && !meta.order_id;
}

type ScanToPayContext =
  | { status: 'lookup_failed' }
  | { status: 'mismatch' }
  | { status: 'ok'; businessId: string; businessName: string | null; countryCode: string | null; logoUrl: string | undefined;
      linkTitle: string | null; reference: string; customerEmail: string | null; customerName: string | null };

/**
 * The shop is the payment row's own business, and it must equal the link's business. A missing
 * link, a malformed link id or another shop's link is a mismatch (nothing is sent); a failed read
 * is retried.
 */
async function resolveScanToPay(
  supabase: SupabaseClient, paymentId: string, meta: Record<string, unknown>,
): Promise<ScanToPayContext> {
  const linkId = String(meta.payment_link_id);
  if (!UUID_RE.test(linkId)) return { status: 'mismatch' };
  const { data: pay, error: payError } = await supabase.from('payments')
    .select('business_id, gateway_reference').eq('id', paymentId).maybeSingle();
  if (payError) return { status: 'lookup_failed' };
  if (!pay?.business_id) return { status: 'mismatch' };
  const { data: link, error: linkError } = await supabase.from('payment_links')
    .select('business_id, title').eq('id', linkId).maybeSingle();
  if (linkError) return { status: 'lookup_failed' };
  if (!link || link.business_id !== pay.business_id) return { status: 'mismatch' };
  const { data: biz, error: bizError } = await supabase.from('businesses')
    .select('name, country_code, logo_url').eq('id', pay.business_id).maybeSingle();
  if (bizError || !biz) return { status: 'lookup_failed' };
  const email = typeof meta.customer_email === 'string' ? meta.customer_email.trim() : '';
  const name = typeof meta.customer_name === 'string' ? meta.customer_name.trim() : '';
  return {
    status: 'ok',
    businessId: pay.business_id as string,
    businessName: (biz.name as string | null) ?? null,
    countryCode: (biz.country_code as string | null) ?? null,
    logoUrl: (biz.logo_url as string | null) || undefined,
    linkTitle: (link.title as string | null) ?? null,
    reference: (pay.gateway_reference as string | null) || paymentId,
    // Only a real typed address; the provider placeholder is never stored (route S16c).
    customerEmail: email && EMAIL_RE.test(email) && !email.toLowerCase().endsWith('@pay.waaiio.com') ? email : null,
    customerName: name || null,
  };
}
