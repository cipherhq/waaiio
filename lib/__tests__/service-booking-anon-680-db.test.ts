/**
 * Migration 680: anonymous visitors can list a merchant's active services
 * — real PostgreSQL, real migrated schema, real `public.is_admin()` ACL.
 *
 * WHY THIS FILE IS NAMED `-db.test.ts` AND NOT `.pg.test.ts`
 * The isolated-PG job (scripts/ci-isolated-pg-tests.sh) clones every
 * `*.pg.test.ts` file its own database from `pg_template_clean`, which is made
 * from `security_acl_test` (.github/workflows/ci.yml) — a hand-provisioned
 * database with no migrations, so no `public.services`, no `public.resellers`
 * and no `public.is_admin()`. Files there build their own fixtures. A fixture
 * cannot serve this suite: the defect turns on the REAL ACL of the REAL
 * `is_admin()`, which migrations 374 and 439 revoke from `anon`, and a
 * hand-built stand-in would be free to get that wrong — which is exactly how
 * an earlier version of this test passed while the bug was still live.
 * So it runs in `migration-shard-a`, against the fully migrated `waaiio_test`.
 *
 * NOTHING HERE PERSISTS.
 * `waaiio_test` is shared by ~40 later steps in that job, including the
 * migration 374 admin-helper ACL tests, which assert that `anon` cannot
 * execute `is_admin()`. DDL is transactional in PostgreSQL, so every fixture,
 * grant and policy change below lives inside a single `BEGIN … ROLLBACK`.
 * The transaction is the real guarantee. The final test is a second line of
 * defence: it fingerprints the services policies and their expressions, every
 * SELECT/INSERT/UPDATE/DELETE privilege of `anon` and `authenticated` on
 * services, businesses and resellers, their schema USAGE and EXECUTE on
 * is_admin(), the policy count, and a row count for each table this file
 * inserts into, directly or through a trigger — and requires every one
 * unchanged from the first test to the last.
 *
 * THE DEFECT
 * `public.services` carried two permissive policies that applied to role
 * `public` (so also `anon`), each forcing an anonymous request to touch
 * something it has no privilege for:
 *   "Owners manage own services"  subqueries public.businesses (anon revoked
 *                                 by M293), whose policies reach
 *                                 public.resellers (authenticated only, M373);
 *   "admin_select_services"       calls public.is_admin(), EXECUTE revoked
 *                                 from anon by M374 and M439.
 * `SECURITY DEFINER` governs what the function BODY may read; it does not
 * waive the caller's EXECUTE privilege, and PostgreSQL checks that during
 * expression initialization, so permissive-policy OR short-circuiting does
 * not avoid it. Fixing only the first moves the error from
 * `permission denied for table resellers` to
 * `permission denied for function is_admin` — asserted below, so that
 * half-fix can never be mistaken for the fix.
 *
 * app/b/[slug]/page.tsx reads services with the anonymous server client and
 * turns the 42501 into an empty array, so /b/<slug> showed
 * "No services available at this time" for every merchant.
 * app/recurring/[slug]/page.tsx has the identical defect.
 */
import { describe, it, expect } from 'vitest';
import { execSync } from 'child_process';
import { readFileSync } from 'fs';
import { resolve } from 'path';

const TEST_DB = process.env.TEST_DATABASE_URL;

if (!TEST_DB && process.env.REQUIRE_PG_TESTS === 'true') {
  throw new Error('TEST_DATABASE_URL is required — cannot skip DB tests (REQUIRE_PG_TESTS=true)');
}

function psql(query: string): string {
  if (!TEST_DB) throw new Error('TEST_DATABASE_URL not set');
  try {
    // 2>&1: PostgreSQL reports a denial on stderr, and the denials are what
    // several of these tests assert on.
    return execSync(`psql "${TEST_DB}" -v ON_ERROR_STOP=0 -t -A 2>&1`,
      { encoding: 'utf-8', timeout: 30000, input: query }).trim();
  } catch (err: any) {
    return `ERROR: ${err.stderr || err.stdout || err.message || ''}`;
  }
}

/** A read that changes nothing. */
function read(query: string): string {
  return psql(query);
}

/** psql echoes BEGIN / SET / ROLLBACK; keep the data lines. */
function rows(out: string): string[] {
  return out.split('\n').map(l => l.trim())
    .filter(l => l && !['BEGIN', 'SET', 'ROLLBACK', 'COMMIT', 'RESET', 'DO'].includes(l));
}

