/**
 * M634: the private-uploads storage bucket (chat voice notes and public form file uploads).
 * Real PostgreSQL: a copy of the release oracle database (every migration applied, M634 included).
 * Runs against TEST_DATABASE_URL and FAILS, never skips, without it.
 *
 * Supabase Storage reads and writes storage.objects as the caller (RLS applies) for API calls, and a
 * private bucket has no public URL. So a SELECT/INSERT/UPDATE/DELETE on storage.objects as `anon` /
 * `authenticated` with JWT claims is the probe, and `storage.buckets.public` must be false.
 *
 *   bucket       exists and is private; exactly the two M634 policies reach it
 *   anon         reads, lists and writes nothing (also where anon may read every public table)
 *   stranger     a signed-in user with no business reads and writes nothing
 *   other owner  reads only its own business folder; cannot write into another's
 *   owner        reads, uploads, updates and deletes in its own folder only; not the shared folder
 *   service      reads and writes every object, including the shared folder
 *   unchanged    the business-documents policies are exactly as M633 left them
 *   re-run       the exact file again changes nothing and its self-check passes
 *   rollback     docs/ops rollback removes both policies (owner then reads nothing); M634 re-applies
 *   limits       where Storage has the columns: 16 MB, exactly the form and voice-note types; restored on re-run; self-check
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import pg from 'pg';
import { readFileSync } from 'node:fs';
import { randomUUID } from 'node:crypto';

const URL_DB = process.env.TEST_DATABASE_URL;
if (!URL_DB) throw new Error('TEST_DATABASE_URL is required (real PostgreSQL); this test never skips');
if (!['localhost', '127.0.0.1', '[::1]'].includes(new URL(URL_DB).hostname)) throw new Error('Disposable local PostgreSQL required');

const M634 = readFileSync('supabase/migrations/634_private_uploads_bucket.sql', 'utf8');
const ROLLBACK = readFileSync('docs/ops/634-private-uploads-bucket-rollback.sql', 'utf8');
const BUCKET = 'private-uploads';

const pool = new pg.Pool({ connectionString: URL_DB, max: 4 });
const q = async (sql: string, args: unknown[] = []) => (await pool.query(sql, args)).rows;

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

const OWN = [`${F.biz}/chat-audio/${randomUUID()}.ogg`, `${F.biz}/form-uploads/tok_A/f_1-${randomUUID()}.pdf`];
const OTHER = [`${F.otherBiz}/chat-audio/${randomUUID()}.webm`];
const SHARED = [`shared/chat-audio/${randomUUID()}.ogg`];
const ALL = [...OWN, ...OTHER, ...SHARED].sort();

/** Object names the caller can read in the bucket, optionally under a prefix (a Storage list). */
async function visible(caller: Caller, prefix = '') {
  const r = await as(caller, `SELECT name FROM storage.objects WHERE bucket_id = $1 AND name LIKE $2 ORDER BY name`, [BUCKET, `${prefix}%`]);
  expect(r.code).toBeUndefined();
  return r.rows.map(x => x.name as string);
}

/** Inserts one object as the caller; returns the error code or undefined. */
async function insertAs(caller: Caller, name: string) {
  return (await as(caller, 'INSERT INTO storage.objects (bucket_id, name) VALUES ($1, $2) RETURNING name', [BUCKET, name])).code;
}

async function bucketPolicies(bucket: string) {
  return (await q(`SELECT policyname, cmd, roles::text AS roles FROM pg_policies WHERE schemaname = 'storage' AND tablename = 'objects'
    AND (coalesce(qual, '') || coalesce(with_check, '')) LIKE $1 ORDER BY policyname`, [`%${bucket}%`]));
}

beforeAll(async () => {
  // Production: Supabase grants the API roles table privileges on storage.objects; RLS decides rows.
  await q(`GRANT SELECT, INSERT, UPDATE, DELETE ON storage.objects TO anon, authenticated`);
  for (const u of [F.owner, F.otherOwner, F.stranger]) await q('INSERT INTO auth.users (id, email) VALUES ($1, $2)', [u, `${u}@m634.test`]);
  for (const [id, ownerId] of [[F.biz, F.owner], [F.otherBiz, F.otherOwner]]) {
    await q(`INSERT INTO public.businesses (id, name, slug, owner_id, country_code, address, city, phone, status, subscription_tier, timezone)
      VALUES ($1, 'Sample Mart', $2, $3, 'NG', '1 Test Road', 'Yaba', '+2348011111111', 'active', 'growth', 'Africa/Lagos')`, [id, `m634-${id}`, ownerId]);
  }
  for (const name of ALL) await q('INSERT INTO storage.objects (bucket_id, name) VALUES ($1, $2)', [BUCKET, name]);
});

afterAll(async () => {
  await pool.end();
});

