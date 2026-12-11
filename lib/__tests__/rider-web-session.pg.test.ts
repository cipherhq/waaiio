/**
 * Rider dispatch step 1, slice D: the rider web (F53–F57, F68, S23) and the platform sign-in link (X6) on a
 * real PostgreSQL with every migration applied (M599 included). The routes run for real (/api/rider/login,
 * /login/status, /session, /action, /m/rider.login/…); the WhatsApp side runs through the real rider handler.
 * Every database step runs through the real public.svc_ wrappers as service_role. Mocked: the signed-in shop
 * user (shop routes only), the two-step check, the route rate limiter (the database's own sign-in limits are
 * real), the logger, the translation step (identity) and the channel lookup, which hands back a recording
 * WhatsApp sender. Everything read or written is real.
 *
 *   switch     off: every rider route and the platform link answer 404; nothing is written
 *   sign-in    start → RIDER LOGIN on the shared number → S-W54 prompt (phrase) → Yes on that prompt →
 *              12-hour `__Host-` cookie, S-W53 with Sign out all devices; no Supabase user is created
 *   repeat     the same RIDER LOGIN again sends no second prompt; the first still works
 *   phishing   a login started in browser X: the victim's pre-filled RIDER LOGIN alone creates no session; a
 *              Yes answering another message, or from another number, does nothing; another browser cannot
 *              finish it; single use; expiry
 *   identical  rider and non-rider numbers get the same answers until the Yes tap
 *   limits     5 starts per number per hour, 20 per address per hour; RIDER LOGIN on a shop's own number is
 *              left to the bot (and limited as usual)
 *   CSRF       no Origin / another site → 403; shop routes ignore the rider cookie; rider routes ignore the
 *              Supabase sign-in
 *   F57        sign out, sign out all devices (web and WhatsApp), 12 h, last link removed, suspension; a shop
 *              block hides that shop at once; a business id from the page is refused
 *   journey    the golden journey after slice D: shop adds a rider → web sign-in → invite accepted on the web
 *              → On duty refused until the WhatsApp window is open (S-W47) → offer on the web → Accept →
 *              pickup code (S-W75) and customer details → shop hand-over with the code → Delivered → wrong
 *              code (S-W49) → right code → delivered; the customer details are gone from the page
 * FAILS, never skips, without its disposable local database.
 */
import { randomUUID } from 'crypto';
import pg from 'pg';
import { NextRequest } from 'next/server';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { createPgSupabase } from './helpers/pg-supabase';

const URL_DB = process.env.TEST_DATABASE_URL || '';
if (!URL_DB) throw new Error('TEST_DATABASE_URL is required for the rider web tests');
if (!['localhost', '127.0.0.1', '[::1]'].includes(new URL(URL_DB).hostname)) throw new Error('Disposable local PostgreSQL required');
process.env.TOKEN_ENCRYPTION_KEY ||= 'slice-d-test-key-0123456789abcdef0123456789abcdef';

type Row = Record<string, any>;
const CH = '7a2d1b63-4d66-4c9f-8e66-1e4b8e2f7c02'; // every shop's number (dedicated) in this file
const SH = '5b1e7f40-2c3d-4a5e-9f60-718293a4b5c6'; // Waaiio's shared number for NG
const SHARED_NUMBER = '+2348098765400';
const m = vi.hoisted(() => ({
  service: null as unknown,
  user: null as null | { id: string; email?: string },
  sent: [] as Array<{ via: string; msg: Row; bound: string | null; id: string }>,
}));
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
vi.mock('@/lib/capabilities/api-guard', () => ({
  requireAnyCapability: async () => ({ allowed: true }),
  requireCapability: async () => ({ allowed: true }),
}));
vi.mock('@/lib/url', async (orig) => ({ ...(await orig<Row>()), canonicalPublicOrigin: () => 'https://waaiio.com' }));
vi.mock('@/lib/logger', () => {
  const log = () => {};
  const logger: Row = { debug: log, info: log, warn: log, error: log };
  logger.withContext = () => logger;
  return { logger };
});
vi.mock('@/lib/rider-dispatch/localize', () => ({
  riderLocalizer: async () => async (t: string) => t,
  customerLocalizer: async () => async (t: string) => t,
}));
vi.mock('@/lib/channels/channel-resolver', () => {
  let n = 0;
  const makeSender = () => {
    let bound: string | null = null;
    const rec = (via: string) => async (msg: Row) => {
      n += 1; const id = `wamid.d${n}.${Date.now()}`; m.sent.push({ via, msg, bound, id });
      return { success: true, messageId: id };
    };
    return {
      bindBusiness: (id: string) => { bound = id; },
      enterPlatformDiscovery: () => { bound = null; },
      sendText: rec('text'), sendButtons: rec('buttons'), sendTemplate: rec('template'), sendList: rec('list'),
      sendPlatformText: rec('platform_text'), sendPlatformButtons: rec('platform_buttons'), sendPlatformList: rec('platform_list'),
    };
  };
  return {
    ChannelResolver: class {
      resolveByBusinessId = async (businessId: string) => {
        const s = makeSender(); s.bindBusiness(businessId);
        return { channel: { id: '7a2d1b63-4d66-4c9f-8e66-1e4b8e2f7c02', channel_type: 'dedicated' }, sender: s };
      };
      getSharedChannelForCountry = async (country: string) => (country === 'NG'
        ? { channel: { id: '5b1e7f40-2c3d-4a5e-9f60-718293a4b5c6', channel_type: 'shared', phone_number: '+2348098765400' }, sender: makeSender() }
        : null);
    },
    __makeSender: makeSender,
  };
});

import { POST as loginPost } from '@/app/api/rider/login/route';
import { POST as statusPost } from '@/app/api/rider/login/status/route';
import { GET as sessionGet, DELETE as sessionDelete } from '@/app/api/rider/session/route';
import { POST as actionPost } from '@/app/api/rider/action/route';
import RiderPage from '@/app/rider/page';
import { GET as platformLink } from '@/app/m/rider.login/[country]/[code]/route';
import { GET as ridersGet, POST as ridersPost, PATCH as ridersPatch } from '@/app/api/riders/route';
import { PUT as settingsPut } from '@/app/api/delivery/settings/route';
import { POST as orderPost } from '@/app/api/delivery/orders/[orderId]/route';
import { POST as handoverPost } from '@/app/api/handover/route';
import * as resolverModule from '@/lib/channels/channel-resolver';
import { handleRiderDispatchInbound, isRiderDispatchInbound, clearRiderDispatchSwitchCache } from '@/lib/rider-dispatch/inbound';
import { drainDispatchOutbox } from '@/lib/rider-dispatch/outbox';
import { WEB_IDS } from '@/lib/rider-dispatch/ids';
import { RIDER_WA, CUSTOMER_WA } from '@/lib/rider-dispatch/whatsapp-copy';
import { RIDER_WEB } from '@/lib/rider-dispatch/web-copy';
import { RIDER_SESSION_COOKIE, RIDER_LOGIN_COOKIE, parseAction, barredShops } from '@/lib/rider-dispatch/web';

const pool = new pg.Pool({ connectionString: URL_DB, max: 10, options: '-c timezone=UTC' });
const q = async <T = Row>(sql: string, args: unknown[] = []) => (await pool.query(sql, args)).rows as T[];
const db = createPgSupabase(pool, []) as Row;
db.auth = { admin: { getUserById: async (id: string) => {
  const [u] = await q('SELECT id, email, email_confirmed_at FROM auth.users WHERE id = $1', [id]);
  return { data: { user: u ?? null }, error: null };
} } };
m.service = db;

