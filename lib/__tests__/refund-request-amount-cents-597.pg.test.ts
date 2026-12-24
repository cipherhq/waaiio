/**
 * M597 (item 4, Owner "Right after this", 2026-12-08): a customer's refund request keeps
 * pence and cents. refund_requests.amount was INTEGER (M108) while payments.amount is
 * numeric(20,2) (M529), so the bot could not save a request for £15.50.
 *
 * Real PostgreSQL 17, every migration replayed (clones of the catalog oracle's database):
 *   TEST_DATABASE_URL            M597 applied, as production will have it
 *   TEST_DATABASE_URL_MIGRATION  a second clone where the column is first put back to
 *                                integer (committed), to prove the before and after of the file
 * The app's real bot handler, reject (decide) route, admin refund route and processRefund;
 * synthetic providers (fetch stub), sign-in, step-up, email and the customer notice are stubbed.
 *
 *   (a) before M597 a £15.50 request fails with 22P02     (b) after it, it is saved at 15.5
 *   (c) the real bot: list, choose, reason — saved at 15.5; shop notices show £15.50
 *   (c2) 20.15 - 5.10 is listed and saved as 15.05        (c3) a taxed 30.33 - 15.28 likewise
 *   (d) a whole-number row keeps its value                (e) final state = snapshot; idempotent
 *   (f) the self-check raises on a nullable column, a default, or an extra policy
 *   (g) reject a £15.50 request: audit 15.5, shop email £15.50
 *   (h) Waaiio-owned instant success: 500050 kobo sent, refund 5000.50, request approved
 *   (i) Waaiio-owned pending: linked, then approved when the refund succeeds (M591)
 *   (j) pending, refund 1 kobo short: not linked, kept for a manual decision
 *   (k) merchant-connected direct_split: record only, no provider call, request approved
 *   (l) Paystack split, not direct_split: refused, nothing sent, request back to pending
 *   (m) the stuck alert shows £15.50
 * Fails, never skips, without its disposable local databases.
 */
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import pg from 'pg';
import { readFileSync } from 'node:fs';
import { randomUUID } from 'node:crypto';
import { NextRequest } from 'next/server';

const s = vi.hoisted(() => {
  const placeholder = ['not', 'a', 'real', 'key'].join('-'); // synthetic providers only
  process.env.PAYSTACK_SECRET_KEY = placeholder; process.env.STRIPE_SECRET_KEY = placeholder;
  process.env.NEXT_PUBLIC_SUPABASE_URL = 'http://localhost:1'; process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY = 'x';
  process.env.ENABLE_PAYOUTS = 'true';
  return {
    mails: [] as { to: string; subject: string; html: string }[],
    audits: [] as { action: string; details?: Record<string, unknown> }[],
    alerts: [] as Record<string, unknown>[],
    notices: [] as Record<string, unknown>[],
  };
});
const ADMIN = '00000000-0000-0000-0000-000000000597';
vi.mock('@/lib/supabase/service', async () => { const { h } = await import('./fixtures/refund-fix-world'); return { createServiceClient: () => h.service }; });
vi.mock('@/lib/supabase/client', async () => { const { h } = await import('./fixtures/refund-fix-world'); return { createClient: () => h.service }; });
vi.mock('@/lib/supabase/server', async () => { const { h } = await import('./fixtures/refund-fix-world'); return { createClient: async () => h.auth }; });
vi.mock('@supabase/supabase-js', async (orig) => { const { h } = await import('./fixtures/refund-fix-world'); return { ...(await orig() as object), createClient: () => h.service }; });
vi.mock('@/lib/capabilities/api-guard', () => ({ requireCapability: async () => ({ allowed: true }) }));
vi.mock('@/lib/admin-auth', () => ({ requirePlatformAdmin: async () => ({ id: ADMIN, userId: ADMIN, role: 'admin', aal: 'aal2', sessionId: 'session-597' }) }));
vi.mock('@/lib/admin-step-up', async (orig) => ({ ...(await orig() as object), consumeStepUp: async () => true, consumeStepUpOrPasskeyWaiver: async () => 'consumed' }));
vi.mock('@/lib/admin-audit', () => ({ logAdminAudit: async (e: { action: string; details?: Record<string, unknown> }) => { s.audits.push(e); } }));
vi.mock('@/lib/email/client', () => ({ sendEmail: async (m: { to: string; subject: string; html: string }) => { s.mails.push(m); return { success: true }; } }));
vi.mock('@/lib/merchant-notifications/alerts', () => ({ queueMerchantAlert: async (_s: unknown, a: Record<string, unknown>) => { s.alerts.push(a); return 0; } }));
vi.mock('@/lib/refund-requests/reject-customer-notice', () => ({
  notifyCustomerOfRejectedRequest: async (_s: unknown, request: Record<string, unknown>) => { s.notices.push(request); return { customer_notified: 'not_told', why: 'test' }; },
}));
vi.mock('@/lib/cron-auth', () => ({ verifyCronAuth: () => null }));
vi.mock('@sentry/nextjs', () => ({ captureException: vi.fn(), captureMessage: vi.fn() }));

