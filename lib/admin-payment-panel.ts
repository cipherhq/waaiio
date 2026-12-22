import type { createServiceClient } from '@/lib/supabase/service';
import { recordedPaymentAmounts, recordedMajor, routeOf, ROUTE_LABELS, type RouteKind, type FeeProof, type DeliveryFeeEvidence } from '@/lib/payments/recorded-merchant-money';
export { routeOf, ROUTE_LABELS } from '@/lib/payments/recorded-merchant-money';
export type { RouteKind } from '@/lib/payments/recorded-merchant-money';
import { taxMinorToMajor } from '@/lib/tax/money';

/**
 * Admin redesign step 6, PR-5b (r5 F22–F26, S6, S7, S10): the payment panel,
 * "what was paid to who", worked out on the server from the payment's own
 * records. Display only: nothing here moves money or changes a rule.
 *
 * Owner Q3: a payout marked paid with no reference shows exactly
 * "Marked paid — no reference recorded (check)". Coordinator D1: the fee row
 * is the one with this payment_id; an older row with no payment_id is used
 * only when its booking, order, stay, invoice or campaign has exactly one
 * payment and exactly one such row (never another payment's fee). D2: admin
 * and finance see the payout reference. Q4: the shop's "owed now" comes from
 * the payout figures route, called by the page on panel open (not here).
 */

export const MARKED_PAID_NO_REFERENCE = 'Marked paid — no reference recorded (check)';

/** The fee row fields the panel reads. */
export const PANEL_FEE_FIELDS = 'id,payment_id,business_id,transaction_amount,fee_total,fee_percentage,gateway_fee,waived,is_direct_transfer,refunded_at';
/** Server-only payment fields: read to work the panel out, never returned. */
export const PANEL_PAYMENT_INTERNAL_FIELDS = 'id,business_id,booking_id,order_id,reservation_id,invoice_id,campaign_id,amount,refund_amount,currency,gateway,status,metadata,fee_basis,tax_allocation,gateway_fee,verified_gateway_fee,gateway_fee_contract_version,gateway_fee_claim_snapshot,gateway_fee_claim_sealed_at,waaiio_delivery_amount';
export const PANEL_REFUND_FIELDS = 'id,status,amount,created_at';
export const PANEL_PAYOUT_FIELDS = 'id,status,transfer_reference,gateway_transfer_code,net_amount,paid_at,created_at';

export interface PanelPayment {
  id: string; business_id: string | null; booking_id: string | null; order_id: string | null; reservation_id: string | null;
  invoice_id?: string | null; campaign_id?: string | null; amount: number; refund_amount: number | null; currency: string | null; status?: string | null;
  gateway: string | null; metadata: unknown; fee_basis: unknown; tax_allocation: unknown;
  gateway_fee?: number | null; verified_gateway_fee?: number | null; gateway_fee_contract_version?: number | null;
  gateway_fee_claim_snapshot?: number | null; gateway_fee_claim_sealed_at?: string | null; waaiio_delivery_amount?: number | null;
}
export interface PanelFee {
  id?: string; business_id?: string | null; payment_id?: string | null;
  transaction_amount: number; fee_total: number; fee_percentage: number; gateway_fee: number;
  waived: boolean; is_direct_transfer: boolean | null; refunded_at: string | null;
}
export interface PanelPayout { status: string; transfer_reference: string | null; gateway_transfer_code: string | null; paid_at: string | null }

export type PanelRole = 'admin' | 'finance' | 'support' | 'operations';
const BALANCE_ROLES: PanelRole[] = ['admin', 'finance'];

/** Refund states that are still being sent (r5 F26; refund_preview's "in flight" set plus approval). */
const REFUND_IN_PROGRESS = ['pending', 'provider_pending', 'provider_ambiguous', 'provider_success_unfinalized', 'awaiting_approval'];

/** Last payout not yet paid: the status in plain words (lower-case forms of the payout words in admin/src/lib/plainStatus.ts). */
const PAYOUT_NOT_PAID_WORDS: Record<string, string> = {
  pending: 'waiting', held: 'on hold', review_required: 'needs review', approved: 'approved',
  processing: 'being paid', rejected: 'rejected', failed: 'failed',
};

const money = (n: unknown) => (typeof n === 'number' ? n : Number(n ?? 0)) || 0;

/** The tax recorded on the payment, in major units; null when none is recorded or it cannot be read. */
function taxOf(payment: Pick<PanelPayment, 'tax_allocation' | 'currency'>): number | null {
  const allocation = payment.tax_allocation as { taxAmount?: unknown; currency?: unknown } | null;
  if (!allocation || typeof allocation !== 'object' || typeof allocation.taxAmount !== 'number') return null;
  const currency = typeof allocation.currency === 'string' ? allocation.currency : payment.currency;
  if (!currency) return null;
  try { return taxMinorToMajor(allocation.taxAmount, currency.toUpperCase()); } catch { return null; }
}