const BASE = 'http://localhost';
const json = async (res: Response) => ({ status: res.status, body: await res.json() as Row });
const send = (method: string, path: string, body: Row) =>
  new NextRequest(`${BASE}${path}`, { method, body: JSON.stringify(body), headers: { 'Content-Type': 'application/json' } });
const setSwitch = async (on: boolean) => {
  await q(`UPDATE public.platform_settings SET value = $1::jsonb WHERE key = 'rider_dispatch_enabled'`, [on ? 'true' : 'false']);
  clearRiderDispatchSwitchCache();
};
let serial = 0;
const phone = () => `2347${String(Date.now() % 1e5).padStart(5, '0')}${String(serial++).padStart(4, '0')}`;
let ipSerial = 0;
const sender = () => (resolverModule as unknown as { __makeSender: () => Row }).__makeSender();
const SHARED = { id: SH, channel_type: 'shared', business_id: null };
const DEDICATED = { id: CH, channel_type: 'dedicated', business_id: null };
const inbound = (from: string, text: string, messageType = 'text', tappedMessageId: string | null = null, channel: Row = SHARED) =>
  handleRiderDispatchInbound({ supabase: db as never, sender: sender() as never, from, text, messageType, channel: channel as never, tappedMessageId });
const sentTo = (to: string) => m.sent.filter(x => x.msg.to === to);
const as = (u: { id: string; email?: string } | null) => { m.user = u; };
const drain = () => drainDispatchOutbox(db as never, { limit: 100, budgetMs: 30_000 });

/** One browser: its own address and cookie jar, calling the real route handlers. */
class Browser {
  cookies: Record<string, string> = {};
  setCookies: string[] = [];
  constructor(public ip = `10.9.${Math.floor(ipSerial / 250)}.${(ipSerial++ % 250) + 1}`) {}
  request(method: string, path: string, body?: Row, headers: Record<string, string> = {}) {
    const cookie = Object.entries(this.cookies).map(([k, v]) => `${k}=${v}`).join('; ');
    return new NextRequest(`${BASE}${path}`, { method, body: body ? JSON.stringify(body) : undefined,
      headers: { 'Content-Type': 'application/json', origin: BASE, 'x-real-ip': this.ip, ...(cookie ? { cookie } : {}), ...headers } });
  }
  async call(method: string, path: string, body?: Row, headers: Record<string, string> = {}) {
    const r = this.request(method, path, body, headers);
    const p = r.nextUrl.pathname;
    const res = p === '/api/rider/login' ? await loginPost(r)
      : p === '/api/rider/login/status' ? await statusPost(r)
        : p === '/api/rider/session' ? (method === 'GET' ? await sessionGet(r) : await sessionDelete(r))
          : await actionPost(r);
    this.setCookies = res.headers.getSetCookie();
    for (const c of res.cookies.getAll()) {
      if (!c.value || c.maxAge === 0) delete this.cookies[c.name];
      else this.cookies[c.name] = c.value;
    }
    return { status: res.status, body: await res.json() as Row };
  }
}

async function user(email?: string) {
  const id = randomUUID();
  await q('INSERT INTO auth.users (id, email, email_confirmed_at) VALUES ($1, $2, now())', [id, email ?? `${id}@slice-d.test`]);
  return { id, email: email ?? `${id}@slice-d.test` };
}
async function shop(name = 'Mama Put') {
  const owner = await user();
  const id = randomUUID();
  await q(`INSERT INTO public.profiles (id, first_name, last_name, email) VALUES ($1, 'Ada', 'Obi', $2) ON CONFLICT (id) DO NOTHING`, [owner.id, owner.email]);
  await q(`INSERT INTO public.businesses (id, name, slug, owner_id, country_code, address, city, neighborhood, phone, status, wa_method, subscription_tier, timezone, bot_code)
    VALUES ($1, $2, $3, $4, 'NG', '1 Test Road', 'T', 'T', '+2348011111111', 'active', 'transfer', 'growth', 'Africa/Lagos', $5)`,
  [id, name, `slice-d-${id}`, owner.id, `MD${id.slice(0, 6).toUpperCase()}`]);
  as(owner);
  const on = await json(await settingsPut(send('PUT', '/api/delivery/settings', { businessId: id, dispatchEnabled: true, prepMinutes: 0, leadMinutes: 10 })));
  expect(on.body).toEqual({ ok: true });
  return { id, owner, name };
}
/** The shop adds a rider (Invited); with join, the rider joins by RIDER JOIN <code> on the shop's number. */
async function rider(s: { id: string; owner: { id: string } }, join = true, digits = phone()) {
  as(s.owner);
  const r = await json(await ridersPost(send('POST', '/api/riders', { businessId: s.id, name: 'Tunde Bello', phone: `+${digits}` })));
  expect(r.status, JSON.stringify(r.body)).toBe(200);
  const code = String(r.body.inviteLink).split('/').pop()!;
  if (join) expect(await inbound(digits, `RIDER JOIN ${code}`, 'text', null, DEDICATED)).toBe(true);
  return { staffId: r.body.staffId as string, digits };
}
const openWindow = (digits: string, channel = CH) => q(`INSERT INTO public.whatsapp_inbound_receipts (channel_id, message_id, sender_phone, provider_timestamp)
  VALUES ($1, $2, $3, now() - interval '1 minute')`, [channel, `wamid.in.${randomUUID()}`, digits]);

/** Start → RIDER LOGIN on the shared number → the S-W54 prompt. */
async function startAndPrompt(b: Browser, digits: string) {
  const start = await b.call('POST', '/api/rider/login', { phone: `+${digits}` });
  expect(start.status, JSON.stringify(start.body)).toBe(200);
  m.sent = [];
  expect(await inbound(digits, `RIDER LOGIN ${start.body.code}`)).toBe(true);
  const prompt = sentTo(digits).find(x => x.via === 'platform_buttons' && x.msg.body === RIDER_WA.loginAsk(start.body.phrase));
  expect(prompt, JSON.stringify(sentTo(digits))).toBeTruthy();
  return { start: start.body, prompt: prompt! };
}
async function signIn(b: Browser, digits: string) {
  const { start, prompt } = await startAndPrompt(b, digits);
  expect(await inbound(digits, WEB_IDS.loginYes, 'button', prompt.id)).toBe(true);
  const st = await b.call('POST', '/api/rider/login/status');
  expect(st.body.state, JSON.stringify(st.body)).toBe('signed_in');
  return { start, prompt };
}
async function order(s: { id: string; owner: { id: string } }) {
  const id = randomUUID();
  const customer = phone();
  await q(`INSERT INTO public.orders (id, business_id, user_id, reference_code, status, total_amount, delivery_address, delivery_phone)
    VALUES ($1, $2, $3, $4, 'pending', 1000, '12 Road', $5)`, [id, s.id, s.owner.id, `OR-${id.slice(0, 8)}`, `+${customer}`]);
  await q(`INSERT INTO public.order_stock_applications (order_id, reservation_class) VALUES ($1, 'committed')`, [id]);
  await q(`INSERT INTO public.payments (business_id, order_id, amount, currency, status, gateway_reference, gateway)
    VALUES ($1, $2, 1000, 'NGN', 'success', $3, 'paystack')`, [s.id, id, `p-${randomUUID()}`]);
  await q(`UPDATE public.orders SET status = 'ready' WHERE id = $1`, [id]);
  return { orderId: id, ref: `OR-${id.slice(0, 8)}`, customer };
}

