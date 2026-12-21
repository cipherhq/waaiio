/**
 * M606, pay on delivery stage 1: the status writers and cancel callers through the real handlers on a real
 * PostgreSQL with every migration applied (acceptance `pod-status-guard-route`, PS4 items 1 and 4).
 *
 *   update-status, bulk-update-status, request-balance, tracking (PATCH /[id]/tracking and POST /tracking): an unpaid pay-on-delivery order is refused
 *     with 409 before anything is written or sent; ordinary orders work as today.
 *   expire-transfers cron, navigation clean-up (safeFlowCleanup for every navigation word): the order stays.
 *
 * The app's service client runs each call as service_role (helpers/pg-supabase). Production gives
 * service_role Supabase's default table privileges, which the replayed test catalog does not: they are
 * granted for this file's tables in beforeAll and revoked in afterAll. Mocked: the signed-in user, the
 * two-step check, the capability guard, the rate limiter, the logger, the channel lookup and the payment
 * initialiser (each records its calls). FAILS, never skips, without its disposable local database.
 */
import { randomUUID } from 'crypto';
import pg from 'pg';
import { NextRequest } from 'next/server';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { createPgSupabase } from './helpers/pg-supabase';

const URL_DB = process.env.TEST_DATABASE_URL || '';
if (!URL_DB) throw new Error('TEST_DATABASE_URL is required for the M606 route tests');
if (!['localhost', '127.0.0.1', '[::1]'].includes(new URL(URL_DB).hostname)) throw new Error('Disposable local PostgreSQL required');

type Row = Record<string, any>;
const m = vi.hoisted(() => ({ service: null as unknown, user: null as null | { id: string }, sends: [] as Row[], payments: [] as Row[], channel: null as Row | null }));
vi.mock('@/lib/supabase/service', () => ({ createServiceClient: () => m.service }));
vi.mock('@supabase/ssr', () => ({
  createServerClient: () => ({ auth: { getUser: async () => ({ data: { user: m.user }, error: null }) } }),
}));
vi.mock('@/lib/supabase/server', () => ({
  createClient: async () => ({ auth: { getUser: async () => ({ data: { user: m.user } }) }, from: (t: string) => (m.service as Row).from(t) }),
}));
vi.mock('@/lib/auth/two-step-gate', () => ({ sessionNeedsTwoStep: async () => false, TWO_STEP_REQUIRED_CODE: 'two_step_required' }));
vi.mock('@/lib/capabilities/api-guard', () => ({ requireCapability: async () => ({ allowed: true }) }));
vi.mock('@/lib/rate-limit', () => ({
  checkRateLimitAsync: async () => ({ allowed: true, remaining: 1, resetAt: 0 }),
  rateLimitResponseAsync: async () => null,
  getRateLimitKey: () => 'k',
}));
vi.mock('@/lib/logger', () => {
  const log = () => {};
  const logger: Row = { debug: log, info: log, warn: log, error: log };
  logger.withContext = () => logger;
  return { logger };
});
vi.mock('@/lib/channels/channel-resolver', () => ({
  ChannelResolver: class {
    resolveByBusinessId = async () => ({ channel: m.channel, cloud: {
      getTemplates: async () => ({ data: [{ ...legacyOrderTemplate, id: '1', status: 'APPROVED' }] }),
    }, sender: {
      sendText: async (a: Row) => { m.sends.push(a); return { success: true, messageId: 'wamid.synthetic' }; },
      sendTemplate: async (a: Row) => { m.sends.push(a); return { success: true, messageId: 'wamid.synthetic' }; },
    } });
  },
}));
vi.mock('@/lib/bot/flows/shared/payment', () => ({
  initializePayment: async (_s: unknown, a: Row) => { m.payments.push(a); return { success: true, authorizationUrl: 'https://waaiio.com/api/pay?ref=x' }; },
}));
vi.mock('@/lib/observability/report-failure', () => ({ reportFailure: () => {} }));

