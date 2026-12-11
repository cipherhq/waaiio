/**
 * Own number S7c, the app side of a change of number on a real PostgreSQL with every migration applied (M596,
 * M569, M568): the change route (finish with the emailed code, cancel), the owner email, amendment 31 (a cancelled
 * or ended change is unlinked at Meta when nothing else uses that account, and its key erased), amendment 30 (the
 * proof message of a change back to a left number gets "has moved", and a STOP in the same delivery is recorded).
 * P3-3 (the broadcast counts) is tested in scheduled-broadcast-consent.test.ts.
 * The service client is a real service_role client on the database; only Meta (fetch) and the sender are stand-ins.
 * FAILS, never skips, without TEST_DATABASE_URL. Must not share a database.
 */
import { randomUUID } from 'crypto';
import pg from 'pg';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { wrap } from '@/lib/email/templates';
import { createPgSupabase } from './helpers/pg-supabase';

const URL_DB = process.env.TEST_DATABASE_URL;
if (!URL_DB) throw new Error('TEST_DATABASE_URL is required for the S7c change tests');

type Row = Record<string, any>;
const m = vi.hoisted(() => {
  process.env.TOKEN_ENCRYPTION_KEY = 'ef'.repeat(32);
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
      maybeSingle: async () => ({ data: (await m.query('SELECT id, name FROM businesses WHERE id = $1 AND owner_id = $2', [id, owner]))[0] ?? null, error: null }) }) }) }) }),
  }),
}));
vi.mock('@/lib/observability/report-failure', () => ({ reportFailure: (...a: unknown[]) => { m.failures.push(a); } }));

import { NextRequest } from 'next/server';
import { encryptToken } from '@/lib/encryption';
import { POST as changePost } from '@/app/api/whatsapp/own-number-change/route';
import { POST as codePost } from '@/app/api/whatsapp/own-number-code/route';
import { cleanUpOwnNumberAttempts } from '@/lib/channels/own-number-cleanup';
import { recordNumberChangeMessage } from '@/lib/channels/number-change-proof';
import { handleLeftNumberMessages } from '@/lib/channels/own-number-left-inbound';
import { AmbiguousSendError, WamidPersistenceError } from '@/lib/channels/attempt-recording';

