/**
 * Automatic pickup of provider refunds and chargebacks on sales Waaiio holds
 * (chargeback pickup r8, Owner B/F 2026-12-28).
 *
 * The Stripe and Paystack webhooks call in here after their top-up branches. A
 * picked-up event goes to the existing report function (svc_report_outside_refund,
 * M572/M609), which decides custody itself: a merchant-connected sale answers
 * `not_held` and nothing is written. Nothing here changes fees, amounts or routing.
 *
 * Error policy (F7): a transient failure (database, provider read) answers
 * 'retry' so the webhook returns 500 and the provider sends it again. Fixed
 * refusals and every case the requirements leave unverified end in a Sentry
 * error and no hold (F7a), never a guess.
 *
 * Staff alert (B5): one email to DISPUTE_ALERT_ADDRESS when an event is first
 * stored as held (`reported`, `deferred` under F6a rule 1, or a `deferred`
 * dispute), one when the hourly re-match promotes an event that was not alerted
 * when stored, and one per case that needs manual handling, including an event
 * with no id or no sale reference (F7a: nothing fails silently). A replay sends nothing.
 * The deferred-dispute and promotion alerts are a coordinator decision under the
 * delegated B/F (2026-12-28), following B5's intent: Paystack gives a short window
 * to answer a dispute.
 */
import * as Sentry from '@sentry/nextjs';
import type { SupabaseClient } from '@supabase/supabase-js';
import { sendEmail } from '@/lib/email/client';
import { wrap, p, esc } from '@/lib/email/templates';
import { formatCurrencyCode } from '@/lib/constants';
import { logger } from '@/lib/logger';
import { reportFailure } from '@/lib/observability/report-failure';
import { stripeReadList } from '@/lib/payments/stripe';
import { DISPUTE_ALERT_ADDRESS } from '@/lib/payments/refund-approval-notify';

export type PickupGateway = 'stripe' | 'paystack';
export type PickupKind = 'refund' | 'dispute';
/** 'ok' → HTTP 200; 'retry' → HTTP 500 so the provider sends the event again. */
export type PickupResult = 'ok' | 'retry';

/** F6: currencies with two decimals whose provider minor units are ÷ 100. */
export const PICKUP_CURRENCIES: ReadonlySet<string> = new Set(['NGN', 'GHS', 'KES', 'ZAR', 'USD', 'GBP', 'CAD', 'EUR']);

/** The admin page staff resolve events on (B5 link). */
export const PROVIDER_REFUNDS_ADMIN_URL = 'https://admin.waaiio.com/provider-refunds';

/** The report function's fixed refusals (F7): Sentry and 200, never a retry. */
const FIXED_REFUSALS = ['outside_refund_invalid', 'outside_refund_payment_not_found', 'outside_refund_currency_review'];

/** In-app and Waaiio Delivery refund states that count as active (M609:1159–1171, payment_has_active_refund). */
const ACTIVE_REFUND_STATES = ['pending', 'provider_pending', 'provider_ambiguous', 'provider_success_unfinalized', 'awaiting_approval'];
const ACTIVE_DELIVERY_REFUND_STATES = ['pending', 'dispatched', 'provider_pending', 'provider_ambiguous'];

export const SALE_COLUMNS = 'id, amount, waaiio_delivery_amount, currency, business_id, gateway';
export type PickupSale = {
  id: string; amount: number | string; waaiio_delivery_amount: number | string | null;
  currency: string | null; business_id: string | null; gateway: string | null;
};

class TransientPickupError extends Error {}

/** numeric(20,2) major units → integer minor units (exact for two-decimal values, as refund-handler F54). */
function toMinor(value: number | string | null | undefined): number {
  return Math.round(Number(value ?? 0) * 100);
}

function minorToText(minor: number): string {
  return (minor / 100).toFixed(2);
}

function fail(op: string, gateway: PickupGateway, message: string, extra: Record<string, unknown> = {}, paymentId?: string | null) {
  reportFailure(new Error(message), { area: 'payment_webhook', op: `${gateway}.${op}`, gateway, paymentId: paymentId ?? null });
  logger.error(`[OUTSIDE-REFUND] ${message}`, { gateway, op, ...extra });
}

