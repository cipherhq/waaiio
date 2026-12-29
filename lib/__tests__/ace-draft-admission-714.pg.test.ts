/**
 * M714 Ace drafts admission, finish/release and usage log (#1641 S3, S3a, S5, S12),
 * on the full migration-replayed PostgreSQL 17 catalog.
 */
import { randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

const url = process.env.ACE_DRAFT_TEST_DATABASE_URL;
if (!url || !['localhost', '127.0.0.1'].includes(new URL(url).hostname)
    || new URL(url).pathname !== '/waaiio_ace_draft_714_test') {
  throw new Error('Dedicated disposable PostgreSQL required for M714');
}
const ROOT = path.resolve(__dirname, '..', '..');
const MIGRATION = readFileSync(path.join(ROOT, 'supabase/migrations/714_ace_draft_admission.sql'), 'utf8');
const ROLLBACK = readFileSync(path.join(ROOT, 'docs/ops/714-ace-draft-admission-rollback.sql'), 'utf8');

const pool = new pg.Pool({ connectionString: url, max: 20 });
const q = async (sql: string, args: unknown[] = []) => (await pool.query(sql, args)).rows;
beforeAll(async () => {
  // Same prerequisite as the M669 suite: hosted staging and production already
  // grant service_role SELECT/INSERT/UPDATE on ai_usage; the oracle replay
  // excludes historical hosted grants. Reproduce it on this disposable clone
  // only. M714 changes no ai_usage ACL.
  await q('GRANT SELECT, INSERT, UPDATE ON public.ai_usage TO service_role');
});
afterAll(() => pool.end());
const MONTH = "to_char(now() AT TIME ZONE 'UTC','YYYY-MM')";
const FNS = [
  'public.admit_ace_request(uuid,integer,text,text)',
  'public.finish_ace_request(uuid,uuid,integer,integer)',
  'public.release_ace_request(uuid,uuid,text,integer,integer)',
];
let serial = 0;

async function shop() {
  const id = randomUUID(), owner = randomUUID();
  await q('INSERT INTO auth.users (id,email) VALUES ($1,$2)', [owner, `${owner}@example.test`]);
  await q(`INSERT INTO public.businesses (id, owner_id, name, slug, country_code, address, city, neighborhood, phone, status)
    VALUES ($1,$2,'M714 shop',$3,'NG','Test','Test','Test',$4,'pending')`,
  [id, owner, `m714-${id}`, `+234714${Date.now().toString().slice(-5)}${String(serial++).padStart(3, '0')}`]);
  return { id, owner };
}

async function asService<T = Record<string, unknown>>(sql: string, args: unknown[]): Promise<T[]> {
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    await client.query('SET LOCAL ROLE service_role');
    const result = await client.query(sql, args);
    await client.query('COMMIT');
    return result.rows as T[];
  } catch (err) {
    await client.query('ROLLBACK');
    throw err;
  } finally { client.release(); }
}
const admit = async (id: string, limit: number, skill = 'custom_flow') =>
  (await asService<{ id: string | null }>('SELECT public.admit_ace_request($1,$2,$3,$4) AS id', [id, limit, skill, 'claude-haiku-4-5-20251001']))[0].id;
const finish = async (log: string, biz: string) =>
  (await asService<{ ok: boolean }>('SELECT public.finish_ace_request($1,$2,$3,$4) AS ok', [log, biz, 120, 80]))[0].ok;
const release = async (log: string, biz: string, outcome = 'invalid') =>
  (await asService<{ ok: boolean }>('SELECT public.release_ace_request($1,$2,$3,$4,$5) AS ok', [log, biz, outcome, 100, 10]))[0].ok;
const count = async (id: string, month = MONTH) =>
  (await q(`SELECT ace_setup_count FROM public.ai_usage WHERE business_id=$1 AND month_key=${month}`, [id]))[0]?.ace_setup_count ?? null;
