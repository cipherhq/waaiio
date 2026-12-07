/**
 * M590 on real PostgreSQL 17 (a clone of the catalog oracle's database: every
 * migration replayed with production default privileges).
 *
 *   final state    refund_requests has exactly two SELECT policies (admins, and
 *                  the shop's owner), row-level security on, anon nothing,
 *                  authenticated SELECT only, and service_role keeps what the
 *                  bot and the server routes use
 *   admin session  an aal2 admin reads every shop's requests but cannot insert,
 *                  update or delete; an aal1 admin and other staff roles read none
 *   owner session  reads only its own shop's requests, read-only
 *   service_role   still inserts and updates requests (bot, decide and refund routes)
 *   convergence    from wider grants and the old write policy, the migration ends
 *                  at the same state, and a second run changes nothing
 *
 * Fails, never skips, without a disposable local database.
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { randomUUID } from 'node:crypto';
import pg from 'pg';

const url = process.env.TEST_DATABASE_URL;
if (!url) throw new Error('TEST_DATABASE_URL is required for the M590 tests');
if (!['localhost', '127.0.0.1', '[::1]'].includes(new URL(url).hostname)) throw new Error('Disposable local PostgreSQL required');

const MIGRATION = readFileSync(join(process.cwd(), 'supabase/migrations/590_refund_requests_read_only_sessions.sql'), 'utf8');

let pool: pg.Pool;

// Table grants other than the owner's, as "role:PRIVILEGE" sorted.
async function tableGrants(client: pg.PoolClient | pg.Pool): Promise<string> {
  const { rows } = await client.query(
    `SELECT coalesce(string_agg(CASE WHEN a.grantee = 0 THEN 'PUBLIC' ELSE pg_get_userbyid(a.grantee) END || ':' || a.privilege_type, ' '
              ORDER BY CASE WHEN a.grantee = 0 THEN 'PUBLIC' ELSE pg_get_userbyid(a.grantee) END COLLATE "C", a.privilege_type COLLATE "C"), '') AS grants
       FROM pg_class c CROSS JOIN LATERAL aclexplode(c.relacl) a
      WHERE c.oid = 'public.refund_requests'::regclass AND a.grantee <> c.relowner`);
  return rows[0].grants;
}

async function policies(client: pg.PoolClient | pg.Pool) {
  const { rows } = await client.query(
    `SELECT polname, polcmd::text AS cmd, polpermissive AS permissive, polroles::text AS roles,
            pg_get_expr(polqual, polrelid) AS qual, pg_get_expr(polwithcheck, polrelid) AS with_check
       FROM pg_policy WHERE polrelid = 'public.refund_requests'::regclass ORDER BY polname`);
  return rows;
}

// Runs `sql` as `role` with these JWT claims inside a savepoint; returns rows, or the error code.
async function asRole(client: pg.PoolClient, role: string, claims: Record<string, unknown> | null, sql: string, params: unknown[] = []) {
  await client.query('SAVEPOINT attempt');
  try {
    await client.query(`SET LOCAL ROLE ${role}`);
    await client.query(`SELECT set_config('request.jwt.claims', $1, true)`, [claims ? JSON.stringify(claims) : '']);
    const result = await client.query(sql, params);
    await client.query('RELEASE SAVEPOINT attempt');
    return { rows: result.rows, rowCount: result.rowCount, code: null as string | null };
  } catch (error) {
    await client.query('ROLLBACK TO SAVEPOINT attempt');
    return { rows: [], rowCount: 0, code: (error as { code?: string }).code ?? 'unknown' };
  } finally {
    await client.query('RESET ROLE');
  }
}

/**
 * One transaction (always rolled back) holding two shops, their owners, staff
 * users and one pending request per shop. Supabase's auth.jwt() is added here
 * when the replayed schema lacks it, so public.is_admin() reads the claims as
 * in production.
 */