beforeAll(async () => {
  await q('ALTER TABLE auth.users ADD COLUMN IF NOT EXISTS email_confirmed_at timestamptz');
  await q(`DO $$ DECLARE t text; BEGIN
    FOREACH t IN ARRAY ARRAY['orders','order_items','order_stock_applications','payments','products','whatsapp_inbound_receipts','bot_sessions','profiles','messaging_opt_outs','blocked_phones','customer_suspensions','whatsapp_channels'] LOOP
      IF EXISTS (SELECT 1 FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace WHERE n.nspname = 'public' AND c.relname = t AND c.relacl IS NULL) THEN
        EXECUTE format('GRANT SELECT, INSERT, UPDATE, DELETE ON public.%I TO service_role', t);
      END IF;
    END LOOP; END $$`);
  await q(`INSERT INTO public.whatsapp_channels (id, business_id, channel_type, phone_number, is_active, connection_status, country_code, connection_method)
    VALUES ($1, NULL, 'shared', $2, false, 'active', 'NG', 'shared') ON CONFLICT (id) DO NOTHING`, [SH, SHARED_NUMBER]);
  // The shops' own number (dedicated, inactive so no resolver picks it): only for receipts (the 24-hour window).
  await q(`INSERT INTO public.whatsapp_channels (id, business_id, channel_type, phone_number, is_active, connection_status, country_code, connection_method)
    VALUES ($1, NULL, 'dedicated', '+2348098765499', false, 'active', 'NG', 'embedded_signup') ON CONFLICT (id) DO NOTHING`, [CH]);
  await setSwitch(true);
}, 60_000);
beforeEach(async () => { m.sent = []; as(null); await setSwitch(true); vi.restoreAllMocks(); });
afterAll(async () => { await pool.end(); });

describe('platform switch off', () => {
  it('every rider route and the platform link answer 404; nothing is written', async () => {
    await setSwitch(false);
    const b = new Browser();
    const [{ n: before }] = await q('SELECT count(*)::int AS n FROM public.rider_web_logins');
    expect((await b.call('POST', '/api/rider/login', { phone: `+${phone()}` })).status).toBe(404);
    expect((await b.call('POST', '/api/rider/login/status')).status).toBe(404);
    expect((await b.call('GET', '/api/rider/session')).status).toBe(404);
    expect((await b.call('POST', '/api/rider/action', { type: 'code', code: '1234', jobId: '99999999-9999-4999-8999-999999999999' })).status).toBe(404);
    expect((await b.call('DELETE', '/api/rider/session')).status).toBe(404);
    // The page itself is not found (review P3-C).
    await expect(RiderPage()).rejects.toThrow(/NEXT_HTTP_ERROR_FALLBACK;404|NEXT_NOT_FOUND/);
    const link = await platformLink(new NextRequest(`${BASE}/m/rider.login/NG/123456`), { params: Promise.resolve({ country: 'NG', code: '123456' }) });
    expect(link.status).toBe(404);
    // RIDER LOGIN is not the rider handler's while off: the bot answers it.
    expect(await inbound(phone(), 'RIDER LOGIN 123456')).toBe(false);
    const [{ n: after }] = await q('SELECT count(*)::int AS n FROM public.rider_web_logins');
    expect(after).toBe(before);
  });
});

describe('X6: the platform sign-in link', () => {
  const open = (country: string, code: string, query = '') =>
    platformLink(new NextRequest(`${BASE}/m/rider.login/${country}/${code}${query}`), { params: Promise.resolve({ country, code }) });
  it('opens Waaiio\'s shared number for the country, pre-filled RIDER LOGIN <code>; never a shop\'s number', async () => {
    const res = await open('NG', '123456');
    expect(res.status).toBe(302);
    expect(res.headers.get('location')).toBe(`https://wa.me/2348098765400?text=${encodeURIComponent('RIDER LOGIN 123456')}`);
    expect(res.headers.get('cache-control')).toContain('no-store');
  });
  it('refuses a bad code, a bad country, a country with no shared number, and query parameters', async () => {
    expect((await open('NG', '12345')).status).toBe(400);
    expect((await open('ng', '123456')).status).toBe(400);
    expect((await open('GH', '123456')).status).toBe(503);
    expect((await open('NG', '123456', '?text=x')).status).toBe(400);
  });
});

