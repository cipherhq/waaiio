/**
 * Rider dispatch step 1, slice B: the shop routes through the real handlers on a real PostgreSQL 17 with
 * every migration applied (M599 included). The app's client runs each call as service_role through the
 * public.svc_ wrappers. Mocked: the signed-in user (cookie session), the two-step check, the rate limiter,
 * the logger and the channel lookup. Everything the routes read or write is real.
 *
 *   switch    off: every route answers "not available", nothing is written
 *   riders    add (S-W3 link), invalid / duplicate / Starter plan, pause / resume / remove, links, re-invite
 *   settings  save, invalid prep time, Starter cannot switch dispatch on
 *   order     latest job, never the pickup code, Give to (own rider / other shop's rider), Stop
 *   hand-over owner, member with a grant (verified email), member without, wrong code, delivery code after
 *   team      grant on/off (owner only), landing page for a member with no shop of their own
 *   S19       riders never reach the staff list, staff edit/delete, or a manual booking
 * FAILS, never skips, without its disposable local database.
 */
import { randomUUID } from 'crypto';
import pg from 'pg';
import { NextRequest } from 'next/server';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { createPgSupabase } from './helpers/pg-supabase';

const URL_DB = process.env.TEST_DATABASE_URL || '';
if (!URL_DB) throw new Error('TEST_DATABASE_URL is required for the rider dispatch slice B route tests');
if (!['localhost', '127.0.0.1', '[::1]'].includes(new URL(URL_DB).hostname)) throw new Error('Disposable local PostgreSQL required');
process.env.TOKEN_ENCRYPTION_KEY ||= 'slice-b-test-key-0123456789abcdef0123456789abcdef';

type Row = Record<string, any>;
const CH = '6f1c0a52-3c55-4b8e-9d55-0d3a7d1e6b01';
const m = vi.hoisted(() => ({ service: null as unknown, user: null as null | { id: string; email?: string } }));
vi.mock('@/lib/supabase/service', () => ({ createServiceClient: () => m.service }));
vi.mock('@supabase/ssr', () => ({
  createServerClient: () => ({ auth: { getUser: async () => ({ data: { user: m.user }, error: null }) } }),
}));
vi.mock('@/lib/auth/two-step-gate', () => ({ sessionNeedsTwoStep: async () => false, TWO_STEP_REQUIRED_CODE: 'two_step_required' }));
vi.mock('@/lib/rate-limit', () => ({
  checkRateLimitAsync: async () => ({ allowed: true, remaining: 1, resetAt: 0 }),
  rateLimitResponseAsync: async () => null,
  getRateLimitKey: () => 'k',
}));
vi.mock('@/lib/supabase/server', () => ({
  createClient: async () => ({ auth: { getUser: async () => ({ data: { user: m.user } }) }, from: (t: string) => (m.service as Row).from(t) }),
}));
vi.mock('@/lib/capabilities/api-guard', () => ({ requireAnyCapability: async () => ({ allowed: true }) }));
vi.mock('@/lib/url', () => ({ canonicalPublicOrigin: () => 'https://waaiio.com' }));
vi.mock('@/lib/logger', () => {
  const log = () => {};
  const logger: Row = { debug: log, info: log, warn: log, error: log };
  logger.withContext = () => logger;
  return { logger };
});
vi.mock('@/lib/channels/channel-resolver', () => ({
  ChannelResolver: class { resolveByBusinessId = async () => ({ channel: { id: '6f1c0a52-3c55-4b8e-9d55-0d3a7d1e6b01' } }); },
}));

import { GET as ridersGet, POST as ridersPost, PATCH as ridersPatch } from '@/app/api/riders/route';
import { PUT as settingsPut } from '@/app/api/delivery/settings/route';
import { GET as orderGet, POST as orderPost } from '@/app/api/delivery/orders/[orderId]/route';
import { GET as handoverGet, POST as handoverPost } from '@/app/api/handover/route';
import { GET as landingGet } from '@/app/api/handover/landing/route';
import { GET as grantGet, POST as grantPost } from '@/app/api/team/handover-grant/route';
import { GET as staffGet, PUT as staffPut, DELETE as staffDelete } from '@/app/api/staff/route';
import { POST as manualBooking } from '@/app/api/bookings/create-manual/route';
import { GET as statusGet } from '@/app/api/rider-dispatch/status/route';
import { GET as riderLinkGet } from '@/app/m/[businessId]/rider/[code]/route';
import { GET as riderShortLinkGet } from '@/app/m/[businessId]/r/[code]/route';
import { hashInviteCode, hashRiderPhone } from '@/lib/rider-dispatch/server';

const pool = new pg.Pool({ connectionString: URL_DB, max: 10, options: '-c timezone=UTC' });
const q = async <T = Row>(sql: string, args: unknown[] = []) => (await pool.query(sql, args)).rows as T[];
const db = createPgSupabase(pool, []) as Row;
// Supabase Auth's admin lookup (the Team note compares the account's confirmed email with the invited one),
// answered from the same database's auth.users.
db.auth = { admin: { getUserById: async (id: string) => {
  const [u] = await q('SELECT id, email, email_confirmed_at FROM auth.users WHERE id = $1', [id]);
  return { data: { user: u ?? null }, error: null };
} } };
m.service = db;

const BASE = 'http://localhost';
const get = (path: string) => new NextRequest(`${BASE}${path}`);
const send = (method: string, path: string, body: Row) =>
  new NextRequest(`${BASE}${path}`, { method, body: JSON.stringify(body), headers: { 'Content-Type': 'application/json' } });