/** The shop's name for the alert; the business id when it cannot be read (the alert never fails on it). */
async function shopName(service: SupabaseClient, businessId: string | null): Promise<string> {
  if (!businessId) return 'unknown shop';
  try {
    const { data } = await service.from('businesses').select('name').eq('id', businessId).maybeSingle();
    return (data?.name as string | undefined) || businessId;
  } catch {
    return businessId;
  }
}

/**
 * B5: one email to staff. No customer data: shop, amount, provider, kind and the
 * admin link only. Never throws; a failed send goes to Sentry. The idempotency key
 * is the provider's own id, so a resend within the mail provider's window is dropped too.
 */
export async function sendPickupAlert(service: SupabaseClient, alert: {
  gateway: PickupGateway; kind: PickupKind; providerId: string | null; sale: PickupSale | null; minor: number | null; currency: string | null; manual: boolean;
  /** F7a: when the event has no provider id, what keys the alert instead (a reference or charge id); none → no key. */
  fallbackKey?: string | null;
}): Promise<'sent' | 'failed'> {
  try {
    const shop = alert.sale ? await shopName(service, alert.sale.business_id) : 'a sale Waaiio could not identify';
    const currency = alert.currency || alert.sale?.currency || '';
    const amount = alert.minor !== null && currency ? formatCurrencyCode(alert.minor / 100, currency) : 'amount unknown';
    const provider = alert.gateway === 'stripe' ? 'Stripe' : 'Paystack';
    const subject = alert.manual
      ? `Provider ${alert.kind} on ${shop}: needs manual handling`
      : `Provider ${alert.kind} on ${shop}: ${amount} held`;
    const lines = [
      alert.sale
        ? `${provider} reported a ${alert.kind} of ${amount} on a sale of ${shop} that Waaiio holds.`
        : `${provider} reported a ${alert.kind} of ${amount} that could not be matched to a sale${alert.providerId ? '' : ' (the event had no id)'}.`,
      alert.manual
        ? 'It was not held automatically and needs manual handling.'
        : "The shop's part is held back from its payout until it is resolved.",
      `Resolve it in Admin, Provider refunds & disputes: ${PROVIDER_REFUNDS_ADMIN_URL}`,
    ];
    const keyPart = alert.providerId ?? (alert.fallbackKey ? `no-id/${alert.fallbackKey}` : null);
    const result = await sendEmail({
      to: DISPUTE_ALERT_ADDRESS,
      subject: subject.replace(/[\r\n]+/g, ' ').slice(0, 200),
      html: wrap(lines.map(l => p(esc(l))).join(''), { whyLine: 'none' }),
      noRetry: true,
      ...(keyPart ? { idempotencyKey: `outside-refund-alert/${alert.gateway}/${keyPart}` } : {}),
    });
    if (!result.success) throw new Error('dispute_alert_send_failed');
    return 'sent';
  } catch (err) {
    Sentry.captureException(err, { tags: { op: 'outside_refund.alert' }, extra: { gateway: alert.gateway, payment_id: alert.sale?.id ?? null } });
    logger.error('[OUTSIDE-REFUND] Staff alert not sent', { gateway: alert.gateway, payment_id: alert.sale?.id ?? null, error: (err as Error).message });
    return 'failed';
  }
}

/** F6a rule 2: is this provider id one of Waaiio's own refunds (in-app or Waaiio Delivery)? */
async function isOwnRefundId(service: SupabaseClient, gateway: PickupGateway, providerId: string): Promise<boolean> {
  const [own, delivery] = await Promise.all([
    service.from('refunds').select('id').eq('gateway', gateway).eq('provider_refund_id', providerId).limit(1),
    service.from('waaiio_delivery_refunds').select('id').eq('gateway', gateway).eq('provider_refund_id', providerId).limit(1),
  ]);
  if (own.error || delivery.error) throw new TransientPickupError('own_refund_read_failed');
  return (own.data?.length ?? 0) > 0 || (delivery.data?.length ?? 0) > 0;
}

