/**
 * Own number S8 (M569): a message to the new number proves a change before it is made. The real functions, the
 * real status route, the real daily clean-up and the real Meta webhook on a real PostgreSQL with every migration
 * applied. Only the session, the bot and the client's transport are stand-ins; no network. FAILS, never skips,
 * without TEST_DATABASE_URL. Must not share a database.
 */
import { createHash, createHmac, randomUUID } from 'crypto';
import { readFileSync } from 'fs';
import pg from 'pg';
import { NextRequest } from 'next/server';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

const URL = process.env.TEST_DATABASE_URL;
if (!URL) throw new Error('TEST_DATABASE_URL is required for the M569 tests');

type Row = Record<string, any>;
const m = vi.hoisted(() => ({
  user: null as null | { id: string },
  service: null as unknown,
  owner: null as unknown,
  logs: [] as unknown[][],
  bot: [] as unknown[][],
}));
vi.mock('@/lib/supabase/server', () => ({ createClient: async () => m.owner }));
vi.mock('@/lib/supabase/service', () => ({ createServiceClient: () => m.service }));
vi.mock('@/lib/logger', () => {
  const log = (...a: unknown[]) => { m.logs.push(a); };
  const logger = { debug: log, info: log, warn: log, error: log, withContext: () => logger };
  return { logger, generateRequestId: () => 'request' };
});
vi.mock('@/lib/customer-suspension', () => ({ gateSuspendedCustomer: async () => false }));
vi.mock('@/lib/messaging/customer-message-guard', () => ({ installCustomerReplyGuard: () => ({ finish: async () => undefined }) }));
vi.mock('@/lib/bot/bot.service', () => ({ BotService: class {
  setInboundLocation() {}
  markSuspensionGated() {}
  async handleMessage(...a: unknown[]) { m.bot.push(a); }
} }));

import { POST as statusRoute } from '@/app/api/whatsapp/number-change/route';
import { POST as webhook } from '@/app/api/webhook/meta-cloud/route';
import { recordNumberChangeMessage, numberChangeReady } from '@/lib/channels/number-change-proof';
import { cleanUpOwnNumberAttempts } from '@/lib/channels/own-number-cleanup';

const FILE = 'supabase/migrations/569_number_change_proof.sql';
const ROLLBACK = readFileSync('docs/ops/569-number-change-proof-rollback.sql', 'utf8').replace(/^(BEGIN|COMMIT);$/gm, '');
const DELTA = JSON.parse(readFileSync('supabase/catalog-deltas/569_number_change_proof.json', 'utf8'));
const APP_FUNCTIONS = ['public.number_change_message_seen(text,text,timestamptz)', 'public.number_change_ready(uuid,uuid,uuid)', 'public.number_change_returns(uuid,uuid,uuid)'];
const OWNER_FUNCTION = 'private.number_change_open(uuid)';

const pool = new pg.Pool({ connectionString: URL, max: 30 });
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

/** The part of the app's client used here. Every call runs as the role, in its own transaction. */
let onCall = (_name: string): boolean => false;
function client(role: string) {
  const as = async (name: string, sql: string, args: unknown[]) => {
    if (onCall(name)) return { data: null, error: { message: 'down' } };
    try { return { data: await tx(async c => JSON.parse(JSON.stringify((await c.query(sql, args)).rows)) as Row[], role), error: null }; }
    catch (e) { return { data: null, error: { message: (e as Error).message, code: (e as { code?: string }).code } }; }
  };
  const col = (c: string) => (c.includes('->>') ? `${c.split('->>')[0]}->>'${c.split('->>')[1]}'` : c);
  const from = (table: string) => {
    const args: unknown[] = [], where: string[] = [];
    let columns = '*', kind = 'select', set = '', order = '', limit = '', returning = false;
    const p = (v: unknown) => { args.push(v && typeof v === 'object' && !Array.isArray(v) ? JSON.stringify(v) : v); return `$${args.length}`; };
    const run = () => {
      const w = where.length ? ` WHERE ${where.join(' AND ')}` : '';
      const back = returning ? ` RETURNING ${columns}` : '';
      return as(table, kind === 'select' ? `SELECT ${columns} FROM ${table}${w}${order}${limit}`
        : kind === 'update' ? `UPDATE ${table} SET ${set}${w}${back}`
          : kind === 'delete' ? `DELETE FROM ${table}${w}${back}` : `INSERT INTO ${table} ${set}${back}`, args);
    };
    const b: Row = {
      select: (c = '*') => { columns = c; if (kind !== 'select') returning = true; return b; },
      update: (row: Row) => { kind = 'update'; set = Object.entries(row).map(([k, v]) => `${k} = ${p(v)}`).join(', '); return b; },
      insert: (row: Row) => { kind = 'insert'; set = `(${Object.keys(row).join(',')}) VALUES (${Object.values(row).map(p).join(',')})`; return b; },
      delete: () => { kind = 'delete'; return b; },
      in: (c: string, v: unknown[]) => { where.push(`${col(c)} = ANY (${p(v)})`); return b; },
      not: (c: string) => { where.push(`${col(c)} IS NOT NULL`); return b; },
      order: (c: string, o?: { ascending?: boolean }) => { order = ` ORDER BY ${c}${o?.ascending === false ? ' DESC' : ''}`; return b; },
      limit: (n: number) => { limit = ` LIMIT ${n}`; return b; },
      then: (ok: (v: unknown) => unknown, no: (e: unknown) => unknown) => run().then(ok, no),
      maybeSingle: async () => {
        const out = await run();
        if (out.error) return out;
        return out.data!.length > 1 ? { data: null, error: { message: 'many', code: 'PGRST116' } } : { data: out.data![0] ?? null, error: null };
      },
      single: async () => { const out = await b.maybeSingle(); return out.data || out.error ? out : { data: null, error: { message: 'none', code: 'PGRST116' } }; },
    };
    for (const [name, op] of [['eq', '='], ['lt', '<'], ['lte', '<='], ['gt', '>'], ['gte', '>=']] as const) {
      b[name] = (c: string, v: unknown) => { where.push(`${col(c)} ${op} ${p(v)}`); return b; };
    }
    return b;
  };
  const rpc = async (name: string, args: Row = {}) => {
    const keys = Object.keys(args);
    const out = await as(name, `SELECT public.${name}(${keys.map((k, i) => `${k} => $${i + 1}`).join(',')}) AS r`, Object.values(args));
    return { data: out.data ? out.data[0].r : null, error: out.error };
  };
  return { from, rpc };
}
const service = client('service_role') as never;