const logs = async (id: string) => q('SELECT * FROM public.ace_draft_log WHERE business_id=$1 ORDER BY created_at, id', [id]);

async function catalog() {
  return q(`SELECT p.oid::regprocedure::text AS fn, md5(pg_get_functiondef(p.oid)) AS def, p.prosecdef, p.proconfig,
      has_function_privilege('anon', p.oid, 'EXECUTE') AS anon, has_function_privilege('authenticated', p.oid, 'EXECUTE') AS auth,
      has_function_privilege('service_role', p.oid, 'EXECUTE') AS service
    FROM pg_proc p WHERE p.oid = ANY(SELECT to_regprocedure(f) FROM unnest($1::text[]) AS f) ORDER BY 1`, [FNS])
    .then(async fns => ({
      fns,
      table: await q(`SELECT c.relrowsecurity, c.relacl::text AS acl,
          (SELECT array_agg(polname || ':' || pg_get_expr(polqual, polrelid) ORDER BY polname) FROM pg_policy WHERE polrelid = c.oid) AS policies,
          (SELECT array_agg(conname || ':' || pg_get_constraintdef(oid) ORDER BY conname) FROM pg_constraint WHERE conrelid = c.oid) AS constraints
        FROM pg_class c WHERE c.oid = to_regclass('public.ace_draft_log')`),
    }));
}

