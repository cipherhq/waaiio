import { describe, expect, it } from 'vitest';
import { recordedPaymentAmounts, recordedMinor } from '@/lib/payments/recorded-merchant-money';
import { summarizeRecordedFees } from '@/lib/payments/merchant-recorded-report';

type Input = Parameters<typeof summarizeRecordedFees>[0];
type Payment = Input['payments'][number];
type Fee = Input['fees'][number];
const payment = (id: string, extra: Partial<Payment> = {}): Payment => ({
  id, business_id: 'shop', booking_id: null, order_id: `order-${id}`, invoice_id: null, reservation_id: null, campaign_id: null,
  currency: 'NGN', amount: 1000, gateway: 'paystack', status: 'success', refund_amount: 0, metadata: {}, fee_basis: { payment_routing: 'platform' },
  gateway_fee: 15, verified_gateway_fee: 15, gateway_fee_contract_version: 1, gateway_fee_claim_snapshot: 15, gateway_fee_claim_sealed_at: '2026-12-21T00:01:00Z',
  created_at: '2026-12-21T00:00:00Z', deleted_at: null, dva_sale_visible: true, ...extra,
});
const fee = (id: string, extra: Partial<Fee> = {}): Fee => ({
  id: `fee-${id}`, business_id: 'shop', payment_id: id, booking_id: null, order_id: `order-${id}`, invoice_id: null, reservation_id: null, campaign_id: null,
  transaction_amount: 1000, fee_percentage: 3, fee_total: 30, gateway_fee: 15, waived: false, refunded_at: null, is_direct_transfer: false, ...extra,
});
const input = (payments: Payment[], fees: Fee[], extra: Partial<Input> = {}): Input => ({
  currency: 'NGN', directMode: false, payments, fees, bookings: [], invoices: [], deliveries: [], refunds: [],
  orders: payments.filter(p => p.order_id).map(p => ({ id: p.order_id!, status: 'confirmed', deleted_at: null, total_amount: p.amount })), ...extra,
});
const byo = (id: string, extra: Partial<Payment> = {}) => payment(id, { fee_basis: { payment_routing: 'byo' }, ...extra });
const directFee = (id: string, extra: Partial<Fee> = {}) => fee(id, { is_direct_transfer: true, fee_total: 10, fee_percentage: 1, ...extra });

describe('recorded per-payment evidence', () => {
  it('matches the actual Lagos held and connected sandbox fee facts in cents/kobo', () => {
    expect(recordedPaymentAmounts(payment('held'), fee('held'))).toMatchObject({ route: 'held', gross: 100000, platformFee: 3000, providerFee: 1500, providerProof: 'verified', net: 95500 });
    expect(recordedPaymentAmounts(byo('byo'), directFee('byo'))).toMatchObject({ route: 'own_account', gross: 100000, platformFee: 1000, providerFee: 1500, providerProof: 'verified', net: 97500 });
    expect(recordedPaymentAmounts(payment('split', { metadata: { provider_split: 'paystack_subaccount' } }), directFee('split')).route).toBe('split');
    expect(recordedMinor('9.9900')).toBe(999); expect(recordedMinor('9.999')).toBeNull(); expect(recordedMinor(null)).toBeNull();
  });

  it('recognizes explicit direct bank zero and verified provider-zero, but never assumes an unknown zero', () => {
    const zero = { gateway_fee: 0, verified_gateway_fee: 0, gateway_fee_claim_snapshot: 0 };
    expect(recordedPaymentAmounts(payment('bank', { gateway: 'direct', ...zero }), directFee('bank', { fee_total: 0, fee_percentage: 0, gateway_fee: 0 })).net).toBe(100000);
    expect(recordedPaymentAmounts(byo('zero', zero), directFee('zero', { gateway_fee: 0 })).providerProof).toBe('verified');
    expect(recordedPaymentAmounts(byo('legacy', { gateway_fee_contract_version: null, verified_gateway_fee: null }), directFee('legacy', { gateway_fee: 0 }))).toMatchObject({ providerFee: null, providerProof: 'unknown', net: null });
  });

  it('retains positive legacy recorded provenance and rejects inconsistent or unrelated facts', () => {
    const legacy = byo('legacy', { gateway_fee_contract_version: null, verified_gateway_fee: null, gateway_fee_claim_snapshot: null });
    expect(recordedPaymentAmounts(legacy, directFee('legacy'))).toMatchObject({ providerFee: 1500, providerProof: 'recorded', net: 97500 });
    expect(recordedPaymentAmounts(byo('bad', { verified_gateway_fee: 7 }), directFee('bad')).net).toBeNull();
    expect(recordedPaymentAmounts(byo('wrong'), directFee('wrong', { business_id: 'another' })).net).toBeNull();
    expect(recordedPaymentAmounts(byo('unknown'), null)).toMatchObject({ route: 'not_recorded', net: null });
  });

  it('uses the existing exact delivery ledger allocation and never charges the shop the platform delivery fee', () => {
    const p = payment('wd', { amount: 1200, waaiio_delivery_amount: 200, gateway_fee: 18, verified_gateway_fee: 18, gateway_fee_claim_snapshot: 18 });
    const row = { business_id: 'shop', payment_id: 'wd', order_id: 'order-wd', currency: 'NGN', fee_minor: 20000, gateway_fee_share_minor: 300 };
    expect(recordedPaymentAmounts(p, fee('wd'), row)).toMatchObject({ gross: 120000, merchantGross: 100000, delivery: 20000, providerFee: 1500, net: 95500 });
    expect(recordedPaymentAmounts(p, fee('wd'), { ...row, payment_id: 'other' }).net).toBeNull();
  });
});

