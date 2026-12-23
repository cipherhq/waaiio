/**
 * Migration 679: anonymous visitors can list a merchant's active services
 * — Real PostgreSQL tests against the real, fully-migrated schema.
 *
 * Runs in the isolated-PG job (scripts/ci-isolated-pg-tests.sh), which gives
 * every *.pg.test.ts file its own database cloned from pg_template_clean.
 * Fails (not skips) when REQUIRE_PG_TESTS=true and TEST_DATABASE_URL is missing.
 *
 * The defect: public.services carries two permissive policies that apply to
 * role `public` (so also `anon`) and force an anonymous request to touch
 * something it has no privilege for —
 *   "Owners manage own services"  subqueries public.businesses (ungranted to
 *                                 anon), whose policies reach public.resellers
 *                                 (granted to authenticated only by M373);
 *   "admin_select_services"       calls public.is_admin(), whose EXECUTE was
 *                                 revoked from anon by M374 and M439.
 * SECURITY DEFINER does not waive the caller's EXECUTE privilege, and
 * PostgreSQL checks it during expression initialization, so permissive-policy
 * OR short-circuiting does not avoid it. Fixing only the first moves the error
 * to the second; this suite asserts that explicitly.
 *
 * app/b/[slug]/page.tsx reads services with the anonymous server client and
 * turns the 42501 into an empty array, so /b/<slug> showed "No services
 * available at this time" for every merchant.
 *
 * This suite never stubs or re-grants public.is_admin(): doing so is what
 * would hide the second blocker, and M374 raises if anon ever regains EXECUTE.
 */
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { execSync } from 'child_process';
import { readFileSync } from 'fs';
import { resolve } from 'path';

const TEST_DB = process.env.TEST_DATABASE_URL;

if (!TEST_DB && process.env.REQUIRE_PG_TESTS === 'true') {
  throw new Error('TEST_DATABASE_URL is required — cannot skip DB tests (REQUIRE_PG_TESTS=true)');
}

function sql(query: string): string {
  if (!TEST_DB) throw new Error('TEST_DATABASE_URL not set');
  try {
    return execSync(
      `psql "${TEST_DB}" -v ON_ERROR_STOP=1 -t -A`,
      { encoding: 'utf-8', timeout: 20000, input: query },
    ).trim();
  } catch (err: any) {
    return `ERROR: ${err.stderr || err.stdout || err.message || ''}`;
  }
}

/** Setup must never fail silently: sql() returns errors as a string. */
function mustSql(query: string): string {
  const out = sql(query);
  if (out.includes('ERROR')) throw new Error(`setup failed: ${out}`);
  return out;
}

/** psql echoes BEGIN / SET / ROLLBACK around a transaction; keep data lines. */
function rows(out: string): string[] {
  return out
    .split('\n')
    .map((l) => l.trim())
    .filter((l) => l && !['BEGIN', 'SET', 'ROLLBACK', 'COMMIT', 'RESET'].includes(l));
}

const MIGRATION = resolve(process.cwd(), 'supabase/migrations/679_services_anon_policy_scope.sql');

const OWNER_POLICY_PRE_679 = `
  DROP POLICY IF EXISTS "Owners manage own services" ON public.services;
  CREATE POLICY "Owners manage own services" ON public.services
    FOR ALL USING (
      business_id IN (SELECT businesses.id FROM public.businesses WHERE businesses.owner_id = auth.uid())
    ) WITH CHECK (
      business_id IN (SELECT businesses.id FROM public.businesses WHERE businesses.owner_id = auth.uid())
    );
`;
const ADMIN_POLICY_PRE_679 = `
  DROP POLICY IF EXISTS "admin_select_services" ON public.services;
  CREATE POLICY "admin_select_services" ON public.services
    FOR SELECT USING (public.is_admin());
`;
const OWNER_POLICY_SCOPED = `
  DROP POLICY IF EXISTS "Owners manage own services" ON public.services;
  CREATE POLICY "Owners manage own services" ON public.services
    FOR ALL TO authenticated USING (
      business_id IN (SELECT businesses.id FROM public.businesses WHERE businesses.owner_id = auth.uid())
    ) WITH CHECK (
      business_id IN (SELECT businesses.id FROM public.businesses WHERE businesses.owner_id = auth.uid())
    );
`;

