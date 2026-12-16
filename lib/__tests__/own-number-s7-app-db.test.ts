/**
 * Own number S7 (M596), the app side on a real PostgreSQL with every migration applied: the daily job that
 * unlinks Waaiio's app and erases the key of a left number once its 30 days end, and cleans old limit counters;
 * and the webhook for a left number: STOP and START recorded for that shop, and while the receipt window is open,
 * one short answer from the left number itself (W10, W11). The sender is a stand-in; the database is real.
 * The service client is a real service_role client on the database; only Meta (fetch) is a stand-in.
 * FAILS, never skips, without TEST_DATABASE_URL. Must not share a database.
 */
import { randomUUID } from 'crypto';
import pg from 'pg';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { wrap } from '@/lib/email/templates';
import { createPgSupabase } from './helpers/pg-supabase';

const URL_DB = process.env.TEST_DATABASE_URL;
if (!URL_DB) throw new Error('TEST_DATABASE_URL is required for the S7 app tests');

type Row = Record<string, any>;
const m = vi.hoisted(() => {
  process.env.TOKEN_ENCRYPTION_KEY = 'cd'.repeat(32);
  return {
    service: null as unknown, failures: [] as unknown[][],
    user: null as null | { id: string; email: string }, session: '',
    mail: [] as { to: string; subject: string; html: string }[],
    query: null as unknown as (sql: string, args: unknown[]) => Promise<Record<string, unknown>[]>,
  };
});
vi.mock('@/lib/supabase/service', () => ({ createServiceClient: () => m.service }));
vi.mock('@/lib/email/client', () => ({
  sendEmail: async (mail: { to: string; subject: string; html: string }) => { m.mail.push(mail); return { success: true, id: `mail-${m.mail.length}` }; },
}));
// The signed-in browser client: who is signed in, and the owner check the routes make through RLS.
vi.mock('@/lib/supabase/server', () => ({
  createClient: async () => ({
    auth: {
      getUser: async () => ({ data: { user: m.user } }),
      getSession: async () => ({ data: { session: m.user ? { access_token: 'jwt' } : null } }),
    },
    from: () => ({ select: () => ({ eq: (_c: string, id: string) => ({ eq: (_o: string, owner: string) => ({
      maybeSingle: async () => ({ data: (await m.query('SELECT id FROM businesses WHERE id = $1 AND owner_id = $2', [id, owner]))[0] ?? null, error: null }) }) }) }) }),
  }),
}));
vi.mock('@/lib/observability/report-failure', () => ({ reportFailure: (...a: unknown[]) => { m.failures.push(a); } }));

import { eraseLeftNumberKeys } from '@/lib/channels/own-number-erase';
import { handleLeftNumberMessages } from '@/lib/channels/own-number-left-inbound';
import { encryptToken } from '@/lib/encryption';
import { NextRequest } from 'next/server';
import { GET as leaveGet, POST as leavePost } from '@/app/api/whatsapp/own-number-leave/route';
import { POST as codePost } from '@/app/api/whatsapp/own-number-code/route';

const pool = new pg.Pool({ connectionString: URL_DB, max: 20 });
const q = async <T = Row>(sql: string, args: unknown[] = []) => (await pool.query(sql, args)).rows as T[];
const one = async <T = unknown>(sql: string, args: unknown[] = []) => Object.values((await q(sql, args))[0] ?? {})[0] as T;
m.service = Object.assign(createPgSupabase(pool), {
  auth: { getClaims: async () => ({ data: { claims: { sub: m.user?.id, session_id: m.session } } }) },
});
m.query = (sql, args) => q(sql, args);
async function app<T>(sql: string, args: unknown[] = []): Promise<T> {
  const c = await pool.connect();
  try {
    await c.query('BEGIN'); await c.query('SET LOCAL ROLE service_role');
    const out = Object.values((await c.query(sql, args)).rows[0] ?? {})[0] as T;
    await c.query('COMMIT');
    return out;
  } catch (e) { await c.query('ROLLBACK'); throw e; } finally { c.release(); }
}

let serial = 0, SHARED = '';
const newDigits = () => `23482${String(Date.now()).slice(-6)}${String(serial++).padStart(4, '0')}`.slice(0, 15);
type Shop = { id: string; owner: string; session: string; channel: string; waba: string; key: string; pid: string; digits: string; email: string };

