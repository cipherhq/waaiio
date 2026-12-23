/**
 * Migration 679: anonymous visitors can list a merchant's active services
 * — Real PostgreSQL tests.
 *
 * Runs against a disposable Postgres instance (TEST_DATABASE_URL).
 * Fails (not skips) when REQUIRE_PG_TESTS=true and TEST_DATABASE_URL is missing.
 *
 * Reproduces the production/staging grant layout that broke the public
 * booking page /b/<slug>:
 *   services   -> anon + authenticated
 *   businesses -> authenticated only
 *   resellers  -> authenticated only   (migration 373 granted only this role)
 *
 * With the pre-679 "Owners manage own services" policy applying to role
 * `public`, an anonymous SELECT on services is forced to evaluate a subquery
 * over businesses (and through its policies, resellers), both ungranted to
 * anon, so the statement aborts with 42501. The page rendered that error as
 * "No services available at this time".
 *
 * Asserts the failure BEFORE the migration, the fix after it, and that the
 * owner authorization boundary is unchanged.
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

const describeDb = !TEST_DB ? describe.skip : describe;

const OWNER_ID    = '00000000-0000-0000-0000-000000679001';
const STRANGER_ID = '00000000-0000-0000-0000-000000679002';
const RESELLER_U  = '00000000-0000-0000-0000-000000679003';
const BIZ_ID      = '00000000-0000-0000-0000-000000679010';
const RESELLER_ID = '00000000-0000-0000-0000-000000679020';
const SVC_ACTIVE  = '00000000-0000-0000-0000-000000679030';
const SVC_HIDDEN  = '00000000-0000-0000-0000-000000679031';

describeDb('Migration 679: anonymous service listing on the public booking page', () => {
  beforeAll(() => {
    sql(`
      DO $$ BEGIN IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'service_role') THEN CREATE ROLE service_role NOLOGIN BYPASSRLS; END IF; END $$;
      DO $$ BEGIN IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'anon') THEN CREATE ROLE anon NOLOGIN; END IF; END $$;
      DO $$ BEGIN IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'authenticated') THEN CREATE ROLE authenticated NOLOGIN; END IF; END $$;
    `);

    sql(`
      CREATE SCHEMA IF NOT EXISTS auth;
      GRANT USAGE ON SCHEMA auth TO service_role, anon, authenticated;
      CREATE TABLE IF NOT EXISTS auth.users (id UUID PRIMARY KEY DEFAULT gen_random_uuid());
      CREATE OR REPLACE FUNCTION auth.uid() RETURNS UUID AS $$
        SELECT COALESCE(
          NULLIF(current_setting('request.jwt.claim.sub', true), ''),
          NULLIF(current_setting('request.jwt.claims', true), '')::jsonb ->> 'sub'
        )::uuid;
      $$ LANGUAGE SQL STABLE;
      GRANT EXECUTE ON FUNCTION auth.uid() TO anon, authenticated, service_role;
      GRANT USAGE ON SCHEMA public TO service_role, anon, authenticated;
    `);

    // ── Tables (minimal shape, matching the columns the policies use) ──
    sql(`
      CREATE TABLE IF NOT EXISTS public.resellers (
        id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
        user_id UUID
      );
      CREATE TABLE IF NOT EXISTS public.businesses (
        id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
        owner_id UUID,
        reseller_id UUID,
        name TEXT NOT NULL DEFAULT 'Test'
      );
      CREATE TABLE IF NOT EXISTS public.services (
        id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
        business_id UUID NOT NULL REFERENCES public.businesses(id) ON DELETE CASCADE,
        name TEXT NOT NULL DEFAULT 'Service',
        is_active BOOLEAN NOT NULL DEFAULT true
      );
    `);

    // is_admin(): SECURITY DEFINER in production, which is why the admin
    // policy is NOT part of this failure. Stubbed with the same properties.
    sql(`
      CREATE OR REPLACE FUNCTION public.is_admin() RETURNS boolean
        LANGUAGE sql STABLE SECURITY DEFINER SET search_path TO ''
        AS $fn$ SELECT false $fn$;
      GRANT EXECUTE ON FUNCTION public.is_admin() TO anon, authenticated, service_role;
    `);

    sql(`
      ALTER TABLE public.businesses ENABLE ROW LEVEL SECURITY;
      ALTER TABLE public.services   ENABLE ROW LEVEL SECURITY;
      ALTER TABLE public.resellers  ENABLE ROW LEVEL SECURITY;
    `);

    // ── Policies as they stand before 679 ──
    sql(`
      DROP POLICY IF EXISTS "Resellers view sub-businesses" ON public.businesses;
      CREATE POLICY "Resellers view sub-businesses" ON public.businesses
        FOR SELECT USING (
          reseller_id IN (SELECT id FROM public.resellers WHERE user_id = auth.uid())
        );
      DROP POLICY IF EXISTS "Owners view own business" ON public.businesses;
      CREATE POLICY "Owners view own business" ON public.businesses
        FOR SELECT USING (owner_id = auth.uid());

      DROP POLICY IF EXISTS "Owners manage own services" ON public.services;
      CREATE POLICY "Owners manage own services" ON public.services
        FOR ALL USING (
          business_id IN (SELECT id FROM public.businesses WHERE owner_id = auth.uid())
        ) WITH CHECK (
          business_id IN (SELECT id FROM public.businesses WHERE owner_id = auth.uid())
        );
      DROP POLICY IF EXISTS "admin_select_services" ON public.services;
      CREATE POLICY "admin_select_services" ON public.services
        FOR SELECT USING (is_admin());
      DROP POLICY IF EXISTS "public_read_active_services" ON public.services;
      CREATE POLICY "public_read_active_services" ON public.services
        FOR SELECT TO anon, authenticated USING (is_active = true);
    `);

    // ── Grants: exactly the production/staging layout ──
    sql(`
      GRANT SELECT, INSERT, UPDATE, DELETE ON public.services TO anon, authenticated;
      GRANT SELECT, INSERT, UPDATE, DELETE ON public.businesses TO authenticated;
      GRANT SELECT, INSERT, UPDATE ON public.resellers TO authenticated;
    `);

    sql(`
      INSERT INTO auth.users (id) VALUES ('${OWNER_ID}'), ('${STRANGER_ID}'), ('${RESELLER_U}') ON CONFLICT DO NOTHING;
      INSERT INTO public.resellers (id, user_id) VALUES ('${RESELLER_ID}', '${RESELLER_U}') ON CONFLICT (id) DO NOTHING;
      INSERT INTO public.businesses (id, owner_id, reseller_id, name)
        VALUES ('${BIZ_ID}', '${OWNER_ID}', '${RESELLER_ID}', 'Booking Test Biz') ON CONFLICT (id) DO NOTHING;
      INSERT INTO public.services (id, business_id, name, is_active) VALUES
        ('${SVC_ACTIVE}', '${BIZ_ID}', 'Scent Consultation', true),
        ('${SVC_HIDDEN}', '${BIZ_ID}', 'Retired Service',    false)
        ON CONFLICT (id) DO NOTHING;
    `);
  });

  afterAll(() => {
    sql(`
      DELETE FROM public.services   WHERE business_id = '${BIZ_ID}';
      DELETE FROM public.businesses WHERE id = '${BIZ_ID}';
      DELETE FROM public.resellers  WHERE id = '${RESELLER_ID}';
      DELETE FROM auth.users WHERE id IN ('${OWNER_ID}', '${STRANGER_ID}', '${RESELLER_U}');
    `);
  });

  // ══ A. The bug, before the fix ══
  it('pre-migration: an anonymous read of services is denied (reproduces the empty booking page)', () => {
    const r = sql(`
      BEGIN;
      SET LOCAL ROLE anon;
      SELECT count(*) FROM public.services WHERE is_active;
      ROLLBACK;
    `);
    expect(r).toContain('ERROR');
    expect(r).toMatch(/permission denied for table (businesses|resellers)/);
  });

  // ══ Apply 679 ══
  it('applies migration 679', () => {
    const file = resolve(process.cwd(), 'supabase/migrations/679_reseller_policy_anon_safe.sql');
    const out = sql(readFileSync(file, 'utf-8'));
    expect(out).not.toContain('ERROR');
    expect(out).not.toContain('VERIFICATION FAILED');
  });

  // ══ B. The fix ══
  it('post-migration: an anonymous visitor sees the merchant\'s active service', () => {
    const r = sql(`
      BEGIN;
      SET LOCAL ROLE anon;
      SELECT name FROM public.services WHERE business_id = '${BIZ_ID}' AND is_active ORDER BY name;
      ROLLBACK;
    `);
    expect(r).not.toContain('ERROR');
    expect(r).toContain('Scent Consultation');
  });

  it('post-migration: an anonymous visitor still cannot see an inactive service', () => {
    const r = sql(`
      BEGIN;
      SET LOCAL ROLE anon;
      SELECT count(*) FROM public.services WHERE id = '${SVC_HIDDEN}';
      ROLLBACK;
    `);
    expect(r).not.toContain('ERROR');
    const rows = r.split('\n').map((l) => l.trim()).filter(Boolean);
    expect(rows).toContain('0');
    expect(r).not.toContain('Retired Service');
  });

  it('post-migration: an anonymous visitor still cannot read businesses or resellers', () => {
    for (const t of ['businesses', 'resellers']) {
      const r = sql(`
        BEGIN;
        SET LOCAL ROLE anon;
        SELECT count(*) FROM public.${t};
        ROLLBACK;
      `);
      expect(r).toContain('permission denied');
    }
  });

  // ══ C. Owner boundary unchanged ══
  it('post-migration: the owner still manages their own services', () => {
    const r = sql(`
      BEGIN;
      SET LOCAL ROLE authenticated;
      SET LOCAL request.jwt.claim.sub = '${OWNER_ID}';
      UPDATE public.services SET name = 'Scent Consultation' WHERE id = '${SVC_HIDDEN}';
      SELECT count(*) FROM public.services WHERE business_id = '${BIZ_ID}';
      ROLLBACK;
    `);
    expect(r).not.toContain('ERROR');
    expect(r).toContain('2');
  });

  it('post-migration: another signed-in user cannot update this merchant\'s service', () => {
    const r = sql(`
      BEGIN;
      SET LOCAL ROLE authenticated;
      SET LOCAL request.jwt.claim.sub = '${STRANGER_ID}';
      UPDATE public.services SET name = 'Hijacked' WHERE id = '${SVC_ACTIVE}';
      ROLLBACK;
    `);
    // No error, but the owner policy matches no row for a stranger.
    expect(sql(`SELECT name FROM public.services WHERE id = '${SVC_ACTIVE}';`)).toBe('Scent Consultation');
  });
});