const json = async (res: Response) => ({ status: res.status, body: await res.json() as Row });
function containsFixturePaymentAmount(value: unknown): boolean {
  if (value === 1000 || value === '1000') return true;
  return value !== null && typeof value === 'object' && Object.values(value).some(containsFixturePaymentAmount);
}
const ctx = (orderId: string) => ({ params: Promise.resolve({ orderId }) });

const setSwitch = (on: boolean) => q(`UPDATE public.platform_settings SET value = $1::jsonb WHERE key = 'rider_dispatch_enabled'`, [on ? 'true' : 'false']);
let serial = 0;
const phone = () => `2348${String(Date.now() % 1e5).padStart(5, '0')}${String(serial++).padStart(4, '0')}`;

async function user(email?: string) {
  const id = randomUUID();
  await q('INSERT INTO auth.users (id, email, email_confirmed_at) VALUES ($1, $2, now())', [id, email ?? `${id}@slice-b.test`]);
  return { id, email: email ?? `${id}@slice-b.test` };
}
async function shop(tier = 'growth') {
  const owner = await user();
  const id = randomUUID();
  await q(`INSERT INTO public.profiles (id, first_name, last_name, email) VALUES ($1, 'Slice', 'B', $2) ON CONFLICT (id) DO NOTHING`, [owner.id, owner.email]);
  await q(`INSERT INTO public.businesses (id, name, slug, owner_id, country_code, address, city, neighborhood, phone, status, wa_method, subscription_tier, timezone)
    VALUES ($1, 'Slice B shop', $2, $3, 'NG', '1 Test', 'T', 'T', '+1', 'active', 'transfer', $4, 'Africa/Lagos')`, [id, `slice-b-${id}`, owner.id, tier]);
  // Starter means Starter: no sign-up feature trial left (dispatch_plan_ok counts a live trial as Pro).
  if (tier === 'free') await q(`UPDATE public.businesses SET feature_trial_ends_at = now() - interval '1 day' WHERE id = $1`, [id]);
  return { id, owner };
}
const as = (u: { id: string; email?: string } | null) => { m.user = u; };

/** Adds a rider through the route, then accepts the invite as the rider would (slice C's handler). */
async function addRider(s: { id: string; owner: { id: string } }, name = 'Ade') {
  as(s.owner);
  const digits = phone();
  const r = await json(await ridersPost(send('POST', '/api/riders', { businessId: s.id, name, phone: `+${digits}` })));
  expect(r.status, JSON.stringify(r.body)).toBe(200);
  const code = String(r.body.inviteLink).split('/').pop()!;
  const { data: a } = await db.rpc('svc_rider_invite_respond', {
    p_invite_id: null, p_code_hash: hashInviteCode(code), p_phone: digits, p_channel_id: CH, p_context_message_id: null,
    p_web_session_id: null, p_action: 'accept', p_phone_hash: hashRiderPhone(digits),
  });
  expect(a.reply).toBe('joined');
  return { staffId: r.body.staffId as string, digits };
}

/** A paid, ready delivery order. */
async function order(s: { id: string; owner: { id: string } }) {
  const id = randomUUID();
  await q(`INSERT INTO public.orders (id, business_id, user_id, reference_code, status, total_amount, delivery_address, delivery_phone)
    VALUES ($1, $2, $3, $4, 'pending', 1000, '12 Road', '+2348000000000')`, [id, s.id, s.owner.id, `OR-${id.slice(0, 8)}`]);
  await q(`INSERT INTO public.order_stock_applications (order_id, reservation_class) VALUES ($1, 'committed')`, [id]);
  await q(`INSERT INTO public.payments (business_id, order_id, amount, currency, status, gateway_reference, gateway)
    VALUES ($1, $2, 1000, 'NGN', 'success', $3, 'paystack')`, [s.id, id, `p-${randomUUID()}`]);
  await q(`UPDATE public.orders SET status = 'ready' WHERE id = $1`, [id]);
  return id;
}

/** Order given to `staffId` through the order routes: Send to riders, then Give to. */
async function givenOrder(s: { id: string; owner: { id: string } }, staffId: string) {
  as(s.owner);
  const on = await json(await settingsPut(send('PUT', '/api/delivery/settings', { businessId: s.id, dispatchEnabled: true, prepMinutes: 0, leadMinutes: 10 })));
  expect(on.body).toEqual({ ok: true });
  const orderId = await order(s);
  const resend = await json(await orderPost(send('POST', `/api/delivery/orders/${orderId}`, { businessId: s.id, action: 'resend' }), ctx(orderId)));
  expect(resend.body.ok, JSON.stringify(resend.body)).toBe(true);
  const jobId = resend.body.job_id as string;
  const [before] = await q('SELECT version FROM public.delivery_jobs WHERE id = $1', [jobId]);
  const give = await json(await orderPost(send('POST', `/api/delivery/orders/${orderId}`, { businessId: s.id, action: 'give_to', jobId, version: before.version, staffId }), ctx(orderId)));
  expect(give.body.ok, JSON.stringify(give.body)).toBe(true);
  const [j] = await q('SELECT id, version, status FROM public.delivery_jobs WHERE id = $1', [jobId]);
  expect(j.status).toBe('accepted');
  const [sec] = await q('SELECT pickup_code FROM public.delivery_job_secrets WHERE job_id = $1', [jobId]);
  return { orderId, jobId, version: j.version as number, pickupCode: sec.pickup_code as string };
}

async function member(s: { id: string }, o: { grant?: boolean; role?: string } = {}) {
  const u = await user();
  const [row] = await q(`INSERT INTO public.business_members (business_id, user_id, email, role, status) VALUES ($1, $2, $3, $4, 'active') RETURNING id`,
    [s.id, u.id, u.email, o.role ?? 'staff']);
  return { ...u, memberId: row.id as string };
}