/** A shop that connected its own number, through the real functions. */
async function connectedShop(o: { waba?: string } = {}): Promise<Shop> {
  const owner = randomUUID(), email = `${owner}@test.example`, id = randomUUID(), digits = newDigits(), session = randomUUID();
  const waba = o.waba ?? `waba-${id}`, key = encryptToken(`EAAown-${id}`);
  await q('INSERT INTO auth.users (id, email) VALUES ($1, $2)', [owner, email]);
  await q('INSERT INTO auth.sessions (id, user_id) VALUES ($1, $2)', [session, owner]);
  await app(`SELECT own_number_notice_prove($1,$2,'code',gen_random_uuid())`, [owner, email]);
  await q(`INSERT INTO businesses (id, name, slug, owner_id, country_code, address, city, neighborhood, phone, status, wa_method, assigned_channel_id)
    VALUES ($1,'S7 shop',$2,$3,'NG','1 Test','T','T','+1','active','shared',$4)`, [id, `s7a-${id}`, owner, SHARED]);
  const attempt = await app<string>(`SELECT own_number_start_attempt($1,$2,$3,$4,$5,$6,now() + interval '60 days','enc:pin','Shop')`,
    [id, owner, `+${digits}`, `pid-${digits}`, waba, key]);
  await q(`UPDATE whatsapp_channel_candidates SET status = 'ready' WHERE id = $1`, [attempt]);
  const channel = (await app<Row>('SELECT own_number_connect($1,$2,$3)', [attempt, id, owner])).channel_id as string;
  return { id, owner, session, channel, waba, key, pid: `pid-${digits}`, digits, email };
}
/** A shop that connected its own number and left it, through the real functions. */
async function leftShop(o: { waba?: string } = {}): Promise<Shop> {
  const shop = await connectedShop(o);
  const { id, owner, session, channel } = shop;
  const stepUp = randomUUID();
  await app('SELECT own_number_step_up_start($1,$2,$3,$4,$5,$6,$7)', [stepUp, owner, session, id, 'leave', channel, 'ab'.repeat(32)]);
  await app('SELECT own_number_step_up_sent($1,$2)', [stepUp, owner]);
  await app('SELECT own_number_step_up_confirm($1,$2,$3,$4,$5,$6)', [stepUp, owner, session, id, 'ab'.repeat(32), 'ab'.repeat(16)]);
  await app('SELECT own_number_leave($1,$2,$3,$4,$5)', [id, owner, session, channel, stepUp]);
  return shop;
}
const ended = (s: Shop) => q(`UPDATE own_number_retirements SET usable_until = clock_timestamp() - interval '1 second' WHERE channel_id = $1`, [s.channel]);
const keyOf = (s: Shop) => one<string | null>('SELECT meta_access_token FROM whatsapp_channels WHERE id = $1', [s.channel]);

let meta: { method: string; path: string; auth: string }[] = [];
let metaAnswer: () => Response = () => Response.json({ success: true });

beforeAll(async () => {
  await q('CREATE TABLE IF NOT EXISTS auth.sessions (id uuid PRIMARY KEY, user_id uuid NOT NULL)');
  // The CI replay database has no Supabase default privileges on tables older than the first catalog delta
  // (scripts/release-v3/catalog-oracle.mjs): give service_role the rights the app has on Supabase, on the
  // tables these handlers touch that have no grant at all (same pattern as own-number-s6b-hold-routes-db).
  await q(`DO $$ DECLARE t text; BEGIN
    FOREACH t IN ARRAY ARRAY['messaging_opt_outs','business_broadcasts'] LOOP
      IF EXISTS (SELECT 1 FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace WHERE n.nspname = 'public' AND c.relname = t AND c.relacl IS NULL) THEN
        EXECUTE format('GRANT SELECT, INSERT, UPDATE, DELETE ON public.%I TO service_role', t);
      END IF;
    END LOOP; END $$`);
  SHARED = await one<string>(`INSERT INTO whatsapp_channels (country_code, channel_type, provider, phone_number, phone_number_id, waba_id, connection_method, connection_status, is_active)
    VALUES ('NG','shared','meta_cloud',$1,$2,'waba-shared','shared','active',true) RETURNING id`, [newDigits(), `pid-shared-${randomUUID()}`]);
});
beforeEach(async () => {
  await q(`SELECT private.own_number_set_mode('everyone','test','test')`);
  meta = []; m.failures = []; m.mail = []; m.user = null; metaAnswer = () => Response.json({ success: true });
  vi.stubGlobal('fetch', async (url: string, init?: RequestInit) => {
    meta.push({ method: init?.method ?? 'GET', path: new URL(url).pathname, auth: String((init?.headers as Row)?.Authorization ?? '') });
    return metaAnswer();
  });
});
afterAll(async () => { vi.unstubAllGlobals(); await pool.end(); });

