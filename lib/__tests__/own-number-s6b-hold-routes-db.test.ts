/**
 * Own-number S6b (M595 7-day transfer hold) through the real handlers on a real PostgreSQL 17 with every
 * migration applied: the expire-transfers cron (order and non-order), the 48-hour cleanup cron (bookings,
 * tickets, orders), the ordering flow's re-entry, the staff list API, and the staff decisions during a hold.
 * Messages are recorded at sendOrEmail (the channel is not under test); the app's client runs each call as
 * service_role. FAILS, never skips, without its database. It must not share the database with another suite.
 */
import { randomUUID } from 'crypto';
import pg from 'pg';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { createPgSupabase } from './helpers/pg-supabase';

const URL_DB = process.env.TEST_DATABASE_URL || '';
if (!URL_DB) throw new Error('TEST_DATABASE_URL is required for the S6b hold route tests');
if (!['localhost', '127.0.0.1', '[::1]'].includes(new URL(URL_DB).hostname)) throw new Error('Disposable local PostgreSQL required');

type Row = Record<string, any>;
const m = vi.hoisted(() => ({ service: null as unknown, user: null as null | { id: string }, notices: [] as Row[] }));
vi.mock('@/lib/supabase/service', () => ({ createServiceClient: () => m.service }));
vi.mock('@/lib/supabase/server', () => ({
  createClient: async () => ({ auth: { getUser: async () => ({ data: { user: m.user } }) }, from: (t: string) => (m.service as Row).from(t) }),
}));
vi.mock('@/lib/cron-auth', () => ({ verifyCronAuth: () => null }));
vi.mock('@/lib/observability/report-failure', () => ({ reportFailure: () => {} }));
vi.mock('@/lib/logger', () => {
  const log = () => {};
  const logger: Row = { debug: log, info: log, warn: log, error: log };
  logger.withContext = () => logger;
  return { logger };
});
vi.mock('@sentry/nextjs', () => ({ captureException: vi.fn() }));
vi.mock('@/lib/channels/channel-resolver', () => ({
  ChannelResolver: class {
    resolveByBusinessId = async () => ({ sender: { sendText: vi.fn() } });
    resolveByChannelIdForBusiness = async () => ({ sender: { sendText: vi.fn() } });
  },
}));
vi.mock('@/lib/channels/send-or-email', () => ({
  sendOrEmail: async (o: Row) => { m.notices.push({ to: o.to, text: o.text }); return { whatsapp: 'sent' }; },
  findCustomerEmail: async () => null,
}));
vi.mock('@/lib/channels/own-number-notice', () => ({ syncAllNoticeAddresses: async () => ({}) }));
vi.mock('@/lib/channels/own-number-cleanup', () => ({ cleanUpOwnNumberAttempts: async () => ({}) }));
vi.mock('@/lib/channels/own-number-notify', () => ({ retryOwnerNotices: async () => ({}) }));
vi.mock('@/lib/bot/flows/shared/capability-guard', () => ({ requireCurrentCapability: async () => ({ allowed: true }) }));
vi.mock('@/lib/tier-limits', () => ({ checkTierLimit: async () => ({ allowed: true }) }));
// The customer's confirmation message is not under test (S6a covers it); everything before it runs for real.
vi.mock('@/lib/payments/send-confirmation', () => ({ sendProactiveConfirmation: async () => ({ status: 'sent' }) }));

import { GET as expireTransfers } from '@/app/api/cron/expire-transfers/route';
import { GET as cleanup } from '@/app/api/cron/cleanup/route';
import { GET as listTransfers } from '@/app/api/dashboard/pending-transfers/route';
import { orderingFlow } from '@/lib/bot/flows/ordering.flow';
import { PATCH as decideTransfer } from '@/app/api/dashboard/pending-transfers/[id]/route';

const pool = new pg.Pool({ connectionString: URL_DB, max: 10, options: '-c timezone=UTC' });
const q = async <T = Row>(sql: string, args: unknown[] = []) => (await pool.query(sql, args)).rows as T[];
const rpcLog: string[] = [];
const db = createPgSupabase(pool, rpcLog) as Row;
m.service = db;

