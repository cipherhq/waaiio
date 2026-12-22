/**
 * Admin redesign step 6, PR-5b (r5 F22–F26, S7, S10): the payment panel's
 * rules, from fixture rows. Every F23 route label and F25 rule has a case;
 * both custody routes are covered (merchant-connected and Waaiio-held).
 */
import { describe, expect, it } from 'vitest';
import { readFileSync } from 'node:fs';
import { buildPaymentPanel, MARKED_PAID_NO_REFERENCE, ROUTE_LABELS, routeOf, type PanelFee, type PanelPayment, type PanelRole } from '@/lib/admin-payment-panel';
import { derivePaymentRouting } from '@/lib/payments/payment-routing';
import { isPaystackProviderSplit } from '@/lib/payments/provider-split';

const payment = (over: Partial<PanelPayment> = {}): PanelPayment => ({
  id: 'p1', business_id: 'biz', booking_id: 'bk1', order_id: null, reservation_id: null, amount: 100, refund_amount: 0,
  currency: 'GBP', gateway: 'stripe', metadata: {}, fee_basis: { payment_routing: 'platform' }, tax_allocation: null, ...over,
});
const fee = (over: Partial<PanelFee> = {}): PanelFee => ({
  transaction_amount: 100, fee_total: 5, fee_percentage: 5, gateway_fee: 2, waived: false, is_direct_transfer: false, refunded_at: null, ...over,
});
const panel = (opts: { role?: PanelRole; payment?: Partial<PanelPayment>; fee?: Partial<PanelFee> | null; refunds?: string[]; payout?: { status: string; transfer_reference?: string | null; gateway_transfer_code?: string | null } | null } = {}) =>
  buildPaymentPanel({
    role: opts.role ?? 'admin',
    payment: payment(opts.payment),
    fee: opts.fee === null ? null : fee(opts.fee),
    refunds: (opts.refunds ?? []).map(status => ({ status })),
    lastPayout: opts.payout ? { transfer_reference: null, gateway_transfer_code: null, paid_at: '2026-12-01T00:00:00Z', ...opts.payout } : null,
  });

describe('F23: who holds the money, from the fee row', () => {
  it('Waaiio-held, unclassified (old record) and no fee row', () => {
    expect(panel().route).toEqual({ kind: 'held', label: 'Held by Waaiio — owed to shop' });
    expect(panel({ fee: { is_direct_transfer: null } }).route.label).toBe('Unclassified (old record)');
    expect(panel({ fee: null }).route.label).toBe('Fee not recorded');
  });

  it('paid to the shop directly: bank, Paystack split (marker and old ACCT_ subaccount), own account, connect, not recorded', () => {
    const direct = { is_direct_transfer: true };
    expect(panel({ fee: direct, payment: { gateway: 'direct' } }).route.label).toBe("Paid straight to shop's bank");
    expect(panel({ fee: direct, payment: { gateway: 'paystack', fee_basis: null, metadata: { provider_split: 'paystack_subaccount' } } }).route.label).toBe('Split by provider to shop');
    expect(panel({ fee: direct, payment: { gateway: 'paystack', fee_basis: null, metadata: { payment_origin: 'platform', provider_account_id: 'ACCT_abc' } } }).route.label).toBe('Split by provider to shop');
    expect(panel({ fee: direct, payment: { fee_basis: { payment_routing: 'byo' } } }).route.label).toBe("Shop's own Stripe/Paystack account");
    expect(panel({ fee: direct, payment: { fee_basis: null, metadata: { byo: true } } }).route.label).toBe("Shop's own Stripe/Paystack account");
    expect(panel({ fee: direct, payment: { fee_basis: { payment_routing: 'connect' } } }).route.label).toBe('Split by provider to shop');
    expect(panel({ fee: direct, payment: { fee_basis: { payment_routing: 'platform' }, metadata: {} } }).route.label).toBe('Paid to shop directly (route not recorded)');
  });

  it('conflicting direct versus held records do not assert known custody or an allocation', () => {
    // An explicit BYO payment disagrees with a held ledger row.
    const conflict = panel({ fee: { is_direct_transfer: false }, payment: { fee_basis: { payment_routing: 'byo' }, metadata: { byo: true } } });
    expect(conflict.route.kind).toBe('conflicting');
    expect(conflict.shop_gets.amount).toBeNull();
    expect(conflict.balance).toMatchObject({ applies: false });
    // Metadata says platform; the fee row says it went to the shop.
    expect(panel({ fee: { is_direct_transfer: true }, payment: { fee_basis: { payment_routing: 'platform' } } }).route.kind).toBe('direct_unrecorded');
  });

  it('preserves the seven existing labels and explicitly labels custody conflict', () => {
    expect(Object.values(ROUTE_LABELS)).toEqual([
      'Held by Waaiio — owed to shop', 'Unclassified (old record)', 'Fee not recorded', "Paid straight to shop's bank",
      'Split by provider to shop', "Shop's own Stripe/Paystack account", 'Paid to shop directly (route not recorded)', 'Conflicting recorded custody — check',
    ]);
  });
});

