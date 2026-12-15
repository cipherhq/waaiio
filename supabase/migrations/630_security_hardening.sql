-- ═══════════════════════════════════════════════════════
-- Migration 630: least-privilege hardening for partner webhooks, promotion
-- reads and capability writes
--
-- 1. Partner webhooks (public.webhook_endpoints, public.webhook_deliveries)
--    * The app now stores the signing secret encrypted (format whs1:iv:tag:ct,
--      lib/webhooks/secret.ts). A CHECK refuses any other non-NULL value.
--    * A stored value in the older format is cleared and its endpoint is
--      switched off; the merchant creates the endpoint again to get a new
--      secret (it is shown once). A second CHECK keeps an endpoint without a
--      secret switched off.
--    * Both tables are server-only (every reader and writer uses the
--      service-role client): table grants are set exactly, with nothing for
--      PUBLIC, anon or authenticated and SELECT, INSERT, UPDATE, DELETE for
--      service_role.
--
-- 2. Promotion reads: the five team SELECT policies on promo_campaigns,
--    promo_prizes, promo_code_batches, promo_redemptions and
--    promo_verification_attempts count only ACTIVE team members, the same
--    rule as the other team policies (M546). The owner branch is unchanged.
--
-- 3. public.business_capabilities is written only by server code on the
--    service-role client (capability routes, onboarding, admin): the browser
--    INSERT policy from M008 is dropped and table grants are set exactly:
--    anon and authenticated SELECT only, service_role SELECT, INSERT, UPDATE,
--    DELETE (M546 shape). The owner SELECT policy is unchanged.
--
-- Not changed: capability_overrides (already service-role read, admin writes
-- only through its SECURITY DEFINER function), rows other than the cleared
-- webhook secrets, functions, triggers. No money path.
--
-- Idempotent. Ends with a self-check that raises, and so undoes the whole
-- file, if the result is not exactly this. No BEGIN/COMMIT: applied as one
-- whole-file statement. Rollback: docs/ops/630-security-hardening-rollback.sql
-- ═══════════════════════════════════════════════════════

-- ── 1. Partner webhooks ─────────────────────────────────────────────────

UPDATE public.webhook_endpoints
SET secret = NULL, is_active = false
WHERE (secret IS NOT NULL AND secret !~ '^whs1:[0-9a-f]{24}:[0-9a-f]{32}:[0-9a-f]+$')
   OR (secret IS NULL AND is_active);

ALTER TABLE public.webhook_endpoints DROP CONSTRAINT IF EXISTS webhook_endpoints_secret_encrypted;
ALTER TABLE public.webhook_endpoints ADD CONSTRAINT webhook_endpoints_secret_encrypted
  CHECK (secret IS NULL OR secret ~ '^whs1:[0-9a-f]{24}:[0-9a-f]{32}:[0-9a-f]+$');

ALTER TABLE public.webhook_endpoints DROP CONSTRAINT IF EXISTS webhook_endpoints_active_has_secret;
ALTER TABLE public.webhook_endpoints ADD CONSTRAINT webhook_endpoints_active_has_secret
  CHECK (secret IS NOT NULL OR NOT is_active);

-- Exact grants (revoke all, then grant), so the result is the same in every environment.
REVOKE ALL ON TABLE public.webhook_endpoints FROM PUBLIC, anon, authenticated, service_role;
REVOKE ALL ON TABLE public.webhook_deliveries FROM PUBLIC, anon, authenticated, service_role;
GRANT SELECT, INSERT, UPDATE, DELETE ON TABLE public.webhook_endpoints TO service_role;
GRANT SELECT, INSERT, UPDATE, DELETE ON TABLE public.webhook_deliveries TO service_role;

-- ── 2. Promotion reads: active team members only ───────────────────────

DROP POLICY IF EXISTS promo_campaigns_select ON public.promo_campaigns;
CREATE POLICY promo_campaigns_select ON public.promo_campaigns
  FOR SELECT TO authenticated
  USING (
    business_id IN (
      SELECT b.id FROM public.businesses b WHERE b.owner_id = auth.uid()
      UNION
      SELECT bm.business_id FROM public.business_members bm WHERE bm.user_id = auth.uid() AND bm.status = 'active'
    )
  );