const ago = (h: number) => new Date(Date.now() - h * 3600_000).toISOString();
const ahead = (h: number) => new Date(Date.now() + h * 3600_000).toISOString();
const req = (url: string) => new Request(url) as never;

async function shop(payoutMode: 'platform_managed' | 'direct_split' = 'platform_managed') {
  const owner = randomUUID(), id = randomUUID();
  await q('INSERT INTO auth.users (id, email) VALUES ($1, $2)', [owner, `${owner}@s6b.test`]);
  await q(`INSERT INTO public.profiles (id, first_name, last_name, email) VALUES ($1, 'S6b', 'Test', $2) ON CONFLICT (id) DO NOTHING`, [owner, `${owner}@s6b.test`]);
  await q(`INSERT INTO public.businesses (id, name, slug, owner_id, country_code, address, city, neighborhood, phone, status, wa_method, subscription_tier, timezone)
    VALUES ($1, 'S6b shop', $2, $3, 'NG', '1 Test', 'T', 'T', '+1', 'active', 'transfer', 'business', 'Africa/Lagos')`, [id, `s6b-${id}`, owner]);
  await q('UPDATE public.businesses SET payout_mode = $2 WHERE id = $1', [id, payoutMode]);
  return { id, owner };
}
const connectAt = (shopId: string, at: string) =>
  q(`INSERT INTO public.own_number_audit (action, business_id, actor, created_at) VALUES ('connect', $1, 'test', $2)`, [shopId, at]);

/** An M394 bank-transfer order: marker and transfer share the deadline; expected amount = total × 100. */
async function bankOrder(s: { id: string; owner: string }, o: { deadlineH: number; createdH?: number; stock?: number } ) {
  const id = randomUUID(), productId = randomUUID(), transferId = randomUUID();
  const deadline = o.deadlineH >= 0 ? ahead(o.deadlineH) : ago(-o.deadlineH);
  await q(`INSERT INTO public.orders (id, business_id, user_id, reference_code, status, created_at, total_amount) VALUES ($1, $2, $3, $4, 'pending', $5, 1000)`,
    [id, s.id, s.owner, `OR-${id.slice(0, 8)}`, ago(o.createdH ?? 30)]);
  await q(`INSERT INTO public.products (id, business_id, name, price, track_inventory, stock_quantity) VALUES ($1, $2, 'P', 1000, true, $3)`, [productId, s.id, o.stock ?? 5]);
  await q(`INSERT INTO public.order_items (order_id, product_id, unit_price, quantity) VALUES ($1, $2, 1000, 1)`, [id, productId]);
  await q(`INSERT INTO public.order_stock_applications (order_id, reservation_class, expires_at) VALUES ($1, 'bank_transfer', $2)`, [id, deadline]);
  await q(`INSERT INTO public.pending_transfers (id, business_id, order_id, customer_phone, expected_amount, currency, reference_code, status, created_at, expires_at)
    VALUES ($1, $2, $3, '+2348000000000', 100000, 'NGN', $4, 'pending', $5, $6)`, [transferId, s.id, id, `WA-${transferId.slice(0, 6)}`, ago(o.createdH ?? 30), deadline]);
  return { id, transferId, productId };
}
async function bookingTransfer(s: { id: string; owner: string }, o: { createdH?: number; deadlineH?: number; ticket?: { eventId: string; qty: number } } = {}) {
  const bookingId = randomUUID(), transferId = randomUUID();
  await q(`INSERT INTO public.bookings (id, business_id, user_id, status, reference_code, date, time, party_size, created_at, flow_type, event_id, quantity, deposit_status)
    VALUES ($1, $2, $3, 'pending', $4, CURRENT_DATE, '10:00', 1, $5, $6, $7, $8, 'none')`,
    [bookingId, s.id, s.owner, `BK-${bookingId.slice(0, 8)}`, ago(o.createdH ?? 72), o.ticket ? 'ticketing' : 'scheduling', o.ticket?.eventId ?? null, o.ticket?.qty ?? null]);
  await q(`INSERT INTO public.pending_transfers (id, business_id, booking_id, customer_phone, expected_amount, currency, reference_code, status, created_at, expires_at)
    VALUES ($1, $2, $3, '+2348000000001', 100000, 'NGN', $4, 'pending', $5, $6)`,
    [transferId, s.id, bookingId, `WB-${transferId.slice(0, 6)}`, ago(o.createdH ?? 72), (o.deadlineH ?? -1) >= 0 ? ahead(o.deadlineH!) : ago(-(o.deadlineH ?? -1))]);
  return { bookingId, transferId };
}
const status = async (table: string, id: string) => (await q(`SELECT status FROM public.${table} WHERE id = $1`, [id]))[0]?.status;
const heldAudits = async (transferId: string) =>
  (await q(`SELECT count(*)::int AS n FROM public.own_number_audit WHERE action = 'own_number_transfer_held' AND details->>'transfer_id' = $1`, [transferId]))[0].n;