const MIGRATION_PATH = resolve(process.cwd(), 'supabase/migrations/680_services_anon_policy_scope.sql');
const MIGRATION = readFileSync(MIGRATION_PATH, 'utf-8');

const OWNER = '00000000-0000-0000-0000-000000680001';
const BIZ = '00000000-0000-0000-0000-000000680010';
const SVC_ON = '00000000-0000-0000-0000-000000680030';
const SVC_OFF = '00000000-0000-0000-0000-000000680031';

/**
 * Supabase grants anon/authenticated on public tables through ALTER DEFAULT
 * PRIVILEGES; scripts/ci-bootstrap-test-db.sh does not reproduce that, so the
 * grant topology production actually has is established inside the
 * transaction. `public.is_admin()` is deliberately NOT granted to anon — that
 * is the condition under test, and M374 raises if anon ever regains it.
 */
const PRODUCTION_GRANTS = `
  GRANT USAGE ON SCHEMA public TO anon, authenticated;
  GRANT SELECT, INSERT, UPDATE, DELETE ON public.services TO anon, authenticated;
  GRANT SELECT, INSERT, UPDATE, DELETE ON public.businesses TO authenticated;
  GRANT SELECT, INSERT, UPDATE          ON public.resellers  TO authenticated;
  REVOKE ALL ON public.businesses FROM anon;
  REVOKE ALL ON public.resellers  FROM anon;
`;

const FIXTURES = `
  INSERT INTO auth.users (id) VALUES ('${OWNER}') ON CONFLICT DO NOTHING;
  INSERT INTO public.businesses (id, owner_id, name, slug, address, city, phone)
    VALUES ('${BIZ}', '${OWNER}', 'M680 Booking Biz', 'm680-booking-biz',
            '1 Test Street', 'Lagos', '+2348000000680');
  INSERT INTO public.services (id, business_id, name, is_active) VALUES
    ('${SVC_ON}',  '${BIZ}', 'M680 Visible Service', true),
    ('${SVC_OFF}', '${BIZ}', 'M680 Retired Service', false);
`;

/** The two policies exactly as they stood before this migration: role `public`. */
const PRE_680_OWNER_POLICY = `
  DROP POLICY IF EXISTS "Owners manage own services" ON public.services;
  CREATE POLICY "Owners manage own services" ON public.services
    FOR ALL USING (
      business_id IN (SELECT businesses.id FROM public.businesses WHERE businesses.owner_id = auth.uid())
    ) WITH CHECK (
      business_id IN (SELECT businesses.id FROM public.businesses WHERE businesses.owner_id = auth.uid())
    );
`;
const PRE_680_ADMIN_POLICY = `
  DROP POLICY IF EXISTS "admin_select_services" ON public.services;
  CREATE POLICY "admin_select_services" ON public.services
    FOR SELECT USING (public.is_admin());
`;

/** Everything inside one transaction that is always rolled back. */
function scenario(body: string): string {
  return psql(`BEGIN;\n${body}\nROLLBACK;`);
}

const ANON_READ = `
  SET LOCAL ROLE anon;
  SELECT count(*) FROM public.services WHERE is_active;
  RESET ROLE;
`;

const describeDb = !TEST_DB ? describe.skip : describe;

/**
 * A stable fingerprint of everything this file is allowed to touch, so the
 * last test can prove the shared database came out exactly as it went in.
 */