DROP POLICY IF EXISTS promo_prizes_select ON public.promo_prizes;
CREATE POLICY promo_prizes_select ON public.promo_prizes
  FOR SELECT TO authenticated
  USING (
    campaign_id IN (
      SELECT pc.id FROM public.promo_campaigns pc
      WHERE pc.business_id IN (
        SELECT b.id FROM public.businesses b WHERE b.owner_id = auth.uid()
        UNION
        SELECT bm.business_id FROM public.business_members bm WHERE bm.user_id = auth.uid() AND bm.status = 'active'
      )
    )
  );

DROP POLICY IF EXISTS promo_code_batches_select ON public.promo_code_batches;
CREATE POLICY promo_code_batches_select ON public.promo_code_batches
  FOR SELECT TO authenticated
  USING (
    campaign_id IN (
      SELECT pc.id FROM public.promo_campaigns pc
      WHERE pc.business_id IN (
        SELECT b.id FROM public.businesses b WHERE b.owner_id = auth.uid()
        UNION
        SELECT bm.business_id FROM public.business_members bm WHERE bm.user_id = auth.uid() AND bm.status = 'active'
      )
    )
  );

DROP POLICY IF EXISTS promo_redemptions_select ON public.promo_redemptions;
CREATE POLICY promo_redemptions_select ON public.promo_redemptions
  FOR SELECT TO authenticated
  USING (
    business_id IN (
      SELECT b.id FROM public.businesses b WHERE b.owner_id = auth.uid()
      UNION
      SELECT bm.business_id FROM public.business_members bm WHERE bm.user_id = auth.uid() AND bm.status = 'active'
    )
  );

DROP POLICY IF EXISTS promo_attempts_select ON public.promo_verification_attempts;
CREATE POLICY promo_attempts_select ON public.promo_verification_attempts
  FOR SELECT TO authenticated
  USING (
    business_id IN (
      SELECT b.id FROM public.businesses b WHERE b.owner_id = auth.uid()
      UNION
      SELECT bm.business_id FROM public.business_members bm WHERE bm.user_id = auth.uid() AND bm.status = 'active'
    )
  );

-- ── 3. Capability rows: server writes only ─────────────────────────────

DROP POLICY IF EXISTS business_capabilities_owner_insert ON public.business_capabilities;
-- Exact grants: browser roles read only (rows still limited by RLS), service_role reads and writes.
REVOKE ALL ON TABLE public.business_capabilities FROM PUBLIC, anon, authenticated, service_role;
GRANT SELECT ON TABLE public.business_capabilities TO anon, authenticated;
GRANT SELECT, INSERT, UPDATE, DELETE ON TABLE public.business_capabilities TO service_role;

-- ── Self-check ────────────────────────────────────────────────────────────
DO $$
DECLARE
  r text;
  priv text;
  t text;
  p text;
