/**
 * Rules "Payment Failed" (Owner Q2) from the real Stripe, PayPal and Square
 * webhook routes: signed requests, real route code, real guarded-twin update,
 * against an in-memory table store with real filter semantics.
 *
 * The automation itself (order/booking lookup, rules engine, proactive sender)
 * is covered in automation-triggers-wiring.test.ts; here firePaymentFailedOnce
 * is a spy so each test can count exactly which payment ids fire, and how often.
 * Mocked: Supabase client (store), alerts, email, Sentry, logger, PostHog, the
 * Stripe tax-failure RPC wrapper, PayPal signature verification (fetch).
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createHmac } from 'crypto';
import { NextRequest } from 'next/server';

type Row = Record<string, any>;
const h = vi.hoisted(() => ({
  tables: {} as Record<string, Row[]>,
  fired: [] as Array<{ ids: string[]; reason: string }>,
  taxReleased: true,
}));

class Q {
  private filters: Array<(r: Row) => boolean> = [];
  private op: 'select' | 'update' | 'insert' | 'delete' = 'select';
  private patch: Row | null = null;
  private returning = false;
  private mode: 'many' | 'single' | 'maybe' = 'many';
  constructor(private table: string) {}
  private rows() { return (h.tables[this.table] ||= []); }
  select() { if (this.op !== 'select') this.returning = true; return this; }
  eq(c: string, v: unknown) { this.filters.push(r => r[c] === v); return this; }
  neq(c: string, v: unknown) { this.filters.push(r => r[c] !== v); return this; }
  in(c: string, vs: unknown[]) { this.filters.push(r => vs.includes(r[c])); return this; }
  is(c: string, v: unknown) { this.filters.push(r => (r[c] ?? null) === v); return this; }
  gte() { return this; }
  lte() { return this; }
  order() { return this; }
  limit() { return this; }
  single() { this.mode = 'single'; return this; }
  maybeSingle() { this.mode = 'maybe'; return this; }
  update(p: Row) { this.op = 'update'; this.patch = p; return this; }
  delete() { this.op = 'delete'; return this; }
  insert(p: Row | Row[]) { this.op = 'insert'; for (const r of Array.isArray(p) ? p : [p]) this.rows().push({ ...r }); return this; }
  upsert(p: Row | Row[]) { return this.insert(p); }
  private run() {
    if (this.op === 'insert') return { data: null, error: null };
    const live = this.rows().filter(r => this.filters.every(f => f(r)));
    if (this.op === 'update') live.forEach(r => Object.assign(r, this.patch));
    // Like a real database: callers get copies, not the stored rows.
    const hit = live.map(r => structuredClone(r));
    if (this.op === 'delete') h.tables[this.table] = this.rows().filter(r => !live.includes(r));
    if (this.op !== 'select' && !this.returning) return { data: null, error: null };
    if (this.mode === 'single') return hit.length === 1 ? { data: hit[0], error: null } : { data: null, error: { message: 'not single' } };
    if (this.mode === 'maybe') return { data: hit[0] ?? null, error: null };
    return { data: hit, error: null };
  }
  then(res: (v: unknown) => unknown, rej?: (e: unknown) => unknown) { return Promise.resolve(this.run()).then(res, rej); }
}
const db = { from: (t: string) => new Q(t), rpc: async () => ({ data: null, error: null }) };

vi.mock('@/lib/supabase/service', () => ({ createServiceClient: () => db }));
vi.mock('@/lib/bot/automation/payment-failed-automation', async (orig) => ({
  ...(await orig<typeof import('@/lib/bot/automation/payment-failed-automation')>()),
  firePaymentFailedOnce: vi.fn(async (_s: unknown, ids: string[], reason: string) => { if (ids.length) h.fired.push({ ids, reason }); }),
}));
vi.mock('@/lib/payments/tax-authority', async (orig) => ({
  ...(await orig<typeof import('@/lib/payments/tax-authority')>()),
  // Like confirm_merchant_tax_payment_failure_980: true for a pending OR already-failed row.
  confirmTaxPaymentFailure: vi.fn(async (_s: unknown, id: string) => {
    const p = h.tables.payments.find(r => r.id === id);
    if (!p || !['pending', 'failed'].includes(p.status) || !h.taxReleased) return false;
    p.status = 'failed'; p.gateway_status = 'provider_terminal_expired';
    return true;
  }),
}));
vi.mock('@/lib/alerts/create-alert', () => ({ createAlert: vi.fn() }));
vi.mock('@/lib/email/client', () => ({ sendEmail: vi.fn() }));
vi.mock('@/lib/payments/notify-charge-failed', () => ({ notifyCustomerChargeFailed: vi.fn() }));
vi.mock('@sentry/nextjs', () => ({ captureException: vi.fn(), captureMessage: vi.fn(), withScope: vi.fn() }));
vi.mock('@/lib/posthog/server', () => ({ getServerPostHog: () => null }));
vi.mock('@/lib/observability/report-failure', () => ({ reportFailure: vi.fn() }));
vi.mock('@/lib/logger', () => {
  const log = () => {};
  const logger: Row = { debug: log, info: log, warn: log, error: log };
  logger.withContext = () => logger;
  return { logger };
});

const STRIPE_SECRET = 'whsec_test_payment_failed_q2';
const SQUARE_KEY = 'sq_sig_test_payment_failed_q2';
const SQUARE_URL = 'https://example.test/api/payments/square-webhook';
vi.stubEnv('STRIPE_WEBHOOK_SECRET', STRIPE_SECRET);
vi.stubEnv('SQUARE_WEBHOOK_SIGNATURE_KEY', SQUARE_KEY);
vi.stubEnv('SQUARE_WEBHOOK_NOTIFICATION_URL', SQUARE_URL);
vi.stubEnv('PAYPAL_WEBHOOK_ID', 'WH-ID-TEST');
vi.stubEnv('PAYPAL_CLIENT_ID', 'pp-client-test');
vi.stubEnv('PAYPAL_CLIENT_SECRET', 'pp-secret-test');
vi.stubEnv('PAYPAL_ENVIRONMENT', 'sandbox');
vi.stubEnv('NEXT_PUBLIC_POSTHOG_KEY', '');

const { POST: stripePOST } = await import('@/app/api/payments/stripe-webhook/route');
const { POST: squarePOST } = await import('@/app/api/payments/square-webhook/route');
const { POST: paypalPOST } = await import('@/app/api/payments/paypal-webhook/route');

const fetchMock = vi.fn(async (url: string) => {
  const json = (body: unknown) => ({ ok: true, status: 200, json: async () => body });
  if (String(url).endsWith('/v1/oauth2/token')) return json({ access_token: 'pp-access-test' });
  if (String(url).endsWith('/v1/notifications/verify-webhook-signature')) return json({ verification_status: 'SUCCESS' });
  throw new Error(`unexpected fetch ${url}`);
});

function payment(extra: Row): Row {
  return { business_id: 'biz-1', order_id: 'or-1', booking_id: null, amount: 50, status: 'pending', metadata: {}, tax_allocation: null, ...extra };
}
beforeEach(() => {
  h.fired.length = 0;
  h.taxReleased = true;
  h.tables = { payments: [], processed_webhook_events: [], customer_subscriptions: [] };
  vi.stubGlobal('fetch', fetchMock);
});
afterEach(() => { vi.unstubAllGlobals(); });

function stripeReq(evtId: string, sessionId: string) {
  const body = JSON.stringify({ id: evtId, type: 'checkout.session.expired', data: { object: { id: sessionId } } });
  const t = Math.floor(Date.now() / 1000).toString();
  const sig = `t=${t},v1=${createHmac('sha256', STRIPE_SECRET).update(`${t}.${body}`).digest('hex')}`;
  return new NextRequest('https://example.test/api/payments/stripe-webhook', { method: 'POST', body, headers: { 'stripe-signature': sig } });
}
function squareReq(evtId: string, sqOrderId: string, status: string) {
  const body = JSON.stringify({ type: 'payment.updated', event_id: evtId, data: { object: { payment: {
    id: `sqp-${evtId}`, order_id: sqOrderId, status, total_money: { amount: 5000 }, amount_money: { amount: 5000, currency: 'USD' },
  } } } });
  const sig = createHmac('sha256', SQUARE_KEY).update(SQUARE_URL + body).digest('base64');
  return new NextRequest(SQUARE_URL, { method: 'POST', body, headers: { 'x-square-hmacsha256-signature': sig } });
}
function paypalReq(evtId: string, ppOrderId: string, type = 'PAYMENT.CAPTURE.DENIED') {
  const body = JSON.stringify({ id: evtId, event_type: type, resource: { id: `cap-${evtId}`, supplementary_data: { related_ids: { order_id: ppOrderId } } } });
  return new NextRequest('https://example.test/api/payments/paypal-webhook', {
    method: 'POST', body,
    headers: {
      'paypal-auth-algo': 'SHA256withRSA', 'paypal-cert-url': 'https://api.sandbox.paypal.com/cert',
      'paypal-transmission-id': 't-1', 'paypal-transmission-sig': 'sig', 'paypal-transmission-time': '2026-12-14T00:00:00Z',
    },
  });
}

describe('Stripe checkout.session.expired', () => {
  it('untaxed: fires once on the first move into failed; a replay (new or same event id) fires nothing', async () => {
    h.tables.payments.push(payment({ id: 'pay-s', gateway: 'stripe', gateway_reference: 'cs_1' }));
    expect((await stripePOST(stripeReq('evt_1', 'cs_1'))).status).toBe(200);
    expect((await stripePOST(stripeReq('evt_2', 'cs_1'))).status).toBe(200);
    expect((await stripePOST(stripeReq('evt_1', 'cs_1'))).status).toBe(200);
    expect(h.fired).toEqual([{ ids: ['pay-s'], reason: 'expired' }]);
    expect(h.tables.payments[0]).toMatchObject({ status: 'failed', gateway_status: 'expired' });
  });

  it('taxed: fires once even though the release RPC also returns true for an already-failed row', async () => {
    h.tables.payments.push(payment({ id: 'pay-t', gateway: 'stripe', gateway_reference: 'cs_t', tax_allocation: { lines: [] } }));
    await stripePOST(stripeReq('evt_t1', 'cs_t'));
    await stripePOST(stripeReq('evt_t2', 'cs_t'));
    expect(h.fired).toEqual([{ ids: ['pay-t'], reason: 'expired' }]);
    expect(h.tables.payments[0].status).toBe('failed');
  });

  it('taxed: nothing fires when the release did not happen (row stays pending for the cron)', async () => {
    h.taxReleased = false;
    h.tables.payments.push(payment({ id: 'pay-t2', gateway: 'stripe', gateway_reference: 'cs_t2', tax_allocation: { lines: [] } }));
    await stripePOST(stripeReq('evt_t3', 'cs_t2'));
    expect(h.fired).toEqual([]);
  });

  it('a paid checkout is never failed and fires nothing', async () => {
    h.tables.payments.push(payment({ id: 'pay-ok', gateway: 'stripe', gateway_reference: 'cs_ok', status: 'success' }));
    await stripePOST(stripeReq('evt_ok', 'cs_ok'));
    expect(h.fired).toEqual([]);
    expect(h.tables.payments[0].status).toBe('success');
  });
});

describe('PayPal PAYMENT.CAPTURE.DENIED / DECLINED', () => {
  it('fires once on the first move into failed; a later DECLINED for the same order fires nothing', async () => {
    h.tables.payments.push(payment({ id: 'pay-p', gateway: 'paypal', gateway_reference: 'PP-1' }));
    expect((await paypalPOST(paypalReq('WH-1', 'PP-1'))).status).toBe(200);
    expect((await paypalPOST(paypalReq('WH-2', 'PP-1', 'PAYMENT.CAPTURE.DECLINED'))).status).toBe(200);
    expect(h.fired).toEqual([{ ids: ['pay-p'], reason: 'denied' }]);
    expect(h.tables.payments[0]).toMatchObject({ status: 'failed', gateway_status: 'denied' });
  });
});

describe('Square payment.updated FAILED', () => {
  it('fires once on the first move into failed; a replay fires nothing', async () => {
    h.tables.payments.push(payment({ id: 'pay-q', gateway: 'square', gateway_reference: 'SQ-1', metadata: { square_order_id: 'sq-o-1' } }));
    expect((await squarePOST(squareReq('sq-e1', 'sq-o-1', 'FAILED'))).status).toBe(200);
    expect((await squarePOST(squareReq('sq-e2', 'sq-o-1', 'FAILED'))).status).toBe(200);
    expect(h.fired).toEqual([{ ids: ['pay-q'], reason: 'declined' }]);
    expect(h.tables.payments[0]).toMatchObject({ status: 'failed', gateway_status: 'failed' });
  });

  it('a refunded payment fires nothing (review B P2-6: the twin excludes refunded, as PayPal\'s does)', async () => {
    h.tables.payments.push(payment({ id: 'pay-qr', gateway: 'square', gateway_reference: 'SQ-R', status: 'refunded', metadata: { square_order_id: 'sq-o-r' } }));
    expect((await squarePOST(squareReq('sq-er', 'sq-o-r', 'FAILED'))).status).toBe(200);
    expect(h.fired).toEqual([]);
  });
});
