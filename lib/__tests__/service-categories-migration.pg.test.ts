/** #1466 M657: real PostgreSQL 17, full migration-replayed disposable database. */
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { Client } from 'pg';
import { readFileSync } from 'node:fs';
import { randomUUID } from 'node:crypto';

const url = process.env.SERVICE_CATEGORIES_TEST_DATABASE_URL;
if (!url || !['localhost', '127.0.0.1', '[::1]'].includes(new URL(url).hostname)
    || new URL(url).pathname !== '/service_category_test') {
  throw new Error('Dedicated disposable service_category_test PostgreSQL database required (no skips)');
}

const migration = readFileSync('supabase/migrations/657_service_categories.sql', 'utf8');
const db = new Client({ connectionString: url });
const q = (sql: string, args: unknown[] = []) => db.query(sql, args);
const rows = async (sql: string, args: unknown[] = []) => (await q(sql, args)).rows;
const ownerId = randomUUID();
const unrelatedId = randomUUID();
const business = randomUUID();
const otherBusiness = randomUUID();
const active = randomUUID();
const inactive = randomUUID();
const deleted = randomUUID();
const classService = randomUUID();
const giving = randomUUID();
const foreign = randomUUID();
const fixtureIds = [active, inactive, deleted, classService, giving, foreign];
const product = randomUUID();

async function asRole(role: 'anon' | 'authenticated' | 'service_role', user: string | null,
  sql: string, args: unknown[] = []) {
  await q('SAVEPOINT as_role');
  try {
    await q("SELECT set_config('request.jwt.claims', $1, true)", [JSON.stringify({ role, sub: user })]);
    await q(`SET LOCAL ROLE ${role}`);
    const result = await q(sql, args);
    await q('RESET ROLE');
    await q("SELECT set_config('request.jwt.claims', '{}', true)");
    await q('RELEASE SAVEPOINT as_role');
    return result;
  } catch (error) {
    await q('ROLLBACK TO SAVEPOINT as_role');
    await q('RELEASE SAVEPOINT as_role');
    throw error;
  }
}

const columnShape = (table: 'services' | 'products') => rows(`
  SELECT data_type, character_maximum_length, is_nullable, column_default
  FROM information_schema.columns WHERE table_schema = 'public' AND table_name = $1 AND column_name = 'category'
`, [table]);

// Include exact policy predicates and grants, not just names or policy counts.
const accessShape = () => rows(`
  SELECT c.relname, c.relacl::text AS acl, c.relrowsecurity AS rls, c.relforcerowsecurity AS force_rls,
    (SELECT json_agg(to_jsonb(p) ORDER BY p.policyname) FROM pg_policies p
      WHERE p.schemaname = 'public' AND p.tablename = c.relname) AS policies,
    (SELECT json_agg(json_build_object('name', a.attname, 'acl', a.attacl::text) ORDER BY a.attname)
      FROM pg_attribute a WHERE a.attrelid = c.oid AND a.attacl IS NOT NULL) AS column_acls
  FROM pg_class c WHERE c.oid IN ('public.services'::regclass, 'public.products'::regclass, 'public.businesses'::regclass)
  ORDER BY c.relname
`);

const serviceRows = () => rows('SELECT to_jsonb(s) AS row FROM public.services s WHERE id = ANY($1) ORDER BY id', [fixtureIds]);
const productRow = () => rows('SELECT * FROM public.products WHERE id = $1', [product]);

async function hostedLegacyAccess() {
  // CI deliberately replays historical tables without the hosted default ACL
  // (catalog-oracle.mjs applies defaults only starting at M508). Reproduce
  // the staging role grants observed for these legacy tables in the disposable
  // fixture only, following M614's real-PG test pattern. No policy is replaced.
  for (const table of ['services', 'products']) {
    const [access] = await rows('SELECT relacl IS NULL AS missing FROM pg_class WHERE oid = $1::regclass', [`public.${table}`]);
    if (access.missing) {
      await q(`GRANT SELECT, INSERT, UPDATE, DELETE ON public.${table} TO anon, authenticated, service_role`);
    }
  }
  // Hosted authenticated also has DELETE on businesses; historical replay has
  // only SELECT/INSERT/UPDATE. No anonymous business permission is added.
  await q('GRANT DELETE ON public.businesses TO authenticated');
}

