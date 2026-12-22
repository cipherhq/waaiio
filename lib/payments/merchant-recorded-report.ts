import type { SupabaseClient } from '@supabase/supabase-js';
import { feeRowFor, PANEL_FEE_FIELDS, PANEL_PAYMENT_INTERNAL_FIELDS, type PanelPayment } from '@/lib/admin-payment-panel';
import { derivePaymentRouting } from './payment-routing';
import { isPaystackProviderSplit } from './provider-split';
import { recordedMinor, recordedMajor, recordedPaymentAmounts, knownCustody, type RecordedFee, type RecordedPayment, type DeliveryFeeEvidence } from './recorded-merchant-money';
import { REVENUE_ORDER_STATUSES } from '@/lib/orders/revenue-statuses';

type EntityKey = 'booking_id' | 'order_id' | 'invoice_id' | 'reservation_id' | 'campaign_id';
const entityKeys: EntityKey[] = ['booking_id', 'order_id', 'invoice_id', 'reservation_id', 'campaign_id'];
type Payment = RecordedPayment & Record<EntityKey, string | null> & { created_at: string; deleted_at: string | null; dva_sale_visible: boolean | null };
type Fee = RecordedFee & Record<EntityKey, string | null> & { id: string; business_id: string };
type Booking = { id: string; status: string; total_amount?: number | string | null; deposit_amount?: number | string | null };
type Order = { id: string; status: string; deleted_at: string | null; total_amount: number | string | null };
type Invoice = { id: string; status: string; currency?: string | null; amount_paid: number | string | null; total_amount: number | string | null };
type Refund = { id: string; payment_id: string; status: string; amount: number | string };

export type RecordedFeeSummary = {
  currency: string;
  platformFees: number | null;
  providerFees: number | null;
  allFeesComplete: boolean;
  allProviderVerified: boolean;
  matchedPlatformFees: number | null;
  matchedProviderFees: number | null;
  matchedComplete: boolean;
  matchedRevenue: number | null;
  matchedRevenueCurrencyCompatible: boolean;
  matchedProviderVerified: boolean;
  totalRefunds: number | null;
  matchedRefundsOutsideRevenue: number | null;
  connected: { hasPayments: boolean; gross: number | null; platformFees: number | null; providerFees: number | null; net: number | null; complete: boolean; providerVerified: boolean };
};

/** Account-scoped database rows, ordered by unique ID, with an explicit
 * complete count. Never return these internal rows to a browser. */
async function readPaged<T extends { id: string }>(db: SupabaseClient, table: string, fields: string, businessId: string, orderColumn = 'id'): Promise<T[]> {
  const rows: T[] = [];
  const ids = new Set<string>();
  let expected: number | null = null;
  for (let from = 0; ; from += 1000) {
    const { data, error, count } = await db.from(table).select(fields, { count: 'exact' })
      .eq('business_id', businessId).order(orderColumn, { ascending: true }).range(from, from + 999);
    if (error || !Array.isArray(data) || typeof count !== 'number' || !Number.isSafeInteger(count) || count < 0
      || (expected !== null && expected !== count)) throw new Error('Incomplete recorded fee history');
    expected = count;
    for (const row of data as unknown as T[]) {
      if (!row.id || ids.has(row.id)) throw new Error('Conflicting recorded fee history');
      ids.add(row.id);
      rows.push(row);
    }
    if (rows.length > expected) throw new Error('Inconsistent recorded fee history');
    if (rows.length === expected) return rows;
    if (data.length < 1000) throw new Error('Incomplete recorded fee history');
  }
}

const isCollected = (p: Payment) => p.status === 'success' || p.status === 'refunded';
const visible = (p: Payment) => p.dva_sale_visible !== false && !p.deleted_at;
const potentialConnected = (p: Payment) => p.gateway === 'direct' || derivePaymentRouting(p) === 'byo'
  || derivePaymentRouting(p) === 'connect' || isPaystackProviderSplit(p);
const add = (a: number, b: number) => {
  const result = a + b;
  if (!Number.isSafeInteger(result)) throw new Error('Recorded fee total out of range');
  return result;
};

/** Fee membership for the existing M529 revenue population. Do not change
 * that RPC or reconstruct its gross. Included entities must have distinct
 * provable payment associations. Nonpayment bookings intentionally have no fee. */
