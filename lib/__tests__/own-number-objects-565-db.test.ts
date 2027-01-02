/**
 * M565 own-number connect and refresh — real PostgreSQL tests (own-number plan r5, slice S1b).
 *
 * The whole suite runs twice, on two databases with every migration applied:
 *   TEST_DATABASE_URL       like production: no M430, promote_channel_candidate as M391 made it
 *   TEST_DATABASE_URL_M430  like staging: M430 applied, staging's promote_channel_candidate body
 * and the connect path also runs on the two other combinations. The two bodies are compared with the
 * digests in the committed release locks. Functions are called as service_role, the app's role.
 *
 * This suite FAILS, never skips, without both databases. It must not share a database with another suite.
 */
import { createHash, randomUUID } from 'crypto';
import { readFileSync } from 'fs';
import pg from 'pg';
import { describe, it, expect, beforeAll, beforeEach, afterAll } from 'vitest';

const URLS = { production: process.env.TEST_DATABASE_URL || '', staging: process.env.TEST_DATABASE_URL_M430 || '' };
if (!URLS.production || !URLS.staging) throw new Error('TEST_DATABASE_URL and TEST_DATABASE_URL_M430 are required for the M565 tests');

const M391 = readFileSync('supabase/migrations/391_channel_candidate_system.sql', 'utf8');
const from391 = M391.indexOf('CREATE OR REPLACE FUNCTION public.promote_channel_candidate');
const BODY = {
  production: M391.slice(from391, M391.indexOf('$$;', from391) + 3),
  staging: readFileSync('lib/__tests__/fixtures/staging-promote-channel-candidate.sql', 'utf8'),
};
const CATALOG_QUERY = readFileSync('scripts/release-v3/catalog-v3.sql', 'utf8');
const rollbackFile = (name: string) => readFileSync(`docs/ops/${name}`, 'utf8').replace(/^(BEGIN|COMMIT);$/gm, '');
const ROLLBACK = rollbackFile('565-own-number-objects-rollback.sql');
/** Later migrations that use these objects are rolled back first. */
// Newest first: M595's transfer-hold functions read own_number_audit and own_number_retirements; M593's
// private.own_number_pass and M583's private.own_number_in_use read own_number_retirements.
// M606 (pay on delivery stage 1) restates cancel_stale_order_atomic, which M595's rollback checks, so it goes first.
// M612 replaces own_number_refresh and adds private.own_number_moves, which reads own_number_audit.
// M711 rewrites the M647/M651 prepare chain in place and drops its superseded overloads, which
// M651's own rollback grants EXECUTE on, so M711's rollback runs before it (#1608@r6 S3.1c).
// M723 (Waaiio Pay) rewrites cancel_stale_order_atomic in place, which M640's and M595's rollbacks check, so it goes first.
// M727 (Waaiio Pay slice 2a) rewrites cancel_order_immediate (checked by M640's rollback) and builds on M723, so it goes first of all.
const LATER_ROLLBACKS = rollbackFile('727-waaiio-pay-table-ordering-rollback.sql')
  + rollbackFile('723-waaiio-pay-table-bills-rollback.sql')
  + rollbackFile('711-customer-fee-web-shop-card-rollback.sql')
  + rollbackFile('651-web-bank-provider-credential-fence-rollback.sql')
  + rollbackFile('650-web-bank-proof-maintenance-rollback.sql')
  + rollbackFile('647-web-bank-service-authority-rollback.sql')
  + rollbackFile('644-web-bank-proof-authority-rollback.sql')
  + rollbackFile('640-web-bank-tender-authority-rollback.sql')
  + rollbackFile('612-own-number-refresh-new-account-rollback.sql')
  + rollbackFile('610-own-number-pass-digits-rollback.sql')
  + rollbackFile('606-pod-unpaid-order-protection-rollback.sql')
  + rollbackFile('600-own-number-give-back-rollback.sql')
  + rollbackFile('596-own-number-leave-change-rollback.sql')
  + rollbackFile('595-own-number-transfer-hold-rollback.sql')
  + rollbackFile('593-own-number-receipt-pass-rollback.sql')
  + rollbackFile('583-own-number-conversation-count-rollback.sql')
  + rollbackFile('568-own-number-step-up-rollback.sql');
const DELTA = JSON.parse(readFileSync('supabase/catalog-deltas/565_own_number_objects.json', 'utf8'));

const PROMOTE = 'function:public.promote_channel_candidate(p_candidate_id uuid, p_business_id uuid)';
const TABLES: Record<string, string[]> = {
  own_number_connect_mode: ['SELECT'], own_number_attempts: ['SELECT'], own_number_notice_addresses: ['SELECT'],
  own_number_health: ['INSERT', 'SELECT', 'UPDATE'],
  own_number_retirements: [], own_number_audit: [], own_number_counters: [], own_number_notice_proofs: [],
};
const APP_FUNCTIONS = [
  'public.own_number_precheck(uuid,uuid)',
  'public.own_number_start_attempt(uuid,uuid,text,text,text,text,timestamptz,text,text)',
  'public.own_number_connect(uuid,uuid,uuid,uuid)',
  'public.own_number_refresh(uuid,uuid,uuid,text,text,text,text,text,timestamptz)',
  'public.own_number_take(text,integer,interval)',
  'public.own_number_notice_prove(uuid,text,text,uuid)', 'public.own_number_notice_sync(uuid)', 'public.own_number_notice_old_told(uuid,text)',
];
const OWNER_FUNCTIONS = [
  'private.own_number_mode_allows(uuid)', 'private.own_number_usable_email(uuid)', 'private.own_number_shop_refusal(uuid,uuid)',
  'private.own_number_number_refusal(uuid,text,text)',
  'private.own_number_set_mode(text,text,text,uuid,timestamptz)',
];

let serial = 0;
const digitsOf = () => `23480${String(Date.now()).slice(-7)}${String(serial++).padStart(3, '0')}`.slice(0, 15);