const pool = new pg.Pool({ connectionString: URL_DB, max: 20 });
const q = async <T = Row>(sql: string, args: unknown[] = []) => (await pool.query(sql, args)).rows as T[];
const one = async <T = unknown>(sql: string, args: unknown[] = []) => Object.values((await q(sql, args))[0] ?? {})[0] as T;
const realService = Object.assign(createPgSupabase(pool), {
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
const newDigits = () => `23483${String(Date.now()).slice(-6)}${String(serial++).padStart(4, '0')}`.slice(0, 15);
type Shop = { id: string; owner: string; session: string; channel: string; waba: string; pid: string; digits: string; email: string };
type Change = { attempt: string; digits: string; pid: string; waba: string; key: string };

/** A shop that connected its own number, through the real functions. */
async function connectedShop(): Promise<Shop> {
  const owner = randomUUID(), email = `${owner}@test.example`, id = randomUUID(), digits = newDigits(), session = randomUUID();
  const waba = `waba-${id}`;
  await q('INSERT INTO auth.users (id, email) VALUES ($1, $2)', [owner, email]);
  await q('INSERT INTO auth.sessions (id, user_id) VALUES ($1, $2)', [session, owner]);
  await app(`SELECT own_number_notice_prove($1,$2,'code',gen_random_uuid())`, [owner, email]);
  await q(`INSERT INTO businesses (id, name, slug, owner_id, country_code, address, city, neighborhood, phone, status, wa_method, assigned_channel_id)
    VALUES ($1,'S7c shop',$2,$3,'NG','1 Test','T','T','+1','active','shared',$4)`, [id, `s7c-${id}`, owner, SHARED]);
  const attempt = await app<string>(`SELECT own_number_start_attempt($1,$2,$3,$4,$5,$6,now() + interval '60 days','enc:pin','Shop')`,
    [id, owner, `+${digits}`, `pid-${digits}`, waba, encryptToken(`EAAold-${id}`)]);
  await q(`UPDATE whatsapp_channel_candidates SET status = 'ready' WHERE id = $1`, [attempt]);
  const channel = (await app<Row>('SELECT own_number_connect($1,$2,$3)', [attempt, id, owner])).channel_id as string;
  return { id, owner, session, channel, waba, pid: `pid-${digits}`, digits, email };
}
/** A change started through the real function, as the callback stores it. `proved`: the message of M569 arrived. */
async function startChange(shop: Shop, o: { waba?: string; digits?: string; pid?: string; proved?: boolean } = {}): Promise<Change> {
  const digits = o.digits ?? newDigits(), pid = o.pid ?? `pid-${digits}`, waba = o.waba ?? `waba-new-${digits}`;
  const key = encryptToken(`EAAnew-${digits}`);
  const attempt = await app<string>('SELECT own_number_start_change($1,$2,$3,$4,$5,$6,now() + interval \'60 days\',$7,\'Shop\')',
    [shop.id, shop.owner, `+${digits}`, pid, waba, key, 'enc:newpin']);
  await q(`UPDATE whatsapp_channel_candidates SET status = 'validating' WHERE id = $1`, [attempt]);
  if (o.proved !== false) {
    await q('UPDATE own_number_attempts SET inbound_seen_at = clock_timestamp() WHERE attempt_id = $1', [attempt]);
    expect(await app('SELECT number_change_ready($1,$2,$3)', [attempt, shop.id, shop.owner])).toBe(true);
  }
  return { attempt, digits, pid, waba, key };
}
const signIn = (s: Shop, email = s.email) => { m.user = { id: s.owner, email }; m.session = s.session; };

const post = async (handler: (r: NextRequest) => Promise<Response>, path: string, body: unknown) => {
  const res = await handler(new NextRequest(`https://waaiio.test${path}`, { method: 'POST', body: JSON.stringify(body),
    headers: { 'content-type': 'application/json', origin: 'https://waaiio.test' } }));
  return { status: res.status, body: await res.json() as Row };
};
const change = (s: Shop, body: Row) => post(changePost, '/api/whatsapp/own-number-change', { business_id: s.id, ...body });
async function confirmedCode(s: Shop, target: string, action = 'change') {
  const sent = await post(codePost, '/api/whatsapp/own-number-code', { step: 'send', business_id: s.id, action, target_id: target });
  expect(sent.status).toBe(200);
  const code = /\b(\d{6})\b/.exec(m.mail.at(-1)!.html)![1];
  expect((await post(codePost, '/api/whatsapp/own-number-code', { step: 'confirm', business_id: s.id, step_up_id: sent.body.step_up_id, code })).status).toBe(200);
  m.mail = [];
  return sent.body.step_up_id as string;
}
const pointers = async (id: string) => (await q('SELECT wa_method, assigned_channel_id, whatsapp_channel_id FROM businesses WHERE id = $1', [id]))[0];
const attemptRow = async (id: string) => (await q(`SELECT status, failure_reason, meta_access_token, encrypted_registration_pin
  FROM whatsapp_channel_candidates WHERE id = $1`, [id]))[0];
const unlinks = () => meta.filter(c => c.method === 'DELETE').map(c => ({ path: c.path, auth: c.auth }));
const FILLER = 250;
const unlinkOf = (c: Change) => ({ path: `/v22.0/${c.waba}/subscribed_apps`, auth: `Bearer EAAnew-${c.digits}` });

let meta: { method: string; path: string; auth: string }[] = [];
let metaAnswer: () => Response = () => Response.json({ success: true });

beforeAll(async () => {
  await q('CREATE TABLE IF NOT EXISTS auth.sessions (id uuid PRIMARY KEY, user_id uuid NOT NULL)');
  // The CI replay database has no Supabase default privileges on tables older than the first catalog delta
  // (scripts/release-v3/catalog-oracle.mjs): give service_role the rights the app has on Supabase, on the
  // tables these handlers touch that have no grant at all (same pattern as own-number-s7-app-db).
  await q(`DO $$ DECLARE t text; BEGIN
    FOREACH t IN ARRAY ARRAY['messaging_opt_outs','business_broadcasts','admin_audit_logs'] LOOP
      IF EXISTS (SELECT 1 FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace WHERE n.nspname = 'public' AND c.relname = t AND c.relacl IS NULL) THEN
        EXECUTE format('GRANT SELECT, INSERT, UPDATE, DELETE ON public.%I TO service_role', t);
      END IF;
    END LOOP; END $$`);
  SHARED = await one<string>(`INSERT INTO whatsapp_channels (country_code, channel_type, provider, phone_number, phone_number_id, waba_id, connection_method, connection_status, is_active)
    VALUES ('NG','shared','meta_cloud',$1,$2,'waba-shared','shared','active',true) RETURNING id`, [newDigits(), `pid-shared-${randomUUID()}`]);
});
beforeEach(async () => {
  await q(`SELECT private.own_number_set_mode('everyone','test','test')`);
  vi.stubEnv('ENABLE_OWN_NUMBER_CONNECT', 'true');
  meta = []; m.failures = []; m.mail = []; m.user = null; m.service = realService;
  metaAnswer = () => Response.json({ success: true });
  vi.stubGlobal('fetch', async (url: string, init?: RequestInit) => {
    meta.push({ method: init?.method ?? 'GET', path: new URL(url).pathname, auth: String((init?.headers as Row)?.Authorization ?? '') });
    return metaAnswer();
  });
});
afterAll(async () => { vi.unstubAllGlobals(); vi.unstubAllEnvs(); await pool.end(); });

describe('finish a change with the emailed code', () => {
  it('changes to the proved number, retires the old one, emails the owner at both addresses, and the code works once', async () => {
    const shop = await connectedShop(), c = await startChange(shop);
    signIn(shop, `account-${shop.owner}@test.example`);
    const stepUp = await confirmedCode(shop, c.attempt);
    const out = await change(shop, { step: 'finish', attempt_id: c.attempt, step_up_id: stepUp });
    const now = await one<string>('SELECT id FROM whatsapp_channels WHERE business_id = $1 AND phone_number_id = $2', [shop.id, c.pid]);
    expect(out).toEqual({ status: 200, body: { ok: true, channel_id: now, number: `+${c.digits}` } });
    expect(await pointers(shop.id)).toEqual({ wa_method: 'transfer', assigned_channel_id: now, whatsapp_channel_id: now });
    expect(await one('SELECT reason FROM own_number_retirements WHERE channel_id = $1', [shop.channel])).toBe('own_number_change');
    expect(m.mail.map(x => x.to).sort()).toEqual([shop.email, `account-${shop.owner}@test.example`].sort());
    expect(m.mail[0].subject).toBe('Your shop now uses its own WhatsApp number');
    // E2: the shared layout around the same approved words.
    expect(m.mail[0].html).toBe(wrap(`<p>S7c shop now uses its own WhatsApp number, ending in ${c.digits.slice(-4)}.</p>`
      + '<p>If this was not you, change your Waaiio password now and contact Waaiio support.</p>'));
    expect(unlinks()).toEqual([]); // the new number is in use
    m.mail = [];
    expect(await change(shop, { step: 'finish', attempt_id: c.attempt, step_up_id: stepUp })).toMatchObject({ status: 409 });
    expect(m.mail).toEqual([]);
  });
  it('not proved yet: no code is sent for it, the change is refused, nothing changes and nobody is emailed', async () => {
    const shop = await connectedShop(), c = await startChange(shop, { proved: false });
    signIn(shop);
    expect((await post(codePost, '/api/whatsapp/own-number-code', { step: 'send', business_id: shop.id, action: 'change', target_id: c.attempt })).status).toBe(409);
    expect(await change(shop, { step: 'finish', attempt_id: c.attempt, step_up_id: randomUUID() }))
      .toMatchObject({ status: 409, body: { code: 'attempt_not_ready' } });
    expect(await pointers(shop.id)).toEqual({ wa_method: 'transfer', assigned_channel_id: shop.channel, whatsapp_channel_id: shop.channel });
    expect((await attemptRow(c.attempt)).status).toBe('validating');
    expect(m.mail).toEqual([]);
  });
  it('another owner, or this owner for another shop\'s change: refused and nothing changes', async () => {
    const shop = await connectedShop(), other = await connectedShop(), c = await startChange(shop);
    signIn(other);
    expect(await change(shop, { step: 'finish', attempt_id: c.attempt, step_up_id: randomUUID() })).toMatchObject({ status: 403, body: { code: 'not_owner' } });
    expect(await change(other, { step: 'finish', attempt_id: c.attempt, step_up_id: randomUUID() })).toMatchObject({ status: 409, body: { code: 'attempt_not_found' } });
    expect(await change(other, { step: 'cancel', attempt_id: c.attempt })).toEqual({ status: 200, body: { cancelled: false } });
    expect((await attemptRow(c.attempt)).status).toBe('ready');
    expect(await pointers(shop.id)).toMatchObject({ whatsapp_channel_id: shop.channel });
  });
  it('a code for something else, or none: refused and nothing changes', async () => {
    const shop = await connectedShop(), c = await startChange(shop);
    signIn(shop);
    const leaveCode = await confirmedCode(shop, shop.channel, 'leave');
    expect(await change(shop, { step: 'finish', attempt_id: c.attempt, step_up_id: leaveCode })).toMatchObject({ status: 400, body: { code: 'step_up_invalid' } });
    expect(await change(shop, { step: 'finish', attempt_id: c.attempt })).toMatchObject({ status: 400, body: { code: 'step_up_invalid' } });
    expect(await pointers(shop.id)).toMatchObject({ whatsapp_channel_id: shop.channel });
    expect(m.mail).toEqual([]);
  });
  it('an answer lost after the change: the new number in place means done, and the owner is emailed', async () => {
    const shop = await connectedShop(), c = await startChange(shop);
    signIn(shop);
    const stepUp = await confirmedCode(shop, c.attempt);
    m.service = { ...realService, rpc: async (name: string, args: Row) => {
      const out = await realService.rpc(name, args);
      return name === 'own_number_change' ? { data: null, error: { message: 'fetch failed' } } : out;
    } };
    const out = await change(shop, { step: 'finish', attempt_id: c.attempt, step_up_id: stepUp });
    expect(out).toMatchObject({ status: 200, body: { ok: true, number: `+${c.digits}` } });
    expect(m.mail).toHaveLength(1);
  });
  it('the environment switch turned off while a change waits: the confirmed code cannot finish it; cancel still works (Codex P2 on #1329)', async () => {
    const shop = await connectedShop(), c = await startChange(shop);
    signIn(shop);
    const stepUp = await confirmedCode(shop, c.attempt);
    vi.stubEnv('ENABLE_OWN_NUMBER_CONNECT', 'false');
    expect(await change(shop, { step: 'finish', attempt_id: c.attempt, step_up_id: stepUp }))
      .toMatchObject({ status: 503, body: { code: 'OWN_NUMBER_CONNECT_UNAVAILABLE' } });
    expect(await pointers(shop.id)).toEqual({ wa_method: 'transfer', assigned_channel_id: shop.channel, whatsapp_channel_id: shop.channel });
    expect(await one<number>('SELECT count(*)::int FROM own_number_step_ups WHERE id = $1 AND consumed_at IS NULL', [stepUp])).toBe(1);
    expect(m.mail).toEqual([]);
    // With the switch back on, the same code still finishes it.
    vi.stubEnv('ENABLE_OWN_NUMBER_CONNECT', 'true');
    expect(await change(shop, { step: 'finish', attempt_id: c.attempt, step_up_id: stepUp })).toMatchObject({ status: 200, body: { ok: true } });
    // Cancel is allowed with the switch off.
    const other = await connectedShop(), d = await startChange(other);
    signIn(other);
    vi.stubEnv('ENABLE_OWN_NUMBER_CONNECT', 'false');
    expect(await change(other, { step: 'cancel', attempt_id: d.attempt })).toEqual({ status: 200, body: { cancelled: true } });
  });
  it('a request from another site, or without a shop: refused', async () => {
    const shop = await connectedShop(), c = await startChange(shop);
    signIn(shop);
    const res = await changePost(new NextRequest('https://waaiio.test/api/whatsapp/own-number-change', { method: 'POST',
      body: JSON.stringify({ step: 'cancel', business_id: shop.id, attempt_id: c.attempt }), headers: { origin: 'https://evil.test' } }));
    expect(res.status).toBe(403);
    expect(await change(shop, { step: 'cancel', business_id: 'x', attempt_id: c.attempt })).toMatchObject({ status: 400 });
    expect((await attemptRow(c.attempt)).status).toBe('ready');
  });
});

describe('cancel a change (amendment 31)', () => {
  it('on a Meta account nothing else uses: the key is erased and Waaiio\'s app is unlinked with it, once', async () => {
    const shop = await connectedShop(), c = await startChange(shop, { proved: false });
    signIn(shop);
    expect(await change(shop, { step: 'cancel', attempt_id: c.attempt })).toEqual({ status: 200, body: { cancelled: true } });
    expect(await attemptRow(c.attempt)).toEqual({ status: 'failed', failure_reason: 'cancelled', meta_access_token: null, encrypted_registration_pin: null });
    expect(unlinks()).toEqual([unlinkOf(c)]);
    expect(await pointers(shop.id)).toMatchObject({ whatsapp_channel_id: shop.channel });
    meta = [];
    expect(await change(shop, { step: 'cancel', attempt_id: c.attempt })).toEqual({ status: 200, body: { cancelled: false } });
    expect(unlinks()).toEqual([]);
  });
  it('a PIN Meta may hold is kept', async () => {
    const shop = await connectedShop(), c = await startChange(shop, { proved: false });
    await q(`UPDATE whatsapp_channel_candidates SET provider_state = '{"registered": true}' WHERE id = $1`, [c.attempt]);
    signIn(shop);
    expect(await change(shop, { step: 'cancel', attempt_id: c.attempt })).toEqual({ status: 200, body: { cancelled: true } });
    expect(await attemptRow(c.attempt)).toMatchObject({ meta_access_token: null, encrypted_registration_pin: 'enc:newpin' });
  });
  it('on the Meta account of the number the shop uses: the key is erased, nothing is unlinked', async () => {
    const shop = await connectedShop(), c = await startChange(shop, { waba: shop.waba, proved: false });
    signIn(shop);
    expect(await change(shop, { step: 'cancel', attempt_id: c.attempt })).toEqual({ status: 200, body: { cancelled: true } });
    expect((await attemptRow(c.attempt)).meta_access_token).toBeNull();
    expect(unlinks()).toEqual([]);
  });
  it('on an account a left number still holds a key for (its 30 days): nothing is unlinked', async () => {
    const shop = await connectedShop(), left = await connectedShop();
    await q('UPDATE whatsapp_channels SET is_active = false WHERE id = $1', [left.channel]); // left, key kept
    const c = await startChange(shop, { waba: left.waba, proved: false });
    signIn(shop);
    expect(await change(shop, { step: 'cancel', attempt_id: c.attempt })).toEqual({ status: 200, body: { cancelled: true } });
    expect(unlinks()).toEqual([]);
  });
  it('Meta refusing the unlink is reported; the change is cancelled and its key erased anyway', async () => {
    const shop = await connectedShop(), c = await startChange(shop, { proved: false });
    metaAnswer = () => Response.json({ error: { message: 'no' } }, { status: 400 });
    signIn(shop);
    expect(await change(shop, { step: 'cancel', attempt_id: c.attempt })).toEqual({ status: 200, body: { cancelled: true } });
    expect((await attemptRow(c.attempt)).meta_access_token).toBeNull();
    expect(m.failures.map(f => (f[1] as Row).op)).toContain('own_number_change_unlink');
  });
  it('a change already made is not cancelled and nothing is unlinked', async () => {
    const shop = await connectedShop(), c = await startChange(shop);
    signIn(shop);
    const stepUp = await confirmedCode(shop, c.attempt);
    expect((await change(shop, { step: 'finish', attempt_id: c.attempt, step_up_id: stepUp })).status).toBe(200);
    meta = [];
    expect(await change(shop, { step: 'cancel', attempt_id: c.attempt })).toEqual({ status: 200, body: { cancelled: false } });
    expect(unlinks()).toEqual([]);
  });
});

describe('daily clean-up: a change that ended (amendment 31)', () => {
  it('its key is erased and Waaiio\'s app unlinked with it when nothing else uses the account', async () => {
    const shop = await connectedShop(), c = await startChange(shop, { proved: false });
    const kept = await connectedShop(), same = await startChange(kept, { waba: kept.waba, proved: false });
    for (const id of [c.attempt, same.attempt]) {
      await q(`UPDATE whatsapp_channel_candidates SET created_at = now() - interval '25 hours' WHERE id = $1`, [id]);
      await q(`UPDATE own_number_attempts SET expires_at = clock_timestamp() - interval '1 second' WHERE attempt_id = $1`, [id]);
    }
    const out = await cleanUpOwnNumberAttempts();
    expect(out).toMatchObject({ complete: true });
    expect(out.unlinked).toBeGreaterThanOrEqual(1);
    expect(await attemptRow(c.attempt)).toMatchObject({ status: 'failed', failure_reason: 'attempt_expired', meta_access_token: null });
    expect(await attemptRow(same.attempt)).toMatchObject({ status: 'failed', meta_access_token: null });
    expect(unlinks()).toContainEqual(unlinkOf(c));
    expect(unlinks().map(u => u.path)).not.toContain(`/v22.0/${kept.waba}/subscribed_apps`);
    meta = [];
    await cleanUpOwnNumberAttempts();
    expect(unlinks().map(u => u.path)).not.toContain(`/v22.0/${c.waba}/subscribed_apps`); // once
  });
  it('more failed changes holding a key than one read takes: every key erased, every one unlinked first (review A P3-3)', async () => {
    const shop = await connectedShop(), c = await startChange(shop, { proved: false });
    await q(`UPDATE whatsapp_channel_candidates SET status = 'failed', failure_reason = 'meta_unreadable' WHERE id = $1`, [c.attempt]);
    // FILLER more failed changes, each on its own Meta account that nothing else uses: each must be unlinked.
    await q(`WITH made AS (
        INSERT INTO whatsapp_channel_candidates SELECT (jsonb_populate_record(NULL::whatsapp_channel_candidates, to_jsonb(c)
          || jsonb_build_object('id', gen_random_uuid(), 'waba_id', 'waba-fill-' || n || '-' || $1::text))).*
        FROM whatsapp_channel_candidates c, generate_series(1, $2::int) n WHERE c.id = $1::uuid RETURNING id)
      INSERT INTO own_number_attempts SELECT (jsonb_populate_record(NULL::own_number_attempts, to_jsonb(a) || jsonb_build_object('attempt_id', made.id))).*
      FROM own_number_attempts a, made WHERE a.attempt_id = $1::uuid`, [c.attempt, FILLER]);
    meta = [];
    expect(await cleanUpOwnNumberAttempts()).toMatchObject({ complete: true });
    expect(unlinks()).toContainEqual(unlinkOf(c));
    expect(unlinks().filter(u => u.path.includes(`-${c.attempt}/`))).toHaveLength(FILLER);
    expect(await one(`SELECT count(*)::int FROM whatsapp_channel_candidates WHERE status = 'failed' AND connection_source = 'embedded_signup'
      AND meta_access_token IS NOT NULL`)).toBe(0);
  });
});

describe('webhook: the proof of a change back to a number the shop left (amendment 30)', () => {
  const now = () => String(Math.floor(Date.now() / 1000));
  const msg = (from: string, body: string) => ({ id: `wamid.s7c-${randomUUID()}`, from, type: 'text', timestamp: now(), text: { body } });
  it('the message proves the change, its sender gets "has moved", and a STOP in the same delivery is recorded', async () => {
    const shop = await connectedShop();
    await q('UPDATE businesses SET bot_code = $2 WHERE id = $1', [shop.id, 'S7CBACK']);
    // Change to B, then start changing back to A, the number just left (6.2: at once for the same shop).
    const b = await startChange(shop);
    signIn(shop);
    expect((await change(shop, { step: 'finish', attempt_id: b.attempt, step_up_id: await confirmedCode(shop, b.attempt) })).status).toBe(200);
    const back = await startChange(shop, { digits: shop.digits, pid: shop.pid, waba: shop.waba, proved: false });
    const prover = `23480${String(serial++).padStart(9, '0')}`, stopper = `23480${String(serial++).padStart(9, '0')}`;
    const sent: { to: string; text: string }[] = [];
    const resolver = { resolveByChannelIdForBusiness: async () =>
      ({ sender: { sendText: async (x: { to: string; text: string }) => { sent.push(x); return { success: true }; } } }) as never };
    const messages = [msg(prover, 'hello new number'), msg(stopper, 'STOP')];
    // As the webhook does for a number with no live channel (app/api/webhook/meta-cloud/route.ts).
    expect(await recordNumberChangeMessage(m.service as never, { wabaId: shop.waba, phoneNumberId: shop.pid, displayPhone: shop.digits, messages })).toBe(true);
    await handleLeftNumberMessages(m.service as never, resolver, shop.pid, messages);
    expect(await one('SELECT inbound_seen_at IS NOT NULL FROM own_number_attempts WHERE attempt_id = $1', [back.attempt])).toBe(true);
    expect(sent.map(x => x.to).sort()).toEqual([prover, stopper].sort());
    expect(sent.find(x => x.to === prover)!.text).toMatch(/^S7c shop has moved: https:\/\/[^ ]+\/m\/S7CBACK$/);
    expect(sent.find(x => x.to === stopper)!.text).toMatch(/^You have been unsubscribed from \*S7c shop\*/);
    expect(await q('SELECT resubscribed_at FROM messaging_opt_outs WHERE phone = $1 AND business_id = $2', [`+${stopper}`, shop.id]))
      .toEqual([{ resubscribed_at: null }]);
  });
});

describe('"has moved" slot counts only when Meta accepts the reply (S7a review P2-1, M600)', () => {
  /** A shop that left its own number, through the real functions. */
  async function leftShop() {
    const shop = await connectedShop();
    await q('UPDATE businesses SET bot_code = $2 WHERE id = $1', [shop.id, `S7C${serial++}`]);
    signIn(shop);
    const code = await confirmedCode(shop, shop.channel, 'leave');
    await app('SELECT own_number_leave($1,$2,$3,$4,$5)', [shop.id, shop.owner, shop.session, shop.channel, code]);
    return shop;
  }
  const customer = () => `23481${String(serial++).padStart(9, '0')}`;
  const msg = (from: string) => ({ id: `wamid.s7c-${randomUUID()}`, from, type: 'text', text: { body: 'hello' } });
  type Send = (x: { to: string; text: string }) => Promise<{ success?: boolean }>;
  const resolverWith = (send: Send | null, sent: string[]) => ({ resolveByChannelIdForBusiness: async () =>
    (send ? { sender: { sendText: async (x: { to: string; text: string }) => { sent.push(x.to); return send(x); } } } : null) as never });
  const ok: Send = async () => ({ success: true });

  it('accepted: the slot is kept, so a second message within 24 hours gets nothing', async () => {
    const shop = await leftShop(), who = customer(), sent: string[] = [];
    await handleLeftNumberMessages(m.service as never, resolverWith(ok, sent), shop.pid, [msg(who)]);
    await handleLeftNumberMessages(m.service as never, resolverWith(ok, sent), shop.pid, [msg(who)]);
    expect(sent).toEqual([who]);
  });
  it.each<[string, Send | null]>([
    ['no sender for the left number', null],
    ['Meta refuses (the sender throws)', async () => { throw new Error('(#131047) Re-engagement message'); }],
    ['the sender says it was not sent', async () => ({ success: false })],
  ])('%s: the slot is given back, and the next message gets the reply', async (_n, send) => {
    const shop = await leftShop(), who = customer(), sent: string[] = [];
    await handleLeftNumberMessages(m.service as never, resolverWith(send, sent), shop.pid, [msg(who)]);
    const retried: string[] = [];
    await handleLeftNumberMessages(m.service as never, resolverWith(ok, retried), shop.pid, [msg(who)]);
    expect(retried).toEqual([who]);
    await handleLeftNumberMessages(m.service as never, resolverWith(ok, retried), shop.pid, [msg(who)]);
    expect(retried).toEqual([who]); // then kept
  });  it.each<[string, Send]>([
    ['the answer was lost (AmbiguousSendError)', async () => { throw new AmbiguousSendError('socket hang up', randomUUID()); }],
    ['Meta accepted it and only our record failed (WamidPersistenceError)', async () => { throw new WamidPersistenceError(randomUUID(), 'wamid.x', 'db down'); }],
  ])('%s: Meta may have sent it, so the slot is kept (review A P2-1)', async (_n, send) => {
    const shop = await leftShop(), who = customer(), sent: string[] = [];
    await handleLeftNumberMessages(m.service as never, resolverWith(send, sent), shop.pid, [msg(who)]);
    expect(sent).toEqual([who]);
    const again: string[] = [];
    await handleLeftNumberMessages(m.service as never, resolverWith(ok, again), shop.pid, [msg(who)]);
    expect(again).toEqual([]);
  });
});
