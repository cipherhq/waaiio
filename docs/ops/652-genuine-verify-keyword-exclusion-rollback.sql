-- M652 rollback: remove the Q23 reservation only with disabled, ungranted Verify.
BEGIN;
SET LOCAL lock_timeout='5s';
LOCK TABLE public.businesses,public.business_capabilities,public.capability_overrides,public.promo_campaigns,public.keyword_campaigns,public.custom_flows,public.bot_keywords IN SHARE ROW EXCLUSIVE MODE;
DO $guard$
BEGIN
  IF EXISTS (SELECT 1 FROM private.genuine_rollout_state_649 WHERE enabled)
    OR EXISTS (SELECT 1 FROM public.business_capabilities c JOIN public.capability_overrides o ON o.business_id=c.business_id AND o.capability=c.capability WHERE c.capability='genuine_check' AND c.is_enabled IS TRUE) THEN
    RAISE EXCEPTION 'M652 rollback requires disabled and ungranted Verify';
  END IF;
END;
$guard$;
DROP TRIGGER IF EXISTS genuine_keyword_category_652 ON public.businesses;
DROP TRIGGER IF EXISTS genuine_keyword_bot_652 ON public.bot_keywords;
DROP TRIGGER IF EXISTS genuine_keyword_flow_652 ON public.custom_flows;
DROP TRIGGER IF EXISTS genuine_keyword_campaign_652 ON public.keyword_campaigns;
DROP TRIGGER IF EXISTS genuine_keyword_promo_652 ON public.promo_campaigns;
DROP TRIGGER IF EXISTS genuine_keyword_override_652 ON public.capability_overrides;
DROP TRIGGER IF EXISTS genuine_keyword_capability_652 ON public.business_capabilities;
DROP FUNCTION IF EXISTS private.trg_genuine_keyword_category_652();
DROP FUNCTION IF EXISTS private.trg_genuine_keyword_bot_652();
DROP FUNCTION IF EXISTS private.trg_genuine_keyword_merchant_652();
DROP FUNCTION IF EXISTS private.trg_genuine_keyword_override_652();
DROP FUNCTION IF EXISTS private.trg_genuine_keyword_capability_652();
DROP FUNCTION IF EXISTS private.genuine_keyword_assert_capability_652(uuid);
DROP FUNCTION IF EXISTS private.genuine_keyword_conflict_652(uuid,text);
DROP FUNCTION IF EXISTS private.genuine_effective_keyword_652(uuid);
DROP FUNCTION IF EXISTS private.genuine_keyword_lock_652();
COMMIT;