/** F6a rule 3: an in-app or Waaiio Delivery refund still running on the payment (same states as M609). */
async function hasActiveRefund(service: SupabaseClient, paymentId: string): Promise<boolean> {
  const [own, delivery] = await Promise.all([
    service.from('refunds').select('id').eq('payment_id', paymentId).in('status', ACTIVE_REFUND_STATES).limit(1),
    service.from('waaiio_delivery_refunds').select('id').eq('payment_id', paymentId).in('status', ACTIVE_DELIVERY_REFUND_STATES).limit(1),
  ]);
  if (own.error || delivery.error) throw new TransientPickupError('active_refund_read_failed');
  return (own.data?.length ?? 0) > 0 || (delivery.data?.length ?? 0) > 0;
}

/**
 * Report one provider refund or chargeback of a found sale (F6, F6a, F7, F8, B5).
 * minorAmount is the provider's amount in minor units; currency as the provider sent it.
 */
export async function reportProviderMoneyBack(service: SupabaseClient, input: {
  gateway: PickupGateway; kind: PickupKind; providerId: string; minorAmount: number; currency: unknown; sale: PickupSale;
}): Promise<PickupResult> {
  const { gateway, kind, providerId, sale } = input;
  const currency = typeof input.currency === 'string' ? input.currency.toUpperCase() : null;
  const saleCurrency = sale.currency;
  const alertBase = { gateway, kind, providerId, sale, currency };

  // F6: the currency must be the sale's and one the ÷ 100 rule is right for.
  if (!currency || currency !== saleCurrency || !PICKUP_CURRENCIES.has(currency)) {
    fail('outside_refund_currency', gateway, 'Provider refund currency does not match the sale', { providerId, currency, saleCurrency }, sale.id);
    await sendPickupAlert(service, { ...alertBase, minor: null, manual: true });
    return 'ok';
  }
  if (!Number.isInteger(input.minorAmount) || input.minorAmount <= 0) {
    fail('outside_refund_amount', gateway, 'Provider refund amount is not a positive whole number of minor units', { providerId }, sale.id);
    await sendPickupAlert(service, { ...alertBase, minor: null, manual: true });
    return 'ok';
  }

  const providerMinor = input.minorAmount;
  const paymentMinor = toMinor(sale.amount);
  const deliveryMinor = toMinor(sale.waaiio_delivery_amount);
  // F6: no cap in the report function, so a unit mistake is caught here (still reported).
  if (providerMinor > paymentMinor) {
    fail('outside_refund_over_payment', gateway, 'Provider refund is larger than the payment', { providerId }, sale.id);
  }

  let reportMinor = providerMinor;
  let wholePaymentRule = false;
  try {
    if (deliveryMinor > 0) {
      // F6a (NR5): the delivery part is Waaiio's loss; only the items part is the shop's.
      // Compared in exact minor units, never floats (reviewer B, r7).
      if (providerMinor === paymentMinor) {
        reportMinor = paymentMinor - deliveryMinor; // rule 1
        wholePaymentRule = true;
      } else if (!(await isOwnRefundId(service, gateway, providerId)) && !(await hasActiveRefund(service, sale.id))) {
        // Rule 4: a part amount NR5 does not say how to split. Manual, as pilot SC7.
        fail('outside_refund_delivery_part', gateway, 'Part refund or chargeback on a Waaiio Delivery payment needs manual handling', { providerId }, sale.id);
        await sendPickupAlert(service, { ...alertBase, minor: providerMinor, manual: true });
        return 'ok';
      }
      // Rules 2 and 3: the raw amount; the database answers matched / waaiio_delivery / deferred.
      if (reportMinor <= 0) {
        fail('outside_refund_delivery_part', gateway, 'Waaiio Delivery payment has no items part to hold', { providerId }, sale.id);
        await sendPickupAlert(service, { ...alertBase, minor: providerMinor, manual: true });
        return 'ok';
      }
    }
  } catch (err) {
    logger.error('[OUTSIDE-REFUND] Read failed, provider will retry', { gateway, providerId, payment_id: sale.id, error: (err as Error).message });
    return 'retry';
  }

  const { data, error } = await service.rpc('svc_report_outside_refund', {
    p_gateway: gateway, p_provider_refund_id: providerId, p_payment_id: sale.id, p_amount: minorToText(reportMinor),
  });
  if (error) {
    const fixed = FIXED_REFUSALS.find(code => (error.message || '').includes(code));
    if (fixed) {
      fail('outside_refund_refused', gateway, `Provider refund not stored: ${fixed}`, { providerId }, sale.id);
      return 'ok';
    }
    logger.error('[OUTSIDE-REFUND] Report failed, provider will retry', { gateway, providerId, payment_id: sale.id, error: error.message });
    return 'retry';
  }
  const answer = (data ?? {}) as { state?: string; event_id?: string; replay?: boolean };
  logger.info('[OUTSIDE-REFUND] Provider refund reported', {
    gateway, kind, providerId, payment_id: sale.id, state: answer.state, event_id: answer.event_id, replay: answer.replay === true,
  });
  // B5 (reviewer B N-12): held now and first stored. Never for matched, waaiio_delivery,
  // not_held or a replay. A deferred refund under rule 3 is usually Waaiio's own refund
  // arriving early: it is alerted only if the hourly re-match later reports it. A deferred
  // dispute is alerted now: a dispute is never Waaiio's own refund (coordinator, 2026-12-28).
  const held = answer.state === 'reported' || (answer.state === 'deferred' && (wholePaymentRule || kind === 'dispute'));
  if (held && answer.replay !== true) {
    await sendPickupAlert(service, { ...alertBase, minor: reportMinor, manual: false });
  }
  return 'ok';
}