beforeAll(async () => {
  // The CI replay database has no Supabase default privileges: give service_role the table rights the app
  // has on Supabase, on the tables these handlers touch that have no grant at all yet.
  await q(`DO $$ DECLARE t text; BEGIN
    FOREACH t IN ARRAY ARRAY['orders','order_items','order_stock_applications','pending_transfers','bookings','products','payments','events',
      'processed_webhook_events','conversation_states','bot_sessions','businesses','profiles','platform_fees','promo_codes'] LOOP
      IF EXISTS (SELECT 1 FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace WHERE n.nspname = 'public' AND c.relname = t AND c.relacl IS NULL) THEN
        EXECUTE format('GRANT SELECT, INSERT, UPDATE, DELETE ON public.%I TO service_role', t);
      END IF;
    END LOOP; END $$`);
}, 60_000);
beforeEach(() => { m.notices = []; rpcLog.length = 0; m.user = null; });
afterAll(async () => { await pool.end(); });

describe('expire-transfers cron (T1, T2)', () => {
  it('non-order transfer of a shop with no own-number event: expired, booking cancelled, customer told (unchanged)', async () => {
    const s = await shop();
    const b = await bookingTransfer(s);
    const res = await (await expireTransfers(req('http://x/api/cron/expire-transfers'))).json();
    expect(res.expired).toBeGreaterThanOrEqual(1);
    expect(await status('pending_transfers', b.transferId)).toBe('expired');
    expect(await status('bookings', b.bookingId)).toBe('cancelled');
    expect(m.notices.filter(n => n.text.includes(`WB-${b.transferId.slice(0, 6)}`))).toHaveLength(1);
  });

  it('held non-order transfer: not expired, booking kept, nobody told, one audit row over two runs', async () => {
    const s = await shop();
    const b = await bookingTransfer(s);
    await connectAt(s.id, ago(10));
    await expireTransfers(req('http://x/api/cron/expire-transfers'));
    await expireTransfers(req('http://x/api/cron/expire-transfers'));
    expect(await status('pending_transfers', b.transferId)).toBe('pending');
    expect(await status('bookings', b.bookingId)).toBe('pending');
    expect(m.notices.filter(n => n.text.includes(`WB-${b.transferId.slice(0, 6)}`))).toEqual([]);
    expect(await heldAudits(b.transferId)).toBe(1);
  });

  it('after the 7 days: expired with the same notice as today', async () => {
    const s = await shop();
    const b = await bookingTransfer(s, { createdH: 24 * 10 });
    await connectAt(s.id, ago(24 * 9));
    await expireTransfers(req('http://x/api/cron/expire-transfers'));
    expect(await status('pending_transfers', b.transferId)).toBe('expired');
    expect(await status('bookings', b.bookingId)).toBe('cancelled');
    const notice = m.notices.find(n => n.text.includes(`WB-${b.transferId.slice(0, 6)}`));
    expect(notice?.text).toBe(`⏰ Your bank transfer (Ref: *WB-${b.transferId.slice(0, 6)}*) has expired. The payment window has closed and your booking has been cancelled.\n\nSend *Hi* to start over.`);
  });

  it('held order transfer: order, transfer and stock kept; a shop with no event is cancelled as today', async () => {
    const held = await shop(), plain = await shop();
    const oh = await bankOrder(held, { deadlineH: -1 });
    const op = await bankOrder(plain, { deadlineH: -1 });
    await connectAt(held.id, ago(5));
    await expireTransfers(req('http://x/api/cron/expire-transfers'));
    expect([await status('orders', oh.id), await status('pending_transfers', oh.transferId)]).toEqual(['pending', 'pending']);
    expect((await q('SELECT count(*)::int AS n FROM public.order_stock_applications WHERE order_id = $1', [oh.id]))[0].n).toBe(1);
    expect([await status('orders', op.id), await status('pending_transfers', op.transferId)]).toEqual(['cancelled', 'expired']);
    expect(await heldAudits(oh.transferId)).toBe(1);
  });
});