describe('daily job: a left number whose 30 days ended', () => {
  it('unlinks Waaiio\'s app from the shop\'s Meta account with the shop\'s own key, then erases the key, once', async () => {
    const shop = await leftShop(), fresh = await leftShop();
    await ended(shop);
    const out = await eraseLeftNumberKeys();
    expect(out).toMatchObject({ complete: true });
    expect(out.erased).toBeGreaterThanOrEqual(1);
    expect(meta).toContainEqual({ method: 'DELETE', path: `/v22.0/${shop.waba}/subscribed_apps`, auth: `Bearer EAAown-${shop.id}` });
    expect(meta.map(c => c.path)).not.toContain(`/v22.0/${fresh.waba}/subscribed_apps`);
    expect(await keyOf(shop)).toBeNull();
    expect(await keyOf(fresh)).toBe(fresh.key); // still inside its 30 days
    expect(await app('SELECT svc_own_number_pass($1,$2)', [shop.channel, shop.id])).toBe('closed');
    meta = [];
    await eraseLeftNumberKeys();
    expect(meta.map(c => c.path)).not.toContain(`/v22.0/${shop.waba}/subscribed_apps`); // once
    expect(await one<number>(`SELECT count(*)::int FROM own_number_audit WHERE channel_id = $1 AND action = 'key_erased'`, [shop.channel])).toBe(1);
  });
  it('does not unlink a Meta account another number of Waaiio still uses, but still erases the key', async () => {
    const shop = await leftShop();
    const sibling = await leftShop({ waba: shop.waba }); // still inside its 30 days on the same Meta account
    await ended(shop);
    await eraseLeftNumberKeys();
    expect(meta.map(c => c.path)).not.toContain(`/v22.0/${shop.waba}/subscribed_apps`);
    expect(await keyOf(shop)).toBeNull();
    expect(await keyOf(sibling)).toBe(sibling.key);
  });
  it('Meta refusing the unlink is reported and the key is erased anyway', async () => {
    const shop = await leftShop();
    await ended(shop);
    metaAnswer = () => Response.json({ error: { message: 'no' } }, { status: 400 });
    await eraseLeftNumberKeys();
    expect(await keyOf(shop)).toBeNull();
    expect(m.failures.map(f => (f[1] as Row).op)).toContain('own_number_unlink');
  });
  it('a key changed after it was read is left alone and tried again the next day', async () => {
    const shop = await leftShop();
    await ended(shop);
    expect(await app('SELECT own_number_erase_key($1,$2)', [shop.channel, 'enc:not-the-key'])).toBe(false);
    expect(await keyOf(shop)).toBe(shop.key);
    await eraseLeftNumberKeys();
    expect(await keyOf(shop)).toBeNull();
  });
  it('removes limit counters untouched for 31 days', async () => {
    const old = `s7a-${randomUUID()}`, recent = `s7a-${randomUUID()}`;
    await q(`INSERT INTO own_number_counters (key, updated_at) VALUES ($1, clock_timestamp() - interval '40 days'), ($2, clock_timestamp())`, [old, recent]);
    const out = await eraseLeftNumberKeys();
    expect(out.counters).toBeGreaterThanOrEqual(1);
    expect((await q('SELECT key FROM own_number_counters WHERE key = ANY($1)', [[old, recent]])).map(r => r.key)).toEqual([recent]);
  });
  it('a read error is reported and nothing is erased', async () => {
    const shop = await leftShop();
    await ended(shop);
    const real = m.service as Row;
    m.service = { ...real, rpc: async () => ({ data: null, error: { message: 'unavailable' } }) };
    try {
      expect(await eraseLeftNumberKeys()).toMatchObject({ complete: false, erased: 0 });
    } finally { m.service = real; }
    expect(await keyOf(shop)).toBe(shop.key);
    expect(m.failures.map(f => (f[1] as Row).op)).toContain('own_number_erase_keys');
  });
});

