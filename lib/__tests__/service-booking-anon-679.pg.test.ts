/**
 * Migration 679: anonymous visitors can list a merchant's active services
 * — Real PostgreSQL tests against the real, fully-migrated schema.
 *
 * Runs against a disposable Postgres instance (TEST_DATABASE_URL) that has had
 * every migration applied (scripts/ci-bootstrap-test-db.sh).
 * Fails (not skips) when REQUIRE_PG_TESTS=true and TEST_DATABASE_URL is missing.
 *
 * The defect: "Owners manage own services" on public.services applied to role
 * `public`, which includes `anon`, and its expression subqueries
 * public.businesses. `anon` holds no grant on businesses, and evaluating the
 * businesses policies reaches "Resellers view sub-businesses", which reads
 * public.resellers — also ungranted to `anon`. Every anonymous SELECT on
 * services therefore aborted with 42501. app/b/[slug]/page.tsx reads services
 * with the anonymous server client and turns that error into an empty array,
 * so /b/<slug> showed "No services available at this time" for every merchant.
 *
 * Because CI applies all migrations (679 included) before tests run, the first
 * test restores the pre-679 policy on the real table to reproduce the failure,
 * then the migration is applied from disk and the fix is asserted. The suite
 * leaves the database in the post-679 state.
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

/** psql echoes BEGIN / SET / ROLLBACK around a transaction; keep only data lines. */
function rows(out: string): string[] {
  return out
    .split('\n')
    .map((l) => l.trim())
    .filter((l) => l && !['BEGIN', 'SET', 'ROLLBACK', 'COMMIT'].includes(l));
}

const MIGRATION = resolve(process.cwd(), 'supabase/migrations/679_reseller_policy_anon_safe.sql');

const PRE_679_POLICY = `
  DROP POLICY IF EXISTS "Owners manage own services" ON public.services;
  CREATE POLICY "Owners manage own services" ON public.services
    FOR ALL USING (
      business_id IN (SELECT businesses.id FROM public.businesses WHERE businesses.owner_id = auth.uid())
    ) WITH CHECK (
      business_id IN (SELECT businesses.id FROM public.businesses WHERE businesses.owner_id = auth.uid())
    );
`;

const describeDb = !TEST_DB ? describe.skip : describe;

const OWNER_ID   = '00000000-0000-0000-0000-000000679001';
const BIZ_ID     = '00000000-0000-0000-0000-000000679010';
const SVC_ACTIVE = '00000000-0000-0000-0000-000000679030';
const SVC_HIDDEN = '00000000-0000-0000-0000-000000679031';

describeDb('Migration 679: anonymous service listing on the public booking page', () => {
  beforeAll(() => {
    const tables = sql(`
      SELECT count(*) FROM information_schema.tables
      WHERE table_schema='public' AND table_name IN ('services','businesses','resellers');
    `);
    expect(rows(tables)).toContain('3');

    // Supabase grants anon/authenticated on public tables through
    // ALTER DEFAULT PRIVILEGES; the CI bootstrap does not reproduce that, so
    // the production grant topology is established explicitly here:
    //   services   -> reachable by anon      (as in production)
    //   businesses -> NOT reachable by anon  (as in production)
    //   resellers  -> NOT reachable by anon  (migration 373 granted authenticated only)
    // Without this the anonymous request would fail on `services` itself and
    // never reach the policy chain this migration is about. Undone in afterAll.
    sql(`
      GRANT USAGE ON SCHEMA public TO anon, authenticated;
      GRANT SELECT, INSERT, UPDATE, DELETE ON public.services TO anon, authenticated;
      REVOKE ALL ON public.businesses FROM anon;
      REVOKE ALL ON public.resellers  FROM anon;
      GRANT SELECT ON public.businesses TO authenticated;
      GRANT SELECT ON public.resellers  TO authenticated;
      -- public.is_admin() is SECURITY DEFINER and executable by anon in
      -- production; the admin policy on services calls it on every read.
      GRANT EXECUTE ON FUNCTION public.is_admin() TO anon, authenticated;
    `);

    sql(`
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

    const seeded = sql(`SELECT count(*) FROM public.services WHERE business_id = '${BIZ_ID}';`);
    expect(rows(seeded)).toContain('2');
  });

  afterAll(() => {
    // Remove the fixture and leave the database in the post-679 state.
    sql(`
      DELETE FROM public.services   WHERE business_id = '${BIZ_ID}';
      DELETE FROM public.businesses WHERE id = '${BIZ_ID}';
      DELETE FROM auth.users        WHERE id = '${OWNER_ID}';
    `);
    sql(readFileSync(MIGRATION, 'utf-8'));
    // Restore the grant topology this suite introduced, so later steps in the
    // same CI job see the database as they would have found it.
    sql(`
      REVOKE ALL ON public.services FROM anon, authenticated;
      REVOKE EXECUTE ON FUNCTION public.is_admin() FROM anon, authenticated;
    `);
  });

  // ══ The defect ══
  it('with the pre-679 policy, an anonymous read of services is denied', () => {
    const applied = sql(PRE_679_POLICY);
    expect(applied).not.toContain('ERROR');

    const r = sql(`
      BEGIN;
      SET LOCAL ROLE anon;
      SELECT count(*) FROM public.services WHERE is_active;
      ROLLBACK;
    `);
    expect(r).toContain('ERROR');
    expect(r).toMatch(/permission denied for table (businesses|resellers)/);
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

  it('an anonymous visitor still cannot read businesses or resellers', () => {
    for (const table of ['businesses', 'resellers']) {
      const r = sql(`
        BEGIN;
        SET LOCAL ROLE anon;
        SELECT count(*) FROM public.${table};
        ROLLBACK;
      `);
      expect(r).toContain('permission denied');
    }
  });

  // ══ Writes stay shut ══
  it('an anonymous visitor cannot insert, update or delete a service', () => {
    const inserted = sql(`
      BEGIN;
      SET LOCAL ROLE anon;
      INSERT INTO public.services (id, business_id, name, is_active)
        VALUES ('00000000-0000-0000-0000-000000679099', '${BIZ_ID}', 'M679 Injected', true);
      ROLLBACK;
    `);
    expect(inserted).toMatch(/row-level security|permission denied/i);

    const updated = sql(`
      BEGIN;
      SET LOCAL ROLE anon;
      UPDATE public.services SET name = 'M679 Hijacked' WHERE id = '${SVC_ACTIVE}';
      ROLLBACK;
    `);
    expect(rows(updated)).toContain('UPDATE 0');

    const deleted = sql(`
      BEGIN;
      SET LOCAL ROLE anon;
      DELETE FROM public.services WHERE id = '${SVC_ACTIVE}';
      ROLLBACK;
    `);
    expect(rows(deleted)).toContain('DELETE 0');

    expect(rows(sql(`SELECT name FROM public.services WHERE id = '${SVC_ACTIVE}';`)))
      .toContain('M679 Visible Service');
  });

  // ══ Owner boundary unchanged ══
  it('the owner policy is scoped to authenticated and still owner-scoped', () => {
    const r = sql(`
      SELECT roles::text FROM pg_policies
      WHERE schemaname='public' AND tablename='services'
        AND policyname='Owners manage own services';
    `);
    expect(rows(r)).toContain('{authenticated}');

    const expr = sql(`
      SELECT (qual ILIKE '%owner_id%' AND with_check ILIKE '%owner_id%')::text
      FROM pg_policies
      WHERE schemaname='public' AND tablename='services'
        AND policyname='Owners manage own services';
    `);
    expect(rows(expr)).toContain('true');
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
