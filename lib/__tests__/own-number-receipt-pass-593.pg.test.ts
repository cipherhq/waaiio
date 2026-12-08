/**
 * M593 receipt window of a left own number on real PostgreSQL 17 (a clone of the catalog oracle's database:
 * every migration replayed). Own-number slice S6a.
 *
 *   final state   private.own_number_pass: STABLE, SECURITY DEFINER, search_path '', returns text, EXECUTE for
 *                 service_role only; public.svc_own_number_pass: STABLE, SECURITY INVOKER wrapper, service_role
 *                 only; one overload each; own_number_retirements stays unreadable to every app role
 *   answers       'none' without a retirement record for this channel and shop (never left, another shop's
 *                 record, null input); 'open' only inside the window with the row intact and the key kept;
 *                 'closed' once the window ends, the key is erased, or the row is changed, reused or gone
 *   convergence   the file applies again with the same result; the rollback file drops both functions
 *
 * Fails, never skips, without a disposable local database.
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { randomUUID } from 'node:crypto';
import pg from 'pg';

const url = process.env.TEST_DATABASE_URL;
if (!url) throw new Error('TEST_DATABASE_URL is required for the M593 tests');
if (!['localhost', '127.0.0.1', '[::1]'].includes(new URL(url).hostname)) throw new Error('Disposable local PostgreSQL required');

const MIGRATION_IN_TX = readFileSync(join(process.cwd(), 'supabase/migrations/593_own_number_receipt_pass.sql'), 'utf8')
  .replace(/^(BEGIN|COMMIT);$/gm, '');
const ROLLBACK_IN_TX = readFileSync(join(process.cwd(), 'docs/ops/593-own-number-receipt-pass-rollback.sql'), 'utf8')
  .replace(/^(BEGIN|COMMIT);$/gm, '');
const RULE = 'private.own_number_pass(uuid, uuid)';
const SVC = 'public.svc_own_number_pass(uuid, uuid)';

let pool: pg.Pool;
const q = async <T = Record<string, unknown>>(sql: string, args: unknown[] = []) => (await pool.query(sql, args)).rows as T[];

let serial = 0;
const digits = () => `23491${String(Date.now()).slice(-6)}${String(serial++).padStart(4, '0')}`;

/** Asked as the app asks it: service_role, named arguments (PostgREST rpc). */
async function pass(channelId: string | null, shopId: string | null): Promise<string> {
  const c = await pool.connect();
  try {
    await c.query('BEGIN');
    await c.query('SET LOCAL ROLE service_role');
    const { rows } = await c.query('SELECT public.svc_own_number_pass(p_channel_id => $1, p_business_id => $2) AS v', [channelId, shopId]);
    await c.query('COMMIT');
    return rows[0].v;
  } catch (e) { await c.query('ROLLBACK'); throw e; } finally { c.release(); }
}

async function insert(table: string, row: Record<string, unknown>) {
  const keys = Object.keys(row);
  const [{ id }] = await q<{ id: string }>(`INSERT INTO ${table} (${keys.join(',')}) VALUES (${keys.map((_, i) => `$${i + 1}`).join(',')}) RETURNING id`, Object.values(row));
  return id;
}
async function shop(): Promise<string> {
  const owner = randomUUID(), id = randomUUID();
  await q('INSERT INTO auth.users (id, email) VALUES ($1, $2)', [owner, `${owner}@m593.test`]);
  return insert('public.businesses', { id, name: 'm593', slug: `m593-${id}`, owner_id: owner, country_code: 'NG', address: '1 Test',
    city: 'T', neighborhood: 'T', phone: '+1', status: 'active', wa_method: 'transfer' });
}
/** A left own number: the row is inactive and has a retirement record. `over` changes the row, `record` the record. */
async function leftNumber(over: Record<string, unknown> = {}, record: Record<string, unknown> = {}) {
  const id = await shop();
  const d = digits();
  const ch = await insert('public.whatsapp_channels', { country_code: 'NG', channel_type: 'dedicated', provider: 'meta_cloud', phone_number: d,
    phone_number_id: `pid-${d}`, waba_id: 'waba', connection_method: 'embedded_signup', meta_access_token: 'enc:own-key',
    business_id: id, is_active: false, ...over });
  const rec: Record<string, unknown> = { channel_id: ch, business_id: id, reason: 'own_number_leave', digits: d, phone_number_id: `pid-${d}`, ...record };
  const keys = Object.keys(rec);
  await q(`INSERT INTO public.own_number_retirements (${keys.join(',')}) VALUES (${keys.map((_, i) => `$${i + 1}`).join(',')})`, Object.values(rec));
  return { id, ch, pid: `pid-${d}` };
}

