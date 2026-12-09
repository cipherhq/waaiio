/**
 * Late payment part 2 (S10 / F15): provider webhook answers for each of the 6 routes.
 *
 * Runs the real route handlers. `reconcilePayment` is the only controlled part of
 * `@/lib/payments/reconcile`; `throwUnlessAcknowledged` and `ReconcileRetryableError`
 * stay real. For both Paystack routes `processPaystackChargeSuccess` is real too, so the
 * new `late_recorded` / `retryable` outcomes are exercised through `./reconcile`.
 *
 * Cases per route:
 *  a. payment recorded as late → 200 and the route's normal completed/dedup write
 *  b. not recorded, retryable (Stage 1 error; Stage 2 recording failure) → 5xx, no
 *     completed/dedup write; the event row is marked failed where the route does that
 *  c. redelivery after (b) with a late / completed result → 200
 *  d. an unsigned or badly signed request is refused exactly as before
 *
 * Supabase is a recording fake (no database); provider HTTP (PayPal verify, Paystack
 * BYO verify) is a stubbed global fetch (no network).
 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { createHmac } from 'crypto';
import { NextRequest } from 'next/server';

// ═══════════════════════════════════════════════════════════
// Hoisted shared state for the mock factories
// ═══════════════════════════════════════════════════════════

const h = vi.hoisted(() => ({
  reconcile: vi.fn(),
  getClient: (): unknown => null,
}));

vi.mock('@/lib/payments/reconcile', async () => {
  const actual = await vi.importActual<typeof import('@/lib/payments/reconcile')>('@/lib/payments/reconcile');
  return { ...actual, reconcilePayment: h.reconcile };
});

vi.mock('@/lib/supabase/service', () => ({
  createServiceClient: vi.fn(() => h.getClient()),
}));

vi.mock('@sentry/nextjs', () => ({
  captureException: vi.fn(),
  captureMessage: vi.fn(),
}));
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
      received: noop, verified: noop, rejected: noop, ignored: noop,
      duplicate: noop, processed: noop, failed: noop,
    })),
  };
});
vi.mock('@/lib/observability/report-failure', () => ({ reportFailure: vi.fn() }));
vi.mock('@/lib/posthog/server', () => ({ getServerPostHog: vi.fn(() => null) }));
vi.mock('@/lib/fraud/detect', () => ({ checkPaymentFraud: vi.fn() }));
vi.mock('@/lib/alerts/create-alert', () => ({ createAlert: vi.fn() }));
vi.mock('@/lib/email/client', () => ({ sendEmail: vi.fn() }));
vi.mock('@/lib/payments/send-confirmation', () => ({ sendProactiveConfirmation: vi.fn() }));
vi.mock('@/lib/payments/process-success', () => ({ processSuccessfulPayment: vi.fn() }));
vi.mock('@/lib/payments/notify-charge-failed', () => ({ notifyCustomerChargeFailed: vi.fn() }));
vi.mock('@/lib/payments/paystack-card-authorization', () => ({
  normalizePaystackCardAuthorization: vi.fn(() => null),
  persistPaystackCardAuthorization: vi.fn(),
}));
vi.mock('@/lib/payments/charge-role-resolver', () => ({
  resolveChargeRole: vi.fn(async () => ({ ok: true, role: 'A', signals: {}, detail: 'payment_id=pay-1' })),
}));
vi.mock('@/lib/payments/flutterwave-subscription', () => ({
  correlateProviderSubscription: vi.fn(),
  correlateProviderSubscriptionExhaustive: vi.fn(async () => ({ ok: false, reason: 'not_found' })),
  verifySubscriptionStatus: vi.fn(),
}));
vi.mock('@/lib/payments/flutterwave-verify', () => ({ verifyTransactionById: vi.fn() }));
vi.mock('@/lib/encryption', () => ({
  decryptToken: vi.fn((s: string) => (s === 'enc-byo-key' ? BYO_KEY_PLAIN : null)),
}));

// ═══════════════════════════════════════════════════════════
// Test secrets (set before the routes are imported: several read env at load)
// ═══════════════════════════════════════════════════════════

const STRIPE_SECRET = 'whsec_test_late_payment_s10';
const SQUARE_KEY = 'sq_sig_test_late_payment_s10';
const SQUARE_URL = 'https://example.test/api/payments/square-webhook';
const FLW_HASH = 'flw_hash_test_late_payment_s10';
const PAYSTACK_SECRET = ['sk', 'test', 'paystack_late_payment_s10'].join('_');
const BYO_KEY_PLAIN = ['sk', 'test', 'byo_late_payment_s10'].join('_');
const BIZ = 'biz-byo-1';

vi.stubEnv('STRIPE_WEBHOOK_SECRET', STRIPE_SECRET);
vi.stubEnv('SQUARE_WEBHOOK_SIGNATURE_KEY', SQUARE_KEY);
vi.stubEnv('SQUARE_WEBHOOK_NOTIFICATION_URL', SQUARE_URL);
vi.stubEnv('PAYPAL_WEBHOOK_ID', 'WH-ID-TEST');
vi.stubEnv('PAYPAL_CLIENT_ID', 'pp-client-test');
vi.stubEnv('PAYPAL_CLIENT_SECRET', 'pp-secret-test');
vi.stubEnv('PAYPAL_ENVIRONMENT', 'sandbox');
vi.stubEnv('FLUTTERWAVE_WEBHOOK_HASH', FLW_HASH);
vi.stubEnv('FLUTTERWAVE_SECRET_KEY', 'flw-sk-test');
vi.stubEnv('PAYSTACK_SECRET_KEY', PAYSTACK_SECRET);
vi.stubEnv('NEXT_PUBLIC_POSTHOG_KEY', '');

const { POST: stripePOST } = await import('@/app/api/payments/stripe-webhook/route');
const { POST: squarePOST } = await import('@/app/api/payments/square-webhook/route');
const { POST: paypalPOST } = await import('@/app/api/payments/paypal-webhook/route');
const { POST: flutterwavePOST } = await import('@/app/api/webhooks/flutterwave/route');
const { POST: paystackPOST } = await import('@/app/api/payments/webhook/route');
const { POST: byoPOST } = await import('@/app/api/payments/byo-webhook/[businessId]/route');
const reconcileModule = await import('@/lib/payments/reconcile');

// ═══════════════════════════════════════════════════════════
// Recording Supabase fake
// ═══════════════════════════════════════════════════════════

interface Call {
  table: string;
  ops: Array<{ m: string; a: unknown[] }>;
  terminal?: 'single' | 'maybeSingle';
}
type Result = { data: unknown; error: unknown };

const MUTATIONS = ['insert', 'update', 'upsert', 'delete'];
function opOf(c: Call): string {
  return c.ops.find(o => MUTATIONS.includes(o.m))?.m ?? 'select';
}
function valuesOf(c: Call): Record<string, unknown> | undefined {
  return c.ops.find(o => MUTATIONS.includes(o.m))?.a[0] as Record<string, unknown> | undefined;
}
function eqsOf(c: Call): Array<[unknown, unknown]> {
  return c.ops.filter(o => o.m === 'eq').map(o => [o.a[0], o.a[1]]);
}

let calls: Call[] = [];
let paymentRow: Record<string, unknown>;
let credsRow: Record<string, unknown> | null;

function resolveCall(c: Call): Result {
  const op = opOf(c);
  if (c.table === 'processed_webhook_events') {
    // Paystack platform claim: upsert(...).select().single()
    if (op === 'upsert' && c.terminal === 'single') {
      return { data: { id: 'pwe-1', status: 'processing', attempts: 1 }, error: null };
    }
    return { data: null, error: null }; // never processed before
  }
  if (c.table === 'payments') {
    if (op === 'update') return { data: [{ id: paymentRow.id }], error: null };
    if (op === 'select') return c.terminal ? { data: paymentRow, error: null } : { data: [paymentRow], error: null };
  }
  if (c.table === 'business_payment_credentials') return { data: credsRow, error: null };
  return { data: null, error: null };
}

function makeClient() {
  const rpc = vi.fn(async () => ({ data: null, error: null }));
  return {
    rpc,
    from(table: string) {
      const call: Call = { table, ops: [] };
      calls.push(call);
      const proxy: unknown = new Proxy({}, {
        get(_t, prop) {
          if (typeof prop !== 'string') return undefined;
          if (prop === 'then' || prop === 'catch' || prop === 'finally') {
            const p = Promise.resolve().then(() => resolveCall(call));
            return (p as unknown as Record<string, (...x: unknown[]) => unknown>)[prop].bind(p);
          }
          if (prop === 'single' || prop === 'maybeSingle') {
            return () => { call.terminal = prop; return Promise.resolve(resolveCall(call)); };
          }
          return (...a: unknown[]) => { call.ops.push({ m: prop, a }); return proxy; };
        },
      });
      return proxy;
    },
  };
}

/** All non-select writes on processed_webhook_events, simplified for exact assertions. */
function eventWrites() {
  return calls
    .filter(c => c.table === 'processed_webhook_events' && opOf(c) !== 'select')
    .map(c => ({ op: opOf(c), values: valuesOf(c), eq: eqsOf(c) }));
}