function matchedPayments(currency: string, payments: Payment[], bookings: Booking[], orders: Order[], invoices: Invoice[], refunds: Map<string, number>) {
  const matching = new Set<string>();
  const retainedProvider = new Set<string>();
  let complete = true;
  let revenue = 0;
  let revenueAmountComplete = true;
  let revenueCurrencyCompatible = true;
  const addRevenue = (amount: number | null) => {
    if (amount === null) { complete = false; revenueAmountComplete = false; } else revenue = add(revenue, amount);
  };
  const addPayment = (p: Payment) => {
    if (matching.has(p.id) || !visible(p)) complete = false;
    if (p.currency !== currency || !visible(p)) revenueCurrencyCompatible = false;
    matching.add(p.id);
  };
  const byBooking = new Map<string, Payment[]>();
  const byOrder = new Map<string, Payment[]>();
  const byInvoice = new Map<string, Payment[]>();
  for (const p of payments) {
    for (const [key, map] of [['booking_id', byBooking], ['order_id', byOrder], ['invoice_id', byInvoice]] as const) {
      const id = p[key];
      if (id) { const group = map.get(id) ?? []; group.push(p); map.set(id, group); }
    }
  }
  for (const booking of bookings) {
    const candidates = byBooking.get(booking.id) ?? [];
    const collected = candidates.filter(isCollected).sort((a, b) => Date.parse(b.created_at) - Date.parse(a.created_at));
    if (['cancelled', 'no_show'].includes(booking.status)) {
      for (const p of collected) if ((refunds.get(p.id) ?? 0) > 0) retainedProvider.add(p.id);
      continue;
    }
    // Existing M529 DISTINCT ON selects the latest successful/refunded row.
    if (collected.length > 1 && (Date.parse(collected[0].created_at) === Date.parse(collected[1].created_at) || collected[0].created_at === collected[1].created_at)) complete = false;
    if (collected[0]) {
      addPayment(collected[0]);
      const amount = recordedMinor(collected[0].amount);
      addRevenue(amount === null ? null : Math.max(0, amount - (refunds.get(collected[0].id) ?? 0)));
    } else if (!candidates.length) addRevenue(recordedMinor(booking.total_amount ?? booking.deposit_amount ?? 0));
    // Additional genuinely collected attempts cannot be silently treated as
    // one sale's fee basis when the existing RPC counts only one of them.
    if (collected.length > 1) complete = false;
  }
  for (const order of orders) {
    const collected = (byOrder.get(order.id) ?? []).filter(isCollected);
    if (order.deleted_at || !REVENUE_ORDER_STATUSES.includes(order.status as typeof REVENUE_ORDER_STATUSES[number])) {
      for (const p of collected) if ((refunds.get(p.id) ?? 0) > 0) retainedProvider.add(p.id);
      continue;
    }
    if (!collected.length && (recordedMinor(order.total_amount) ?? 0) > 0) {
      complete = false;
      revenueCurrencyCompatible = false;
    }
    let gross = 0;
    for (const p of collected) {
      const amount = recordedMinor(p.amount);
      const delivery = recordedMinor(p.waaiio_delivery_amount ?? 0);
      if (amount === null || delivery === null || delivery > amount) complete = false;
      else gross = add(gross, amount - delivery);
      addPayment(p);
    }
    const expected = recordedMinor(order.total_amount ?? 0);
    if (gross !== expected) complete = false;
    addRevenue(expected);
  }
  for (const invoice of invoices) {
    const collected = (byInvoice.get(invoice.id) ?? []).filter(isCollected);
    if (invoice.status !== 'paid') {
      for (const p of collected) if ((refunds.get(p.id) ?? 0) > 0) retainedProvider.add(p.id);
      continue;
    }
    let gross = 0;
    for (const p of collected) {
      const amount = recordedMinor(p.amount);
      if (amount === null) complete = false; else gross = add(gross, amount);
      addPayment(p);
    }
    const expected = recordedMinor(invoice.amount_paid ?? invoice.total_amount ?? 0);
    if ((expected ?? 0) > 0 && invoice.currency !== currency) revenueCurrencyCompatible = false;
    if (gross !== expected) complete = false;
    addRevenue(expected);
  }
  for (const id of matching) retainedProvider.delete(id);
  return { matching, retainedProvider, complete, revenue, revenueAmountComplete, revenueCurrencyCompatible };
}

