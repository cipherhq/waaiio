/**
 * Own number S7b (M568): the emailed code before connecting again, changing or leaving a number. The real
 * functions and the real route on a real PostgreSQL with every migration applied. Only the session, the email
 * provider and the client's transport are stand-ins. auth.sessions is Supabase's; the replay has none, so a
 * minimal one is made here. FAILS, never skips, without TEST_DATABASE_URL. Must not share a database.
 */
import { createHash, randomUUID } from 'crypto';
import { readFileSync, readdirSync } from 'fs';
import pg from 'pg';
import { NextRequest } from 'next/server';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { wrap } from '@/lib/email/templates';

const URL = process.env.TEST_DATABASE_URL;
if (!URL) throw new Error('TEST_DATABASE_URL is required for the M568 tests');

type Row = Record<string, any>;
const m = vi.hoisted(() => ({
  user: null as null | { id: string; email: string },
  session: '',
  claims: null as null | Record<string, unknown>,
  mail: [] as { to: string; subject: string; html: string }[],
  mailResult: (): Record<string, unknown> => ({ success: true, id: 'mail-1' }),
  onRpc: (_name: string): { message: string } | null => null,
  logs: [] as unknown[][],
  service: null as unknown,
}));
vi.mock('@/lib/supabase/server', () => ({
  createClient: async () => ({
    auth: {
      getUser: async () => ({ data: { user: m.user } }),
      getSession: async () => ({ data: { session: m.user ? { access_token: 'jwt' } : null } }),
    },
    from: () => ({ select: () => ({ eq: (_c: string, id: string) => ({ eq: (_o: string, owner: string) => ({
      maybeSingle: async () => ({ data: (await q('SELECT id FROM businesses WHERE id = $1 AND owner_id = $2', [id, owner]))[0] ?? null, error: null }) }) }) }) }),
  }),
}));
vi.mock('@/lib/supabase/service', () => ({ createServiceClient: () => m.service }));
vi.mock('@/lib/email/client', () => ({
  sendEmail: async (mail: { to: string; subject: string; html: string }) => { m.mail.push(mail); return m.mailResult(); },
}));
vi.mock('@/lib/logger', () => { const log = (...a: unknown[]) => { m.logs.push(a); }; return { logger: { debug: log, info: log, warn: log, error: log } }; });

import { POST } from '@/app/api/whatsapp/own-number-code/route';
import { newOtpCode, otpCodeHash, generateOtpChallenge } from '@/lib/otp-challenge';

const ROLLBACK = readFileSync('docs/ops/568-own-number-step-up-rollback.sql', 'utf8').replace(/^(BEGIN|COMMIT);$/gm, '');
const DELTA = JSON.parse(readFileSync('supabase/catalog-deltas/568_own_number_step_up.json', 'utf8'));
const APP_FUNCTIONS = [
  'public.own_number_step_up_start(uuid,uuid,uuid,uuid,text,uuid,text)',
  'public.own_number_step_up_sent(uuid,uuid)',
  'public.own_number_step_up_confirm(uuid,uuid,uuid,uuid,text,text)',
];
const OWNER_FUNCTIONS = [
  'private.own_number_step_up_state(uuid,uuid,uuid,text,uuid)',
  'private.own_number_step_up_consume(uuid,uuid,uuid,uuid,text,uuid)',
];
const STATUSES = ['pending', 'suspended'] as const;
const SALT = 'ab'.repeat(16);
const ACTIONS = ['connect_again', 'change', 'leave'] as const;
type Action = (typeof ACTIONS)[number];

const pool = new pg.Pool({ connectionString: URL, max: 40 });
const q = async <T = Row>(sql: string, args: unknown[] = []) => (await pool.query(sql, args)).rows as T[];
const one = async <T = string>(sql: string, args: unknown[] = []) => Object.values((await q(sql, args))[0] ?? {})[0] as T;
async function tx<T>(fn: (c: pg.PoolClient) => Promise<T>, role?: string, commit = true): Promise<T> {
  const c = await pool.connect();
  try {
    await c.query('BEGIN');
    if (role) await c.query(`SET LOCAL ROLE ${role}`);
    const out = await fn(c);
    await c.query(commit ? 'COMMIT' : 'ROLLBACK');
    return out;
  } catch (e) { await c.query('ROLLBACK'); throw e; } finally { c.release(); }
}
const app = <T>(sql: string, args: unknown[]) => tx(async c => Object.values((await c.query(sql, args)).rows[0])[0] as T, 'service_role');
const refusal = async (p: Promise<unknown>) => { try { await p; return 'accepted'; } catch (e) { return (e as Error).message; } };

m.service = {
  rpc: async (name: string, args: Row = {}) => {
    const refused = m.onRpc(name);
    if (refused) return { data: null, error: refused };
    try {
      const keys = Object.keys(args);
      return { data: await app(`SELECT public.${name}(${keys.map((k, i) => `${k} => $${i + 1}`).join(',')})`, Object.values(args)), error: null };
    } catch (e) { return { data: null, error: { message: (e as Error).message, code: (e as { code?: string }).code } }; }
  },
  auth: { getClaims: async () => ({ data: { claims: m.claims ?? { sub: m.user?.id, session_id: m.session } } }) },
  from: (table: string) => ({
    insert: async (row: Row) => { await q(`INSERT INTO ${table} (${Object.keys(row).join(',')}) VALUES (${Object.keys(row).map((_, i) => `$${i + 1}`).join(',')})`, Object.values(row)); return { error: null }; },
  }),
};

let serial = 0, SHARED = '';
const newDigits = () => `23480${String(Date.now()).slice(-6)}${String(serial++).padStart(4, '0')}`.slice(0, 15);
type Shop = { id: string; owner: string; email: string; session: string; digits: string; pid: string; channel: string };
const signIn = (s: Shop) => { m.user = { id: s.owner, email: s.email }; m.session = s.session; m.claims = null; };
async function newSession(owner: string) {
  const id = randomUUID();
  await q('INSERT INTO auth.sessions (id, user_id) VALUES ($1, $2)', [id, owner]);
  return id;
}
async function makeOwner(proved = true) {
  const owner = randomUUID(), email = `${owner}@test.example`;
  await q('INSERT INTO auth.users (id, email) VALUES ($1, $2)', [owner, email]);
  if (proved) await prove(owner, email);
  return { owner, email };
}
const prove = (owner: string, email: string) => app<string>(`SELECT own_number_notice_prove($1,$2,'code',gen_random_uuid())`, [owner, email]);
async function makeShop(proved = true): Promise<Shop> {
  const { owner, email } = await makeOwner(proved);
  const id = randomUUID(), digits = newDigits();
  await q(`INSERT INTO businesses (id, name, slug, owner_id, country_code, address, city, neighborhood, phone, status, wa_method, assigned_channel_id)
    VALUES ($1,'Ada <b>Shop</b>',$2,$3,'NG','1 Test','T','T','+1','active','shared',$4)`, [id, `s7b-${id}`, owner, SHARED]);
  const shop = { id, owner, email, session: await newSession(owner), digits, pid: `pid-${digits}`, channel: '' };
  signIn(shop);
  return shop;
}
const makeChannel = (over: Row) => {
  const digits = newDigits();
  const row: Row = { country_code: 'NG', channel_type: 'dedicated', provider: 'meta_cloud', phone_number: digits, phone_number_id: `pid-${digits}`,
    waba_id: 'waba', connection_method: 'embedded_signup', meta_access_token: 'enc:old', ...over };
  return one(`INSERT INTO whatsapp_channels (${Object.keys(row).join(',')}) VALUES (${Object.keys(row).map((_, i) => `$${i + 1}`).join(',')}) RETURNING id`, Object.values(row));
};
/** A shop that connected its own number through the real functions. */
async function connected(): Promise<Shop> {
  const shop = await makeShop();
  const attempt = await app<string>(`SELECT own_number_start_attempt($1,$2,$3,$4,'waba','enc:key',now() + interval '60 days','enc:pin','Shop')`,
    [shop.id, shop.owner, `+${shop.digits}`, shop.pid]);
  await q(`UPDATE whatsapp_channel_candidates SET status = 'ready' WHERE id = $1`, [attempt]);
  shop.channel = (await app<Row>('SELECT own_number_connect($1,$2,$3)', [attempt, shop.id, shop.owner])).channel_id;
  return shop;
}
/** What the S7 retire step will do. */
async function left(shop: Shop, reason = 'own_number_leave') {
  await q(`INSERT INTO own_number_retirements (channel_id, business_id, reason, digits, phone_number_id) VALUES ($1,$2,$3,$4,$5)`, [shop.channel, shop.id, reason, shop.digits, shop.pid]);
  await q(`UPDATE whatsapp_channels SET is_active = false, phone_number = NULL WHERE id = $1`, [shop.channel]);
  await q(`UPDATE businesses SET wa_method = 'shared', assigned_channel_id = $2, whatsapp_channel_id = NULL WHERE id = $1`, [shop.id, SHARED]);
  return shop;
}
async function attemptOf(shop: Shop, kind: 'again' | 'change', over: Row = {}) {
  const digits = over.digits ?? newDigits();
  const id = await one(`INSERT INTO whatsapp_channel_candidates (business_id, connection_source, business_wa_method, phone_number, phone_number_normalized, phone_number_id,
    waba_id, country_code, status, meta_access_token) VALUES ($1,$4,'transfer',$2,$2,$3,'waba','NG',$5,'enc:k') RETURNING id`,
  [over.business ?? shop.id, digits, `pid-${digits}`, over.source ?? 'embedded_signup', over.status ?? 'ready']);
  await q(`INSERT INTO own_number_attempts (attempt_id, initiated_by, kind, expires_at) VALUES ($1,$2,$3,clock_timestamp() + $4::interval)`,
    [id, over.owner ?? shop.owner, kind, over.life ?? '1 hour']);
  return id;
}
/** A shop and target for which a code may be asked. */
async function ready(action: Action): Promise<{ shop: Shop; target: string }> {
  const shop = await connected();
  if (action === 'leave') return { shop, target: shop.channel };
  if (action === 'change') return { shop, target: await attemptOf(shop, 'change') };
  await left(shop);
  return { shop, target: await attemptOf(shop, 'again') };
}

