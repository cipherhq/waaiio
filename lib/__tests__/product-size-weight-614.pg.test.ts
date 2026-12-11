/**
 * M614 — products.package_size / weight_grams (Owner 2026-12-10; requirements r3 Q8, F3, S1, S2).
 * Real PostgreSQL (the release oracle database, every migration applied). Runs against TEST_DATABASE_URL.
 *
 *   columns     nullable text / integer, no default; existing rows NULL
 *   checks      size small|medium|large only; weight 100..1,000,000 g (0.1-1,000 kg after rounding)
 *   re-run      the exact file again adds nothing (idempotent)
 *   access      no new grant, column privilege, policy, trigger or function; an owner sets their own product only
 *   rollback    docs/ops rollback removes both columns and both checks; the file then re-applies cleanly
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import pg from 'pg';
import { readFileSync } from 'node:fs';
import { randomUUID } from 'node:crypto';

const URL_DB = process.env.TEST_DATABASE_URL;
if (!URL_DB) throw new Error('TEST_DATABASE_URL is required (real PostgreSQL); this test never skips');
if (!['localhost', '127.0.0.1', '[::1]'].includes(new URL(URL_DB).hostname)) throw new Error('Disposable local PostgreSQL required');

const MIGRATION = readFileSync('supabase/migrations/614_product_package_size_weight.sql', 'utf8');
const ROLLBACK = readFileSync('docs/ops/614-product-package-size-weight-rollback.sql', 'utf8');

const pool = new pg.Pool({ connectionString: URL_DB, max: 4 });
const q = async (sql: string, args: unknown[] = []) => (await pool.query(sql, args)).rows;
const errorOf = async (sql: string, args: unknown[] = []) => {
  try { await q(sql, args); } catch (e) { return (e as { code?: string; constraint?: string }); }
  return null;
};

async function shop() {
  const owner = randomUUID();
  await q('INSERT INTO auth.users (id, email) VALUES ($1, $2)', [owner, `${owner}@m614.test`]);
  const id = randomUUID();
  await q(`INSERT INTO public.businesses (id, name, slug, owner_id, country_code, address, city, phone, status, subscription_tier, timezone)
    VALUES ($1, 'Mama Put', $2, $3, 'NG', '1 Test Road', 'T', '+2348011111111', 'active', 'growth', 'Africa/Lagos')`, [id, `m614-${id}`, owner]);
  const [p] = await q(`INSERT INTO public.products (business_id, name, price) VALUES ($1, 'Rice tray', 1000) RETURNING id`, [id]);
  return { id, owner, productId: p.id as string };
}

/** Runs `sql` as the signed-in owner (role authenticated, auth.uid() = owner), as the dashboard's browser client does. */
async function asOwner(owner: string, sql: string, args: unknown[] = []) {
  const c = await pool.connect();
  try {
    await c.query('BEGIN');
    await c.query(`SELECT set_config('request.jwt.claims', $1, true)`, [JSON.stringify({ sub: owner, role: 'authenticated' })]);
    await c.query('SET LOCAL ROLE authenticated');
    const r = await c.query(sql, args);
    await c.query('COMMIT');
    return r.rowCount;
  } catch (e) { await c.query('ROLLBACK'); throw e; } finally { c.release(); }
}

const shape = async () => ({
  columns: await q(`SELECT column_name, data_type, is_nullable, column_default FROM information_schema.columns
    WHERE table_schema = 'public' AND table_name = 'products' AND column_name IN ('package_size', 'weight_grams') ORDER BY column_name`),
  checks: await q(`SELECT conname, pg_get_constraintdef(oid) AS def FROM pg_constraint
    WHERE conrelid = 'public.products'::regclass AND conname IN ('products_package_size_valid', 'products_weight_grams_range') ORDER BY conname`),
});
const access = async () => (await q(`
  SELECT c.relacl::text AS acl, c.relrowsecurity AS rls,
    (SELECT json_agg(polname::text ORDER BY polname) FROM pg_policy WHERE polrelid = c.oid) AS policies,
    (SELECT count(*)::int FROM pg_trigger WHERE tgrelid = c.oid AND NOT tgisinternal) AS triggers,
    (SELECT json_agg(attname::text) FROM pg_attribute WHERE attrelid = c.oid AND attacl IS NOT NULL) AS column_acls
  FROM pg_class c WHERE c.oid = 'public.products'::regclass`))[0];