beforeAll(async () => {
  // Supabase's auth.users has email_confirmed_at; the CI stub does not (hand-over needs a verified email, S28).
  await q('ALTER TABLE auth.users ADD COLUMN IF NOT EXISTS email_confirmed_at timestamptz');
  // The CI replay database has no Supabase default privileges: give service_role the rights it has on Supabase.
  await q(`DO $$ DECLARE t text; BEGIN
    FOREACH t IN ARRAY ARRAY['orders','order_items','order_stock_applications','payments','products','services','bookings'] LOOP
      IF EXISTS (SELECT 1 FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace WHERE n.nspname = 'public' AND c.relname = t AND c.relacl IS NULL) THEN
        EXECUTE format('GRANT SELECT, INSERT, UPDATE, DELETE ON public.%I TO service_role', t);
      END IF;
    END LOOP; END $$`);
  await setSwitch(true);
}, 60_000);
beforeEach(async () => { as(null); await setSwitch(true); });
afterAll(async () => { await setSwitch(false); await pool.end(); });

describe('platform switch off (S11)', () => {
  it('every route says not available and writes nothing', async () => {
    const s = await shop();
    await setSwitch(false);
    as(s.owner);
    expect((await json(await ridersGet(get(`/api/riders?businessId=${s.id}`)))).body).toEqual({ enabled: false });
    const add = await json(await ridersPost(send('POST', '/api/riders', { businessId: s.id, name: 'Ade', phone: `+${phone()}` })));
    expect(add).toEqual({ status: 403, body: { ok: false, reason: 'unavailable' } });
    const set = await json(await settingsPut(send('PUT', '/api/delivery/settings', { businessId: s.id, dispatchEnabled: true, prepMinutes: 0, leadMinutes: 10 })));
    expect(set.status).toBe(403);
    const orderId = await order(s);
    expect((await json(await orderGet(get(`/api/delivery/orders/${orderId}?businessId=${s.id}`), ctx(orderId)))).body).toEqual({ enabled: false });
    expect((await json(await handoverGet(get('/api/handover')))).body).toEqual({ enabled: false, shops: [] });
    expect((await json(await grantGet(get(`/api/team/handover-grant?businessId=${s.id}`)))).body).toEqual({ enabled: false, grants: [] });
    // The public rider invite link opens nothing while the switch is off.
    const link = await riderLinkGet(get(`/m/${s.id}/rider/abcdefghij`), { params: Promise.resolve({ businessId: s.id, code: 'abcdefghij' }) });
    expect(link.status).toBe(404);
    const [{ n }] = await q(`SELECT (SELECT count(*) FROM public.business_staff WHERE business_id = $1 AND is_rider)
      + (SELECT count(*) FROM public.delivery_settings WHERE business_id = $1) + (SELECT count(*) FROM public.delivery_jobs WHERE business_id = $1) AS n`, [s.id]);
    expect(Number(n)).toBe(0);
  });

  it('the public status route reads the real switch (decision 2: pages hide everything while it is off)', async () => {
    await setSwitch(false);
    expect((await json(await statusGet())).body).toEqual({ enabled: false });
    await setSwitch(true);
    expect((await json(await statusGet())).body).toEqual({ enabled: true });
  });

  it('a signed-out caller or a non-owner is refused', async () => {
    const s = await shop();
    expect((await ridersGet(get(`/api/riders?businessId=${s.id}`))).status).toBe(401);
    as(await user());
    expect((await ridersGet(get(`/api/riders?businessId=${s.id}`))).status).toBe(403);
    expect((await grantGet(get(`/api/team/handover-grant?businessId=${s.id}`))).status).toBe(403);
  });
});