const FINGERPRINT = `
  -- replace(chr(10)) keeps the aggregate on ONE physical line. Without it rows()
  -- splits on newlines and fingerprint() keeps only the first, so a policy
  -- expression containing a newline silently truncated the entire check.
  SELECT 'FP:' || replace(string_agg(x, '|' ORDER BY x), chr(10), ' ') FROM (
    SELECT policyname || '~' || roles::text || '~' || coalesce(qual,'') || '~' || coalesce(with_check,'') AS x
      FROM pg_policies WHERE schemaname='public' AND tablename='services'
    UNION ALL
    -- Every privilege this file touches, for both roles, not just SELECT:
    -- a leaked GRANT would otherwise go unnoticed.
    SELECT 'grant:' || r || ':' || t || ':' || p || '=' || has_table_privilege(r, t, p)::text
      FROM unnest(ARRAY['anon','authenticated']) AS r,
           unnest(ARRAY['public.services','public.businesses','public.resellers']) AS t,
           unnest(ARRAY['SELECT','INSERT','UPDATE','DELETE']) AS p
    UNION ALL
    SELECT 'usage:' || r || '=' || has_schema_privilege(r, 'public', 'USAGE')::text
      FROM unnest(ARRAY['anon','authenticated']) AS r
    UNION ALL
    SELECT 'exec:is_admin:' || r || '=' || has_function_privilege(r,'public.is_admin()','EXECUTE')::text
      FROM unnest(ARRAY['anon','authenticated']) AS r
    UNION ALL
    SELECT 'policycount:' || (SELECT count(*)::text FROM pg_policies
                              WHERE schemaname='public' AND tablename='services')
    UNION ALL
    -- Every table this file inserts into, so a leaked fixture row is caught
    -- wherever it landed.
    SELECT 'rows:services=' || (SELECT count(*)::text FROM public.services WHERE business_id = '${BIZ}')
    UNION ALL
    SELECT 'rows:businesses=' || (SELECT count(*)::text FROM public.businesses WHERE id = '${BIZ}')
    UNION ALL
    SELECT 'rows:users=' || (SELECT count(*)::text FROM auth.users WHERE id = '${OWNER}')
    UNION ALL
    -- auth.users carries on_auth_user_created, so the insert above creates a
    -- profiles row indirectly. Counted here so the backstop covers it too.
    SELECT 'rows:profiles=' || (SELECT count(*)::text FROM public.profiles WHERE id = '${OWNER}')
  ) s;
`;

function fingerprint(): string {
  return rows(read(FINGERPRINT)).find(l => l.startsWith('FP:')) ?? 'MISSING';
}

/** The one marked line a scenario is asserted on. */
function result(out: string): string[] {
  return out.split('\n').map(l => l.trim()).filter(l => l.startsWith('RESULT:'))
    .map(l => l.slice('RESULT:'.length));
}

