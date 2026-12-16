/**
 * M633: tighten the storage read policy for the business-documents bucket (remove broad list
 * access; public file URLs unchanged). Real PostgreSQL: a copy of the release oracle database
 * (every migration applied). Runs against TEST_DATABASE_URL and FAILS, never skips, without it.
 *
 * Supabase Storage lists a bucket by reading storage.objects as the caller (RLS applies), and
 * serves /storage/v1/object/public/... URLs of a public bucket without reading it as the caller.
 * So a SELECT on storage.objects as `anon` / `authenticated` with JWT claims is the list probe,
 * and `storage.buckets.public` is what keeps public URLs working.
 *
 * The file first rebuilds the state before M633 (production's grants on storage.objects for the
 * API roles and the M033 policy, through the rollback file), proves that state is open (fixture
 * control), then applies the migration file from disk and probes:
 *
 *   anon         reads and lists nothing in the bucket: refused outright as the migrations leave
 *                grants (M293), and zero rows where anon may read every public table
 *   stranger     a signed-in user with no business reads nothing
 *   other owner  reads only its own business folder
 *   owner        reads, uploads, updates and deletes in its own folder; cannot write elsewhere
 *   service      reads every object
 *   bucket       stays public; the remaining business-documents policies are exactly M133 + M492
 *   re-run       the exact file again changes nothing and its self-check passes
 *   rollback     docs/ops rollback restores the M033 policy; M633 then re-applies
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import pg from 'pg';
import { readFileSync } from 'node:fs';
import { randomUUID } from 'node:crypto';

const URL_DB = process.env.TEST_DATABASE_URL;
if (!URL_DB) throw new Error('TEST_DATABASE_URL is required (real PostgreSQL); this test never skips');
if (!['localhost', '127.0.0.1', '[::1]'].includes(new URL(URL_DB).hostname)) throw new Error('Disposable local PostgreSQL required');

const M633 = readFileSync('supabase/migrations/633_business_documents_read_policy.sql', 'utf8');
const ROLLBACK = readFileSync('docs/ops/633-business-documents-read-policy-rollback.sql', 'utf8');
const BUCKET = 'business-documents';

const pool = new pg.Pool({ connectionString: URL_DB, max: 4 });
const q = async (sql: string, args: unknown[] = []) => (await pool.query(sql, args)).rows;

/**
 * `anonReadsTables`: M293 revoked every anon privilege on public.businesses, and the owner policy
 * (role PUBLIC, M133) reads that table (whose own policies read further tables), so as the migrations
 * leave it an anon read of storage.objects is refused (42501). This flag grants anon SELECT on every
 * public table inside the probe's own transaction (rolled back), the worst case, to prove the bucket
 * stays closed to anon even where those reads are allowed.
 */
type Caller = { role: 'anon' | 'authenticated' | 'service_role'; sub?: string; anonReadsTables?: boolean };

/** Runs one statement as an API role with JWT claims, in its own transaction (rolled back). */
async function as(caller: Caller, sql: string, args: unknown[] = []): Promise<{ rows: Record<string, unknown>[]; code?: string }> {
  const c = await pool.connect();
  try {
    await c.query('BEGIN');
    if (caller.anonReadsTables) await c.query('GRANT SELECT ON ALL TABLES IN SCHEMA public TO anon');
    await c.query(`SELECT set_config('request.jwt.claims', $1, true)`, [JSON.stringify({ sub: caller.sub, role: caller.role })]);
    await c.query(`SET LOCAL ROLE ${caller.role}`);
    try {
      return { rows: (await c.query(sql, args)).rows };
    } catch (e) {
      return { rows: [], code: (e as { code?: string }).code };
    }
  } finally {
    await c.query('ROLLBACK').catch(() => undefined);
    c.release();
  }
}

const F = { owner: randomUUID(), otherOwner: randomUUID(), stranger: randomUUID(), biz: randomUUID(), otherBiz: randomUUID() };
const anon: Caller = { role: 'anon' };
const anonWide: Caller = { role: 'anon', anonReadsTables: true };
const owner: Caller = { role: 'authenticated', sub: F.owner };
const otherOwner: Caller = { role: 'authenticated', sub: F.otherOwner };
const stranger: Caller = { role: 'authenticated', sub: F.stranger };
const service: Caller = { role: 'service_role' };