// ── Hourly re-match promotion (B5) ──

/** A dispute's stored provider id: Paystack's carry our `dispute_` prefix; Stripe's are its own `dp_` / `du_` ids. */
export function isDisputeProviderId(gateway: string, providerId: string): boolean {
  return gateway === 'paystack' ? providerId.startsWith('dispute_') : providerId.startsWith('dp_') || providerId.startsWith('du_');
}

/**
 * Whether reportProviderMoneyBack already alerted this event when it was stored
 * `deferred`: a dispute, or a whole-amount refund of a Waaiio Delivery payment
 * stored as its items part (F6a rule 1). Everything else deferred was not alerted.
 */
export function alertedWhenDeferred(event: { gateway: string; provider_refund_id: string; amount: number | string }, sale: PickupSale): boolean {
  if (isDisputeProviderId(event.gateway, event.provider_refund_id)) return true;
  const deliveryMinor = toMinor(sale.waaiio_delivery_amount);
  return deliveryMinor > 0 && toMinor(event.amount) === toMinor(sale.amount) - deliveryMinor;
}

/**
 * B5: the hourly re-match turned these deferred events into reported ones; alert
 * staff for each one not alerted when it was stored. Never throws; a failed read
 * goes to Sentry (the event stays held either way).
 */
export async function alertPromotedEvents(service: SupabaseClient, eventIds: string[]): Promise<number> {
  if (eventIds.length === 0) return 0;
  try {
    const { data: events, error } = await service.from('outside_refund_events')
      .select('id, gateway, provider_refund_id, payment_id, amount, currency').in('id', eventIds).eq('state', 'reported');
    if (error) throw new Error(`promoted_read_failed: ${error.message}`);
    const rows = (events ?? []) as Array<{ id: string; gateway: string; provider_refund_id: string; payment_id: string; amount: number | string; currency: string }>;
    if (rows.length === 0) return 0;
    const { data: sales, error: saleErr } = await service.from('payments').select(SALE_COLUMNS).in('id', [...new Set(rows.map(r => r.payment_id))]);
    if (saleErr) throw new Error(`promoted_sale_read_failed: ${saleErr.message}`);
    const byId = new Map(((sales ?? []) as PickupSale[]).map(s => [s.id, s]));
    let sent = 0;
    for (const ev of rows) {
      const sale = byId.get(ev.payment_id);
      if (!sale || alertedWhenDeferred(ev, sale)) continue;
      const gateway: PickupGateway = ev.gateway === 'stripe' ? 'stripe' : 'paystack';
      const kind: PickupKind = isDisputeProviderId(ev.gateway, ev.provider_refund_id) ? 'dispute' : 'refund';
      const result = await sendPickupAlert(service, {
        gateway, kind, providerId: ev.provider_refund_id, sale, minor: toMinor(ev.amount), currency: ev.currency, manual: false,
      });
      if (result === 'sent') sent++;
    }
    return sent;
  } catch (err) {
    Sentry.captureException(err, { tags: { op: 'outside_refund.promoted_alert' } });
    logger.error('[OUTSIDE-REFUND] Promoted-event alerts not sent', { error: (err as Error).message });
    return 0;
  }
}