import { World, fetchStub, hostedGrants, h, type Sale } from './fixtures/refund-fix-world';
import { createPgSupabase } from './helpers/pg-supabase';
import { handleRefundRequest } from '@/lib/bot/handlers/refund-request';
import { sendStuckRefundRequestAlerts } from '@/lib/payments/refund-approval-notify';

const url = process.env.TEST_DATABASE_URL;
const migrationUrl = process.env.TEST_DATABASE_URL_MIGRATION;
if (!url || !migrationUrl) throw new Error('TEST_DATABASE_URL and TEST_DATABASE_URL_MIGRATION are required for the M597 tests');
for (const u of [url, migrationUrl]) {
  if (!['localhost', '127.0.0.1', '[::1]'].includes(new URL(u).hostname)) throw new Error('Disposable local PostgreSQL required');
}
const M597 = readFileSync(new URL('../../supabase/migrations/597_refund_request_amount_cents.sql', import.meta.url), 'utf8');

pg.types.setTypeParser(1700, Number);
let pool: pg.Pool;
const q = async (text: string, values: unknown[] = []) => (await pool.query(text, values)).rows;

/** Everything M597 promises to keep, as the migration's own snapshot reads it. */
const SNAPSHOT = `
  SELECT coalesce((SELECT relacl::text FROM pg_class WHERE oid = 'public.refund_requests'::regclass), '') AS acl,
    (SELECT relrowsecurity::text || ':' || relforcerowsecurity::text FROM pg_class WHERE oid = 'public.refund_requests'::regclass) AS rls,
    (SELECT string_agg(polname::text || ':' || polcmd::text || ':' || polroles::text || ':' || coalesce(pg_get_expr(polqual, polrelid), ''), ' | ' ORDER BY polname)
       FROM pg_policy WHERE polrelid = 'public.refund_requests'::regclass) AS policies,
    (SELECT string_agg(pg_get_indexdef(indexrelid), ' | ' ORDER BY pg_get_indexdef(indexrelid)) FROM pg_index WHERE indrelid = 'public.refund_requests'::regclass) AS indexes,
    (SELECT string_agg(conname::text || ':' || pg_get_constraintdef(oid), ' | ' ORDER BY conname) FROM pg_constraint WHERE conrelid = 'public.refund_requests'::regclass) AS constraints,
    (SELECT string_agg(pg_get_triggerdef(oid), ' | ' ORDER BY tgname) FROM pg_trigger WHERE tgrelid = 'public.refund_requests'::regclass AND NOT tgisinternal) AS triggers`;