describe('cleanup cron (T3, T5)', () => {
  it('a 48-hour booking with a held transfer is kept (tickets not restored); others cancelled as today; held order kept', async () => {
    const s = await shop(), plain = await shop();
    const eventId = randomUUID();
    await q(`INSERT INTO public.events (id, business_id, name, date, tickets_sold, total_tickets) VALUES ($1, $2, 'E', CURRENT_DATE + 30, 10, 100)`, [eventId, s.id]);
    const held = await bookingTransfer(s, { ticket: { eventId, qty: 2 } });
    const free = await bookingTransfer(plain);
    const heldOrder = await bankOrder(s, { deadlineH: -1, createdH: 72 });
    await connectAt(s.id, ago(20));
    const res = await (await cleanup(req('http://x/api/cron/cleanup'))).json();
    expect(res.ok).toBe(true);
    expect(await status('bookings', held.bookingId)).toBe('pending');
    expect((await q('SELECT tickets_sold FROM public.events WHERE id = $1', [eventId]))[0].tickets_sold).toBe(10);
    expect(await status('bookings', free.bookingId)).toBe('cancelled');
    expect(await status('orders', heldOrder.id)).toBe('pending');
    // Staff can still confirm the kept booking's transfer (M589 needs the booking pending).
    const [{ r }] = await q(`SELECT public.confirm_nonorder_transfer_atomic(p_transfer_id => $1, p_business_id => $2, p_confirmed_by => $3, p_approve_fulfillment => true) AS r`,
      [held.transferId, s.id, s.owner]);
    expect(r.confirmed).toBe(true);
  });
});

describe('ordering flow re-entry (T4)', () => {
  async function reenter(s: { id: string; owner: string }, orderId: string, productId: string) {
    const step = orderingFlow.steps.find(x => x.id === 'process_order')!;
    const session: Row = { id: randomUUID(), user_id: s.owner, business_id: s.id, version: 1, current_step: 'process_order',
      session_data: { order_id: orderId, reference_code: `OR-${orderId.slice(0, 8)}`, _terms_accepted: true,
        cart: [{ product_id: productId, name: 'P', price: 1000, quantity: 1 }], delivery_type: 'pickup' } };
    const ctx: Row = { supabase: db, session, from: '+2348000000000', business: { id: s.id, name: 'S6b shop', slug: 's6b', subscription_tier: 'business', metadata: {} },
      t: async (x: string) => x, copyLang: 'en' };
    const realFetch = globalThis.fetch;
    globalThis.fetch = (async () => { throw new Error('no network in this test'); }) as typeof fetch;
    try { await step.prompt(ctx as never).catch(() => undefined); } finally { globalThis.fetch = realFetch; }
    return session.session_data;
  }

  it('held order: the customer\'s existing order is reused, not cancelled or recreated', async () => {
    const s = await shop();
    const o = await bankOrder(s, { deadlineH: -1 });
    await connectAt(s.id, ago(3));
    const d = await reenter(s, o.id, o.productId);
    expect(rpcLog).toContain('rpc:cancel_stale_order_atomic');
    expect(rpcLog).not.toContain('rpc:create_order_atomic');
    expect(rpcLog).not.toContain('rpc:cancel_order_immediate');
    expect(d.order_id).toBe(o.id);
    expect(await status('orders', o.id)).toBe('pending');
  });

  it('same order at a shop with no event: cancelled under the old rule and a new order attempted (unchanged)', async () => {
    const s = await shop();
    const o = await bankOrder(s, { deadlineH: -1 });
    await reenter(s, o.id, o.productId);
    expect(await status('orders', o.id)).toBe('cancelled');
    expect(rpcLog).toContain('rpc:create_order_atomic');
  });
});

