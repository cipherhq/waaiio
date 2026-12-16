-- Rollback of M630 (least-privilege hardening). NOT a migration: copy into a new, reviewed migration with its
-- own number, catalog delta and Owner approval. Tested by lib/__tests__/hardening-630.pg.test.ts.
--
-- READ FIRST:
--   * This puts back the wider access M630 removed. Use it only to undo a release that broke something,
--     and re-apply M630 as soon as the cause is fixed.
--   * Webhook secrets M630 cleared cannot be restored: those endpoints stay switched off and the merchant
--     creates them again. Revert the app together with this file only if no encrypted secret was written;
--     the older app cannot sign with an encrypted value.
--   * Grants are restored as production's default privileges give them (ALL to anon, authenticated and service_role).
BEGIN;

-- 3. Capability rows: the M008 owner INSERT policy and production's default grants.
DROP POLICY IF EXISTS business_capabilities_owner_insert ON public.business_capabilities;
CREATE POLICY business_capabilities_owner_insert ON public.business_capabilities
  FOR INSERT WITH CHECK (
    business_id IN (SELECT id FROM public.businesses WHERE owner_id = auth.uid())
  );
GRANT ALL ON TABLE public.business_capabilities TO anon, authenticated, service_role;

-- 2. Promotion reads: the M325 definitions.
DROP POLICY IF EXISTS promo_campaigns_select ON public.promo_campaigns;
CREATE POLICY promo_campaigns_select ON public.promo_campaigns
  FOR SELECT TO authenticated
  USING (
    business_id IN (
      SELECT b.id FROM public.businesses b WHERE b.owner_id = auth.uid()
      UNION
      SELECT bm.business_id FROM public.business_members bm WHERE bm.user_id = auth.uid()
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
        SELECT bm.business_id FROM public.business_members bm WHERE bm.user_id = auth.uid()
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
        SELECT bm.business_id FROM public.business_members bm WHERE bm.user_id = auth.uid()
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
      SELECT bm.business_id FROM public.business_members bm WHERE bm.user_id = auth.uid()
    )
  );

DROP POLICY IF EXISTS promo_attempts_select ON public.promo_verification_attempts;
CREATE POLICY promo_attempts_select ON public.promo_verification_attempts
  FOR SELECT TO authenticated
  USING (
    business_id IN (
      SELECT b.id FROM public.businesses b WHERE b.owner_id = auth.uid()
      UNION
      SELECT bm.business_id FROM public.business_members bm WHERE bm.user_id = auth.uid()
    )
  );

-- 1. Partner webhooks: drop the two checks and restore the default grants.
ALTER TABLE public.webhook_endpoints DROP CONSTRAINT IF EXISTS webhook_endpoints_active_has_secret;
ALTER TABLE public.webhook_endpoints DROP CONSTRAINT IF EXISTS webhook_endpoints_secret_encrypted;
GRANT ALL ON TABLE public.webhook_endpoints, public.webhook_deliveries TO anon, authenticated, service_role;

COMMIT;