const OWN = [`${F.biz}/logos/logo.png`, `${F.biz}/products/p.jpg`, `${F.biz}/catalog-imports/r/1.webp`];
const OTHER = [`${F.otherBiz}/services/s.png`];
const LOOSE = [`chat-audio/${F.biz}/1.ogg`];
const ALL = [...OWN, ...OTHER, ...LOOSE].sort();

/** The anon probe as the migrations leave grants: refused outright, so no object is readable. */
async function anonRefused(prefix = '') {
  const r = await as(anon, `SELECT name FROM storage.objects WHERE bucket_id = $1 AND name LIKE $2`, [BUCKET, `${prefix}%`]);
  expect(r).toEqual({ rows: [], code: '42501' });
}

/** Object names the caller can read in the bucket, optionally under a prefix (a Storage list). */
async function visible(caller: Caller, prefix = '') {
  const r = await as(caller, `SELECT name FROM storage.objects WHERE bucket_id = $1 AND name LIKE $2 ORDER BY name`, [BUCKET, `${prefix}%`]);
  expect(r.code).toBeUndefined();
  return r.rows.map(x => x.name as string);
}

async function bucketPolicies() {
  return (await q(`SELECT policyname FROM pg_policies WHERE schemaname = 'storage' AND tablename = 'objects'
    AND (coalesce(qual, '') || coalesce(with_check, '')) LIKE '%business-documents%' ORDER BY policyname`)).map(r => r.policyname);
}

beforeAll(async () => {
  // Production: Supabase grants the API roles table privileges on storage.objects; RLS decides rows.
  await q(`GRANT SELECT, INSERT, UPDATE, DELETE ON storage.objects TO anon, authenticated`);
  await q(`INSERT INTO storage.buckets (id, name, public) VALUES ($1, $1, true) ON CONFLICT (id) DO NOTHING`, [BUCKET]);
  for (const u of [F.owner, F.otherOwner, F.stranger]) await q('INSERT INTO auth.users (id, email) VALUES ($1, $2)', [u, `${u}@m633.test`]);
  for (const [id, ownerId] of [[F.biz, F.owner], [F.otherBiz, F.otherOwner]]) {
    await q(`INSERT INTO public.businesses (id, name, slug, owner_id, country_code, address, city, phone, status, subscription_tier, timezone)
      VALUES ($1, 'Sample Mart', $2, $3, 'NG', '1 Test Road', 'Yaba', '+2348011111111', 'active', 'growth', 'Africa/Lagos')`, [id, `m633-${id}`, ownerId]);
  }
  for (const name of ALL) await q('INSERT INTO storage.objects (bucket_id, name) VALUES ($1, $2)', [BUCKET, name]);
  // The state before M633, as production has it.
  await q(ROLLBACK);
});

afterAll(async () => {
  await pool.end();
});