// ── Paystack ──

/** S3: the transaction reference of a Paystack refund or dispute, in the agreed order. */
export function paystackTransactionReference(data: Record<string, unknown>): string | null {
  const txn = data.transaction as Record<string, unknown> | undefined;
  const ref = txn?.reference ?? data.transaction_reference ?? data.reference;
  return typeof ref === 'string' && ref ? ref : null;
}

/** S3: the Paystack sale, by its transaction reference. Throws on a read error (→ retry). */
async function findPaystackSale(service: SupabaseClient, reference: string): Promise<PickupSale | null> {
  const { data, error } = await service.from('payments').select(SALE_COLUMNS)
    .eq('gateway', 'paystack').eq('gateway_reference', reference).maybeSingle();
  if (error) throw new TransientPickupError('paystack_sale_read_failed');
  return (data as PickupSale | null) ?? null;
}

/** F4 / F5: a Paystack refund.processed or charge.dispute.create on the sale branch. */
export async function pickupPaystackEvent(service: SupabaseClient, event: 'refund.processed' | 'charge.dispute.create', data: Record<string, unknown>): Promise<PickupResult> {
  const kind: PickupKind = event === 'refund.processed' ? 'refund' : 'dispute';
  const rawId = data.id;
  const reference = paystackTransactionReference(data);
  if ((typeof rawId !== 'string' && typeof rawId !== 'number') || String(rawId) === '') {
    // F9: no other id is substituted. F7a: staff are told, never silence.
    fail('outside_refund_no_id', 'paystack', `Paystack ${event} without an id`);
    await sendPickupAlert(service, { gateway: 'paystack', kind, providerId: null, sale: null, minor: null, currency: null, manual: true, fallbackKey: reference });
    return 'ok';
  }
  // F5: refund and dispute ids are separate sequences; the prefix keeps them apart in (gateway, id).
  const providerId = kind === 'dispute' ? `dispute_${rawId}` : String(rawId);
  if (!reference) {
    fail('outside_refund_no_reference', 'paystack', `Paystack ${event} without a transaction reference`, { providerId });
    await sendPickupAlert(service, { gateway: 'paystack', kind, providerId, sale: null, minor: null, currency: null, manual: true });
    return 'ok';
  }
  let sale: PickupSale | null;
  try {
    sale = await findPaystackSale(service, reference);
  } catch {
    return 'retry';
  }
  if (!sale) {
    logger.info('[OUTSIDE-REFUND] No Paystack sale for this event', { event, providerId });
    return 'ok';
  }
  const txn = data.transaction as Record<string, unknown> | undefined;
  let minor: number;
  if (kind === 'refund') {
    minor = Number(data.amount);
  } else {
    // F5 (S8a UNVERIFIED): refund_amount when present and positive, else the transaction's amount; kobo assumed.
    const refundAmount = Number(data.refund_amount);
    minor = Number.isFinite(refundAmount) && refundAmount > 0 ? refundAmount : Number(txn?.amount);
  }
  const currency = data.currency ?? txn?.currency;
  return reportProviderMoneyBack(service, { gateway: 'paystack', kind, providerId, minorAmount: minor, currency, sale });
}

// ── Stripe ──

/**
 * S3: the Stripe sale for a payment intent. A sale's gateway_reference is its
 * Checkout Session id, so the session is looked up on Stripe when the intent
 * itself is not stored. Throws on a read error (→ retry).
 */