// ═══════════════════════════════════════════════════════════
// Reconcile results
// ═══════════════════════════════════════════════════════════

const LATE = {
  providerOutcome: 'verified',
  acknowledgeSuccess: true,
  lifecycle: {
    status: 'late_payment', retryable: false, reason: 'late_payment: late',
    latePayment: { kind: 'late', recordId: 'r1', reason: 'order_closed' },
    stages: { providerPaid: false, businessFinalized: false, customerConfirmed: false },
  },
};
const STAGE1_RETRY = {
  providerOutcome: 'verified',
  acknowledgeSuccess: false,
  lifecycle: {
    status: 'retryable_failed', retryable: true, reason: 'late_payment_stage1_error',
    stages: { providerPaid: false, businessFinalized: false, customerConfirmed: false },
  },
};
const STAGE2_RETRY = {
  providerOutcome: 'verified',
  acknowledgeSuccess: false,
  lifecycle: {
    status: 'retryable_failed', retryable: true, reason: 'late_payment_recording_failed',
    stages: { providerPaid: true, businessFinalized: false, customerConfirmed: false },
  },
};
const COMPLETED = {
  providerOutcome: 'verified',
  acknowledgeSuccess: true,
  lifecycle: {
    status: 'completed', retryable: false,
    stages: { providerPaid: true, businessFinalized: true, customerConfirmed: true },
  },
};
const RETRY_CASES = [
  ['Stage 1 error (providerPaid false)', STAGE1_RETRY],
  ['Stage 2 recording failure (providerPaid true)', STAGE2_RETRY],
] as const;
const REDELIVERY_CASES = [
  ['late', LATE],
  ['completed', COMPLETED],
] as const;