export function summarizeRecordedFees(input: {
  currency: string; directMode: boolean; payments: Payment[]; fees: Fee[]; bookings: Booking[]; orders: Order[]; invoices: Invoice[]; refunds: Refund[];
  deliveries: Array<DeliveryFeeEvidence & { id: string }>;
  feesRead?: boolean; refundsRead?: boolean;
}): RecordedFeeSummary {
  const { currency, payments, fees, bookings, orders, invoices } = input;
  const refunds = new Map<string, number>();
  const unresolvedRefunds = new Set<string>();
  let refundComplete = input.refundsRead !== false;
  for (const r of input.refunds) {
    if (r.status !== 'success') {
      if (['pending', 'provider_pending', 'provider_ambiguous', 'provider_success_unfinalized', 'awaiting_approval', 'merchant_obligation'].includes(r.status)) unresolvedRefunds.add(r.payment_id);
      continue;
    }
    const amount = recordedMinor(r.amount);
    if (!r.payment_id || amount === null) refundComplete = false;
    else refunds.set(r.payment_id, add(refunds.get(r.payment_id) ?? 0, amount));
  }
  const scope = matchedPayments(currency, payments, bookings, orders, invoices, refunds);
  let allPlatform = 0; let allProvider = 0; let matchedPlatform = 0; let matchedProvider = 0;
  let knownPlatform = 0; let knownProvider = 0;
  let allComplete = input.feesRead !== false; let allVerified = true; let matchedComplete = scope.complete && refundComplete && allComplete; let matchedVerified = true; let sameAllCurrency = true;
  let connectedGross = 0; let connectedPlatform = 0; let connectedProvider = 0; let connectedRefund = 0;
  let connectedCount = 0; let connectedComplete = refundComplete && allComplete; let connectedVerified = true; let connectedCurrency = true;
  const feesByPayment = new Map<string, Fee>();
  const duplicate = new Set<string>();
  for (const fee of fees) {
    if (!fee.payment_id) { allComplete = false; matchedComplete = false; connectedComplete = false; continue; }
    if (feesByPayment.has(fee.payment_id)) duplicate.add(fee.payment_id);
    else feesByPayment.set(fee.payment_id, fee);
  }
  const paymentById = new Map(payments.map(p => [p.id, p]));
  let totalRefunds = 0; let matchedRefundsOutsideRevenue = 0; let refundsSameCurrency = refundComplete;
  for (const [id, amount] of refunds) {
    const p = paymentById.get(id);
    if (!p || p.currency !== currency || !visible(p)) { refundsSameCurrency = false; continue; }
    totalRefunds = add(totalRefunds, amount);
    if (scope.matching.has(id) && !p.booking_id) matchedRefundsOutsideRevenue = add(matchedRefundsOutsideRevenue, amount);
  }
  if (fees.some(f => f.payment_id && !paymentById.has(f.payment_id))) { allComplete = false; matchedComplete = false; connectedComplete = false; }
  const deliveryByPayment = new Map(input.deliveries.map(d => [d.payment_id, d]));
  for (const p of payments) {
    if (!isCollected(p)) {
      if (feesByPayment.has(p.id)) allComplete = false;
      continue;
    }
    const fee = duplicate.has(p.id) ? null : feesByPayment.get(p.id) ?? null;
    const recorded = recordedPaymentAmounts(p, fee, deliveryByPayment.get(p.id));
    const isMatched = scope.matching.has(p.id);
    const retainProvider = scope.retainedProvider.has(p.id);
    const refunded = refunds.get(p.id) ?? 0;
    const storedRefund = recordedMinor(p.refund_amount ?? 0);
    const refundUncertain = unresolvedRefunds.has(p.id) || storedRefund !== refunded
      || ((p.status === 'refunded' || !!fee?.refunded_at) && refunded === 0);
    if ((isMatched || retainProvider) && refundUncertain) matchedComplete = false;
    const connected = ['own_account', 'split', 'bank'].includes(recorded.route);
    // A known connected payment with missing fee evidence remains unknown;
    // never infer it is held. Current direct mode is not custody evidence.
    const connectedUnknown = !knownCustody(recorded.route) && (potentialConnected(p) || fee?.is_direct_transfer !== false || input.directMode);
    if (connected || connectedUnknown) connectedCount++;
    const eligible = visible(p) && p.currency === currency && fee && !duplicate.has(p.id) && knownCustody(recorded.route);
    if (p.currency !== currency || !visible(p)) {
      if (fee) sameAllCurrency = false;
      if (connected || connectedUnknown) connectedCurrency = false;
    }
    if (!eligible) {
      allComplete = false;
      if (isMatched || retainProvider) matchedComplete = false;
      if (connected || connectedUnknown) connectedComplete = false;
      continue;
    }
    const platform = fee.refunded_at || fee.waived ? 0 : recorded.platformFee;
    const provider = recorded.providerFee;
    if (platform !== null) { allPlatform = add(allPlatform, platform); knownPlatform++; } else allComplete = false;
    if (provider !== null) { allProvider = add(allProvider, provider); knownProvider++; } else allComplete = false;
    if (recorded.providerProof !== 'verified') allVerified = false;
    if (isMatched) {
      if (platform !== null) matchedPlatform = add(matchedPlatform, platform); else matchedComplete = false;
    }
    if (isMatched || retainProvider) {
      if (provider !== null) matchedProvider = add(matchedProvider, provider); else matchedComplete = false;
      if (recorded.providerProof !== 'verified') matchedVerified = false;
    }
    if (connected) {
      if (refundUncertain || recorded.merchantGross === null || platform === null || provider === null
        || refunded > (recorded.merchantGross ?? 0)) connectedComplete = false;
      else {
        connectedGross = add(connectedGross, recorded.merchantGross);
        connectedPlatform = add(connectedPlatform, platform);
        connectedProvider = add(connectedProvider, provider);
        connectedRefund = add(connectedRefund, refunded);
      }
      if (recorded.providerProof !== 'verified') connectedVerified = false;
    }
  }
  matchedComplete = matchedComplete && scope.revenueCurrencyCompatible && sameAllCurrency && refundsSameCurrency;
  connectedComplete = connectedComplete && connectedCurrency;
  return {
    currency, platformFees: sameAllCurrency && (allComplete || knownPlatform > 0) ? recordedMajor(allPlatform) : null,
    providerFees: sameAllCurrency && (allComplete || knownProvider > 0) ? recordedMajor(allProvider) : null,
    allFeesComplete: allComplete && sameAllCurrency, allProviderVerified: allVerified && allComplete,
    totalRefunds: refundsSameCurrency ? recordedMajor(totalRefunds) : null, matchedRefundsOutsideRevenue: matchedComplete ? recordedMajor(matchedRefundsOutsideRevenue) : null,
    matchedPlatformFees: matchedComplete ? recordedMajor(matchedPlatform) : null,
    matchedProviderFees: matchedComplete ? recordedMajor(matchedProvider) : null, matchedComplete, matchedRevenue: scope.revenueAmountComplete && input.refundsRead !== false && refundComplete ? recordedMajor(scope.revenue) : null,
    matchedRevenueCurrencyCompatible: scope.revenueCurrencyCompatible, matchedProviderVerified: matchedVerified && matchedComplete,
    connected: { hasPayments: connectedCount > 0, gross: connectedComplete ? recordedMajor(connectedGross) : null,
      platformFees: connectedComplete ? recordedMajor(connectedPlatform) : null, providerFees: connectedComplete ? recordedMajor(connectedProvider) : null,
      net: connectedComplete ? recordedMajor(connectedGross - connectedPlatform - connectedProvider - connectedRefund) : null,
      complete: connectedComplete, providerVerified: connectedVerified && connectedComplete },
  };
}