export interface PaymentPanel {
  route: { kind: RouteKind; label: string };
  received: number;
  merchant_gross?: number;
  /** Set when the money was never collected (a pending or failed attempt): shown instead of "Received". */
  not_received: string | null;
  waaiio_fee: { amount: number | null; label: string | null; after_refund: boolean };
  provider_fee: { amount: number | null; label: string | null; proof?: FeeProof };
  shop_gets: { amount: number | null; label: string | null; proof?: FeeProof };
  refunded: { amount: number; full: boolean } | null;
  tax: number | null;
  refund_words: string[];
  balance:
    | { visible: false; label: 'Admins and finance only' }
    | { visible: true; applies: boolean; shop_id: string | null; currency: string | null; last_payout: { label: string; reference: string | null; paid_at: string | null } | null };
}

export function buildPaymentPanel(input: {
  role: PanelRole; payment: PanelPayment; fee: PanelFee | null; refunds: Array<{ status: string }>; lastPayout: PanelPayout | null; shopId?: string | null; delivery?: DeliveryFeeEvidence | null;
}): PaymentPanel {
  const { role, payment, fee, refunds, lastPayout } = input;
  const kind = routeOf(payment, fee);
  const held = kind === 'held';
  // payment_status is pending | success | failed | refunded: only success and refunded collected money.
  // An uncollected attempt shows its approved status words (admin plainStatus) instead of an amount.
  const notReceived = payment.status === 'pending' ? 'Waiting for payment'
    : payment.status === 'failed' ? 'Failed' : null;
  const received = money(payment.amount);
  const recorded = recordedPaymentAmounts(payment, fee, input.delivery);
  const refundAmount = money(payment.refund_amount);
  const refundedRow = !!fee?.refunded_at;
  const anyRefund = refundAmount > 0 || refundedRow || payment.status === 'refunded';
  const fullRefund = refundAmount > 0 && refundAmount >= money(payment.amount);

  // Waaiio fee (F22, F25).
  let waaiioFee: PaymentPanel['waaiio_fee'];
  let oldRounding = false;
  if (!fee) waaiioFee = { amount: null, label: 'Not recorded', after_refund: false };
  else if (fee.waived && recorded.platformFee === 0) waaiioFee = { amount: null, label: 'Waived', after_refund: anyRefund };
  else {
    oldRounding = money(fee.fee_total) === 0 && money(fee.fee_percentage) > 0 && money(fee.transaction_amount) > 0
      && !fee.refunded_at && refundAmount === 0;
    waaiioFee = oldRounding
      ? { amount: null, label: 'Recorded as 0 (old rounding) — check', after_refund: false }
      : recorded.platformFee === null ? { amount: null, label: 'Not recorded', after_refund: anyRefund }
        : { amount: recordedMajor(recorded.platformFee), label: null, after_refund: anyRefund };
  }

  // Recorded charge amounts for either custody route. Exact provider proof
  // is distinguished from a legacy recorded figure, never a plan estimate.
  const providerAmount = recordedMajor(recorded.providerFee);
  const providerFee: PaymentPanel['provider_fee'] = providerAmount === null
    ? { amount: null, label: 'Not recorded' }
    : { amount: providerAmount, label: null, proof: recorded.providerProof };
  let shopGets: PaymentPanel['shop_gets'];
  if (notReceived) shopGets = { amount: null, label: '—' };
  else if (fullRefund) shopGets = { amount: null, label: 'Refunded — not in shop balance' };
  else if (refunds.some(r => REFUND_IN_PROGRESS.includes(r.status) || r.status === 'merchant_obligation')) shopGets = { amount: null, label: '—' };
  else if (anyRefund) shopGets = { amount: null, label: '—, see shop balance' };
  else if (recorded.net === null) shopGets = { amount: null, label: '—' };
  else shopGets = { amount: recordedMajor(recorded.net), label: null, proof: recorded.providerProof };

  // F26 refund words: "Refund in progress" for admin only; "Shop to refund customer" for every role.
  const words: string[] = [];
  if (role === 'admin' && refunds.some(r => REFUND_IN_PROGRESS.includes(r.status))) words.push('Refund in progress');
  if (refunds.some(r => r.status === 'merchant_obligation')) words.push('Shop to refund customer');

  // F24: shop balance box (admin and finance only; Waaiio-held only).
  let balance: PaymentPanel['balance'];
  if (!BALANCE_ROLES.includes(role)) balance = { visible: false, label: 'Admins and finance only' };
  else {
    let last: { label: string; reference: string | null; paid_at: string | null } | null = null;
    if (held && lastPayout) {
      const reference = lastPayout.transfer_reference || lastPayout.gateway_transfer_code || null;
      if (lastPayout.status === 'paid') last = reference ? { label: 'Paid', reference, paid_at: lastPayout.paid_at } : { label: MARKED_PAID_NO_REFERENCE, reference: null, paid_at: lastPayout.paid_at };
      else last = { label: `Not yet paid (${PAYOUT_NOT_PAID_WORDS[lastPayout.status] ?? lastPayout.status})`, reference: null, paid_at: null };
    }
    // The shop and currency the page asks the payout figures route about ("owed now").
    balance = { visible: true, applies: held, shop_id: held ? input.shopId ?? payment.business_id ?? null : null, currency: held && payment.currency ? payment.currency.toUpperCase() : null, last_payout: last };
  }

  return {
    route: { kind, label: ROUTE_LABELS[kind] },
    received,
    ...(recorded.delivery && recorded.merchantGross !== null ? { merchant_gross: recordedMajor(recorded.merchantGross)! } : {}),
    not_received: notReceived,
    waaiio_fee: waaiioFee,
    provider_fee: providerFee,
    shop_gets: shopGets,
    refunded: anyRefund ? { amount: refundAmount, full: fullRefund } : null,
    tax: taxOf(payment),
    refund_words: words,
    balance,
  };
}