// ═══════════════════════════════════════════════════════════
// Fetch stub (PayPal verify, Paystack BYO verify)
// ═══════════════════════════════════════════════════════════

let paypalVerification = 'SUCCESS';
const fetchMock = vi.fn(async (url: string) => {
  const u = String(url);
  const json = (body: unknown) => ({ ok: true, status: 200, json: async () => body });
  if (u.endsWith('/v1/oauth2/token')) return json({ access_token: 'pp-access-test' });
  if (u.endsWith('/v1/notifications/verify-webhook-signature')) return json({ verification_status: paypalVerification });
  if (u.startsWith('https://api.paystack.co/transaction/verify/')) {
    return json({ data: { status: 'success', amount: 500000, currency: 'NGN', reference: 'BYO-REF-1', id: 5501, channel: 'card' } });
  }
  throw new Error(`unexpected fetch ${u}`);
});

beforeEach(() => {
  calls = [];
  h.reconcile.mockReset();
  // one client per request is enough; createServiceClient may be called twice (route + catch)
  const client = makeClient();
  h.getClient = () => client;
  credsRow = null;
  paypalVerification = 'SUCCESS';
  fetchMock.mockClear();
  vi.stubGlobal('fetch', fetchMock);
});
afterEach(() => { vi.unstubAllGlobals(); });

it('setup: reconcile helpers are the real ones and webhook-handler uses the mocked reconcilePayment', () => {
  expect(reconcileModule.reconcilePayment).toBe(h.reconcile);
  expect(() => reconcileModule.throwUnlessAcknowledged(STAGE1_RETRY as never)).toThrow(reconcileModule.ReconcileRetryableError);
  expect(reconcileModule.throwUnlessAcknowledged(LATE as never)).toBe(LATE);
});