describe('whole-recorded and matched payment scope', () => {
  it('includes held and BYO fees, no current plan rate and no manual owed from connected sale', () => {
    const result = summarizeRecordedFees(input([payment('held'), byo('own')], [fee('held'), directFee('own')], { directMode: true }));
    expect(result).toMatchObject({ platformFees: 40, providerFees: 30, matchedPlatformFees: 40, matchedProviderFees: 30, matchedComplete: true,
      connected: { hasPayments: true, gross: 1000, platformFees: 10, providerFees: 15, net: 975, complete: true, providerVerified: true } });
  });

  it('does not subtract an outside campaign fee from matched existing revenue or charge a nonpayment booking', () => {
    const other = byo('campaign', { order_id: null, campaign_id: 'campaign' });
    const result = summarizeRecordedFees(input([payment('held'), other], [fee('held'), directFee('campaign', { order_id: null, campaign_id: 'campaign' })], { bookings: [{ id: 'without-payment', status: 'confirmed' }] }));
    expect(result).toMatchObject({ platformFees: 40, providerFees: 30, matchedPlatformFees: 30, matchedProviderFees: 15, matchedComplete: true });
  });

  it('retains actual provider cost on refunded sale excluded from gross, does not subtract its refund twice', () => {
    const old = payment('refunded', { status: 'refunded', refund_amount: 1000 });
    const result = summarizeRecordedFees(input([old], [fee('refunded', { refunded_at: '2026-12-21T00:02:00Z' })], {
      orders: [{ id: 'order-refunded', status: 'cancelled', deleted_at: null, total_amount: 1000 }],
      refunds: [{ id: 'rf', payment_id: 'refunded', status: 'success', amount: 1000 }],
    }));
    expect(result).toMatchObject({ platformFees: 0, providerFees: 15, matchedPlatformFees: 0, matchedProviderFees: 15, matchedRefundsOutsideRevenue: 0, totalRefunds: 1000 });
  });

  it('preserves unknown on missing ledger and mixed currency rather than comparing current tier or combining figures', () => {
    const missing = summarizeRecordedFees(input([byo('missing')], [], { directMode: true }));
    expect(missing.matchedComplete).toBe(false); expect(missing.matchedRevenueCurrencyCompatible).toBe(true); expect(missing.matchedRevenue).toBe(1000); expect(missing.platformFees).toBeNull(); expect(missing.providerFees).toBeNull(); expect(missing.connected).toMatchObject({ hasPayments: true, complete: false, net: null });
    const mixed = summarizeRecordedFees(input([payment('home'), byo('foreign', { currency: 'USD' })], [fee('home'), directFee('foreign')]));
    expect(mixed.platformFees).toBeNull(); expect(mixed.providerFees).toBeNull(); expect(mixed.matchedComplete).toBe(false); expect(mixed.matchedRevenueCurrencyCompatible).toBe(false);
    expect(mixed.connected.net).toBeNull();
  });

  it('suppresses reconciled net for pending refunds and separately keeps known recorded fees', () => {
    const result = summarizeRecordedFees(input([byo('open')], [directFee('open')], { refunds: [{ id: 'r', payment_id: 'open', amount: 100, status: 'provider_pending' }] }));
    expect(result).toMatchObject({ platformFees: 10, providerFees: 15, matchedComplete: false, connected: { net: null, complete: false } });
  });

  it('never calls a mixed connected subtotal complete when another direct sale has unclassified custody', () => {
    const unknown = payment('unknown-direct', { fee_basis: null, metadata: {} });
    const result = summarizeRecordedFees(input([byo('known'), unknown], [directFee('known'), directFee('unknown-direct')]));
    expect(result.connected).toMatchObject({ hasPayments: true, complete: false, gross: null, net: null });
    expect(result.matchedComplete).toBe(false);
  });
  it('denies held versus explicit connected custody contradictions, including provider split and direct bank', () => {
    const conflicting = [byo('own'), payment('split', { metadata: { provider_split: 'paystack_subaccount' } }), payment('bank', { gateway: 'direct' })];
    for (const p of conflicting) {
      expect(recordedPaymentAmounts(p, fee(p.id))).toMatchObject({ route: 'conflicting', net: null });
      const result = summarizeRecordedFees(input([p], [fee(p.id)]));
      expect(result.connected).toMatchObject({ hasPayments: true, complete: false, net: null });
      expect(result.matchedComplete).toBe(false);
    }
  });
  it('denies exact merchant share when a refunded payment or fee return has no matching successful refund', () => {
    const result = summarizeRecordedFees(input([byo('refund', { status: 'refunded', refund_amount: 0 })], [directFee('refund', { refunded_at: '2026-12-21' })]));
    expect(result.connected).toMatchObject({ complete: false, net: null });
    expect(result.matchedComplete).toBe(false);
  });

  it('rejects duplicate fee rows, duplicate genuine booking successes and ambiguous order gross', () => {
    const duplicate = summarizeRecordedFees(input([payment('a')], [fee('a'), { ...fee('a'), id: 'another' }]));
    expect(duplicate.matchedComplete).toBe(false);
    const booking = [payment('a', { order_id: null, booking_id: 'b' }), payment('b', { order_id: null, booking_id: 'b' })];
    expect(summarizeRecordedFees(input(booking, [fee('a'), fee('b')], { bookings: [{ id: 'b', status: 'confirmed' }] })).matchedComplete).toBe(false);
    expect(summarizeRecordedFees(input([payment('a')], [fee('a')], { orders: [{ id: 'order-a', status: 'confirmed', deleted_at: null, total_amount: 1200 }] })).matchedComplete).toBe(false);
  });
});