async function withFixture(run: (c: pg.PoolClient, f: Record<string, string>) => Promise<void>) {
  const client = await pool.connect();
  const f = {
    admin: randomUUID(), support: randomUUID(), finance: randomUUID(), owner: randomUUID(), otherOwner: randomUUID(),
    shop: randomUUID(), otherShop: randomUUID(), pay: randomUUID(), otherPay: randomUUID(), req: randomUUID(), otherReq: randomUUID(),
  };
  try {
    await client.query('BEGIN');
    await client.query(`DO $$ BEGIN
      IF to_regprocedure('auth.jwt()') IS NULL THEN
        CREATE FUNCTION auth.jwt() RETURNS jsonb LANGUAGE sql STABLE AS
          $f$ SELECT coalesce(nullif(current_setting('request.jwt.claims', true), ''), '{}')::jsonb $f$;
        GRANT EXECUTE ON FUNCTION auth.jwt() TO anon, authenticated, service_role;
      END IF;
    END $$`);
    await client.query(`ALTER TABLE auth.users DISABLE TRIGGER ALL`);
    for (const [id, role] of [[f.admin, 'admin'], [f.support, 'support'], [f.finance, 'finance'], [f.owner, null], [f.otherOwner, null]] as const) {
      await client.query(`INSERT INTO auth.users (id, raw_app_meta_data) VALUES ($1, $2)`, [id, JSON.stringify(role ? { role } : {})]);
    }
    await client.query(`ALTER TABLE auth.users ENABLE TRIGGER ALL`);
    // businesses.owner_id references profiles; with the auth trigger off, the profile rows are added here.
    for (const id of [f.admin, f.support, f.finance, f.owner, f.otherOwner]) {
      await client.query(`INSERT INTO public.profiles (id, first_name, last_name, email) VALUES ($1, 'Refund', 'Requests', 'rr590-' || $1::text || '@test.local')`, [id]);
    }
    for (const [shop, owner, pay, req] of [[f.shop, f.owner, f.pay, f.req], [f.otherShop, f.otherOwner, f.otherPay, f.otherReq]]) {
      await client.query(`INSERT INTO public.businesses (id, owner_id, name, slug, address, city, phone, status, subscription_tier, country_code)
        VALUES ($1::uuid, $2, 'Shop 590', 'rr590-' || $1::text, '1 St', 'Lagos', '+2348000000590', 'active', 'free', 'NG')`, [shop, owner]);
      await client.query(`INSERT INTO public.payments (id, business_id, amount, currency, gateway, gateway_reference, status)
        VALUES ($1, $2, 5000, 'NGN', 'paystack', 'rr590_' || $1::text, 'success')`, [pay, shop]);
      await client.query(`INSERT INTO public.refund_requests (id, business_id, payment_id, customer_phone, customer_name, amount, reason)
        VALUES ($1, $2, $3, '2348000000000', 'Ada', 5000, 'late')`, [req, shop, pay]);
    }
    await run(client, f);
  } finally {
    await client.query('ROLLBACK');
    client.release();
  }
}

const claims = (sub: string, aal = 'aal2') => ({ sub, role: 'authenticated', aal });
const ids = (rows: Array<{ id: string }>) => rows.map(r => r.id).sort();

beforeAll(async () => {
  pool = new pg.Pool({ connectionString: url, max: 2 });
  const { rows } = await pool.query(`SELECT current_setting('server_version_num')::int AS v`);
  if (rows[0].v < 170000) throw new Error('PostgreSQL 17 required (production runs 17)');
});
afterAll(async () => { await pool?.end(); });

describe('M590 final state', () => {
  it('has exactly two SELECT policies: admins, and the shop owner (unchanged)', async () => {
    const rows = await policies(pool);
    expect(rows.map(r => [r.polname, r.cmd, r.permissive, r.roles, r.with_check])).toEqual([
      ['owners_view_refund_requests', 'r', true, '{0}', null],
      ['refund_requests_admin_select', 'r', true, '{0}', null],
    ]);
    expect(rows[1].qual).toBe('is_admin()');
    expect(rows[0].qual).toMatch(/business_id IN \( SELECT businesses\.id\s+FROM businesses\s+WHERE \(businesses\.owner_id = auth\.uid\(\)\)\)/);
  });

  it('keeps row-level security on; anon nothing, authenticated SELECT only, no column grants for them', async () => {
    const { rows } = await pool.query(`SELECT relrowsecurity FROM pg_class WHERE oid = 'public.refund_requests'::regclass`);
    expect(rows[0].relrowsecurity).toBe(true);
    const grants = (await tableGrants(pool)).split(' ');
    expect(grants.filter(g => g.startsWith('anon:') || g.startsWith('PUBLIC:'))).toEqual([]);
    expect(grants.filter(g => g.startsWith('authenticated:'))).toEqual(['authenticated:SELECT']);
    const columns = await pool.query(`SELECT 1 FROM pg_attribute t CROSS JOIN LATERAL aclexplode(t.attacl) a
      WHERE t.attrelid = 'public.refund_requests'::regclass AND t.attnum > 0 AND NOT t.attisdropped
        AND (a.grantee = 0 OR pg_get_userbyid(a.grantee) IN ('anon', 'authenticated'))`);
    expect(columns.rowCount).toBe(0);
  });

  it('leaves service_role\'s table privileges exactly as they were', async () => {
    // Production gives service_role table access through Supabase default privileges;
    // the replay does not, so the access is given here first, then M590 must keep it.
    const client = await pool.connect();
    try {
      await client.query('BEGIN');
      await client.query('GRANT ALL ON public.refund_requests TO service_role');
      const service = async () => (await tableGrants(client)).split(' ').filter(g => g.startsWith('service_role:'));
      const before = await service();
      expect(before).toEqual(expect.arrayContaining(['service_role:DELETE', 'service_role:INSERT', 'service_role:SELECT', 'service_role:UPDATE']));
      await client.query(MIGRATION);
      expect(await service()).toEqual(before);
    } finally {
      await client.query('ROLLBACK');
      client.release();
    }
  });
});