import { POST as updateStatus } from '@/app/api/orders/update-status/route';
import { POST as bulkUpdate } from '@/app/api/orders/bulk-update-status/route';
import { POST as requestBalance } from '@/app/api/orders/request-balance/route';
import { PATCH as tracking } from '@/app/api/orders/[id]/tracking/route';
import { POST as trackingPost } from '@/app/api/orders/tracking/route';
import { POST as expireTransfers } from '@/app/api/cron/expire-transfers/route';
import { safeFlowCleanup } from '@/lib/bot/handlers/escape-hatches';
import { POD_STATUS_REFUSED_MESSAGE } from '@/lib/orders/pay-on-delivery';
import { WAAIIO_TEMPLATES } from '@/lib/channels/provision-templates';
const legacyOrderTemplate = WAAIIO_TEMPLATES.find(template => template.name === 'order_status_update')!;

// Run as postgres (the owner of every migration object) even where the local login role differs.
const pool = new pg.Pool({ connectionString: URL_DB, max: 10, options: '-c role=postgres' });
const q = async (sql: string, args: unknown[] = []) => (await pool.query(sql, args)).rows as Row[];
const db = createPgSupabase(pool, []) as Row;
m.service = db;

const TABLES = ['orders', 'order_items', 'products', 'payments', 'pending_transfers', 'order_stock_applications'];
const granted: string[] = [];

const BASE = 'http://localhost';
const send = (method: string, path: string, body: Row) =>
  new NextRequest(`${BASE}${path}`, { method, body: JSON.stringify(body), headers: { 'Content-Type': 'application/json' } });
const json = async (res: Response) => ({ status: res.status, body: await res.json() as Row });

let owner = '', biz = '';
async function order(pod: boolean, o: { balance?: number } = {}): Promise<string> {
  const id = randomUUID(), product = randomUUID();
  await q(`INSERT INTO public.products (id, business_id, name, price, track_inventory, stock_quantity) VALUES ($1, $2, 'Suya', 5000, true, 8)`,
    [product, biz]);
  await q(`INSERT INTO public.orders (id, business_id, user_id, status, reference_code, total_amount, balance_amount, delivery_phone,
      payment_due, door_methods, shop_accepted_at)
    VALUES ($1, $2, $3, 'pending', $4, 10000, $5, '+2348000000001', $6, $7::text[], CASE WHEN $8 THEN now() END)`,
  [id, biz, owner, 'R' + id.replace(/-/g, '').slice(0, 9), o.balance ?? 0, pod ? 'on_delivery' : null, pod ? ['link', 'cash'] : null, pod]);
  await q(`INSERT INTO public.order_items (order_id, product_id, quantity, unit_price) VALUES ($1, $2, 2, 5000)`, [id, product]);
  await q(`INSERT INTO public.order_stock_applications (order_id, item_count, reservation_class, expires_at)
    VALUES ($1, 1, 'bank_transfer', now() - interval '1 minute')`, [id]);
  return id;
}
const statusOf = async (id: string) => (await q(`SELECT status::text AS s, tracking_number AS t FROM public.orders WHERE id = $1`, [id]))[0];

beforeAll(async () => {
  for (const t of TABLES) {
    const [{ has }] = await q(`SELECT has_table_privilege('service_role', $1, 'SELECT,INSERT,UPDATE,DELETE') AS has`, [`public.${t}`]);
    if (!has) { await q(`GRANT SELECT, INSERT, UPDATE, DELETE ON public.${t} TO service_role`); granted.push(t); }
  }
  owner = randomUUID(); biz = randomUUID();
  await q(`ALTER TABLE auth.users DISABLE TRIGGER ALL;
    INSERT INTO auth.users (id, raw_app_meta_data) VALUES ('${owner}', '{}'::jsonb);
    ALTER TABLE auth.users ENABLE TRIGGER ALL;
    INSERT INTO public.profiles (id, first_name, last_name, email) VALUES ('${owner}', 'M606', 'Routes', 'm606r-${owner}@test.local');`);
  await q(`INSERT INTO public.businesses (id, name, slug, owner_id, address, city, neighborhood, phone, status, country_code)
    VALUES ($1::uuid, 'M606 route shop', 'm606r-' || $1::text, $2, '1 Test', 'Lagos', 'VI', '+0000', 'active', 'NG')`, [biz, owner]);
  // Synthetic exact approved legacy sender for the ordinary-order positive
  // path. The existing unpaid-order guard tests still prove zero emissions.
  m.channel = (await q(`INSERT INTO public.whatsapp_channels
    (id,country_code,phone_number,channel_type,provider,waba_id,phone_number_id,connection_method,connection_status,is_active,meta_access_token)
    VALUES ($1,'NG','2348066060000','shared','meta_cloud','6060001','6060002','shared','active',true,'synthetic-token') RETURNING *`, [randomUUID()]))[0];
  await q('UPDATE public.businesses SET assigned_channel_id=$2 WHERE id=$1', [biz, m.channel.id]);
  m.user = { id: owner };
  delete process.env.CRON_SECRET;
});
afterAll(async () => {
  for (const t of granted) await q(`REVOKE SELECT, INSERT, UPDATE, DELETE ON public.${t} FROM service_role`);
  await pool.end();
});
beforeEach(() => { m.sends.length = 0; m.payments.length = 0; });