describe('M634 private-uploads bucket (real PostgreSQL)', () => {
  it('the bucket exists, is private, and exactly the two M634 policies reach it', async () => {
    expect(await q('SELECT public FROM storage.buckets WHERE id = $1', [BUCKET])).toEqual([{ public: false }]);
    expect(await bucketPolicies(BUCKET)).toEqual([
      { policyname: 'Business owners manage own private uploads', cmd: 'ALL', roles: '{authenticated}' },
      { policyname: 'Service role full access private uploads', cmd: 'ALL', roles: '{service_role}' },
    ]);
    expect((await q(`SELECT relrowsecurity FROM pg_class WHERE oid = 'storage.objects'::regclass`))[0].relrowsecurity).toBe(true);
  });

  it('anon reads, lists and writes nothing, even where it may read every public table', async () => {
    // As the migrations leave grants, an anon read of storage.objects is refused outright (M293: the
    // M133 business-documents owner policy, role PUBLIC, reads public.businesses), as in M633's test.
    expect(await as(anon, `SELECT name FROM storage.objects WHERE bucket_id = $1`, [BUCKET])).toEqual({ rows: [], code: '42501' });
    expect(await visible(anonWide)).toEqual([]);
    expect(await visible(anonWide, `${F.biz}/`)).toEqual([]);
    expect(await insertAs(anonWide, `${F.biz}/form-uploads/tok_A/x-${randomUUID()}.pdf`)).toBe('42501');
    expect(await insertAs(anon, `shared/chat-audio/${randomUUID()}.ogg`)).toBe('42501');
  });

  it('a signed-in user with no business reads and writes nothing', async () => {
    expect(await visible(stranger)).toEqual([]);
    expect(await insertAs(stranger, `${F.biz}/chat-audio/${randomUUID()}.ogg`)).toBe('42501');
    expect(await insertAs(stranger, `${F.stranger}/chat-audio/${randomUUID()}.ogg`)).toBe('42501');
  });

  it("another business's owner reads only its own folder and cannot write into another's", async () => {
    expect(await visible(otherOwner)).toEqual(OTHER);
    expect(await visible(otherOwner, `${F.biz}/`)).toEqual([]);
    expect(await insertAs(otherOwner, `${F.biz}/chat-audio/${randomUUID()}.ogg`)).toBe('42501');
    expect((await as(otherOwner, 'DELETE FROM storage.objects WHERE bucket_id = $1 AND name = $2 RETURNING name', [BUCKET, OWN[0]])).rows).toEqual([]);
  });

  it('the owner reads, uploads, updates and deletes in its own folder', async () => {
    expect(await visible(owner)).toEqual([...OWN].sort());
    expect(await visible(owner, `${F.biz}/form-uploads/`)).toEqual([OWN[1]]);
    const c = await pool.connect();
    try {
      await c.query('BEGIN');
      await c.query(`SELECT set_config('request.jwt.claims', $1, true)`, [JSON.stringify({ sub: F.owner, role: 'authenticated' })]);
      await c.query('SET LOCAL ROLE authenticated');
      const name = `${F.biz}/chat-audio/${randomUUID()}.webm`;
      const ins = await c.query('INSERT INTO storage.objects (bucket_id, name) VALUES ($1, $2) RETURNING name', [BUCKET, name]);
      expect(ins.rows).toEqual([{ name }]);
      const renamed = `${F.biz}/chat-audio/${randomUUID()}.webm`;
      const upd = await c.query('UPDATE storage.objects SET name = $1 WHERE bucket_id = $2 AND name = $3 RETURNING name', [renamed, BUCKET, name]);
      expect(upd.rowCount).toBe(1);
      const del = await c.query('DELETE FROM storage.objects WHERE bucket_id = $1 AND name = $2 RETURNING name', [BUCKET, renamed]);
      expect(del.rowCount).toBe(1);
    } finally {
      await c.query('ROLLBACK');
      c.release();
    }
  });

  it("the owner cannot write into another business's folder, the shared folder or the bucket root, or move an object out of its folder", async () => {
    expect(await insertAs(owner, `${F.otherBiz}/chat-audio/${randomUUID()}.ogg`)).toBe('42501');
    expect(await insertAs(owner, `shared/chat-audio/${randomUUID()}.ogg`)).toBe('42501');
    expect(await insertAs(owner, `${randomUUID()}.ogg`)).toBe('42501');
    expect(await visible(owner, 'shared/')).toEqual([]);
    expect((await as(owner, 'UPDATE storage.objects SET name = $1 WHERE bucket_id = $2 AND name = $3 RETURNING name',
      [`${F.otherBiz}/chat-audio/moved.ogg`, BUCKET, OWN[0]])).code).toBe('42501');
  });

  it('the service role reads every object, including the shared folder, and writes anywhere in the bucket', async () => {
    expect(await visible(service)).toEqual(ALL);
    expect(await insertAs(service, `shared/chat-audio/${randomUUID()}.ogg`)).toBeUndefined();
    expect(await insertAs(service, `${F.otherBiz}/form-uploads/tok_B/f-${randomUUID()}.png`)).toBeUndefined();
  });

  it('the business-documents policies are exactly as M633 left them, and that bucket stays public', async () => {
    expect((await bucketPolicies('business-documents')).map(r => r.policyname)).toEqual([
      'Business owners manage own documents',
      'No new public verification objects',
      'No public verification object updates',
      'Service role full access documents',
    ]);
    expect(await q(`SELECT public FROM storage.buckets WHERE id = 'business-documents'`)).toEqual([{ public: true }]);
  });

  it('re-run: the exact file again changes nothing and its self-check passes', async () => {
    const before = await q(`SELECT policyname, cmd, roles::text, qual, with_check FROM pg_policies WHERE schemaname = 'storage' ORDER BY policyname`);
    const buckets = await q('SELECT id, public FROM storage.buckets ORDER BY id');
    await q(M634);
    expect(await q(`SELECT policyname, cmd, roles::text, qual, with_check FROM pg_policies WHERE schemaname = 'storage' ORDER BY policyname`)).toEqual(before);
    expect(await q('SELECT id, public FROM storage.buckets ORDER BY id')).toEqual(buckets);
    expect(await visible(stranger)).toEqual([]);
  });

  it('a bucket made public is put back to private by the file', async () => {
    await q(`UPDATE storage.buckets SET public = true WHERE id = $1`, [BUCKET]);
    await q(M634);
    expect(await q('SELECT public FROM storage.buckets WHERE id = $1', [BUCKET])).toEqual([{ public: false }]);
  });

  it('rollback removes both policies (the owner then reads nothing); M634 then re-applies', async () => {
    await q(ROLLBACK);
    expect(await bucketPolicies(BUCKET)).toEqual([]);
    expect(await visible(owner)).toEqual([]);
    expect(await insertAs(owner, `${F.biz}/chat-audio/${randomUUID()}.ogg`)).toBe('42501');
    await q(M634);
    expect((await bucketPolicies(BUCKET)).map(r => r.policyname)).toEqual([
      'Business owners manage own private uploads',
      'Service role full access private uploads',
    ]);
    expect(await visible(owner)).toEqual([...OWN].sort());
    expect(await visible(anonWide)).toEqual([]);
  });

  it('bucket limits: where Storage has the limit columns, 16 MB and exactly the allowed types (form photos and PDF, voice notes)', async () => {
    // Hosted Supabase Storage has these columns; the oracle's storage stub does not, so add them as Supabase has them.
    await q(`ALTER TABLE storage.buckets ADD COLUMN IF NOT EXISTS file_size_limit bigint, ADD COLUMN IF NOT EXISTS allowed_mime_types text[]`);
    await q(M634);
    expect(await q('SELECT public, file_size_limit::text AS size, allowed_mime_types AS types FROM storage.buckets WHERE id = $1', [BUCKET])).toEqual([{
      public: false,
      size: String(16 * 1024 * 1024),
      types: ['image/jpeg', 'image/png', 'image/webp', 'image/heic', 'image/heif', 'application/pdf',
        'audio/ogg', 'audio/webm', 'audio/mp4', 'audio/mpeg', 'audio/aac', 'audio/amr'],
    }]);
    // Other buckets keep their own limits.
    expect(await q(`SELECT file_size_limit, allowed_mime_types FROM storage.buckets WHERE id = 'business-documents'`)).toEqual([{ file_size_limit: null, allowed_mime_types: null }]);
  });

  it('bucket limits: loosened or removed limits are put back by the file, and its self-check passes', async () => {
    await q(`UPDATE storage.buckets SET file_size_limit = 1073741824, allowed_mime_types = ARRAY['text/html'] WHERE id = $1`, [BUCKET]);
    await q(M634);
    expect(await q('SELECT file_size_limit::text AS size, array_length(allowed_mime_types, 1) AS n FROM storage.buckets WHERE id = $1', [BUCKET]))
      .toEqual([{ size: String(16 * 1024 * 1024), n: 12 }]);
    await q(`UPDATE storage.buckets SET file_size_limit = NULL, allowed_mime_types = NULL WHERE id = $1`, [BUCKET]);
    await q(M634);
    expect(await q('SELECT file_size_limit::text AS size FROM storage.buckets WHERE id = $1', [BUCKET])).toEqual([{ size: String(16 * 1024 * 1024) }]);
  });

  it('bucket limits: the self-check fails when the limits are wrong after the update', async () => {
    // A trigger that undoes the update stands in for anything that leaves the limits wrong.
    await q(`CREATE FUNCTION public.m634_test_undo() RETURNS trigger LANGUAGE plpgsql AS $f$ BEGIN NEW.file_size_limit := 1; RETURN NEW; END $f$`);
    await q(`CREATE TRIGGER m634_undo BEFORE UPDATE ON storage.buckets FOR EACH ROW EXECUTE FUNCTION public.m634_test_undo()`);
    try {
      await expect(q(M634)).rejects.toMatchObject({ message: expect.stringContaining('M634: private-uploads size or type limits are missing or wrong') });
    } finally {
      await q('DROP TRIGGER m634_undo ON storage.buckets');
      await q('DROP FUNCTION public.m634_test_undo()');
    }
    await q(M634);
  });
});