// ═══════════════════════════════════════════════════════════
// 1. Stripe
// ═══════════════════════════════════════════════════════════

describe('Stripe webhook (checkout.session.completed order path)', () => {
  const body = JSON.stringify({
    id: 'evt_s10', type: 'checkout.session.completed',
    data: { object: { id: 'cs_s10', payment_status: 'paid', amount_total: 5000, currency: 'usd', payment_intent: 'pi_s10' } },
  });
  function sign(secret = STRIPE_SECRET) {
    const t = Math.floor(Date.now() / 1000).toString();
    return `t=${t},v1=${createHmac('sha256', secret).update(`${t}.${body}`).digest('hex')}`;
  }
  function req(sig: string | null) {
    const headers: Record<string, string> = {};
    if (sig !== null) headers['stripe-signature'] = sig;
    return new NextRequest('https://example.test/api/payments/stripe-webhook', { method: 'POST', body, headers });
  }
  beforeEach(() => {
    paymentRow = { id: 'pay-stripe', amount: 50, status: 'pending', gateway_reference: 'cs_s10', payment_authority_version: 1, finalization_completed_at: null };
  });
  const completedUpsert = {
    op: 'upsert',
    values: { event_id: 'stripe-evt_s10', gateway: 'stripe', event_type: 'stripe_checkout.session.completed', processed_at: expect.any(String) },
    eq: [],
  };

  it('stripe (a) late recorded → 200 and completed de-dup upsert', async () => {
    h.reconcile.mockResolvedValue(LATE);
    const res = await stripePOST(req(sign()));
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ received: true });
    expect(h.reconcile).toHaveBeenCalledWith(expect.anything(), 'pay-stripe', 'webhook', expect.objectContaining({ status: 'verified' }));
    expect(eventWrites()).toEqual([completedUpsert]);
  });

  it.each(RETRY_CASES)('stripe (b) retryable %s → 500, event marked failed, no de-dup upsert', async (_l, result) => {
    h.reconcile.mockResolvedValue(result);
    const res = await stripePOST(req(sign()));
    expect(res.status).toBe(500);
    expect(await res.json()).toEqual({ error: 'Processing failed' });
    expect(eventWrites()).toEqual([{
      op: 'update',
      values: { status: 'failed', last_error: expect.stringContaining('ReconcileRetryableError'), last_attempted_at: expect.any(String) },
      eq: [['event_id', 'stripe-evt_s10']],
    }]);
  });

  it.each(REDELIVERY_CASES)('stripe (c) redelivery after retryable, now %s → 200 and de-dup upsert', async (_l, result) => {
    h.reconcile.mockResolvedValueOnce(STAGE1_RETRY);
    expect((await stripePOST(req(sign()))).status).toBe(500);
    calls = [];
    h.reconcile.mockResolvedValueOnce(result);
    const res = await stripePOST(req(sign()));
    expect(res.status).toBe(200);
    expect(eventWrites()).toEqual([completedUpsert]);
  });

  it('stripe (d) unsigned and badly signed requests still refused with 400', async () => {
    for (const sig of [null, sign('whsec_wrong')]) {
      const res = await stripePOST(req(sig));
      expect(res.status).toBe(400);
      expect(await res.json()).toEqual({ message: 'Invalid signature' });
    }
    expect(h.reconcile).not.toHaveBeenCalled();
    expect(calls).toEqual([]);
  });
});

// ═══════════════════════════════════════════════════════════
// 2. Square
// ═══════════════════════════════════════════════════════════