async function fnState(sig: string) {
  const [fn] = await q<{ definer: boolean; config: string[] | null; volatility: string; result: string; acl: string }>(
    `SELECT p.prosecdef AS definer, p.proconfig AS config, p.provolatile::text AS volatility, pg_get_function_result(p.oid) AS result,
            (SELECT string_agg(CASE WHEN a.grantee = 0 THEN 'PUBLIC' ELSE pg_get_userbyid(a.grantee) END || ':' || a.privilege_type, ' '
                      ORDER BY CASE WHEN a.grantee = 0 THEN 'PUBLIC' ELSE pg_get_userbyid(a.grantee) END COLLATE "C")
               FROM aclexplode(p.proacl) a WHERE a.grantee <> p.proowner) AS acl
       FROM pg_proc p WHERE p.oid = $1::regprocedure`, [sig]);
  return fn;
}
async function overloads() {
  const [{ n }] = await q<{ n: number }>(`SELECT count(*)::int AS n FROM pg_proc p JOIN pg_namespace s ON s.oid = p.pronamespace
    WHERE (s.nspname, p.proname) IN (('private', 'own_number_pass'), ('public', 'svc_own_number_pass'))`);
  return n;
}

beforeAll(async () => { pool = new pg.Pool({ connectionString: url, max: 4 }); });
afterAll(async () => { await pool?.end(); });

describe('M593 final state', () => {
  it('private.own_number_pass: STABLE, SECURITY DEFINER, search_path \'\', text, EXECUTE for service_role only', async () => {
    expect(await fnState(RULE)).toEqual({ definer: true, config: ['search_path=""'], volatility: 's', result: 'text', acl: 'service_role:EXECUTE' });
  });

  it('public.svc_own_number_pass: STABLE, SECURITY INVOKER wrapper, text, EXECUTE for service_role only', async () => {
    expect(await fnState(SVC)).toEqual({ definer: false, config: ['search_path=public, pg_temp'], volatility: 's', result: 'text', acl: 'service_role:EXECUTE' });
  });

  it('one overload each', async () => { expect(await overloads()).toBe(2); });

  it('anon and authenticated cannot ask; no app role can read own_number_retirements', async () => {
    for (const role of ['anon', 'authenticated']) {
      const c = await pool.connect();
      try {
        await c.query('BEGIN');
        await c.query(`SET LOCAL ROLE ${role}`);
        await expect(c.query('SELECT public.svc_own_number_pass($1, $2)', [randomUUID(), randomUUID()])).rejects.toThrow(/permission denied/);
      } finally { await c.query('ROLLBACK'); c.release(); }
    }
    for (const role of ['anon', 'authenticated', 'service_role']) {
      const c = await pool.connect();
      try {
        await c.query('BEGIN');
        await c.query(`SET LOCAL ROLE ${role}`);
        await expect(c.query('SELECT 1 FROM public.own_number_retirements LIMIT 1')).rejects.toThrow(/permission denied/);
      } finally { await c.query('ROLLBACK'); c.release(); }
    }
  });
});