describe.each(['production', 'staging'] as const)('M565 on a %s-like database', env => {
  const pool = new pg.Pool({ connectionString: URLS[env], max: 24 });
  const q = async <T = Record<string, unknown>>(sql: string, args: unknown[] = [], c: pg.Pool | pg.PoolClient = pool) =>
    (await c.query(sql, args)).rows as T[];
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
  /** One call as service_role, the way the app calls it. */
  const app = <T = Record<string, unknown>>(sql: string, args: unknown[] = []) =>
    tx(async c => Object.values((await c.query(sql, args)).rows[0])[0] as T, 'service_role');
  const refusal = async (p: Promise<unknown>) => { try { await p; return 'accepted'; } catch (e) { return (e as Error).message; } };

  const setMode = (mode: string, shop?: string, ends = '1 hour') => shop
    ? q(`SELECT private.own_number_set_mode($1, 'test', 'test', $2, clock_timestamp() + $3::interval)`, [mode, shop, ends])
    : q(`SELECT private.own_number_set_mode($1, 'test', 'test')`, [mode]);

  let SHARED = '';
  type Shop = { id: string; owner: string };
  async function makeShop(over: Record<string, unknown> = {}, notice = true): Promise<Shop> {
    const owner = randomUUID(), id = randomUUID();
    await q(`INSERT INTO auth.users (id, email) VALUES ($1, $2)`, [owner, `${owner}@test.example`]);
    const row: Record<string, unknown> = { id, name: 'm565', slug: `m565-${id}`, owner_id: owner, country_code: 'NG', address: '1 Test',
      city: 'T', neighborhood: 'T', phone: '+1', status: 'active', wa_method: 'shared', assigned_channel_id: SHARED, ...over };
    const keys = Object.keys(row);
    await q(`INSERT INTO businesses (${keys.join(',')}) VALUES (${keys.map((_, i) => `$${i + 1}`).join(',')})`, Object.values(row));
    if (notice) await prove(owner);
    return { id, owner };
  }
  /** The app's call after the owner entered a code or opened a link sent to that email. */
  const prove = (owner: string, email = `${owner}@test.example`, proof: string | null = randomUUID(), method: string | null = 'code') =>
    app<string>('SELECT own_number_notice_prove($1,$2,$3,$4)', [owner, email, method, proof]);
  async function makeChannel(over: Record<string, unknown> = {}): Promise<string> {
    const digits = digitsOf();
    const row: Record<string, unknown> = { country_code: 'NG', channel_type: 'dedicated', provider: 'meta_cloud', phone_number: digits,
      phone_number_id: `pid-${digits}`, waba_id: 'waba', connection_method: 'embedded_signup', meta_access_token: 'enc:old', ...over };
    const keys = Object.keys(row);
    return one(`INSERT INTO whatsapp_channels (${keys.join(',')}) VALUES (${keys.map((_, i) => `$${i + 1}`).join(',')}) RETURNING id`, Object.values(row));
  }
  const retire = (channel: string, shop: string | null, digits: string, pid: string, quarantine = '30 days', over: Record<string, unknown> = {}) =>
    q(`INSERT INTO own_number_retirements (channel_id, business_id, reason, digits, phone_number_id, quarantined_until, usable_until)
       VALUES ($1, $2, $3, $4, $5, clock_timestamp() + $6::interval, clock_timestamp() + $7::interval)`,
    [channel, shop, over.reason ?? 'own_number_leave', digits, pid, quarantine, over.usable ?? '30 days']);

  type Num = { digits: string; pid: string };
  const number = (): Num => { const digits = digitsOf(); return { digits, pid: `pid-${digits}` }; };
  const start = (shop: Shop, n: Num = number(), over: { phone?: string; pid?: string; waba?: string; key?: string; pin?: string; owner?: string } = {}) =>
    app<string>(`SELECT own_number_start_attempt($1,$2,$3,$4,$5,$6,now() + interval '60 days',$7,'My Shop')`,
      [shop.id, over.owner ?? shop.owner, over.phone ?? `+${n.digits}`, over.pid ?? n.pid, over.waba ?? 'waba', over.key ?? 'enc:new', over.pin ?? 'enc:pin']);
  const ready = (attempt: string) => q(`UPDATE whatsapp_channel_candidates SET status = 'ready' WHERE id = $1`, [attempt]);
  async function readyAttempt(shop: Shop, n: Num = number()) { const a = await start(shop, n); await ready(a); return a; }
  const CONNECT = 'SELECT own_number_connect($1,$2,$3)';
  const connect = (attempt: string, shop: Shop, owner = shop.owner) =>
    app<{ ok: boolean; case: string; channel_id: string }>(CONNECT, [attempt, shop.id, owner]);
  async function connected() {
    const shop = await makeShop(), n = number();
    const channel = (await connect(await readyAttempt(shop, n), shop)).channel_id;
    return { shop, n, channel };
  }
  type Refresh = { owner?: string; channel?: string; phone?: string | null; pid?: string | null; waba?: string | null; old?: string | null; key?: string | null };
  const refresh = (s: { shop: Shop; n: Num; channel: string }, o: Refresh = {}) =>
    app<{ ok: boolean }>(`SELECT own_number_refresh($1,$2,$3,$4,$5,$6,$7,$8,now() + interval '90 days')`, [s.shop.id, o.owner ?? s.shop.owner,
      o.channel ?? s.channel, o.phone === undefined ? `+${s.n.digits}` : o.phone, o.pid === undefined ? s.n.pid : o.pid,
      o.waba === undefined ? 'waba' : o.waba, o.old === undefined ? 'enc:new' : o.old, o.key === undefined ? 'enc:newer' : o.key]);
  const key = (channel: string) => one<string | null>('SELECT meta_access_token FROM whatsapp_channels WHERE id=$1', [channel]);
  /** Everything a refused connect must leave as it was. */
  const state = async (shop: Shop, attempt: string) => JSON.stringify(await q(`SELECT b.wa_method, b.assigned_channel_id, b.whatsapp_channel_id, b.updated_at,
      (SELECT to_jsonb(c) FROM whatsapp_channel_candidates c WHERE c.id = $2) AS attempt,
      (SELECT to_jsonb(s) FROM own_number_attempts s WHERE s.attempt_id = $2) AS side,
      (SELECT count(*) FROM whatsapp_channels c WHERE c.business_id = b.id) AS channels,
      (SELECT count(*) FROM own_number_audit a WHERE a.business_id = b.id AND a.action = 'connect') AS audits
    FROM businesses b WHERE b.id = $1`, [shop.id, attempt]));
  async function refusedConnect(shop: Shop, attempt: string, call: () => Promise<unknown> = () => connect(attempt, shop)) {
    const before = await state(shop, attempt);
    const why = await refusal(call());
    expect(await state(shop, attempt)).toBe(before);
    return why;
  }
  const waiting = async (c: pg.PoolClient, n = 1) => { // until n other sessions wait for a lock
    for (let i = 0; i < 200; i++) {
      const r = await c.query(`SELECT count(*)::int AS n FROM pg_stat_activity WHERE datname = current_database() AND wait_event_type = 'Lock'`);
      if (r.rows[0].n >= n) return;
      await new Promise(f => setTimeout(f, 25));
    }
    throw new Error('the other session never waited');
  };
  /** Runs `change` in an open transaction, starts `call`, waits until it blocks, then commits. */
  async function racing(change: (c: pg.PoolClient) => Promise<unknown>, call: () => Promise<unknown>) {
    const c = await pool.connect();
    try {
      await c.query('BEGIN');
      await change(c);
      const result = refusal(call());
      await waiting(c);
      await c.query('COMMIT');
      return await result;
    } finally { await c.query('ROLLBACK'); c.release(); }
  }

  beforeAll(async () => {
    if (env === 'staging') await q(BODY.staging);
    SHARED = await makeChannel({ channel_type: 'shared', connection_method: 'shared', business_id: null });
  });
  beforeEach(async () => { await setMode('everyone'); });
  afterAll(async () => { await pool.end(); });

  describe('the database under test', () => {
    it('has M430 exactly where it should', async () => {
      expect(await one(`SELECT to_regprocedure('public.transition_to_shared(uuid)') IS NOT NULL`)).toBe(env === 'staging');
    });
    it('runs the promote body recorded in the release lock', async () => {
      const lock = JSON.parse(readFileSync(`scripts/release-v3/lock-catalog-${env}.json`, 'utf8')).objects;
      const [row] = await q<{ digest: string }>(`SELECT digest FROM (${CATALOG_QUERY.replace(/;\s*$/, '')}) x WHERE identity = $1`, [PROMOTE]);
      expect(row.digest).toBe(lock[PROMOTE]);
    });
    it('the catalog delta only adds own_number objects', () => {
      expect(DELTA.changes.length).toBeGreaterThan(0);
      for (const c of DELTA.changes) {
        expect(c.operation).toBe('add');
        expect(c.identity).toMatch(/^(table|column|constraint|index|function):(public|private)\.own_number_/);
      }
      expect(DELTA.migration_sha256).toBe(createHash('sha256').update(readFileSync('supabase/migrations/565_own_number_objects.sql')).digest('hex'));
    });
    it('promote_channel_candidate still works for an attempt with no side row (old app, mode off)', async () => {
      await setMode('off');
      const shop = await makeShop(), n = number();
      const id = await one(`INSERT INTO whatsapp_channel_candidates (business_id, connection_source, phone_number, phone_number_normalized, phone_number_id, waba_id,
        country_code, status, expected_assigned_channel_id, expected_wa_method) VALUES ($1,'waaiio_hosted',$2,$2,$3,'w','NG','ready',$4,'shared') RETURNING id`, [shop.id, n.digits, n.pid, SHARED]);
      expect(await app('SELECT promote_channel_candidate($1,$2)', [id, shop.id])).toMatchObject({ ok: true });
    });
  });

  describe('rights', () => {
    const PRIVS = ['DELETE', 'INSERT', 'REFERENCES', 'SELECT', 'TRIGGER', 'TRUNCATE', 'UPDATE'];
    it.each(Object.keys(TABLES))('%s: RLS on, no policy, exact grants', async table => {
      expect(await one('SELECT relrowsecurity FROM pg_class WHERE oid = $1::regclass', [table])).toBe(true);
      expect(await one<number>('SELECT count(*)::int FROM pg_policies WHERE tablename = $1', [table])).toBe(0);
      for (const role of ['anon', 'authenticated', 'service_role']) {
        const have = (await q<{ p: string }>(`SELECT p FROM unnest($1::text[]) p WHERE has_table_privilege($2, $3::regclass, p) ORDER BY 1`, [PRIVS, role, table])).map(r => r.p);
        expect([role, have]).toEqual([role, role === 'service_role' ? TABLES[table] : []]);
      }
    });
    it.each(APP_FUNCTIONS)('%s: definer, empty search_path, service_role only', async fn => {
      const [r] = await q(`SELECT prosecdef, proconfig, proowner::regrole::text AS owner FROM pg_proc WHERE oid = $1::regprocedure`, [fn]);
      expect(r).toEqual({ prosecdef: true, proconfig: ['search_path=""'], owner: 'postgres' });
      for (const role of ['anon', 'authenticated', 'service_role']) {
        expect([role, await one('SELECT has_function_privilege($1, $2::regprocedure, $3)', [role, fn, 'EXECUTE'])]).toEqual([role, role === 'service_role']);
      }
      expect(await one(`SELECT coalesce(bool_or(a.grantee = 0), false) FROM pg_proc p, aclexplode(p.proacl) a WHERE p.oid = $1::regprocedure`, [fn])).toBe(false);
    });
    it.each(OWNER_FUNCTIONS)('%s: not definer, no app role', async fn => {
      const [r] = await q(`SELECT prosecdef, proconfig FROM pg_proc WHERE oid = $1::regprocedure`, [fn]);
      expect(r).toEqual({ prosecdef: false, proconfig: ['search_path=""'] });
      for (const role of ['anon', 'authenticated', 'service_role']) {
        expect([role, await one('SELECT has_function_privilege($1, $2::regprocedure, $3)', [role, fn, 'EXECUTE'])]).toEqual([role, false]);
      }
    });
    it.each(['anon', 'authenticated'])('%s is really refused', async role => {
      const id = randomUUID();
      for (const sql of ['SELECT * FROM own_number_connect_mode', 'SELECT * FROM own_number_notice_addresses', 'SELECT * FROM own_number_audit',
        `SELECT own_number_connect('${id}','${id}','${id}')`, `SELECT own_number_refresh('${id}','${id}','${id}','1','1','1','1','1',now())`,
        `SELECT own_number_take('k',1,interval '1 day')`, `SELECT own_number_precheck('${id}','${id}')`]) {
        expect(await refusal(tx(c => c.query(sql), role))).toMatch(/permission denied/);
      }
    });
    it.each([
      `UPDATE own_number_connect_mode SET mode = 'everyone'`, 'DELETE FROM own_number_connect_mode', `SELECT private.own_number_set_mode('everyone','x','y')`,
      'SELECT * FROM own_number_notice_proofs', `INSERT INTO own_number_notice_proofs (proof_id, owner_id, method) VALUES (gen_random_uuid(), gen_random_uuid(), 'code')`, 'DELETE FROM own_number_notice_addresses', 'SELECT * FROM own_number_retirements', 'DELETE FROM own_number_retirements', 'SELECT * FROM own_number_audit',
      `INSERT INTO own_number_audit (action, actor) VALUES ('x','x')`, 'DELETE FROM own_number_audit', `UPDATE own_number_notice_addresses SET email = 'x'`,
      `UPDATE own_number_attempts SET initiated_by = gen_random_uuid()`, 'SELECT * FROM own_number_counters', 'DELETE FROM own_number_health',
    ])('service_role cannot: %s', async sql => {
      expect(await refusal(tx(c => c.query(sql), 'service_role'))).toMatch(/permission denied/);
    });
    it('service_role can read and write health, and read the mode', async () => {
      const ch = randomUUID();
      await tx(async c => {
        await c.query(`INSERT INTO own_number_health (channel_id, business_id, status, reason_code) VALUES ($1,$1,'blocked','x')`, [ch]);
        await c.query(`UPDATE own_number_health SET status = 'ok' WHERE channel_id = $1`, [ch]);
        expect((await c.query('SELECT mode FROM own_number_connect_mode')).rows).toEqual([{ mode: 'everyone' }]);
      }, 'service_role');
    });
  });

  describe('mode', () => {
    const allowed = async (shop: Shop) => app<{ allowed: boolean; reason: string | null }>('SELECT own_number_precheck($1,$2)', [shop.id, shop.owner]);
    it('off refuses; everyone allows; the change is in the audit', async () => {
      const shop = await makeShop();
      await setMode('off');
      expect(await allowed(shop)).toEqual({ allowed: false, reason: 'mode_off' });
      await setMode('everyone');
      expect(await allowed(shop)).toEqual({ allowed: true, reason: null });
      expect((await q(`SELECT actor, details->>'from' AS f, details->>'to' AS t, details->>'reason' AS r FROM own_number_audit WHERE action='mode_set' ORDER BY created_at DESC LIMIT 1`))[0])
        .toEqual({ actor: 'test', f: 'off', t: 'everyone', r: 'test' });
    });
    it('one_shop allows only that shop', async () => {
      const shop = await makeShop(), other = await makeShop();
      await setMode('one_shop', shop.id);
      expect((await allowed(shop)).allowed).toBe(true);
      expect(await allowed(other)).toEqual({ allowed: false, reason: 'mode_off' });
    });
    it('one_shop ends by itself, by the current clock, also inside an older transaction', async () => {
      const shop = await makeShop();
      const attempt = await readyAttempt(shop);
      await setMode('one_shop', shop.id, '700 milliseconds');
      expect((await allowed(shop)).allowed).toBe(true);
      const why = await refusedConnect(shop, attempt, () => tx(async c => {
        expect((await c.query('SELECT now() < ends_at AS t FROM own_number_connect_mode')).rows[0].t).toBe(true);
        await c.query('SELECT pg_sleep(1)');
        expect((await c.query('SELECT now() < ends_at AS t FROM own_number_connect_mode')).rows[0].t).toBe(true);
        return c.query(CONNECT, [attempt, shop.id, shop.owner]);
      }, 'service_role'));
      expect(why).toBe('own_number:mode_off');
      expect((await allowed(shop)).reason).toBe('mode_off');
    });
    it('one_shop needs that owner\'s proved address; everyone and off need none', async () => {
      const shop = await makeShop({}, false);
      expect(await refusal(setMode('one_shop', shop.id))).toBe('own_number:notice_address_missing');
      await prove(shop.owner);
      expect(await refusal(setMode('one_shop', shop.id))).toBe('accepted');
      await tx(async c => {
        await c.query('DELETE FROM own_number_notice_addresses');
        for (const m of ['everyone', 'off']) await c.query('SELECT private.own_number_set_mode($1, $2, $2)', [m, 'op']);
      }, undefined, false);
    });
    it('a missing row is off', async () => {
      const shop = await makeShop();
      await tx(async c => {
        await c.query('DELETE FROM own_number_connect_mode');
        expect((await c.query('SELECT own_number_precheck($1,$2) AS r', [shop.id, shop.owner])).rows[0].r.reason).toBe('mode_off');
      }, undefined, false);
    });
    it.each([
      ['more than 2 hours', `'one_shop','op','why',$1,clock_timestamp() + interval '2 hours 1 minute'`, /window/],
      ['a past end', `'one_shop','op','why',$1,clock_timestamp() - interval '1 second'`, /future_end/],
      ['no end', `'one_shop','op','why',$1`, /future_end/],
      ['an unknown shop', `'one_shop','op','why',gen_random_uuid(),clock_timestamp() + interval '1 hour' + ($1::uuid IS NULL)::int * interval '1 hour'`, /future_end/],
      ['everyone with a shop', `'everyone','op','why',$1`, /shape/],
      ['an unknown mode', `'test',$1::text,'why'`, /mode_check/],
      ['no mode', `NULL,$1::text,'why'`, /null value/],
      ['no operator', `'everyone',' ',$1::text`, /operator_and_reason/],
      ['no reason', `'everyone',$1::text,NULL`, /operator_and_reason/],
    ])('refuses %s and keeps the mode', async (_n, args, why) => {
      const shop = await makeShop();
      await setMode('off');
      expect(await refusal(q(`SELECT private.own_number_set_mode(${args})`, [shop.id]))).toMatch(why);
      expect(await one('SELECT mode FROM own_number_connect_mode')).toBe('off');
    });
  });

  describe('start an attempt', () => {
    it('stores digits only, the current pointers and who started it; 15 minutes', async () => {
      const shop = await makeShop(), n = number();
      const id = await start(shop, n, { phone: `+${n.digits.slice(0, 3)} ${n.digits.slice(3, 6)}-${n.digits.slice(6)}` });
      const [r] = await q(`SELECT c.phone_number, c.phone_number_normalized, c.status, c.connection_source, c.business_wa_method, c.expected_assigned_channel_id,
        c.expected_whatsapp_channel_id, c.expected_wa_method, c.replacing_dedicated_channel_id, c.country_code, s.initiated_by, s.kind, s.inbound_seen_at,
        s.expires_at BETWEEN clock_timestamp() + interval '14 minutes' AND clock_timestamp() + interval '15 minutes' AS life
        FROM whatsapp_channel_candidates c JOIN own_number_attempts s ON s.attempt_id = c.id WHERE c.id = $1`, [id]);
      expect(r).toEqual({ phone_number: n.digits, phone_number_normalized: n.digits, status: 'pending', connection_source: 'embedded_signup', business_wa_method: 'transfer',
        expected_assigned_channel_id: SHARED, expected_whatsapp_channel_id: null, expected_wa_method: 'shared', replacing_dedicated_channel_id: null, country_code: 'NG',
        initiated_by: shop.owner, kind: 'first', inbound_seen_at: null, life: true });
    });
    it('accepts a shop whose second pointer is the same shared row', async () => {
      expect(await start(await makeShop({ whatsapp_channel_id: SHARED }))).toBeTruthy();
    });
    it.each([
      ['pending', 'shop_not_active'], ['suspended', 'shop_not_active'],
    ])('refuses a %s shop', async (status, why) => {
      expect(await refusal(start(await makeShop({ status })))).toBe(`own_number:${why}`);
    });
    it('refuses a messaging-suspended shop, a stranger, an unknown shop and mode off', async () => {
      const shop = await makeShop();
      expect(await refusal(start(await makeShop({ messaging_suspended: true })))).toBe('own_number:shop_suspended');
      expect(await refusal(start(shop, number(), { owner: randomUUID() }))).toBe('own_number:not_owner');
      expect(await refusal(start({ id: randomUUID(), owner: shop.owner }))).toBe('own_number:not_owner');
      await setMode('off');
      expect(await refusal(start(shop))).toBe('own_number:mode_off');
    });
    it.each([
      ['too short', { phone: '1234' }], ['letters only', { phone: 'abc' }], ['empty phone id', { pid: ' ' }], ['long phone id', { pid: 'x'.repeat(65) }],
      ['empty account', { waba: '' }], ['empty key', { key: '' }], ['empty pin', { pin: '' }], ['leading zero', { phone: '08012345678' }],
    ])('refuses a bad number: %s', async (_n, over) => {
      expect(await refusal(start(await makeShop(), number(), over))).toBe('own_number:invalid_number');
    });
    it('one open attempt per shop and per number', async () => {
      const shop = await makeShop(), other = await makeShop(), n = number();
      await start(shop, n);
      expect(await refusal(start(shop))).toBe('own_number:attempt_in_progress');
      expect(await refusal(start(other, n, { pid: 'another-id' }))).toBe('own_number:attempt_in_progress');
    });
    it.each([[true, 'enc:pin'], [false, null]])('an expired attempt stops blocking; key erased; PIN kept only if registered (%s)', async (registered, pin) => {
      const shop = await makeShop(), other = await makeShop(), n = number(), n2 = number();
      const old = await start(shop, n), blocked = await start(other, n2);
      await q(`UPDATE whatsapp_channel_candidates SET provider_state = $2 WHERE id = ANY($1)`, [[old, blocked], JSON.stringify({ registered })]);
      await q(`UPDATE own_number_attempts SET expires_at = clock_timestamp() - interval '1 second' WHERE attempt_id = ANY($1)`, [[old, blocked]]);
      expect(await start(shop, n2)).toBeTruthy();
      for (const id of [old, blocked]) {
        expect((await q('SELECT status, failure_reason, meta_access_token, encrypted_registration_pin FROM whatsapp_channel_candidates WHERE id = $1', [id]))[0])
          .toEqual({ status: 'failed', failure_reason: 'expired', meta_access_token: null, encrypted_registration_pin: pin });
      }
    });
    it('deleting the attempt deletes its side row', async () => {
      const id = await start(await makeShop());
      await q('DELETE FROM whatsapp_channel_candidates WHERE id = $1', [id]);
      expect(await one<number>('SELECT count(*)::int FROM own_number_attempts WHERE attempt_id = $1', [id])).toBe(0);
    });
    it('two starts of one shop at once: one wins', async () => {
      const shop = await makeShop();
      const out = await Promise.all([1, 2, 3, 4].map(() => refusal(start(shop))));
      expect(out.filter(o => o === 'accepted')).toHaveLength(1);
      expect(out.filter(o => o === 'own_number:attempt_in_progress')).toHaveLength(3);
    });
  });

  describe('which shops and numbers are refused (start and connect)', () => {
    /** The refusal from start, and from connect for an attempt that was fine when it started. */
    async function both(shop: Shop, n: Num, block: () => Promise<unknown>) {
      const attempt = await readyAttempt(shop, n);
      await block();
      const atConnect = await refusedConnect(shop, attempt);
      await q('DELETE FROM whatsapp_channel_candidates WHERE id = $1', [attempt]);
      expect(await refusal(start(shop, n))).toBe(atConnect);
      return atConnect;
    }
    it.each([
      ['another shop, active', 'number_in_use', (o: Shop, n: Num) => makeChannel({ business_id: o.id, phone_number: n.digits })],
      ['another shop, inactive', 'number_in_use', (o: Shop, n: Num) => makeChannel({ business_id: o.id, phone_number: n.digits, is_active: false })],
      ['another shop, inactive, written with + and spaces', 'number_in_use', (o: Shop, n: Num) => makeChannel({ business_id: o.id, phone_number: `+${n.digits.slice(0, 3)} ${n.digits.slice(3)}`, is_active: false })],
      ['a row with no shop, active', 'number_in_use', (_o: Shop, n: Num) => makeChannel({ business_id: null, phone_number: n.digits })],
      ['a row with no shop, inactive', 'number_in_use', (_o: Shop, n: Num) => makeChannel({ business_id: null, phone_number: n.digits, is_active: false })],
      ['a shared row', 'number_in_use', (_o: Shop, n: Num) => makeChannel({ channel_type: 'shared', connection_method: 'shared', phone_number: n.digits })],
      ['same Meta phone id, other digits', 'number_in_use', (o: Shop, n: Num) => makeChannel({ business_id: o.id, phone_number_id: n.pid })],
      ['same Meta phone id on a shared row', 'number_in_use', (_o: Shop, n: Num) => makeChannel({ channel_type: 'shared', connection_method: 'shared', phone_number_id: n.pid })],
      ['quarantined digits (day 29)', 'number_quarantined', async (o: Shop, n: Num) => retire(randomUUID(), o.id, n.digits, 'x', '1 day')],
      ['quarantined phone id (day 29)', 'number_quarantined', async (o: Shop, n: Num) => retire(randomUUID(), o.id, '1', n.pid, '1 day')],
      ['quarantined, shop unknown', 'number_quarantined', async (_o: Shop, n: Num) => retire(randomUUID(), null, n.digits, 'x')],
      ['quarantined after theft (pass already closed)', 'number_quarantined', async (o: Shop, n: Num) => retire(randomUUID(), o.id, n.digits, 'x', '30 days', { reason: 'own_number_theft', usable: '0 seconds' })],
      ['a retired row that is active again', 'number_in_use', async (o: Shop, n: Num) => retire(await makeChannel({ business_id: o.id, phone_number: n.digits }), o.id, n.digits, 'x', '-1 day')],
    ])('%s: %s', async (_n, why, block) => {
      const shop = await makeShop(), other = await makeShop(), n = number();
      expect(await both(shop, n, () => block(other, n))).toBe(`own_number:${why}`);
    });
    it('day 31: another shop may use a left number (its retired row keeps no phone)', async () => {
      const shop = await makeShop(), other = await makeShop(), n = number();
      await retire(await makeChannel({ business_id: other.id, phone_number: null, phone_number_id: n.pid, is_active: false }), other.id, n.digits, n.pid, '-1 day');
      expect(await connect(await readyAttempt(shop, n), shop)).toMatchObject({ ok: true });
    });
    it('deleting the retired channel does not delete the block', async () => {
      const shop = await makeShop(), other = await makeShop(), n = number();
      const ch = await makeChannel({ business_id: other.id, phone_number: null, is_active: false });
      await retire(ch, other.id, n.digits, n.pid);
      await q('DELETE FROM whatsapp_channels WHERE id = $1', [ch]);
      expect(await refusal(start(shop, n))).toBe('own_number:number_quarantined');
    });
    it.each([
      ['own waaiio_hosted row', 'support_required', (s: Shop) => makeChannel({ business_id: s.id, connection_method: 'waaiio_hosted' })],
      ['old own row with no retirement record', 'support_required', (s: Shop) => makeChannel({ business_id: s.id, is_active: false })],
      ['own row with no method', 'support_required', (s: Shop) => makeChannel({ business_id: s.id, connection_method: null, is_active: false })],
      ['an active own-number row', 'already_connected', (s: Shop) => makeChannel({ business_id: s.id })],
      ['left before (connect again needs a code)', 'step_up_required', async (s: Shop) => retire(await makeChannel({ business_id: s.id, phone_number: null, is_active: false }), s.id, digitsOf(), 'old')],
      ['left before, row deleted', 'step_up_required', async (s: Shop) => retire(randomUUID(), s.id, digitsOf(), 'old')],
      ['left before, retirement without a shop', 'step_up_required', async (s: Shop) => retire(await makeChannel({ business_id: s.id, phone_number: null, is_active: false }), null, digitsOf(), 'old')],
      ['one retired and one unexplained row', 'support_required', async (s: Shop) => { await retire(await makeChannel({ business_id: s.id, phone_number: null, is_active: false }), s.id, digitsOf(), 'old'); await makeChannel({ business_id: s.id, is_active: false }); }],
      ['not on shared', 'support_required', (s: Shop) => q(`UPDATE businesses SET wa_method = 'transfer' WHERE id = $1`, [s.id])],
      ['no method', 'support_required', (s: Shop) => q(`UPDATE businesses SET wa_method = NULL WHERE id = $1`, [s.id])],
      ['no shared number', 'support_required', (s: Shop) => q(`UPDATE businesses SET status = 'active', wa_method = 'own_phone', assigned_channel_id = NULL WHERE id = $1`, [s.id])],
      ['pointer to a dedicated row', 'support_required', async (s: Shop) => q(`UPDATE businesses SET assigned_channel_id = $2 WHERE id = $1`, [s.id, await makeChannel()])],
      ['the two pointers differ', 'support_required', async (s: Shop) => q(`UPDATE businesses SET whatsapp_channel_id = $2 WHERE id = $1`, [s.id, await makeChannel({ channel_type: 'shared', connection_method: 'shared' })])],
      ['suspended', 'shop_not_active', (s: Shop) => q(`UPDATE businesses SET status = 'suspended' WHERE id = $1`, [s.id])],
      ['messaging suspended', 'shop_suspended', (s: Shop) => q(`UPDATE businesses SET messaging_suspended = true WHERE id = $1`, [s.id])],
      ['owner without a notice address', 'notice_email_required', (s: Shop) => q('DELETE FROM own_number_notice_addresses WHERE owner_id = $1', [s.owner])],
      ['mode off', 'mode_off', () => setMode('off')],
    ])('shop: %s: %s', async (_n, why, block) => {
      const shop = await makeShop();
      expect(await both(shop, number(), () => Promise.resolve(block(shop)))).toBe(`own_number:${why}`);
      expect(await app('SELECT own_number_precheck($1,$2)', [shop.id, shop.owner])).toEqual({ allowed: false, reason: why });
    });
  });

  describe('connect', () => {
    it('moves the shop to its own number, keeps the PIN, writes the audit, removes the attempt', async () => {
      const shop = await makeShop(), n = number();
      const attempt = await readyAttempt(shop, n);
      const r = await connect(attempt, shop);
      expect(r).toEqual({ ok: true, case: 'first', channel_id: expect.any(String) });
      expect((await q('SELECT wa_method, assigned_channel_id, whatsapp_channel_id FROM businesses WHERE id = $1', [shop.id]))[0])
        .toEqual({ wa_method: 'transfer', assigned_channel_id: r.channel_id, whatsapp_channel_id: r.channel_id });
      expect((await q(`SELECT business_id, channel_type, connection_method, connection_status, is_active, phone_number, phone_number_id, waba_id, meta_access_token, display_name, country_code
        FROM whatsapp_channels WHERE id = $1`, [r.channel_id]))[0]).toEqual({ business_id: shop.id, channel_type: 'dedicated', connection_method: 'embedded_signup',
        connection_status: 'active', is_active: true, phone_number: n.digits, phone_number_id: n.pid, waba_id: 'waba', meta_access_token: 'enc:new', display_name: 'My Shop', country_code: 'NG' });
      expect(await one('SELECT encrypted_registration_pin FROM whatsapp_channel_secrets WHERE channel_id = $1', [r.channel_id])).toBe('enc:pin');
      expect((await q(`SELECT action, channel_id, actor, details FROM own_number_audit WHERE business_id = $1 AND action = 'connect'`, [shop.id])))
        .toEqual([{ action: 'connect', channel_id: r.channel_id, actor: shop.owner, details: { case: 'first', attempt_id: attempt, from_channel_id: SHARED } }]);
      expect(await one<number>('SELECT count(*)::int FROM whatsapp_channel_candidates WHERE id = $1', [attempt])).toBe(0);
      expect(await one('SELECT is_active FROM whatsapp_channels WHERE id = $1', [SHARED])).toBe(true);
    });
    it('works in one_shop for that shop', async () => {
      const shop = await makeShop();
      await setMode('one_shop', shop.id);
      expect(await connect(await readyAttempt(shop), shop)).toMatchObject({ ok: true });
    });
    it('keeps the audit when the shop is deleted', async () => {
      const { shop } = await connected();
      await q('DELETE FROM businesses WHERE id = $1', [shop.id]);
      expect(await one<number>(`SELECT count(*)::int FROM own_number_audit WHERE business_id = $1 AND action = 'connect'`, [shop.id])).toBe(1);
    });
    it('the same attempt twice: the second is refused', async () => {
      const shop = await makeShop();
      const attempt = await readyAttempt(shop);
      await connect(attempt, shop);
      expect(await refusal(connect(attempt, shop))).toBe('own_number:attempt_not_found');
    });
    it.each([
      ['not ready', 'attempt_not_ready', `UPDATE whatsapp_channel_candidates SET status = 'validating' WHERE id = $1`],
      ['failed', 'attempt_not_ready', `UPDATE whatsapp_channel_candidates SET status = 'failed' WHERE id = $1`],
      ['expired', 'attempt_expired', `UPDATE own_number_attempts SET expires_at = clock_timestamp() WHERE attempt_id = $1`],
      ['kind again', 'step_up_required', `UPDATE own_number_attempts SET kind = 'again' WHERE attempt_id = $1`],
      ['kind change', 'step_up_required', `UPDATE own_number_attempts SET kind = 'change' WHERE attempt_id = $1`],
      ['started by a former owner', 'not_owner', `UPDATE own_number_attempts SET initiated_by = gen_random_uuid() WHERE attempt_id = $1`],
      ['no side row', 'attempt_not_found', `DELETE FROM own_number_attempts WHERE attempt_id = $1`],
      ['hosted source', 'attempt_invalid', `UPDATE whatsapp_channel_candidates SET connection_source = 'waaiio_hosted' WHERE id = $1`],
      ['coexist', 'attempt_invalid', `UPDATE whatsapp_channel_candidates SET business_wa_method = 'coexist' WHERE id = $1`],
      ['other provider', 'attempt_invalid', `UPDATE whatsapp_channel_candidates SET provider = 'gupshup' WHERE id = $1`],
      ['key removed', 'attempt_invalid', `UPDATE whatsapp_channel_candidates SET meta_access_token = NULL WHERE id = $1`],
      ['no digits', 'attempt_invalid', `UPDATE whatsapp_channel_candidates SET phone_number_normalized = NULL WHERE id = $1`],
      ['number not stored as digits', 'attempt_invalid', `UPDATE whatsapp_channel_candidates SET phone_number = '+' || phone_number WHERE id = $1`],
      ['no phone id', 'attempt_invalid', `UPDATE whatsapp_channel_candidates SET phone_number_id = '' WHERE id = $1`],
      ['promote refuses (pointers changed since start)', 'promote_refused:cas_conflict', `UPDATE whatsapp_channel_candidates SET expected_assigned_channel_id = NULL WHERE id = $1`],
    ])('refuses and changes nothing: %s', async (_n, why, sql) => {
      const shop = await makeShop();
      const attempt = await readyAttempt(shop);
      await q(sql, [attempt]);
      expect(await refusedConnect(shop, attempt)).toBe(`own_number:${why}`);
    });
    it('refuses an attempt that would replace a number', async () => {
      const shop = await makeShop();
      const attempt = await readyAttempt(shop);
      await q('UPDATE whatsapp_channel_candidates SET replacing_dedicated_channel_id = $2 WHERE id = $1', [attempt, await makeChannel()]);
      expect(await refusedConnect(shop, attempt)).toBe('own_number:attempt_invalid');
    });
    it('refuses a stranger, another shop\'s attempt and any code', async () => {
      const shop = await makeShop(), other = await makeShop();
      const attempt = await readyAttempt(shop);
      expect(await refusedConnect(shop, attempt, () => connect(attempt, shop, other.owner))).toBe('own_number:not_owner');
      expect(await refusedConnect(shop, attempt, () => connect(attempt, other))).toBe('own_number:attempt_not_found');
      expect(await refusedConnect(shop, attempt, () => app('SELECT own_number_connect($1,$2,$3,$4)', [attempt, shop.id, shop.owner, randomUUID()]))).toBe('own_number:step_up_unavailable');
    });
    it('promote answering ok:false after writing rolls its writes back', async () => {
      const shop = await makeShop();
      const attempt = await readyAttempt(shop);
      await tx(async c => {
        await c.query(`CREATE OR REPLACE FUNCTION public.promote_channel_candidate(p_candidate_id uuid, p_business_id uuid) RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path = '' AS $f$
          BEGIN UPDATE public.businesses SET wa_method = 'transfer' WHERE id = p_business_id; RETURN jsonb_build_object('ok', false, 'reason', 'forced'); END $f$`);
        await c.query('SAVEPOINT s');
        expect(await refusal(c.query(CONNECT, [attempt, shop.id, shop.owner]))).toBe('own_number:promote_refused:forced');
        await c.query('ROLLBACK TO s');
        expect((await c.query('SELECT wa_method FROM businesses WHERE id = $1', [shop.id])).rows[0].wa_method).toBe('shared');
        for (const answer of [`'{}'`, 'NULL', `'{"ok":"true"}'`, `'{"ok":true}'`]) {
          await c.query(`CREATE OR REPLACE FUNCTION public.promote_channel_candidate(p_candidate_id uuid, p_business_id uuid) RETURNS jsonb LANGUAGE sql AS $f$ SELECT ${answer}::jsonb $f$`);
          await c.query('SAVEPOINT s');
          expect(await refusal(c.query(CONNECT, [attempt, shop.id, shop.owner]))).toBe('own_number:promote_refused:unknown');
          await c.query('ROLLBACK TO s');
        }
      }, undefined, false);
    });
    it.each(['production', 'staging'] as const)('connects and rolls back with the %s promote body here', async body => {
      const shop = await makeShop();
      const attempt = await readyAttempt(shop);
      await tx(async c => {
        await c.query(BODY[body]);
        await c.query(`UPDATE whatsapp_channel_candidates SET expected_wa_method = 'coexist' WHERE id = $1`, [attempt]);
        await c.query('SAVEPOINT s');
        expect(await refusal(c.query(CONNECT, [attempt, shop.id, shop.owner]))).toBe('own_number:promote_refused:cas_conflict');
        await c.query('ROLLBACK TO s');
        if (body === 'staging') {
          await c.query(`UPDATE whatsapp_channel_candidates SET cancelled_at = now() WHERE id = $1`, [attempt]);
          await c.query('SAVEPOINT s');
          expect(await refusal(c.query(CONNECT, [attempt, shop.id, shop.owner]))).toBe('own_number:promote_refused:candidate_cancelled');
          await c.query('ROLLBACK TO s');
          await c.query(`UPDATE whatsapp_channel_candidates SET cancelled_at = NULL WHERE id = $1`, [attempt]);
        }
        await c.query(`UPDATE whatsapp_channel_candidates SET expected_wa_method = 'shared' WHERE id = $1`, [attempt]);
        expect((await c.query(`${CONNECT} AS r`, [attempt, shop.id, shop.owner])).rows[0].r.ok).toBe(true);
      }, undefined, false);
    });
  });

  describe('races at the last step', () => {
    it('the same attempt from several requests: one connects', async () => {
      const shop = await makeShop();
      const attempt = await readyAttempt(shop);
      const out = await Promise.all([1, 2, 3, 4, 5].map(() => refusal(connect(attempt, shop))));
      expect(out.filter(o => o === 'accepted')).toHaveLength(1);
      expect(await one<number>('SELECT count(*)::int FROM whatsapp_channels WHERE business_id = $1', [shop.id])).toBe(1);
    });
    it('two shops, one Meta phone id, different digits, at once: one connects', async () => {
      for (let i = 0; i < 5; i++) {
        const pid = `race-${randomUUID()}`;
        const shops = [await makeShop(), await makeShop(), await makeShop()];
        const attempts = await Promise.all(shops.map(s => readyAttempt(s, { digits: digitsOf(), pid })));
        const out = await Promise.all(shops.map((s, j) => refusal(connect(attempts[j], s))));
        expect(out.filter(o => o === 'accepted')).toHaveLength(1);
        expect(out.filter(o => o === 'own_number:number_in_use')).toHaveLength(2);
      }
    });
    it('one Meta phone id: the second shop waits for the first to commit', async () => {
      const pid = `race-${randomUUID()}`, a = await makeShop(), b = await makeShop();
      const at = await readyAttempt(a, { digits: digitsOf(), pid }), bt = await readyAttempt(b, { digits: digitsOf(), pid });
      expect(await racing(c => c.query(CONNECT, [at, a.id, a.owner]), () => connect(bt, b))).toBe('own_number:number_in_use');
    });
    it.each([
      ['kill switch', 'mode_off', (c: pg.PoolClient, _s: Shop) => c.query(`SELECT private.own_number_set_mode('off', 'test', 'kill')`)],
      ['mode moved to another shop', 'mode_off', (c: pg.PoolClient, _s: Shop) => c.query(`SELECT private.own_number_set_mode('one_shop', 'test', 'move', (SELECT id FROM businesses WHERE id <> $1 LIMIT 1), clock_timestamp() + interval '1 hour')`, [_s.id])],
      ['messaging suspension', 'shop_suspended', (c: pg.PoolClient, s: Shop) => c.query('UPDATE businesses SET messaging_suspended = true WHERE id = $1', [s.id])],
      ['shop suspension', 'shop_not_active', (c: pg.PoolClient, s: Shop) => c.query(`UPDATE businesses SET status = 'suspended' WHERE id = $1`, [s.id])],
      ['owner transfer', 'not_owner', (c: pg.PoolClient, s: Shop) => c.query('UPDATE businesses SET owner_id = (SELECT id FROM profiles WHERE id <> $2 LIMIT 1) WHERE id = $1', [s.id, s.owner])],
      ['attempt failed meanwhile', 'attempt_not_ready', (c: pg.PoolClient, s: Shop) => c.query(`UPDATE whatsapp_channel_candidates SET status = 'failed' WHERE business_id = $1`, [s.id])],
      ['pointer moved', 'promote_refused:cas_conflict', (c: pg.PoolClient, s: Shop) => c.query(`UPDATE businesses SET whatsapp_channel_id = assigned_channel_id WHERE id = $1`, [s.id])],
    ])('%s while the connect waits: refused, nothing changed', async (_n, why, change) => {
      const shop = await makeShop();
      const attempt = await readyAttempt(shop);
      expect(await racing(c => change(c, shop), () => connect(attempt, shop))).toBe(`own_number:${why}`);
      expect(await one<number>('SELECT count(*)::int FROM whatsapp_channels WHERE business_id = $1', [shop.id])).toBe(0);
      expect(await one<number>(`SELECT count(*)::int FROM own_number_audit WHERE business_id = $1 AND action = 'connect'`, [shop.id])).toBe(0);
    });
    it('the kill switch waits for a connect that already passed the check', async () => {
      const shop = await makeShop();
      const attempt = await readyAttempt(shop);
      expect(await racing(c => c.query(CONNECT, [attempt, shop.id, shop.owner]), () => setMode('off'))).toBe('accepted');
      expect(await one('SELECT wa_method FROM businesses WHERE id = $1', [shop.id])).toBe('transfer');
      expect(await one('SELECT mode FROM own_number_connect_mode')).toBe('off');
    });
    it.each([
      ['one_shop ended', 'mode_off', (s: Shop) => setMode('one_shop', s.id, '2 seconds')],
      ['the attempt expired', 'attempt_expired', (s: Shop) => q(`UPDATE own_number_attempts SET expires_at = clock_timestamp() + interval '2 seconds'
        WHERE attempt_id = (SELECT id FROM whatsapp_channel_candidates WHERE business_id = $1)`, [s.id])],
    ])('%s while promote waited on the phone index: everything rolled back', async (_n, why, clock) => {
      const shop = await makeShop(), n = number();
      const attempt = await readyAttempt(shop, n);
      const before = await state(shop, attempt).then(x => JSON.parse(x)[0]);
      const c = await pool.connect();
      try {
        await c.query('BEGIN');
        // Not committed, so the checks do not see it; promote's own insert has to wait for it.
        await c.query(`INSERT INTO whatsapp_channels (country_code, channel_type, phone_number, is_active) VALUES ('NG','dedicated',$1,false)`, [n.digits]);
        await clock(shop);
        const result = refusal(connect(attempt, shop));
        await waiting(c);
        await c.query('SELECT pg_sleep(2.2)');
        await c.query('ROLLBACK'); // the number is free after all, so promote succeeds
        expect(await result).toBe(`own_number:${why}`);
      } finally { await c.query('ROLLBACK'); c.release(); }
      const after = JSON.parse(await state(shop, attempt))[0];
      delete before.side.expires_at; delete after.side.expires_at;
      expect(after).toEqual(before);
    });
    it('a start for a number that is being connected waits, then is refused', async () => {
      const a = await makeShop(), b = await makeShop(), n = number();
      const attempt = await readyAttempt(a, n);
      expect(await racing(c => c.query(CONNECT, [attempt, a.id, a.owner]), () => start(b, n))).toBe('own_number:number_in_use');
      expect(await one<number>('SELECT count(*)::int FROM whatsapp_channel_candidates WHERE business_id = $1', [b.id])).toBe(0);
    });
  });

  describe('refresh', () => {
    it('stores the new key and nothing else, with the mode off', async () => {
      const s = await connected();
      await setMode('off');
      const cols = `to_jsonb(c) - 'meta_access_token' - 'meta_token_expires_at' - 'updated_at'`;
      const before = await one(`SELECT ${cols} FROM whatsapp_channels c WHERE id = $1`, [s.channel]);
      const shopBefore = await one('SELECT to_jsonb(b) FROM businesses b WHERE id = $1', [s.shop.id]);
      expect(await refresh(s)).toEqual({ ok: true, channel_id: s.channel, notice_address_missing: false });
      expect(await key(s.channel)).toBe('enc:newer');
      expect(await one(`SELECT meta_token_expires_at > now() + interval '80 days' FROM whatsapp_channels WHERE id = $1`, [s.channel])).toBe(true);
      expect(await one(`SELECT ${cols} FROM whatsapp_channels c WHERE id = $1`, [s.channel])).toEqual(before);
      expect(await one('SELECT to_jsonb(b) FROM businesses b WHERE id = $1', [s.shop.id])).toEqual(shopBefore);
      expect(await one<number>('SELECT count(*)::int FROM whatsapp_channel_candidates WHERE business_id = $1', [s.shop.id])).toBe(0);
      expect((await q(`SELECT channel_id, actor FROM own_number_audit WHERE business_id = $1 AND action = 'refresh'`, [s.shop.id]))).toEqual([{ channel_id: s.channel, actor: s.shop.owner }]);
    });
    it('never asks for a notice address, only reports that it is missing', async () => {
      const s = await connected();
      await q('DELETE FROM own_number_notice_addresses WHERE owner_id = $1', [s.shop.owner]);
      expect(await refresh(s)).toEqual({ ok: true, channel_id: s.channel, notice_address_missing: true });
    });
    it('works with no mode row and when the stored key is empty', async () => {
      const s = await connected();
      await q('UPDATE whatsapp_channels SET meta_access_token = NULL WHERE id = $1', [s.channel]);
      await tx(async c => {
        await c.query('DELETE FROM own_number_connect_mode');
        expect((await c.query(`SELECT own_number_refresh($1,$2,$3,$4,$5,'waba',NULL,'enc:x',now()) AS r`, [s.shop.id, s.shop.owner, s.channel, s.n.digits, s.n.pid])).rows[0].r.ok).toBe(true);
      }, undefined, false);
    });
    it('an open attempt of the shop does not block it', async () => {
      const s = await connected();
      await q(`INSERT INTO whatsapp_channel_candidates (business_id, connection_source, status) VALUES ($1, 'embedded_signup', 'validating')`, [s.shop.id]);
      expect(await refresh(s)).toMatchObject({ ok: true });
    });
    it('clears a blocked mark', async () => {
      const s = await connected();
      await q(`INSERT INTO own_number_health (channel_id, business_id, status, reason_code) VALUES ($1,$2,'blocked','meta_131')`, [s.channel, s.shop.id]);
      await refresh(s);
      expect((await q('SELECT status, reason_code FROM own_number_health WHERE channel_id = $1', [s.channel]))[0]).toEqual({ status: 'ok', reason_code: null });
    });
    it.each<[string, string, Refresh]>([
      ['a stranger', 'not_owner', { owner: randomUUID() }], ['other digits', 'number_mismatch', { phone: '15550001111' }], ['no digits', 'number_mismatch', { phone: null }],
      ['empty digits', 'number_mismatch', { phone: '' }], ['other phone id', 'number_mismatch', { pid: 'other' }], ['no phone id', 'number_mismatch', { pid: null }],
      ['other account', 'number_mismatch', { waba: 'other' }], ['no account', 'number_mismatch', { waba: null }], ['no new key', 'key_missing', { key: ' ' }],
      ['null new key', 'key_missing', { key: null }], ['an old key that is no longer stored', 'key_changed', { old: 'enc:older' }], ['null old key', 'key_changed', { old: null }],
      ['unknown channel', 'not_connected', { channel: randomUUID() }],
    ])('refuses and changes nothing: %s', async (_n, why, over) => {
      const s = await connected();
      expect(await refusal(refresh(s, over))).toBe(`own_number:${why}`);
      expect(await key(s.channel)).toBe('enc:new');
    });
    it.each([
      ['inactive row', 'not_connected', (s: { shop: Shop; n: Num; channel: string }) => q('UPDATE whatsapp_channels SET is_active = false WHERE id = $1', [s.channel])],
      ['hosted row', 'not_connected', (s: { shop: Shop; n: Num; channel: string }) => q(`UPDATE whatsapp_channels SET connection_method = 'waaiio_hosted' WHERE id = $1`, [s.channel])],
      ['row of no shop', 'not_connected', (s: { shop: Shop; n: Num; channel: string }) => q(`UPDATE whatsapp_channels SET business_id = NULL WHERE id = $1`, [s.channel])],
      ['retired row (still active)', 'not_connected', (s: { shop: Shop; n: Num; channel: string }) => retire(s.channel, s.shop.id, s.n.digits, s.n.pid)],
      ['messaging suspended', 'shop_suspended', (s: { shop: Shop; n: Num; channel: string }) => q('UPDATE businesses SET messaging_suspended = true WHERE id = $1', [s.shop.id])],
      ['suspended shop', 'shop_not_active', (s: { shop: Shop; n: Num; channel: string }) => q(`UPDATE businesses SET status = 'suspended' WHERE id = $1`, [s.shop.id])],
      ['row with no phone', 'number_mismatch', (s: { shop: Shop; n: Num; channel: string }) => q('UPDATE whatsapp_channels SET phone_number = NULL WHERE id = $1', [s.channel])],
    ])('refuses: %s', async (_n, why, change) => {
      const s = await connected();
      await change(s);
      expect(await refusal(refresh(s))).toBe(`own_number:${why}`);
      expect(await key(s.channel)).toBe('enc:new');
    });
    it('refuses another shop\'s number', async () => {
      const s = await connected(), other = await connected();
      expect(await refusal(refresh({ ...s, shop: other.shop }))).toBe('own_number:not_connected');
    });
    it.each([
      ['key erased and row retired', 'not_connected', null, async (c: pg.PoolClient, s: { channel: string }) => { await c.query('SELECT 1 FROM whatsapp_channels WHERE id = $1 FOR UPDATE', [s.channel]); await c.query('UPDATE whatsapp_channels SET is_active = false, meta_access_token = NULL WHERE id = $1', [s.channel]); }],
      ['key replaced by a job', 'key_changed', 'enc:job', (c: pg.PoolClient, s: { channel: string }) => c.query(`UPDATE whatsapp_channels SET meta_access_token = 'enc:job' WHERE id = $1`, [s.channel])],
      ['key erased', 'key_changed', null, (c: pg.PoolClient, s: { channel: string }) => c.query('UPDATE whatsapp_channels SET meta_access_token = NULL WHERE id = $1', [s.channel])],
    ])('%s while the refresh waits: the erased or newer key stays', async (_n, why, left, change) => {
      const s = await connected();
      expect(await racing(c => Promise.resolve(change(c, s)), () => refresh(s))).toBe(`own_number:${why}`);
      expect(await key(s.channel)).toBe(left);
    });
    it('suspension while the refresh waits: refused', async () => {
      const s = await connected();
      expect(await racing(c => c.query('UPDATE businesses SET messaging_suspended = true WHERE id = $1', [s.shop.id]), () => refresh(s))).toBe('own_number:shop_suspended');
    });
    it('two refreshes with the same old key: one wins', async () => {
      const s = await connected();
      const out = await Promise.all(['enc:a', 'enc:b'].map(k => refusal(refresh(s, { key: k }))));
      expect(out.sort()).toEqual(['accepted', 'own_number:key_changed']);
    });
  });

  describe('limits', () => {
    const take = (k: string, limit: number | null = 3, window: string | null = '1 day') => app<boolean>('SELECT own_number_take($1,$2,$3::interval)', [k, limit, window]);
    it('allows up to the limit, per key', async () => {
      const k = randomUUID();
      expect([await take(k), await take(k), await take(k), await take(k)]).toEqual([true, true, true, false]);
      expect(await take(randomUUID())).toBe(true);
    });
    it('the window rolls: only hits inside it count, and a refused hit is not counted', async () => {
      const k = randomUUID();
      await take(k, 2); await take(k, 2); await take(k, 2);
      await q(`UPDATE own_number_counters SET hits = ARRAY[hits[1] - interval '23 hours 59 minutes', hits[2] - interval '24 hours'] WHERE key = $1`, [k]);
      expect([await take(k, 2), await take(k, 2)]).toEqual([true, false]);
      expect(await one<number>('SELECT cardinality(hits) FROM own_number_counters WHERE key = $1', [k])).toBe(2);
    });
    it('20 at once with a limit of 5: exactly 5', async () => {
      const k = randomUUID();
      expect((await Promise.all(Array.from({ length: 20 }, () => take(k, 5)))).filter(Boolean)).toHaveLength(5);
    });
    it.each([['', 1, '1 day'], ['k'.repeat(201), 1, '1 day'], ['k', 0, '1 day'], ['k', null, '1 day'], ['k', 101, '1 day'], ['k', 1, '0'], ['k', 1, null], ['k', 1, '32 days']] as const)(
      'bad arguments are refused (%#)', async (k, limit, window) => { expect(await take(k, limit, window)).toBe(false); });
  });

  describe('notice address', () => {
    const row = async (o: string) => (await q<{ email: string; proof_id: string; pending_email: string | null; pending_proof_id: string | null; old_told_at: Date | null }>(
      'SELECT email, proof_id, pending_email, pending_proof_id, old_told_at FROM own_number_notice_addresses WHERE owner_id = $1', [o]))[0];
    const email = async (o: string) => (await row(o))?.email;
    const sync = (o: string) => app<{ status: string; old_email: string | null; account_email: string | null }>('SELECT own_number_notice_sync($1)', [o]);
    const status = async (o: string) => (await sync(o)).status;
    const told = (o: string, e: string) => app<boolean>('SELECT own_number_notice_old_told($1,$2)', [o, e]);
    const moveAccount = (o: string, e: string | null) => q('UPDATE auth.users SET email = $2 WHERE id = $1', [o, e]);
    const age = (o: string, by: string) => q('UPDATE own_number_notice_addresses SET old_told_at = old_told_at - $2::interval WHERE owner_id = $1', [o, by]);
    const proofs = (o: string) => one<number>('SELECT count(*)::int FROM own_number_notice_proofs WHERE owner_id = $1', [o]);
    const fresh = async (notice = false) => (await makeShop({}, notice)).owner;

    it('the first proved email is stored at once, with its proof and an audit row that holds no email', async () => {
      const owner = await fresh(), proof = randomUUID();
      expect(await prove(owner, undefined, proof, 'link')).toBe('stored');
      expect(await row(owner)).toEqual({ email: `${owner}@test.example`, proof_id: proof, pending_email: null, pending_proof_id: null, old_told_at: null });
      expect((await q('SELECT proof_id, method FROM own_number_notice_proofs WHERE owner_id = $1', [owner]))).toEqual([{ proof_id: proof, method: 'link' }]);
      expect((await q('SELECT action, business_id, details FROM own_number_audit WHERE actor = $1', [owner]))).toEqual([{ action: 'notice_proved', business_id: null, details: { method: 'link', proof_id: proof } }]);
      expect(await status(owner)).toBe('same');
    });
    it('a shop can connect only after the proof', async () => {
      const shop = await makeShop({}, false);
      expect(await refusal(start(shop))).toBe('own_number:notice_email_required');
      await prove(shop.owner);
      expect(await connect(await readyAttempt(shop), shop)).toMatchObject({ ok: true });
    });
    it('Supabase\'s confirmed mark alone counts for nothing: nothing but a proof creates a row', async () => {
      const shop = await makeShop({}, false);
      expect(await status(shop.owner)).toBe('missing');
      expect(await refusal(start(shop))).toBe('own_number:notice_email_required');
      expect(await one<string[]>(`SELECT array_agg(proname::text ORDER BY 1) FROM pg_proc WHERE proname LIKE 'own\_number\_%' AND prosrc ~ 'INSERT INTO public.own_number_notice_addresses'`)).toEqual(['own_number_notice_prove']);
      expect(await one<boolean>(`SELECT bool_or(prosrc ~ 'confirmed_at') FROM pg_proc WHERE proname LIKE 'own\_number\_%'`)).toBe(false);
    });
    it('a new owner must prove their own email', async () => {
      const shop = await makeShop(), next = await fresh();
      await q('UPDATE businesses SET owner_id = $2 WHERE id = $1', [shop.id, next]);
      expect(await refusal(start({ id: shop.id, owner: next }))).toBe('own_number:notice_email_required');
    });
    it('matches the account email by case and outer spaces, and stores the account form', async () => {
      const owner = await fresh();
      await moveAccount(owner, ' Me@Test.Example ');
      expect(await prove(owner, 'ME@test.example  ')).toBe('stored');
      expect(await email(owner)).toBe('Me@Test.Example');
    });
    it.each<[string, string | null, string | null]>([
      ['another email than the account has', 'a@test.example', 'b@test.example'], ['no email given', 'a@test.example', null], ['blank', ' ', ' '], ['account has none', null, 'a@test.example'],
      ['placeholder', '234801@phone.waaiio.com', '234801@phone.waaiio.com'], ['placeholder in capitals', '234801@Phone.WAAIIO.com ', '234801@phone.waaiio.com'],
    ])('refuses and does not use up the proof: %s', async (_n, account, given) => {
      const owner = await fresh(), proof = randomUUID();
      await moveAccount(owner, account);
      expect(await refusal(app('SELECT own_number_notice_prove($1,$2,$3,$4)', [owner, given, 'code', proof]))).toBe('own_number:email_not_current');
      expect([await email(owner), await proofs(owner)]).toEqual([undefined, 0]);
      await moveAccount(owner, `${owner}@test.example`);
      expect(await prove(owner, undefined, proof)).toBe('stored');
    });
    it('refuses an unknown owner, no proof reference and an unknown method', async () => {
      const owner = await fresh();
      expect(await refusal(prove(randomUUID()))).toBe('own_number:email_not_current');
      expect(await refusal(prove(owner, undefined, null))).toMatch(/null value/);
      expect(await refusal(prove(owner, undefined, randomUUID(), 'admin'))).toMatch(/method_check/);
      expect(await refusal(prove(owner, undefined, randomUUID(), null))).toMatch(/null value/);
      expect(await email(owner)).toBeUndefined();
    });
    it('the same proof again gives the same answer and changes nothing', async () => {
      const owner = await fresh(), proof = randomUUID();
      await prove(owner, undefined, proof);
      const before = await row(owner), audits = await one<number>('SELECT count(*)::int FROM own_number_audit WHERE actor = $1', [owner]);
      expect(await prove(owner, undefined, proof)).toBe('stored');
      expect(await prove(owner)).toBe('stored'); // a second proof of the same email is harmless
      expect(await row(owner)).toEqual(before);
      expect(await one<number>('SELECT count(*)::int FROM own_number_audit WHERE actor = $1', [owner])).toBe(audits);
    });
    it('a proof counts once: not for another owner, not for another email', async () => {
      const a = await fresh(), b = await fresh(), proof = randomUUID();
      await prove(a, undefined, proof);
      expect(await refusal(prove(b, undefined, proof))).toBe('own_number:proof_used');
      expect(await email(b)).toBeUndefined();
      await prove(b);
      expect(await refusal(prove(b, undefined, proof))).toBe('own_number:proof_used'); // also when b's email is already stored
      await moveAccount(a, 'thief@test.example');
      expect(await refusal(prove(a, 'thief@test.example', proof))).toBe('own_number:proof_used');
      expect((await row(a)).pending_email).toBeNull();
    });
    it('one proof used by several requests and two owners at once: one winner', async () => {
      const a = await fresh(), b = await fresh(), proof = randomUUID();
      const out = await Promise.all([a, b, a, b, a, b].map(o => refusal(prove(o, undefined, proof))));
      expect(out.filter(o => o === 'accepted')).toHaveLength(3); // the same owner may repeat
      expect(out.filter(o => o === 'own_number:proof_used')).toHaveLength(3);
      expect([await email(a), await email(b)].filter(Boolean)).toHaveLength(1);
    });
    it('several proofs of one owner at once: one row, one first-address audit', async () => {
      const owner = await fresh();
      expect(await Promise.all([1, 2, 3, 4].map(() => prove(owner)))).toEqual(['stored', 'stored', 'stored', 'stored']);
      expect(await one<number>(`SELECT count(*)::int FROM own_number_audit WHERE actor = $1 AND action = 'notice_proved'`, [owner])).toBe(1);
    });
    it('a new account email changes nothing until it is proved', async () => {
      const owner = await fresh(true);
      await moveAccount(owner, 'new@test.example');
      expect(await sync(owner)).toEqual({ status: 'prove_new', old_email: `${owner}@test.example`, account_email: 'new@test.example' });
      expect(await told(owner, 'new@test.example')).toBe(false); // nothing waiting yet, so no clock starts
      expect(await status(owner)).toBe('prove_new');
      expect((await row(owner)).pending_email).toBeNull();
    });
    it('a proved change waits 7 days after the old address was told', async () => {
      const owner = await fresh(true), proof = randomUUID();
      await moveAccount(owner, 'new@test.example');
      expect(await prove(owner, 'new@test.example', proof)).toBe('pending');
      expect(await sync(owner)).toEqual({ status: 'tell_old', old_email: `${owner}@test.example`, account_email: 'new@test.example' });
      expect(await told(owner, 'someone-else@test.example')).toBe(false);
      expect(await told(owner, 'NEW@test.example')).toBe(true);
      expect(await told(owner, 'new@test.example')).toBe(false); // cannot restart or shorten the wait
      expect(await status(owner)).toBe('waiting');
      expect(await prove(owner, 'new@test.example')).toBe('pending'); // proving again changes nothing
      await age(owner, '6 days 23 hours 59 minutes');
      expect(await status(owner)).toBe('waiting');
      expect(await email(owner)).toBe(`${owner}@test.example`);
      await age(owner, '1 minute');
      expect(await status(owner)).toBe('changed');
      expect(await row(owner)).toEqual({ email: 'new@test.example', proof_id: proof, pending_email: null, pending_proof_id: null, old_told_at: null });
      expect(await status(owner)).toBe('same');
    });
    it('not told: never changes', async () => {
      const owner = await fresh(true);
      await moveAccount(owner, 'new@test.example'); await prove(owner, 'new@test.example');
      await q(`UPDATE own_number_notice_addresses SET updated_at = now() - interval '30 days', created_at = now() - interval '30 days' WHERE owner_id = $1`, [owner]);
      await q(`UPDATE own_number_notice_proofs SET proved_at = now() - interval '30 days' WHERE owner_id = $1`, [owner]);
      expect(await status(owner)).toBe('tell_old');
      expect(await email(owner)).toBe(`${owner}@test.example`);
    });
    it('a second, different change needs its own proof and its own 7 days', async () => {
      const owner = await fresh(true);
      await moveAccount(owner, 'a@test.example'); await prove(owner, 'a@test.example'); await told(owner, 'a@test.example');
      await age(owner, '8 days');
      await moveAccount(owner, 'b@test.example');
      expect(await prove(owner, 'b@test.example')).toBe('pending'); // proved before any sync saw it
      expect((await row(owner)).old_told_at).toBeNull();
      expect(await status(owner)).toBe('tell_old');
      expect(await status(owner)).toBe('tell_old');
      await told(owner, 'b@test.example');
      expect(await status(owner)).toBe('waiting');
      expect(await email(owner)).toBe(`${owner}@test.example`);
    });
    it.each<[string, string | null, string]>([
      ['another email, unproved', 'b@test.example', 'prove_new'], ['the stored email again', 'STORED', 'same'], ['placeholder', '1@phone.waaiio.com', 'kept'],
      ['placeholder in capitals and spaces', ' 1@Phone.WAAIIO.com ', 'kept'], ['blank', ' ', 'kept'], ['none', null, 'kept'],
    ])('a waiting change is dropped when the account email becomes: %s', async (_n, account, expected) => {
      const owner = await fresh(true);
      await moveAccount(owner, 'a@test.example'); await prove(owner, 'a@test.example'); await told(owner, 'a@test.example');
      await age(owner, '8 days');
      await moveAccount(owner, account === 'STORED' ? `${owner}@TEST.example` : account);
      expect(await status(owner)).toBe(expected);
      expect(await row(owner)).toMatchObject({ email: `${owner}@test.example`, pending_email: null, pending_proof_id: null, old_told_at: null });
      await moveAccount(owner, 'a@test.example'); // coming back starts from the proof again
      expect(await status(owner)).toBe('prove_new');
    });
    it('the old proof of an earlier address cannot bring it back', async () => {
      const owner = await fresh(), first = randomUUID();
      await prove(owner, undefined, first);
      await moveAccount(owner, 'new@test.example'); await prove(owner, 'new@test.example'); await told(owner, 'new@test.example'); await age(owner, '8 days');
      expect(await status(owner)).toBe('changed');
      await moveAccount(owner, `${owner}@test.example`);
      expect(await refusal(prove(owner, undefined, first))).toBe('own_number:proof_used');
      expect(await email(owner)).toBe('new@test.example');
    });
    it('the table refuses a row without a proof, a placeholder, and a waiting change without a proof', async () => {
      const owner = await fresh(), proof = randomUUID();
      expect(await refusal(q(`INSERT INTO own_number_notice_addresses (owner_id, email) VALUES ($1, 'a@test.example')`, [owner]))).toMatch(/null value/);
      expect(await refusal(q(`INSERT INTO own_number_notice_addresses (owner_id, email, proof_id) VALUES ($1, 'a@test.example', $2)`, [owner, proof]))).toMatch(/foreign key/);
      await q(`INSERT INTO own_number_notice_proofs (proof_id, owner_id, method) VALUES ($1, $2, 'code')`, [proof, owner]);
      expect(await refusal(q(`INSERT INTO own_number_notice_addresses (owner_id, email, proof_id) VALUES ($1, '1@PHONE.waaiio.com ', $2)`, [owner, proof]))).toMatch(/email_check/);
      expect(await refusal(q(`INSERT INTO own_number_notice_addresses (owner_id, email, proof_id, pending_email) VALUES ($1, 'a@test.example', $2, 'b@test.example')`, [owner, proof]))).toMatch(/pending_proved/);
    });
    it('a look-alike domain is a normal address', async () => {
      const owner = await fresh();
      await moveAccount(owner, 'me@myphone.waaiio.com');
      expect(await prove(owner, 'me@myphone.waaiio.com')).toBe('stored');
    });
    it('deleting the account deletes its address', async () => {
      const owner = randomUUID();
      await q('INSERT INTO auth.users (id, email) VALUES ($1, $2)', [owner, `${owner}@test.example`]);
      await prove(owner);
      await q('DELETE FROM auth.users WHERE id = $1', [owner]);
      expect(await email(owner)).toBeUndefined();
    });
    it('no email address is written to the audit or the proofs', async () => {
      expect(await one<number>(`SELECT count(*)::int FROM own_number_audit a WHERE to_jsonb(a)::text LIKE '%@%'`)).toBe(0);
      expect(await one<number>(`SELECT count(*)::int FROM own_number_notice_proofs p WHERE to_jsonb(p)::text LIKE '%@%'`)).toBe(0);
    });
  });

  describe('rollback file', () => {
    it('refuses while a number was connected or the mode is not off', async () => {
      await connected();
      expect(await refusal(tx(c => c.query(ROLLBACK), undefined, false))).toMatch(/rollback refused/);
      await tx(async c => {
        await c.query(`DELETE FROM own_number_audit; DELETE FROM own_number_retirements; DELETE FROM own_number_attempts`);
        expect(await refusal(c.query(ROLLBACK))).toMatch(/rollback refused/); // mode is everyone
      }, undefined, false);
    });
    it('removes everything when nothing was used', async () => {
      await tx(async c => {
        await c.query(`SELECT private.own_number_set_mode('off', 'test', 'rollback'); DELETE FROM own_number_audit; DELETE FROM own_number_retirements; DELETE FROM own_number_attempts`);
        await c.query(LATER_ROLLBACKS);
        await c.query(ROLLBACK);
        expect((await c.query(`SELECT (SELECT count(*) FROM pg_class WHERE relname LIKE 'own\\_number\\_%') + (SELECT count(*) FROM pg_proc WHERE proname LIKE 'own\\_number\\_%') AS n`)).rows[0].n).toBe('0');
      }, undefined, false);
    });
  });
});
