/**
 * Chargeback pickup (r8): the pickup logic the Stripe and Paystack webhooks call.
 *
 * Supabase is a recording fake; the report function's answer is set per case
 * (its own database behaviour is proven in outside-refunds.pg.test.ts). Covers
 * F1/F2/F4/F5 event reading, F6 currency and amount checks, F6a delivery rules
 * (exact minor units), F7 error policy, F9 missing ids and the B5 alert rule:
 * one email when first held, none on a replay or for matched / not held.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { SupabaseClient } from '@supabase/supabase-js';

const h = vi.hoisted(() => ({
  sendEmail: vi.fn(),
  stripeReadList: vi.fn(),
  reportFailure: vi.fn(),
}));
vi.mock('@/lib/email/client', () => ({ sendEmail: h.sendEmail }));
vi.mock('@/lib/payments/stripe', () => ({ stripeReadList: h.stripeReadList }));
vi.mock('@/lib/observability/report-failure', () => ({ reportFailure: h.reportFailure }));
vi.mock('@sentry/nextjs', () => ({ captureException: vi.fn(), captureMessage: vi.fn() }));
vi.mock('@/lib/logger', () => {
  const noop = vi.fn();
  return { logger: { info: noop, warn: noop, error: noop, debug: noop } };
});

import {
  pickupPaystackEvent, pickupStripeChargeRefunded, pickupStripeDisputeCreated, reportProviderMoneyBack,
  paystackTransactionReference, alertPromotedEvents, isDisputeProviderId, type PickupSale,
} from '@/lib/payments/outside-refund-pickup';
import { DISPUTE_ALERT_ADDRESS } from '@/lib/payments/refund-approval-notify';

type Result = { data: unknown; error: unknown };
type Call = { table: string; ops: Array<{ m: string; a: unknown[] }> };

let calls: Call[];
let tables: Record<string, (c: Call) => Result>;
let rpcAnswer: Result;
let rpc: ReturnType<typeof vi.fn>;

function eqOf(c: Call, col: string): unknown {
  return c.ops.find(o => o.m === 'eq' && o.a[0] === col)?.a[1];
}

function makeClient() {
  rpc = vi.fn(async () => rpcAnswer);
  return {
    rpc,
    from(table: string) {
      const call: Call = { table, ops: [] };
      calls.push(call);
      const resolve = () => (tables[table] ? tables[table](call) : { data: null, error: null });
      const proxy: unknown = new Proxy({}, {
        get(_t, prop) {
          if (typeof prop !== 'string') return undefined;
          if (prop === 'then') {
            const p = Promise.resolve().then(resolve);
            return p.then.bind(p);
          }
          if (prop === 'maybeSingle' || prop === 'single') return () => Promise.resolve(resolve());
          return (...a: unknown[]) => { call.ops.push({ m: prop, a }); return proxy; };
        },
      });
      return proxy;
    },
  };
}

// The fake stands in for the Supabase client the webhooks pass.
let service: SupabaseClient;

const SALE: PickupSale = { id: 'pay-1', amount: 1000, waaiio_delivery_amount: null, currency: 'NGN', business_id: 'biz-1', gateway: 'paystack' };

function saleTable(sale: PickupSale | null, error: unknown = null) {
  return () => ({ data: sale, error });
}

beforeEach(() => {
  calls = [];
  tables = {
    businesses: () => ({ data: { name: 'Test Shop' }, error: null }),
    refunds: () => ({ data: [], error: null }),
    waaiio_delivery_refunds: () => ({ data: [], error: null }),
  };
  rpcAnswer = { data: { state: 'reported', event_id: 'ev-1', replay: false }, error: null };
  h.sendEmail.mockReset().mockResolvedValue({ success: true });
  h.stripeReadList.mockReset();
  h.reportFailure.mockReset();
  service = makeClient() as unknown as SupabaseClient;
});

const report = (over: Partial<Parameters<typeof reportProviderMoneyBack>[1]> = {}) =>
  reportProviderMoneyBack(service, { gateway: 'paystack', kind: 'refund', providerId: 'rf_1', minorAmount: 25000, currency: 'ngn', sale: SALE, ...over });

describe('reportProviderMoneyBack: the report call and the B5 alert', () => {
  it('a held refund: reported with the amount in major units, one email to the dispute address', async () => {
    expect(await report()).toBe('ok');
    expect(rpc).toHaveBeenCalledTimes(1);
    expect(rpc).toHaveBeenCalledWith('svc_report_outside_refund', {
      p_gateway: 'paystack', p_provider_refund_id: 'rf_1', p_payment_id: 'pay-1', p_amount: '250.00',
    });
    expect(h.sendEmail).toHaveBeenCalledTimes(1);
    const mail = h.sendEmail.mock.calls[0][0];
    expect(mail.to).toBe(DISPUTE_ALERT_ADDRESS);
    expect(DISPUTE_ALERT_ADDRESS).toBe('dispute@waaiio.com');
    expect(mail.idempotencyKey).toBe('outside-refund-alert/paystack/rf_1');
    expect(mail.subject).toContain('Test Shop');
    expect(mail.subject).toContain('held');
    expect(mail.html).toContain('https://admin.waaiio.com/provider-refunds');
  });

  it('a replay sends no second email', async () => {
    rpcAnswer = { data: { state: 'reported', event_id: 'ev-1', replay: true }, error: null };
    expect(await report()).toBe('ok');
    expect(h.sendEmail).not.toHaveBeenCalled();
  });

  it.each(['matched', 'not_held', 'waaiio_delivery', 'deferred'])('state %s (not a rule-1 deferral) sends no email', async state => {
    rpcAnswer = { data: { state, event_id: 'ev-1', replay: false }, error: null };
    expect(await report()).toBe('ok');
    expect(h.sendEmail).not.toHaveBeenCalled();
  });

  it('a currency other than the sale\'s: no report, one manual email, 200', async () => {
    expect(await report({ currency: 'usd' })).toBe('ok');
    expect(rpc).not.toHaveBeenCalled();
    expect(h.reportFailure).toHaveBeenCalled();
    expect(h.sendEmail).toHaveBeenCalledTimes(1);
    expect(h.sendEmail.mock.calls[0][0].subject).toContain('needs manual handling');
  });

  it('a missing or unsupported currency is manual too', async () => {
    expect(await report({ currency: undefined })).toBe('ok');
    expect(await report({ currency: 'XOF', sale: { ...SALE, currency: 'XOF' } })).toBe('ok');
    expect(rpc).not.toHaveBeenCalled();
    expect(h.sendEmail).toHaveBeenCalledTimes(2);
  });

  it.each([0, -5, 12.5, Number.NaN])('amount %s is not a positive whole number of minor units: manual', async minorAmount => {
    expect(await report({ minorAmount })).toBe('ok');
    expect(rpc).not.toHaveBeenCalled();
    expect(h.sendEmail).toHaveBeenCalledTimes(1);
  });

  it('an amount above the payment is flagged but still reported', async () => {
    expect(await report({ minorAmount: 200000 })).toBe('ok');
    expect(h.reportFailure).toHaveBeenCalled();
    expect(rpc).toHaveBeenCalledWith('svc_report_outside_refund', expect.objectContaining({ p_amount: '2000.00' }));
  });

  it.each(['outside_refund_invalid', 'outside_refund_payment_not_found', 'outside_refund_currency_review'])(
    'the fixed refusal %s: Sentry and 200, no email', async code => {
      rpcAnswer = { data: null, error: { message: `ERROR: ${code}` } };
      expect(await report()).toBe('ok');
      expect(h.reportFailure).toHaveBeenCalled();
      expect(h.sendEmail).not.toHaveBeenCalled();
    });

  it('any other report error asks the provider to retry', async () => {
    rpcAnswer = { data: null, error: { message: 'connection reset' } };
    expect(await report()).toBe('retry');
    expect(h.sendEmail).not.toHaveBeenCalled();
  });

  it('a failed email never fails the pickup', async () => {
    h.sendEmail.mockResolvedValue({ success: false });
    expect(await report()).toBe('ok');
  });
});

describe('F6a: a sale with a Waaiio Delivery part (exact minor units)', () => {
  const DELIVERY: PickupSale = { ...SALE, amount: '0.29', waaiio_delivery_amount: '0.09' };

  it('rule 1: the whole payment becomes the items part; a deferral then alerts (held)', async () => {
    rpcAnswer = { data: { state: 'deferred', event_id: 'ev-1', replay: false }, error: null };
    // 0.29 major is 28.999… as a float; the minor-unit compare still sees the whole payment.
    expect(await report({ sale: DELIVERY, minorAmount: 29 })).toBe('ok');
    expect(rpc).toHaveBeenCalledWith('svc_report_outside_refund', expect.objectContaining({ p_amount: '0.20' }));
    expect(h.sendEmail).toHaveBeenCalledTimes(1);
  });

  it('rule 2: a part amount whose id is Waaiio\'s own refund keeps the raw amount', async () => {
    tables.refunds = c => ({ data: eqOf(c, 'provider_refund_id') === 'rf_1' ? [{ id: 'r-own' }] : [], error: null });
    rpcAnswer = { data: { state: 'matched', event_id: 'ev-1', replay: false }, error: null };
    expect(await report({ sale: { ...SALE, amount: 1000, waaiio_delivery_amount: 100 }, minorAmount: 5000 })).toBe('ok');
    expect(rpc).toHaveBeenCalledWith('svc_report_outside_refund', expect.objectContaining({ p_amount: '50.00' }));
    expect(h.sendEmail).not.toHaveBeenCalled();
  });

  it('rule 3: a part amount while a delivery refund is active keeps the raw amount; a deferral does not alert', async () => {
    tables.waaiio_delivery_refunds = c => ({ data: eqOf(c, 'payment_id') === 'pay-1' ? [{ id: 'wd-1' }] : [], error: null });
    rpcAnswer = { data: { state: 'deferred', event_id: 'ev-1', replay: false }, error: null };
    expect(await report({ sale: { ...SALE, amount: 1000, waaiio_delivery_amount: 100 }, minorAmount: 5000 })).toBe('ok');
    expect(rpc).toHaveBeenCalledWith('svc_report_outside_refund', expect.objectContaining({ p_amount: '50.00' }));
    expect(h.sendEmail).not.toHaveBeenCalled();
  });

  it('a deferred dispute alerts staff at once (a dispute is never Waaiio\'s own refund)', async () => {
    rpcAnswer = { data: { state: 'deferred', event_id: 'ev-1', replay: false }, error: null };
    expect(await report({ kind: 'dispute', providerId: 'dispute_7' })).toBe('ok');
    expect(h.sendEmail).toHaveBeenCalledTimes(1);
    expect(h.sendEmail.mock.calls[0][0].subject).toContain('Provider dispute');
    expect(h.sendEmail.mock.calls[0][0].subject).toContain('held');
  });

  it('a deferred plain refund (not rule 1) sends nothing yet; a replayed deferred dispute sends nothing', async () => {
    rpcAnswer = { data: { state: 'deferred', event_id: 'ev-1', replay: false }, error: null };
    expect(await report()).toBe('ok');
    rpcAnswer = { data: { state: 'deferred', event_id: 'ev-1', replay: true }, error: null };
    expect(await report({ kind: 'dispute', providerId: 'dispute_7' })).toBe('ok');
    expect(h.sendEmail).not.toHaveBeenCalled();
  });

  it('rule 4: any other part amount is manual: no report, one manual email', async () => {
    expect(await report({ sale: { ...SALE, amount: 1000, waaiio_delivery_amount: 100 }, minorAmount: 5000 })).toBe('ok');
    expect(rpc).not.toHaveBeenCalled();
    expect(h.reportFailure).toHaveBeenCalled();
    expect(h.sendEmail).toHaveBeenCalledTimes(1);
    expect(h.sendEmail.mock.calls[0][0].subject).toContain('needs manual handling');
  });

  it('a read error on the rule checks asks the provider to retry', async () => {
    tables.refunds = () => ({ data: null, error: { message: 'timeout' } });
    expect(await report({ sale: { ...SALE, amount: 1000, waaiio_delivery_amount: 100 }, minorAmount: 5000 })).toBe('retry');
    expect(rpc).not.toHaveBeenCalled();
  });

  it('a payment that is all delivery has no items part: manual', async () => {
    expect(await report({ sale: { ...SALE, amount: 10, waaiio_delivery_amount: 10 }, minorAmount: 1000 })).toBe('ok');
    expect(rpc).not.toHaveBeenCalled();
    expect(h.sendEmail).toHaveBeenCalledTimes(1);
  });
});

describe('Paystack events (F4, F5, F9, S3)', () => {
  beforeEach(() => { tables.payments = saleTable(SALE); });

  it('reads the transaction reference in the agreed order', () => {
    expect(paystackTransactionReference({ transaction: { reference: 'a' }, transaction_reference: 'b', reference: 'c' })).toBe('a');
    expect(paystackTransactionReference({ transaction_reference: 'b', reference: 'c' })).toBe('b');
    expect(paystackTransactionReference({ reference: 'c' })).toBe('c');
    expect(paystackTransactionReference({})).toBeNull();
  });

  it('refund.processed: the sale by its reference, the refund id and amount', async () => {
    expect(await pickupPaystackEvent(service, 'refund.processed', { id: 7001, amount: 25000, currency: 'NGN', transaction: { reference: 'REF-1' } })).toBe('ok');
    const lookup = calls.find(c => c.table === 'payments')!;
    expect(eqOf(lookup, 'gateway')).toBe('paystack');
    expect(eqOf(lookup, 'gateway_reference')).toBe('REF-1');
    expect(rpc).toHaveBeenCalledWith('svc_report_outside_refund', { p_gateway: 'paystack', p_provider_refund_id: '7001', p_payment_id: 'pay-1', p_amount: '250.00' });
  });

  it('charge.dispute.create: a dispute_ id, refund_amount when positive', async () => {
    await pickupPaystackEvent(service, 'charge.dispute.create', { id: 88, refund_amount: 30000, currency: 'NGN', transaction: { reference: 'REF-1', amount: 100000 } });
    expect(rpc).toHaveBeenCalledWith('svc_report_outside_refund', expect.objectContaining({ p_provider_refund_id: 'dispute_88', p_amount: '300.00' }));
  });

  it('charge.dispute.create: the transaction amount and currency when refund_amount is absent', async () => {
    await pickupPaystackEvent(service, 'charge.dispute.create', { id: 89, refund_amount: 0, transaction: { reference: 'REF-1', amount: 100000, currency: 'NGN' } });
    expect(rpc).toHaveBeenCalledWith('svc_report_outside_refund', expect.objectContaining({ p_provider_refund_id: 'dispute_89', p_amount: '1000.00' }));
  });

  it('no id: nothing is substituted, nothing stored, 200 (F9); F7a: one manual staff alert keyed by the reference', async () => {
    expect(await pickupPaystackEvent(service, 'refund.processed', { amount: 100, currency: 'NGN', reference: 'REF-1' })).toBe('ok');
    expect(rpc).not.toHaveBeenCalled();
    expect(h.reportFailure).toHaveBeenCalled();
    expect(h.sendEmail).toHaveBeenCalledTimes(1);
    expect(h.sendEmail.mock.calls[0][0]).toMatchObject({ to: DISPUTE_ALERT_ADDRESS, idempotencyKey: 'outside-refund-alert/paystack/no-id/REF-1' });
    expect(h.sendEmail.mock.calls[0][0].subject).toContain('needs manual handling');
    expect(h.sendEmail.mock.calls[0][0].html).toContain('the event had no id');
  });

  it('no id and no reference: still one manual alert, with no idempotency key', async () => {
    expect(await pickupPaystackEvent(service, 'charge.dispute.create', { refund_amount: 100 })).toBe('ok');
    expect(h.sendEmail).toHaveBeenCalledTimes(1);
    expect(h.sendEmail.mock.calls[0][0].idempotencyKey).toBeUndefined();
    expect(h.sendEmail.mock.calls[0][0].subject).toContain('Provider dispute');
  });

  it('no reference: nothing stored, 200; F7a: one manual staff alert keyed by the provider id', async () => {
    expect(await pickupPaystackEvent(service, 'refund.processed', { id: 1, amount: 100, currency: 'NGN' })).toBe('ok');
    expect(rpc).not.toHaveBeenCalled();
    expect(h.sendEmail).toHaveBeenCalledTimes(1);
    expect(h.sendEmail.mock.calls[0][0]).toMatchObject({ idempotencyKey: 'outside-refund-alert/paystack/1' });
    expect(h.sendEmail.mock.calls[0][0].html).toContain('could not be matched to a sale');
  });

  it('no sale for the reference: nothing stored, 200', async () => {
    tables.payments = saleTable(null);
    expect(await pickupPaystackEvent(service, 'refund.processed', { id: 1, amount: 100, currency: 'NGN', reference: 'X' })).toBe('ok');
    expect(rpc).not.toHaveBeenCalled();
  });

  it('a sale read error asks Paystack to retry', async () => {
    tables.payments = saleTable(null, { message: 'timeout' });
    expect(await pickupPaystackEvent(service, 'refund.processed', { id: 1, amount: 100, currency: 'NGN', reference: 'X' })).toBe('retry');
  });
});

describe('Stripe events (F1, F2, S3)', () => {
  const STRIPE_SALE: PickupSale = { ...SALE, currency: 'USD', gateway: 'stripe' };

  it('charge.refunded: each succeeded refund reported once; a pending one is skipped', async () => {
    tables.payments = saleTable(STRIPE_SALE);
    const charge = {
      id: 'ch_1', payment_intent: 'pi_1', currency: 'usd',
      refunds: { data: [{ id: 're_1', status: 'succeeded', amount: 500, currency: 'usd' }, { id: 're_2', status: 'pending', amount: 300 }] },
    };
    expect(await pickupStripeChargeRefunded(service, charge)).toBe('ok');
    expect(rpc).toHaveBeenCalledTimes(1);
    expect(rpc).toHaveBeenCalledWith('svc_report_outside_refund', { p_gateway: 'stripe', p_provider_refund_id: 're_1', p_payment_id: 'pay-1', p_amount: '5.00' });
    expect(h.stripeReadList).not.toHaveBeenCalled();
  });

  it('charge.refunded without an expanded refund list reads it from Stripe', async () => {
    tables.payments = saleTable(STRIPE_SALE);
    h.stripeReadList.mockResolvedValue([{ id: 're_9', status: 'succeeded', amount: 700, currency: 'usd' }]);
    expect(await pickupStripeChargeRefunded(service, { id: 'ch_1', payment_intent: 'pi_1', currency: 'usd' })).toBe('ok');
    expect(h.stripeReadList).toHaveBeenCalledWith('/refunds?charge=ch_1&limit=100');
    expect(rpc).toHaveBeenCalledWith('svc_report_outside_refund', expect.objectContaining({ p_provider_refund_id: 're_9', p_amount: '7.00' }));
  });

  it('the sale is found through its Checkout Session when the intent is not stored', async () => {
    tables.payments = c => (c.ops.some(o => o.m === 'in')
      ? { data: [STRIPE_SALE], error: null }
      : { data: null, error: null });
    h.stripeReadList.mockResolvedValue([{ id: 'cs_1' }]);
    expect(await pickupStripeDisputeCreated(service, { id: 'dp_1', payment_intent: 'pi_1', amount: 900, currency: 'usd' })).toBe('ok');
    expect(h.stripeReadList).toHaveBeenCalledWith('/checkout/sessions?payment_intent=pi_1&limit=10');
    const bySession = calls.filter(c => c.table === 'payments')[1];
    expect(bySession.ops.find(o => o.m === 'in')?.a).toEqual(['gateway_reference', ['cs_1']]);
    expect(rpc).toHaveBeenCalledWith('svc_report_outside_refund', { p_gateway: 'stripe', p_provider_refund_id: 'dp_1', p_payment_id: 'pay-1', p_amount: '9.00' });
  });

  it('no sale on either lookup: nothing stored, 200', async () => {
    tables.payments = () => ({ data: null, error: null });
    h.stripeReadList.mockResolvedValue([]);
    expect(await pickupStripeDisputeCreated(service, { id: 'dp_1', payment_intent: 'pi_1', amount: 900, currency: 'usd' })).toBe('ok');
    expect(rpc).not.toHaveBeenCalled();
  });

  it('a Stripe read failure asks Stripe to retry', async () => {
    tables.payments = () => ({ data: null, error: null });
    h.stripeReadList.mockRejectedValue(new Error('stripe_list_unavailable'));
    expect(await pickupStripeDisputeCreated(service, { id: 'dp_1', payment_intent: 'pi_1', amount: 900, currency: 'usd' })).toBe('retry');
    expect(await pickupStripeChargeRefunded(service, { id: 'ch_1', payment_intent: 'pi_1' })).toBe('retry');
  });

  it('a dispute without an id is not stored (F9); F7a: one manual alert keyed by its charge', async () => {
    expect(await pickupStripeDisputeCreated(service, { payment_intent: 'pi_1', charge: 'ch_9', amount: 900, currency: 'usd' })).toBe('ok');
    expect(rpc).not.toHaveBeenCalled();
    expect(h.reportFailure).toHaveBeenCalled();
    expect(h.sendEmail).toHaveBeenCalledTimes(1);
    expect(h.sendEmail.mock.calls[0][0]).toMatchObject({ idempotencyKey: 'outside-refund-alert/stripe/no-id/ch_9' });
  });

  it('a refund without an id in the charge\'s list: not stored, one manual alert keyed by the charge; the others still reported', async () => {
    tables.payments = saleTable(STRIPE_SALE);
    const charge = { id: 'ch_1', payment_intent: 'pi_1', refunds: { data: [
      { status: 'succeeded', amount: 500, currency: 'usd' }, { id: 're_2', status: 'succeeded', amount: 300, currency: 'usd' },
    ] } };
    expect(await pickupStripeChargeRefunded(service, charge)).toBe('ok');
    expect(rpc).toHaveBeenCalledTimes(1);
    expect(rpc).toHaveBeenCalledWith('svc_report_outside_refund', expect.objectContaining({ p_provider_refund_id: 're_2' }));
    expect(h.sendEmail.mock.calls.map(c => c[0].idempotencyKey)).toEqual(['outside-refund-alert/stripe/no-id/ch_1', 'outside-refund-alert/stripe/re_2']);
  });

  it('a retry on one refund stops the loop and asks Stripe to retry', async () => {
    tables.payments = saleTable(STRIPE_SALE);
    rpcAnswer = { data: null, error: { message: 'connection reset' } };
    const charge = { id: 'ch_1', payment_intent: 'pi_1', refunds: { data: [
      { id: 're_1', status: 'succeeded', amount: 500, currency: 'usd' }, { id: 're_2', status: 'succeeded', amount: 300, currency: 'usd' },
    ] } };
    expect(await pickupStripeChargeRefunded(service, charge)).toBe('retry');
    expect(rpc).toHaveBeenCalledTimes(1);
  });
});

describe('B5: alerts for events the hourly re-match promotes', () => {
  const ev = (over: Record<string, unknown> = {}) =>
    ({ id: 'ev-1', gateway: 'paystack', provider_refund_id: '7001', payment_id: 'pay-1', amount: 10, currency: 'NGN', ...over });

  it('dispute ids: Paystack by our prefix, Stripe by its own dp_/du_ ids', () => {
    expect(isDisputeProviderId('paystack', 'dispute_1')).toBe(true);
    expect(isDisputeProviderId('paystack', '1')).toBe(false);
    expect(isDisputeProviderId('stripe', 'dp_1')).toBe(true);
    expect(isDisputeProviderId('stripe', 'du_1')).toBe(true);
    expect(isDisputeProviderId('stripe', 're_1')).toBe(false);
  });

  it('every promoted event is alerted, each under its own event key (a dispute alerted when stored reuses that key)', async () => {
    tables.outside_refund_events = () => ({ data: [ev(), ev({ id: 'ev-2', provider_refund_id: 'dispute_9' })], error: null });
    tables.payments = () => ({ data: [SALE], error: null });
    expect(await alertPromotedEvents(service, ['ev-1', 'ev-2'])).toBe(2);
    expect(h.sendEmail).toHaveBeenCalledTimes(2);
    expect(h.sendEmail.mock.calls[0][0]).toMatchObject({ to: DISPUTE_ALERT_ADDRESS, idempotencyKey: 'outside-refund-alert/paystack/7001' });
    expect(h.sendEmail.mock.calls[1][0]).toMatchObject({ to: DISPUTE_ALERT_ADDRESS, idempotencyKey: 'outside-refund-alert/paystack/dispute_9' });
    const read = calls.find(c => c.table === 'outside_refund_events');
    expect(read?.ops).toEqual(expect.arrayContaining([{ m: 'in', a: ['id', ['ev-1', 'ev-2']] }, { m: 'eq', a: ['state', 'reported'] }]));
  });

  it('a delivery refund stored deferred with no alert, whose amount happens to equal the items part, is alerted when promoted', async () => {
    tables.outside_refund_events = () => ({ data: [ev({ amount: '900.00' })], error: null });
    tables.payments = () => ({ data: [{ ...SALE, amount: 1000, waaiio_delivery_amount: 100 }], error: null });
    expect(await alertPromotedEvents(service, ['ev-1'])).toBe(1);
    expect(h.sendEmail.mock.calls[0][0]).toMatchObject({ to: DISPUTE_ALERT_ADDRESS, idempotencyKey: 'outside-refund-alert/paystack/7001' });
  });

  it('nothing to do for no ids; a read error sends nothing and never throws', async () => {
    expect(await alertPromotedEvents(service, [])).toBe(0);
    expect(calls).toHaveLength(0);
    tables.outside_refund_events = () => ({ data: null, error: { message: 'down' } });
    expect(await alertPromotedEvents(service, ['ev-1'])).toBe(0);
    expect(h.sendEmail).not.toHaveBeenCalled();
  });
});