const COLUMN = `SELECT format_type(a.atttypid, a.atttypmod) AS type, a.attnotnull AS notnull, d.adbin IS NOT NULL AS has_default
  FROM pg_attribute a LEFT JOIN pg_attrdef d ON d.adrelid = a.attrelid AND d.adnum = a.attnum
 WHERE a.attrelid = 'public.refund_requests'::regclass AND a.attname = 'amount' AND NOT a.attisdropped`;

beforeAll(async () => {
  pool = new pg.Pool({ connectionString: url, max: 8 }); await hostedGrants(pool); vi.stubGlobal('fetch', fetchStub());
  await pool.query(`ALTER TABLE auth.users DISABLE TRIGGER ALL; INSERT INTO auth.users (id) VALUES ('${ADMIN}') ON CONFLICT DO NOTHING;
    ALTER TABLE auth.users ENABLE TRIGGER ALL;
    INSERT INTO public.profiles (id, email) VALUES ('${ADMIN}', 'admin-597@test.local') ON CONFLICT DO NOTHING;`);
  await pool.query(`INSERT INTO public.payout_email_marks (kind, claimed_at, sent_at)
    VALUES ('payouts_on', now() - interval '1 day', now() - interval '1 day') ON CONFLICT DO NOTHING`);
});
afterAll(async () => { vi.unstubAllGlobals(); await pool.end(); });
afterEach(() => { s.mails.length = 0; s.audits.length = 0; s.alerts.length = 0; s.notices.length = 0; h.provider = {}; h.sentAmounts = []; h.calls.length = 0; });

async function shop(name: string, opt: Record<string, unknown> = {}) {
  const w = new World(pool, opt); await w.init(name);
  await q(`INSERT INTO public.payout_accounts (business_id, gateway, is_active, verified_at, bank_code, account_number, account_name)
    VALUES ($1, 'paystack', true, now(), '058', '0000000000', 'Test')`, [w.biz]);
  return w;
}
/** A paid GBP booking for this customer's phone (amount and refunded so far in pounds). */
async function gbpPayment(w: World, phone: string, amount: number, refunded = 0): Promise<{ id: string; booking: string }> {
  const booking = randomUUID(), id = randomUUID();
  await q(`INSERT INTO public.bookings (id, reference_code, business_id, user_id, date, time, party_size, status, deposit_status, deposit_amount, total_amount, guest_phone, guest_name)
    VALUES ($1::uuid, 'B'||left($1::text,8), $2, $3, '2026-12-20', '10:00', 1, 'confirmed', 'paid', $4, $4, $5, 'Ann')`, [booking, w.biz, w.owner, amount, phone]);
  await q(`INSERT INTO public.payments (id, business_id, booking_id, user_id, amount, refund_amount, currency, gateway, gateway_reference, status, metadata, created_at, paid_at)
    VALUES ($1, $2, $3, $4, $5, $6, 'GBP', 'stripe', $7, 'success', '{"payment_origin":"platform"}', now(), now())`, [id, w.biz, booking, w.owner, amount, refunded, 'pi_' + id]);
  return { id, booking };
}
async function request(w: World, paymentId: string, amount: number, status = 'pending'): Promise<string> {
  const [r] = await q(`INSERT INTO public.refund_requests (business_id, payment_id, customer_phone, customer_name, amount, reason, status)
    VALUES ($1, $2, '+447700900597', 'Ann', $3, 'Changed my mind', $4) RETURNING id`, [w.biz, paymentId, amount, status]);
  return r.id;
}
const requestRow = async (id: string) => (await q('SELECT status, amount, refund_id FROM public.refund_requests WHERE id = $1', [id]))[0];
async function approve(w: World, paymentId: string, amount: number, refundRequestId: string) {
  const { POST } = await import('@/app/api/admin/payments/refund/route');
  const body = { paymentId, businessId: w.biz, amount, reason: 'Approved refund request', stepUpId: 'su', refundRequestId };
  const res = await POST(new NextRequest('http://localhost/api/admin/payments/refund', { method: 'POST', body: JSON.stringify(body), headers: { authorization: 'Bearer t' } }));
  return { ...(await res.json()), http: res.status };
}