describe('M606 status writers refuse an unpaid pay-on-delivery order before writing', () => {
  it('update-status: 409 for every status, nothing written, no customer message; an ordinary order updates as today', async () => {
    const id = await order(true);
    for (const status of ['confirmed', 'processing', 'ready', 'shipped', 'delivered', 'cancelled']) {
      const r = await json(await updateStatus(send('POST', '/api/orders/update-status', { orderId: id, businessId: biz, status })));
      expect(r, status).toEqual({ status: 409, body: { error: POD_STATUS_REFUSED_MESSAGE, code: 'pay_on_delivery' } });
    }
    expect((await statusOf(id)).s).toBe('pending');
    expect(m.sends).toEqual([]);
    const plain = await order(false);
    const ok = await json(await updateStatus(send('POST', '/api/orders/update-status', { orderId: plain, businessId: biz, status: 'processing' })));
    expect(ok.body.success).toBe(true);
    expect((await statusOf(plain)).s).toBe('processing');
  });

  it('bulk-update-status: a batch holding one is refused whole; a batch of ordinary orders updates', async () => {
    const pod = await order(true), a = await order(false), b = await order(false);
    const r = await json(await bulkUpdate(send('POST', '/api/orders/bulk-update-status', { orderIds: [a, pod, b], businessId: biz, status: 'ready' })));
    expect(r).toEqual({ status: 409, body: { error: POD_STATUS_REFUSED_MESSAGE, code: 'pay_on_delivery' } });
    expect([(await statusOf(a)).s, (await statusOf(pod)).s, (await statusOf(b)).s]).toEqual(['pending', 'pending', 'pending']);
    expect(m.sends).toEqual([]);
    const ok = await json(await bulkUpdate(send('POST', '/api/orders/bulk-update-status', { orderIds: [a, b], businessId: biz, status: 'ready' })));
    expect(ok.body).toMatchObject({ success: true, updated: 2 });
  });

  it('request-balance: refused before the status write and before any payment link', async () => {
    const id = await order(true, { balance: 5000 });
    const r = await json(await requestBalance(send('POST', '/api/orders/request-balance', { order_id: id, business_id: biz })));
    expect(r).toEqual({ status: 409, body: { error: POD_STATUS_REFUSED_MESSAGE, code: 'pay_on_delivery' } });
    expect((await statusOf(id)).s).toBe('pending');
    expect(m.payments).toEqual([]);
    expect(m.sends).toEqual([]);
  });

  it('tracking: 409 with the same answer, tracking number not saved; an ordinary order is shipped as today', async () => {
    const id = await order(true);
    const r = await json(await tracking(send('PATCH', `/api/orders/${id}/tracking`, { businessId: biz, carrier: 'GIG', trackingNumber: 'T1' }),
      { params: Promise.resolve({ id }) }));
    expect(r).toEqual({ status: 409, body: { error: 'payment_due_unpaid', detail: POD_STATUS_REFUSED_MESSAGE } });
    expect(await statusOf(id)).toEqual({ s: 'pending', t: null });
    const plain = await order(false);
    const ok = await tracking(send('PATCH', `/api/orders/${plain}/tracking`, { businessId: biz, carrier: 'GIG', trackingNumber: 'T2' }),
      { params: Promise.resolve({ id: plain }) });
    expect(ok.status).toBe(200);
    expect(await statusOf(plain)).toEqual({ s: 'shipped', t: 'T2' });
  });
});