describe('Square webhook (payment.updated COMPLETED)', () => {
  const body = JSON.stringify({
    type: 'payment.updated', event_id: 'sq-evt-s10',
    data: { object: { payment: {
      id: 'sqp_s10', order_id: 'sq-order-s10', status: 'COMPLETED', source_type: 'CARD',
      total_money: { amount: 5000 }, amount_money: { amount: 5000, currency: 'USD' },
    } } },
  });
  function sign(key = SQUARE_KEY) {
    return createHmac('sha256', key).update(SQUARE_URL + body).digest('base64');
  }
  function req(sig: string | null) {
    const headers: Record<string, string> = {};
    if (sig !== null) headers['x-square-hmacsha256-signature'] = sig;
    return new NextRequest('https://example.test/api/payments/square-webhook', { method: 'POST', body, headers });
  }
  beforeEach(() => {
    paymentRow = {
      id: 'pay-square', amount: 50, status: 'pending', gateway_reference: 'SQ-REF-1',
      metadata: { square_order_id: 'sq-order-s10' }, payment_authority_version: 1, finalization_completed_at: null,
    };
  });
  const completedUpsert = {
    op: 'upsert',
    values: { event_id: 'sq-evt-s10', gateway: 'square', event_type: 'square_payment.updated', processed_at: expect.any(String) },
    eq: [],
  };

  it('square (a) late recorded → 200 and completed de-dup upsert', async () => {
    h.reconcile.mockResolvedValue(LATE);
    const res = await squarePOST(req(sign()));
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ received: true });
    expect(h.reconcile).toHaveBeenCalledWith(expect.anything(), 'pay-square', 'webhook', expect.objectContaining({ status: 'verified' }));
    expect(eventWrites()).toEqual([completedUpsert]);
  });

  it.each(RETRY_CASES)('square (b) retryable %s → 500, event marked failed, no de-dup upsert', async (_l, result) => {
    h.reconcile.mockResolvedValue(result);
    const res = await squarePOST(req(sign()));
    expect(res.status).toBe(500);
    expect(await res.json()).toEqual({ error: 'Processing failed' });
    expect(eventWrites()).toEqual([{
      op: 'update',
      values: { status: 'failed', last_error: expect.stringContaining('ReconcileRetryableError'), last_attempted_at: expect.any(String) },
      eq: [['event_id', 'sq-evt-s10']],
    }]);
  });

  it.each(REDELIVERY_CASES)('square (c) redelivery after retryable, now %s → 200 and de-dup upsert', async (_l, result) => {
    h.reconcile.mockResolvedValueOnce(STAGE2_RETRY);
    expect((await squarePOST(req(sign()))).status).toBe(500);
    calls = [];
    h.reconcile.mockResolvedValueOnce(result);
    const res = await squarePOST(req(sign()));
    expect(res.status).toBe(200);
    expect(eventWrites()).toEqual([completedUpsert]);
  });

  it('square (d) unsigned and badly signed requests still refused with 400', async () => {
    for (const sig of [null, sign('sq_wrong_key')]) {
      const res = await squarePOST(req(sig));
      expect(res.status).toBe(400);
      expect(await res.json()).toEqual({ message: 'Invalid signature' });
    }
    expect(h.reconcile).not.toHaveBeenCalled();
    expect(calls).toEqual([]);
  });
});

// ═══════════════════════════════════════════════════════════
// 3. PayPal
// ═══════════════════════════════════════════════════════════

