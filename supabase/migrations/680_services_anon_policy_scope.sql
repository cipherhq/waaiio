-- ═══════════════════════════════════════════════════════
-- 680: Let anonymous visitors list a merchant's active services again
--
-- Symptom: the public booking page /b/<slug> rendered "No services available
-- at this time" for every merchant, however many active services they had.
-- The same defect affects /recurring/<slug>, which reads services with the
-- anonymous browser client. Any anonymous SELECT on public.services aborted
-- with 42501.
--
-- public.services carries three permissive policies. Two of them apply to
-- role `public`, which includes `anon`, and both force an anonymous request
-- to touch something it has no privilege for:
--
--   1. "Owners manage own services" (002_multi_industry.sql) subqueries
--      public.businesses. `anon` has no grant on businesses (revoked in
--      293_fix_production_table_exposure.sql), and evaluating the businesses
--      policies reaches "Resellers view sub-businesses", which reads
--      public.resellers — granted to `authenticated` only by
--      373_resellers_acl_fix.sql.
--        -> ERROR: permission denied for table businesses / resellers
--
--   2. "admin_select_services" (012_admin_expansion.sql) calls
--      public.is_admin(). That function is SECURITY DEFINER, but SECURITY
--      DEFINER governs what the function BODY may read — it does not waive
--      the caller's EXECUTE privilege. EXECUTE was revoked from `anon` by
--      374_admin_helper_acl_normalization.sql and again by
--      439_admin_mfa_enforcement.sql, and 374 raises if `anon` ever regains
--      it. PostgreSQL checks EXECUTE during expression initialization, so
--      permissive-policy OR short-circuiting does not avoid it.
--        -> ERROR: permission denied for function is_admin
--
-- Fixing only the first merely moves the error to the second; both must be
-- scoped for an anonymous read to succeed.
--
-- Fix: scope both policies to `authenticated`, the only role that can ever
-- satisfy either. auth.uid() is NULL for anonymous requests, so the owner
-- policy could never match a row for `anon`; is_admin() can never be true
-- for `anon`. Anonymous reads then evaluate only:
--     public_read_active_services  (is_active = true)  — untouched
-- which reads no other table and calls no function.
--
-- Rejected alternatives:
--   * GRANT SELECT ON businesses/resellers TO anon — widens anonymous read
--     access to two commercial tables to stop an evaluation error.
--   * GRANT EXECUTE ON is_admin() TO anon — puts the admin/aal2 predicate on
--     the anonymous path, and migration 374 explicitly raises if anon holds
--     it.
--
-- No authorization boundary moves. Both policies keep their expressions
-- unchanged; only the role they apply to changes. Neither could grant an
-- anonymous visitor anything before. Anonymous visitors gain nothing beyond
-- the active-services read that public_read_active_services already granted
-- them, and they still hold no policy permitting INSERT, UPDATE or DELETE.
-- ═══════════════════════════════════════════════════════

-- ── 1. Owner policy: expressions preserved verbatim, role narrowed ──
DROP POLICY IF EXISTS "Owners manage own services" ON public.services;
CREATE POLICY "Owners manage own services" ON public.services
  FOR ALL
  TO authenticated
  USING (
    business_id IN (
      SELECT businesses.id FROM public.businesses
      WHERE businesses.owner_id = auth.uid()
    )
  )
  WITH CHECK (
    business_id IN (
      SELECT businesses.id FROM public.businesses
      WHERE businesses.owner_id = auth.uid()
    )
  );

-- ── 2. Admin read policy: expression preserved, role narrowed ──
DROP POLICY IF EXISTS "admin_select_services" ON public.services;
CREATE POLICY "admin_select_services" ON public.services
  FOR SELECT
  TO authenticated
  USING (public.is_admin());

-- ── 3. Verification ──
DO $$
DECLARE
  v_roles  TEXT;
  v_unsafe INTEGER;
BEGIN
  FOR v_roles IN
    SELECT policyname FROM pg_policies
    WHERE schemaname = 'public' AND tablename = 'services'
      AND policyname IN ('Owners manage own services', 'admin_select_services')
      AND roles::text <> '{authenticated}'
  LOOP
    RAISE EXCEPTION 'MIGRATION 680 VERIFICATION FAILED: policy % is not scoped to authenticated', v_roles;
  END LOOP;

  SELECT count(*) INTO v_unsafe
  FROM pg_policies
  WHERE schemaname = 'public' AND tablename = 'services'
    AND policyname IN ('Owners manage own services', 'admin_select_services');

  IF v_unsafe <> 2 THEN
    RAISE EXCEPTION 'MIGRATION 680 VERIFICATION FAILED: expected 2 scoped policies, found %', v_unsafe;
  END IF;

  -- The invariant this migration exists to hold: nothing an anonymous request
  -- evaluates on public.services may read a table or call a function that
  -- `anon` has no privilege for. Checked behaviourally, not by text matching —
  -- a textual check passes while is_admin() still blocks the read.
  -- Only meaningful where `anon` actually holds the table grant. In production
  -- it does, through Supabase's ALTER DEFAULT PRIVILEGES. A bare bootstrap
  -- (scripts/ci-bootstrap-test-db.sh) does not reproduce those defaults, and
  -- there the read would be denied on `services` itself for an unrelated
  -- reason, which says nothing about this migration.
  IF has_table_privilege('anon', 'public.services', 'SELECT') THEN
    BEGIN
      SET LOCAL ROLE anon;
      PERFORM 1 FROM public.services WHERE is_active LIMIT 1;
      RESET ROLE;
    EXCEPTION WHEN insufficient_privilege THEN
      RESET ROLE;
      RAISE EXCEPTION 'MIGRATION 680 VERIFICATION FAILED: an anonymous read of public.services is still denied (%)', SQLERRM;
    END;
    RAISE NOTICE 'MIGRATION 680 VERIFICATION: an anonymous read of public.services succeeds';
  ELSE
    RAISE NOTICE 'MIGRATION 680 VERIFICATION: anon holds no SELECT grant on public.services here; behavioural check skipped, policy scoping asserted above';
  END IF;
END;
$$;