let serial = 0, SHARED = '';
const newDigits = () => `23480${String(Date.now()).slice(-6)}${String(serial++).padStart(4, '0')}`.slice(0, 15);
type Shop = { id: string; owner: string; channel: string; digits: string; pid: string };
async function makeOwner() {
  const owner = randomUUID(), email = `${owner}@test.example`;
  await q('INSERT INTO auth.users (id, email) VALUES ($1, $2)', [owner, email]);
  await app(`SELECT own_number_notice_prove($1,$2,'code',gen_random_uuid())`, [owner, email]);
  return owner;
}
async function makeShop(): Promise<Shop> {
  const id = randomUUID(), owner = await makeOwner(), digits = newDigits();
  await q(`INSERT INTO businesses (id, name, slug, owner_id, country_code, address, city, neighborhood, phone, status, wa_method, assigned_channel_id)
    VALUES ($1,'Shop',$2,$3,'NG','1 Test','T','T','+1','active','shared',$4)`, [id, `s8-${id}`, owner, SHARED]);
  m.user = { id: owner };
  return { id, owner, channel: '', digits, pid: `pid-${digits}` };
}
async function makeChannel(over: Row) {
  const digits = newDigits();
  const row: Row = { country_code: 'NG', channel_type: 'dedicated', provider: 'meta_cloud', phone_number: digits, phone_number_id: `pid-${digits}`,
    waba_id: 'waba', connection_method: 'embedded_signup', meta_access_token: 'enc:old', ...over };
  return one(`INSERT INTO whatsapp_channels (${Object.keys(row).join(',')}) VALUES (${Object.keys(row).map((_, i) => `$${i + 1}`).join(',')}) RETURNING id`, Object.values(row));
}
const startFirst = (s: Shop) => app<string>(`SELECT own_number_start_attempt($1,$2,$3,$4,'waba','enc:key',now() + interval '60 days','enc:pin','Shop')`, [s.id, s.owner, s.digits, s.pid]);
const setStatus = (id: string, status: string) => q('UPDATE whatsapp_channel_candidates SET status = $2 WHERE id = $1', [id, status]);
/** A shop that connected its own number through the real functions. */
async function connected(): Promise<Shop> {
  const shop = await makeShop();
  const attempt = await startFirst(shop);
  await setStatus(attempt, 'ready');
  shop.channel = (await app<Row>('SELECT own_number_connect($1,$2,$3)', [attempt, shop.id, shop.owner])).channel_id;
  return shop;
}
type Change = { shop: Shop; id: string; digits: string; pid: string; waba: string };
/** What the S7 start step will store. */
async function waitingChange(over: Row = {}, shop?: Shop): Promise<Change> {
  const s = shop ?? await connected();
  const digits = over.digits ?? newDigits(), pid = over.pid ?? `pid-${digits}`, waba = `waba-${digits}`;
  const id = await one(`INSERT INTO whatsapp_channel_candidates (business_id, connection_source, business_wa_method, provider, phone_number, phone_number_normalized,
    phone_number_id, waba_id, country_code, status, meta_access_token, encrypted_registration_pin, provider_state)
    VALUES ($1,$2,$3,$4,$5,$5,$6,$7,'NG',$8,'enc:k','enc:pin','{"registered": true}') RETURNING id`,
  [s.id, over.source ?? 'embedded_signup', over.method ?? 'transfer', over.provider ?? 'meta_cloud', digits, pid, waba, over.status ?? 'validating']);
  if (over.side !== false) {
    await q(`INSERT INTO own_number_attempts (attempt_id, initiated_by, kind, expires_at) VALUES ($1,$2,$3,clock_timestamp() + $4::interval)`,
      [id, over.owner ?? s.owner, over.kind ?? 'change', over.life ?? '24 hours']);
  }
  return { shop: s, id, digits, pid, waba };
}
const sideOf = async (id: string) => (await q('SELECT * FROM own_number_attempts WHERE attempt_id = $1', [id]))[0];
const statusOf = (id: string) => one('SELECT status FROM whatsapp_channel_candidates WHERE id = $1', [id]);
const seenAt = async (id: string) => (await sideOf(id))?.inbound_seen_at ?? null;
const SEEN = 'SELECT number_change_message_seen($1,$2,$3)';
const seen = (c: Change, over: Row = {}) => app<boolean>(SEEN, ['pid' in over ? over.pid : c.pid, 'waba' in over ? over.waba : c.waba, 'at' in over ? over.at : new Date()]);
const READY = 'SELECT number_change_ready($1,$2,$3)';
const ready = (c: Change, over: Row = {}) => app<boolean>(READY, ['id' in over ? over.id : c.id, over.shop ?? c.shop.id, over.owner ?? c.shop.owner]);
const proved = async (over: Row = {}) => { const c = await waitingChange(over); expect(await seen(c)).toBe(true); return c; };
/** As the leave and change steps will store it: the pass and the hold both end 30 days after the retirement. */
const retired = (c: { digits: string; pid: string }, business: string | null, age: string, reason = 'own_number_leave', keyErased = false) => q(`INSERT INTO own_number_retirements (channel_id, business_id, reason, digits, phone_number_id, retired_at, usable_until, quarantined_until, key_erased_at)
  VALUES (gen_random_uuid(),$1,$5,$2,$3, now() - $4::interval, now() - $4::interval + interval '30 days', now() - $4::interval + interval '30 days', CASE WHEN $6 THEN now() END)`, [business, c.digits, c.pid, age, reason, keyErased]);