const post = async (body: unknown, origin: string | null = 'https://waaiio.test') => {
  const res = await POST(new NextRequest('https://waaiio.test/api/whatsapp/own-number-code', { method: 'POST', body: JSON.stringify(body), headers: origin ? { origin } : {} }));
  return { status: res.status, body: await res.json() as Row };
};
const ask = (shop: Shop, action: string, target: string, over: Row = {}) => post({ step: 'send', business_id: shop.id, action, target_id: target, ...over });
const enter = (shop: Shop, id: string, code: string) => post({ step: 'confirm', business_id: shop.id, step_up_id: id, code });
const codeIn = (html: string) => /\b(\d{6})\b/.exec(html)![1];
const wrong = (code: string) => (code === '111111' ? '222222' : '111111');
async function sent(shop: Shop, action: Action, target: string) {
  const out = await ask(shop, action, target);
  expect(out).toEqual({ status: 200, body: { step_up_id: expect.any(String), email: `${shop.email[0]}***@test.example` } });
  return { id: out.body.step_up_id as string, code: codeIn(m.mail.at(-1)!.html) };
}
async function confirmed(action: Action) {
  const { shop, target } = await ready(action);
  const s = await sent(shop, action, target);
  expect(await enter(shop, s.id, s.code)).toEqual({ status: 200, body: { confirmed: true } });
  return { shop, target, action, ...s };
}
type Use = { id?: string; owner?: string; session?: string; shop?: string; action?: string; target?: string };
const CONSUME = 'SELECT private.own_number_step_up_consume($1,$2,$3,$4,$5,$6)';
const args = (c: Awaited<ReturnType<typeof confirmed>>, o: Use = {}) =>
  [o.id ?? c.id, o.owner ?? c.shop.owner, o.session ?? c.shop.session, o.shop ?? c.shop.id, o.action ?? c.action, o.target ?? c.target];
const use = (c: Awaited<ReturnType<typeof confirmed>>, o: Use = {}) => refusal(q(CONSUME, args(c, o)));
const rowOf = async (id: string) => (await q('SELECT * FROM own_number_step_ups WHERE id = $1', [id]))[0];
const WRONG = { status: 400, body: { code: 'step_up_invalid', error: 'That code is wrong or has expired. Check it or ask for a new one.', message: 'That code is wrong or has expired. Check it or ask for a new one.' } };
const SUPPORT = { status: 409, body: expect.objectContaining({ code: 'support_only', error: 'Please contact Waaiio support to do this.' }) };
/** The stored address moves to a new proved email the way it really does: proof, old told, 7 days, sync. */
async function moveAddress(shop: Shop) {
  const email = `new-${randomUUID()}@test.example`;
  await q('UPDATE auth.users SET email = $2 WHERE id = $1', [shop.owner, email]);
  expect(await prove(shop.owner, email)).toBe('pending');
  await app('SELECT own_number_notice_old_told($1,$2)', [shop.owner, email]);
  await q(`UPDATE own_number_notice_addresses SET old_told_at = old_told_at - interval '7 days' WHERE owner_id = $1`, [shop.owner]);
  expect((await app<Row>('SELECT own_number_notice_sync($1)', [shop.owner])).status).toBe('changed');
  return email;
}
/** Until another session waits for a lock. Not asked inside the open transaction: it would keep one answer. */
const waiting = async () => {
  for (let i = 0; i < 200; i++) {
    if (await one<number>(`SELECT count(*)::int FROM pg_stat_activity WHERE datname = current_database() AND wait_event_type = 'Lock'`)) return;
    await new Promise(f => setTimeout(f, 25));
  }
  throw new Error('the other session never waited');
};
async function racing(change: (c: pg.PoolClient) => Promise<unknown>, call: () => Promise<unknown>) {
  const c = await pool.connect();
  try {
    await c.query('BEGIN');
    await change(c);
    const result = call();
    await waiting();
    await c.query('COMMIT');
    return await result;
  } finally { await c.query('ROLLBACK'); c.release(); }
}

beforeAll(async () => {
  await q('CREATE TABLE IF NOT EXISTS auth.sessions (id uuid PRIMARY KEY, user_id uuid NOT NULL)');
  SHARED = await makeChannel({ channel_type: 'shared', connection_method: 'shared', business_id: null });
});
beforeEach(async () => {
  vi.stubEnv('ENABLE_OWN_NUMBER_CONNECT', 'true');
  m.mail = []; m.logs = []; m.mailResult = () => ({ success: true, id: 'mail-1' }); m.onRpc = () => null;
  await q(`SELECT private.own_number_set_mode('everyone','test','test')`);
});
afterAll(async () => { vi.unstubAllEnvs(); await pool.end(); });

