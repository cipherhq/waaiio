-- ═══════════════════════════════════════════════════════
-- 679: Let anonymous visitors list a merchant's services again
--
-- Symptom: the public booking page /b/<slug> always rendered
-- "No services available at this time", for every merchant, even when the
-- merchant had active services. Any anonymous SELECT on public.services
-- aborted with:
--     42501 permission denied for table resellers
--
-- Root cause: the "Owners manage own services" policy on public.services is
-- granted to role `public`, which includes `anon`, and its expression reads
-- public.businesses:
--     business_id IN (SELECT id FROM businesses WHERE owner_id = auth.uid())
-- Postgres must evaluate that policy even for an anonymous SELECT. `anon`
-- has no grant on public.businesses, and evaluating the businesses policies
-- in turn reaches "Resellers view sub-businesses", which reads
-- public.resellers — also ungranted to `anon`. The statement aborts, the
-- booking page treats the error as an empty result, and shows its empty state.
--
-- Migration 373 met this same defect from the authenticated side and fixed it
-- with GRANT SELECT ON public.resellers TO authenticated. The equivalent
-- grants for `anon` are not the right answer here: they would widen anonymous
-- read access to the businesses and resellers tables purely to stop an
-- evaluation error on a policy that can never grant an anonymous visitor
-- anything.
--
-- Fix: scope the owner policy to `authenticated`, the only role that can
-- satisfy it. auth.uid() is NULL for anonymous requests, so this policy was
-- already incapable of matching a row for `anon` — it was pure cost and a
-- hard error. Anonymous reads then evaluate only:
--     public_read_active_services  (is_active = true)       — unchanged
--     admin_select_services        (is_admin(), SECURITY DEFINER) — unchanged
-- neither of which reads a table `anon` lacks access to.
--
-- No authorization boundary moves. Owners keep exactly the same USING and
-- WITH CHECK expressions, byte for byte. Anonymous visitors gain nothing
-- beyond the active-services read that public_read_active_services already
-- granted them; they simply stop crashing on their way to it.
--
-- Not addressed here (no user impact today, recorded for follow-up):
-- public.products carries the same pattern, but every public shop page reads
-- products through the service client, so no customer-facing path hits it.
-- ═══════════════════════════════════════════════════════

-- ── Scope the owner policy to authenticated ──
-- Expressions are preserved verbatim from migration-era definitions; only the
-- role the policy applies to changes.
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

-- ── Verification ──
DO $$
DECLARE
  v_roles  TEXT;
  v_unsafe INTEGER;
BEGIN
  SELECT roles::text INTO v_roles
  FROM pg_policies
  WHERE schemaname = 'public' AND tablename = 'services'
    AND policyname = 'Owners manage own services';

  IF v_roles IS NULL THEN
    RAISE EXCEPTION 'MIGRATION 679 VERIFICATION FAILED: owner policy on services is missing';
  END IF;

  IF v_roles <> '{authenticated}' THEN
    RAISE EXCEPTION 'MIGRATION 679 VERIFICATION FAILED: owner policy applies to %, expected {authenticated}', v_roles;
  END IF;

  -- The invariant this migration exists to hold: nothing an anonymous request
  -- evaluates on public.services may read businesses or resellers.
  SELECT count(*) INTO v_unsafe
  FROM pg_policies
  WHERE schemaname = 'public' AND tablename = 'services'
    AND ('anon' = ANY (roles) OR 'public' = ANY (roles))
    AND (
      coalesce(qual, '')       ~* '\mbusinesses\M|\mresellers\M'
      OR coalesce(with_check, '') ~* '\mbusinesses\M|\mresellers\M'
    );

  IF v_unsafe > 0 THEN
    RAISE EXCEPTION 'MIGRATION 679 VERIFICATION FAILED: % anon-evaluated policy/policies on services still read businesses or resellers', v_unsafe;
  END IF;

  RAISE NOTICE 'MIGRATION 679 VERIFICATION: anonymous reads of services no longer touch businesses or resellers';
END;
$$;