BEGIN
  -- 1. Webhook tables: no browser-role privilege at all; service_role keeps its four.
  FOREACH t IN ARRAY ARRAY['public.webhook_endpoints', 'public.webhook_deliveries'] LOOP
    FOREACH r IN ARRAY ARRAY['anon', 'authenticated'] LOOP
      FOREACH priv IN ARRAY ARRAY['SELECT', 'INSERT', 'UPDATE', 'DELETE', 'TRUNCATE', 'REFERENCES', 'TRIGGER'] LOOP
        IF has_table_privilege(r, t, priv) THEN
          RAISE EXCEPTION 'M630: % still has % on %', r, priv, t;
        END IF;
      END LOOP;
      FOREACH priv IN ARRAY ARRAY['SELECT', 'INSERT', 'UPDATE', 'REFERENCES'] LOOP
        IF has_any_column_privilege(r, t, priv) THEN
          RAISE EXCEPTION 'M630: % still has column % on %', r, priv, t;
        END IF;
      END LOOP;
    END LOOP;
    FOREACH priv IN ARRAY ARRAY['SELECT', 'INSERT', 'UPDATE', 'DELETE'] LOOP
      IF NOT has_table_privilege('service_role', t, priv) THEN
        RAISE EXCEPTION 'M630: service_role lost % on %', priv, t;
      END IF;
    END LOOP;
  END LOOP;

  IF EXISTS (SELECT 1 FROM public.webhook_endpoints
             WHERE (secret IS NOT NULL AND secret !~ '^whs1:[0-9a-f]{24}:[0-9a-f]{32}:[0-9a-f]+$')
                OR (secret IS NULL AND is_active)) THEN
    RAISE EXCEPTION 'M630: a webhook endpoint still holds a secret in the older format';
  END IF;
  IF (SELECT count(*) FROM pg_constraint
      WHERE conrelid = 'public.webhook_endpoints'::regclass AND contype = 'c' AND convalidated
        AND conname IN ('webhook_endpoints_secret_encrypted', 'webhook_endpoints_active_has_secret')) <> 2 THEN
    RAISE EXCEPTION 'M630: a webhook_endpoints check constraint is missing';
  END IF;

  -- 2. Every team branch of a promotion read policy requires an active member.
  SELECT string_agg(tablename || '.' || policyname, ', ') INTO p
  FROM pg_policies
  WHERE schemaname = 'public' AND tablename LIKE 'promo\_%'
    AND qual LIKE '%business_members%'
    AND qual NOT LIKE '%status = ''active''::text%';
  IF p IS NOT NULL THEN
    RAISE EXCEPTION 'M630: promotion policies without the active-member rule: %', p;
  END IF;
  IF (SELECT count(*) FROM pg_policies
      WHERE schemaname = 'public' AND cmd = 'SELECT' AND roles = ARRAY['authenticated']::name[]
        AND (tablename, policyname) IN (('promo_campaigns', 'promo_campaigns_select'),
                                        ('promo_prizes', 'promo_prizes_select'),
                                        ('promo_code_batches', 'promo_code_batches_select'),
                                        ('promo_redemptions', 'promo_redemptions_select'),
                                        ('promo_verification_attempts', 'promo_attempts_select'))) <> 5 THEN
    RAISE EXCEPTION 'M630: a promotion read policy is missing';
  END IF;

  -- 3. business_capabilities: no browser write path.
  FOREACH r IN ARRAY ARRAY['anon', 'authenticated'] LOOP
    FOREACH priv IN ARRAY ARRAY['INSERT', 'UPDATE', 'DELETE', 'TRUNCATE', 'REFERENCES', 'TRIGGER'] LOOP
      IF has_table_privilege(r, 'public.business_capabilities', priv) THEN
        RAISE EXCEPTION 'M630: % still has % on business_capabilities', r, priv;
      END IF;
    END LOOP;
    FOREACH priv IN ARRAY ARRAY['INSERT', 'UPDATE', 'REFERENCES'] LOOP
      IF has_any_column_privilege(r, 'public.business_capabilities', priv) THEN
        RAISE EXCEPTION 'M630: % still has column % on business_capabilities', r, priv;
      END IF;
    END LOOP;
  END LOOP;
  FOREACH priv IN ARRAY ARRAY['SELECT', 'INSERT', 'UPDATE', 'DELETE'] LOOP
    IF NOT has_table_privilege('service_role', 'public.business_capabilities', priv) THEN
      RAISE EXCEPTION 'M630: service_role lost % on business_capabilities', priv;
    END IF;
  END LOOP;
  IF NOT (has_table_privilege('anon', 'public.business_capabilities', 'SELECT')
          AND has_table_privilege('authenticated', 'public.business_capabilities', 'SELECT')) THEN
    RAISE EXCEPTION 'M630: browser roles lost SELECT on business_capabilities';
  END IF;
  SELECT string_agg(policyname, ', ') INTO p
  FROM pg_policies
  WHERE schemaname = 'public' AND tablename = 'business_capabilities'
    AND cmd IN ('INSERT', 'UPDATE', 'DELETE', 'ALL')
    AND roles && ARRAY['public', 'anon', 'authenticated']::name[];
  IF p IS NOT NULL THEN
    RAISE EXCEPTION 'M630: business_capabilities write policies still open to browser roles: %', p;
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_policies WHERE schemaname = 'public' AND tablename = 'business_capabilities'
                 AND policyname = 'business_capabilities_owner_select' AND cmd = 'SELECT') THEN
    RAISE EXCEPTION 'M630: the owner read policy on business_capabilities is missing';
  END IF;
  IF NOT (SELECT relrowsecurity FROM pg_class WHERE oid = 'public.business_capabilities'::regclass) THEN
    RAISE EXCEPTION 'M630: row level security is off on business_capabilities';
  END IF;
END $$;