describe('migration and rights', () => {
  it('the catalog delta adds only step-up objects and matches the file', () => {
    expect(DELTA.migration_sha256).toBe(createHash('sha256').update(readFileSync('supabase/migrations/568_own_number_step_up.sql')).digest('hex'));
    expect(DELTA.changes.length).toBeGreaterThan(0);
    for (const c of DELTA.changes) {
      expect(c.operation).toBe('add');
      expect(c.identity).toMatch(/^(table|column|constraint|index|function):(public|private)\.own_number_step_up/);
    }
  });
  it('RLS on, no policy, and no right for any app role', async () => {
    expect(await one<boolean>(`SELECT relrowsecurity FROM pg_class WHERE oid = 'own_number_step_ups'::regclass`)).toBe(true);
    expect(await one<number>(`SELECT count(*)::int FROM pg_policies WHERE tablename = 'own_number_step_ups'`)).toBe(0);
    for (const role of ['anon', 'authenticated', 'service_role']) {
      expect([role, await one<boolean>(`SELECT has_table_privilege($1, 'own_number_step_ups', 'SELECT, INSERT, UPDATE, DELETE, TRUNCATE, REFERENCES, TRIGGER')`, [role])]).toEqual([role, false]);
    }
  });
  it.each(APP_FUNCTIONS)('%s: definer, empty search_path, postgres, service_role only', async fn => {
    expect((await q('SELECT prosecdef, proconfig, proowner::regrole::text AS owner FROM pg_proc WHERE oid = $1::regprocedure', [fn]))[0])
      .toEqual({ prosecdef: true, proconfig: ['search_path=""'], owner: 'postgres' });
    for (const role of ['anon', 'authenticated', 'service_role']) {
      expect([role, await one<boolean>(`SELECT has_function_privilege($1, $2::regprocedure, 'EXECUTE')`, [role, fn])]).toEqual([role, role === 'service_role']);
    }
    expect(await one<boolean>('SELECT coalesce(bool_or(a.grantee = 0), false) FROM pg_proc p, aclexplode(p.proacl) a WHERE p.oid = $1::regprocedure', [fn])).toBe(false);
  });
  it.each(OWNER_FUNCTIONS)('%s: not definer, no app role', async fn => {
    expect((await q('SELECT prosecdef, proconfig FROM pg_proc WHERE oid = $1::regprocedure', [fn]))[0]).toEqual({ prosecdef: false, proconfig: ['search_path=""'] });
    for (const role of ['anon', 'authenticated', 'service_role']) {
      expect([role, await one<boolean>(`SELECT has_function_privilege($1, $2::regprocedure, 'EXECUTE')`, [role, fn])]).toEqual([role, false]);
    }
  });
  it('no function here uses digest() (DB-001), and none is restated (DB-002, DB-006)', () => {
    const sql = readFileSync('supabase/migrations/568_own_number_step_up.sql', 'utf8').replace(/--.*$/gm, '');
    expect(sql).not.toMatch(/digest\(|CREATE OR REPLACE|initialize_terminal_effects|finalize_payment_confirmation/);
  });
  it.each(['anon', 'authenticated'])('%s is really refused', async role => {
    const id = randomUUID();
    for (const sql of ['SELECT * FROM own_number_step_ups', `SELECT own_number_step_up_sent('${id}','${id}')`,
      `SELECT own_number_step_up_confirm('${id}','${id}','${id}','${id}','x','x')`, `SELECT own_number_step_up_start('${id}','${id}','${id}','${id}','leave','${id}','x')`]) {
      expect(await refusal(tx(c => c.query(sql), role))).toMatch(/permission denied/);
    }
  });
  it.each(['SELECT code_hash FROM own_number_step_ups', 'UPDATE own_number_step_ups SET verified_at = now()', 'DELETE FROM own_number_step_ups',
    `SELECT private.own_number_step_up_consume(gen_random_uuid(),gen_random_uuid(),gen_random_uuid(),gen_random_uuid(),'leave',gen_random_uuid())`,
  ])('service_role cannot: %s', async sql => {
    expect(await refusal(tx(c => c.query(sql), 'service_role'))).toMatch(/permission denied/);
  });
  it('the rollback file removes everything of this migration, and the M565 rollback still runs after it', async () => {
    await tx(async c => {
      await c.query(ROLLBACK);
      expect((await c.query(`SELECT (SELECT count(*) FROM pg_class WHERE relname LIKE 'own\\_number\\_step%') + (SELECT count(*) FROM pg_proc WHERE proname LIKE 'own\\_number\\_step%') AS n`)).rows[0].n).toBe('0');
      await c.query(`SELECT private.own_number_set_mode('off','test','rollback'); DELETE FROM own_number_audit; DELETE FROM own_number_retirements; DELETE FROM own_number_attempts`);
      await c.query(readFileSync('docs/ops/565-own-number-objects-rollback.sql', 'utf8').replace(/^(BEGIN|COMMIT);$/gm, ''));
    }, undefined, false);
  });
});

describe('sending the code', () => {
  it.each(ACTIONS)('%s: one email, to the stored address only, and nothing readable is kept', async action => {
    const { shop, target } = await ready(action);
    // The account email is another one now; the stored address stays.
    await q(`UPDATE auth.users SET email = 'other@test.example' WHERE id = $1`, [shop.owner]);
    m.user = { id: shop.owner, email: 'other@test.example' };
    const s = await sent(shop, action, target);
    expect(m.mail.map(x => x.to)).toEqual([shop.email]);
    expect(m.mail[0].subject).toBe('Your Waaiio code');
    const does = { leave: 'stop using your own WhatsApp number', change: 'change your own WhatsApp number', connect_again: 'connect your own WhatsApp number again' }[action];
    // E2: the shared layout around the same approved words.
    expect(m.mail[0].html).toBe(wrap(`<p>Enter this code in Waaiio to ${does} for Ada &lt;b&gt;Shop&lt;/b&gt;:</p>`
      + `<p style="font-size:28px;font-weight:bold;letter-spacing:6px">${s.code}</p>`
      + '<p>It works for 5 minutes. Waaiio will never ask you for it. If you did not ask for it, do not share it and change your Waaiio password.</p>'));
    const row = await rowOf(s.id);
    expect(row).toMatchObject({ owner_id: shop.owner, session_id: shop.session, business_id: shop.id, action, target_id: target, tries: 0, verified_at: null, consumed_at: null });
    expect(row.expires_at - row.created_at).toBeLessThanOrEqual(301_000);
    expect(row.code_hash).toBe(otpCodeHash('own-number-step-up', s.id, s.code));
    const kept = JSON.stringify([row, await q(`SELECT * FROM own_number_audit WHERE business_id = $1`, [shop.id]), m.logs]);
    expect(kept).not.toContain(s.code);
    expect(kept).not.toContain('@');
  });
  it('a pending new address gets nothing', async () => {
    const { shop, target } = await ready('leave');
    const email = `pending-${randomUUID()}@test.example`;
    await q('UPDATE auth.users SET email = $2 WHERE id = $1', [shop.owner, email]);
    expect(await prove(shop.owner, email)).toBe('pending');
    await sent(shop, 'leave', target);
    expect(m.mail.map(x => x.to)).toEqual([shop.email]);
  });
  it('an address in the request is ignored', async () => {
    const { shop, target } = await ready('leave');
    expect((await ask(shop, 'leave', target, { email: 'thief@test.example', to: 'thief@test.example', owner_id: randomUUID(), session_id: randomUUID() })).status).toBe(200);
    expect(m.mail.map(x => x.to)).toEqual([shop.email]);
  });
  it('another shop: nobody but its owner, by the route and by the database', async () => {
    const { shop, target } = await ready('leave');
    const other = await connected(); // signed in as this one
    expect(await ask(shop, 'leave', target)).toMatchObject({ status: 403, body: { code: 'not_owner' } });
    for (const owner of [other.owner, randomUUID()]) {
      expect(await refusal(app('SELECT own_number_step_up_start($1,$2,$3,$4,$5,$6,$7)', [randomUUID(), owner, other.session, shop.id, 'leave', target, 'a'.repeat(64)]))).toBe('own_number:not_owner');
    }
    expect(m.mail).toEqual([]);
  });
  it('another shop of the same owner: not with this target', async () => {
    const a = await ready('leave'), b = await connected();
    await q('UPDATE businesses SET owner_id = $2 WHERE id = $1', [b.id, a.shop.owner]);
    signIn(a.shop);
    expect((await ask(b, 'leave', a.target)).body.code).toBe('not_connected');
    expect(m.mail).toEqual([]);
  });
  it.each([
    ['not signed in', () => { m.user = null; }, 401],
    ['a token of someone else', () => { m.claims = { sub: randomUUID(), session_id: m.session }; }, 401],
    ['a token with no session', () => { m.claims = { sub: m.user!.id }; }, 401],
    ['a session that has ended', () => { m.session = randomUUID(); }, 401],
  ])('%s is refused', async (_n, change, status) => {
    const { shop, target } = await ready('leave');
    change();
    expect(await ask(shop, 'leave', target)).toEqual({ status, body: { code: 'session_ended', error: 'Something went wrong. Please try again.', message: 'Something went wrong. Please try again.' } });
    expect(m.mail).toEqual([]);
  });
  it('a session of another user is refused', async () => {
    const { shop, target } = await ready('leave');
    m.session = await newSession((await makeOwner()).owner);
    expect(await ask(shop, 'leave', target)).toMatchObject({ status: 401, body: { code: 'session_ended' } });
  });
  it.each([
    ['an unknown action', { action: 'refresh' }], ['an inherited name', { action: 'toString' }], ['no action', { action: undefined }], ['a bad target', { target_id: "x' OR 1=1" }], ['no target', { target_id: null }],
    ['a bad shop', { business_id: 'x' }], ['an unknown step', { step: 'use' }],
  ])('%s is a bad request', async (_n, over) => {
    const { shop, target } = await ready('leave');
    expect((await ask(shop, 'leave', target, over)).status).toBe(400);
    expect(m.mail).toEqual([]);
  });
  it('another site is refused', async () => {
    const { shop, target } = await ready('leave');
    expect((await post({ step: 'send', business_id: shop.id, action: 'leave', target_id: target }, 'https://evil.test')).status).toBe(403);
    expect(m.mail).toEqual([]);
  });
  it('the database refuses an unknown action, no target and a hash that is not one', async () => {
    const { shop, target } = await ready('leave');
    const start = (action: string | null, t: string | null, hash: string | null) =>
      refusal(app('SELECT own_number_step_up_start($1,$2,$3,$4,$5,$6,$7)', [randomUUID(), shop.owner, shop.session, shop.id, action, t, hash]));
    expect(await start('refresh', target, 'a'.repeat(64))).toBe('own_number:step_up_invalid');
    expect(await start(null, target, 'a'.repeat(64))).toBe('own_number:step_up_invalid');
    expect(await start('leave', null, 'a'.repeat(64))).toBe('own_number:step_up_invalid');
    expect(await start('leave', target, '123456')).toMatch(/code_hash/);
    expect(await start('leave', target, null)).toMatch(/null value/);
  });
  it.each([
    ['refused', () => ({ success: false, error: 'x' })], ['accepted without an id', () => ({ success: true, dev: true })],
    ['thrown', () => { throw new Error('provider 550 other@test.example'); }],
  ])('an email that is %s leaves no usable code', async (_n, result) => {
    const { shop, target } = await ready('leave');
    m.mailResult = result as () => Row;
    const out = await ask(shop, 'leave', target);
    expect(out).toMatchObject({ status: 503, body: { code: 'code_not_sent', error: 'We couldn’t send the code. Please try again.' } });
    const code = codeIn(m.mail[0].html), id = await one('SELECT id FROM own_number_step_ups WHERE business_id = $1', [shop.id]);
    expect(JSON.stringify([out, m.logs])).not.toContain(code);
    expect(JSON.stringify([out, m.logs])).not.toContain('@');
    expect(await enter(shop, id, code)).toEqual(WRONG);
    expect((await rowOf(id)).tries).toBe(0);
  });
  it('a lost answer after the email leaves no usable code', async () => {
    const { shop, target } = await ready('leave');
    m.onRpc = name => (name === 'own_number_step_up_sent' ? { message: 'lost' } : null);
    expect((await ask(shop, 'leave', target)).body.code).toBe('code_not_sent');
    m.onRpc = () => null;
    expect(await enter(shop, await one('SELECT id FROM own_number_step_ups WHERE business_id = $1', [shop.id]), codeIn(m.mail[0].html))).toEqual(WRONG);
  });
  it.each(['own_number_take', 'own_number_step_up_start'])('a failing %s sends nothing and says nothing', async name => {
    const { shop, target } = await ready('leave');
    m.onRpc = n => (n === name ? { message: 'secret database text' } : null);
    const out = await ask(shop, 'leave', target);
    expect(out.status).toBe(503);
    expect(JSON.stringify([out, m.logs])).not.toContain('secret');
    expect(m.mail).toEqual([]);
  });
  it('sent counts only once, only for its owner, and not after it ended', async () => {
    const { shop, target } = await ready('leave');
    const id = randomUUID(), call = (owner = shop.owner) => app<boolean>('SELECT own_number_step_up_sent($1,$2)', [id, owner]);
    await app('SELECT own_number_step_up_start($1,$2,$3,$4,$5,$6,$7)', [id, shop.owner, shop.session, shop.id, 'leave', target, 'a'.repeat(64)]);
    expect(await call(randomUUID())).toBe(false);
    await q(`UPDATE own_number_step_ups SET expires_at = clock_timestamp() WHERE id = $1`, [id]);
    expect(await call()).toBe(false);
    await q(`UPDATE own_number_step_ups SET expires_at = created_at + interval '5 minutes' WHERE id = $1`, [id]);
    expect(await call()).toBe(true);
    expect(await call()).toBe(false);
    expect((await rowOf(id)).sent_at).not.toBeNull();
  });
  it('at most 3 in 10 minutes, also at once, and only that owner is held', async () => {
    const { shop, target } = await ready('leave');
    const out = await Promise.all(Array.from({ length: 8 }, () => ask(shop, 'leave', target)));
    expect(out.filter(o => o.status === 200).length).toBeLessThanOrEqual(3);
    expect(m.mail).toHaveLength(3);
    expect(out.filter(o => o.body.code === 'too_many_tries')).toHaveLength(5);
    const other = await ready('leave');
    await sent(other.shop, 'leave', other.target);
  });
  it('at most 10 a day', async () => {
    const { shop, target } = await ready('leave');
    await q(`INSERT INTO own_number_counters (key, hits) VALUES ($1, (SELECT array_agg(clock_timestamp() - interval '1 hour') FROM generate_series(1,10)))`, [`own_number:step_up:send:1d:${shop.owner}`]);
    expect(await ask(shop, 'leave', target)).toMatchObject({ status: 429, body: { code: 'too_many_tries' } });
    expect(m.mail).toEqual([]);
  });
  it('two sends at once: the one accepted first does not stop the other from being accepted', async () => {
    const { shop, target } = await ready('leave');
    const ids = [randomUUID(), randomUUID()];
    for (const id of ids) await app('SELECT own_number_step_up_start($1,$2,$3,$4,$5,$6,$7)', [id, shop.owner, shop.session, shop.id, 'leave', target, 'a'.repeat(64)]);
    for (const id of ids) expect(await app('SELECT own_number_step_up_sent($1,$2)', [id, shop.owner])).toBe(true);
    const confirm = (id: string) => app('SELECT own_number_step_up_confirm($1,$2,$3,$4,$5,$6)', [id, shop.owner, shop.session, shop.id, 'a'.repeat(64), SALT]);
    expect([await confirm(ids[0]), await confirm(ids[1])]).toEqual([false, true]);
  });
  it('old rows of the owner are removed by the next one', async () => {
    const { shop, target } = await ready('leave');
    const s = await sent(shop, 'leave', target);
    await q(`UPDATE own_number_step_ups SET created_at = created_at - interval '2 days', expires_at = expires_at - interval '2 days' WHERE id = $1`, [s.id]);
    await sent(shop, 'leave', target);
    expect(await rowOf(s.id)).toBeUndefined();
  });
});

describe('who may ask', () => {
  it.each(ACTIONS)('%s: no stored address is support only, at send and at use', async action => {
    const c = await confirmed(action);
    await q('DELETE FROM own_number_notice_addresses WHERE owner_id = $1', [c.shop.owner]);
    expect(await use(c)).toBe('own_number:support_only');
    expect(await ask(c.shop, action, c.target)).toEqual(SUPPORT);
    expect(m.mail).toHaveLength(1);
  });
  it.each(ACTIONS)('%s: an address stored after the connect is support only, at send and at use', async action => {
    const c = await confirmed(action);
    await q(`UPDATE own_number_notice_addresses SET created_at = clock_timestamp() WHERE owner_id = $1`, [c.shop.owner]);
    expect(await use(c)).toBe('own_number:support_only');
    expect(await ask(c.shop, action, c.target)).toEqual(SUPPORT);
  });
  it.each(['change', 'leave'] as const)('%s: a number from before the records (no connect record) stays support only after proof and refresh', async action => {
    const shop = await makeShop(false);
    shop.channel = await makeChannel({ business_id: shop.id, phone_number: shop.digits, phone_number_id: shop.pid, meta_access_token: 'enc:old' });
    await q(`UPDATE businesses SET wa_method = 'transfer', assigned_channel_id = $2, whatsapp_channel_id = $2 WHERE id = $1`, [shop.id, shop.channel]);
    const target = action === 'leave' ? shop.channel : await attemptOf(shop, 'change');
    expect(await ask(shop, action, target)).toEqual(SUPPORT);
    await prove(shop.owner, shop.email);
    expect(await ask(shop, action, target)).toEqual(SUPPORT);
    await app(`SELECT own_number_refresh($1,$2,$3,$4,$5,'waba','enc:old','enc:new',now() + interval '60 days')`, [shop.id, shop.owner, shop.channel, shop.digits, shop.pid]);
    await q(`UPDATE whatsapp_channels SET created_at = now(), updated_at = now() WHERE id = $1`, [shop.channel]);
    expect(await ask(shop, action, target)).toEqual(SUPPORT);
    expect(await one<number>(`SELECT count(*)::int FROM own_number_step_ups WHERE business_id = $1`, [shop.id])).toBe(0);
    expect(m.mail).toEqual([]);
  });
  it('a refresh does not move the connect time: a late address stays late, an early one stays good', async () => {
    const late = await connected(), early = await connected();
    await q(`UPDATE own_number_notice_addresses SET created_at = clock_timestamp() WHERE owner_id = $1`, [late.owner]);
    for (const s of [late, early]) {
      const times = () => one(`SELECT max(created_at)::text FROM own_number_audit WHERE channel_id = $1 AND action = 'connect'`, [s.channel]);
      const before = await times();
      await app(`SELECT own_number_refresh($1,$2,$3,$4,$5,'waba','enc:key','enc:new',now() + interval '60 days')`, [s.id, s.owner, s.channel, s.digits, s.pid]);
      expect(await times()).toBe(before);
      signIn(s);
      expect((await ask(s, 'leave', s.channel)).status).toBe(s === early ? 200 : 409);
    }
  });
  it('a changed address (7 days) keeps the time of the first one, and proving again does not move it', async () => {
    const shop = await connected();
    const at = () => one(`SELECT created_at::text FROM own_number_notice_addresses WHERE owner_id = $1`, [shop.owner]);
    const before = await at();
    const email = await moveAddress(shop);
    await prove(shop.owner, email);
    expect(await at()).toBe(before);
    expect((await ask(shop, 'leave', shop.channel)).status).toBe(200);
    expect(m.mail.map(x => x.to)).toEqual([email]);
  });
  // M596: own_number_change and own_number_connect_again write the connect record of the new number, the same way.
  it('only own_number_connect, own_number_connect_again and own_number_change write a connect record, and only the first proof stores an address row', async () => {
    const fns = (pattern: string) => one<string[]>(`SELECT array_agg(proname::text ORDER BY 1) FROM pg_proc WHERE prosrc ~ $1`, [pattern]);
    expect(await fns(`own_number_audit[^;]*'connect'`)).toEqual(expect.arrayContaining(['own_number_change', 'own_number_connect', 'own_number_connect_again']));
    expect((await one<string[]>(`SELECT array_agg(proname::text) FROM pg_proc WHERE prosrc ~ 'INSERT INTO public.own_number_audit[^;]*VALUES [(]''connect'','`)).sort())
      .toEqual(['own_number_change', 'own_number_connect', 'own_number_connect_again']);
    expect(await fns('INSERT INTO public.own_number_notice_addresses')).toEqual(['own_number_notice_prove']);
    expect(await fns('UPDATE public.own_number_notice_addresses[^;]*SET[^;]*created_at')).toBeNull();
    for (const t of ['own_number_audit', 'own_number_notice_addresses']) {
      expect(await one<boolean>(`SELECT has_table_privilege('service_role', $1, 'INSERT, UPDATE, DELETE')`, [t])).toBe(false);
    }
  });
  it('a new shop owner whose address is newer than the connect is support only; an older one may ask', async () => {
    const before = await makeOwner(), shop = await connected(), after = await makeOwner();
    for (const [o, status] of [[before, 200], [after, 409]] as const) {
      await q('UPDATE businesses SET owner_id = $2 WHERE id = $1', [shop.id, o.owner]);
      const s = { ...shop, ...o, session: await newSession(o.owner) };
      signIn(s);
      expect((await ask(s, 'leave', shop.channel)).status).toBe(status);
    }
    expect(m.mail.map(x => x.to)).toEqual([before.email]);
  });
  it('a number taken back after a theft: connecting again is support only', async () => {
    const shop = await left(await connected(), 'own_number_theft');
    expect(await ask(shop, 'connect_again', await attemptOf(shop, 'again'))).toEqual(SUPPORT);
  });
  it('connect again looks at the last number the shop left', async () => {
    const shop = await left(await connected());
    await q(`INSERT INTO own_number_retirements (channel_id, business_id, reason, digits, phone_number_id, retired_at)
      VALUES (gen_random_uuid(),$1,'own_number_way_out','1','x', clock_timestamp() - interval '60 days')`, [shop.id]);
    const target = await attemptOf(shop, 'again');
    expect((await ask(shop, 'connect_again', target)).status).toBe(200);
    await q(`UPDATE own_number_retirements SET retired_at = clock_timestamp() + interval '1 second' WHERE business_id = $1 AND channel_id <> $2`, [shop.id, shop.channel]);
    expect(await ask(shop, 'connect_again', target)).toEqual(SUPPORT);
  });
  it.each([
    ['a hosted number', { connection_method: 'waaiio_hosted' }], ['a number with no method', { connection_method: null }],
    ['a second number', {}],
  ])('%s next to it is support only', async (_n, over) => {
    const shop = await connected();
    await makeChannel({ business_id: shop.id, ...over });
    expect(await ask(shop, 'leave', shop.channel)).toEqual(SUPPORT);
  });
  it('a shop with no own number, and one that never left, get no code', async () => {
    const shop = await makeShop();
    expect((await ask(shop, 'leave', randomUUID())).body.code).toBe('not_connected');
    expect((await ask(shop, 'connect_again', await attemptOf(shop, 'again'))).body.code).toBe('not_connected');
    const own = await connected();
    expect(await ask(own, 'connect_again', await attemptOf(own, 'again'))).toEqual(SUPPORT);
    expect((await ask(own, 'leave', SHARED)).body.code).toBe('not_connected');
    expect(m.mail).toEqual([]);
  });
  it.each([
    ['another kind', { kind: 'again' }], ['started by someone else', { owner: randomUUID() }], ['not ready', { status: 'validating' }],
    ['expired', { life: '-1 second' }], ['another source', { source: 'waaiio_hosted' }],
  ])('change: an attempt that is %s is refused', async (_n, over: Row) => {
    const shop = await connected();
    expect((await ask(shop, 'change', await attemptOf(shop, over.kind ?? 'change', over))).body.code).toBe('attempt_not_found');
    expect(m.mail).toEqual([]);
  });
  it('change: an attempt of another shop, or one with no side row, is refused', async () => {
    const shop = await connected(), other = await connected();
    signIn(shop);
    expect((await ask(shop, 'change', await attemptOf(shop, 'change', { business: other.id }))).body.code).toBe('attempt_not_found');
    const bare = await attemptOf(shop, 'change');
    await q('DELETE FROM own_number_attempts WHERE attempt_id = $1', [bare]);
    expect((await ask(shop, 'change', bare)).body.code).toBe('attempt_not_found');
  });
  it.each(['connect_again', 'change'] as const)('%s needs both switches; leave needs none', async action => {
    const c = await confirmed(action), leave = await confirmed('leave');
    signIn(c.shop);
    await q(`SELECT private.own_number_set_mode('off','test','test')`);
    expect((await ask(c.shop, action, c.target)).body.code).toBe('OWN_NUMBER_CONNECT_UNAVAILABLE');
    expect(await use(c)).toBe('own_number:mode_off');
    vi.stubEnv('ENABLE_OWN_NUMBER_CONNECT', 'false');
    await q(`SELECT private.own_number_set_mode('everyone','test','test')`);
    expect((await ask(c.shop, action, c.target)).body.code).toBe('OWN_NUMBER_CONNECT_UNAVAILABLE');
    await q(`SELECT private.own_number_set_mode('off','test','test')`);
    signIn(leave.shop);
    expect((await ask(leave.shop, 'leave', leave.target)).status).toBe(200);
    expect(await use({ ...leave, ...await (async () => { const s = { id: (await q(`SELECT id FROM own_number_step_ups WHERE business_id = $1 ORDER BY created_at DESC LIMIT 1`, [leave.shop.id]))[0].id as string, code: codeIn(m.mail.at(-1)!.html) }; await enter(leave.shop, s.id, s.code); return s; })() })).toBe('accepted');
  });
  it('covers every shop status there is', async () => {
    expect(await one<string[]>(`SELECT array_agg(e::text ORDER BY e::text) FROM unnest(enum_range(NULL::restaurant_status)) e`)).toEqual(['active', ...STATUSES]);
  });
  it.each(ACTIONS.flatMap(a => [...STATUSES.map(st => [a, `status = '${st}'`, 'shop_not_active'] as const), [a, 'messaging_suspended = true', 'shop_suspended'] as const]))(
    '%s while the shop has %s: at use and at send', async (action, set, code) => {
      const c = await confirmed(action);
      await q(`UPDATE businesses SET ${set} WHERE id = $1`, [c.shop.id]);
      expect(await use(c)).toBe(action === 'leave' ? 'accepted' : `own_number:${code}`);
      const out = await ask(c.shop, action, c.target);
      if (action === 'leave') expect(out.status).toBe(200);
      else expect(out).toMatchObject({ status: 409, body: { code } });
      expect(m.mail).toHaveLength(action === 'leave' ? 2 : 1);
    });
  it.each([
    ['another live number', { }], ['a live hosted number', { connection_method: 'waaiio_hosted' }],
    ['an old number with no leave record', { is_active: false }],
  ])('connect again next to %s is support only, at use and at send', async (_n, over) => {
    const c = await confirmed('connect_again');
    await makeChannel({ business_id: c.shop.id, ...over });
    expect(await use(c)).toBe('own_number:support_only');
    expect(await ask(c.shop, 'connect_again', c.target)).toEqual(SUPPORT);
  });
  it('a number from before the records, left with support: connecting again is support only', async () => {
    const shop = await makeShop();
    shop.channel = await makeChannel({ business_id: shop.id, phone_number: shop.digits, phone_number_id: shop.pid });
    await left(shop, 'own_number_way_out');
    expect(await ask(shop, 'connect_again', await attemptOf(shop, 'again'))).toEqual(SUPPORT);
  });
  it('a live number that also has a leave record is support only', async () => {
    const c = await confirmed('leave');
    await q(`INSERT INTO own_number_retirements (channel_id, business_id, reason, digits, phone_number_id) VALUES ($1,$2,'own_number_leave','1','x')`, [c.shop.channel, c.shop.id]);
    expect(await use(c)).toBe('own_number:support_only');
    expect(await ask(c.shop, 'leave', c.target)).toEqual(SUPPORT);
  });
  it('a connected number that is no longer marked as the owner\'s own is support only', async () => {
    const c = await confirmed('leave');
    await q(`UPDATE whatsapp_channels SET connection_method = 'waaiio_hosted' WHERE id = $1`, [c.shop.channel]);
    expect(await use(c)).toBe('own_number:support_only');
  });
  it('a connect record of another shop does not count', async () => {
    const c = await confirmed('leave'), other = await makeShop();
    await q(`UPDATE own_number_audit SET business_id = $2 WHERE channel_id = $1 AND action = 'connect'`, [c.shop.channel, other.id]);
    expect(await use(c)).toBe('own_number:support_only');
  });
  it('the latest connect of the number counts', async () => {
    const shop = await connected();
    await q(`INSERT INTO own_number_audit (action, business_id, channel_id, actor, created_at) VALUES ('connect',$1,$2,'test', clock_timestamp() - interval '1 year')`, [shop.id, shop.channel]);
    expect((await ask(shop, 'leave', shop.channel)).status).toBe(200);
  });
});

describe('entering the code', () => {
  it('right once; the second time is the same as wrong', async () => {
    const c = await confirmed('leave');
    expect(await enter(c.shop, c.id, c.code)).toEqual(WRONG);
    expect((await rowOf(c.id)).tries).toBe(1);
  });
  it.each(['', '12345', '1234567', '12345a', ' 123456', 123456, null, ['123456'], '１２３４５６'])('%j is wrong without a try', async code => {
    const { shop, target } = await ready('leave');
    const s = await sent(shop, 'leave', target);
    expect(await post({ step: 'confirm', business_id: shop.id, step_up_id: s.id, code })).toEqual(WRONG);
    expect((await rowOf(s.id)).tries).toBe(0);
  });
  it('5 wrong tries end it, also for the right code', async () => {
    const { shop, target } = await ready('leave');
    const s = await sent(shop, 'leave', target);
    for (let i = 0; i < 5; i++) expect(await enter(shop, s.id, wrong(s.code))).toEqual(WRONG);
    expect(await enter(shop, s.id, s.code)).toEqual(WRONG);
    expect(await rowOf(s.id)).toMatchObject({ tries: 5, verified_at: null });
  });
  it('tries made at once cannot pass the limit (in the database, without the owner limit)', async () => {
    const { shop, target } = await ready('leave');
    const s = await sent(shop, 'leave', target);
    const guess = (hash: string) => app<boolean>('SELECT own_number_step_up_confirm($1,$2,$3,$4,$5,$6)', [s.id, shop.owner, shop.session, shop.id, hash, SALT]);
    const out = await Promise.all(Array.from({ length: 30 }, (_, i) => guess(createHash('sha256').update(String(i)).digest('hex'))));
    expect(out).not.toContain(true);
    expect((await rowOf(s.id)).tries).toBe(5);
    expect(await guess(otpCodeHash('own-number-step-up', s.id, s.code))).toBe(false);
  });
  it('the right code at once: exactly one is told yes', async () => {
    const { shop, target } = await ready('leave');
    const s = await sent(shop, 'leave', target);
    const out = await Promise.all(Array.from({ length: 8 }, () => enter(shop, s.id, s.code)));
    expect(out.filter(o => o.status === 200)).toHaveLength(1);
    expect(await one<number>(`SELECT count(*)::int FROM own_number_audit WHERE business_id = $1 AND action = 'step_up_verified'`, [shop.id])).toBe(1);
  });
  it('at most 10 tries in 10 minutes for one owner, over every code', async () => {
    const { shop, target } = await ready('leave');
    const out: number[] = [];
    for (let n = 0; n < 3; n++) {
      const s = await sent(shop, 'leave', target);
      for (let i = 0; i < 5; i++) out.push((await enter(shop, s.id, wrong(s.code))).status);
    }
    expect(out).toEqual([...Array(10).fill(400), ...Array(5).fill(429)]);
  });
  it('at most 30 tries a day', async () => {
    const { shop, target } = await ready('leave');
    const s = await sent(shop, 'leave', target);
    await q(`INSERT INTO own_number_counters (key, hits) VALUES ($1, (SELECT array_agg(clock_timestamp() - interval '1 hour') FROM generate_series(1,30)))`, [`own_number:step_up:confirm:1d:${shop.owner}`]);
    expect((await enter(shop, s.id, s.code)).body.code).toBe('too_many_tries');
    expect((await rowOf(s.id)).tries).toBe(0);
  });
  it('another owner, another session or another shop cannot use or spoil it', async () => {
    const { shop, target } = await ready('leave');
    const s = await sent(shop, 'leave', target);
    const other = await connected(); // signed in as this one
    expect(await enter(other, s.id, s.code)).toEqual(WRONG);
    expect(await enter(shop, s.id, s.code)).toMatchObject({ status: 403 });
    signIn({ ...shop, session: await newSession(shop.owner) });
    expect(await enter(shop, s.id, s.code)).toEqual(WRONG);
    expect(await app('SELECT own_number_step_up_confirm($1,$2,$3,$4,$5,$6)', [s.id, shop.owner, shop.session, other.id, otpCodeHash('own-number-step-up', s.id, s.code), SALT])).toBe(false);
    expect((await rowOf(s.id)).tries).toBe(0);
    signIn(shop);
    expect((await enter(shop, s.id, s.code)).status).toBe(200);
  });
  it('after 5 minutes it is wrong', async () => {
    const { shop, target } = await ready('leave');
    const s = await sent(shop, 'leave', target);
    await q(`UPDATE own_number_step_ups SET created_at = created_at - interval '5 minutes', expires_at = expires_at - interval '5 minutes' WHERE id = $1`, [s.id]);
    expect(await enter(shop, s.id, s.code)).toEqual(WRONG);
    expect((await rowOf(s.id)).tries).toBe(0);
  });
  it('a try that waited past the end is wrong', async () => {
    const { shop, target } = await ready('leave');
    const s = await sent(shop, 'leave', target);
    expect(await racing(c => c.query(`UPDATE own_number_step_ups SET expires_at = clock_timestamp() WHERE id = $1`, [s.id]), () => enter(shop, s.id, s.code))).toEqual(WRONG);
  });
  it('a code does not end one for another action or another shop of the owner', async () => {
    const a = await confirmed('leave'), b = await connected();
    await q('UPDATE businesses SET owner_id = $2 WHERE id = $1', [b.id, a.shop.owner]);
    signIn(a.shop);
    await sent(a.shop, 'change', await attemptOf(a.shop, 'change'));
    expect((await ask({ ...b, owner: a.shop.owner }, 'leave', b.channel)).status).toBe(200);
    expect(await use(a)).toBe('accepted');
  });
  it('a send removes old rows of this owner only', async () => {
    const a = await ready('leave'), old = await sent(a.shop, 'leave', a.target), b = await ready('leave');
    await q(`UPDATE own_number_step_ups SET created_at = created_at - interval '2 days', expires_at = expires_at - interval '2 days' WHERE id = $1`, [old.id]);
    await sent(b.shop, 'leave', b.target);
    expect(await rowOf(old.id)).toBeDefined();
  });
  it.each([null, '', 'x'.repeat(31)])('without a real comparison salt (%j) the right code is refused and no try is used', async salt => {
    const { shop, target } = await ready('leave');
    const s = await sent(shop, 'leave', target);
    const call = (hash: string | null, v: string | null) => app<boolean>('SELECT own_number_step_up_confirm($1,$2,$3,$4,$5,$6)', [s.id, shop.owner, shop.session, shop.id, hash, v]);
    expect(await call(otpCodeHash('own-number-step-up', s.id, s.code), salt)).toBe(false);
    expect(await call(null, SALT)).toBe(false);
    expect(await rowOf(s.id)).toMatchObject({ tries: 0, verified_at: null });
  });
  it('every try is sent with its own fresh comparison salt', async () => {
    const { shop, target } = await ready('leave');
    const s = await sent(shop, 'leave', target);
    const rpc = vi.spyOn(m.service as { rpc: (name: string, args: Row) => Promise<unknown> }, 'rpc');
    try {
      for (let i = 0; i < 3; i++) await enter(shop, s.id, wrong(s.code));
      const salts = rpc.mock.calls.filter(([name]) => name === 'own_number_step_up_confirm').map(([, a]) => a.p_salt);
      expect(salts).toEqual(Array(3).fill(expect.stringMatching(/^[0-9a-f]{32}$/)));
      expect(new Set(salts).size).toBe(3);
    } finally { rpc.mockRestore(); }
  });
  it('a newer code replaces the older one, waiting or confirmed; a failed new send does not', async () => {
    const c = await confirmed('leave');
    const second = await sent(c.shop, 'leave', c.target);
    expect(await use(c)).toBe('own_number:step_up_invalid');
    m.mailResult = () => ({ success: false });
    expect((await ask(c.shop, 'leave', c.target)).status).toBe(503);
    expect((await enter(c.shop, second.id, second.code)).status).toBe(200);
  });
  it('no code in the answer, the log or the audit after a full run', async () => {
    const c = await confirmed('change');
    expect(await use(c)).toBe('accepted');
    const audit = await q<Row>(`SELECT action, actor, details FROM own_number_audit WHERE business_id = $1 AND action LIKE 'step_up%' ORDER BY created_at`, [c.shop.id]);
    expect(audit.map(a => a.action)).toEqual(['step_up_sent', 'step_up_verified', 'step_up_used']);
    expect(audit[2].details).toEqual({ step_up_id: c.id, for: 'change', target_id: c.target });
    expect(JSON.stringify([audit, m.logs])).not.toMatch(new RegExp(`${c.code}|@`));
  });
});

describe('a code for one purpose never works for another', () => {
  it('not for another action, target, shop, owner or id', async () => {
    const c = await confirmed('leave'), other = await confirmed('leave');
    const attempt = await attemptOf(c.shop, 'change');
    expect(await use(c, { action: 'change', target: attempt })).toBe('own_number:step_up_invalid');
    expect(await use(c, { action: 'change' })).toBe('own_number:attempt_not_found');
    expect(await use(c, { action: 'connect_again' })).toMatch(/^own_number:/);
    expect(await use(c, { target: attempt })).toBe('own_number:not_connected');
    expect(await use(c, { shop: other.shop.id })).toBe('own_number:not_owner');
    expect(await use(c, { owner: other.shop.owner })).toBe('own_number:not_owner');
    expect(await use(c, { id: other.id })).toBe('own_number:step_up_invalid');
    expect(await use(c, { id: randomUUID() })).toBe('own_number:step_up_invalid');
    expect(await use(c)).toBe('accepted');
  });
  it('not for another attempt with the same number', async () => {
    const c = await confirmed('change');
    const digits = await one('SELECT phone_number_normalized FROM whatsapp_channel_candidates WHERE id = $1', [c.target]);
    await q(`UPDATE whatsapp_channel_candidates SET status = 'failed' WHERE id = $1`, [c.target]);
    const second = await attemptOf(c.shop, 'change', { digits });
    expect(await use(c, { target: second })).toBe('own_number:step_up_invalid');
    expect(await use(c)).toBe('own_number:attempt_not_found');
  });
  it('the hash of the same code differs by purpose and by id', () => {
    const code = newOtpCode(), id = randomUUID();
    expect(code).toMatch(/^\d{6}$/);
    const all = [otpCodeHash('own-number-step-up', id, code), otpCodeHash('own-number-step-up', randomUUID(), code), otpCodeHash('other', id, code)];
    expect(new Set(all).size).toBe(3);
  });
  it('a code of the email confirmation (S2a) does not work here, and this one does not work there', async () => {
    const { shop, target } = await ready('leave');
    const s = await sent(shop, 'leave', target);
    const proof = await generateOtpChallenge('own_notice', `${shop.owner}:${shop.email}`);
    if (proof.code !== s.code) expect(await enter(shop, s.id, proof.code)).toEqual(WRONG);
    expect(await enter(shop, proof.challengeId, proof.code)).toEqual(WRONG);
    expect(await one<number>('SELECT count(*)::int FROM phone_otp_challenges WHERE otp_hash = $1 OR challenge_id = $2', [(await rowOf(s.id)).code_hash, s.id])).toBe(0);
    // The same six digits have another hash there.
    expect(await one<number>('SELECT count(*)::int FROM own_number_step_ups WHERE code_hash = (SELECT otp_hash FROM phone_otp_challenges WHERE challenge_id = $1)', [proof.challengeId])).toBe(0);
  });
  it('an M496 authorization is not read, and own_number_connect still accepts none', async () => {
    const c = await confirmed('connect_again');
    expect(await refusal(app('SELECT own_number_connect($1,$2,$3,$4)', [c.target, c.shop.id, c.shop.owner, c.id]))).toBe('own_number:step_up_unavailable');
    const code = OWNER_FUNCTIONS.concat(APP_FUNCTIONS).map(f => one(`SELECT prosrc FROM pg_proc WHERE oid = $1::regprocedure`, [f]));
    expect((await Promise.all(code)).join()).not.toMatch(/merchant_step_up|admin_step_up|phone_otp/);
  });
});

describe('using it', () => {
  it.each(ACTIONS)('%s: once', async action => {
    const c = await confirmed(action);
    expect(await use(c)).toBe('accepted');
    expect(await use(c)).toBe('own_number:step_up_invalid');
  });
  it('many at once: exactly one', async () => {
    const c = await confirmed('leave');
    const out = await Promise.all(Array.from({ length: 12 }, () => use(c)));
    expect(out.filter(o => o === 'accepted')).toHaveLength(1);
    expect(out.filter(o => o === 'own_number:step_up_invalid')).toHaveLength(11);
    expect(await one<number>(`SELECT count(*)::int FROM own_number_audit WHERE business_id = $1 AND action = 'step_up_used'`, [c.shop.id])).toBe(1);
  });
  it('if the action fails, the code is not used up (same transaction)', async () => {
    const c = await confirmed('leave');
    expect(await refusal(tx(async t => { await t.query(CONSUME, args(c)); throw new Error('action failed'); }))).toBe('action failed');
    expect((await rowOf(c.id)).consumed_at).toBeNull();
    expect(await use(c)).toBe('accepted');
  });
  it('a sent code that was not entered cannot be used', async () => {
    const { shop, target } = await ready('leave');
    const s = await sent(shop, 'leave', target);
    expect(await use({ shop, target, action: 'leave', ...s })).toBe('own_number:step_up_invalid');
  });
  it('the 5 minutes run from when the code is stored, read now and not at transaction start', async () => {
    const c = await confirmed('leave');
    await q(`UPDATE own_number_step_ups SET expires_at = clock_timestamp() + interval '2 seconds' WHERE id = $1`, [c.id]);
    expect(await refusal(tx(async t => {
      expect((await t.query('SELECT now() < expires_at AS open FROM own_number_step_ups WHERE id = $1', [c.id])).rows[0].open).toBe(true);
      await t.query('SELECT pg_sleep(2.2)');
      return t.query(CONSUME, args(c));
    }))).toBe('own_number:step_up_invalid');
  });
  it('another session, an ended session, or a session of someone else ends it', async () => {
    const c = await confirmed('leave');
    expect(await use(c, { session: await newSession(c.shop.owner) })).toBe('own_number:step_up_invalid');
    expect(await use(c, { session: randomUUID() })).toBe('own_number:session_ended');
    await q('DELETE FROM auth.sessions WHERE id = $1', [c.shop.session]);
    expect(await use(c)).toBe('own_number:session_ended');
    await q('INSERT INTO auth.sessions (id, user_id) VALUES ($1, $2)', [c.shop.session, randomUUID()]);
    expect(await use(c)).toBe('own_number:session_ended');
  });
  it.each(ACTIONS)('%s: a changed address ends it', async action => {
    const c = await confirmed(action);
    await moveAddress(c.shop);
    expect(await use(c)).toBe('own_number:step_up_invalid');
  });
  it('a pending address change does not', async () => {
    const c = await confirmed('leave');
    await q('UPDATE auth.users SET email = $2 WHERE id = $1', [c.shop.owner, 'next@test.example']);
    expect(await prove(c.shop.owner, 'next@test.example')).toBe('pending');
    expect(await use(c)).toBe('accepted');
  });
  it('an address change that commits first is seen', async () => {
    const c = await confirmed('leave');
    expect(await racing(t => t.query(`UPDATE own_number_notice_addresses SET proof_id = (
      SELECT proof_id FROM own_number_notice_proofs WHERE owner_id <> $1 LIMIT 1) WHERE owner_id = $1`, [c.shop.owner]), () => use(c))).toBe('own_number:step_up_invalid');
  });
  it('an owner change ends it, for the old and the new owner, also one that commits first', async () => {
    const other = await makeOwner(), a = await confirmed('leave'), b = await confirmed('leave');
    await q('UPDATE businesses SET owner_id = $2 WHERE id = $1', [a.shop.id, other.owner]);
    expect(await use(a)).toBe('own_number:not_owner');
    const session = await newSession(other.owner);
    expect(await use(a, { owner: other.owner, session })).toBe('own_number:step_up_invalid');
    expect(await racing(t => t.query('UPDATE businesses SET owner_id = $2 WHERE id = $1', [b.shop.id, other.owner]), () => use(b))).toBe('own_number:not_owner');
  });
  it.each([
    ['leave', 'the Meta account', (c: { shop: Shop; target: string }) => q(`UPDATE whatsapp_channels SET waba_id = 'another' WHERE id = $1`, [c.shop.channel])],
    ['change', 'the Meta account', (c: { shop: Shop; target: string }) => q(`UPDATE whatsapp_channel_candidates SET waba_id = 'another' WHERE id = $1`, [c.target])],
    ['leave', 'the number', (c: { shop: Shop; target: string }) => q(`UPDATE whatsapp_channels SET phone_number_id = 'another' WHERE id = $1`, [c.shop.channel])],
    ['change', 'the attempt', (c: { shop: Shop; target: string }) => q(`UPDATE whatsapp_channel_candidates SET phone_number_id = 'another' WHERE id = $1`, [c.target])],
    ['connect_again', 'the attempt', (c: { shop: Shop; target: string }) => q(`UPDATE whatsapp_channel_candidates SET phone_number_normalized = '2348000000000' WHERE id = $1`, [c.target])],
  ] as const)('%s: %s became something else', async (action, _n, change) => {
    const c = await confirmed(action);
    await change(c);
    expect(await use(c)).toBe('own_number:step_up_invalid');
  });
  it('change: the shop has another number by now', async () => {
    const c = await confirmed('change');
    const id = await makeChannel({ business_id: c.shop.id });
    await q('UPDATE whatsapp_channels SET is_active = false WHERE id = $1', [c.shop.channel]);
    await q(`INSERT INTO own_number_audit (action, business_id, channel_id, actor) VALUES ('connect', $1, $2, 'test')`, [c.shop.id, id]);
    expect(await use(c)).toBe('own_number:step_up_invalid');
  });
  it('a refresh in between does not end a leave', async () => {
    const c = await confirmed('leave');
    await app(`SELECT own_number_refresh($1,$2,$3,$4,$5,'waba','enc:key','enc:new',now() + interval '60 days')`, [c.shop.id, c.shop.owner, c.shop.channel, c.shop.digits, c.shop.pid]);
    expect(await use(c)).toBe('accepted');
  });
  it('nulls are refused', async () => {
    const c = await confirmed('leave');
    for (let i = 0; i < 6; i++) {
      const a: unknown[] = args(c);
      a[i] = null;
      expect(await refusal(q(CONSUME, a))).toMatch(/^own_number:/);
    }
    expect(await use(c)).toBe('accepted');
  });
});

describe('callers', () => {
  const files = (dir: string): string[] => readdirSync(dir, { withFileTypes: true }).flatMap(e =>
    e.name === 'node_modules' || e.name === '__tests__' ? [] : e.isDirectory() ? files(`${dir}/${e.name}`) : /\.tsx?$/.test(e.name) ? [`${dir}/${e.name}`] : []);
  it('the functions are called in one file, reached by one route, and nothing uses a code up yet', () => {
    const all = ['app', 'lib', 'components'].flatMap(files).map(f => [f, readFileSync(f, 'utf8')] as const);
    expect(all.filter(([, s]) => /rpc\('own_number_step_up/.test(s)).map(([f]) => f)).toEqual(['lib/channels/own-number-step-up.ts']);
    expect(all.filter(([, s]) => /(sendStepUpCode|confirmStepUpCode)\(/.test(s)).map(([f]) => f).sort()).toEqual(['app/api/whatsapp/own-number-code/route.ts', 'lib/channels/own-number-step-up.ts']);
    expect(all.filter(([, s]) => /rpc\([^)]*step_up_consume/.test(s))).toEqual([]);
  });
});