const anonSelect = `
  BEGIN;
  SET LOCAL ROLE anon;
  SELECT count(*) FROM public.services WHERE is_active;
  ROLLBACK;
`;

const describeDb = !TEST_DB ? describe.skip : describe;

const OWNER_ID   = '00000000-0000-0000-0000-000000679001';
const BIZ_ID     = '00000000-0000-0000-0000-000000679010';
const SVC_ACTIVE = '00000000-0000-0000-0000-000000679030';
const SVC_HIDDEN = '00000000-0000-0000-0000-000000679031';

describeDb('Migration 679: anonymous service listing on the public booking page', () => {
  beforeAll(() => {
    expect(rows(mustSql(`
      SELECT count(*) FROM information_schema.tables
      WHERE table_schema='public' AND table_name IN ('services','businesses','resellers');
    `))).toContain('3');

    // Supabase grants anon/authenticated on public tables through
    // ALTER DEFAULT PRIVILEGES; the CI bootstrap does not reproduce that, so
    // production's grant topology is established explicitly:
    //   services   -> reachable by anon      (as in production)
    //   businesses -> NOT reachable by anon  (revoked by M293)
    //   resellers  -> NOT reachable by anon  (M373 granted authenticated only)
    // public.is_admin() is deliberately NOT granted to anon: M374 and M439
    // revoke it, and granting it here would hide the second blocker.
    mustSql(`
      GRANT USAGE ON SCHEMA public TO anon, authenticated;
      GRANT SELECT, INSERT, UPDATE, DELETE ON public.services TO anon, authenticated;
      REVOKE ALL ON public.businesses FROM anon;
      REVOKE ALL ON public.resellers  FROM anon;
      GRANT SELECT ON public.businesses TO authenticated;
      GRANT SELECT ON public.resellers  TO authenticated;
    `);

    // Precondition: anon must not hold EXECUTE on is_admin, or this suite
    // would be testing a world that does not exist in production.
    expect(rows(mustSql(`SELECT has_function_privilege('anon','public.is_admin()','EXECUTE')::text;`)))
      .toContain('false');

    mustSql(`
      INSERT INTO auth.users (id) VALUES ('${OWNER_ID}') ON CONFLICT DO NOTHING;
      INSERT INTO public.businesses (id, owner_id, name, slug, address, city, phone)
        VALUES ('${BIZ_ID}', '${OWNER_ID}', 'M679 Booking Biz', 'm679-booking-biz',
                '1 Test Street', 'Lagos', '+2348000000679')
        ON CONFLICT (id) DO NOTHING;
      INSERT INTO public.services (id, business_id, name, is_active) VALUES
        ('${SVC_ACTIVE}', '${BIZ_ID}', 'M679 Visible Service', true),
        ('${SVC_HIDDEN}', '${BIZ_ID}', 'M679 Retired Service', false)
        ON CONFLICT (id) DO NOTHING;
    `);
    expect(rows(mustSql(`SELECT count(*) FROM public.services WHERE business_id = '${BIZ_ID}';`)))
      .toContain('2');
  });

  afterAll(() => {
    sql(`
      DELETE FROM public.services   WHERE business_id = '${BIZ_ID}';
      DELETE FROM public.businesses WHERE id = '${BIZ_ID}';
      DELETE FROM auth.users        WHERE id = '${OWNER_ID}';
    `);
    // Leave the database in the post-679 state.
    sql(readFileSync(MIGRATION, 'utf-8'));
    sql(`REVOKE ALL ON public.services FROM anon, authenticated;`);
  });

  // ══ The defect, in both of its layers ══
  it('pre-679: an anonymous read of services is denied by the owner policy', () => {
    mustSql(OWNER_POLICY_PRE_679);
    mustSql(ADMIN_POLICY_PRE_679);
    const r = sql(anonSelect);
    expect(r).toContain('ERROR');
    expect(r).toMatch(/permission denied for table (businesses|resellers)/);
  });

  it('scoping only the owner policy is not enough — is_admin() still blocks it', () => {
    mustSql(OWNER_POLICY_SCOPED);
    const r = sql(anonSelect);
    expect(r).toContain('ERROR');
    expect(r).toContain('permission denied for function is_admin');
  });

  // ══ The fix ══
  it('migration 679 applies cleanly and its own verification passes', () => {
    const out = sql(readFileSync(MIGRATION, 'utf-8'));
    expect(out).not.toContain('ERROR');
    expect(out).not.toContain('VERIFICATION FAILED');
  });

  it('an anonymous visitor now sees the merchant\'s active service', () => {
    const r = sql(`
      BEGIN;
      SET LOCAL ROLE anon;
      SELECT name FROM public.services WHERE business_id = '${BIZ_ID}' AND is_active;
      ROLLBACK;
    `);
    expect(r).not.toContain('ERROR');
    expect(rows(r)).toContain('M679 Visible Service');
  });

  it('an anonymous visitor still cannot see an inactive service', () => {
    const r = sql(`
      BEGIN;
      SET LOCAL ROLE anon;
      SELECT count(*) FROM public.services WHERE id = '${SVC_HIDDEN}';
      ROLLBACK;
    `);
    expect(r).not.toContain('ERROR');
    expect(rows(r)).toContain('0');
  });

  // ══ Nothing else opened up ══
  it('an anonymous visitor still cannot read businesses or resellers, or run is_admin', () => {
    for (const table of ['businesses', 'resellers']) {
      expect(sql(`
        BEGIN; SET LOCAL ROLE anon; SELECT count(*) FROM public.${table}; ROLLBACK;
      `)).toContain('permission denied');
    }
    expect(rows(sql(`SELECT has_function_privilege('anon','public.is_admin()','EXECUTE')::text;`)))
      .toContain('false');
  });

  it('an anonymous visitor cannot insert, update or delete a service', () => {
    expect(sql(`
      BEGIN;
      SET LOCAL ROLE anon;
      INSERT INTO public.services (id, business_id, name, is_active)
        VALUES ('00000000-0000-0000-0000-000000679099', '${BIZ_ID}', 'M679 Injected', true);
      ROLLBACK;
    `)).toMatch(/row-level security|permission denied/i);

    expect(rows(sql(`
      BEGIN; SET LOCAL ROLE anon;
      UPDATE public.services SET name = 'M679 Hijacked' WHERE id = '${SVC_ACTIVE}';
      ROLLBACK;
    `))).toContain('UPDATE 0');

    expect(rows(sql(`
      BEGIN; SET LOCAL ROLE anon;
      DELETE FROM public.services WHERE id = '${SVC_ACTIVE}';
      ROLLBACK;
    `))).toContain('DELETE 0');

    expect(rows(sql(`SELECT name FROM public.services WHERE id = '${SVC_ACTIVE}';`)))
      .toContain('M679 Visible Service');
  });

  // ══ Boundaries unchanged ══
  it('both policies are scoped to authenticated with their expressions intact', () => {
    expect(rows(sql(`
      SELECT policyname || '=' || roles::text FROM pg_policies
      WHERE schemaname='public' AND tablename='services'
        AND policyname IN ('Owners manage own services','admin_select_services')
      ORDER BY policyname;
    `))).toEqual([
      'Owners manage own services={authenticated}',
      'admin_select_services={authenticated}',
    ]);

    expect(rows(sql(`
      SELECT (qual ILIKE '%owner_id%' AND with_check ILIKE '%owner_id%')::text
      FROM pg_policies WHERE schemaname='public' AND tablename='services'
        AND policyname='Owners manage own services';
    `))).toContain('true');

    expect(rows(sql(`
      SELECT (qual ILIKE '%is_admin%')::text FROM pg_policies
      WHERE schemaname='public' AND tablename='services' AND policyname='admin_select_services';
    `))).toContain('true');
  });

  it('the owner still reads and updates their own services', () => {
    const r = sql(`
      BEGIN;
      SET LOCAL ROLE authenticated;
      SET LOCAL request.jwt.claim.sub = '${OWNER_ID}';
      SELECT count(*) FROM public.services WHERE business_id = '${BIZ_ID}';
      UPDATE public.services SET name = 'M679 Retired Service' WHERE id = '${SVC_HIDDEN}';
      ROLLBACK;
    `);
    expect(r).not.toContain('ERROR');
    expect(rows(r)).toContain('2');
    expect(rows(r)).toContain('UPDATE 1');
  });
});