describe('M714 Ace drafts admission', () => {
  it('functions are SECURITY INVOKER, pin an empty search path, and are service-role only', async () => {
    const { fns } = await catalog();
    expect(fns).toHaveLength(3);
    for (const row of fns) {
      expect(row).toMatchObject({ prosecdef: false, proconfig: ['search_path=""'], anon: false, auth: false, service: true });
    }
  });

  it('log table has RLS on, no text columns for merchant content, and only an admin read policy', async () => {
    const { table } = await catalog();
    expect(table[0].relrowsecurity).toBe(true);
    expect(table[0].policies).toEqual(['ace_draft_log_admin_read:is_admin()']);
    const cols = (await q(`SELECT column_name FROM information_schema.columns WHERE table_schema='public' AND table_name='ace_draft_log' ORDER BY ordinal_position`)).map(r => r.column_name);
    expect(cols).toEqual(['id', 'business_id', 'month_key', 'skill', 'model', 'input_tokens', 'output_tokens', 'outcome', 'released_at', 'created_at']);
    expect((await q(`SELECT has_table_privilege('anon','public.ace_draft_log','SELECT') a, has_table_privilege('authenticated','public.ace_draft_log','INSERT') i,
      has_table_privilege('authenticated','public.ace_draft_log','UPDATE') u, has_table_privilege('authenticated','public.ace_draft_log','DELETE') d`))[0])
      .toEqual({ a: false, i: false, u: false, d: false });
  });

  it('rejects bad parameters without writing anything', async () => {
    const { id } = await shop();
    for (const limit of [-1, 10001, null]) {
      await expect(asService('SELECT public.admit_ace_request($1,$2,$3,$4)', [id, limit, 'custom_flow', 'm'])).rejects.toMatchObject({ code: '22023' });
    }
    await expect(asService('SELECT public.admit_ace_request($1,$2,$3,$4)', [null, 3, 'custom_flow', 'm'])).rejects.toMatchObject({ code: '22023' });
    await expect(asService('SELECT public.release_ace_request($1,$2,$3,null,null)', [randomUUID(), id, 'ok'])).rejects.toMatchObject({ code: '22023' });
    // An unknown skill fails the CHECK, and the count in the same transaction is undone.
    await expect(admit(id, 3, 'refund_money')).rejects.toMatchObject({ code: '23514' });
    expect(await count(id)).toBeNull();
    expect(await logs(id)).toHaveLength(0);
  });

  it('a limit of 0 admits nothing and writes nothing', async () => {
    const { id } = await shop();
    expect(await admit(id, 0)).toBeNull();
    expect(await count(id)).toBeNull();
    expect(await logs(id)).toHaveLength(0);
  });

  it('admission counts the try and creates its pending log row in the same step', async () => {
    const { id } = await shop();
    const log = await admit(id, 3, 'broadcast_message');
    expect(log).toMatch(/^[0-9a-f-]{36}$/);
    expect(await count(id)).toBe(1);
    const [row] = await logs(id);
    const month = (await q(`SELECT ${MONTH} AS m`))[0].m;
    expect(row).toMatchObject({ id: log, skill: 'broadcast_message', outcome: 'pending', released_at: null, month_key: month, input_tokens: null });
  });

  it('six concurrent tries at a limit of 3 admit exactly three, each with one log row', async () => {
    const { id } = await shop();
    const results = await Promise.all(Array.from({ length: 6 }, () => admit(id, 3)));
    expect(results.filter(Boolean)).toHaveLength(3);
    expect(await count(id)).toBe(3);
    expect(await logs(id)).toHaveLength(3);
    // At the limit: no row, no count.
    expect(await admit(id, 3)).toBeNull();
    expect(await logs(id)).toHaveLength(3);
  });

  it('a limit raised in settings applies at once (same month)', async () => {
    const { id } = await shop();
    for (let i = 0; i < 3; i++) expect(await admit(id, 3)).not.toBeNull();
    expect(await admit(id, 3)).toBeNull();
    expect(await admit(id, 30)).not.toBeNull();
    expect(await count(id)).toBe(4);
  });

  it('finish marks the row ok once; a release after finish changes nothing', async () => {
    const { id } = await shop();
    const log = (await admit(id, 3))!;
    expect(await finish(log, id)).toBe(true);
    expect(await finish(log, id)).toBe(false);
    expect(await release(log, id)).toBe(false);
    expect(await count(id)).toBe(1);
    expect((await logs(id))[0]).toMatchObject({ outcome: 'ok', released_at: null, input_tokens: 120, output_tokens: 80 });
  });

  it('release gives a failed try back exactly once and records the outcome', async () => {
    const { id } = await shop();
    const log = (await admit(id, 3))!;
    expect(await release(log, id, 'provider_error')).toBe(true);
    expect(await count(id)).toBe(0);
    expect(await release(log, id, 'timeout')).toBe(false);
    expect(await finish(log, id)).toBe(false);
    expect(await count(id)).toBe(0);
    const [row] = await logs(id);
    expect(row.outcome).toBe('provider_error');
    expect(row.released_at).not.toBeNull();
  });

  it('two concurrent releases of one row decrement the counter once', async () => {
    const { id } = await shop();
    const first = (await admit(id, 5))!;
    await admit(id, 5);
    const results = await Promise.all([release(first, id), release(first, id), release(first, id)]);
    expect(results.filter(Boolean)).toHaveLength(1);
    expect(await count(id)).toBe(1);
  });

  it('a release or finish naming another business changes nothing', async () => {
    const a = await shop(), b = await shop();
    const log = (await admit(a.id, 3))!;
    await admit(b.id, 3);
    expect(await release(log, b.id)).toBe(false);
    expect(await finish(log, b.id)).toBe(false);
    expect(await count(a.id)).toBe(1);
    expect(await count(b.id)).toBe(1);
    expect((await logs(a.id))[0].outcome).toBe('pending');
  });

  it('a release across a month boundary gives the try back to the admitted month', async () => {
    const { id } = await shop();
    const log = (await admit(id, 3))!;
    await admit(id, 3);
    // Move the row and its count to an earlier month, as if admitted on the 31st.
    await q(`UPDATE public.ai_usage SET month_key='2000-01' WHERE business_id=$1`, [id]);
    await q(`UPDATE public.ace_draft_log SET month_key='2000-01' WHERE id=$1`, [log]);
    await admit(id, 3);
    expect(await release(log, id)).toBe(true);
    expect(await count(id, "'2000-01'")).toBe(1);
    expect(await count(id)).toBe(1);
  });

  it('the counter never goes below zero', async () => {
    const { id } = await shop();
    const log = (await admit(id, 3))!;
    await q(`UPDATE public.ai_usage SET ace_setup_count=0 WHERE business_id=$1`, [id]);
    expect(await release(log, id)).toBe(true);
    expect(await count(id)).toBe(0);
  });

  it('a try never finished or released stays pending and counted', async () => {
    const { id } = await shop();
    await admit(id, 3);
    expect(await count(id)).toBe(1);
    expect((await logs(id))[0]).toMatchObject({ outcome: 'pending', released_at: null });
  });

  it('shares the counter with M669 (setup chat and drafts use one allowance)', async () => {
    const { id } = await shop();
    await asService('SELECT public.consume_ace_setup_request($1,3)', [id]);
    await admit(id, 3);
    await admit(id, 3);
    expect(await admit(id, 3)).toBeNull();
    expect(await count(id)).toBe(3);
  });

  it('non-admin users read no rows and cannot write; an aal2 admin can read', async () => {
    const { id, owner } = await shop();
    await admit(id, 3);
    const admin = randomUUID();
    await q(`INSERT INTO auth.users (id,email,raw_app_meta_data) VALUES ($1,$2,'{"role":"admin"}'::jsonb)`, [admin, `${admin}@example.test`]);
    const client = await pool.connect();
    try {
      await client.query('BEGIN');
      await client.query(`CREATE FUNCTION auth.jwt() RETURNS jsonb LANGUAGE sql STABLE AS
        $$ SELECT coalesce(nullif(current_setting('request.jwt.claims', true), ''), '{}')::jsonb $$`);
      await client.query('GRANT EXECUTE ON FUNCTION auth.jwt() TO authenticated');
      const as = async (sub: string, aal: string) => {
        await client.query('RESET ROLE');
        await client.query("SELECT set_config('request.jwt.claims',$1,true), set_config('request.jwt.claim.sub',$2,true)", [JSON.stringify({ sub, role: 'authenticated', aal }), sub]);
        await client.query('SET LOCAL ROLE authenticated');
        return (await client.query('SELECT count(*)::int AS n FROM public.ace_draft_log WHERE business_id=$1', [id])).rows[0].n;
      };
      expect(await as(owner, 'aal2')).toBe(0);
      expect(await as(admin, 'aal1')).toBe(0);
      expect(await as(admin, 'aal2')).toBe(1);
      await client.query('SAVEPOINT w');
      await expect(client.query(`INSERT INTO public.ace_draft_log (business_id,month_key,skill,model) VALUES ($1,'2000-01','custom_flow','m')`, [id])).rejects.toMatchObject({ code: '42501' });
      await client.query('ROLLBACK TO SAVEPOINT w');
      await client.query('RESET ROLE');
      await client.query('SET LOCAL ROLE anon');
      await expect(client.query('SELECT 1 FROM public.ace_draft_log LIMIT 1')).rejects.toMatchObject({ code: '42501' });
    } finally {
      await client.query('ROLLBACK');
      client.release();
    }
  });

  it('rollback removes every M714 object and re-applying restores the same catalog', async () => {
    const before = await catalog();
    await q(ROLLBACK);
    expect((await q(`SELECT to_regclass('public.ace_draft_log') AS t`))[0].t).toBeNull();
    expect(await q(`SELECT proname FROM pg_proc WHERE proname IN ('admit_ace_request','finish_ace_request','release_ace_request')`)).toEqual([]);
    // M669 is untouched by the rollback.
    expect(await q(`SELECT 1 FROM pg_proc WHERE oid = to_regprocedure('public.consume_ace_setup_request(uuid,integer)')`)).toHaveLength(1);
    await q(MIGRATION);
    expect(await catalog()).toEqual(before);
  });
});