describe('S7 parity: the label follows the same routing process-success uses for is_direct_transfer', () => {
  it('process-success derives routing with the shared helper and splits with isPaystackProviderSplit', () => {
    const src = readFileSync('lib/payments/process-success.ts', 'utf8');
    expect(src).toContain('const paymentRouting = derivePaymentRouting(payment);');
    expect(src).toContain('const providerSplit = isPaystackProviderSplit(payment);');
    expect(src).toMatch(/opts\.paymentRouting === 'byo' \|\| opts\.paymentRouting === 'connect' \|\| opts\.providerSplit === true/);
  });

  it('for every stored routing, a direct fee row gets a direct label exactly when process-success would mark it direct', () => {
    const cases: Array<Partial<PanelPayment>> = [
      { fee_basis: { payment_routing: 'platform' }, metadata: {} },
      { fee_basis: { payment_routing: 'byo' }, metadata: {} },
      { fee_basis: { payment_routing: 'connect' }, metadata: {} },
      { fee_basis: null, metadata: { payment_origin: 'byo' } },
      { fee_basis: null, metadata: { payment_origin: 'connect' } },
      { fee_basis: null, metadata: { connect: true } },
      { gateway: 'paystack', fee_basis: null, metadata: { provider_split: 'paystack_subaccount' } },
      { gateway: 'paystack', fee_basis: null, metadata: { payment_origin: 'platform', provider_account_id: 'ACCT_x' } },
      { gateway: 'paystack', fee_basis: { payment_routing: 'platform' }, metadata: {} },
    ];
    for (const c of cases) {
      const p = payment(c);
      const routing = derivePaymentRouting(p);
      const direct = routing === 'byo' || routing === 'connect' || isPaystackProviderSplit(p);
      const kind = routeOf(p, { is_direct_transfer: direct });
      expect(direct ? kind !== 'held' && kind !== 'direct_unrecorded' : kind === 'held').toBe(true);
    }
  });
});