describe('riders (F1–F4, F63–F68)', () => {
  it('adds a rider: invited link, hashed code, listed with the S-W5 state; booking lists never see it', async () => {
    const s = await shop();
    as(s.owner);
    const digits = phone();
    const r = await json(await ridersPost(send('POST', '/api/riders', { businessId: s.id, name: 'Ade', phone: `+${digits.slice(0, 4)} ${digits.slice(4)}` })));
    expect(r.status).toBe(200);
    expect(r.body.inviteLink).toMatch(new RegExp(`^https://waaiio\\.com/m/${s.id}/rider/[a-z2-7]{10}$`));
    const code = String(r.body.inviteLink).split('/').pop()!;
    const [inv] = await q('SELECT code_hash FROM public.rider_invites WHERE staff_id = $1', [r.body.staffId]);
    expect(inv.code_hash).toBe(hashInviteCode(code));
    expect(inv.code_hash).not.toContain(code);
    const list = await json(await ridersGet(get(`/api/riders?businessId=${s.id}`)));
    expect(list.body.planOk).toBe(true);
    expect(list.body.riders).toEqual([expect.objectContaining({ id: r.body.staffId, name: 'Ade', phone: `+${digits}`, status: 'invited', inviteExpired: false })]);
    // S19: the booking staff lists filter is_rider = false.
    const [{ n }] = await q('SELECT count(*)::int AS n FROM public.business_staff WHERE business_id = $1 AND is_rider = false', [s.id]);
    expect(n).toBe(0);
  });

  it('refuses a bad number, a duplicate and a missing name', async () => {
    const s = await shop();
    as(s.owner);
    expect((await json(await ridersPost(send('POST', '/api/riders', { businessId: s.id, name: 'Ade', phone: '12' })))).body.reason).toBe('invalid_phone');
    expect((await json(await ridersPost(send('POST', '/api/riders', { businessId: s.id, name: ' ', phone: `+${phone()}` })))).body.reason).toBe('invalid_name');
    const digits = phone();
    expect((await json(await ridersPost(send('POST', '/api/riders', { businessId: s.id, name: 'Ade', phone: `+${digits}` })))).status).toBe(200);
    expect(await json(await ridersPost(send('POST', '/api/riders', { businessId: s.id, name: 'Bola', phone: `+${digits}` }))))
      .toEqual({ status: 409, body: { ok: false, reason: 'duplicate' } });
  });

  it('a Starter shop cannot add riders or switch dispatch on (F6)', async () => {
    const s = await shop('free');
    as(s.owner);
    expect((await json(await ridersGet(get(`/api/riders?businessId=${s.id}`)))).body.planOk).toBe(false);
    expect(await json(await ridersPost(send('POST', '/api/riders', { businessId: s.id, name: 'Ade', phone: `+${phone()}` }))))
      .toEqual({ status: 403, body: { ok: false, reason: 'plan' } });
    const set = await json(await settingsPut(send('PUT', '/api/delivery/settings', { businessId: s.id, dispatchEnabled: true, prepMinutes: 0, leadMinutes: 10 })));
    expect(set).toEqual({ status: 403, body: { ok: false, reason: 'plan' } });
  });

  it('pause, resume, remove; a removed rider leaves the list; the link and re-invite rules hold', async () => {
    const s = await shop();
    const rider = await addRider(s);
    as(s.owner);
    const patch = (action: string, staffId = rider.staffId) => ridersPatch(send('PATCH', '/api/riders', { businessId: s.id, staffId, action })).then(json);
    expect((await patch('pause')).body).toEqual({ ok: true, status: 'paused' });
    expect((await patch('resume')).body).toEqual({ ok: true, status: 'active' });
    expect((await patch('remove')).body).toEqual({ ok: true, status: 'removed' });
    expect((await json(await ridersGet(get(`/api/riders?businessId=${s.id}`)))).body.riders).toEqual([]);

    // An invited rider: a fresh link works; re-invite waits while the invite is still open.
    const digits = phone();
    const r = await json(await ridersPost(send('POST', '/api/riders', { businessId: s.id, name: 'Bola', phone: `+${digits}` })));
    const link = await patch('link', r.body.staffId);
    expect(link.body.inviteLink).toMatch(/\/rider\/[a-z2-7]{10}$/);
    expect(await patch('reinvite', r.body.staffId)).toEqual({ status: 409, body: { ok: false, reason: 'invite_open' } });
    // Another shop's rider is not found here.
    const other = await shop();
    const theirs = await addRider(other, 'Chidi');
    as(s.owner);
    expect((await patch('pause', theirs.staffId)).status).toBe(404);
  });
});

describe('invite links (Owner 2026-12-10: short /m/{BOTCODE}/r/{code}, "Deliver for {shop}" text)', () => {
  it('short link opens the shop chat with the join text; the old long link still works; another shop\'s bot code is refused', async () => {
    // A shop with a bot code on a connected Nigerian shared number, so the public link resolves for real.
    const chId = randomUUID();
    await q(`INSERT INTO public.whatsapp_channels (id, channel_type, phone_number, phone_number_id, is_active, connection_status, country_code)
      VALUES ($1, 'shared', '+2349011112222', $2, true, 'active', 'NG')`, [chId, `pnid-${chId}`]);
    const withLink = async (botCode: string) => {
      const s = await shop();
      await q(`UPDATE public.businesses SET bot_code = $2, wa_method = 'shared', assigned_channel_id = $3, name = $4 WHERE id = $1`,
        [s.id, botCode, chId, `Shop ${botCode}`]);
      return s;
    };
    const tag = String(Date.now() % 1e8);
    const a = await withLink(`RIDA${tag}`);
    const b = await withLink(`RIDB${tag}`);
    as(a.owner);
    const r = await json(await ridersPost(send('POST', '/api/riders', { businessId: a.id, name: 'Ade', phone: `+${phone()}` })));
    expect(r.status, JSON.stringify(r.body)).toBe(200);
    // The server builds the short link from the shop's bot code.
    expect(r.body.inviteLink).toMatch(new RegExp(`^https://waaiio\\.com/m/RIDA${tag}/r/[a-z2-7]{10}$`));
    const code = String(r.body.inviteLink).split('/').pop()!;
    const expected = `https://wa.me/2349011112222?text=${encodeURIComponent(`Deliver for Shop RIDA${tag} \u2014 press send to accept the invitation. Code: ${code}`)}`;
    const open = (key: string, c = code) => riderShortLinkGet(get(`/m/${key}/r/${c}`), { params: Promise.resolve({ businessId: key, code: c }) });

    const short = await open(`RIDA${tag}`);
    expect(short.status).toBe(302);
    expect(short.headers.get('location')).toBe(expected);
    // Old links keep working, now with the same join text.
    const old = await riderLinkGet(get(`/m/${a.id}/rider/${code}`), { params: Promise.resolve({ businessId: a.id, code }) });
    expect(old.status).toBe(302);
    expect(old.headers.get('location')).toBe(expected);
    // Another shop's bot code, or a code that is no invite at all: refused as an invalid link, nothing opened.
    for (const res of [await open(`RIDB${tag}`), await open(`RIDA${tag}`, 'abcdefghij'), await open(`RIDA${tag}`, 'BAD')]) {
      expect(res.status).toBe(400);
      expect(res.headers.get('location')).toBeNull();
    }
    expect(b.id).not.toBe(a.id);
    // Reviewer P3 (b): a UK number typed with its trunk 0 is saved as canonical E.164.
    as(b.owner);
    // 07912 + any six digits is always a valid UK mobile. The old 07911 + seven clock digits was invalid
    // for +44 7911 3xx…6xx and 7911 9xx (libphonenumber), so 5% of runs got 400 invalid_phone here.
    const uk = `447912${String(Date.now() % 1e6).padStart(6, '0')}`;
    const added = await json(await ridersPost(send('POST', '/api/riders', { businessId: b.id, name: 'Uk', phone: `+44 0${uk.slice(2)}` })));
    expect(added.status, JSON.stringify(added.body)).toBe(200);
    const listed = await json(await ridersGet(get(`/api/riders?businessId=${b.id}`)));
    expect(listed.body.riders).toEqual([expect.objectContaining({ name: 'Uk', phone: `+${uk}` })]);
  });
});