let accessAfter: Record<string, unknown>;
beforeAll(async () => {
  // The oracle has the hosted RLS policies but not Supabase's default table grants; give authenticated the
  // ordinary table grant only when the table has none, as the hosted project does (never a column grant).
  const [r] = await q(`SELECT relacl IS NULL AS none FROM pg_class WHERE oid = 'public.products'::regclass`);
  if (r.none) await q('GRANT SELECT, INSERT, UPDATE, DELETE ON public.products TO authenticated');
  accessAfter = await access();
}, 60_000);
afterAll(async () => { await pool.end(); });

describe('M614 columns and checks', () => {
  it('two nullable columns with no default; the two named checks', async () => {
    expect(await shape()).toEqual({
      columns: [
        { column_name: 'package_size', data_type: 'text', is_nullable: 'YES', column_default: null },
        { column_name: 'weight_grams', data_type: 'integer', is_nullable: 'YES', column_default: null },
      ],
      checks: [
        { conname: 'products_package_size_valid', def: expect.stringMatching(/package_size.*'small'.*'medium'.*'large'/) },
        { conname: 'products_weight_grams_range', def: expect.stringMatching(/weight_grams >= 100\b.*weight_grams <= 1000000\b/) },
      ],
    });
  });

  it('a new product has neither set (F4)', async () => {
    const s = await shop();
    expect(await q('SELECT package_size, weight_grams FROM public.products WHERE id = $1', [s.productId]))
      .toEqual([{ package_size: null, weight_grams: null }]);
  });

  it('size: small, medium, large or NULL; anything else is refused', async () => {
    const s = await shop();
    for (const v of ['small', 'medium', 'large', null]) {
      await q('UPDATE public.products SET package_size = $2 WHERE id = $1', [s.productId, v]);
    }
    for (const v of ['Small', 'xl', '', 'medium ']) {
      expect((await errorOf('UPDATE public.products SET package_size = $2 WHERE id = $1', [s.productId, v]))?.constraint)
        .toBe('products_package_size_valid');
    }
  });

  it('weight: 100 g to 1,000,000 g or NULL (Q8: 0.1-1,000 kg); 99 g and 1,000,001 g are refused', async () => {
    const s = await shop();
    for (const v of [100, 1500, 1000000, null]) await q('UPDATE public.products SET weight_grams = $2 WHERE id = $1', [s.productId, v]);
    for (const v of [0, 99, -100, 1000001]) {
      expect((await errorOf('UPDATE public.products SET weight_grams = $2 WHERE id = $1', [s.productId, v]))?.constraint)
        .toBe('products_weight_grams_range');
    }
  });
});

describe('M614 access (S2)', () => {
  it('no column privilege on the table; RLS on; the owner and admin policies are unchanged', () => {
    expect(accessAfter.column_acls).toBeNull();
    expect(accessAfter.rls).toBe(true);
    expect(accessAfter.policies).toEqual(expect.arrayContaining(['Owners manage own products', 'admin_select_products']));
  });

  it('an owner sets size and weight on their own product, never on another shop\'s', async () => {
    const a = await shop(), b = await shop();
    expect(await asOwner(a.owner, `UPDATE public.products SET package_size = 'large', weight_grams = 2500 WHERE id = $1`, [a.productId])).toBe(1);
    expect(await asOwner(a.owner, `UPDATE public.products SET package_size = 'small', weight_grams = 100 WHERE id = $1`, [b.productId])).toBe(0);
    expect(await q('SELECT id, package_size, weight_grams FROM public.products WHERE id = ANY($1::uuid[]) ORDER BY package_size NULLS LAST',
      [[a.productId, b.productId]])).toEqual([
      { id: a.productId, package_size: 'large', weight_grams: 2500 },
      { id: b.productId, package_size: null, weight_grams: null },
    ]);
  });
});

describe('M614 re-run and rollback', () => {
  it('the exact file again changes nothing; values set before are kept', async () => {
    const s = await shop();
    await q(`UPDATE public.products SET package_size = 'medium', weight_grams = 1500 WHERE id = $1`, [s.productId]);
    const before = { shape: await shape(), access: await access() };
    await q(MIGRATION);
    expect({ shape: await shape(), access: await access() }).toEqual(before);
    expect(await q('SELECT package_size, weight_grams FROM public.products WHERE id = $1', [s.productId]))
      .toEqual([{ package_size: 'medium', weight_grams: 1500 }]);
  });

  it('the rollback removes both columns and both checks; the file then re-applies to the same shape', async () => {
    const before = { shape: await shape(), access: await access() };
    await q(ROLLBACK);
    expect(await shape()).toEqual({ columns: [], checks: [] });
    await q(MIGRATION);
    expect({ shape: await shape(), access: await access() }).toEqual(before);
  });
});