describe('PayPal webhook (PAYMENT.CAPTURE.COMPLETED)', () => {
  const body = JSON.stringify({
    id: 'WH-EVT-S10', event_type: 'PAYMENT.CAPTURE.COMPLETED',
    resource: {
      id: 'cap_s10', amount: { value: '50.00', currency_code: 'USD' },
      supplementary_data: { related_ids: { order_id: 'PP-ORDER-S10' } },
    },
  });
  function req() {
    return new NextRequest('https://example.test/api/payments/paypal-webhook', {
      method: 'POST', body,
      headers: {
        'paypal-auth-algo': 'SHA256withRSA', 'paypal-cert-url': 'https://api.sandbox.paypal.com/cert',
        'paypal-transmission-id': 't-1', 'paypal-transmission-sig': 'sig', 'paypal-transmission-time': '2026-12-09T00:00:00Z',
      },
    });
  }
  beforeEach(() => {
    paymentRow = {
      id: 'pay-paypal', booking_id: null, order_id: 'ord-1', amount: 50, status: 'pending',
      gateway_reference: 'PP-ORDER-S10', payment_authority_version: 1, finalization_completed_at: null,
      invoice_id: null, campaign_id: null, reservation_id: null,
    };
  });
  const completedUpsert = {
    op: 'upsert',
    values: { event_id: 'paypal-WH-EVT-S10', gateway: 'paypal', event_type: 'paypal_PAYMENT.CAPTURE.COMPLETED', processed_at: expect.any(String) },
    eq: [],
  };

  it('paypal (a) late recorded → 200 and completed de-dup upsert', async () => {
    h.reconcile.mockResolvedValue(LATE);
    const res = await paypalPOST(req());
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ received: true });
    expect(h.reconcile).toHaveBeenCalledWith(expect.anything(), 'pay-paypal', 'webhook', expect.objectContaining({ status: 'verified' }));
    expect(eventWrites()).toEqual([completedUpsert]);
  });

  it.each(RETRY_CASES)('paypal (b) retryable %s → 500, event marked failed, no de-dup upsert', async (_l, result) => {
    h.reconcile.mockResolvedValue(result);
    const res = await paypalPOST(req());
    expect(res.status).toBe(500);
    expect(await res.json()).toEqual({ error: 'Processing failed' });
    expect(eventWrites()).toEqual([{
      op: 'update',
      values: { status: 'failed', last_error: expect.stringContaining('ReconcileRetryableError'), last_attempted_at: expect.any(String) },
      eq: [['event_id', 'paypal-WH-EVT-S10']],
    }]);
  });

  it.each(REDELIVERY_CASES)('paypal (c) redelivery after retryable, now %s → 200 and de-dup upsert', async (_l, result) => {
    h.reconcile.mockResolvedValueOnce(STAGE1_RETRY);
    expect((await paypalPOST(req())).status).toBe(500);
    calls = [];
    h.reconcile.mockResolvedValueOnce(result);
    const res = await paypalPOST(req());
    expect(res.status).toBe(200);
    expect(eventWrites()).toEqual([completedUpsert]);
  });

  it('paypal (d) signature PayPal does not verify still refused with 401', async () => {
    paypalVerification = 'FAILURE';
    const res = await paypalPOST(req());
    expect(res.status).toBe(401);
    expect(await res.json()).toEqual({ message: 'Invalid signature' });
    expect(fetchMock).toHaveBeenCalledWith(
      'https://api-m.sandbox.paypal.com/v1/notifications/verify-webhook-signature', expect.anything(),
    );
    expect(h.reconcile).not.toHaveBeenCalled();
    expect(calls).toEqual([]);
  });
});

// ═══════════════════════════════════════════════════════════
// 4. Flutterwave
// ═══════════════════════════════════════════════════════════

describe('Flutterwave webhook (charge.completed business payment)', () => {
  const body = JSON.stringify({
    event: 'charge.completed',
    data: { id: 777001, tx_ref: 'FLW-REF-S10', status: 'successful', amount: 50, currency: 'NGN', payment_type: 'card', app_fee: 0.7 },
  });
  function sign(secret = FLW_HASH) {
    return createHmac('sha256', secret).update(body).digest('base64');
  }
  function req(sig: string | null) {
    const headers: Record<string, string> = {};
    if (sig !== null) headers['flutterwave-signature'] = sig;
    return new NextRequest('https://example.test/api/webhooks/flutterwave', { method: 'POST', body, headers });
  }
  beforeEach(() => {
    paymentRow = {
      id: 'pay-flw', booking_id: null, amount: 50, reservation_id: null, order_id: 'ord-1', status: 'pending',
      gateway_reference: 'FLW-REF-S10', payment_authority_version: 1, finalization_completed_at: null,
      invoice_id: null, campaign_id: null,
    };
  });
  const completedUpsert = {
    op: 'upsert',
    values: { event_id: 'flw-FLW-REF-S10', gateway: 'flutterwave', event_type: 'charge.completed', processed_at: expect.any(String) },
    eq: [],
  };

  it('flutterwave (a) late recorded → 200 and completed de-dup upsert', async () => {
    h.reconcile.mockResolvedValue(LATE);
    const res = await flutterwavePOST(req(sign()));
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ message: 'OK' });
    expect(h.reconcile).toHaveBeenCalledWith(expect.anything(), 'pay-flw', 'webhook', expect.objectContaining({ status: 'verified' }));
    expect(eventWrites()).toEqual([completedUpsert]);
  });

  it.each(RETRY_CASES)('flutterwave (b) retryable %s → 500 and no de-dup upsert', async (_l, result) => {
    h.reconcile.mockResolvedValue(result);
    const res = await flutterwavePOST(req(sign()));
    expect(res.status).toBe(500);
    expect(await res.json()).toEqual({ received: true });
    // This route keeps no failed-event row: the absent de-dup row is what lets Flutterwave redeliver.
    expect(eventWrites()).toEqual([]);
  });

  it.each(REDELIVERY_CASES)('flutterwave (c) redelivery after retryable, now %s → 200 and de-dup upsert', async (_l, result) => {
    h.reconcile.mockResolvedValueOnce(STAGE2_RETRY);
    expect((await flutterwavePOST(req(sign()))).status).toBe(500);
    calls = [];
    h.reconcile.mockResolvedValueOnce(result);
    const res = await flutterwavePOST(req(sign()));
    expect(res.status).toBe(200);
    expect(eventWrites()).toEqual([completedUpsert]);
  });

  it('flutterwave (d) unsigned and badly signed requests still refused with 401', async () => {
    for (const sig of [null, sign('flw_wrong_hash')]) {
      const res = await flutterwavePOST(req(sig));
      expect(res.status).toBe(401);
      expect(await res.json()).toEqual({ message: 'Invalid signature' });
    }
    expect(h.reconcile).not.toHaveBeenCalled();
    expect(calls).toEqual([]);
  });
});