/** The bot as the webhook drives it: the session row is read again before every message. */
async function bot(phone: string, input: string, sessionId: string, texts: string[], lists: unknown[]) {
  const [row] = await q('SELECT id, whatsapp_number, business_id, current_step, session_data, version FROM public.bot_sessions WHERE id = $1', [sessionId]);
  const sender = new Proxy({}, { get: () => async (m: unknown) => { lists.push(m); return { success: true }; } });
  await handleRefundRequest(h.service, sender as never, async (_to, text) => { texts.push(text); }, row, phone, input, 'en');
}
async function botSession(phone: string, step: string, data: Record<string, unknown> = {}): Promise<string> {
  const [r] = await q(`INSERT INTO public.bot_sessions (whatsapp_number, current_step, session_data, is_active, expires_at, version)
    VALUES ($1, $2, $3, true, now() + interval '1 hour', 1) RETURNING id`, [phone.replace(/\D/g, ''), step, JSON.stringify(data)]);
  return r.id;
}

describe('the migration file (its own clone, column first put back to integer)', () => {
  let mp: pg.Pool;
  let before: Record<string, string>;
  let biz: string, payment: string;
  const insert15 = (client: ReturnType<typeof createPgSupabase>) => client.from('refund_requests').insert({
    business_id: biz, payment_id: payment, customer_phone: '+447700900597', customer_name: 'Ann', amount: 15.5, reason: 'r', status: 'pending',
  }).select('id, amount').single();

  beforeAll(async () => {
    mp = new pg.Pool({ connectionString: migrationUrl, max: 4 });
    await hostedGrants(mp);
    await mp.query('ALTER TABLE public.refund_requests ALTER COLUMN amount TYPE integer'); // committed: as it was before M597
    expect((await mp.query(COLUMN)).rows[0]).toEqual({ type: 'integer', notnull: true, has_default: false });
    before = (await mp.query(SNAPSHOT)).rows[0];
    const w = new World(mp); await w.init('M597 migration shop');
    biz = w.biz;
    const sale: Sale = await w.pay({ amount: 5000 });
    payment = sale.id;
    await mp.query(`INSERT INTO public.refund_requests (business_id, payment_id, customer_phone, amount, status) VALUES ($1, $2, '+2348000000597', 5000, 'rejected')`, [biz, payment]);
  });
  afterAll(async () => { await mp.end(); });

  it('(a) before M597: the bot\'s insert of a £15.50 request fails with 22P02 and saves nothing', async () => {
    const { data, error } = await insert15(createPgSupabase(mp));
    expect(data).toBeNull();
    expect(error?.code).toBe('22P02');
    expect((await mp.query(`SELECT count(*)::int AS n FROM public.refund_requests WHERE business_id = $1 AND status = 'pending'`, [biz])).rows[0].n).toBe(0);
  });

  it('(b) after the M597 file: the same insert is saved at 15.5', async () => {
    await mp.query(M597);
    const { data, error } = await insert15(createPgSupabase(mp)); // a new client: a fresh column-type cache
    expect(error).toBeNull();
    expect(data).toMatchObject({ amount: 15.5 });
  });

  it('(d) a whole-number request saved while the column was integer keeps its exact value', async () => {
    expect((await mp.query(`SELECT amount FROM public.refund_requests WHERE business_id = $1 AND status = 'rejected'`, [biz])).rows).toEqual([{ amount: 5000 }]);
  });

  it('(e) numeric(20,2) NOT NULL, no default; ACL, RLS, policies, indexes, constraints and triggers as before; a second run rewrites nothing', async () => {
    expect((await mp.query(COLUMN)).rows[0]).toEqual({ type: 'numeric(20,2)', notnull: true, has_default: false });
    expect((await mp.query(SNAPSHOT)).rows[0]).toEqual(before);
    expect(before.rls).toBe('true:false');
    expect(before.policies).toMatch(/^owners_view_refund_requests:r:[\s\S]* \| refund_requests_admin_select:r:/);
    const node = async () => (await mp.query(`SELECT pg_relation_filenode('public.refund_requests') AS f`)).rows[0].f;
    const first = await node();
    await mp.query(M597);
    expect(await node()).toBe(first);
    expect((await mp.query(SNAPSHOT)).rows[0]).toEqual(before);
  });
});