describe('delivery settings (F7)', () => {
  it('saves, keeps offer mode, refuses a prep time outside 0/5–240', async () => {
    const s = await shop();
    as(s.owner);
    const ok = await json(await settingsPut(send('PUT', '/api/delivery/settings', { businessId: s.id, dispatchEnabled: true, prepMinutes: 20, leadMinutes: 5 })));
    expect(ok).toEqual({ status: 200, body: { ok: true } });
    const [row] = await q('SELECT dispatch_enabled, prep_minutes, lead_minutes, offer_mode FROM public.delivery_settings WHERE business_id = $1', [s.id]);
    expect(row).toEqual({ dispatch_enabled: true, prep_minutes: 20, lead_minutes: 5, offer_mode: 'all' });
    const bad = await json(await settingsPut(send('PUT', '/api/delivery/settings', { businessId: s.id, dispatchEnabled: true, prepMinutes: 3, leadMinutes: 5 })));
    expect(bad.status).toBe(400);
    expect(bad.body.ok).toBe(false);
  });
});

describe('rider multi-job, shop side (M613: F24, F25, F26)', () => {
  it('Give to a rider at their max is refused with the generic reason; under it, given; the Riders page lists every ref', async () => {
    const s = await shop();
    const rider = await addRider(s);
    const g1 = await givenOrder(s, rider.staffId);
    const o2 = await order(s);
    const resend = await json(await orderPost(send('POST', `/api/delivery/orders/${o2}`, { businessId: s.id, action: 'resend' }), ctx(o2)));
    expect(resend.body.ok, JSON.stringify(resend.body)).toBe(true);
    const job2 = resend.body.job_id as string;
    const give = async () => {
      const [cur] = await q('SELECT version FROM public.delivery_jobs WHERE id = $1', [job2]);
      return json(await orderPost(send('POST', `/api/delivery/orders/${o2}`, { businessId: s.id, action: 'give_to', jobId: job2, version: cur.version, staffId: rider.staffId }), ctx(o2)));
    };
    // At max 1 (the default) with one job: refused, and the browser never learns why (F25, B5).
    expect(await give()).toEqual({ status: 409, body: { ok: false, reason: 'give_refused' } });
    // The rider raises their max (their own setting, never the shop's): the same Give now works.
    await q(`UPDATE public.riders SET max_jobs = 2 WHERE id = (SELECT rider_id FROM public.business_staff WHERE id = $1)`, [rider.staffId]);
    expect((await give()).body).toMatchObject({ ok: true, reason: 'given' });
    const list = await json(await ridersGet(get(`/api/riders?businessId=${s.id}`)));
    const row = (list.body.riders as Array<Record<string, unknown>>).find(r => r.id === rider.staffId)!;
    const refs = await q('SELECT reference_code FROM public.orders WHERE id = ANY($1::uuid[])', [[g1.orderId, o2]]);
    expect([...(row.jobRefs as string[])].sort()).toEqual(refs.map(r => r.reference_code).sort());
    expect(JSON.stringify(list.body)).not.toMatch(/max_jobs|maxJobs/);
  });
});