describe('M606 POST /api/orders/tracking (review B P2-1)', () => {
  it('unpaid pay-on-delivery: 409, nothing written, no "shipped" message; an ordinary order is shipped and told as today', async () => {
    const id = await order(true);
    const r = await json(await trackingPost(send('POST', '/api/orders/tracking', { orderId: id, businessId: biz, shippingCarrier: 'GIG', trackingNumber: 'T3' })));
    expect(r).toEqual({ status: 409, body: { error: POD_STATUS_REFUSED_MESSAGE, code: 'pay_on_delivery' } });
    expect(await statusOf(id)).toEqual({ s: 'pending', t: null });
    expect(m.sends).toEqual([]);
    const plain = await order(false);
    const ok = await json(await trackingPost(send('POST', '/api/orders/tracking', { orderId: plain, businessId: biz, shippingCarrier: 'GIG', trackingNumber: 'T4' })));
    expect(ok).toEqual({ status: 200, body: { success: true } });
    expect(await statusOf(plain)).toEqual({ s: 'shipped', t: 'T4' });
    expect(m.sends).toHaveLength(1);
  });

  it('a failed update sends nothing: an order read as ordinary but pay-on-delivery in the database is refused by the guard', async () => {
    const id = await order(true);
    // The route's read returns the order without payment_due (as if it changed after the read); the row itself is
    // an unpaid pay-on-delivery order, so the update hits orders_pod_status_guard_606 and fails.
    const real = m.service as Row;
    m.service = { ...real, from: (t: string) => {
      const b = real.from(t);
      if (t !== 'orders') return b;
      const single = b.single.bind(b);
      b.single = () => single().then((r: Row) => (r.data ? { ...r, data: { ...r.data, payment_due: null } } : r));
      return b;
    } };
    try {
      const r = await json(await trackingPost(send('POST', '/api/orders/tracking', { orderId: id, businessId: biz, trackingNumber: 'T5' })));
      expect(r).toEqual({ status: 409, body: { error: POD_STATUS_REFUSED_MESSAGE, code: 'pay_on_delivery' } });
      expect(await statusOf(id)).toEqual({ s: 'pending', t: null });
      expect(m.sends).toEqual([]);
    } finally { m.service = real; }
  });
});

describe('M606 cancel callers leave it in place', () => {
  it('expire-transfers cron: an expired transfer does not end it; an ordinary order with one is cancelled as today', async () => {
    const pod = await order(true), plain = await order(false);
    for (const id of [pod, plain]) {
      await q(`INSERT INTO public.pending_transfers (business_id, order_id, expected_amount, reference_code, customer_phone, status, expires_at)
        VALUES ($1, $2, 10000, 'T' || floor(random() * 1e9)::text, '2348000000001', 'pending', now() - interval '1 hour')`, [biz, id]);
    }
    const res = await expireTransfers(new NextRequest(`${BASE}/api/cron/expire-transfers`, { method: 'POST' }));
    expect(res.status).toBe(200);
    expect((await statusOf(pod)).s).toBe('pending');
    expect((await q(`SELECT status FROM public.pending_transfers WHERE order_id = $1`, [pod]))[0].status).toBe('pending');
    expect((await statusOf(plain)).s).toBe('cancelled');
  });

  // Every navigation word (menu, cancel, restart, exit, quit, stop) runs this same clean-up with reason customer_cancel.
  it('navigation clean-up: the order stays and the session clean-up still succeeds; an ordinary order is cancelled as today', async () => {
    const pod = await order(true);
    expect(await safeFlowCleanup(db as never, { order_id: pod }, owner)).toBe(true);
    expect((await statusOf(pod)).s).toBe('pending');
    const plain = await order(false);
    expect(await safeFlowCleanup(db as never, { order_id: plain }, owner)).toBe(true);
    expect((await statusOf(plain)).s).toBe('cancelled');
  });
});