describe('(f) the self-check undoes the file', () => {
  it.each([
    ['the column was made nullable', 'ALTER TABLE public.refund_requests ALTER COLUMN amount DROP NOT NULL', /not numeric\(20,2\) NOT NULL with no default/],
    ['the column was given a default', 'ALTER TABLE public.refund_requests ALTER COLUMN amount SET DEFAULT 0', /not numeric\(20,2\) NOT NULL with no default/],
    ['an extra policy was added', 'CREATE POLICY m597_extra ON public.refund_requests FOR SELECT USING (false)', /policies are not the M590 pair/],
  ])('%s', async (_what, breakIt, message) => {
    const c = await pool.connect();
    try {
      await c.query('BEGIN');
      await c.query(breakIt);
      await expect(c.query(M597)).rejects.toThrow(message);
    } finally { await c.query('ROLLBACK'); c.release(); }
    expect((await pool.query(COLUMN)).rows[0]).toEqual({ type: 'numeric(20,2)', notnull: true, has_default: false });
  });
});

describe('the bot saves and shows the exact amount (real handler, M597 applied)', () => {
  /** The list key the bot gave this payment. */
  const keyFor = async (session: string, paymentId: string) => {
    const [{ m }] = await q(`SELECT session_data->'refund_payments' AS m FROM public.bot_sessions WHERE id = $1`, [session]);
    return Object.entries(m as Record<string, { id: string }>).find(([, v]) => v.id === paymentId)![0];
  };
  it('(c) list, choose, reason: a £15.50 payment is saved at 15.5; the customer gets "submitted"; the shop\'s notices show £15.50', async () => {
    const w = await shop('M597 bot shop');
    const phone = '+447700900501';
    await gbpPayment(w, phone, 40); // a second payment, so the bot sends its list (one payment is a button with no amount)
    const { id } = await gbpPayment(w, phone, 15.5);
    const session = await botSession(phone, 'refund_select');
    const texts: string[] = [], sent: unknown[] = [];
    await bot(phone, '', session, texts, sent);
    expect(JSON.stringify(sent)).toContain('£15.50');
    await bot(phone, await keyFor(session, id), session, texts, sent);
    await bot(phone, 'Changed my mind', session, texts, sent);
    expect(await q('SELECT amount, status FROM public.refund_requests WHERE payment_id = $1', [id])).toEqual([{ amount: 15.5, status: 'pending' }]);
    const { getFlowCopy } = await import('@/lib/bot/flows/flow-localization');
    expect(texts.at(-1)).toBe(getFlowCopy('en', 'refund.submitted'));
    // The in-app notice is not checked: notification_type has no 'refund_request' value, so that insert
    // fails on main today, with or without M597 (reported separately). The shop's email is the notice.
    await vi.waitFor(() => expect(s.mails.find(m => m.subject === 'New Refund Request')?.html).toContain('has requested a refund of £15.50.'));
  });

  it('(c2) 20.15 with 5.10 refunded is listed as £15.05, kept as 15.05 and saved at 15.05', async () => {
    expect(20.15 - 5.10).not.toBe(15.05); // the float leftover is real
    const w = await shop('M597 leftover shop');
    const phone = '+447700900502';
    await gbpPayment(w, phone, 40); // a second payment, so the bot sends its list
    const { id } = await gbpPayment(w, phone, 20.15, 5.10);
    const session = await botSession(phone, 'refund_select');
    const texts: string[] = [], sent: unknown[] = [];
    await bot(phone, '', session, texts, sent);
    expect(JSON.stringify(sent)).toContain('£15.05');
    const key = await keyFor(session, id);
    const [kept] = await q(`SELECT session_data->'refund_payments'->$2::text->>'amount' AS amount FROM public.bot_sessions WHERE id = $1`, [session, key]);
    expect(kept.amount).toBe('15.05');
    await bot(phone, key, session, texts, sent);
    await bot(phone, 'Changed my mind', session, texts, sent);
    expect(await q('SELECT amount FROM public.refund_requests WHERE payment_id = $1', [id])).toEqual([{ amount: 15.05 }]);
  });

  it('(c3) a taxed payment of 30.33 with 15.28 refunded is requested at 15.05', async () => {
    expect(30.33 - 15.28).not.toBe(15.05);
    const w = await shop('M597 taxed shop');
    const sale = await w.pay({ amount: 30.33, taxed: true });
    await q('UPDATE public.payments SET refund_amount = 15.28 WHERE id = $1', [sale.id]);
    const phone = '+2348000000503';
    const session = await botSession(phone, 'refund_reason', {
      refund_selected: { id: sale.id, amount: 30.33, currency: sale.currency, refundAmount: 0, businessId: w.biz, bookingId: null, taxed: true },
    });
    await bot(phone, 'Changed my mind', session, [], []);
    expect(await q('SELECT amount FROM public.refund_requests WHERE payment_id = $1', [sale.id])).toEqual([{ amount: 15.05 }]);
  });
});