describe('sign-in (F53, F54, S23)', () => {
  it('reverse code with a Yes tap: prompt, session cookie, S-W53; no Supabase user', async () => {
    const s = await shop();
    const r = await rider(s);
    const [{ n: users }] = await q('SELECT count(*)::int AS n FROM auth.users');
    const b = new Browser();
    const start = await b.call('POST', '/api/rider/login', { phone: `+${r.digits}` });
    expect(start.status).toBe(200);
    expect(start.body).toMatchObject({ state: 'started', expiresInMinutes: 10 });
    expect(start.body.code).toMatch(/^\d{6}$/);
    expect(start.body.phrase).toMatch(/^[a-z]+ [a-z]+$/);
    expect(start.body.whatsappUrl).toBe(`https://waaiio.com/m/rider.login/NG/${start.body.code}`);
    expect(b.cookies[RIDER_LOGIN_COOKIE]).toMatch(/^[0-9a-f-]{36}\.[A-Za-z0-9_-]{43}$/);
    const loginCookie = b.setCookies.find(c => c.startsWith(`${RIDER_LOGIN_COOKIE}=`))!;
    expect(loginCookie).toMatch(/HttpOnly/i); expect(loginCookie).toMatch(/Secure/i); expect(loginCookie).toMatch(/SameSite=lax/i);
    // Only hashes are stored.
    const [row] = await q('SELECT code_hash, phrase, browser_hash, ip_hash FROM public.rider_web_logins WHERE rider_phone = $1', [r.digits]);
    expect(row.code_hash).not.toContain(start.body.code);
    expect(row.phrase).toBe(start.body.phrase);
    expect(row.ip_hash).not.toContain(b.ip);

    expect((await b.call('POST', '/api/rider/login/status')).body).toEqual({ state: 'waiting' });
    // RIDER LOGIN on the shared number only creates the prompt (as Waaiio, with the phrase).
    m.sent = [];
    expect(await inbound(r.digits, `RIDER LOGIN ${start.body.code}`)).toBe(true);
    const prompt = sentTo(r.digits).find(x => x.via === 'platform_buttons')!;
    expect(prompt.msg.body).toBe(RIDER_WA.loginAsk(start.body.phrase));
    expect(prompt.bound).toBeNull();
    expect(prompt.msg.buttons).toEqual([{ id: WEB_IDS.loginYes, title: 'Yes' }, { id: WEB_IDS.loginNo, title: 'No' }]);
    expect((await b.call('POST', '/api/rider/login/status')).body).toEqual({ state: 'waiting' });

    // Yes on that prompt → confirmed; the page then gets the session.
    m.sent = [];
    expect(await inbound(r.digits, WEB_IDS.loginYes, 'button', prompt.id)).toBe(true);
    expect(sentTo(r.digits).map(x => x.msg.text)).toEqual([RIDER_WA.loginConfirmed]);
    m.sent = [];
    const st = await b.call('POST', '/api/rider/login/status');
    expect(st.body).toEqual({ state: 'signed_in' });
    expect(b.cookies[RIDER_SESSION_COOKIE]).toMatch(/^[A-Za-z0-9_-]{43}$/);
    expect(b.cookies[RIDER_LOGIN_COOKIE]).toBeUndefined();
    const sessionCookie = b.setCookies.find(c => c.startsWith(`${RIDER_SESSION_COOKIE}=`))!;
    expect(sessionCookie).toMatch(/HttpOnly/i); expect(sessionCookie).toMatch(/Secure/i); expect(sessionCookie).toMatch(/SameSite=lax/i);
    expect(sessionCookie).toMatch(/Path=\//); expect(sessionCookie).toMatch(/Max-Age=43200/);
    expect(sessionCookie).not.toMatch(/Domain=/i);
    const [sess] = await q('SELECT token_hash, expires_at - created_at AS life FROM public.rider_web_sessions WHERE rider_phone = $1', [r.digits]);
    expect(sess.token_hash).not.toBe(b.cookies[RIDER_SESSION_COOKIE]);
    // S-W53 on WhatsApp, as Waaiio, with Sign out all devices.
    const notice = sentTo(r.digits).find(x => x.msg.body === RIDER_WA.webSignedIn)!;
    expect(notice.via).toBe('platform_buttons');
    expect(notice.msg.buttons).toEqual([{ id: WEB_IDS.signOutAll, title: 'Sign out all devices' }]);
    // The page.
    const page = await b.call('GET', '/api/rider/session');
    expect(page.status).toBe(200);
    expect(page.body).toMatchObject({ state: 'signed_in', last4: r.digits.slice(-4), invites: [], offers: [], jobs: [], delivered: [], moreDelivered: 0, maxJobs: 1 });
    expect(page.body.shops).toEqual([expect.objectContaining({ shop: 'Mama Put', status: 'off' })]);
    // No Supabase account was created.
    const [{ n: usersAfter }] = await q('SELECT count(*)::int AS n FROM auth.users');
    expect(usersAfter).toBe(users);
    // Single use: the same sign-in cannot give a second session.
    b.cookies[RIDER_LOGIN_COOKIE] = start.body && (await q('SELECT id FROM public.rider_web_logins WHERE rider_phone = $1', [r.digits]))[0].id + '.x'.padEnd(44, 'x');
    expect((await b.call('POST', '/api/rider/login/status')).body).toEqual({ state: 'expired' });
  });

  it('phishing: a login started elsewhere is not signed in by the victim\'s message; a wrong Yes does nothing', async () => {
    const s = await shop();
    const victim = await rider(s);
    const attacker = new Browser();
    const start = await attacker.call('POST', '/api/rider/login', { phone: `+${victim.digits}` });
    // The victim sends the pre-filled text: only a prompt, no session.
    expect(await inbound(victim.digits, `RIDER LOGIN ${start.body.code}`)).toBe(true);
    expect((await attacker.call('POST', '/api/rider/login/status')).body).toEqual({ state: 'waiting' });
    const prompt = sentTo(victim.digits).find(x => x.via === 'platform_buttons')!;
    // A Yes answering another message.
    m.sent = [];
    expect(await inbound(victim.digits, WEB_IDS.loginYes, 'button', 'wamid.not-the-prompt')).toBe(true);
    expect(sentTo(victim.digits).map(x => x.msg.text)).toEqual([RIDER_WA.loginExpired]);
    // A Yes on the right prompt from another number.
    expect(await inbound(phone(), WEB_IDS.loginYes, 'button', prompt.id)).toBe(true);
    // The pre-filled text typed again, and the Yes id typed as text.
    expect(await inbound(victim.digits, WEB_IDS.loginYes, 'text', prompt.id)).toBe(false);
    expect((await attacker.call('POST', '/api/rider/login/status')).body).toEqual({ state: 'waiting' });
    expect(attacker.cookies[RIDER_SESSION_COOKIE]).toBeUndefined();
    const [{ n }] = await q('SELECT count(*)::int AS n FROM public.rider_web_sessions WHERE rider_phone = $1', [victim.digits]);
    expect(n).toBe(0);
    // No on the prompt cancels it (S-W65 on the page); a later Yes does nothing.
    m.sent = [];
    expect(await inbound(victim.digits, WEB_IDS.loginNo, 'button', prompt.id)).toBe(true);
    expect(sentTo(victim.digits).map(x => x.msg.text)).toEqual([RIDER_WA.loginCancelled]);
    expect(await inbound(victim.digits, WEB_IDS.loginYes, 'button', prompt.id)).toBe(true);
    expect((await attacker.call('POST', '/api/rider/login/status')).body).toEqual({ state: 'cancelled' });
  });

  it('another browser cannot finish a confirmed sign-in; an expired code gets S-W54 expired; Yes on an expired prompt does nothing', async () => {
    const s = await shop();
    const r = await rider(s);
    const b = new Browser();
    const { prompt } = await startAndPrompt(b, r.digits);
    expect(await inbound(r.digits, WEB_IDS.loginYes, 'button', prompt.id)).toBe(true);
    const other = new Browser();
    other.cookies[RIDER_LOGIN_COOKIE] = `${b.cookies[RIDER_LOGIN_COOKIE].split('.')[0]}.${'A'.repeat(43)}`;
    expect((await other.call('POST', '/api/rider/login/status')).body).toEqual({ state: 'expired' });
    expect(other.cookies[RIDER_SESSION_COOKIE]).toBeUndefined();

    // Expiry: a code past its 10 minutes.
    const b2 = new Browser();
    const start2 = await b2.call('POST', '/api/rider/login', { phone: `+${r.digits}` });
    await q(`UPDATE public.rider_web_logins SET expires_at = now() - interval '1 second' WHERE rider_phone = $1 AND consumed_at IS NULL AND confirmed_at IS NULL`, [r.digits]);
    m.sent = [];
    expect(await inbound(r.digits, `RIDER LOGIN ${start2.body.code}`)).toBe(true);
    expect(sentTo(r.digits).map(x => x.msg.text)).toEqual([RIDER_WA.loginExpired]);
    expect((await b2.call('POST', '/api/rider/login/status')).body).toEqual({ state: 'expired' });

    // A prompt that expires before the Yes.
    const b3 = new Browser();
    const p3 = await startAndPrompt(b3, r.digits);
    await q(`UPDATE public.rider_web_logins SET expires_at = now() - interval '1 second' WHERE prompt_message_id = $1`, [p3.prompt.id]);
    m.sent = [];
    expect(await inbound(r.digits, WEB_IDS.loginYes, 'button', p3.prompt.id)).toBe(true);
    expect(sentTo(r.digits).map(x => x.msg.text)).toEqual([RIDER_WA.loginExpired]);
    expect((await b3.call('POST', '/api/rider/login/status')).body).toEqual({ state: 'expired' });
  });

  it('the same code sent again gets the prompt again (M611); only the newest prompt signs in', async () => {
    const s = await shop();
    const r = await rider(s);
    const b = new Browser();
    const { start, prompt } = await startAndPrompt(b, r.digits);
    m.sent = [];
    expect(await inbound(r.digits, `RIDER LOGIN ${start.code}`)).toBe(true);
    const again = sentTo(r.digits).find(x => x.via === 'platform_buttons' && x.msg.body === RIDER_WA.loginAsk(start.phrase));
    expect(again, JSON.stringify(m.sent)).toBeTruthy();
    expect(again!.id).not.toBe(prompt.id);
    const [row] = await q('SELECT prompt_message_id FROM public.rider_web_logins WHERE rider_phone = $1', [r.digits]);
    expect(row.prompt_message_id).toBe(again!.id);
    // The older prompt's Yes no longer confirms.
    m.sent = [];
    expect(await inbound(r.digits, WEB_IDS.loginYes, 'button', prompt.id)).toBe(true);
    expect(sentTo(r.digits).map(x => x.msg.text)).toEqual([RIDER_WA.loginExpired]);
    expect((await b.call('POST', '/api/rider/login/status')).body).toEqual({ state: 'waiting' });
    m.sent = [];
    expect(await inbound(r.digits, WEB_IDS.loginYes, 'button', again!.id)).toBe(true);
    expect(sentTo(r.digits).map(x => x.msg.text)).toEqual([RIDER_WA.loginConfirmed]);
    expect((await b.call('POST', '/api/rider/login/status')).body).toEqual({ state: 'signed_in' });
    // Once confirmed, a later prompt id is never stored.
    await q(`SELECT public.svc_rider_web_login_prompt_sent($1, 'wamid.late')`, [(await q('SELECT id FROM public.rider_web_logins WHERE rider_phone = $1', [r.digits]))[0].id]);
    expect((await q('SELECT prompt_message_id FROM public.rider_web_logins WHERE rider_phone = $1', [r.digits]))[0].prompt_message_id).toBe(again!.id);
  });

  it('an expired sign-in releases its code (M611); a live one keeps it', async () => {
    const hash = `h-${randomUUID()}`;
    const start = (digits: string) => db.rpc('svc_rider_web_login_start', { p_phone: digits, p_code_hash: hash, p_phrase: 'blue mango',
      p_browser_hash: `b-${randomUUID()}`, p_ip_hash: `i-${randomUUID()}` });
    const first = await start(phone());
    expect(first.error).toBeNull();
    // Live: the same code cannot be handed out twice (the route draws another).
    const clash = await start(phone());
    expect(clash.error?.code ?? String(clash.error?.message)).toMatch(/23505|duplicate/);
    // Expired and never finished: released at the next start with that code.
    await q(`UPDATE public.rider_web_logins SET expires_at = now() - interval '1 second' WHERE id = $1`, [first.data.login_id]);
    const second = await start(phone());
    expect(second.error).toBeNull();
    const rows = await q('SELECT id, consumed_at IS NOT NULL AS released FROM public.rider_web_logins WHERE code_hash = $1 ORDER BY created_at', [hash]);
    expect(rows).toEqual([{ id: first.data.login_id, released: true }, { id: second.data.login_id, released: false }]);
  });

  it('identical answers for a rider and a non-rider number until the Yes tap', async () => {
    const s = await shop();
    const r = await rider(s);
    const stranger = phone();
    const a = new Browser();
    const b = new Browser();
    const ra = await a.call('POST', '/api/rider/login', { phone: `+${r.digits}` });
    const rb = await b.call('POST', '/api/rider/login', { phone: `+${stranger}` });
    const shape = (x: Row) => ({ status: x.status, keys: Object.keys(x.body).sort(), state: x.body.state, minutes: x.body.expiresInMinutes });
    expect(shape(ra)).toEqual(shape(rb));
    expect((await a.call('POST', '/api/rider/login/status')).body).toEqual((await b.call('POST', '/api/rider/login/status')).body);
    // The WhatsApp prompt is the same too.
    m.sent = [];
    expect(await inbound(r.digits, `RIDER LOGIN ${ra.body.code}`)).toBe(true);
    expect(await inbound(stranger, `RIDER LOGIN ${rb.body.code}`)).toBe(true);
    expect(sentTo(r.digits)[0].msg.body).toBe(RIDER_WA.loginAsk(ra.body.phrase));
    expect(sentTo(stranger)[0].msg.body).toBe(RIDER_WA.loginAsk(rb.body.phrase));
    // After the stranger proves the number: no shops, no session.
    expect(await inbound(stranger, WEB_IDS.loginYes, 'button', sentTo(stranger)[0].id)).toBe(true);
    expect((await b.call('POST', '/api/rider/login/status')).body).toEqual({ state: 'no_links' });
    expect(b.cookies[RIDER_SESSION_COOKIE]).toBeUndefined();
    // A malformed number is refused the same way for everyone.
    expect(await a.call('POST', '/api/rider/login', { phone: '0801 234 5678' })).toEqual({ status: 400, body: { state: 'invalid_phone' } });
  });

  it('limits: 5 starts per number per hour, 20 per address per hour (S-W64)', async () => {
    const digits = phone();
    for (let i = 0; i < 5; i++) expect((await new Browser().call('POST', '/api/rider/login', { phone: `+${digits}` })).status).toBe(200);
    expect(await new Browser().call('POST', '/api/rider/login', { phone: `+${digits}` })).toEqual({ status: 429, body: { state: 'too_many' } });
    const one = new Browser();
    for (let i = 0; i < 20; i++) expect((await one.call('POST', '/api/rider/login', { phone: `+${phone()}` })).status).toBe(200);
    expect(await one.call('POST', '/api/rider/login', { phone: `+${phone()}` })).toEqual({ status: 429, body: { state: 'too_many' } });
  });

  it('RIDER LOGIN only on Waaiio\'s shared numbers: on a shop\'s own number the bot answers and the message is limited', async () => {
    const digits = phone();
    const b = new Browser();
    const start = await b.call('POST', '/api/rider/login', { phone: `+${digits}` });
    expect(await inbound(digits, `RIDER LOGIN ${start.body.code}`, 'text', null, DEDICATED)).toBe(false);
    expect(m.sent).toEqual([]);
    const [row] = await q('SELECT prompted_at FROM public.rider_web_logins WHERE rider_phone = $1', [digits]);
    expect(row.prompted_at).toBeNull();
    // The webhook pre-check (daily-limit exemption) agrees with the handler.
    expect(await isRiderDispatchInbound(db as never, digits, `RIDER LOGIN ${start.body.code}`, 'text', SH)).toBe(true);
    expect(await isRiderDispatchInbound(db as never, digits, `RIDER LOGIN ${start.body.code}`, 'text', randomUUID())).toBe(false);
    expect(await isRiderDispatchInbound(db as never, digits, 'RIDER LOGIN 12345', 'text', SH)).toBe(false);
  });
});

describe('CSRF and cookie separation (S23)', () => {
  it('a change without this site\'s Origin is refused', async () => {
    const b = new Browser();
    for (const origin of ['', 'https://evil.example']) {
      const headers = origin ? { origin } : { origin: '' };
      const r = b.request('POST', '/api/rider/login', { phone: `+${phone()}` }, headers);
      if (!origin) r.headers.delete('origin');
      expect((await loginPost(r)).status).toBe(403);
    }
  });

  it('shop routes ignore the rider cookie; rider routes ignore the Supabase sign-in', async () => {
    const s = await shop();
    const r = await rider(s);
    const b = new Browser();
    await signIn(b, r.digits);
    // A shop route with only the rider cookie: not signed in.
    as(null);
    const shopRes = await ridersGet(new NextRequest(`${BASE}/api/riders?businessId=${s.id}`, { headers: { cookie: `${RIDER_SESSION_COOKIE}=${b.cookies[RIDER_SESSION_COOKIE]}` } }));
    expect(shopRes.status).toBe(401);
    // A rider route with only a Supabase sign-in (the shop owner): not a rider.
    as(s.owner);
    const fresh = new Browser();
    expect(await fresh.call('GET', '/api/rider/session')).toEqual({ status: 401, body: { state: 'signed_out' } });
    expect((await fresh.call('POST', '/api/rider/action', { type: 'code', code: '1234', jobId: '99999999-9999-4999-8999-999999999999' })).status).toBe(401);
  });

  it('a business id from the page is refused', async () => {
    expect(parseAction({ type: 'on_duty', linkId: randomUUID(), businessId: randomUUID() })).toBeNull();
    expect(parseAction({ type: 'on_duty', businessId: randomUUID() })).toBeNull();
    expect(parseAction({ type: 'on_duty', linkId: randomUUID() })).not.toBeNull();
  });
});

describe('session end (F57)', () => {
  it('sign out ends this device; Sign out all devices (web or WhatsApp) ends every device', async () => {
    const s = await shop();
    const r = await rider(s);
    const a = new Browser(); const b = new Browser(); const c = new Browser();
    await signIn(a, r.digits); await signIn(b, r.digits); await signIn(c, r.digits);
    expect((await a.call('DELETE', '/api/rider/session')).body).toEqual({ state: 'signed_out' });
    expect(a.cookies[RIDER_SESSION_COOKIE]).toBeUndefined();
    expect((await b.call('GET', '/api/rider/session')).status).toBe(200);
    // WhatsApp S-W53 button.
    m.sent = [];
    expect(await inbound(r.digits, WEB_IDS.signOutAll, 'button', 'wamid.any')).toBe(true);
    expect(sentTo(r.digits).map(x => x.msg.text)).toEqual([RIDER_WA.webSignedOutAll]);
    expect(await b.call('GET', '/api/rider/session')).toEqual({ status: 401, body: { state: 'ended' } });
    expect(b.cookies[RIDER_SESSION_COOKIE]).toBeUndefined();
    expect((await c.call('GET', '/api/rider/session')).status).toBe(401);
    // Web Sign out all devices.
    const d = new Browser(); const e = new Browser();
    await signIn(d, r.digits); await signIn(e, r.digits);
    expect((await d.call('DELETE', '/api/rider/session?all=1')).body).toEqual({ state: 'signed_out' });
    expect((await e.call('GET', '/api/rider/session')).status).toBe(401);
  });

  it('ends after 12 hours, on suspension, and when the last link is removed; a block hides that shop at once', async () => {
    const s = await shop();
    const s2 = await shop('Bukka Hut');
    const r = await rider(s);
    const digits = r.digits;
    const r2 = await rider(s2, true, digits);
    const b = new Browser();
    await signIn(b, digits);
    expect((await b.call('GET', '/api/rider/session')).body.shops.map((x: Row) => x.shop).sort()).toEqual(['Bukka Hut', 'Mama Put']);
    // A block by Bukka Hut hides it from the page at once, and its actions are refused.
    await q(`INSERT INTO public.blocked_phones (business_id, phone) VALUES ($1, $2)`, [s2.id, `+${digits}`]);
    const page = await b.call('GET', '/api/rider/session');
    expect(page.body.shops.map((x: Row) => x.shop)).toEqual(['Mama Put']);
    expect((await b.call('POST', '/api/rider/action', { type: 'on_duty', linkId: r2.staffId })).body).toMatchObject({ ok: false, message: RIDER_WEB.closed });
    // The last link removed by its shop (Bukka Hut's is still there, so remove both).
    as(s.owner);
    expect((await json(await ridersPatch(send('PATCH', '/api/riders', { businessId: s.id, staffId: r.staffId, action: 'remove' })))).body.ok).toBe(true);
    expect((await b.call('GET', '/api/rider/session')).status).toBe(200);
    as(s2.owner);
    expect((await json(await ridersPatch(send('PATCH', '/api/riders', { businessId: s2.id, staffId: r2.staffId, action: 'remove' })))).body.ok).toBe(true);
    expect(await b.call('GET', '/api/rider/session')).toEqual({ status: 401, body: { state: 'ended' } });

    // 12 hours.
    const s3 = await shop();
    const r3 = await rider(s3);
    const c = new Browser();
    await signIn(c, r3.digits);
    await q(`UPDATE public.rider_web_sessions SET expires_at = now() - interval '1 second' WHERE rider_phone = $1`, [r3.digits]);
    expect((await c.call('GET', '/api/rider/session')).status).toBe(401);
    // Suspension by Waaiio.
    const d = new Browser();
    await signIn(d, r3.digits);
    await q(`INSERT INTO public.customer_suspensions (phone, reason, suspended_by) VALUES ($1, 'test', $2)`, [r3.digits, s3.owner.id]);
    expect((await d.call('GET', '/api/rider/session')).status).toBe(401);
    expect((await d.call('POST', '/api/rider/action', { type: 'code', code: '1234', jobId: '99999999-9999-4999-8999-999999999999' })).status).toBe(401);
  });
});

describe('block lists past one response page', () => {
  it('a shop with more than 1,000 block-list rows still hides itself from a rider it blocked', async () => {
    const s = await shop();
    const s2 = await shop('Bukka Hut');
    const r = await rider(s);
    await rider(s2, true, r.digits);
    const b = new Browser();
    await signIn(b, r.digits);
    // 1,200 other numbers first, then this rider's, on the shop's list.
    await q(`INSERT INTO public.blocked_phones (business_id, phone)
      SELECT $1, '+23470' || lpad(g::text, 8, '0') FROM generate_series(1, 1200) g`, [s2.id]);
    await q(`INSERT INTO public.blocked_phones (business_id, phone) VALUES ($1, $2)`, [s2.id, `+${r.digits}`]);
    // Like the hosted API: a read with no range answers at most 1,000 rows.
    const real = m.service as Row;
    const capped: Row = { ...real, from: (t: string) => {
      const builder = real.from(t) as Row;
      const then = builder.then.bind(builder);
      builder.then = (ok: unknown, bad: unknown) => { if (!builder.max) builder.max = ' LIMIT 1000'; return then(ok, bad); };
      return builder;
    } };
    m.service = capped;
    try {
      const page = await b.call('GET', '/api/rider/session');
      expect(page.body.shops.map((x: Row) => x.shop)).toEqual(['Mama Put']);
    } finally {
      m.service = real;
    }
  });
});

describe('the golden journey after slice D', () => {
  it('shop adds a rider → web sign-in → invite → On duty → offer → Accept → pickup code → hand-over → delivered', async () => {
    const s = await shop();
    const r = await rider(s, false); // Invited, not joined
    const b = new Browser();
    await signIn(b, r.digits);
    let page = await b.call('GET', '/api/rider/session');
    expect(page.body.invites).toEqual([{ inviteId: expect.any(String), shop: 'Mama Put' }]);
    expect(page.body.shops).toEqual([]);

    // Accept the invite on the web.
    let res = await b.call('POST', '/api/rider/action', { type: 'invite', inviteId: page.body.invites[0].inviteId, choice: 'accept' });
    expect(res.body).toMatchObject({ ok: true });
    page = await b.call('GET', '/api/rider/session');
    expect(page.body.invites).toEqual([]);
    const [shopRow] = page.body.shops;
    expect(shopRow).toMatchObject({ shop: 'Mama Put', status: 'off' });
    expect(shopRow.link).toMatch(/^https:\/\/(www\.)?waaiio\.com\/m\//);

    // F56: On duty from the web needs the rider's WhatsApp window with the shop's number (S-W47).
    res = await b.call('POST', '/api/rider/action', { type: 'on_duty', linkId: shopRow.linkId });
    expect(res.body).toEqual({ ok: false, message: RIDER_WEB.needWhatsApp('Mama Put', shopRow.link), link: shopRow.link });
    await openWindow(r.digits);
    res = await b.call('POST', '/api/rider/action', { type: 'on_duty', linkId: shopRow.linkId });
    expect(res.body).toMatchObject({ ok: true });
    page = await b.call('GET', '/api/rider/session');
    expect(page.body.shops[0].status).toBe('on');

    // An order goes to riders: the offer shows on the page (and goes to WhatsApp).
    const o = await order(s);
    await openWindow(o.customer);
    as(s.owner);
    const resend = await json(await orderPost(send('POST', `/api/delivery/orders/${o.orderId}`, { businessId: s.id, action: 'resend' }),
      { params: Promise.resolve({ orderId: o.orderId }) }));
    expect(resend.body.ok, JSON.stringify(resend.body)).toBe(true);
    await drain();
    page = await b.call('GET', '/api/rider/session');
    // Pickup is the shop's neighbourhood/city ('T' here). "12 Road" is one address part, which is never shown before
    // Accept, and this order has no zone, so there is no drop-off area (Owner 2026-12-10; reviewers A and B, #1344).
    expect(page.body.offers).toEqual([{ offerToken: expect.any(String), shop: 'Mama Put', pickupArea: 'T', dropoffArea: null, items: 0, pkg: null, ref: o.ref }]);
    expect(page.body.jobs).toEqual([]);
    expect(page.body.maxJobs).toBe(1);

    // Accept on the web: the job card with the pickup code (S-W75) and the customer's details.
    const token = page.body.offers[0].offerToken;
    res = await b.call('POST', '/api/rider/action', { type: 'job', offerToken: token, choice: 'accept' });
    expect(res.body).toMatchObject({ ok: true });
    const [jobRow] = await q('SELECT id, status, version FROM public.delivery_jobs WHERE order_id = $1', [o.orderId]);
    expect(jobRow.status).toBe('accepted');
    const [sec] = await q('SELECT pickup_code FROM public.delivery_job_secrets WHERE job_id = $1', [jobRow.id]);
    page = await b.call('GET', '/api/rider/session');
    expect(page.body.offers).toEqual([]);
    expect(page.body.jobs).toHaveLength(1);
    expect(page.body.jobs[0]).toMatchObject({ jobId: jobRow.id, shop: 'Mama Put', ref: o.ref, status: 'accepted', pickupCode: sec.pickup_code,
      customerPhone: `+${o.customer}`, dropoff: '12 Road', offerToken: token,
      dropoffMap: 'https://www.google.com/maps/search/?api=1&query=12%20Road', note: null, pkg: null, photo: null });
    // The same offer accepted again (a WhatsApp tap racing the web would get the same): one winner.
    res = await b.call('POST', '/api/rider/action', { type: 'job', offerToken: token, choice: 'accept' });
    expect(res.body).toEqual({ ok: false, message: RIDER_WEB.alreadyAccepted });

    // The shop hands over with the rider's pickup code.
    as(s.owner);
    const ho = await json(await handoverPost(send('POST', '/api/handover', { businessId: s.id, jobId: jobRow.id, riderStaffId: r.staffId,
      version: jobRow.version, code: sec.pickup_code })));
    expect(ho.body.ok, JSON.stringify(ho.body)).toBe(true);
    page = await b.call('GET', '/api/rider/session');
    expect(page.body.jobs[0]).toMatchObject({ status: 'picked_up', pickupCode: null });

    // Delivered → the code box; a wrong code (S-W49); the customer's code → delivered.
    res = await b.call('POST', '/api/rider/action', { type: 'job', offerToken: token, choice: 'delivered' });
    expect(res.body).toEqual({ ok: true, message: null, askCode: true });
    const [sec2] = await q('SELECT delivery_code FROM public.delivery_job_secrets WHERE job_id = $1', [jobRow.id]);
    const wrong = sec2.delivery_code === '0000' ? '1111' : '0000';
    // F16: the new page always names the job; a code without one is refused by the route (nothing counted).
    expect((await b.call('POST', '/api/rider/action', { type: 'code', code: wrong })).status).toBe(400);
    expect((await q('SELECT code_attempts FROM public.delivery_job_secrets WHERE job_id = $1', [jobRow.id]))[0].code_attempts).toBe(0);
    res = await b.call('POST', '/api/rider/action', { type: 'code', code: wrong, jobId: jobRow.id });
    expect(res.body).toEqual({ ok: false, message: RIDER_WEB.codeWrong(o.ref, 4) });
    m.sent = [];
    res = await b.call('POST', '/api/rider/action', { type: 'code', code: sec2.delivery_code, jobId: jobRow.id });
    expect(res.body).toMatchObject({ ok: true });
    const [done] = await q('SELECT j.status, o.status AS order_status FROM public.delivery_jobs j JOIN public.orders o ON o.id = j.order_id WHERE j.id = $1', [jobRow.id]);
    expect(done).toEqual({ status: 'delivered', order_status: 'delivered' });
    expect(sentTo(o.customer).some(x => x.msg.body === CUSTOMER_WA.delivered(o.ref, 'Mama Put') || x.msg.text === CUSTOMER_WA.delivered(o.ref, 'Mama Put'))).toBe(true);
    expect(sentTo(r.digits).some(x => x.msg.body === RIDER_WA.delivered(o.ref))).toBe(true);
    // F33: the customer's details are gone from the page once the job is closed.
    page = await b.call('GET', '/api/rider/session');
    expect(page.body.jobs).toEqual([]);
    expect(JSON.stringify(page.body)).not.toContain(o.customer);
    // Delivered today (F23): shop and order only.
    expect(page.body.delivered).toEqual([{ shop: 'Mama Put', ref: o.ref }]);
    expect(page.body.moreDelivered).toBe(0);
    // Jobs at once (F3): saved through the same function as WhatsApp, the last save wins.
    res = await b.call('POST', '/api/rider/action', { type: 'max_jobs', n: 4 });
    expect(res.body).toEqual({ ok: true, message: RIDER_WEB.maxJobsSaved(4) });
    res = await b.call('POST', '/api/rider/action', { type: 'max_jobs', n: 2 });
    expect(res.body).toEqual({ ok: true, message: RIDER_WEB.maxJobsSaved(2) });
    expect((await b.call('GET', '/api/rider/session')).body.maxJobs).toBe(2);
    for (const n of [0, 11, 2.5, '3']) expect((await b.call('POST', '/api/rider/action', { type: 'max_jobs', n })).status).toBe(400);

    // Leave from the web: the last link → the session ends.
    res = await b.call('POST', '/api/rider/action', { type: 'leave', linkId: shopRow.linkId });
    expect(res.body).toMatchObject({ ok: true });
    expect((await b.call('GET', '/api/rider/session')).status).toBe(401);
  });
});

describe('rider web hardening', () => {
  it('a failed session read answers 503 and keeps the cookie; only the database\'s "no session" ends it (B P2-1)', async () => {
    const s = await shop();
    const r = await rider(s);
    const b = new Browser();
    await signIn(b, r.digits);
    const cookie = b.cookies[RIDER_SESSION_COOKIE];
    expect(cookie).toBeTruthy();
    const real = m.service as Row;
    m.service = { ...real, rpc: (name: string, args: Row) => (name === 'svc_rider_web_session_get'
      ? Promise.resolve({ data: null, error: { message: 'connection reset', code: '08006' } }) : real.rpc(name, args)) };
    try {
      for (const [method, path, body] of [['GET', '/api/rider/session'], ['POST', '/api/rider/action', { type: 'code', code: '1234', jobId: '99999999-9999-4999-8999-999999999999' }],
        ['DELETE', '/api/rider/session']] as const) {
        const res = await b.call(method, path, body as Row | undefined);
        expect(res, `${method} ${path}`).toEqual({ status: 503, body: { error: 'unavailable' } });
        expect(b.setCookies.some(c => c.startsWith(`${RIDER_SESSION_COOKIE}=`)), `${method} ${path}`).toBe(false);
        expect(b.cookies[RIDER_SESSION_COOKIE]).toBe(cookie);
      }
    } finally {
      m.service = real;
    }
    // The session was never ended: the next read works.
    expect((await b.call('GET', '/api/rider/session')).body.state).toBe('signed_in');
    const [row] = await q('SELECT revoked_at FROM public.rider_web_sessions WHERE rider_phone = $1', [r.digits]);
    expect(row.revoked_at).toBeNull();
  });

  it('IDOR: rider A cannot use rider B\'s offer token, invite id or shop link id', async () => {
    // Rider B: joined at shop SB, on duty, with an offer; also invited (not joined) at shop SC.
    const sb = await shop('B Shop');
    const rb = await rider(sb);
    const bb = new Browser();
    await signIn(bb, rb.digits);
    await openWindow(rb.digits);
    const linkB = (await bb.call('GET', '/api/rider/session')).body.shops[0].linkId;
    expect((await bb.call('POST', '/api/rider/action', { type: 'on_duty', linkId: linkB })).body).toMatchObject({ ok: true });
    const o = await order(sb);
    await openWindow(o.customer);
    as(sb.owner);
    expect((await json(await orderPost(send('POST', `/api/delivery/orders/${o.orderId}`, { businessId: sb.id, action: 'resend' }),
      { params: Promise.resolve({ orderId: o.orderId }) }))).body.ok).toBe(true);
    await drain();
    const sc = await shop('C Shop');
    await rider(sc, false, rb.digits);
    const pageB = await bb.call('GET', '/api/rider/session');
    const tokenB = pageB.body.offers[0].offerToken;
    const inviteB = pageB.body.invites[0].inviteId;
    expect(tokenB).toBeTruthy();
    expect(inviteB).toBeTruthy();

    // Rider A, signed in at another shop, tries each of B's ids.
    const sa = await shop('A Shop');
    const ra = await rider(sa);
    const ba = new Browser();
    await signIn(ba, ra.digits);
    for (const choice of ['accept', 'decline'] as const) {
      expect((await ba.call('POST', '/api/rider/action', { type: 'job', offerToken: tokenB, choice })).body.ok).toBe(false);
    }
    expect((await ba.call('POST', '/api/rider/action', { type: 'invite', inviteId: inviteB, choice: 'accept' })).body)
      .toEqual({ ok: false, message: RIDER_WEB.inviteExpired });
    for (const type of ['on_duty', 'off_duty', 'leave'] as const) {
      expect((await ba.call('POST', '/api/rider/action', { type, linkId: linkB })).body).toEqual({ ok: false, message: RIDER_WEB.closed });
    }
    // B's offer, invite and link are as they were.
    const [offer] = await q('SELECT status FROM public.delivery_offers WHERE offer_token = $1', [tokenB]);
    expect(offer.status).toBe('offered');
    const [invite] = await q('SELECT used_at FROM public.rider_invites WHERE id = $1', [inviteB]);
    expect(invite.used_at).toBeNull();
    const [link] = await q('SELECT rider_status, rider_phone FROM public.business_staff WHERE id = $1', [linkB]);
    expect(link).toEqual({ rider_status: 'active', rider_phone: rb.digits });
    expect((await q('SELECT 1 FROM public.rider_shifts WHERE business_id = $1 AND rider_phone = $2 AND ended_at IS NULL', [sb.id, rb.digits])).length).toBe(1);
    expect((await q('SELECT 1 FROM public.rider_shifts WHERE rider_phone = $1', [ra.digits])).length).toBe(0);
  });

  it('an invite from a shop that blocks or lost the number is refused on the web, and hidden (F57)', async () => {
    const s = await shop();
    const r = await rider(s);
    const b = new Browser();
    await signIn(b, r.digits);
    for (const bar of ['blocked', 'opted_out'] as const) {
      const s2 = await shop(`Bar ${bar}`);
      await rider(s2, false, r.digits);
      const page = await b.call('GET', '/api/rider/session');
      const invite = page.body.invites.find((i: Row) => i.shop === `Bar ${bar}`);
      expect(invite, JSON.stringify(page.body.invites)).toBeTruthy();
      if (bar === 'blocked') await q(`INSERT INTO public.blocked_phones (business_id, phone) VALUES ($1, $2)`, [s2.id, `+${r.digits}`]);
      else await q(`INSERT INTO public.messaging_opt_outs (business_id, phone, channel) VALUES ($1, $2, 'whatsapp')`, [s2.id, `+${r.digits}`]);
      expect((await b.call('GET', '/api/rider/session')).body.invites.map((i: Row) => i.shop)).not.toContain(`Bar ${bar}`);
      expect((await b.call('POST', '/api/rider/action', { type: 'invite', inviteId: invite.inviteId, choice: 'accept' })).body)
        .toEqual({ ok: false, message: RIDER_WEB.inviteExpired });
      const [link] = await q('SELECT rider_status FROM public.business_staff WHERE business_id = $1 AND rider_phone = $2', [s2.id, r.digits]);
      expect(link.rider_status).toBe('invited');
    }
  });

  it('svc_rider_barred_shops: the database decides with dispatch\'s rule; clients cannot call it', async () => {
    const s = await shop();
    const r = await rider(s);
    const ok = await shop('Fine Shop');
    const call = async (ids: string[]) => (await db.rpc('svc_rider_barred_shops', { p_phone: r.digits, p_business_ids: ids })).data as string[];
    expect(await call([s.id, ok.id])).toEqual([]);
    await q(`UPDATE public.businesses SET metadata = jsonb_build_object('blocked_phones', jsonb_build_array($2::text)) WHERE id = $1`, [s.id, `+${r.digits}`]);
    expect(await call([s.id, ok.id])).toEqual([s.id]);
    expect(await call([])).toEqual([]);
    // Bad input is refused, never read as "none barred" (Codex P2): more than 200 ids, or a malformed number.
    const many = Array.from({ length: 201 }, () => randomUUID());
    expect((await db.rpc('svc_rider_barred_shops', { p_phone: r.digits, p_business_ids: many })).error?.code).toBe('22023');
    expect((await db.rpc('svc_rider_barred_shops', { p_phone: '0801', p_business_ids: [s.id] })).error?.code).toBe('22023');
    // The page sends at most 200 a call: 401 shops, the barred one last, still found.
    const calls: number[] = [];
    const counting = { ...db, rpc: (name: string, args: Row) => { calls.push((args.p_business_ids as string[]).length); return db.rpc(name, args); } };
    const barred = await barredShops(counting as never, r.digits, [...many, ...many.slice(0, 199).map(() => randomUUID()), ok.id, s.id]);
    expect([...barred]).toEqual([s.id]);
    expect(calls).toEqual([200, 200, 2]);
    // Final-state grants and attributes (DB-002): service_role only; the wrapper is INVOKER in public, the body
    // DEFINER in private with an empty search_path; the replaced M599 functions keep theirs.
    const grants = await q(`SELECT f, has_function_privilege('anon', f, 'EXECUTE') AS anon,
        has_function_privilege('authenticated', f, 'EXECUTE') AS authed, has_function_privilege('service_role', f, 'EXECUTE') AS svc,
        p.prosecdef AS definer, p.proconfig AS config
      FROM unnest(ARRAY['public.svc_rider_barred_shops(text, uuid[])', 'private.rider_barred_shops(text, uuid[])',
        'private.rider_web_login_start(text, text, text, text, text)', 'private.rider_web_login_prompt_sent(uuid, text)',
        'public.svc_rider_web_login_start(text, text, text, text, text)', 'public.svc_rider_web_login_prompt_sent(uuid, text)']) f
      JOIN pg_proc p ON p.oid = f::regprocedure ORDER BY f`);
    expect(grants).toEqual([
      { f: 'private.rider_barred_shops(text, uuid[])', anon: false, authed: false, svc: true, definer: true, config: ['search_path=""'] },
      { f: 'private.rider_web_login_prompt_sent(uuid, text)', anon: false, authed: false, svc: true, definer: true, config: ['search_path=""'] },
      { f: 'private.rider_web_login_start(text, text, text, text, text)', anon: false, authed: false, svc: true, definer: true, config: ['search_path=""'] },
      { f: 'public.svc_rider_barred_shops(text, uuid[])', anon: false, authed: false, svc: true, definer: false, config: ['search_path=public, pg_temp'] },
      { f: 'public.svc_rider_web_login_prompt_sent(uuid, text)', anon: false, authed: false, svc: true, definer: false, config: ['search_path=public, pg_temp'] },
      { f: 'public.svc_rider_web_login_start(text, text, text, text, text)', anon: false, authed: false, svc: true, definer: false, config: ['search_path=public, pg_temp'] },
    ]);
  });
});