/** Read-only owner-authorized projection. Existing gross/refund RPC remains
 * authoritative; this only determines the actual recorded fee basis. */
export async function readMerchantRecordedFees(db: SupabaseClient, businessId: string, currency: string, directMode: boolean): Promise<RecordedFeeSummary> {
  const [payments, fees, bookings, orders, invoices, refunds, deliveryRows] = await Promise.all([
    readPaged<Payment>(db, 'payments', `${PANEL_PAYMENT_INTERNAL_FIELDS},created_at,deleted_at,dva_sale_visible`, businessId),
    readPaged<Fee>(db, 'platform_fees', `${PANEL_FEE_FIELDS},booking_id,order_id,invoice_id,reservation_id,campaign_id`, businessId).catch(() => null),
    readPaged<Booking>(db, 'bookings', 'id,status,total_amount,deposit_amount', businessId),
    readPaged<Order>(db, 'orders', 'id,status,deleted_at,total_amount', businessId),
    readPaged<Invoice>(db, 'invoices', 'id,status,currency,amount_paid,total_amount', businessId),
    readPaged<Refund>(db, 'refunds', 'id,payment_id,status,amount', businessId).catch(() => null),
    // Delivery ledger key is order_id. Alias it for the existing stable ID pager.
    readPaged<DeliveryFeeEvidence & { id: string }>(db, 'waaiio_delivery_ledger', 'id:order_id,business_id,payment_id,order_id,currency,fee_minor,gateway_fee_share_minor', businessId, 'order_id'),
  ]);
  for (const fee of fees ?? []) {
    if (fee.payment_id) continue;
    const key = entityKeys.find(k => !!fee[k]);
    if (!key) continue;
    const candidates = payments.filter(p => p[key] === fee[key]);
    if (candidates.length !== 1) continue;
    // Reuse the existing strict one-payment/one-legacy-row association.
    const actual = await feeRowFor(db, candidates[0] as unknown as PanelPayment);
    if (actual?.id === fee.id && actual.business_id === businessId) fee.payment_id = candidates[0].id;
  }
  return summarizeRecordedFees({ currency, directMode, payments, fees: fees ?? [], bookings, orders, invoices, refunds: refunds ?? [], deliveries: deliveryRows, feesRead: fees !== null, refundsRead: refunds !== null });
}