describe('F22 amounts and F25 rules', () => {
  it('Waaiio-held: received, fee, provider fee and what the shop gets (before tax, refunds and adjustments)', () => {
    const p = panel();
    expect(p.received).toBe(100);
    expect(p.waaiio_fee).toEqual({ amount: 5, label: null, after_refund: false });
    expect(p.provider_fee).toEqual({ amount: 2, label: null, proof: 'recorded' });
    expect(p.shop_gets).toEqual({ amount: 93, label: null, proof: 'recorded' });
  });

  it('a waived fee counts as 0 and is not flagged', () => {
    const p = panel({ fee: { waived: true, fee_total: 0 } });
    expect(p.waaiio_fee.label).toBe('Waived');
    expect(p.shop_gets.amount).toBe(98);
  });

  it('old rounding: fee 0 with a percentage, not waived, not refunded → flagged, and Shop gets "—"', () => {
    const p = panel({ fee: { fee_total: 0, fee_percentage: 3, transaction_amount: 10 } });
    expect(p.waaiio_fee.label).toBe('Recorded as 0 (old rounding) — check');
    expect(p.shop_gets).toEqual({ amount: null, label: '—' });
  });

  it('not flagged as old rounding: direct bank transfer at 0%, waived, a refunded fee row, a refunded payment', () => {
    expect(panel({ fee: { fee_total: 0, fee_percentage: 0, is_direct_transfer: true, gateway_fee: 0 }, payment: { gateway: 'direct' } }).waaiio_fee.label).toBeNull();
    expect(panel({ fee: { fee_total: 0, waived: true } }).waaiio_fee.label).toBe('Waived');
    expect(panel({ fee: { fee_total: 0, refunded_at: '2026-12-02T00:00:00Z' }, payment: { refund_amount: 100 } }).waaiio_fee.label).toBeNull();
    expect(panel({ fee: { fee_total: 0 }, payment: { refund_amount: 10 } }).waaiio_fee.label).toBeNull();
  });

  it('"Not recorded": no fee row; Waaiio-held through a provider with provider fee 0', () => {
    const none = panel({ fee: null });
    expect(none.waaiio_fee.label).toBe('Not recorded');
    expect(none.provider_fee.label).toBe('Not recorded');
    expect(none.shop_gets.label).toBe('—');
    const zero = panel({ fee: { gateway_fee: 0 } });
    expect(zero.provider_fee).toEqual({ amount: null, label: 'Not recorded' });
    expect(zero.shop_gets.label).toBe('—');
  });

  it("the shop's own account: recorded provider fee stays visible", () => {
    expect(panel({ fee: { is_direct_transfer: true }, payment: { fee_basis: { payment_routing: 'byo' } } }).provider_fee)
      .toEqual({ amount: 2, label: null, proof: 'recorded' });
  });

  it('a partial refund: refunded amount, fee after refund, Shop gets "—, see shop balance"', () => {
    const p = panel({ payment: { refund_amount: 40 }, fee: { fee_total: 3 } });
    expect(p.refunded).toEqual({ amount: 40, full: false });
    expect(p.waaiio_fee).toEqual({ amount: 3, label: null, after_refund: true });
    expect(p.shop_gets).toEqual({ amount: null, label: '—, see shop balance' });
  });

  it('a full refund: "Refunded — not in shop balance"', () => {
    const p = panel({ payment: { refund_amount: 100 }, fee: { fee_total: 0, refunded_at: '2026-12-02T00:00:00Z' } });
    expect(p.refunded).toEqual({ amount: 100, full: true });
    expect(p.shop_gets.label).toBe('Refunded — not in shop balance');
  });

  it('a pending or failed attempt is never shown as received (the approved status words instead), and the shop gets nothing from it', () => {
    // The same words as the payment status tag (admin/src/lib/plainStatus.ts).
    const tag = readFileSync('admin/src/lib/plainStatus.ts', 'utf8');
    expect(tag).toContain("pending: 'Waiting for payment', failed: 'Failed'");
    const pending = panel({ fee: null, payment: { status: 'pending' } });
    expect(pending.not_received).toBe('Waiting for payment');
    expect(pending.shop_gets).toEqual({ amount: null, label: '—' });
    const failed = panel({ payment: { status: 'failed' } });
    expect(failed.not_received).toBe('Failed');
    expect(failed.shop_gets).toEqual({ amount: null, label: '—' });
    expect(panel({ payment: { status: 'success' } }).not_received).toBeNull();
    expect(panel({ payment: { status: 'refunded', refund_amount: 100 } }).not_received).toBeNull();
  });

  it('tax line only when recorded, in major units', () => {
    expect(panel().tax).toBeNull();
    expect(panel({ payment: { tax_allocation: { version: 1, currency: 'GBP', taxAmount: 1667, lines: [] } } }).tax).toBe(16.67);
    expect(panel({ payment: { tax_allocation: { taxAmount: 'x' } } }).tax).toBeNull();
  });
});