/** Everything of this attempt and the shop that could change, except the time. */
const picture = async (c: Change) => JSON.stringify([
  await q('SELECT * FROM whatsapp_channel_candidates WHERE id = $1', [c.id]),
  (({ inbound_seen_at: _t, ...rest }) => rest)(await sideOf(c.id)),
  await q('SELECT * FROM businesses WHERE id = $1', [c.shop.id]), await q('SELECT * FROM whatsapp_channels WHERE business_id = $1', [c.shop.id]),
  await q('SELECT * FROM own_number_audit WHERE business_id = $1', [c.shop.id]),
]);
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

const net = vi.fn(async () => { throw new Error('no network in this test'); });
beforeAll(async () => { SHARED = await makeChannel({ channel_type: 'shared', connection_method: 'shared', business_id: null }); });
beforeEach(async () => {
  vi.stubEnv('ENABLE_OWN_NUMBER_CONNECT', 'true');
  vi.stubEnv('META_APP_SECRET', 'meta-app-secret');
  vi.stubGlobal('fetch', net);
  net.mockClear();
  onCall = () => false;
  m.logs = []; m.bot = []; m.service = service;
  m.owner = { auth: { getUser: async () => ({ data: { user: m.user } }) }, from: () => ({ select: () => ({ eq: (_c: string, id: string) => ({ eq: (_o: string, owner: string) => ({
    maybeSingle: async () => (onCall('businesses') ? { data: null, error: { message: 'down' } }
      : { data: (await q('SELECT id FROM businesses WHERE id = $1 AND owner_id = $2', [id, owner]))[0] ?? null, error: null }) }) }) }) }) };
  await q(`SELECT private.own_number_set_mode('everyone','test','test')`);
});
afterAll(async () => { vi.unstubAllEnvs(); vi.unstubAllGlobals(); await pool.end(); });

