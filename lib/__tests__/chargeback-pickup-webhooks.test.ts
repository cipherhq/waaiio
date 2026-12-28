/**
 * Chargeback pickup (r8): the real Stripe and Paystack webhook routes.
 *
 * The pickup functions are controlled here (their own logic is proven in
 * lib/payments/__tests__/outside-refund-pickup.test.ts); Supabase is a recording
 * fake. Proves: signatures still checked first; top-up branches stay first and
 * unchanged (a top-up refund never reaches the sale pickup); the sale pickup runs
 * when no top-up matched; a 'retry' answers 500 so the provider resends; Paystack
 * refunds and disputes are claimed on their own key, completed on 'ok', failed on
 * 'retry'; a redelivery of a completed event answers 200 without picking up again
 * (so no second alert); dispute outcomes are logged only.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { createHmac } from 'crypto';
import { NextRequest } from 'next/server';

const h = vi.hoisted(() => ({
  getClient: (): unknown => null,
  pickupPaystack: vi.fn(),
  pickupStripeRefund: vi.fn(),
  pickupStripeDispute: vi.fn(),
}));

vi.mock('@/lib/payments/outside-refund-pickup', async () => {
  const actual = await vi.importActual<typeof import('@/lib/payments/outside-refund-pickup')>('@/lib/payments/outside-refund-pickup');
  return {
    ...actual,
    pickupPaystackEvent: h.pickupPaystack,
    pickupStripeChargeRefunded: h.pickupStripeRefund,
    pickupStripeDisputeCreated: h.pickupStripeDispute,
  };
});
vi.mock('@/lib/supabase/service', () => ({ createServiceClient: vi.fn(() => h.getClient()) }));
vi.mock('@sentry/nextjs', () => ({ captureException: vi.fn(), captureMessage: vi.fn() }));
vi.mock('@/lib/logger', () => {
  const noop = vi.fn();
  const log: Record<string, unknown> = { info: noop, warn: noop, error: noop, debug: noop };
  log.withContext = vi.fn(() => log);
  return { logger: log, generateRequestId: () => 'req-test' };
});
vi.mock('@/lib/observability/webhooks', () => {
  const noop = vi.fn();
  return {
    createWebhookLogger: vi.fn(() => ({
      received: noop, verified: noop, rejected: noop, ignored: noop, duplicate: noop, processed: noop, failed: noop,
    })),
  };
});
vi.mock('@/lib/observability/report-failure', () => ({ reportFailure: vi.fn() }));
vi.mock('@/lib/posthog/server', () => ({ getServerPostHog: vi.fn(() => null) }));
vi.mock('@/lib/email/client', () => ({ sendEmail: vi.fn() }));

const STRIPE_SECRET = 'whsec_test_chargeback_pickup';
const PAYSTACK_SECRET = ['sk', 'test', 'chargeback_pickup'].join('_');
vi.stubEnv('STRIPE_WEBHOOK_SECRET', STRIPE_SECRET);
vi.stubEnv('PAYSTACK_SECRET_KEY', PAYSTACK_SECRET);
vi.stubEnv('NEXT_PUBLIC_POSTHOG_KEY', '');

const { POST: stripePOST } = await import('@/app/api/payments/stripe-webhook/route');
const { POST: paystackPOST } = await import('@/app/api/payments/webhook/route');

type Call = { table: string; ops: Array<{ m: string; a: unknown[] }> };
type Result = { data: unknown; error: unknown };
let calls: Call[];
let rpcCalls: Array<[string, Record<string, unknown>]>;
let topupRow: Record<string, unknown> | null;
let processedRow: Record<string, unknown> | null;
let rpcAnswers: Record<string, Result>;

function makeClient() {
  return {
    rpc: vi.fn(async (name: string, args: Record<string, unknown>) => {
      rpcCalls.push([name, args]);
      return rpcAnswers[name] ?? { data: null, error: null };
    }),
    from(table: string) {
      const call: Call = { table, ops: [] };
      calls.push(call);
      const resolve = (): Result => {
        if (table === 'messaging_topup_purchases') return { data: topupRow, error: null };
        if (table === 'processed_webhook_events') return { data: processedRow, error: null };
        return { data: null, error: null };
      };
      const proxy: unknown = new Proxy({}, {
        get(_t, prop) {
          if (typeof prop !== 'string') return undefined;
          if (prop === 'then') { const p = Promise.resolve().then(resolve); return p.then.bind(p); }
          if (prop === 'maybeSingle' || prop === 'single') return () => Promise.resolve(resolve());
          return (...a: unknown[]) => { call.ops.push({ m: prop, a }); return proxy; };
        },
      });
      return proxy;
    },
  };
}

beforeEach(() => {
  calls = []; rpcCalls = []; topupRow = null; processedRow = null;
  rpcAnswers = {
    claim_webhook_event: { data: { claimed: true, claim_token: 'tok-1' }, error: null },
    complete_webhook_event: { data: true, error: null },
    process_topup_refund: { data: { status: 'ok' }, error: null },
  };
  h.pickupPaystack.mockReset().mockResolvedValue('ok');
  h.pickupStripeRefund.mockReset().mockResolvedValue('ok');
  h.pickupStripeDispute.mockReset().mockResolvedValue('ok');
  const client = makeClient();
  h.getClient = () => client;
});

const rpcNames = () => rpcCalls.map(([n]) => n);

// ── Stripe ──

function stripeReq(payload: Record<string, unknown>, secret = STRIPE_SECRET) {
  const body = JSON.stringify(payload);
  const t = Math.floor(Date.now() / 1000).toString();
  const sig = `t=${t},v1=${createHmac('sha256', secret).update(`${t}.${body}`).digest('hex')}`;
  return new NextRequest('https://example.test/api/payments/stripe-webhook', { method: 'POST', body, headers: { 'stripe-signature': sig } });
}
const refundEvent = (obj: Record<string, unknown> = {}) => ({
  id: 'evt_rf', type: 'charge.refunded',
  data: { object: { id: 'ch_1', payment_intent: 'pi_1', amount_refunded: 500, currency: 'usd', refunds: { data: [{ id: 're_1', amount: 500, status: 'succeeded' }] }, ...obj } },
});
const disputeEvent = () => ({
  id: 'evt_dp', type: 'charge.dispute.created',
  data: { object: { id: 'dp_1', charge: 'ch_1', payment_intent: 'pi_1', amount: 900, currency: 'usd' } },
});

describe('Stripe webhook: charge.refunded and charge.dispute.created', () => {
  it('a bad signature is refused before anything runs', async () => {
    const res = await stripePOST(stripeReq(refundEvent(), 'whsec_wrong'));
    expect(res.status).toBe(400);
    expect(h.pickupStripeRefund).not.toHaveBeenCalled();
    expect(calls).toHaveLength(0);
  });

  it('a refund on a sale (no top-up): the sale pickup runs, then the event is marked processed', async () => {
    const res = await stripePOST(stripeReq(refundEvent()));
    expect(res.status).toBe(200);
    expect(h.pickupStripeRefund).toHaveBeenCalledTimes(1);
    expect(h.pickupStripeRefund.mock.calls[0][1]).toMatchObject({ id: 'ch_1', payment_intent: 'pi_1' });
    const marked = calls.filter(c => c.table === 'processed_webhook_events' && c.ops.some(o => o.m === 'upsert'));
    expect(marked).toHaveLength(1);
  });

  it('a top-up refund keeps the top-up path and never reaches the sale pickup', async () => {
    topupRow = { id: 'tp-1', status: 'completed', package_amount_minor: 500 };
    const res = await stripePOST(stripeReq(refundEvent()));
    expect(res.status).toBe(200);
    expect(rpcNames()).toContain('process_topup_refund');
    expect(rpcCalls.find(([n]) => n === 'process_topup_refund')![1]).toEqual({ p_purchase_id: 'tp-1', p_provider_refund_id: 're_1', p_this_refund_amount_minor: 500 });
    expect(h.pickupStripeRefund).not.toHaveBeenCalled();
  });

  it('a retry from the pickup answers 500 and does not mark the event processed', async () => {
    h.pickupStripeRefund.mockResolvedValue('retry');
    const res = await stripePOST(stripeReq(refundEvent()));
    expect(res.status).toBe(500);
    expect(calls.filter(c => c.table === 'processed_webhook_events' && c.ops.some(o => o.m === 'upsert'))).toHaveLength(0);
  });

  it('a redelivered event already processed answers 200 without picking up again', async () => {
    processedRow = { id: 'pwe-1' };
    const res = await stripePOST(stripeReq(refundEvent()));
    expect(res.status).toBe(200);
    expect(h.pickupStripeRefund).not.toHaveBeenCalled();
  });

  it('a dispute on a sale: the dispute pickup runs; a top-up dispute keeps the top-up path', async () => {
    expect((await stripePOST(stripeReq(disputeEvent()))).status).toBe(200);
    expect(h.pickupStripeDispute).toHaveBeenCalledTimes(1);
    h.pickupStripeDispute.mockClear();
    topupRow = { id: 'tp-1', status: 'completed', package_amount_minor: 900 };
    expect((await stripePOST(stripeReq(disputeEvent()))).status).toBe(200);
    expect(h.pickupStripeDispute).not.toHaveBeenCalled();
    expect(rpcNames()).toContain('process_topup_refund');
  });

  it('a dispute retry answers 500', async () => {
    h.pickupStripeDispute.mockResolvedValue('retry');
    expect((await stripePOST(stripeReq(disputeEvent()))).status).toBe(500);
  });

  it('charge.dispute.closed is logged only: no pickup, no report', async () => {
    const res = await stripePOST(stripeReq({ id: 'evt_dc', type: 'charge.dispute.closed', data: { object: { id: 'dp_1', charge: 'ch_1', status: 'won' } } }));
    expect(res.status).toBe(200);
    expect(h.pickupStripeDispute).not.toHaveBeenCalled();
    expect(h.pickupStripeRefund).not.toHaveBeenCalled();
    expect(rpcNames()).not.toContain('svc_report_outside_refund');
  });
});

// ── Paystack ──

function paystackReq(payload: Record<string, unknown>, secret = PAYSTACK_SECRET) {
  const body = JSON.stringify(payload);
  const sig = createHmac('sha512', secret).update(body).digest('hex');
  return new NextRequest('https://example.test/api/payments/webhook', { method: 'POST', body, headers: { 'x-paystack-signature': sig } });
}
const psRefund = (data: Record<string, unknown> = {}) => ({ event: 'refund.processed', data: { id: 7001, amount: 25000, currency: 'NGN', transaction: { reference: 'REF-1' }, ...data } });
const psDispute = () => ({ event: 'charge.dispute.create', data: { id: 88, refund_amount: 30000, currency: 'NGN', transaction: { reference: 'REF-1' } } });

describe('Paystack webhook: refund.processed and charge.dispute.create', () => {
  it('a bad signature is refused before anything runs', async () => {
    const res = await paystackPOST(paystackReq(psRefund(), 'sk_test_wrong'));
    expect(res.status).toBe(400);
    expect(rpcCalls).toHaveLength(0);
    expect(h.pickupPaystack).not.toHaveBeenCalled();
  });

  it('a sale refund: claimed on its own key, the top-up check first, then the pickup, then completed', async () => {
    const res = await paystackPOST(paystackReq(psRefund()));
    expect(res.status).toBe(200);
    expect(rpcCalls[0]).toEqual(['claim_webhook_event', { p_event_id: 'paystack-refund.processed-7001', p_gateway: 'paystack', p_event_type: 'refund.processed' }]);
    const topupLookup = calls.find(c => c.table === 'messaging_topup_purchases');
    expect(topupLookup).toBeDefined();
    expect(h.pickupPaystack).toHaveBeenCalledWith(expect.anything(), 'refund.processed', expect.objectContaining({ id: 7001 }));
    expect(rpcCalls.at(-1)).toEqual(['complete_webhook_event', { p_event_id: 'paystack-refund.processed-7001', p_claim_token: 'tok-1' }]);
    // The sale's own reference-keyed row is never touched by a refund event.
    expect(calls.filter(c => c.table === 'processed_webhook_events')).toHaveLength(0);
  });

  it('a top-up refund keeps the top-up RPC unchanged and never reaches the sale pickup', async () => {
    topupRow = { id: 'tp-1', status: 'completed', package_amount_minor: 25000, gateway: 'paystack' };
    const res = await paystackPOST(paystackReq(psRefund()));
    expect(res.status).toBe(200);
    expect(rpcCalls.find(([n]) => n === 'process_topup_refund')![1]).toEqual({ p_purchase_id: 'tp-1', p_provider_refund_id: 7001, p_this_refund_amount_minor: 25000 });
    expect(h.pickupPaystack).not.toHaveBeenCalled();
    expect(rpcNames().at(-1)).toBe('complete_webhook_event');
  });

  it('a failed top-up RPC answers 500 and fails the claim', async () => {
    topupRow = { id: 'tp-1', status: 'completed', package_amount_minor: 25000, gateway: 'paystack' };
    rpcAnswers.process_topup_refund = { data: null, error: { message: 'boom' } };
    const res = await paystackPOST(paystackReq(psRefund()));
    expect(res.status).toBe(500);
    expect(rpcNames()).toContain('fail_webhook_event');
    expect(rpcNames()).not.toContain('complete_webhook_event');
  });

  it('a refund with no id but a reference keeps the top-up path on a ref- key', async () => {
    const res = await paystackPOST(paystackReq({ event: 'refund.processed', data: { amount: 25000, currency: 'NGN', transaction: { reference: 'REF-1' } } }));
    expect(res.status).toBe(200);
    expect(rpcCalls[0][1]).toMatchObject({ p_event_id: 'paystack-refund.processed-ref-REF-1' });
  });

  it('a refund or dispute with neither id nor reference is ignored with 200, nothing claimed', async () => {
    const res = await paystackPOST(paystackReq({ event: 'charge.dispute.create', data: { refund_amount: 100 } }));
    expect(res.status).toBe(200);
    expect(rpcCalls).toHaveLength(0);
  });

  it('a dispute: claimed on its own key and picked up', async () => {
    const res = await paystackPOST(paystackReq(psDispute()));
    expect(res.status).toBe(200);
    expect(rpcCalls[0][1]).toMatchObject({ p_event_id: 'paystack-charge.dispute.create-88', p_event_type: 'charge.dispute.create' });
    expect(h.pickupPaystack).toHaveBeenCalledWith(expect.anything(), 'charge.dispute.create', expect.objectContaining({ id: 88 }));
    expect(calls.find(c => c.table === 'messaging_topup_purchases')).toBeUndefined();
  });

  it('a pickup retry answers 500 and fails the claim so Paystack resends', async () => {
    h.pickupPaystack.mockResolvedValue('retry');
    const res = await paystackPOST(paystackReq(psRefund()));
    expect(res.status).toBe(500);
    expect(rpcCalls.find(([n]) => n === 'fail_webhook_event')![1]).toMatchObject({ p_event_id: 'paystack-refund.processed-7001', p_claim_token: 'tok-1' });
  });

  it('a pickup that throws is a retry too', async () => {
    h.pickupPaystack.mockRejectedValue(new Error('unexpected'));
    expect((await paystackPOST(paystackReq(psDispute()))).status).toBe(500);
    expect(rpcNames()).toContain('fail_webhook_event');
  });

  it('a redelivery of a completed event answers 200 and picks up nothing (no second alert)', async () => {
    rpcAnswers.claim_webhook_event = { data: { claimed: false, reason: 'already_completed' }, error: null };
    const res = await paystackPOST(paystackReq(psDispute()));
    expect(res.status).toBe(200);
    expect(h.pickupPaystack).not.toHaveBeenCalled();
  });

  it('an event still in progress elsewhere answers 500 so it is resent later', async () => {
    rpcAnswers.claim_webhook_event = { data: { claimed: false, reason: 'in_progress' }, error: null };
    expect((await paystackPOST(paystackReq(psRefund()))).status).toBe(500);
    expect(h.pickupPaystack).not.toHaveBeenCalled();
  });

  it('a claim error answers 500', async () => {
    rpcAnswers.claim_webhook_event = { data: null, error: { message: 'db down' } };
    expect((await paystackPOST(paystackReq(psRefund()))).status).toBe(500);
  });

  it('a lost completion answers 500', async () => {
    rpcAnswers.complete_webhook_event = { data: false, error: null };
    expect((await paystackPOST(paystackReq(psRefund()))).status).toBe(500);
  });

  it('charge.dispute.resolve is logged only: nothing claimed, nothing picked up', async () => {
    const res = await paystackPOST(paystackReq({ event: 'charge.dispute.resolve', data: { id: 88, status: 'resolved', resolution: 'merchant-accepted' } }));
    expect(res.status).toBe(200);
    expect(rpcCalls).toHaveLength(0);
    expect(h.pickupPaystack).not.toHaveBeenCalled();
  });
});