describe('order panel (F31, F43, F64)', () => {
  it('shows the latest job, never the pickup code; Give to own rider works, another shop\'s rider is refused; Stop closes', async () => {
    const s = await shop();
    const rider = await addRider(s);
    const g = await givenOrder(s, rider.staffId);
    const view = await json(await orderGet(get(`/api/delivery/orders/${g.orderId}?businessId=${s.id}`), ctx(g.orderId)));
    expect(view.body.job).toEqual(expect.objectContaining({ id: g.jobId, status: 'accepted', rider_name: 'Ade', pickupLocked: false, pickupTriesLeft: 5, deliveryCode: null }));
    expect(JSON.stringify(view.body)).not.toMatch(/pickup_code/);
    expect(Object.values(view.body.job)).not.toContain(g.pickupCode);
    expect(view.body.events).toEqual([expect.objectContaining({ kind: 'give_to', actor_role: 'owner' })]);
    expect(view.body.riders).toEqual([{ id: rider.staffId, name: 'Ade' }]);

    const other = await shop();
    const theirs = await addRider(other, 'Chidi');
    as(s.owner);
    const refused = await json(await orderPost(send('POST', `/api/delivery/orders/${g.orderId}`, { businessId: s.id, action: 'give_to', jobId: g.jobId, version: g.version, staffId: theirs.staffId }), ctx(g.orderId)));
    expect(refused).toEqual({ status: 409, body: { ok: false, reason: 'give_refused' } }); // F25: one generic reason

    const stop = await json(await orderPost(send('POST', `/api/delivery/orders/${g.orderId}`, { businessId: s.id, action: 'stop', jobId: g.jobId, version: g.version }), ctx(g.orderId)));
    expect(stop.body).toEqual(expect.objectContaining({ ok: true, reason: 'stopped' }));
    const [j] = await q('SELECT closed_at FROM public.delivery_jobs WHERE id = $1', [g.jobId]);
    expect(j.closed_at).not.toBeNull();
  });

  it('a stale panel (old job version) gets job_changed and changes nothing; a job id without a version is refused', async () => {
    const s = await shop();
    const rider = await addRider(s);
    const g = await givenOrder(s, rider.staffId);
    as(s.owner);
    // The panel loaded the job before the rider accepted it: version - 1.
    const stale = await json(await orderPost(send('POST', `/api/delivery/orders/${g.orderId}`, { businessId: s.id, action: 'stop', jobId: g.jobId, version: g.version - 1 }), ctx(g.orderId)));
    expect(stale).toEqual({ status: 409, body: { ok: false, reason: 'job_changed' } });
    const noVersion = await json(await orderPost(send('POST', `/api/delivery/orders/${g.orderId}`, { businessId: s.id, action: 'stop', jobId: g.jobId }), ctx(g.orderId)));
    expect(noVersion).toEqual({ status: 400, body: { ok: false, reason: 'invalid' } });
    const [j] = await q('SELECT status, version, closed_at FROM public.delivery_jobs WHERE id = $1', [g.jobId]);
    expect(j).toEqual({ status: 'accepted', version: g.version, closed_at: null });
  });

  it('another shop\'s order is not found, an unknown action is refused, Starter cannot Give to', async () => {
    const s = await shop();
    const orderId = await order(s);
    const other = await shop();
    as(other.owner);
    expect((await orderGet(get(`/api/delivery/orders/${orderId}?businessId=${other.id}`), ctx(orderId))).status).toBe(404);
    as(s.owner);
    expect((await orderPost(send('POST', `/api/delivery/orders/${orderId}`, { businessId: s.id, action: 'drop_table' }), ctx(orderId))).status).toBe(400);
    const starter = await shop('free');
    as(starter.owner);
    const o2 = await order(starter);
    expect(await json(await orderPost(send('POST', `/api/delivery/orders/${o2}`, { businessId: starter.id, action: 'resend' }), ctx(o2))))
      .toEqual({ status: 403, body: { ok: false, reason: 'plan' } });
  });
});