describeDb('Migration 680: anonymous service listing on the public booking page', () => {
  let before = '';

  it('runs against the real schema, with production\'s is_admin ACL', () => {
    expect(rows(read(`
      SELECT 'RESULT:' || count(*) FROM information_schema.tables
      WHERE table_schema='public' AND table_name IN ('services','businesses','resellers');
    `)).map(l => l.replace('RESULT:', ''))).toContain('3');

    // The precondition the whole suite turns on. Were this ever true, the suite
    // would prove nothing — and migration 374 would already have raised.
    expect(rows(read(`SELECT has_function_privilege('anon','public.is_admin()','EXECUTE')::text;`)))
      .toContain('false');

    before = fingerprint();
    expect(before).not.toBe('MISSING');
  });

  // ══ the defect, in both of its layers ══
  it('pre-680: an anonymous read is denied through businesses/resellers', () => {
    expect(scenario(`${PRODUCTION_GRANTS}${PRE_680_OWNER_POLICY}${PRE_680_ADMIN_POLICY}${FIXTURES}${ANON_READ}`))
      .toMatch(/permission denied for table (businesses|resellers)/);
  });

  it('scoping ONLY the owner policy is not enough — is_admin() still blocks it', () => {
    const ownerOnly = PRE_680_OWNER_POLICY.replace('FOR ALL USING', 'FOR ALL TO authenticated USING');
    expect(scenario(`${PRODUCTION_GRANTS}${ownerOnly}${PRE_680_ADMIN_POLICY}${FIXTURES}${ANON_READ}`))
      .toContain('permission denied for function is_admin');
  });

  // ══ the fix, applied to the broken state, end to end ══
  it('applying migration 680 to the pre-680 state makes the anonymous read work', () => {
    const r = scenario(`${PRODUCTION_GRANTS}${PRE_680_OWNER_POLICY}${PRE_680_ADMIN_POLICY}${FIXTURES}
      ${MIGRATION}
      SET LOCAL ROLE anon;
      SELECT 'RESULT:' || name FROM public.services WHERE business_id = '${BIZ}' AND is_active;
      RESET ROLE;`);
    expect(r).not.toContain('VERIFICATION FAILED');
    expect(r).not.toContain('ERROR');
    expect(result(r)).toEqual(['M680 Visible Service']);
  });

  it('after the migration both policies are scoped, with their expressions intact', () => {
    const r = scenario(`${PRODUCTION_GRANTS}${PRE_680_OWNER_POLICY}${PRE_680_ADMIN_POLICY}
      ${MIGRATION}
      SELECT 'RESULT:' || policyname || '=' || roles::text FROM pg_policies
        WHERE schemaname='public' AND tablename='services'
          AND policyname IN ('Owners manage own services','admin_select_services')
        ORDER BY policyname;
      SELECT 'RESULT:owner_expr=' || (qual ILIKE '%owner_id%' AND with_check ILIKE '%owner_id%')::text
        FROM pg_policies WHERE schemaname='public' AND tablename='services'
          AND policyname='Owners manage own services';
      SELECT 'RESULT:admin_expr=' || (qual ILIKE '%is_admin%')::text FROM pg_policies
        WHERE schemaname='public' AND tablename='services' AND policyname='admin_select_services';`);
    expect(r).not.toContain('ERROR');
    expect(result(r)).toEqual([
      'Owners manage own services={authenticated}',
      'admin_select_services={authenticated}',
      'owner_expr=true',
      'admin_expr=true',
    ]);
  });

  it('an anonymous visitor still cannot see an inactive service', () => {
    const r = scenario(`${PRODUCTION_GRANTS}${PRE_680_OWNER_POLICY}${PRE_680_ADMIN_POLICY}${FIXTURES}
      ${MIGRATION}
      SET LOCAL ROLE anon;
      SELECT 'RESULT:' || count(*) FROM public.services WHERE id = '${SVC_OFF}';
      RESET ROLE;`);
    expect(r).not.toContain('ERROR');
    expect(result(r)).toEqual(['0']);
  });

  // ══ nothing else opened up ══
  it('an anonymous visitor still cannot read businesses or resellers', () => {
    for (const table of ['businesses', 'resellers']) {
      expect(scenario(`${PRODUCTION_GRANTS}${PRE_680_OWNER_POLICY}${PRE_680_ADMIN_POLICY}
        ${MIGRATION}
        SET LOCAL ROLE anon; SELECT count(*) FROM public.${table};`))
        .toContain('permission denied');
    }
  });

  it('an anonymous visitor cannot insert, update or delete a service', () => {
    expect(scenario(`${PRODUCTION_GRANTS}${PRE_680_OWNER_POLICY}${PRE_680_ADMIN_POLICY}${FIXTURES}
      ${MIGRATION}
      SET LOCAL ROLE anon;
      INSERT INTO public.services (id, business_id, name, is_active)
        VALUES ('00000000-0000-0000-0000-000000680099', '${BIZ}', 'M680 Injected', true);`))
      .toMatch(/row-level security|permission denied/i);

    const r = scenario(`${PRODUCTION_GRANTS}${PRE_680_OWNER_POLICY}${PRE_680_ADMIN_POLICY}${FIXTURES}
      ${MIGRATION}
      SET LOCAL ROLE anon;
      WITH u AS (UPDATE public.services SET name='M680 Hijacked' WHERE id='${SVC_ON}' RETURNING 1)
        SELECT 'RESULT:updated=' || count(*) FROM u;
      WITH d AS (DELETE FROM public.services WHERE id='${SVC_ON}' RETURNING 1)
        SELECT 'RESULT:deleted=' || count(*) FROM d;
      RESET ROLE;`);
    expect(result(r)).toEqual(['updated=0', 'deleted=0']);
  });

  it('the owner still reads and updates their own services', () => {
    const r = scenario(`${PRODUCTION_GRANTS}${PRE_680_OWNER_POLICY}${PRE_680_ADMIN_POLICY}${FIXTURES}
      ${MIGRATION}
      SET LOCAL ROLE authenticated;
      SET LOCAL request.jwt.claim.sub = '${OWNER}';
      SELECT 'RESULT:read=' || count(*) FROM public.services WHERE business_id = '${BIZ}';
      WITH u AS (UPDATE public.services SET name='M680 Retired Service' WHERE id='${SVC_OFF}' RETURNING 1)
        SELECT 'RESULT:updated=' || count(*) FROM u;
      RESET ROLE;`);
    expect(r).not.toContain('ERROR');
    expect(result(r)).toEqual(['read=2', 'updated=1']);
  });

  // ══ the guarantee this file owes the ~40 later steps sharing this database ══
  it('leaves the database exactly as it found it', () => {
    expect(before).not.toBe('');
    expect(fingerprint()).toBe(before);
  });
});