describe('S10: merchant-connected payments never show Waaiio-owed money', () => {
  for (const [name, over] of [
    ['own account', { fee_basis: { payment_routing: 'byo' } }],
    ['connect', { fee_basis: { payment_routing: 'connect' } }],
    ['Paystack split', { gateway: 'paystack', fee_basis: null, metadata: { provider_split: 'paystack_subaccount' } }],
    ['bank transfer', { gateway: 'direct' }],
  ] as const) it(`${name}: recorded shop allocation, never a Waaiio shop balance`, () => {
    const p = panel({ fee: { is_direct_transfer: true }, payment: over as Partial<PanelPayment>, payout: { status: 'paid', transfer_reference: 'TRF-1' } });
    expect(p.route.kind).not.toBe('held');
    expect(p.shop_gets.amount).toBe(name === 'bank transfer' ? null : 93);
    expect(p.balance).toEqual({ visible: true, applies: false, shop_id: null, currency: null, last_payout: null });
  });
});

describe('F26 refund words', () => {
  for (const status of ['pending', 'provider_pending', 'provider_ambiguous', 'provider_success_unfinalized', 'awaiting_approval']) {
    it(`${status}: "Refund in progress" for admin only`, () => {
      expect(panel({ refunds: [status] }).refund_words).toEqual(['Refund in progress']);
      for (const role of ['finance', 'support', 'operations'] as const) expect(panel({ role, refunds: [status] }).refund_words).toEqual([]);
    });
  }
  it('merchant_obligation: "Shop to refund customer" for every role', () => {
    for (const role of ['admin', 'finance', 'support', 'operations'] as const) expect(panel({ role, refunds: ['merchant_obligation'] }).refund_words).toEqual(['Shop to refund customer']);
  });
  it('finished refunds add no words', () => {
    expect(panel({ refunds: ['success', 'failed', 'declined'] }).refund_words).toEqual([]);
  });
});

describe('F24 shop balance and last payout', () => {
  it('paid with a reference: "Paid" and the reference (transfer reference or provider transfer code)', () => {
    expect(panel({ payout: { status: 'paid', transfer_reference: 'TRF-9' } }).balance).toMatchObject({ visible: true, applies: true, last_payout: { label: 'Paid', reference: 'TRF-9' } });
    expect(panel({ payout: { status: 'paid', gateway_transfer_code: 'TRF_code' } }).balance).toMatchObject({ last_payout: { label: 'Paid', reference: 'TRF_code' } });
  });
  it(`paid with no reference: exactly "${MARKED_PAID_NO_REFERENCE}" (Owner Q3), never a plain "Paid"`, () => {
    expect(MARKED_PAID_NO_REFERENCE).toBe('Marked paid — no reference recorded (check)');
    expect(panel({ payout: { status: 'paid' } }).balance).toMatchObject({ last_payout: { label: MARKED_PAID_NO_REFERENCE, reference: null } });
  });
  it('approved, held, pending and the rest: "Not yet paid (…)"; approval is never paid, even with a reference', () => {
    expect(panel({ payout: { status: 'approved', transfer_reference: 'TRF-1' } }).balance).toMatchObject({ last_payout: { label: 'Not yet paid (approved)', reference: null } });
    expect(panel({ payout: { status: 'held' } }).balance).toMatchObject({ last_payout: { label: 'Not yet paid (on hold)' } });
    expect(panel({ payout: { status: 'pending' } }).balance).toMatchObject({ last_payout: { label: 'Not yet paid (waiting)' } });
  });
  it('no payout yet: no last payout line', () => {
    expect(panel().balance).toEqual({ visible: true, applies: true, shop_id: 'biz', currency: 'GBP', last_payout: null });
  });
  it('finance sees the same box and the reference (D2)', () => {
    expect(panel({ role: 'finance', payout: { status: 'paid', transfer_reference: 'TRF-9' } }).balance).toMatchObject({ visible: true, last_payout: { reference: 'TRF-9' } });
  });
  for (const role of ['support', 'operations'] as const) it(`${role}: "Admins and finance only", with no balance or payout data`, () => {
    expect(panel({ role, payout: { status: 'paid', transfer_reference: 'TRF-9' } }).balance).toEqual({ visible: false, label: 'Admins and finance only' });
  });
});