describe('M590 signed-in sessions are read-only', () => {
  it('an aal2 admin reads every shop\'s requests but cannot insert, update or delete', async () => {
    await withFixture(async (c, f) => {
      const read = await asRole(c, 'authenticated', claims(f.admin), `SELECT id FROM public.refund_requests WHERE id = ANY($1::uuid[])`, [[f.req, f.otherReq]]);
      expect(read.code).toBeNull();
      expect(ids(read.rows)).toEqual([f.req, f.otherReq].sort());
      expect((await asRole(c, 'authenticated', claims(f.admin), `INSERT INTO public.refund_requests (business_id, payment_id, customer_phone, amount)
        VALUES ($1, $2, '2348000000001', 1)`, [f.shop, f.pay])).code).toBe('42501');
      expect((await asRole(c, 'authenticated', claims(f.admin), `UPDATE public.refund_requests SET status = 'rejected' WHERE id = $1`, [f.req])).code).toBe('42501');
      expect((await asRole(c, 'authenticated', claims(f.admin), `DELETE FROM public.refund_requests WHERE id = $1`, [f.req])).code).toBe('42501');
      const after = await c.query(`SELECT status FROM public.refund_requests WHERE id = $1`, [f.req]);
      expect(after.rows[0].status).toBe('pending');
    });
  });

  it('an aal1 admin, support and finance read none (unchanged: admin only, at aal2)', async () => {
    await withFixture(async (c, f) => {
      for (const who of [claims(f.admin, 'aal1'), claims(f.support), claims(f.finance)]) {
        const read = await asRole(c, 'authenticated', who, `SELECT id FROM public.refund_requests WHERE id = ANY($1::uuid[])`, [[f.req, f.otherReq]]);
        expect(read.code).toBeNull();
        expect(read.rows).toEqual([]);
      }
    });
  });

  it('a shop owner reads only its own shop\'s requests, and cannot change them', async () => {
    await withFixture(async (c, f) => {
      const read = await asRole(c, 'authenticated', claims(f.owner), `SELECT id FROM public.refund_requests WHERE id = ANY($1::uuid[])`, [[f.req, f.otherReq]]);
      expect(read.code).toBeNull();
      expect(ids(read.rows)).toEqual([f.req]);
      expect((await asRole(c, 'authenticated', claims(f.owner), `UPDATE public.refund_requests SET status = 'approved' WHERE id = $1`, [f.req])).code).toBe('42501');
      expect((await asRole(c, 'authenticated', claims(f.owner), `DELETE FROM public.refund_requests WHERE id = $1`, [f.req])).code).toBe('42501');
    });
  });

  it('anon can neither read nor write', async () => {
    await withFixture(async (c, f) => {
      expect((await asRole(c, 'anon', null, `SELECT id FROM public.refund_requests`)).code).toBe('42501');
      expect((await asRole(c, 'anon', null, `UPDATE public.refund_requests SET status = 'rejected' WHERE id = $1`, [f.req])).code).toBe('42501');
    });
  });

  it('service_role still inserts and updates requests (bot insert, decide and refund routes)', async () => {
    await withFixture(async (c, f) => {
      // Production's default privileges for service_role (see above), then M590 again.
      await c.query('GRANT SELECT, INSERT, UPDATE ON public.refund_requests TO service_role');
      await c.query(MIGRATION);
      const insert = await asRole(c, 'service_role', null, `INSERT INTO public.refund_requests (business_id, payment_id, customer_phone, amount)
        VALUES ($1, $2, '2348000000002', 100) RETURNING id`, [f.shop, f.pay]);
      expect(insert.code).toBeNull();
      expect(insert.rowCount).toBe(1);
      const update = await asRole(c, 'service_role', null, `UPDATE public.refund_requests SET status = 'rejected', admin_notes = 'Duplicate'
        WHERE id = $1 AND status = 'pending' RETURNING id`, [f.req]);
      expect(update.code).toBeNull();
      expect(update.rowCount).toBe(1);
    });
  });
});

describe('M590 convergence', () => {
  it('ends at the same state from wider grants and the old write policy, and is a no-op the second time', async () => {
    const client = await pool.connect();
    try {
      await client.query('BEGIN');
      const finalGrants = await tableGrants(client);
      const finalPolicies = await policies(client);
      await client.query(`DROP POLICY refund_requests_admin_select ON public.refund_requests;
        CREATE POLICY refund_requests_admin_all ON public.refund_requests FOR ALL USING (public.is_admin());
        GRANT ALL ON public.refund_requests TO anon, authenticated, PUBLIC;`);
      expect(await tableGrants(client)).toContain('authenticated:UPDATE');
      await client.query(MIGRATION);
      expect(await tableGrants(client)).toBe(finalGrants);
      expect(await policies(client)).toEqual(finalPolicies);
      await client.query(MIGRATION);
      expect(await tableGrants(client)).toBe(finalGrants);
      expect(await policies(client)).toEqual(finalPolicies);
    } finally {
      await client.query('ROLLBACK');
      client.release();
    }
  });
});