// ═══════════════════════════════════════════════════════════
// 5. Paystack platform
// ═══════════════════════════════════════════════════════════

describe('Paystack platform webhook (charge.success, real processPaystackChargeSuccess)', () => {
  const body = JSON.stringify({
    event: 'charge.success',
    data: { reference: 'PS-REF-S10', id: 9001, amount: 500000, currency: 'NGN', channel: 'card' },
  });
  function sign(secret = PAYSTACK_SECRET) {
    return createHmac('sha512', secret).update(body).digest('hex');
  }
  function req(sig: string | null) {
    const headers: Record<string, string> = {};
    if (sig !== null) headers['x-paystack-signature'] = sig;
    return new NextRequest('https://example.test/api/payments/webhook', { method: 'POST', body, headers });
  }
  beforeEach(() => {
    paymentRow = {
      id: 'pay-ps', status: 'pending', amount: 5000, booking_id: null, invoice_id: null, campaign_id: null,
      reservation_id: null, order_id: 'ord-1', metadata: {}, gateway: 'paystack',
      payment_authority_version: 1, finalization_completed_at: null,
    };
  });
  const claim = {
    op: 'upsert',
    values: {
      event_id: 'paystack-PS-REF-S10', gateway: 'paystack', event_type: 'charge.success', status: 'processing',
      attempts: 1, first_received_at: expect.any(String), last_attempted_at: expect.any(String),
    },
    eq: [],
  };
  const completed = {
    op: 'update',
    values: { status: 'completed', completed_at: expect.any(String) },
    eq: [['event_id', 'paystack-PS-REF-S10']],
  };

  it('paystack (a) late recorded → 200 and event row marked completed', async () => {
    h.reconcile.mockResolvedValue(LATE);
    const res = await paystackPOST(req(sign()));
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ received: true });
    // reached through the real processPaystackChargeSuccess → ./reconcile
    expect(h.reconcile).toHaveBeenCalledWith(expect.anything(), 'pay-ps', 'webhook', expect.objectContaining({ status: 'verified' }));
    expect(eventWrites()).toEqual([claim, completed]);
  });

  it.each(RETRY_CASES)('paystack (b) retryable %s → 500, event row marked failed, never completed', async (_l, result) => {
    h.reconcile.mockResolvedValue(result);
    const res = await paystackPOST(req(sign()));
    expect(res.status).toBe(500);
    expect(await res.json()).toEqual({ error: 'Processing failed' });
    expect(eventWrites()).toEqual([claim, {
      op: 'update',
      values: {
        status: 'failed',
        last_error: 'Error: paystack charge.success not recorded; retryable',
        last_attempted_at: expect.any(String),
      },
      eq: [['event_id', 'paystack-PS-REF-S10']],
    }]);
  });

  it.each(REDELIVERY_CASES)('paystack (c) redelivery after retryable, now %s → 200 and event row completed', async (_l, result) => {
    h.reconcile.mockResolvedValueOnce(STAGE1_RETRY);
    expect((await paystackPOST(req(sign()))).status).toBe(500);
    calls = [];
    h.reconcile.mockResolvedValueOnce(result);
    const res = await paystackPOST(req(sign()));
    expect(res.status).toBe(200);
    expect(eventWrites()).toEqual([claim, completed]);
  });

  it('paystack (d) unsigned and badly signed requests still refused with 400', async () => {
    for (const sig of [null, sign('sk_test_wrong')]) {
      const res = await paystackPOST(req(sig));
      expect(res.status).toBe(400);
      expect(await res.json()).toEqual({ message: 'Invalid signature' });
    }
    expect(h.reconcile).not.toHaveBeenCalled();
    expect(calls).toEqual([]);
  });
});