describe('webhook: a customer messages a left number', () => {
  let n = 0;
  const msg = (from: string, body: string, type = 'text') => ({ id: `wamid.s7-${randomUUID()}-${n++}`, from, type, text: { body } });
  const optOuts = (phone: string, shop: string) =>
    q('SELECT business_id, resubscribed_at FROM messaging_opt_outs WHERE phone = $1 AND business_id = $2', [phone, shop]);
  const customer = () => `23480${String(serial++).padStart(9, '0')}`;
  let sent: { to: string; text: string; messageCategory?: string }[] = [];
  let calls: unknown[][] = [];
  const resolver = {
    resolveByChannelIdForBusiness: async (...a: unknown[]) => {
      calls.push(a);
      return { sender: { sendText: async (m: { to: string; text: string; messageCategory?: string }) => { sent.push(m); return { success: true }; } } } as never;
    },
  };
  const handle = (s: Shop | { pid: string }, messages: ReturnType<typeof msg>[]) => handleLeftNumberMessages(m.service as never, resolver, s.pid, messages);
  const named = async (s: Shop, botCode: string | null) => { await q('UPDATE businesses SET bot_code = $2 WHERE id = $1', [s.id, botCode]); };
  beforeEach(() => { sent = []; calls = []; });

  it('STOP is recorded for the shop that left the number and answered with today\'s text; START reopens it', async () => {
    const shop = await leftShop(), other = await leftShop(), who = customer();
    await handle(shop, [msg(who, ' STOP ')]);
    expect(await optOuts(`+${who}`, shop.id)).toEqual([{ business_id: shop.id, resubscribed_at: null }]);
    expect(await optOuts(`+${who}`, other.id)).toEqual([]); // never another shop
    expect(sent).toEqual([{ to: who, text: 'You have been unsubscribed from *S7 shop*. You will no longer receive their messages. Send START to resubscribe.', messageCategory: 'service' }]);
    expect(calls).toEqual([[shop.channel, shop.id, { allowRetired: true }]]); // the left number itself
    await handle(shop, [msg(who, 'start')]);
    expect((await optOuts(`+${who}`, shop.id))[0].resubscribed_at).not.toBeNull();
    expect(sent[1].text).toBe('You have been resubscribed. You will receive messages from this business again.');
    await handle(shop, [msg(who, 'START')]);
    expect(sent[2].text).toBe('You are already subscribed. No action needed.');
  });
  it('the same message sent twice by Meta is handled once', async () => {
    const shop = await leftShop(), who = customer(), once = msg(who, 'stop');
    await handle(shop, [once]);
    await handle(shop, [once]);
    expect(sent).toHaveLength(1);
  });
  it('any other message gets "{Shop} has moved: {link}" with the waaiio.com/m link, once per customer in 24 hours', async () => {
    const shop = await leftShop(), who = customer(), someone = customer();
    await named(shop, 'S7MOVED');
    await handle(shop, [msg(who, 'hello'), msg(who, 'are you there?'), msg(someone, 'hi')]);
    expect(sent.map(x => x.to)).toEqual([who, someone]);
    expect(sent[0].text).toMatch(/^S7 shop has moved: https:\/\/[^ ]+\/m\/S7MOVED$/);
    expect(sent[0].text).not.toMatch(/wa\.me/);
    expect(sent[0].messageCategory).toBe('service');
  });
  it('a blocked customer or one who opted out of this shop gets no "has moved" answer', async () => {
    const shop = await leftShop(), blocked = customer(), out = customer();
    await q(`INSERT INTO customer_suspensions (phone, reason, suspended_by) VALUES ($1, 'test', $2)`, [blocked, shop.owner]);
    await handle(shop, [msg(out, 'stop')]);
    sent = [];
    await handle(shop, [msg(blocked, 'hello'), msg(out, 'hello')]);
    expect(sent).toEqual([]);
    await handle(shop, [msg(blocked, 'stop')]);
    expect(await optOuts(`+${blocked}`, shop.id)).toHaveLength(1); // recorded, not answered
    expect(sent).toEqual([]);
  });
  it('once the window is closed: STOP still recorded, nothing sent; after the 30-day block, nothing at all', async () => {
    const shop = await leftShop(), who = customer();
    await ended(shop);
    await handle(shop, [msg(who, 'stop'), msg(who, 'hello')]);
    expect(await optOuts(`+${who}`, shop.id)).toHaveLength(1);
    expect(sent).toEqual([]);
    expect(calls).toEqual([]);
    const later = customer();
    await q(`UPDATE own_number_retirements SET quarantined_until = clock_timestamp() - interval '1 second' WHERE channel_id = $1`, [shop.channel]);
    await handle(shop, [msg(later, 'stop'), msg(later, 'hello')]);
    expect(await one<number>('SELECT count(*)::int FROM messaging_opt_outs WHERE phone = $1', [`+${later}`])).toBe(0);
    expect(sent).toEqual([]);
  });
  it('an unknown or active number is not a left number: nothing recorded or sent; a lookup error does not throw', async () => {
    const who = customer();
    await handle({ pid: `pid-unknown-${randomUUID()}` }, [msg(who, 'stop')]);
    await handle({ pid: await one<string>('SELECT phone_number_id FROM whatsapp_channels WHERE id = $1', [SHARED]) }, [msg(who, 'stop')]);
    const failing = { rpc: async () => ({ data: null, error: { message: 'unavailable' } }) };
    await expect(handleLeftNumberMessages(failing as never, resolver, 'pid-x', [msg(who, 'stop')])).resolves.toBeUndefined();
    expect(await one<number>('SELECT count(*)::int FROM messaging_opt_outs WHERE phone = $1', [`+${who}`])).toBe(0);
    expect(sent).toEqual([]);
  });
});