describe('hand-over (F90–F98, S27, S28)', () => {
  it('owner: a wrong code counts down, the right code hands over and the delivery code appears', async () => {
    const s = await shop();
    const rider = await addRider(s);
    const g = await givenOrder(s, rider.staffId);
    as(s.owner);
    const wrong = g.pickupCode === '0000' ? '1111' : '0000';
    const body = { businessId: s.id, jobId: g.jobId, riderStaffId: rider.staffId, version: g.version };
    expect((await json(await handoverPost(send('POST', '/api/handover', { ...body, code: wrong })))).body)
      .toEqual({ ok: false, reason: 'wrong_code', tries_left: 4 });
    expect((await json(await handoverPost(send('POST', '/api/handover', { ...body, code: 'abcd' })))).status).toBe(400);
    expect((await json(await handoverPost(send('POST', '/api/handover', { ...body, code: g.pickupCode })))).body)
      .toEqual({ ok: true, reason: 'handed_over', rider_name: 'Ade' });
    const [o] = await q('SELECT status FROM public.orders WHERE id = $1', [g.orderId]);
    expect(o.status).toBe('shipped');
    const view = await json(await orderGet(get(`/api/delivery/orders/${g.orderId}?businessId=${s.id}`), ctx(g.orderId)));
    expect(view.body.job.deliveryCode).toMatch(/^[0-9]{4}$/);
    expect(view.body.events.map((e: Row) => e.kind)).toEqual(['give_to', 'handover_ok']);
  });

  it('member with a grant sees only F98 fields and can hand over; the grant is owner-only', async () => {
    const s = await shop();
    const rider = await addRider(s);
    const g = await givenOrder(s, rider.staffId);
    const mem = await member(s);
    // A member cannot grant themselves.
    as(mem);
    expect((await grantPost(send('POST', '/api/team/handover-grant', { businessId: s.id, memberId: mem.memberId, on: true }))).status).toBe(403);
    as(s.owner);
    expect((await json(await grantPost(send('POST', '/api/team/handover-grant', { businessId: s.id, memberId: mem.memberId, on: true })))).body).toEqual({ ok: true, on: true });
    expect((await json(await grantGet(get(`/api/team/handover-grant?businessId=${s.id}`)))).body).toEqual({ enabled: true, grants: [mem.memberId], notJoined: [] });

    as(mem);
    expect((await json(await landingGet(get('/api/handover/landing')))).body).toEqual({ path: '/handover' });
    const shops = await json(await handoverGet(get('/api/handover')));
    expect(shops.body.shops).toEqual([{ id: s.id, name: 'Slice B shop', role: 'staff' }]);
    const list = await json(await handoverGet(get(`/api/handover?businessId=${s.id}`)));
    expect(list.body).toEqual({
      enabled: true, allowed: true, shops: [{ id: s.id, name: 'Slice B shop', role: 'staff' }],
      jobs: [{ jobId: g.jobId, ref: `OR-${g.orderId.slice(0, 8)}`, riderStaffId: rider.staffId, riderName: 'Ade',
        itemCount: 0, readyAt: expect.anything(), version: g.version, pickupLocked: false, triesLeft: 5 }],
    });
    expect(JSON.stringify(list.body)).not.toMatch(/12 Road|\+2348000000000/);
    expect(containsFixturePaymentAmount(list.body)).toBe(false);

    // CI previously failed because a permitted opaque UUID contained "1000".
    // The structural check must still reject that exact amount in nested data.
    const opaqueId = { ...list.body, jobs: [{ ...list.body.jobs[0], riderStaffId: '30c10000-0000-4000-8000-000000000001' }] };
    expect(JSON.stringify(opaqueId)).toContain('1000');
    expect(containsFixturePaymentAmount(opaqueId)).toBe(false);
    expect(containsFixturePaymentAmount({ ...opaqueId, jobs: [{ payment: { amount: 1000 } }] })).toBe(true);
    expect(containsFixturePaymentAmount({ ...opaqueId, jobs: [{ payment: { amount: '1000' } }] })).toBe(true);
    const done = await json(await handoverPost(send('POST', '/api/handover', { businessId: s.id, jobId: g.jobId, riderStaffId: rider.staffId, version: g.version, code: g.pickupCode })));
    expect(done.body.ok).toBe(true);
    const [ev] = await q(`SELECT actor_role, actor_label FROM public.delivery_job_events WHERE job_id = $1 AND kind = 'handover_ok'`, [g.jobId]);
    expect(ev).toEqual({ actor_role: 'staff', actor_label: mem.email });

    // Turning it off works even with the platform switch off.
    await setSwitch(false);
    as(s.owner);
    expect((await json(await grantPost(send('POST', '/api/team/handover-grant', { businessId: s.id, memberId: mem.memberId, on: false })))).body).toEqual({ ok: true, on: false });
  });

  it('member without a grant (or with an unverified email) cannot list or hand over', async () => {
    const s = await shop();
    const rider = await addRider(s);
    const g = await givenOrder(s, rider.staffId);
    const mem = await member(s);
    as(mem);
    // No grant: no shops; the page is told only the shop name for S-W79.
    const [{ name: shopName }] = await q('SELECT name FROM public.businesses WHERE id = $1', [s.id]);
    expect((await json(await handoverGet(get('/api/handover')))).body).toEqual({ enabled: true, shops: [], noRight: [{ shop: shopName }] });
    expect((await json(await handoverGet(get(`/api/handover?businessId=${s.id}`)))).body).toEqual(expect.objectContaining({ allowed: false, jobs: [] }));
    expect((await json(await landingGet(get('/api/handover/landing')))).body).toEqual({ path: '/dashboard' });
    const body = { businessId: s.id, jobId: g.jobId, riderStaffId: rider.staffId, version: g.version, code: g.pickupCode };
    expect((await json(await handoverPost(send('POST', '/api/handover', body)))).body).toEqual({ ok: false, reason: 'not_allowed' });
    // The refusal is audited by the database (S28/F99), with no code stored.
    expect(await q(`SELECT kind, actor_user_id FROM public.delivery_job_events WHERE job_id = $1 AND kind = 'handover_denied'`, [g.jobId]))
      .toEqual([{ kind: 'handover_denied', actor_user_id: mem.id }]);
    // Someone with no team row in this shop is refused before the database: no audit row, nothing learned.
    const stranger = await user();
    as(stranger);
    expect((await json(await handoverPost(send('POST', '/api/handover', body)))).body).toEqual({ ok: false, reason: 'not_allowed' });
    expect(await q(`SELECT 1 FROM public.delivery_job_events WHERE job_id = $1 AND actor_user_id = $2`, [g.jobId, stranger.id])).toEqual([]);

    // Granted, but the email is not verified: still not allowed (S28).
    as(s.owner);
    await grantPost(send('POST', '/api/team/handover-grant', { businessId: s.id, memberId: mem.memberId, on: true }));
    await q('UPDATE auth.users SET email_confirmed_at = NULL WHERE id = $1', [mem.id]);
    as(mem);
    expect((await json(await handoverPost(send('POST', '/api/handover', body)))).body).toEqual({ ok: false, reason: 'not_allowed' });
    // S-W79b: the page is told which shop invited which (masked) email, and nothing else.
    const masked = `${mem.email[0]}***${mem.email.slice(mem.email.indexOf('@'))}`;
    expect((await json(await handoverGet(get('/api/handover')))).body).toEqual({ enabled: true, shops: [], wrongEmail: [{ shop: shopName, email: masked }] });
    // The owner's Team page marks the switch "Not active yet" for that member.
    as(s.owner);
    expect((await json(await grantGet(get(`/api/team/handover-grant?businessId=${s.id}`)))).body).toEqual({ enabled: true, grants: [mem.memberId], notJoined: [mem.memberId] });
    // Confirmed, but a different email from the invited one: still "Not active yet", still refused.
    await q(`UPDATE auth.users SET email = 'other-' || email, email_confirmed_at = now() WHERE id = $1`, [mem.id]);
    expect((await json(await grantGet(get(`/api/team/handover-grant?businessId=${s.id}`)))).body).toEqual({ enabled: true, grants: [mem.memberId], notJoined: [mem.memberId] });
    as(mem);
    expect((await json(await handoverPost(send('POST', '/api/handover', body)))).body).toEqual({ ok: false, reason: 'not_allowed' });
    const [o] = await q('SELECT status FROM public.orders WHERE id = $1', [g.orderId]);
    expect(o.status).toBe('ready');
  });

  // Owner decision 2026-12-08 ("Yes, finish live jobs"): after a downgrade, jobs a rider already accepted can still be
  // handed over and delivered; nothing new goes to riders (Give to, Send to riders again, Add rider) until an upgrade.
  it('after a downgrade the accepted job still finishes, and nothing new goes to riders (F6, Owner decision)', async () => {
    const s = await shop();
    const rider = await addRider(s);
    const spare = await addRider(s, 'Bola');
    const g = await givenOrder(s, rider.staffId);
    await q(`UPDATE public.businesses SET subscription_tier = 'free', feature_trial_ends_at = now() - interval '1 day' WHERE id = $1`, [s.id]);
    as(s.owner);
    expect((await json(await ridersGet(get(`/api/riders?businessId=${s.id}`)))).body.planOk).toBe(false);
    // No new jobs: Give to (even on the live job), Send to riders again and Add rider are refused by the server.
    expect(await json(await orderPost(send('POST', `/api/delivery/orders/${g.orderId}`, { businessId: s.id, action: 'give_to', jobId: g.jobId, version: g.version, staffId: spare.staffId }), ctx(g.orderId))))
      .toEqual({ status: 403, body: { ok: false, reason: 'plan' } });
    const o2 = await order(s);
    expect(await json(await orderPost(send('POST', `/api/delivery/orders/${o2}`, { businessId: s.id, action: 'resend' }), ctx(o2))))
      .toEqual({ status: 403, body: { ok: false, reason: 'plan' } });
    expect(await json(await ridersPost(send('POST', '/api/riders', { businessId: s.id, name: 'Chidi', phone: `+${phone()}` }))))
      .toEqual({ status: 403, body: { ok: false, reason: 'plan' } });
    expect(await q('SELECT 1 FROM public.delivery_jobs WHERE order_id = $1', [o2])).toEqual([]);
    const [still] = await q('SELECT status, rider_staff_id, version FROM public.delivery_jobs WHERE id = $1', [g.jobId]);
    expect(still).toEqual({ status: 'accepted', rider_staff_id: rider.staffId, version: g.version });
    // The live job finishes: hand-over by pickup code, then delivered on the customer's code (slice C path).
    const done = await json(await handoverPost(send('POST', '/api/handover', { businessId: s.id, jobId: g.jobId, riderStaffId: rider.staffId, version: g.version, code: g.pickupCode })));
    expect(done.body).toEqual({ ok: true, reason: 'handed_over', rider_name: 'Ade' });
    // The rider taps Delivered (slice C's handler), then enters the customer's code.
    const [offer] = await q('SELECT offer_token FROM public.delivery_offers WHERE job_id = $1 AND staff_id = $2', [g.jobId, rider.staffId]);
    const wamid = `wamid.${randomUUID()}`;
    await db.rpc('svc_dispatch_record_send', { p_kind: 'rider_job', p_job_id: g.jobId, p_offer_id: null, p_recipient: rider.digits, p_meta_message_id: wamid, p_failed: false });
    const { data: prompt } = await db.rpc('svc_dispatch_rider_action', {
      p_offer_token: offer.offer_token, p_phone: rider.digits, p_channel_id: CH, p_web_session_id: null, p_action: 'delivered', p_context_message_id: wamid,
    });
    expect(prompt.reply, JSON.stringify(prompt)).toBe('code_prompt');
    const [sec] = await q('SELECT delivery_code FROM public.delivery_job_secrets WHERE job_id = $1', [g.jobId]);
    const { data: delivered } = await db.rpc('svc_dispatch_delivery_code', { p_phone: rider.digits, p_channel_id: CH, p_web_session_id: null, p_code: sec.delivery_code });
    expect(delivered.ok, JSON.stringify(delivered)).toBe(true);
    const [o] = await q('SELECT status FROM public.orders WHERE id = $1', [g.orderId]);
    expect(o.status).toBe('delivered');
  });

  it('owner landing stays on the dashboard', async () => {
    const s = await shop();
    as(s.owner);
    expect((await json(await landingGet(get('/api/handover/landing')))).body).toEqual({ path: '/dashboard' });
  });
});