// ═══════════════════════════════════════════════════════════
// 6. Paystack own account (BYO)
// ═══════════════════════════════════════════════════════════

describe('Paystack own-account (BYO) webhook (charge.success, real processPaystackChargeSuccess)', () => {
  const body = JSON.stringify({ event: 'charge.success', data: { reference: 'BYO-REF-1', amount: 500000, currency: 'NGN' } });
  const params = () => ({ params: Promise.resolve({ businessId: BIZ }) });
  function sign(secret = BYO_KEY_PLAIN) {
    return createHmac('sha512', secret).update(body).digest('hex');
  }
  function req(sig: string | null) {
    const headers: Record<string, string> = { 'content-type': 'application/json' };
    if (sig !== null) headers['x-paystack-signature'] = sig;
    return new NextRequest(`https://example.test/api/payments/byo-webhook/${BIZ}`, { method: 'POST', body, headers });
  }
  beforeEach(() => {
    credsRow = { secret_key: 'enc-byo-key', gateway: 'paystack', webhook_secret_hash: null };
    paymentRow = {
      id: 'pay-byo', status: 'pending', amount: 5000, currency: 'NGN', gateway: 'paystack',
      metadata: { payment_origin: 'byo', byo_business_id: BIZ },
      booking_id: null, invoice_id: null, campaign_id: null, reservation_id: null, order_id: 'ord-1',
      payment_authority_version: 1, finalization_completed_at: null,
    };
  });
  const dedup = {
    op: 'upsert',
    values: { event_id: `byo:${BIZ}:charge.success:BYO-REF-1`, gateway: 'byo', event_type: 'byo_charge.success', processed_at: expect.any(String) },
    eq: [],
  };

  it('byo (a) late recorded → 200 and de-dup upsert', async () => {
    h.reconcile.mockResolvedValue(LATE);
    const res = await byoPOST(req(sign()), params());
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ received: true });
    expect(h.reconcile).toHaveBeenCalledWith(expect.anything(), 'pay-byo', 'webhook', expect.objectContaining({ status: 'verified' }));
    expect(eventWrites()).toEqual([dedup]);
  });

  it.each(RETRY_CASES)('byo (b) retryable %s → 503 and no de-dup upsert', async (_l, result) => {
    h.reconcile.mockResolvedValue(result);
    const res = await byoPOST(req(sign()), params());
    expect(res.status).toBe(503);
    expect(await res.json()).toEqual({ error: 'Finalization incomplete' });
    expect(h.reconcile).toHaveBeenCalledTimes(1);
    expect(eventWrites()).toEqual([]);
  });

  it.each(REDELIVERY_CASES)('byo (c) redelivery after retryable, now %s → 200 and de-dup upsert', async (_l, result) => {
    h.reconcile.mockResolvedValueOnce(STAGE2_RETRY);
    expect((await byoPOST(req(sign()), params())).status).toBe(503);
    calls = [];
    h.reconcile.mockResolvedValueOnce(result);
    const res = await byoPOST(req(sign()), params());
    expect(res.status).toBe(200);
    expect(eventWrites()).toEqual([dedup]);
  });

  it('byo (d) unsigned and badly signed requests still refused with 401', async () => {
    for (const sig of [null, sign('sk_test_wrong')]) {
      const res = await byoPOST(req(sig), params());
      expect(res.status).toBe(401);
      expect(await res.json()).toEqual({ error: 'Invalid signature' });
    }
    expect(h.reconcile).not.toHaveBeenCalled();
    expect(fetchMock).not.toHaveBeenCalled();
    expect(calls.map(c => c.table)).toEqual(['business_payment_credentials', 'business_payment_credentials']);
  });
});