describe('M593 answers', () => {
  it('open: a left own number inside its window, row intact, key kept', async () => {
    const { id, ch } = await leftNumber();
    expect(await pass(ch, id)).toBe('open');
  });

  it('open on day 29, closed on day 31 (usable_until is the line)', async () => {
    const day29 = await leftNumber({}, { retired_at: new Date(Date.now() - 29 * 86400e3), usable_until: new Date(Date.now() + 86400e3) });
    expect(await pass(day29.ch, day29.id)).toBe('open');
    const day31 = await leftNumber({}, { retired_at: new Date(Date.now() - 31 * 86400e3), usable_until: new Date(Date.now() - 86400e3) });
    expect(await pass(day31.ch, day31.id)).toBe('closed');
  });

  it('closed: key erased, blank key, null key', async () => {
    const erased = await leftNumber({}, { key_erased_at: new Date() });
    expect(await pass(erased.ch, erased.id)).toBe('closed');
    const blank = await leftNumber({ meta_access_token: '   ' });
    expect(await pass(blank.ch, blank.id)).toBe('closed');
    const none = await leftNumber({ meta_access_token: null });
    expect(await pass(none.ch, none.id)).toBe('closed');
  });

  it('closed: the row is active again, reused by another shop, not embedded_signup, phone id changed or gone', async () => {
    const active = await leftNumber({ is_active: true });
    expect(await pass(active.ch, active.id)).toBe('closed');

    const reused = await leftNumber();
    await q('UPDATE public.whatsapp_channels SET business_id = $2 WHERE id = $1', [reused.ch, await shop()]);
    expect(await pass(reused.ch, reused.id)).toBe('closed');

    const hosted = await leftNumber({ connection_method: 'waaiio_hosted' });
    expect(await pass(hosted.ch, hosted.id)).toBe('closed');

    const changed = await leftNumber({}, { phone_number_id: 'pid-other' });
    expect(await pass(changed.ch, changed.id)).toBe('closed');

    const noPid = await leftNumber({ phone_number_id: null }, { phone_number_id: 'pid-was' });
    expect(await pass(noPid.ch, noPid.id)).toBe('closed');
  });

  it('closed: the row is gone', async () => {
    const gone = await leftNumber();
    await q('DELETE FROM public.whatsapp_channels WHERE id = $1', [gone.ch]);
    expect(await pass(gone.ch, gone.id)).toBe('closed');
  });

  it('none: no retirement record, another shop asking, null input, unknown channel', async () => {
    const id = await shop();
    const d = digits();
    const live = await insert('public.whatsapp_channels', { country_code: 'NG', channel_type: 'dedicated', provider: 'meta_cloud', phone_number: d,
      phone_number_id: `pid-${d}`, waba_id: 'waba', connection_method: 'embedded_signup', meta_access_token: 'enc:own-key', business_id: id });
    expect(await pass(live, id)).toBe('none');
    const inactive = await insert('public.whatsapp_channels', { country_code: 'NG', channel_type: 'dedicated', provider: 'meta_cloud', phone_number: digits(),
      phone_number_id: `pid-${digits()}`, waba_id: 'waba', connection_method: 'embedded_signup', meta_access_token: 'enc:own-key', business_id: id, is_active: false });
    expect(await pass(inactive, id)).toBe('none');

    const left = await leftNumber();
    expect(await pass(left.ch, await shop())).toBe('none');
    expect(await pass(left.ch, null)).toBe('none');
    expect(await pass(null, left.id)).toBe('none');
    expect(await pass(randomUUID(), left.id)).toBe('none');
  });
});

describe('M593 convergence and rollback', () => {
  it('applies again with the same result', async () => {
    const before = [await fnState(RULE), await fnState(SVC)];
    const c = await pool.connect();
    try {
      await c.query('BEGIN');
      await c.query(MIGRATION_IN_TX);
      const after = await c.query(`SELECT count(*)::int AS n FROM pg_proc p JOIN pg_namespace s ON s.oid = p.pronamespace
        WHERE (s.nspname, p.proname) IN (('private', 'own_number_pass'), ('public', 'svc_own_number_pass'))`);
      expect(after.rows[0].n).toBe(2);
    } finally { await c.query('ROLLBACK'); c.release(); }
    expect([await fnState(RULE), await fnState(SVC)]).toEqual(before);
  });

  it('the rollback file drops both functions and nothing else', async () => {
    const c = await pool.connect();
    try {
      await c.query('BEGIN');
      await c.query(ROLLBACK_IN_TX);
      const { rows } = await c.query(`SELECT count(*)::int AS n FROM pg_proc p JOIN pg_namespace s ON s.oid = p.pronamespace
        WHERE (s.nspname, p.proname) IN (('private', 'own_number_pass'), ('public', 'svc_own_number_pass'))`);
      expect(rows[0].n).toBe(0);
      const t = await c.query(`SELECT to_regclass('public.own_number_retirements') IS NOT NULL AS kept`);
      expect(t.rows[0].kept).toBe(true);
    } finally { await c.query('ROLLBACK'); c.release(); }
    expect(await overloads()).toBe(2);
  });
});