describe('booking isolation (S19)', () => {
  it('a rider is not in the staff list, cannot be edited or deleted there, and cannot be booked', async () => {
    const s = await shop();
    const rider = await addRider(s);
    const [staff] = await q(`INSERT INTO public.business_staff (business_id, name, is_active) VALUES ($1, 'Stylist', true) RETURNING id`, [s.id]);
    as(s.owner);
    const list = await json(await staffGet(get(`/api/staff?businessId=${s.id}`)));
    expect(list.body.staff.map((x: Row) => x.id)).toEqual([staff.id]);

    await staffPut(send('PUT', '/api/staff', { businessId: s.id, staffId: rider.staffId, name: 'Renamed' }));
    await staffDelete(send('DELETE', '/api/staff', { businessId: s.id, staffId: rider.staffId }));
    const [r] = await q('SELECT name, is_rider FROM public.business_staff WHERE id = $1', [rider.staffId]);
    expect(r).toEqual({ name: 'Ade', is_rider: true });

    const [svc] = await q(`INSERT INTO public.services (business_id, name, price, duration_minutes) VALUES ($1, 'Cut', 0, 30) RETURNING id`, [s.id]);
    const tomorrow = new Date(Date.now() + 86_400_000).toISOString().slice(0, 10);
    const booking = { businessId: s.id, serviceId: svc.id, date: tomorrow, time: '10:00', customerName: 'C', customerPhone: '+2348000000009' };
    const refused = await json(await manualBooking(send('POST', '/api/bookings/create-manual', { ...booking, staffId: rider.staffId })));
    expect(refused).toEqual({ status: 400, body: { error: 'Staff member not found for this business' } });
    const [{ n }] = await q('SELECT count(*)::int AS n FROM public.bookings WHERE business_id = $1', [s.id]);
    expect(n).toBe(0);
  });
});