describe('staff list API', () => {
  it('returns held_until for held rows only, the owner\'s shop only', async () => {
    const s = await shop(), other = await shop();
    const held = await bookingTransfer(s);
    const fresh = await bookingTransfer(s, { createdH: 1, deadlineH: 20 });
    await bookingTransfer(other);
    const event = ago(6);
    await connectAt(s.id, event);
    m.user = { id: s.owner };
    const body = await (await listTransfers({ nextUrl: new URL(`http://x/api?business_id=${s.id}&status=pending`) } as never)).json();
    const by = Object.fromEntries(body.transfers.map((t: Row) => [t.id, t.held_until]));
    expect(Object.keys(by).sort()).toEqual([held.transferId, fresh.transferId].sort());
    expect(new Date(by[held.transferId]).getTime()).toBe(new Date(event).getTime() + 7 * 86400_000);
    expect(by[fresh.transferId]).toBeNull();
    m.user = { id: other.owner };
    const denied = await listTransfers({ nextUrl: new URL(`http://x/api?business_id=${s.id}&status=pending`) } as never);
    expect(denied.status).toBe(403);
  });
});

describe('staff decisions during the hold and money (M394 order transfer)', () => {
  it('reject of a held order transfer works (M393); order cancelled, stock restored, no payment or fee', async () => {
    const s = await shop();
    const o = await bankOrder(s, { deadlineH: -1, stock: 5 });
    await connectAt(s.id, ago(2));
    const [{ r }] = await q(`SELECT public.reject_order_transfer_atomic(p_transfer_id => $1, p_order_id => $2, p_business_id => $3, p_reason => 'merchant_rejected') AS r`,
      [o.transferId, o.id, s.id]);
    expect(r.rejected).toBe(true);
    expect([await status('orders', o.id), await status('pending_transfers', o.transferId)]).toEqual(['cancelled', 'rejected']);
    expect((await q('SELECT count(*)::int AS n FROM public.payments WHERE order_id = $1', [o.id]))[0].n).toBe(0);
    expect((await q('SELECT count(*)::int AS n FROM public.platform_fees WHERE business_id = $1', [s.id]))[0].n).toBe(0);
  });

  /** The staff confirm as the dashboard sends it: PATCH /api/dashboard/pending-transfers/[id] as the shop owner. */
  async function confirmAs(userId: string, businessId: string, transferId: string) {
    m.user = { id: userId };
    const res = await decideTransfer(new Request(`http://x/api/dashboard/pending-transfers/${transferId}`, { method: 'PATCH',
      body: JSON.stringify({ action: 'confirm', business_id: businessId, approve_fulfillment: true }) }) as never, { params: Promise.resolve({ id: transferId }) });
    return { status: res.status, body: await res.json() };
  }
  async function moneyOf(shopId: string, orderId: string, transferId: string) {
    const pays = await q(`SELECT amount::numeric AS amount, currency, status, gateway, payment_method, gateway_fee::numeric AS gateway_fee,
      metadata - 'order_id' - 'transfer_id' - 'reference_code' - 'confirmed_by' - 'pending_transfer_id' - 'transfer_reference' AS meta
      FROM public.payments WHERE order_id = $1`, [orderId]);
    const fees = await q(`SELECT transaction_amount::numeric AS amount, fee_percentage::numeric AS pct, fee_flat::numeric AS flat, fee_total::numeric AS total,
      tier, waived, is_direct_transfer, gateway_fee::numeric AS gateway_fee, refunded_at FROM public.platform_fees WHERE business_id = $1`, [shopId]);
    return { order: await status('orders', orderId), transfer: await status('pending_transfers', transferId), pays, fees };
  }

  for (const payoutMode of ['direct_split', 'platform_managed'] as const) {
    it(`${payoutMode}: a held order confirmed after its 24 h deadline gives the same payment, fee, amounts and status as an in-time confirm; a second confirm adds nothing`, async () => {
      const inTime = await shop(payoutMode), held = await shop(payoutMode);
      const a = await bankOrder(inTime, { deadlineH: 5 });
      const b = await bankOrder(held, { deadlineH: -2, createdH: 26 });
      await connectAt(held.id, ago(25));
      const ra = await confirmAs(inTime.owner, inTime.id, a.transferId);
      const rb = await confirmAs(held.owner, held.id, b.transferId);
      expect([ra.status, ra.body.status]).toEqual([200, 'confirmed']);
      expect([rb.status, rb.body.status]).toEqual([200, 'confirmed']);
      const ma = await moneyOf(inTime.id, a.id, a.transferId), mb = await moneyOf(held.id, b.id, b.transferId);
      expect(ma.pays).toHaveLength(1);
      expect(ma.fees).toHaveLength(1);
      expect(mb).toEqual(ma);
      // Double confirm: the route's existing idempotent retry answers "confirmed" again and creates nothing:
      // still one payment and one fee.
      const again = await confirmAs(held.owner, held.id, b.transferId);
      expect([again.status, again.body.status]).toEqual([200, 'confirmed']);
      expect(await moneyOf(held.id, b.id, b.transferId)).toEqual(mb);
    });
  }

  it('a confirm from another business is refused while held; nothing is paid', async () => {
    const held = await shop(), other = await shop();
    const o = await bankOrder(held, { deadlineH: -2, createdH: 26 });
    await connectAt(held.id, ago(25));
    const r = await confirmAs(other.owner, held.id, o.transferId);
    expect(r.status).toBe(403);
    const r2 = await confirmAs(other.owner, other.id, o.transferId);
    expect(r2.status).toBeGreaterThanOrEqual(400);
    const [{ r: direct }] = await q(`SELECT public.confirm_order_transfer_atomic(p_transfer_id => $1, p_order_id => $2, p_business_id => $3, p_confirmed_by => $4, p_approve_fulfillment => true) AS r`,
      [o.transferId, o.id, other.id, other.owner]);
    expect(direct).toMatchObject({ confirmed: false, reason: 'business_mismatch' });
    expect(await moneyOf(held.id, o.id, o.transferId)).toMatchObject({ order: 'pending', transfer: 'pending', pays: [], fees: [] });
  });

  it('after the hold ends, confirm refuses as today (reservation_expired); an un-held order past 24 h refuses the same', async () => {
    const ended = await shop(), never = await shop();
    const e = await bankOrder(ended, { deadlineH: -24 * 9, createdH: 24 * 10 });
    await connectAt(ended.id, ago(24 * 9 + 1)); // hold ended about 2 days ago
    const n = await bankOrder(never, { deadlineH: -2, createdH: 26 });
    for (const [s, o] of [[ended, e], [never, n]] as const) {
      const [{ r }] = await q(`SELECT public.confirm_order_transfer_atomic(p_transfer_id => $1, p_order_id => $2, p_business_id => $3, p_confirmed_by => $4, p_approve_fulfillment => true) AS r`,
        [o.transferId, o.id, s.id, s.owner]);
      expect(r).toEqual({ confirmed: false, reason: 'reservation_expired' });
      expect((await q('SELECT count(*)::int AS n FROM public.payments WHERE order_id = $1', [o.id]))[0].n).toBe(0);
    }
  });
});