describe('admins decide a £15.50 request (real routes, M597 applied)', () => {
  it('(g) reject: the audit says 15.5, the shop\'s email says £15.50, the customer notice gets 15.5', async () => {
    const w = await shop('M597 reject shop');
    const { id: paymentId } = await gbpPayment(w, '+447700900504', 15.5);
    const id = await request(w, paymentId, 15.5);
    const { POST } = await import('@/app/api/admin/refund-requests/[id]/decide/route');
    const res = await POST(new NextRequest(`http://localhost/api/admin/refund-requests/${id}/decide`, { method: 'POST',
      body: JSON.stringify({ decision: 'reject', reason: 'Outside the refund window', stepUpId: 'su' }) }), { params: Promise.resolve({ id }) });
    expect(res.status).toBe(200);
    expect(await requestRow(id)).toMatchObject({ status: 'rejected', amount: 15.5 });
    expect(s.audits.find(a => a.action === 'refund_request_rejected')?.details).toMatchObject({ amount: 15.5 });
    expect(s.mails.map(m => m.subject)).toContain('A refund request from Ann for £15.50 was rejected: Outside the refund window.');
    expect(s.notices[0]).toMatchObject({ id, amount: 15.5 });
  });

  it('(h) Waaiio-owned, instant success: Paystack is asked for 500050 kobo, the refund is 5000.50, the request is approved', async () => {
    const w = await shop('M597 owned shop');
    const sale = await w.pay({ amount: 5000.5 });
    const id = await request(w, sale.id, 5000.5);
    const res = await approve(w, sale.id, 5000.5, id);
    expect(res).toMatchObject({ http: 200, success: true, refundRequest: 'approved' });
    expect(h.sentAmounts).toEqual([500050]);
    expect(await q('SELECT amount, status, is_direct_split FROM public.refunds WHERE payment_id = $1', [sale.id])).toEqual([{ amount: 5000.5, status: 'success', is_direct_split: false }]);
    expect(await requestRow(id)).toMatchObject({ status: 'approved', amount: 5000.5 });
  });

  it('(i) Waaiio-owned, pending: the request is linked (same amount), then approved when the refund succeeds', async () => {
    const w = await shop('M597 pending shop');
    const sale = await w.pay({ amount: 5000.5 });
    const id = await request(w, sale.id, 5000.5);
    h.provider.refund = 'pending';
    const res = await approve(w, sale.id, 5000.5, id);
    expect(res.http).toBe(400);
    const [refund] = await q('SELECT id, amount FROM public.refunds WHERE payment_id = $1', [sale.id]);
    expect(refund.amount).toBe(5000.5);
    expect(await requestRow(id)).toMatchObject({ status: 'processing', refund_id: refund.id });
    await q(`UPDATE public.refunds SET status = 'success' WHERE id = $1`, [refund.id]);
    expect(await requestRow(id)).toMatchObject({ status: 'approved' });
  });

  it('(j) pending, a refund 1 kobo short of the request: not linked, kept for a manual decision', async () => {
    const w = await shop('M597 short shop');
    const sale = await w.pay({ amount: 5000.5 });
    const id = await request(w, sale.id, 5000.5);
    h.provider.refund = 'pending';
    await approve(w, sale.id, 5000.49, id);
    expect(await q('SELECT amount FROM public.refunds WHERE payment_id = $1', [sale.id])).toEqual([{ amount: 5000.49 }]);
    expect(await requestRow(id)).toMatchObject({ status: 'processing', refund_id: null });
  });

  it('(k) merchant-connected direct_split: a record-only refund at 15.50, no provider call, the request approved', async () => {
    const w = await shop('M597 direct split shop');
    const sale = await w.pay({ amount: 15.5 });
    // The shop is merchant-connected when the refund is made (as in refund-fix-emails.pg.test.ts).
    await q(`UPDATE public.businesses SET payout_mode = 'direct_split' WHERE id = $1`, [w.biz]);
    const id = await request(w, sale.id, 15.5);
    const res = await approve(w, sale.id, 15.5, id);
    expect(res).toMatchObject({ http: 200, success: true, refundRequest: 'approved' });
    expect(h.calls.filter((c: string) => c.includes('/refund'))).toEqual([]);
    expect(await q('SELECT amount, status, is_direct_split FROM public.refunds WHERE payment_id = $1', [sale.id])).toEqual([{ amount: 15.5, status: 'success', is_direct_split: true }]);
    expect(await requestRow(id)).toMatchObject({ status: 'approved' });
    expect(s.audits.map(a => a.action)).toContain('refund_request_approved');
  });

  it('(l) Paystack split, shop not direct_split: refused, nothing sent, the request back to pending', async () => {
    const w = await shop('M597 paystack split shop');
    const sale = await w.pay({ amount: 15.5 });
    await q(`UPDATE public.payments SET metadata = metadata || '{"provider_split":"paystack_subaccount"}' WHERE id = $1`, [sale.id]);
    const id = await request(w, sale.id, 15.5);
    const res = await approve(w, sale.id, 15.5, id);
    expect(res.http).toBe(400);
    expect(res.error).toBe('Refund blocked: Paystack split this payment to the merchant. The merchant must refund the customer directly.');
    expect(h.calls.filter((c: string) => c.includes('/refund'))).toEqual([]);
    expect(await requestRow(id)).toMatchObject({ status: 'pending', refund_id: null, amount: 15.5 });
  });

  it('(m) a £15.50 request stuck in progress: the admin alert says £15.50', async () => {
    const w = await shop('M597 stuck shop');
    const { id: paymentId } = await gbpPayment(w, '+447700900505', 15.5);
    const id = await request(w, paymentId, 15.5, 'processing');
    await q(`UPDATE public.refund_requests SET reviewed_at = now() - interval '1 hour' WHERE id = $1`, [id]);
    await sendStuckRefundRequestAlerts(h.service);
    expect(s.mails.map(m => m.html).join('\n')).toContain('for £15.50 has shown');
  });
});