async function publicRead(role: 'anon' | 'authenticated', user: string | null) {
  try {
    const { rows: visible } = await asRole(role, user,
      'SELECT id, is_active FROM public.services WHERE business_id = $1 ORDER BY id', [business]);
    return { visible };
  } catch (error) {
    return { code: (error as { code?: string }).code };
  }
}

let installedShape: Awaited<ReturnType<typeof columnShape>>;
let beforeAccess: Awaited<ReturnType<typeof accessShape>>;
let afterAccess: Awaited<ReturnType<typeof accessShape>>;
let beforeServices: Awaited<ReturnType<typeof serviceRows>>;
let afterServices: Awaited<ReturnType<typeof serviceRows>>;
let beforeProduct: Awaited<ReturnType<typeof productRow>>;
let beforeProductShape: Awaited<ReturnType<typeof columnShape>>;
let beforeAnon: Awaited<ReturnType<typeof publicRead>>;
let beforeAuthenticated: Awaited<ReturnType<typeof publicRead>>;

beforeAll(async () => {
  await db.connect();
  const version = Number((await rows('SHOW server_version_num'))[0].server_version_num);
  expect(version).toBeGreaterThanOrEqual(170000);
  expect(version).toBeLessThan(180000);
  // CI clones the completed oracle. Check M657 was actually replayed, then
  // reproduce its pre-migration state within a transaction using that clone.
  installedShape = await columnShape('services');
  await q('BEGIN');
  await q('ALTER TABLE public.services DROP COLUMN category');
  for (const [id, owner] of [[business, ownerId], [otherBusiness, unrelatedId]]) {
    await q('INSERT INTO auth.users (id, email) VALUES ($1, $2)', [owner, `${owner}@m657.test`]);
    await q(`INSERT INTO public.businesses (id, owner_id, name, slug, address, city, phone, country_code, status)
      VALUES ($1, $2, 'Service categories fixture', $1::uuid::text, '1 Test Road', 'Test City', '+2348011111111', 'NG', 'active')`, [id, owner]);
  }
  await q(`INSERT INTO public.services (id, business_id, name, price, is_active, status, deleted_at, is_class, service_type, sort_order)
    VALUES ($1, $7, 'Haircut', 1250, true, 'active', NULL, false, 'booking', 1),
           ($2, $7, 'Inactive', 1500, false, 'inactive', NULL, false, 'booking', 2),
           ($3, $7, 'Deleted', 1800, true, 'active', now(), false, 'booking', 3),
           ($4, $7, 'Class', 2000, true, 'active', NULL, true, 'booking', 4),
           ($5, $7, 'Giving', 500, true, 'active', NULL, false, 'giving', 5),
           ($6, $8, 'Foreign', 1250, true, 'active', NULL, false, 'booking', 1)`,
    [...fixtureIds, business, otherBusiness]);
  await q("INSERT INTO public.products (id, business_id, name, price, category) VALUES ($1, $2, 'Product', 900, 'Product category')", [product, business]);
  beforeAccess = await accessShape();
  beforeServices = await serviceRows();
  beforeProduct = await productRow();
  beforeProductShape = await columnShape('products');

  // Compare actual baseline reads with actual post-migration reads under the
  // same hosted-equivalent grants; undo fixture grants before raw ACL capture.
  await q('SAVEPOINT before_hosted_access');
  await hostedLegacyAccess();
  beforeAnon = await publicRead('anon', null);
  beforeAuthenticated = await publicRead('authenticated', unrelatedId);
  await q('ROLLBACK TO SAVEPOINT before_hosted_access');
  await q('RELEASE SAVEPOINT before_hosted_access');

  await q(migration);
  afterAccess = await accessShape();
  afterServices = await serviceRows();
  await hostedLegacyAccess();
}, 60_000);

afterAll(async () => {
  try { await q('ROLLBACK'); } finally { await db.end(); }
});