type Db = ReturnType<typeof createServiceClient>;
const ENTITY_KEYS = ['booking_id', 'order_id', 'reservation_id', 'invoice_id', 'campaign_id'] as const;

async function readRows<T>(query: PromiseLike<{ data: unknown; error: unknown }>, what: string): Promise<T[]> {
  const result = await query;
  if (result.error || !Array.isArray(result.data)) throw new Error(`${what} read failed`);
  return result.data as T[];
}

/**
 * D1: this payment's fee row. By payment_id; otherwise an older row with no
 * payment_id, only when the payment's booking/order/stay/invoice/campaign has
 * exactly one payment and exactly one such row. Never another payment's fee.
 */
export async function feeRowFor(db: Db, payment: PanelPayment): Promise<PanelFee | null> {
  const direct = await readRows<PanelFee>(db.from('platform_fees').select(PANEL_FEE_FIELDS).eq('payment_id', payment.id).limit(2), 'fee');
  if (direct.length) return direct.length === 1 && (direct[0].business_id == null || payment.business_id == null || direct[0].business_id === payment.business_id) ? direct[0] : null;
  const key = ENTITY_KEYS.find(k => typeof payment[k] === 'string' && payment[k]);
  if (!key) return null;
  const entity = payment[key] as string;
  const [payments, legacy] = await Promise.all([
    readRows<{ id: string }>(db.from('payments').select('id').eq(key, entity).limit(2), 'entity payments'),
    readRows<PanelFee>(db.from('platform_fees').select(PANEL_FEE_FIELDS).eq(key, entity).is('payment_id', null).limit(2), 'legacy fee'),
  ]);
  return payments.length === 1 && payments[0].id === payment.id && legacy.length === 1
    && (legacy[0].business_id == null || payment.business_id == null || legacy[0].business_id === payment.business_id) ? legacy[0] : null;
}

/**
 * Everything the panel needs for one payment, for this role. `shopId` is the
 * shop the route resolved (the payment's, else its booking/order/stay's). A
 * failed read throws (the route answers 503).
 */
export async function loadPaymentPanel(db: Db, paymentId: string, role: PanelRole, shopId: string | null): Promise<PaymentPanel | null> {
  const rows = await readRows<PanelPayment>(db.from('payments').select(PANEL_PAYMENT_INTERNAL_FIELDS).eq('id', paymentId).limit(1), 'panel payment');
  const payment = rows[0];
  if (!payment) return null;
  const [fee, refunds] = await Promise.all([
    feeRowFor(db, payment),
    readRows<{ status: string }>(db.from('refunds').select(PANEL_REFUND_FIELDS).eq('payment_id', paymentId).order('created_at', { ascending: false }).limit(50), 'refunds'),
  ]);
  let lastPayout: PanelPayout | null = null;
  if (BALANCE_ROLES.includes(role) && routeOf(payment, fee) === 'held' && shopId && payment.currency) {
    const payouts = await readRows<PanelPayout>(db.from('business_payouts').select(PANEL_PAYOUT_FIELDS)
      .eq('business_id', shopId).eq('currency', payment.currency.toUpperCase())
      .order('created_at', { ascending: false }).limit(1), 'last payout');
    lastPayout = payouts[0] ?? null;
  }
  const delivery = await readRecordedDeliveryEvidence(db, payment);
  return buildPaymentPanel({ role, payment, fee, refunds, lastPayout, shopId, delivery });
}

/** Read the existing delivery allocation; never run the collection RPC for display. */
export async function readRecordedDeliveryEvidence(db: Db, payment: PanelPayment): Promise<DeliveryFeeEvidence | null> {
  if (payment.waaiio_delivery_amount == null || !payment.business_id || !payment.order_id) return null;
  const rows = await readRows<DeliveryFeeEvidence>(db.from('waaiio_delivery_ledger')
    .select('business_id,payment_id,order_id,currency,fee_minor,gateway_fee_share_minor')
    .eq('payment_id', payment.id).eq('business_id', payment.business_id).eq('order_id', payment.order_id).limit(2), 'delivery allocation');
  return rows.length === 1 ? rows[0] : null;
}