async function findStripeSale(service: SupabaseClient, paymentIntentId: string): Promise<PickupSale | null> {
  const direct = await service.from('payments').select(SALE_COLUMNS)
    .eq('gateway', 'stripe').eq('gateway_reference', paymentIntentId).maybeSingle();
  if (direct.error) throw new TransientPickupError('stripe_sale_read_failed');
  if (direct.data) return direct.data as PickupSale;
  const sessions = await stripeReadList(`/checkout/sessions?payment_intent=${encodeURIComponent(paymentIntentId)}&limit=10`);
  const ids = sessions.map(s => s.id).filter((id): id is string => typeof id === 'string' && id.length > 0);
  if (ids.length === 0) return null;
  const bySession = await service.from('payments').select(SALE_COLUMNS)
    .eq('gateway', 'stripe').in('gateway_reference', ids).limit(1);
  if (bySession.error) throw new TransientPickupError('stripe_sale_read_failed');
  return ((bySession.data ?? [])[0] as PickupSale | undefined) ?? null;
}

/** F1: Stripe charge.refunded on the sale branch; every succeeded refund once (F8 makes repeats harmless). */
export async function pickupStripeChargeRefunded(service: SupabaseClient, charge: Record<string, unknown>): Promise<PickupResult> {
  const chargeId = typeof charge.id === 'string' ? charge.id : null;
  const paymentIntentId = typeof charge.payment_intent === 'string' ? charge.payment_intent : null;
  if (!chargeId || !paymentIntentId) {
    logger.info('[OUTSIDE-REFUND] Stripe refund without a charge or payment intent', { chargeId });
    return 'ok';
  }
  try {
    const sale = await findStripeSale(service, paymentIntentId);
    if (!sale) {
      logger.info('[OUTSIDE-REFUND] No Stripe sale for this refund', { chargeId });
      return 'ok';
    }
    const listed = (charge.refunds as Record<string, unknown> | undefined)?.data;
    const refunds = Array.isArray(listed)
      ? (listed as Array<Record<string, unknown>>)
      : await stripeReadList(`/refunds?charge=${encodeURIComponent(chargeId)}&limit=100`);
    for (const refund of refunds) {
      if (refund.status !== 'succeeded') continue;
      if (typeof refund.id !== 'string' || !refund.id) {
        fail('outside_refund_no_id', 'stripe', 'Stripe refund without an id', { chargeId }, sale.id);
        await sendPickupAlert(service, { gateway: 'stripe', kind: 'refund', providerId: null, sale, minor: null, currency: null, manual: true, fallbackKey: chargeId });
        continue;
      }
      const result = await reportProviderMoneyBack(service, {
        gateway: 'stripe', kind: 'refund', providerId: refund.id, minorAmount: Number(refund.amount),
        currency: refund.currency ?? charge.currency, sale,
      });
      if (result === 'retry') return 'retry';
    }
    return 'ok';
  } catch (err) {
    logger.error('[OUTSIDE-REFUND] Stripe refund pickup failed, Stripe will retry', { chargeId, error: (err as Error).message });
    return 'retry';
  }
}

/** F2: Stripe charge.dispute.created on the sale branch. */
export async function pickupStripeDisputeCreated(service: SupabaseClient, dispute: Record<string, unknown>): Promise<PickupResult> {
  const disputeId = typeof dispute.id === 'string' && dispute.id ? dispute.id : null;
  if (!disputeId) {
    fail('outside_refund_no_id', 'stripe', 'Stripe dispute without an id');
    const charge = typeof dispute.charge === 'string' ? dispute.charge : null;
    await sendPickupAlert(service, { gateway: 'stripe', kind: 'dispute', providerId: null, sale: null, minor: null, currency: null, manual: true, fallbackKey: charge });
    return 'ok';
  }
  const paymentIntentId = typeof dispute.payment_intent === 'string' ? dispute.payment_intent : null;
  if (!paymentIntentId) {
    logger.info('[OUTSIDE-REFUND] Stripe dispute without a payment intent', { disputeId });
    return 'ok';
  }
  try {
    const sale = await findStripeSale(service, paymentIntentId);
    if (!sale) {
      logger.info('[OUTSIDE-REFUND] No Stripe sale for this dispute', { disputeId });
      return 'ok';
    }
    return await reportProviderMoneyBack(service, {
      gateway: 'stripe', kind: 'dispute', providerId: disputeId, minorAmount: Number(dispute.amount), currency: dispute.currency, sale,
    });
  } catch (err) {
    logger.error('[OUTSIDE-REFUND] Stripe dispute pickup failed, Stripe will retry', { disputeId, error: (err as Error).message });
    return 'retry';
  }
}