describe('M657 service categories', () => {
  beforeEach(async () => { await q('SAVEPOINT scenario'); });
  afterEach(async () => {
    await q('ROLLBACK TO SAVEPOINT scenario');
    await q('RELEASE SAVEPOINT scenario');
  });
  it('adds only a nullable varchar(100) without default and keeps all legacy service and product data', async () => {
    const expected = [{ data_type: 'character varying', character_maximum_length: 100, is_nullable: 'YES', column_default: null }];
    expect(installedShape).toEqual(expected);
    expect(await columnShape('services')).toEqual(expected);
    expect(beforeProductShape).toEqual(expected);
    expect(await columnShape('products')).toEqual(beforeProductShape);
    expect(afterServices).toEqual(beforeServices.map(({ row }) => ({ row: { ...row, category: null } })));
    expect(await productRow()).toEqual(beforeProduct);
  });

  it('leaves raw table/column grants and all RLS policy predicates intact', () => {
    expect(afterAccess).toEqual(beforeAccess);
    const services = afterAccess.find(r => r.relname === 'services');
    expect(services).toMatchObject({ rls: true, column_acls: null });
    expect(services?.policies).toHaveLength(3);
    expect(services?.policies).toEqual(expect.arrayContaining([
      expect.objectContaining({ policyname: 'Owners manage own services', cmd: 'ALL' }),
      expect.objectContaining({ policyname: 'admin_select_services', cmd: 'SELECT' }),
      expect.objectContaining({ policyname: 'public_read_active_services', cmd: 'SELECT', qual: '(is_active = true)' }),
    ]));
  });

  it('permits an owner to create without a category, assign, change, omit on update and clear their own category', async () => {
    const id = randomUUID();
    const write = (sql: string, args: unknown[]) => asRole('authenticated', ownerId, sql, args);
    expect((await write("INSERT INTO public.services (id, business_id, name) VALUES ($1, $2, 'New service') RETURNING category", [id, business])).rows)
      .toEqual([{ category: null }]);
    for (const category of ['Hair', 'Facials']) {
      expect((await write('UPDATE public.services SET category = $2 WHERE id = $1 RETURNING category', [id, category])).rows).toEqual([{ category }]);
    }
    expect((await write("UPDATE public.services SET name = 'Edited by legacy client' WHERE id = $1 RETURNING category", [id])).rows)
      .toEqual([{ category: 'Facials' }]);
    expect((await write('UPDATE public.services SET category = NULL WHERE id = $1 RETURNING category', [id])).rows)
      .toEqual([{ category: null }]);
    expect(await productRow()).toEqual(beforeProduct);
  });

  it('accepts 100 characters and enforces the 100-character maximum on owner writes', async () => {
    const update = (category: string | null) => asRole('authenticated', ownerId,
      'UPDATE public.services SET category = $2 WHERE id = $1 RETURNING category', [active, category]);
    const limit = 'é'.repeat(100);
    expect((await update(limit)).rows).toEqual([{ category: limit }]);
    await expect(update(limit + 'x')).rejects.toMatchObject({ code: '22001' });
    expect((await rows('SELECT category FROM public.services WHERE id = $1', [active]))[0].category).toBe(limit);
    expect((await update(null)).rows).toEqual([{ category: null }]);
  });

  it('blocks category writes for an unrelated merchant and anonymous caller, while allowing the unrelated merchant on their own business', async () => {
    expect((await asRole('authenticated', ownerId, "UPDATE public.services SET category = 'Hair' WHERE id = $1", [active])).rowCount).toBe(1);
    expect((await asRole('authenticated', unrelatedId, "UPDATE public.services SET category = 'Other shop' WHERE id = $1", [foreign])).rowCount).toBe(1);
    expect((await asRole('authenticated', unrelatedId, "UPDATE public.services SET category = 'Forbidden' WHERE id = $1", [active])).rowCount).toBe(0);
    expect((await asRole('authenticated', unrelatedId, 'UPDATE public.services SET category = NULL WHERE id = $1', [active])).rowCount).toBe(0);
    await expect(asRole('authenticated', unrelatedId, "INSERT INTO public.services (business_id, name, category) VALUES ($1, 'Forbidden', 'Forbidden')", [business]))
      .rejects.toMatchObject({ code: '42501' });
    // Updated deliberately by migration 680, not relaxed. This used to expect a
    // 42501 rejection: pre-M680 an anonymous UPDATE aborted because evaluating
    // the policies was itself denied — the owner policy's businesses subquery
    // (anon has no SELECT on businesses, M293) and admin_select_services'
    // is_admin() (EXECUTE revoked by M374/M439). With both scoped to
    // `authenticated`, no policy matches an anonymous UPDATE, so RLS does what
    // it normally does and the statement affects no rows. The anonymous caller
    // still cannot change a service, which is the property this test guards:
    // the row is re-read unchanged at the end of this test. The anonymous
    // INSERT below still raises 42501 (new row violates row-level security).
    expect((await asRole('anon', null, "UPDATE public.services SET category = 'Forbidden' WHERE id = $1", [active])).rowCount).toBe(0);
    await expect(asRole('anon', null, "INSERT INTO public.services (business_id, name, category) VALUES ($1, 'Forbidden', 'Forbidden')", [business]))
      .rejects.toMatchObject({ code: '42501' });
    expect(await rows('SELECT category FROM public.services WHERE id = $1', [active])).toEqual([{ category: 'Hair' }]);
  });

  it('preserves existing public active-service reads and denies unrelated reads of inactive services', async () => {
    expect((await asRole('authenticated', ownerId, "UPDATE public.services SET category = 'Hair' WHERE id = $1", [active])).rowCount).toBe(1);
    expect(await publicRead('authenticated', unrelatedId)).toEqual(beforeAuthenticated);
    expect(beforeAuthenticated).toEqual({
      visible: [active, deleted, classService, giving].sort().map(id => ({ id, is_active: true })),
    });
    // Updated deliberately by migration 680, not relaxed. This line used to
    // pin `{ code: '42501' }`: the owner policy's businesses subquery and
    // admin_select_services both applied to role `public`, and the hosted
    // anonymous role has neither SELECT on businesses (M293) nor EXECUTE on
    // is_admin() (M374, M439), so every anonymous read of public.services
    // aborted — which is why /b/<slug> showed no services for any merchant.
    // M680 scopes both policies to `authenticated`, leaving
    // public_read_active_services (M149, `is_active = true`) as the only
    // policy an anonymous request evaluates, so the active rows come back.
    // What this test guards is unchanged and still asserted below: M657 must
    // not alter anonymous access.
    expect(beforeAnon).toEqual(beforeAuthenticated);
    expect(await publicRead('anon', null)).toEqual(beforeAnon);
    expect((await asRole('authenticated', ownerId, 'SELECT id FROM public.services WHERE id = $1', [inactive])).rows).toEqual([{ id: inactive }]);
    expect((await asRole('authenticated', unrelatedId, 'SELECT category FROM public.services WHERE id = $1', [active])).rows)
      .toEqual([{ category: 'Hair' }]);
  });

  it('allows the bot service role to query only the selected business and eligible booking/class rows', async () => {
    expect((await asRole('authenticated', ownerId, "UPDATE public.services SET category = 'Hair' WHERE id = $1", [active])).rowCount).toBe(1);
    expect((await asRole('authenticated', unrelatedId, "UPDATE public.services SET category = 'Other shop' WHERE id = $1", [foreign])).rowCount).toBe(1);
    const eligible = (businessId: string, classes: boolean) => asRole('service_role', null, `
      SELECT id, category FROM public.services
      WHERE business_id = $1 AND is_active = true AND deleted_at IS NULL AND service_type <> 'giving'
        AND COALESCE(is_class, false) = $2 ORDER BY sort_order
    `, [businessId, classes]);
    expect((await eligible(business, false)).rows).toEqual([{ id: active, category: 'Hair' }]);
    expect((await eligible(business, true)).rows).toEqual([{ id: classService, category: null }]);
    expect((await eligible(otherBusiness, false)).rows).toEqual([{ id: foreign, category: 'Other shop' }]);
  });

  it('applies the identical migration again without changing existing category assignments or grants', async () => {
    expect((await asRole('authenticated', ownerId, "UPDATE public.services SET category = 'Hair' WHERE id = $1", [active])).rowCount).toBe(1);
    const preRerun = { schema: await columnShape('services'), access: await accessShape(), services: await serviceRows() };
    await q(migration);
    expect({ schema: await columnShape('services'), access: await accessShape(), services: await serviceRows() }).toEqual(preRerun);
    expect(await productRow()).toEqual(beforeProduct);
  });
});