describe('leave route: the owner leaves with the emailed code', () => {
  const ORIGIN = 'https://waaiio.test';
  const signIn = (s: Shop, email = s.email) => { m.user = { id: s.owner, email }; m.session = s.session; };
  const json = async (res: Response | undefined) => {
    if (!res) throw new Error('the route gave no answer');
    return { status: res.status, body: await res.json() as Row };
  };
  const summary = (s: Shop) => leaveGet(new NextRequest(`${ORIGIN}/api/whatsapp/own-number-leave?business_id=${s.id}`)).then(json);
  const post = (path: string, fn: (r: NextRequest) => Promise<Response | undefined>, body: Row, origin: string | null = ORIGIN) =>
    fn(new NextRequest(`${ORIGIN}${path}`, { method: 'POST', body: JSON.stringify(body), headers: origin ? { origin } : {} })).then(json);
  const leave = (s: Shop, body: Row, origin?: string | null) => post('/api/whatsapp/own-number-leave', leavePost, { business_id: s.id, channel_id: s.channel, ...body }, origin);
  /** A confirmed code through the real code route; the code is read from the mocked email. */
  async function confirmedCode(s: Shop) {
    const sent = await post('/api/whatsapp/own-number-code', codePost, { step: 'send', business_id: s.id, action: 'leave', target_id: s.channel });
    expect(sent.status).toBe(200);
    const code = /\b(\d{6})\b/.exec(m.mail.at(-1)!.html)![1];
    expect((await post('/api/whatsapp/own-number-code', codePost, { step: 'confirm', business_id: s.id, step_up_id: sent.body.step_up_id, code })).status).toBe(200);
    m.mail = [];
    return sent.body.step_up_id as string;
  }
  const pointers = async (id: string) => (await q('SELECT wa_method, assigned_channel_id, whatsapp_channel_id FROM businesses WHERE id = $1', [id]))[0];

  it('shows what changes, leaves, tells the owner by email at both addresses, and the code works once', async () => {
    const shop = await connectedShop();
    await q(`INSERT INTO business_broadcasts (business_id, created_by, message, phones, recipient_count, status, scheduled_at)
      VALUES ($1, $2, 'Sale', ARRAY['+2348000000001','+2348000000002'], 2, 'scheduled', now() + interval '1 day')`, [shop.id, shop.owner]);
    signIn(shop, `account-${shop.owner}@test.example`);
    expect(await summary(shop)).toEqual({ status: 200, body: { channel_id: shop.channel, number: `+${shop.digits}`, recipients: 2, shared_available: true } });
    const stepUp = await confirmedCode(shop);
    expect(await leave(shop, { step_up_id: stepUp })).toEqual({ status: 200, body: { ok: true, transfers: 0, recipients: 2 } });
    expect(await pointers(shop.id)).toEqual({ wa_method: 'shared', assigned_channel_id: SHARED, whatsapp_channel_id: null });
    expect(m.mail.map(x => x.to).sort()).toEqual([shop.email, `account-${shop.owner}@test.example`].sort());
    expect(m.mail[0].subject).toBe('You stopped using your own WhatsApp number');
    // E2: the shared layout around the same approved words.
    expect(m.mail[0].html).toBe(wrap(`<p>S7 shop now uses Waaiio’s shared WhatsApp number instead of +${shop.digits}. `
      + `Receipts for payments already started will still be sent from +${shop.digits} for 30 days. If you didn’t do this, contact Waaiio support now.</p>`));
    expect(await leave(shop, { step_up_id: stepUp })).toMatchObject({ status: 409 }); // no longer this shop's number
    expect(await summary(shop)).toMatchObject({ status: 409 }); // nothing left to leave
  });
  it('counts bank transfers made before the leave (held 7 days)', async () => {
    const shop = await connectedShop();
    const booking = await one<string>(`INSERT INTO bookings (business_id, user_id, date, time, party_size, reference_code, guest_phone, status, total_amount)
      VALUES ($1, $2, '2026-12-20', '10:00', 1, $3, '+2348099990001', 'confirmed', 5000) RETURNING id`, [shop.id, shop.owner, `S7L-${randomUUID().slice(0, 8)}`]);
    await q(`INSERT INTO pending_transfers (business_id, booking_id, customer_phone, expected_amount, currency, reference_code, status, created_at, expires_at)
      VALUES ($1, $2, '+2348099990001', 5000, 'NGN', $3, 'pending', clock_timestamp(), clock_timestamp() + interval '1 day')`, [shop.id, booking, `S7L-${randomUUID().slice(0, 6)}`]);
    signIn(shop);
    expect((await leave(shop, { step_up_id: await confirmedCode(shop) })).body).toMatchObject({ ok: true, transfers: 1 });
  });
  it('another shop\'s owner cannot see or leave this shop\'s number, even with their own code', async () => {
    const shop = await connectedShop(), other = await connectedShop();
    signIn(other);
    const theirs = await confirmedCode(other);
    expect(await summary(shop)).toMatchObject({ status: 403, body: { code: 'not_owner' } });
    expect(await leave(shop, { step_up_id: theirs })).toMatchObject({ status: 403, body: { code: 'not_owner' } });
    // Their own shop id with this shop's number.
    expect((await post('/api/whatsapp/own-number-leave', leavePost, { business_id: other.id, channel_id: shop.channel, step_up_id: theirs })).status).not.toBe(200);
    expect(await pointers(shop.id)).toEqual({ wa_method: 'transfer', assigned_channel_id: shop.channel, whatsapp_channel_id: shop.channel });
    expect(await pointers(other.id)).toEqual({ wa_method: 'transfer', assigned_channel_id: other.channel, whatsapp_channel_id: other.channel });
    expect(m.mail).toEqual([]);
  });
  it('needs a signed-in owner, this site and a confirmed code', async () => {
    const shop = await connectedShop();
    expect(await leave(shop, { step_up_id: randomUUID() })).toMatchObject({ status: 401 });
    signIn(shop);
    expect(await leave(shop, { step_up_id: randomUUID() }, 'https://evil.example')).toMatchObject({ status: 403 });
    expect(await leave(shop, { step_up_id: 'not-a-code' })).toMatchObject({ status: 400, body: { code: 'step_up_invalid' } });
    expect(await leave(shop, { step_up_id: randomUUID() })).toMatchObject({ status: 400, body: { code: 'step_up_invalid' } });
    expect(await pointers(shop.id)).toMatchObject({ wa_method: 'transfer' });
  });
  it('no shared number for the country: the approved words, and nothing changes', async () => {
    const shop = await connectedShop();
    await q(`UPDATE businesses SET country_code = 'GB' WHERE id = $1`, [shop.id]);
    signIn(shop);
    expect((await summary(shop)).body).toMatchObject({ shared_available: false });
    const out = await leave(shop, { step_up_id: await confirmedCode(shop) });
    expect(out).toEqual({ status: 409, body: { code: 'no_shared_number', error: 'We can’t move you right now. Your number keeps working. Contact support.',
      message: 'We can’t move you right now. Your number keeps working. Contact support.' } });
    expect(await pointers(shop.id)).toEqual({ wa_method: 'transfer', assigned_channel_id: shop.channel, whatsapp_channel_id: shop.channel });
    expect(m.mail).toEqual([]);
  });
});
