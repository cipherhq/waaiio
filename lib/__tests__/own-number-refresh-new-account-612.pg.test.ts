/**
 * M612 (#1336 r9): Reconnect accepts the shop's own number under a new Meta account, and the objects the form
 * republish uses, on real PostgreSQL 17 (a clone of the catalog oracle's database: every migration replayed).
 *
 *   final state   own_number_refresh keeps its signature, attributes and grants (DB-002); own_number_moves and its
 *                 svc_ wrapper are service_role only; own_number_audit stays unreadable; the two new
 *                 native_form_publications columns; that table's grants and policies unchanged
 *   refresh       same account as before (audit details '{}'); a new numeric account is stored and audited from/to;
 *                 refused when malformed, used or being connected by another business (incl. a shared row), when
 *                 the number differs, or when the key changed meanwhile; a leave code made before the move is refused
 *   moves         only account changes, only the given business, oldest first, at most 200, none for a NULL or
 *                 more-than-31-day-old start, six columns only
 *   guards        two concurrent case-1 claims: exactly one wins; two concurrent case-3 inserts: one row, one 23505
 *   convergence   the file applies again with the same result; the rollback file restores M565's function
 *
 * Called as service_role the way the app calls them. FAILS, never skips, without a disposable local database.
 */
import { randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import pg from 'pg';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';

const url = process.env.TEST_DATABASE_URL;
if (!url) throw new Error('TEST_DATABASE_URL is required for the M612 tests');
if (!['localhost', '127.0.0.1', '[::1]'].includes(new URL(url).hostname)) throw new Error('Disposable local PostgreSQL required');

type Row = Record<string, any>;
const MIGRATION_IN_TX = readFileSync(join(process.cwd(), 'supabase/migrations/612_own_number_refresh_new_account.sql'), 'utf8')
  .replace(/^(BEGIN|COMMIT);$/gm, '');
const ROLLBACK_IN_TX = readFileSync(join(process.cwd(), 'docs/ops/612-own-number-refresh-new-account-rollback.sql'), 'utf8')
  .replace(/^(BEGIN|COMMIT);$/gm, '');
const REFRESH = 'public.own_number_refresh(uuid, uuid, uuid, text, text, text, text, text, timestamptz)';
const MOVES = 'private.own_number_moves(timestamptz, uuid)';
const SVC = 'public.svc_own_number_moves(timestamptz, uuid)';
const SALT = 'ab'.repeat(16);

const pool = new pg.Pool({ connectionString: url, max: 12 });
const q = async <T = Row>(sql: string, args: unknown[] = []) => (await pool.query(sql, args)).rows as T[];
async function tx<T>(fn: (c: pg.PoolClient) => Promise<T>, role?: string): Promise<T> {
  const c = await pool.connect();
  try {
    await c.query('BEGIN');
    if (role) await c.query(`SET LOCAL ROLE ${role}`);
    const out = await fn(c);
    await c.query('COMMIT');
    return out;
  } catch (e) { await c.query('ROLLBACK'); throw e; } finally { c.release(); }
}
/** As the app: one call as service_role. */
const app = <T = any>(sql: string, args: unknown[] = []) =>
  tx(async c => Object.values((await c.query(sql, args)).rows[0] ?? {})[0] as T, 'service_role');
const refusal = async (p: Promise<unknown>) => { try { await p; return 'accepted'; } catch (e) { return (e as Error).message; } };

let serial = 0;
const num = (prefix: string) => `${prefix}${String(Date.now()).slice(-6)}${String(serial++).padStart(5, '0')}`;
let SHARED = '';

type Shop = { id: string; owner: string; session: string; digits: string; pid: string; waba: string; channel: string };

async function makeShop(): Promise<Shop> {
  const owner = randomUUID(), id = randomUUID(), digits = num('2348');
  await q('INSERT INTO auth.users (id, email) VALUES ($1, $2)', [owner, `${owner}@m612.test`]);
  await app(`SELECT own_number_notice_prove($1,$2,'code',gen_random_uuid())`, [owner, `${owner}@m612.test`]);
  await q(`INSERT INTO businesses (id, name, slug, owner_id, country_code, address, city, neighborhood, phone, status, wa_method, assigned_channel_id)
    VALUES ($1,'M612 shop',$2,$3,'NG','1 Test','T','T','+1','active','shared',$4)`, [id, `m612-${id}`, owner, SHARED]);
  const session = randomUUID();
  await q('INSERT INTO auth.sessions (id, user_id) VALUES ($1, $2)', [session, owner]);
  return { id, owner, session, digits, pid: num('7'), waba: num('9'), channel: '' };
}
/** A shop that connected its own number through the real M565 functions. */
async function connected(): Promise<Shop> {
  const shop = await makeShop();
  const attempt = await app<string>(`SELECT own_number_start_attempt($1,$2,$3,$4,$5,'enc:key',now() + interval '60 days','enc:pin','Shop')`,
    [shop.id, shop.owner, `+${shop.digits}`, shop.pid, shop.waba]);
  await q(`UPDATE whatsapp_channel_candidates SET status = 'ready' WHERE id = $1`, [attempt]);
  shop.channel = (await app<Row>('SELECT own_number_connect($1,$2,$3)', [attempt, shop.id, shop.owner])).channel_id;
  return shop;
}
const REFRESH_SQL = 'SELECT own_number_refresh($1,$2,$3,$4,$5,$6,$7,$8,$9)';
const refresh = (shop: Shop, o: { waba?: string; digits?: string; pid?: string; oldKey?: string; newKey?: string } = {}) =>
  app<Row>(REFRESH_SQL, [shop.id, shop.owner, shop.channel, `+${o.digits ?? shop.digits}`, o.pid ?? shop.pid, o.waba ?? shop.waba,
    o.oldKey ?? 'enc:key', o.newKey ?? `enc:key-${randomUUID()}`, new Date(Date.now() + 60 * 864e5)]);
const channelRow = async (id: string) =>
  (await q('SELECT waba_id, meta_access_token, phone_number_id FROM whatsapp_channels WHERE id = $1', [id]))[0];
const refreshAudits = (shop: Shop) =>
  q(`SELECT details FROM own_number_audit WHERE business_id = $1 AND action = 'refresh' ORDER BY created_at`, [shop.id]);

async function fnState(sig: string, client: { query: (sql: string, args: unknown[]) => Promise<{ rows: unknown[] }> } = pool) {
  const [fn] = (await client.query(
    `SELECT p.prosecdef AS definer, p.proconfig AS config, p.provolatile::text AS volatility,
            (SELECT string_agg(CASE WHEN a.grantee = 0 THEN 'PUBLIC' ELSE pg_get_userbyid(a.grantee) END || ':' || a.privilege_type, ' '
                      ORDER BY CASE WHEN a.grantee = 0 THEN 'PUBLIC' ELSE pg_get_userbyid(a.grantee) END COLLATE "C")
               FROM aclexplode(p.proacl) a WHERE a.grantee <> p.proowner) AS acl
       FROM pg_proc p WHERE p.oid = $1::regprocedure`, [sig])).rows as Row[];
  return fn;
}
const TABLE_STATE_SQL = `SELECT
  (SELECT string_agg(grantee || ':' || privilege_type, ' ' ORDER BY grantee COLLATE "C", privilege_type COLLATE "C")
     FROM information_schema.role_table_grants WHERE table_schema = 'public' AND table_name = 'native_form_publications'
      AND grantee IN ('anon', 'authenticated', 'service_role', 'PUBLIC')) AS grants,
  (SELECT string_agg(policyname || ':' || cmd || ':' || array_to_string(roles, ',') || ':' || coalesce(qual, '') || ':' || coalesce(with_check, ''), ' | '
                     ORDER BY policyname COLLATE "C")
     FROM pg_policies WHERE schemaname = 'public' AND tablename = 'native_form_publications') AS policies,
  (SELECT relrowsecurity FROM pg_class WHERE oid = 'public.native_form_publications'::regclass) AS rls`;
async function fullState(c: pg.PoolClient) {
  const defs = (await c.query('SELECT pg_get_functiondef($1::regprocedure) AS r, pg_get_functiondef($2::regprocedure) AS m, pg_get_functiondef($3::regprocedure) AS s',
    [REFRESH, MOVES, SVC])).rows[0];
  const cols = (await c.query(`SELECT attname, attnotnull, pg_get_expr(d.adbin, d.adrelid) AS def FROM pg_attribute a
    LEFT JOIN pg_attrdef d ON d.adrelid = a.attrelid AND d.adnum = a.attnum
    WHERE a.attrelid = 'public.native_form_publications'::regclass AND a.attnum > 0 AND NOT a.attisdropped ORDER BY a.attnum`)).rows;
  return { refresh: await fnState(REFRESH, c), moves: await fnState(MOVES, c), svc: await fnState(SVC, c), defs, cols,
    table: (await c.query(TABLE_STATE_SQL)).rows[0] };
}

/** A form with a publication row on the shop's channel, for the guard tests. */
async function publication(shop: Shop, o: { status?: string; flow?: string | null; claimedAgo?: string; retried?: boolean } = {}) {
  const form = randomUUID();
  await q(`INSERT INTO forms (id, business_id, title, fields) VALUES ($1, $2, 'Sign up', '[]')`, [form, shop.id]);
  const revision = randomUUID().replace(/-/g, '').repeat(2);
  const [row] = await q(`INSERT INTO native_form_publications (form_id, business_id, channel_id, phone_number_id, waba_id, revision, config,
      flow_json, meta_flow_id, status, claimed_at, auto_retried_at)
    VALUES ($1, $2, $3, $4, $5, $6, '{}', '{}', $7, $8, now() - $9::interval, $10) RETURNING id, revision`,
    [form, shop.id, shop.channel, shop.pid, shop.waba, revision, o.flow === undefined ? '123456' : o.flow, o.status ?? 'needs_review',
      o.claimedAgo ?? '10 minutes', o.retried ? new Date() : null]);
  return { form, id: row.id as string, revision: row.revision as string };
}
const CASE1_GUARD = `UPDATE native_form_publications SET status = 'draft', auto_retried_at = now(), claimed_at = now()
  WHERE id = $1 AND meta_flow_id IS NOT NULL AND auto_retried_at IS NULL AND status IN ('needs_review', 'draft')
    AND claimed_at < now() - interval '6 minutes' RETURNING id`;

beforeAll(async () => {
  await q('CREATE TABLE IF NOT EXISTS auth.sessions (id uuid PRIMARY KEY, user_id uuid NOT NULL)');
  const [{ id }] = await q(`INSERT INTO whatsapp_channels (country_code, channel_type, provider, phone_number, phone_number_id, waba_id,
      connection_method, connection_status, is_active)
    VALUES ('NG', 'shared', 'meta_cloud', $1, $2, '5550001', 'shared', 'active', true) RETURNING id`, [num('2340'), num('8')]);
  SHARED = id;
});
beforeEach(async () => { await q(`SELECT private.own_number_set_mode('everyone','test','test')`); });
afterAll(async () => { await pool.end(); });

describe('M612 final state', () => {
  it('own_number_refresh keeps its attributes and grants (DB-002)', async () => {
    expect(await fnState(REFRESH)).toEqual({ definer: true, config: ['search_path=""'], volatility: 'v', acl: 'service_role:EXECUTE' });
  });

  it("own_number_moves: SECURITY DEFINER, search_path ''; svc_own_number_moves: INVOKER wrapper; service_role only; one overload each", async () => {
    expect(await fnState(MOVES)).toEqual({ definer: true, config: ['search_path=""'], volatility: 'v', acl: 'service_role:EXECUTE' });
    expect(await fnState(SVC)).toEqual({ definer: false, config: ['search_path=public, pg_temp'], volatility: 'v', acl: 'service_role:EXECUTE' });
    const [{ n }] = await q<{ n: number }>(`SELECT count(*)::int AS n FROM pg_proc p JOIN pg_namespace s ON s.oid = p.pronamespace
      WHERE (s.nspname, p.proname) IN (('public','own_number_refresh'),('private','own_number_moves'),('public','svc_own_number_moves'))`);
    expect(n).toBe(3);
  });

  it('anon and authenticated cannot call them; no app role can read own_number_audit', async () => {
    for (const role of ['anon', 'authenticated']) {
      for (const sql of ['SELECT * FROM public.svc_own_number_moves(now())', 'SELECT * FROM private.own_number_moves(now(), NULL)',
        `SELECT public.own_number_refresh(NULL,NULL,NULL,NULL,NULL,NULL,NULL,NULL,NULL)`]) {
        expect(await refusal(tx(c => c.query(sql), role))).toMatch(/permission denied/);
      }
    }
    for (const role of ['anon', 'authenticated', 'service_role']) {
      expect(await refusal(tx(c => c.query('SELECT 1 FROM public.own_number_audit LIMIT 1'), role))).toMatch(/permission denied/);
    }
  });

  it('native_form_publications: the two new columns; grants, RLS and policies as M535 left them', async () => {
    const cols = await q(`SELECT attname, attnotnull, atthasdef, format_type(atttypid, atttypmod) AS type,
        pg_get_expr(d.adbin, d.adrelid) AS def FROM pg_attribute a
      LEFT JOIN pg_attrdef d ON d.adrelid = a.attrelid AND d.adnum = a.attnum
      WHERE a.attrelid = 'public.native_form_publications'::regclass AND attname IN ('auto_retried_at', 'claimed_at') ORDER BY attname`);
    expect(cols).toEqual([
      { attname: 'auto_retried_at', attnotnull: false, atthasdef: false, type: 'timestamp with time zone', def: null },
      { attname: 'claimed_at', attnotnull: true, atthasdef: true, type: 'timestamp with time zone', def: 'now()' },
    ]);
    const [state] = await q(TABLE_STATE_SQL);
    expect(state.rls).toBe(true);
    expect(state.grants).toBe('authenticated:SELECT service_role:DELETE service_role:INSERT service_role:REFERENCES service_role:SELECT service_role:TRIGGER service_role:TRUNCATE service_role:UPDATE');
    expect(state.policies).toContain('native_form_publications_owner_read:SELECT:authenticated:');
    expect(state.policies).toContain('native_form_publications_service:ALL:service_role:true:true');
    expect(state.policies.split(' | ')).toHaveLength(2);
  });
});

describe('M612 refresh', () => {
  it('same account: as before, and the audit row has no details', async () => {
    const shop = await connected();
    const out = await refresh(shop);
    expect(out.ok).toBe(true);
    expect((await channelRow(shop.channel)).waba_id).toBe(shop.waba);
    expect(await refreshAudits(shop)).toEqual([{ details: {} }]);
  });

  it('a new numeric account for the same number is stored and audited from/to', async () => {
    const shop = await connected();
    const to = num('9');
    const out = await refresh(shop, { waba: to, newKey: 'enc:moved' });
    expect(out.ok).toBe(true);
    expect(await channelRow(shop.channel)).toEqual({ waba_id: to, meta_access_token: 'enc:moved', phone_number_id: shop.pid });
    expect(await refreshAudits(shop)).toEqual([{ details: { from_waba_id: shop.waba, to_waba_id: to } }]);
    // Refreshed again on the new account: the equal path.
    expect((await refresh({ ...shop, waba: to }, { oldKey: 'enc:moved' })).ok).toBe(true);
    expect((await refreshAudits(shop))[1]).toEqual({ details: {} });
  });

  it('refused, with nothing changed: malformed account, a different number or phone id', async () => {
    const shop = await connected();
    const before = await channelRow(shop.channel);
    for (const o of [{ waba: 'other' }, { waba: '9'.repeat(65) }, { waba: '' }, { waba: `${num('9')} ` },
      { waba: num('9'), digits: num('2348') }, { waba: num('9'), pid: num('7') }]) {
      expect(await refusal(refresh(shop, o))).toMatch(/own_number:number_mismatch/);
    }
    expect(await channelRow(shop.channel)).toEqual(before);
    expect(await refreshAudits(shop)).toEqual([]);
  });

  it("refused when another business's number uses the account: active, left inside its window, or a shared row", async () => {
    const shop = await connected();
    const other = await connected();
    expect(await refusal(refresh(shop, { waba: other.waba }))).toMatch(/number_mismatch/);

    const sharedWaba = num('9');
    await q(`INSERT INTO whatsapp_channels (country_code, channel_type, provider, phone_number, phone_number_id, waba_id, connection_method,
      connection_status, is_active) VALUES ('NG', 'shared', 'meta_cloud', $1, $2, $3, 'shared', 'active', true)`, [num('2340'), num('8'), sharedWaba]);
    expect(await refusal(refresh(shop, { waba: sharedWaba }))).toMatch(/number_mismatch/);

    const left = await connected();
    await q(`SELECT private.own_number_retire($1, $2, 'own_number_leave', 'm612-test', false)`, [left.channel, left.id]);
    expect(await refusal(refresh(shop, { waba: left.waba }))).toMatch(/number_mismatch/);
    // Window ended: no longer in use, so it may be taken.
    await q(`UPDATE own_number_retirements SET usable_until = now() - interval '1 second' WHERE channel_id = $1`, [left.channel]);
    expect((await refresh(shop, { waba: left.waba })).ok).toBe(true);
    expect((await channelRow(shop.channel)).waba_id).toBe(left.waba);
  });

  it("refused when another business is connecting that account; a failed attempt or the shop's own attempt does not block", async () => {
    const shop = await connected();
    const other = await makeShop();
    const busy = num('9');
    const attempt = await app<string>(`SELECT own_number_start_attempt($1,$2,$3,$4,$5,'enc:key',now() + interval '60 days','enc:pin','Shop')`,
      [other.id, other.owner, `+${other.digits}`, other.pid, busy]);
    for (const status of ['pending', 'validating', 'ready']) {
      await q('UPDATE whatsapp_channel_candidates SET status = $2 WHERE id = $1', [attempt, status]);
      expect(await refusal(refresh(shop, { waba: busy }))).toMatch(/number_mismatch/);
    }
    await q(`UPDATE whatsapp_channel_candidates SET status = 'failed' WHERE id = $1`, [attempt]);
    expect((await refresh(shop, { waba: busy })).ok).toBe(true);
  });

  it('key_changed when the stored key changed meanwhile, even for a new account; nothing changed', async () => {
    const shop = await connected();
    const before = await channelRow(shop.channel);
    expect(await refusal(refresh(shop, { waba: num('9'), oldKey: 'enc:stale' }))).toMatch(/own_number:key_changed/);
    expect(await channelRow(shop.channel)).toEqual(before);
  });

  it('a leave code made before the move is refused after it (S9)', async () => {
    const shop = await connected();
    const id = randomUUID();
    await app('SELECT own_number_step_up_start($1,$2,$3,$4,$5,$6,$7)', [id, shop.owner, shop.session, shop.id, 'leave', shop.channel, 'ab'.repeat(32)]);
    expect(await app('SELECT own_number_step_up_sent($1,$2)', [id, shop.owner])).toBe(true);
    expect(await app('SELECT own_number_step_up_confirm($1,$2,$3,$4,$5,$6)', [id, shop.owner, shop.session, shop.id, 'ab'.repeat(32), SALT])).toBe(true);
    expect((await refresh(shop, { waba: num('9') })).ok).toBe(true);
    expect(await refusal(app('SELECT own_number_leave($1,$2,$3,$4,$5)', [shop.id, shop.owner, shop.session, shop.channel, id])))
      .toMatch(/own_number:step_up_invalid/);
    expect((await channelRow(shop.channel)).meta_access_token).not.toBeNull();
  });
});

describe('M612 moves', () => {
  it('only account changes, only the given business, oldest first, six columns', async () => {
    const shop = await connected(), other = await connected();
    // Each refresh hands its new key to the next as the old key.
    await refresh(shop, { newKey: 'enc:k1' });
    const first = num('9'), second = num('9');
    await refresh(shop, { waba: first, oldKey: 'enc:k1', newKey: 'enc:k2' });
    await refresh({ ...shop, waba: first }, { waba: second, oldKey: 'enc:k2' });
    await refresh(other, { waba: num('9') });
    const rows = await tx(async c => (await c.query(`SELECT * FROM public.svc_own_number_moves(now() - interval '1 hour', $1)`, [shop.id])).rows, 'service_role');
    expect(rows.map(r => [r.from_waba_id, r.to_waba_id])).toEqual([[shop.waba, first], [first, second]]);
    expect(Object.keys(rows[0]).sort()).toEqual(['audit_id', 'business_id', 'channel_id', 'from_waba_id', 'moved_at', 'to_waba_id']);
    expect(rows.every(r => r.business_id === shop.id && r.channel_id === shop.channel)).toBe(true);
    const all = await tx(async c => (await c.query(`SELECT business_id FROM public.svc_own_number_moves(now() - interval '1 hour')`)).rows, 'service_role');
    expect(all.some(r => r.business_id === other.id)).toBe(true);
  });

  it('nothing for a NULL or more-than-31-day-old start; at most 200 rows', async () => {
    const shop = await connected();
    await refresh(shop, { waba: num('9') });
    const call = (since: string | null) => tx(async c =>
      (await c.query('SELECT count(*)::int AS n FROM public.svc_own_number_moves($1::timestamptz, $2)', [since, shop.id])).rows[0].n as number, 'service_role');
    expect(await call(null)).toBe(0);
    expect(await call(new Date(Date.now() - 32 * 864e5).toISOString())).toBe(0);
    expect(await call(new Date(Date.now() - 30 * 864e5).toISOString())).toBe(1);
    await q(`INSERT INTO own_number_audit (action, business_id, channel_id, actor, details)
      SELECT 'refresh', $1, $2, 'm612', jsonb_build_object('from_waba_id', '1', 'to_waba_id', '2') FROM generate_series(1, 205)`, [shop.id, shop.channel]);
    expect(await call(new Date(Date.now() - 864e5).toISOString())).toBe(200);
    // Oldest first: the real move (made before the 205 rows) is in the first 200.
    const first = await tx(async c => (await c.query(`SELECT to_waba_id FROM public.svc_own_number_moves(now() - interval '1 day', $1)`, [shop.id])).rows[0].to_waba_id, 'service_role');
    expect(first).not.toBe('2');
  });
});

describe('M612 two shops moving onto the same new account at once', () => {
  it('the second waits for the first, then is refused; only the first shop holds the account', async () => {
    const a = await connected(), b = await connected();
    const target = num('9');
    const args = (shop: Shop) => [shop.id, shop.owner, shop.channel, `+${shop.digits}`, shop.pid, target, 'enc:key', `enc:${shop.id}`,
      new Date(Date.now() + 60 * 864e5)];
    const ca = await pool.connect(), cb = await pool.connect();
    try {
      await ca.query('BEGIN'); await ca.query('SET LOCAL ROLE service_role');
      await cb.query('BEGIN'); await cb.query('SET LOCAL ROLE service_role');
      expect((await ca.query(REFRESH_SQL, args(a))).rows[0].own_number_refresh.ok).toBe(true);
      let settled = false;
      const second = cb.query(REFRESH_SQL, args(b)).then(() => 'accepted', (e: Error) => e.message).finally(() => { settled = true; });
      await new Promise(r => setTimeout(r, 300));
      expect(settled).toBe(false); // waiting on the lock A holds
      await ca.query('COMMIT');
      expect(await second).toBe('own_number:number_mismatch');
      await cb.query('ROLLBACK');
    } finally { ca.release(); cb.release(); }
    expect((await channelRow(a.channel)).waba_id).toBe(target);
    expect((await channelRow(b.channel)).waba_id).toBe(b.waba);
    expect((await channelRow(b.channel)).meta_access_token).toBe('enc:key');
    expect(await refreshAudits(b)).toEqual([]);
  });

  it('a same-account refresh takes no account lock: it does not wait for a move onto another account', async () => {
    const a = await connected(), b = await connected();
    const ca = await pool.connect();
    try {
      await ca.query('BEGIN'); await ca.query('SET LOCAL ROLE service_role');
      await ca.query(REFRESH_SQL, [a.id, a.owner, a.channel, `+${a.digits}`, a.pid, b.waba, 'enc:key', 'enc:x', new Date(Date.now() + 864e5)])
        .catch(() => undefined);
      expect((await refresh(b)).ok).toBe(true);
      await ca.query('ROLLBACK');
    } finally { ca.release(); }
  });
});

describe('M612 single-attempt guards under concurrency', () => {
  it('two concurrent case-1 claims: exactly one wins, and a used or young row is never claimed', async () => {
    const shop = await connected();
    const pub = await publication(shop);
    const a = await pool.connect(), b = await pool.connect();
    try {
      await a.query('BEGIN'); await b.query('BEGIN');
      const first = await a.query(CASE1_GUARD, [pub.id]);
      const second = b.query(CASE1_GUARD, [pub.id]);
      await a.query('COMMIT');
      const later = await second;
      await b.query('COMMIT');
      expect([first.rowCount, later.rowCount]).toEqual([1, 0]);
    } finally { a.release(); b.release(); }
    const [row] = await q('SELECT status, auto_retried_at IS NOT NULL AS used FROM native_form_publications WHERE id = $1', [pub.id]);
    expect(row).toEqual({ status: 'draft', used: true });
    // Never again, even once the claim is old.
    await q(`UPDATE native_form_publications SET claimed_at = now() - interval '1 hour', status = 'needs_review' WHERE id = $1`, [pub.id]);
    expect((await q(CASE1_GUARD, [pub.id])).length).toBe(0);
    const young = await publication(shop, { claimedAgo: '1 minute' });
    expect((await q(CASE1_GUARD, [young.id])).length).toBe(0);
    const unknown = await publication(shop, { flow: null });
    expect((await q(CASE1_GUARD, [unknown.id])).length).toBe(0);
  });

  it('two concurrent case-3 inserts: one row, the other gets 23505', async () => {
    const shop = await connected();
    const form = randomUUID();
    await q(`INSERT INTO forms (id, business_id, title, fields) VALUES ($1, $2, 'Sign up', '[]')`, [form, shop.id]);
    const revision = 'c'.repeat(64);
    const INSERT = `INSERT INTO native_form_publications (form_id, business_id, channel_id, phone_number_id, waba_id, revision, config, flow_json, auto_retried_at)
      VALUES ($1, $2, $3, $4, $5, $6, '{}', '{}', now()) RETURNING id`;
    const args = [form, shop.id, shop.channel, shop.pid, shop.waba, revision];
    const a = await pool.connect(), b = await pool.connect();
    try {
      await a.query('BEGIN'); await b.query('BEGIN');
      await a.query(INSERT, args);
      const second = b.query(INSERT, args).then(() => 'inserted', (e: { code?: string }) => e.code);
      await a.query('COMMIT');
      expect(await second).toBe('23505');
      await b.query('ROLLBACK');
    } finally { a.release(); b.release(); }
    const rows = await q('SELECT status, auto_retried_at IS NOT NULL AS used, claimed_at IS NOT NULL AS claimed FROM native_form_publications WHERE form_id = $1', [form]);
    expect(rows).toEqual([{ status: 'creating', used: true, claimed: true }]);
  });
});

describe('M612 convergence and rollback', () => {
  it('applies again with the same result', async () => {
    const c = await pool.connect();
    try {
      await c.query('BEGIN');
      const before = await fullState(c);
      await c.query(MIGRATION_IN_TX);
      expect(await fullState(c)).toEqual(before);
    } finally { await c.query('ROLLBACK'); c.release(); }
  });

  it("the rollback file drops the new objects and restores M565's own_number_refresh", async () => {
    const m565 = readFileSync(join(process.cwd(), 'supabase/migrations/565_own_number_objects.sql'), 'utf8');
    const start = m565.indexOf('CREATE FUNCTION public.own_number_refresh(');
    const body565 = m565.slice(m565.indexOf('AS $$', start) + 5, m565.indexOf('$$;', start)).trim();
    const c = await pool.connect();
    try {
      await c.query('BEGIN');
      await c.query(ROLLBACK_IN_TX);
      const gone = (await c.query(`SELECT to_regprocedure('private.own_number_moves(timestamptz, uuid)') AS m,
        to_regprocedure('public.svc_own_number_moves(timestamptz, uuid)') AS s,
        (SELECT count(*)::int FROM pg_attribute WHERE attrelid = 'public.native_form_publications'::regclass
           AND attname IN ('auto_retried_at', 'claimed_at') AND NOT attisdropped) AS cols`)).rows[0];
      expect(gone).toEqual({ m: null, s: null, cols: 0 });
      const [fn] = (await c.query(`SELECT prosrc FROM pg_proc WHERE oid = $1::regprocedure`, [REFRESH])).rows;
      expect(fn.prosrc.trim()).toBe(body565);
      expect(await fnState(REFRESH, c)).toEqual({ definer: true, config: ['search_path=""'], volatility: 'v', acl: 'service_role:EXECUTE' });
    } finally { await c.query('ROLLBACK'); c.release(); }
  });
});