describe('migration and rights', () => {
  it('the catalog delta adds only these functions and matches the file', () => {
    expect(DELTA.migration_sha256).toBe(createHash('sha256').update(readFileSync(FILE)).digest('hex'));
    expect(DELTA.changes.map((c: Row) => [c.operation, c.identity.replace(/\(.*/, '')]).sort()).toEqual([
      ['add', 'function:private.number_change_open'], ['add', 'function:public.number_change_message_seen'], ['add', 'function:public.number_change_ready'],
      ['add', 'function:public.number_change_returns'],
    ]);
  });
  it.each(APP_FUNCTIONS)('%s: definer, empty search_path, postgres, service_role only', async fn => {
    expect((await q('SELECT prosecdef, proconfig, proowner::regrole::text AS owner FROM pg_proc WHERE oid = $1::regprocedure', [fn]))[0])
      .toEqual({ prosecdef: true, proconfig: ['search_path=""'], owner: 'postgres' });
    for (const role of ['anon', 'authenticated', 'service_role']) {
      expect([role, await one<boolean>(`SELECT has_function_privilege($1, $2::regprocedure, 'EXECUTE')`, [role, fn])]).toEqual([role, role === 'service_role']);
    }
    expect(await one<boolean>('SELECT coalesce(bool_or(a.grantee = 0), false) FROM pg_proc p, aclexplode(p.proacl) a WHERE p.oid = $1::regprocedure', [fn])).toBe(false);
  });
  it('the helper: not definer, no app role', async () => {
    expect((await q('SELECT prosecdef, proconfig FROM pg_proc WHERE oid = $1::regprocedure', [OWNER_FUNCTION]))[0]).toEqual({ prosecdef: false, proconfig: ['search_path=""'] });
    for (const role of ['anon', 'authenticated', 'service_role']) {
      expect([role, await one<boolean>(`SELECT has_function_privilege($1, $2::regprocedure, 'EXECUTE')`, [role, OWNER_FUNCTION])]).toEqual([role, false]);
    }
  });
  it('no digest() (DB-001), nothing restated (DB-002, DB-006), no table, policy or table grant', () => {
    const sql = readFileSync(FILE, 'utf8').replace(/--.*$/gm, '');
    expect(sql).not.toMatch(/digest\(|CREATE OR REPLACE|initialize_terminal_effects|finalize_payment_confirmation|ALTER |CREATE TABLE|POLICY|ON TABLE/);
  });
  it.each(['anon', 'authenticated'])('%s is really refused', async role => {
    for (const sql of [`SELECT number_change_message_seen('p','w',now())`, `SELECT number_change_ready(gen_random_uuid(),gen_random_uuid(),gen_random_uuid())`,
      `SELECT number_change_returns(gen_random_uuid(),gen_random_uuid(),gen_random_uuid())`, 'SELECT * FROM own_number_retirements',
      'SELECT private.number_change_open(gen_random_uuid())', 'SELECT inbound_seen_at FROM own_number_attempts', 'UPDATE own_number_attempts SET inbound_seen_at = now()']) {
      expect(await refusal(tx(c => c.query(sql), role))).toMatch(/permission denied/);
    }
  });
  it.each(['UPDATE own_number_attempts SET inbound_seen_at = now()', 'UPDATE own_number_attempts SET expires_at = now()', 'DELETE FROM own_number_attempts',
    'INSERT INTO own_number_attempts (attempt_id, initiated_by, kind, expires_at) VALUES (gen_random_uuid(), gen_random_uuid(), \'change\', now())',
    'SELECT * FROM own_number_retirements', 'SELECT private.number_change_open(gen_random_uuid())'])('service_role cannot: %s', async sql => {
    expect(await refusal(tx(c => c.query(sql), 'service_role'))).toMatch(/permission denied/);
  });
  it('RLS is on and without a policy on the table that holds the time', async () => {
    expect(await one<boolean>(`SELECT relrowsecurity FROM pg_class WHERE oid = 'own_number_attempts'::regclass`)).toBe(true);
    expect(await one<number>(`SELECT count(*)::int FROM pg_policies WHERE tablename = 'own_number_attempts'`)).toBe(0);
  });
  it('the rollback file removes everything of this migration, and the M565 rollback still runs after it', async () => {
    await tx(async c => {
      await c.query(ROLLBACK);
      expect((await c.query(`SELECT count(*)::int AS n FROM pg_proc WHERE proname LIKE 'number\\_change\\_%'`)).rows[0].n).toBe(0);
      await c.query(`SELECT private.own_number_set_mode('off','test','rollback'); DELETE FROM own_number_audit; DELETE FROM own_number_retirements; DELETE FROM own_number_attempts`);
      await c.query(readFileSync('docs/ops/565-own-number-objects-rollback.sql', 'utf8').replace(/^(BEGIN|COMMIT);$/gm, ''));
    }, undefined, false);
  });
});

describe('a message reaches the new number', () => {
  it('only the time is written', async () => {
    const c = await waitingChange();
    const before = await picture(c);
    const asked = Date.now();
    expect(await seen(c)).toBe(true);
    expect(Math.abs((await seenAt(c.id)).getTime() - asked)).toBeLessThan(60_000);
    expect(await picture(c)).toBe(before);
    expect(await statusOf(c.id)).toBe('validating');
  });
  it('the first time is kept', async () => {
    const c = await proved();
    const first = await seenAt(c.id);
    expect(await seen(c)).toBe(false);
    expect(await seenAt(c.id)).toEqual(first);
  });
  it('works with the switch and mode off, since it only notes a time', async () => {
    const c = await waitingChange();
    await q(`SELECT private.own_number_set_mode('off','test','test')`);
    expect(await seen(c)).toBe(true);
  });
  it.each<[string, Row]>([
    ['a first connect', { kind: 'first', life: '15 minutes' }],
    ['connect again', { kind: 'again' }],
    ['not yet waiting', { status: 'pending' }],
    ['already ready', { status: 'ready' }],
    ['failed or cancelled', { status: 'failed' }],
    ['ended', { life: '-1 second' }],
    ['no side row (old route)', { side: false }],
    ['typed number', { source: 'waaiio_hosted' }],
    ['coexist', { method: 'coexist' }],
    ['another provider', { provider: 'other' }],
  ])('not for: %s', async (_n, over) => {
    const c = await waitingChange(over);
    expect(await seen(c)).toBe(false);
    expect(await seenAt(c.id)).toBeNull();
  });
  it('not after 24 hours, whatever end is stored', async () => {
    const c = await waitingChange({ life: '30 days' });
    await q(`UPDATE own_number_attempts SET created_at = clock_timestamp() - interval '24 hours 1 second' WHERE attempt_id = $1`, [c.id]);
    expect(await seen(c)).toBe(false);
    await q(`UPDATE own_number_attempts SET created_at = clock_timestamp() - interval '23 hours 59 minutes' WHERE attempt_id = $1`, [c.id]);
    expect(await seen(c)).toBe(true);
  });
  it('not after the shop changed owner', async () => {
    const c = await waitingChange();
    await q('UPDATE businesses SET owner_id = $2 WHERE id = $1', [c.shop.id, await makeOwner()]);
    expect(await seen(c)).toBe(false);
  });
  it.each<[string, (c: Change) => Row]>([
    ['another phone id', () => ({ pid: 'other' })],
    ['no phone id', () => ({ pid: null })],
    ['an empty phone id', () => ({ pid: '' })],
    ['another account', () => ({ waba: 'other' })],
    ['no account', () => ({ waba: null })],
    ['no time', () => ({ at: null })],
    ['a message from before the attempt, delivered (again) now', () => ({ at: new Date(Date.now() - 60_000) })],
  ])('not with: %s', async (_n, over) => {
    const c = await waitingChange();
    expect(await seen(c, over(c))).toBe(false);
    expect(await seenAt(c.id)).toBeNull();
  });
  it('Meta’s whole seconds: a message in the second the attempt began counts', async () => {
    const c = await waitingChange();
    const at = new Date(Math.floor((await sideOf(c.id)).created_at.getTime() / 1000) * 1000);
    expect(await seen(c, { at: new Date(at.getTime() - 1000) })).toBe(false);
    expect(await seen(c, { at })).toBe(true);
  });

  describe('the phone id must belong to this attempt only', () => {
    it.each<[string, Row]>([
      ['an active number of another shop', {}],
      ['an inactive number', { is_active: false }],
      ['a number of no shop', { business: null }],
      ['a shared number', { channel_type: 'shared', connection_method: 'shared', business: null }],
    ])('%s with the same phone id, or the same digits', async (_n, { business, ...over }) => {
      for (const same of ['phone_number_id', 'phone_number']) {
        const c = await waitingChange();
        const other = business === null ? null : (await makeShop()).id;
        await makeChannel({ ...over, business_id: other, [same]: same === 'phone_number' ? c.digits : c.pid });
        expect(await seen(c)).toBe(false);
        expect(await seenAt(c.id)).toBeNull();
      }
    });
    it('the number the shop uses now is not touched', async () => {
      const shop = await connected();
      const c = await waitingChange({ pid: shop.pid }, shop);
      expect(await seen(c)).toBe(false);
      expect(await seenAt(c.id)).toBeNull();
    });
    it.each<[string, Row]>([['open', {}], ['a first connect', { kind: 'first', life: '15 minutes' }], ['of the old route', { side: false }], ['ready', { status: 'ready' }]])(
      'another attempt on it (%s): nobody is proved', async (_n, over) => {
        const a = await waitingChange();
        const b = await waitingChange({ ...over, pid: a.pid });
        await q('UPDATE whatsapp_channel_candidates SET waba_id = $2 WHERE id = $1', [b.id, a.waba]);
        expect(await seen(a)).toBe(false);
        expect(await seenAt(a.id)).toBeNull();
        await setStatus(b.id, 'failed');
        expect(await seen(a)).toBe(true);
      });
    it('another attempt that has ended does not stop it', async () => {
      const a = await waitingChange();
      await waitingChange({ pid: a.pid, life: '-1 second' });
      expect(await seen(a)).toBe(true);
    });
    it('left by another shop: not for 30 days', async () => {
      const c = await waitingChange(), other = await connected();
      await retired(c, other.id, '29 days');
      expect(await seen(c)).toBe(false);
      await q('DELETE FROM own_number_retirements WHERE business_id = $1', [other.id]);
      await retired(c, other.id, '31 days');
      expect(await seen(c)).toBe(true);
    });
    it('left by the same shop: at once (6.2)', async () => {
      const c = await waitingChange();
      await retired(c, c.shop.id, '1 day');
      expect(await seen(c)).toBe(true);
    });
  });

  describe('at the same moment', () => {
    it('20 messages: one is the first, one time', async () => {
      const c = await waitingChange();
      const out = await Promise.all(Array.from({ length: 20 }, () => seen(c)));
      expect(out.filter(Boolean)).toHaveLength(1);
      expect(await seenAt(c.id)).not.toBeNull();
    });
    it('a cancel that wins: nothing is recorded', async () => {
      const c = await waitingChange();
      expect(await racing(x => x.query(`UPDATE whatsapp_channel_candidates SET status = 'failed' WHERE id = $1`, [c.id]), () => seen(c))).toBe(false);
      expect(await seenAt(c.id)).toBeNull();
    });
    it('a cancel that waits for the message still cancels', async () => {
      const c = await waitingChange();
      await racing(x => x.query(SEEN, [c.pid, c.waba, new Date()]), () => setStatus(c.id, 'failed'));
      expect(await statusOf(c.id)).toBe('failed');
      expect(await ready(c)).toBe(false);
    });
    it('the attempt is deleted (a change that succeeded): nothing, no error', async () => {
      const c = await waitingChange();
      expect(await racing(x => x.query('DELETE FROM whatsapp_channel_candidates WHERE id = $1', [c.id]), () => seen(c))).toBe(false);
    });
  });
});

describe('ready', () => {
  it('only after the message', async () => {
    const c = await waitingChange();
    expect(await ready(c)).toBe(false);
    expect(await statusOf(c.id)).toBe('validating');
    expect(await seen(c)).toBe(true);
    expect(await ready(c)).toBe(true);
    expect(await statusOf(c.id)).toBe('ready');
  });
  it('asked again: the same answer; the attempt is not changed again', async () => {
    const c = await proved();
    await ready(c);
    const before = await picture(c);
    expect(await ready(c)).toBe(true);
    expect(await picture(c)).toBe(before);
  });
  it('a ready status alone is not proof', async () => {
    const c = await waitingChange({ status: 'ready' });
    expect(await ready(c)).toBe(false);
  });
  it('another owner, another shop, another attempt, a shop that is gone: no', async () => {
    const c = await proved(), other = await connected();
    expect(await ready(c, { owner: other.owner })).toBe(false);
    expect(await ready(c, { shop: other.id, owner: other.owner })).toBe(false);
    expect(await ready(c, { id: (await waitingChange()).id })).toBe(false);
    expect(await ready(c, { shop: randomUUID() })).toBe(false);
    expect(await ready(c, { id: null })).toBe(false);
    expect(await statusOf(c.id)).toBe('validating');
  });
  it('a new owner cannot go on with the old owner’s change, and the old owner cannot either', async () => {
    const c = await proved(), to = await makeOwner();
    await q('UPDATE businesses SET owner_id = $2 WHERE id = $1', [c.shop.id, to]);
    expect(await ready(c)).toBe(false);
    expect(await ready(c, { owner: to })).toBe(false);
  });
  it('ended: no', async () => {
    const c = await proved();
    await q(`UPDATE own_number_attempts SET created_at = clock_timestamp() - interval '24 hours 1 second' WHERE attempt_id = $1`, [c.id]);
    expect(await ready(c)).toBe(false);
    await q(`UPDATE own_number_attempts SET created_at = clock_timestamp(), expires_at = clock_timestamp() WHERE attempt_id = $1`, [c.id]);
    expect(await ready(c)).toBe(false);
  });
  it.each(['first', 'again'])('never moves a %s attempt, even with a time on it', async kind => {
    const c = await waitingChange({ kind });
    await q('UPDATE own_number_attempts SET inbound_seen_at = clock_timestamp() WHERE attempt_id = $1', [c.id]);
    expect(await ready(c)).toBe(false);
    expect(await statusOf(c.id)).toBe('validating');
  });
  it('an owner transfer, or a cancel, that wins at the same moment: no', async () => {
    const a = await proved(), to = await makeOwner();
    expect(await racing(x => x.query('UPDATE businesses SET owner_id = $2 WHERE id = $1', [a.shop.id, to]), () => ready(a))).toBe(false);
    const b = await proved();
    expect(await racing(x => x.query(`UPDATE whatsapp_channel_candidates SET status = 'failed' WHERE id = $1`, [b.id]), () => ready(b))).toBe(false);
    expect([await statusOf(a.id), await statusOf(b.id)]).toEqual(['validating', 'failed']);
  });
  it('20 at once: all true, once ready', async () => {
    const c = await proved();
    expect(await Promise.all(Array.from({ length: 20 }, () => ready(c)))).toEqual(Array(20).fill(true));
    expect(await statusOf(c.id)).toBe('ready');
  });
});

describe('first connect and the daily clean-up are as before', () => {
  it('a first connect still connects, needs no message, and gets no time', async () => {
    const shop = await makeShop();
    const id = await startFirst(shop);
    await setStatus(id, 'validating');
    expect(await app(SEEN, [shop.pid, 'waba', new Date()])).toBe(false);
    expect(await app(READY, [id, shop.id, shop.owner])).toBe(false);
    await setStatus(id, 'ready');
    expect(await app<Row>('SELECT own_number_connect($1,$2,$3)', [id, shop.id, shop.owner])).toMatchObject({ ok: true, case: 'first' });
  });
  it('a proved change cannot go through the first-connect function', async () => {
    const c = await proved();
    await ready(c);
    expect(await refusal(app('SELECT own_number_connect($1,$2,$3)', [c.id, c.shop.id, c.shop.owner]))).toBe('own_number:step_up_required');
  });
  it('a waiting change outlives 15 minutes, and after 24 hours its key is erased and it stops blocking', async () => {
    const c = await waitingChange();
    await q(`UPDATE whatsapp_channel_candidates SET created_at = now() - interval '23 hours' WHERE id = $1`, [c.id]);
    expect((await cleanUpOwnNumberAttempts()).complete).toBe(true);
    expect((await q('SELECT status, meta_access_token FROM whatsapp_channel_candidates WHERE id = $1', [c.id]))[0]).toEqual({ status: 'validating', meta_access_token: 'enc:k' });
    await q(`UPDATE own_number_attempts SET expires_at = clock_timestamp() - interval '1 second' WHERE attempt_id = $1`, [c.id]);
    expect((await cleanUpOwnNumberAttempts()).complete).toBe(true);
    expect((await q('SELECT status, failure_reason, meta_access_token, encrypted_registration_pin FROM whatsapp_channel_candidates WHERE id = $1', [c.id]))[0])
      .toEqual({ status: 'failed', failure_reason: 'attempt_expired', meta_access_token: null, encrypted_registration_pin: 'enc:pin' });
  });
});

const SENDER = '2348099990001';
const message = (over: Row = {}) => ({ id: `wamid.${randomUUID()}`, from: SENDER, timestamp: String(Math.floor(Date.now() / 1000)), type: 'text', text: { body: 'SECRET TEXT' }, ...over });

describe('which deliveries count', () => {
  const record = (c: Change, messages: Row[], over: Row = {}) =>
    recordNumberChangeMessage(service, { wabaId: c.waba, phoneNumberId: c.pid, displayPhone: `+${c.digits}`, messages, ...over });
  it.each(['text', 'image', 'audio', 'interactive', 'sticker', 'location'])('a %s from a person', async type => {
    const c = await waitingChange();
    await record(c, [message({ type })]);
    expect(await seenAt(c.id)).not.toBeNull();
  });
  it.each<[string, (c: Change) => Row[]]>([
    ['nothing', () => []],
    ['a system notice', () => [message({ type: 'system' })]],
    ['an unsupported type', () => [message({ type: 'unsupported' })]],
    ['no type', () => [message({ type: undefined })]],
    ['the number itself', c => [message({ from: c.digits })]],
    ['the number itself with a +', c => [message({ from: `+${c.digits}` })]],
    ['no sender', () => [message({ from: undefined })]],
    ['a sender that is no phone', () => [message({ from: 'abc' })]],
    ['no id', () => [message({ id: undefined })]],
    ['no time', () => [message({ timestamp: undefined })]],
    ['a time that is no time', () => [message({ timestamp: 'x' })]],
    ['a time in the future', () => [message({ timestamp: String(Math.floor(Date.now() / 1000) + 600) })]],
    ['a time before the attempt', () => [message({ timestamp: String(Math.floor(Date.now() / 1000) - 600) })]],
  ])('not: %s', async (_n, messages) => {
    const c = await waitingChange();
    await record(c, messages(c));
    expect(await seenAt(c.id)).toBeNull();
  });
  it('an old message and a new one in one delivery: the new one counts', async () => {
    const c = await waitingChange();
    await record(c, [message({ type: 'system' }), message(), message({ timestamp: '1700000000' })]);
    expect(await seenAt(c.id)).not.toBeNull();
  });
  it('no account or phone id: the database is not asked', async () => {
    const c = await waitingChange(), asked: string[] = [];
    onCall = name => { asked.push(name); return false; };
    await record(c, [message()], { wabaId: undefined });
    await record(c, [message()], { phoneNumberId: undefined });
    expect(asked).toEqual([]);
  });
  it('a database that does not answer: no throw, and nothing private in the log', async () => {
    const c = await waitingChange();
    onCall = name => name === 'number_change_message_seen';
    await record(c, [message()]);
    expect(m.logs).toEqual([['[OWN-NUMBER] message to a waiting number could not be recorded']]);
  });
});

describe('the Meta webhook', () => {
  const body = (c: { pid: string; waba: string; digits: string }, value: Row) => ({ object: 'whatsapp_business_account', entry: [{ id: c.waba, changes: [{ field: 'messages',
    value: { messaging_product: 'whatsapp', metadata: { display_phone_number: c.digits, phone_number_id: c.pid }, ...value } }] }] });
  async function deliver(payload: Row, signature?: string | null) {
    const raw = JSON.stringify(payload);
    const sign = signature === undefined ? `sha256=${createHmac('sha256', 'meta-app-secret').update(raw).digest('hex')}` : signature;
    const res = await webhook(new NextRequest('https://waaiio.test/api/webhook/meta-cloud', { method: 'POST', body: raw, headers: sign ? { 'x-hub-signature-256': sign } : {} }));
    return res.status;
  }
  const kept = async () => JSON.stringify([await one('SELECT count(*) FROM whatsapp_inbound_receipts'), await one('SELECT count(*) FROM bot_sessions'),
    await one('SELECT count(*) FROM message_send_attempts')]);
  const text = () => ({ messages: [message()] });

  it.each<[string, string | null]>([['no signature', null], ['a wrong signature', `sha256=${'0'.repeat(64)}`], ['a malformed signature', 'sha256=x'],
    ['another secret', 'sha256=' + createHmac('sha256', 'other').update('x').digest('hex')]])('%s: 401, the database is not asked', async (_n, signature) => {
    const c = await waitingChange(), asked: string[] = [];
    onCall = name => { asked.push(name); return false; };
    expect(await deliver(body(c, text()), signature)).toBe(401);
    expect(asked).toEqual([]);
    expect(await seenAt(c.id)).toBeNull();
  });
  it('no app secret on the server: 500, nothing recorded', async () => {
    vi.stubEnv('META_APP_SECRET', '');
    const c = await waitingChange();
    expect(await deliver(body(c, text()))).toBe(500);
    expect(await seenAt(c.id)).toBeNull();
  });
  it('signed, a real message to the waiting number: no bot, nothing sent, no receipt, nothing claimed', async () => {
    const c = await waitingChange(), before = await kept(), picBefore = await picture(c), asked: string[] = [];
    onCall = name => { asked.push(name); return false; };
    expect(await deliver(body(c, text()))).toBe(200);
    onCall = () => false;
    expect(await seenAt(c.id)).not.toBeNull();
    expect(asked).toContain('number_change_message_seen');
    expect(m.bot).toEqual([]);
    expect(net).not.toHaveBeenCalled();
    // The left-number lookup (S7, amendment 30) also asks; this number was never left, so it finds nothing.
    expect(asked.filter(name => !['whatsapp_channels', 'number_change_message_seen', 'own_number_retired_number'].includes(name))).toEqual([]);
    expect(await kept()).toBe(before);
    expect(await picture(c)).toBe(picBefore);
    expect(JSON.stringify(m.logs)).not.toMatch(new RegExp(`SECRET TEXT|${SENDER}`));
  });
  it('signed, a message to a number nobody waits for: 200, nothing recorded, no bot', async () => {
    const c = await waitingChange(), before = await kept(), digits = newDigits();
    expect(await deliver(body({ pid: `pid-${digits}`, waba: c.waba, digits }, text()))).toBe(200);
    expect(await seenAt(c.id)).toBeNull();
    expect(m.bot).toEqual([]);
    expect(net).not.toHaveBeenCalled();
    expect(await kept()).toBe(before);
  });
  it('signed, the time cannot be recorded: still 200, nothing written, and the next message records it', async () => {
    const c = await waitingChange();
    onCall = name => name === 'number_change_message_seen';
    expect(await deliver(body(c, text()))).toBe(200);
    onCall = () => false;
    expect(await seenAt(c.id)).toBeNull();
    expect(m.bot).toEqual([]);
    expect(JSON.stringify(m.logs)).not.toMatch(new RegExp(`SECRET TEXT|${SENDER}`));
    expect(await deliver(body(c, text()))).toBe(200);
    expect(await seenAt(c.id)).not.toBeNull();
  });
  it('signed, statuses only: nothing recorded', async () => {
    const c = await waitingChange();
    expect(await deliver(body(c, { statuses: [{ id: 'wamid.x', status: 'delivered', timestamp: String(Math.floor(Date.now() / 1000)) }] }))).toBe(200);
    expect(await seenAt(c.id)).toBeNull();
    expect(m.bot).toEqual([]);
  });
  it('a connected number works as before: receipt and bot, and a change of that shop gets no time', async () => {
    const shop = await connected();
    const c = await waitingChange({}, shop);
    const receipts = () => one<string>('SELECT count(*) FROM whatsapp_inbound_receipts WHERE channel_id = $1', [shop.channel]);
    expect(await deliver(body({ pid: shop.pid, waba: 'waba', digits: shop.digits }, text()))).toBe(200);
    expect(await receipts()).toBe('1');
    expect(m.bot).toHaveLength(1);
    expect(await seenAt(c.id)).toBeNull();
  });
});

describe('the status route', () => {
  const ask = async (businessId: unknown, origin: string | null = 'https://waaiio.test') => {
    const res = await statusRoute(new NextRequest('https://waaiio.test/api/whatsapp/number-change', { method: 'POST', body: JSON.stringify({ business_id: businessId }), headers: origin ? { origin } : {} }));
    return { status: res.status, body: await res.json() as Row, cache: res.headers.get('cache-control') };
  };
  const was = (c: Change, state: string) => ({ status: 200, cache: 'no-store', body: { state, attemptId: c.id, number: c.digits, endsAt: expect.any(String), returning: false } });
  it('preparing, waiting, ready: by the attempt, and the message moves it', async () => {
    const c = await waitingChange({ status: 'pending' });
    expect(await ask(c.shop.id)).toEqual(was(c, 'preparing'));
    await setStatus(c.id, 'validating');
    expect(await ask(c.shop.id)).toEqual(was(c, 'waiting'));
    expect(await statusOf(c.id)).toBe('validating');
    await seen(c);
    expect(await ask(c.shop.id)).toEqual(was(c, 'ready'));
    expect(await statusOf(c.id)).toBe('ready');
    expect(await ask(c.shop.id)).toEqual(was(c, 'ready'));
  });
  it('no key, PIN or account id in the answer', async () => {
    const c = await proved();
    expect(Object.keys((await ask(c.shop.id)).body).sort()).toEqual(['attemptId', 'endsAt', 'number', 'returning', 'state']);
  });
  it('going back to a number this shop left or changed from, inside its 30-day pass on the same phone id: said by the server', async () => {
    for (const [left, reason, age] of [[{}, 'own_number_leave', '1 day'], [{ digits: '99' }, 'own_number_change', '29 days']] as [Row, string, string][]) {
      const c = await waitingChange();
      await retired({ digits: c.digits, pid: c.pid, ...left }, c.shop.id, age, reason);
      expect(await ask(c.shop.id)).toEqual({ ...was(c, 'waiting'), body: { ...was(c, 'waiting').body, returning: true } });
      expect(await seen(c)).toBe(true);
      expect((await ask(c.shop.id)).body).toMatchObject({ state: 'ready', returning: true });
    }
  });
  it.each<[string, Row, string, string, boolean]>([
    ['after the pass (40 days)', {}, 'own_number_leave', '40 days', false],
    ['the pass ended a moment ago (30 days)', {}, 'own_number_change', '30 days 1 second', false],
    ['the key is erased', {}, 'own_number_leave', '1 day', true],
    ['taken back after a theft', {}, 'own_number_theft', '1 day', false],
    ['left by the support way out', {}, 'own_number_way_out', '1 day', false],
    ['same digits, another phone id (re-added at Meta)', { pid: 'other' }, 'own_number_leave', '1 day', false],
  ])('going back to a number this shop left, %s: no reply, so the page keeps the line', async (_n, left, reason, age, erased) => {
    const c = await waitingChange();
    await retired({ digits: c.digits, pid: c.pid, ...left }, c.shop.id, age, reason, erased);
    expect(await ask(c.shop.id)).toEqual(was(c, 'waiting'));
    expect(await seen(c)).toBe(true);
    expect((await ask(c.shop.id)).body).toMatchObject({ state: 'ready', returning: false });
  });
  it('not for another number of this shop, or the number left by another shop or by none', async () => {
    const c = await waitingChange(), other = await connected();
    m.user = { id: c.shop.owner };
    await retired({ digits: newDigits(), pid: 'x' }, c.shop.id, '1 day');
    await retired(c, other.id, '40 days');
    await retired(c, null, '40 days');
    expect((await ask(c.shop.id)).body).toMatchObject({ state: 'waiting', returning: false });
  });
  it('the database tells only the owner who started that change', async () => {
    const c = await waitingChange(), other = await connected(), RETURNS = 'SELECT number_change_returns($1,$2,$3)';
    await retired(c, c.shop.id, '1 day');
    expect(await app(RETURNS, [c.id, c.shop.id, c.shop.owner])).toBe(true);
    expect(await app(RETURNS, [c.id, c.shop.id, other.owner])).toBe(false);
    expect(await app(RETURNS, [c.id, other.id, other.owner])).toBe(false);
    expect(await app(RETURNS, [c.id, null, c.shop.owner])).toBe(false);
    const moved = await waitingChange(), to = await makeOwner();
    await retired(moved, moved.shop.id, '1 day');
    await q('UPDATE businesses SET owner_id = $2 WHERE id = $1', [moved.shop.id, to]);
    for (const owner of [moved.shop.owner, to]) expect(await app(RETURNS, [moved.id, moved.shop.id, owner])).toBe(false);
    await q(`UPDATE own_number_attempts SET kind = 'again' WHERE attempt_id = $1`, [c.id]);
    expect(await app(RETURNS, [c.id, c.shop.id, c.shop.owner])).toBe(false);
  });
  it('a ready status without the message waits', async () => {
    const c = await waitingChange({ status: 'ready' });
    expect((await ask(c.shop.id)).body.state).toBe('waiting');
  });
  it('ended, also when the stored end is too late; the end shown is 24 hours from the start', async () => {
    const c = await waitingChange({ life: '30 days' });
    const start = (await sideOf(c.id)).created_at.getTime();
    expect(Math.abs(Date.parse((await ask(c.shop.id)).body.endsAt) - start - 86_400_000)).toBeLessThan(2);
    await q(`UPDATE own_number_attempts SET created_at = clock_timestamp() - interval '25 hours' WHERE attempt_id = $1`, [c.id]);
    expect((await ask(c.shop.id)).body.state).toBe('ended');
  });
  it('it ended between the two reads: ended, not ready', async () => {
    const c = await proved();
    const real = m.service as { rpc: (n: string, a: Row) => unknown };
    m.service = { ...real, rpc: async (n: string, a: Row) => {
      if (n === 'number_change_ready') await q(`UPDATE businesses SET owner_id = $2 WHERE id = $1`, [c.shop.id, await makeOwner()]);
      return real.rpc(n, a);
    } };
    expect((await ask(c.shop.id)).body.state).toBe('ended');
    expect(await statusOf(c.id)).toBe('validating');
  });
  it('the answer of the change was lost: no open change, and the number the shop has now', async () => {
    const shop = await connected();
    expect((await ask(shop.id)).body).toEqual({ state: 'none', connected: shop.digits });
    // The change succeeded between the two reads.
    const c = await proved();
    const real = m.service as { rpc: (n: string, a: Row) => unknown };
    m.service = { ...real, rpc: async (n: string, a: Row) => {
      if (n === 'number_change_ready') {
        await q('DELETE FROM whatsapp_channel_candidates WHERE id = $1', [c.id]);
        await q('UPDATE whatsapp_channels SET phone_number = $2, phone_number_id = $3 WHERE id = $1', [c.shop.channel, c.digits, c.pid]);
      }
      return real.rpc(n, a);
    } };
    expect((await ask(c.shop.id)).body).toEqual({ state: 'none', connected: c.digits });
  });
  it.each(['first', 'again'])('a %s attempt is none of this page', async kind => {
    const c = await waitingChange({ kind });
    expect((await ask(c.shop.id)).body).toEqual({ state: 'none', connected: c.shop.digits });
  });
  it('the old owner’s change is not shown to the new owner', async () => {
    const c = await waitingChange(), to = await makeOwner();
    await q('UPDATE businesses SET owner_id = $2 WHERE id = $1', [c.shop.id, to]);
    m.user = { id: to };
    expect((await ask(c.shop.id)).body).toEqual({ state: 'none', connected: c.shop.digits });
  });
  it.each(['env', 'mode'])('%s off: said so, and nothing moves', async which => {
    const c = await proved();
    if (which === 'env') vi.stubEnv('ENABLE_OWN_NUMBER_CONNECT', '');
    else await q(`SELECT private.own_number_set_mode('off','test','test')`);
    expect(await ask(c.shop.id)).toMatchObject({ status: 503, body: { code: 'OWN_NUMBER_CONNECT_UNAVAILABLE' } });
    expect(await statusOf(c.id)).toBe('validating');
  });
  it('only its owner', async () => {
    const c = await proved();
    m.user = { id: await makeOwner() };
    expect(await ask(c.shop.id)).toMatchObject({ status: 403, body: { code: 'not_owner' } });
    m.user = null;
    const out = await ask(c.shop.id);
    expect(out).toMatchObject({ status: 401, body: { code: 'session_ended', error: 'Something went wrong. Please try again.' } });
    expect(JSON.stringify(out.body)).not.toMatch(/Unauthorized/);
    expect(await statusOf(c.id)).toBe('validating');
  });
  it('a request from another site, or without a shop id', async () => {
    const c = await proved();
    expect((await ask(c.shop.id, 'https://evil.example')).status).toBe(403);
    for (const bad of [undefined, 'x', 5, `${c.shop.id}'`]) expect((await ask(bad)).status).toBe(400);
    expect(await statusOf(c.id)).toBe('validating');
  });
  it.each(['businesses', 'whatsapp_channel_candidates', 'own_number_attempts', 'number_change_ready', 'number_change_returns'])('%s cannot be read: an error, never "none"', async name => {
    const c = await proved();
    onCall = n => n === name;
    expect(await ask(c.shop.id)).toMatchObject({ status: 503, body: { code: 'failed', error: 'Something went wrong. Please try again.' } });
  });
  it('the connected number cannot be read: an error', async () => {
    const shop = await connected();
    onCall = n => n === 'whatsapp_channels';
    expect((await ask(shop.id)).status).toBe(503);
  });
  it('numberChangeReady says no for an attempt that is not there', async () => {
    const shop = await connected();
    expect(await numberChangeReady(service, randomUUID(), shop.id, shop.owner)).toBe(false);
  });
});