describe('M633 business-documents read policy (real PostgreSQL)', () => {
  it('before M633 (fixture control): any signed-in user, and anon where it may read the tables policies consult, can read every object', async () => {
    expect(await bucketPolicies()).toContain('Allow public reads');
    expect(await visible(stranger)).toEqual(ALL);
    expect(await visible(stranger, `${F.otherBiz}/`)).toEqual(OTHER);
    expect(await visible(anonWide)).toEqual(ALL);
    await anonRefused();
  });

  it('applies from disk: the bucket-wide read policy is gone', async () => {
    await q(M633);
    expect(await bucketPolicies()).not.toContain('Allow public reads');
  });

  it('anon can no longer read or list any object in the bucket', async () => {
    expect(await visible(anonWide)).toEqual([]);
    expect(await visible(anonWide, `${F.biz}/`)).toEqual([]);
    expect((await as(anonWide, `SELECT count(*)::int AS n FROM storage.objects WHERE bucket_id = $1`, [BUCKET])).rows[0].n).toBe(0);
    await anonRefused();
    await anonRefused(`${F.biz}/`);
  });

  it('a signed-in user with no business reads nothing in the bucket', async () => {
    expect(await visible(stranger)).toEqual([]);
    expect(await visible(stranger, `${F.biz}/`)).toEqual([]);
  });

  it("another business's owner reads only its own folder", async () => {
    expect(await visible(otherOwner)).toEqual(OTHER);
    expect(await visible(otherOwner, `${F.biz}/`)).toEqual([]);
  });

  it('the owner still reads, uploads, updates and deletes in its own folder', async () => {
    expect(await visible(owner)).toEqual([...OWN].sort());
    expect(await visible(owner, `${F.biz}/products/`)).toEqual([`${F.biz}/products/p.jpg`]);
    const c = await pool.connect();
    try {
      await c.query('BEGIN');
      await c.query(`SELECT set_config('request.jwt.claims', $1, true)`, [JSON.stringify({ sub: F.owner, role: 'authenticated' })]);
      await c.query('SET LOCAL ROLE authenticated');
      const ins = await c.query('INSERT INTO storage.objects (bucket_id, name) VALUES ($1, $2) RETURNING name', [BUCKET, `${F.biz}/staff-photos/new.png`]);
      expect(ins.rows).toEqual([{ name: `${F.biz}/staff-photos/new.png` }]);
      const upd = await c.query('UPDATE storage.objects SET name = $1 WHERE bucket_id = $2 AND name = $3 RETURNING name',
        [`${F.biz}/staff-photos/renamed.png`, BUCKET, `${F.biz}/staff-photos/new.png`]);
      expect(upd.rowCount).toBe(1);
      const del = await c.query('DELETE FROM storage.objects WHERE bucket_id = $1 AND name = $2 RETURNING name', [BUCKET, `${F.biz}/staff-photos/renamed.png`]);
      expect(del.rowCount).toBe(1);
    } finally {
      await c.query('ROLLBACK');
      c.release();
    }
  });

  it("the owner cannot write into another business's folder or the bucket root, and anon cannot upload", async () => {
    expect((await as(owner, 'INSERT INTO storage.objects (bucket_id, name) VALUES ($1, $2)', [BUCKET, `${F.otherBiz}/x.png`])).code).toBe('42501');
    expect((await as(owner, 'INSERT INTO storage.objects (bucket_id, name) VALUES ($1, $2)', [BUCKET, `form-uploads/t/x.png`])).code).toBe('42501');
    expect((await as(anonWide, 'INSERT INTO storage.objects (bucket_id, name) VALUES ($1, $2)', [BUCKET, `${F.biz}/x.png`])).code).toBe('42501');
    expect((await as(owner, 'DELETE FROM storage.objects WHERE bucket_id = $1 AND name = $2 RETURNING name', [BUCKET, OTHER[0]])).rows).toEqual([]);
  });

  it('the service role still reads every object in the bucket', async () => {
    expect(await visible(service)).toEqual(ALL);
  });

  it('the bucket stays public and the remaining business-documents policies are exactly M133 and M492', async () => {
    expect(await q('SELECT public FROM storage.buckets WHERE id = $1', [BUCKET])).toEqual([{ public: true }]);
    expect(await bucketPolicies()).toEqual([
      'Business owners manage own documents',
      'No new public verification objects',
      'No public verification object updates',
      'Service role full access documents',
    ]);
    expect((await q(`SELECT relrowsecurity FROM pg_class WHERE oid = 'storage.objects'::regclass`))[0].relrowsecurity).toBe(true);
  });

  it('re-run: the exact file again changes nothing and its self-check passes', async () => {
    const before = await q(`SELECT policyname, cmd, roles::text, qual, with_check FROM pg_policies WHERE schemaname = 'storage' ORDER BY policyname`);
    await q(M633);
    expect(await q(`SELECT policyname, cmd, roles::text, qual, with_check FROM pg_policies WHERE schemaname = 'storage' ORDER BY policyname`)).toEqual(before);
    expect(await visible(anonWide)).toEqual([]);
    expect(await visible(stranger)).toEqual([]);
  });

  it('rollback restores the M033 policy; M633 then re-applies', async () => {
    await q(ROLLBACK);
    expect(await q(`SELECT cmd, roles::text, qual FROM pg_policies WHERE schemaname = 'storage' AND tablename = 'objects' AND policyname = 'Allow public reads'`))
      .toEqual([{ cmd: 'SELECT', roles: '{public}', qual: `(bucket_id = '${BUCKET}'::text)` }]);
    expect(await visible(stranger)).toEqual(ALL);
    expect(await visible(anonWide)).toEqual(ALL);
    await q(M633);
    expect(await visible(stranger)).toEqual([]);
    expect(await visible(anonWide)).toEqual([]);
    expect(await visible(owner)).toEqual([...OWN].sort());
  });
});
