-- Q23: reciprocal exact VERIFY keyword / effective Verify capability exclusion.
-- This does not activate Verify or change ordinary keyword matching.
BEGIN;
SET LOCAL lock_timeout='5s';
-- Match M649's singleton-first lock order and retain the row lock through commit.
DO $dependency$
DECLARE v_enabled boolean;
BEGIN
  IF to_regclass('private.genuine_rollout_state_649') IS NULL THEN
    RAISE EXCEPTION 'M652 requires disabled Verify rollout';
  END IF;
  SELECT enabled INTO v_enabled FROM private.genuine_rollout_state_649 WHERE singleton FOR UPDATE;
  IF NOT FOUND OR v_enabled IS DISTINCT FROM false THEN
    RAISE EXCEPTION 'M652 requires disabled Verify rollout';
  END IF;
END;
$dependency$;
LOCK TABLE public.businesses,public.business_capabilities,public.capability_overrides,public.promo_campaigns,public.keyword_campaigns,public.custom_flows,public.bot_keywords IN SHARE ROW EXCLUSIVE MODE;

CREATE OR REPLACE FUNCTION private.genuine_keyword_lock_652()
RETURNS void LANGUAGE plpgsql SECURITY DEFINER SET search_path='' AS $$
BEGIN
  -- Row triggers may run after their caller acquired a domain lock. A bounded
  -- retry avoids reversing that existing lock order while preserving a single
  -- serial order for relevant keyword, capability and category changes.
  IF pg_catalog.current_setting('transaction_isolation') <> 'read committed' THEN
    RAISE EXCEPTION 'Verify keyword changes require READ COMMITTED isolation' USING ERRCODE='25001';
  END IF;
  IF NOT pg_catalog.pg_try_advisory_xact_lock(pg_catalog.hashtextextended('waaiio:verify-keyword-exclusion:652',0)) THEN
    RAISE EXCEPTION 'Verify keyword state is changing; retry' USING ERRCODE='40001';
  END IF;
END;
$$;

CREATE OR REPLACE FUNCTION private.genuine_effective_keyword_652(p_business_id uuid)
RETURNS boolean LANGUAGE sql VOLATILE SECURITY DEFINER SET search_path='' AS $$
  SELECT EXISTS (
    SELECT 1 FROM public.business_capabilities c
    JOIN public.capability_overrides o ON o.business_id=c.business_id AND o.capability=c.capability
    WHERE c.business_id=p_business_id AND c.capability='genuine_check' AND c.is_enabled IS TRUE
  );
$$;

CREATE OR REPLACE FUNCTION private.genuine_keyword_conflict_652(p_business_id uuid,p_category text)
RETURNS boolean LANGUAGE sql VOLATILE SECURITY DEFINER SET search_path='' AS $$
  SELECT EXISTS (SELECT 1 FROM public.promo_campaigns p WHERE p.business_id=p_business_id AND upper(btrim(p.keyword))='VERIFY')
    OR EXISTS (SELECT 1 FROM public.keyword_campaigns p WHERE p.business_id=p_business_id AND upper(btrim(p.keyword))='VERIFY')
    OR EXISTS (SELECT 1 FROM public.custom_flows p WHERE p.business_id=p_business_id AND upper(btrim(p.entry_keyword))='VERIFY')
    OR EXISTS (SELECT 1 FROM public.bot_keywords k WHERE upper(btrim(k.keyword))='VERIFY' AND (
      k.scope='system' OR (k.scope='category' AND k.category=p_category) OR (k.scope='business' AND k.business_id=p_business_id)
    ));
$$;

CREATE OR REPLACE FUNCTION private.genuine_keyword_assert_capability_652(p_business_id uuid)
RETURNS void LANGUAGE plpgsql SECURITY DEFINER SET search_path='' AS $$
DECLARE v_category text;
BEGIN
  SELECT b.category::text INTO v_category FROM public.businesses b WHERE b.id=p_business_id;
  IF FOUND AND private.genuine_keyword_conflict_652(p_business_id,v_category) THEN
    RAISE EXCEPTION 'verify_keyword_conflict' USING ERRCODE='23514';
  END IF;
END;
$$;

CREATE OR REPLACE FUNCTION private.trg_genuine_keyword_capability_652()
RETURNS trigger LANGUAGE plpgsql SECURITY DEFINER SET search_path='' AS $$
BEGIN
  IF NEW.capability<>'genuine_check' OR NEW.is_enabled IS NOT TRUE THEN RETURN NEW; END IF;
  IF TG_OP='UPDATE' THEN
    IF NEW.business_id IS NOT DISTINCT FROM OLD.business_id AND NEW.capability IS NOT DISTINCT FROM OLD.capability
       AND NEW.is_enabled IS NOT DISTINCT FROM OLD.is_enabled THEN RETURN NEW; END IF;
  END IF;
  PERFORM private.genuine_keyword_lock_652();
  IF EXISTS (SELECT 1 FROM public.capability_overrides o WHERE o.business_id=NEW.business_id AND o.capability='genuine_check') THEN
    PERFORM private.genuine_keyword_assert_capability_652(NEW.business_id);
  END IF;
  RETURN NEW;
END;
$$;

CREATE OR REPLACE FUNCTION private.trg_genuine_keyword_override_652()
RETURNS trigger LANGUAGE plpgsql SECURITY DEFINER SET search_path='' AS $$
BEGIN
  IF NEW.capability<>'genuine_check' THEN RETURN NEW; END IF;
  IF TG_OP='UPDATE' THEN
    IF NEW.business_id IS NOT DISTINCT FROM OLD.business_id AND NEW.capability IS NOT DISTINCT FROM OLD.capability THEN RETURN NEW; END IF;
  END IF;
  PERFORM private.genuine_keyword_lock_652();
  IF EXISTS (SELECT 1 FROM public.business_capabilities c WHERE c.business_id=NEW.business_id AND c.capability='genuine_check' AND c.is_enabled IS TRUE) THEN
    PERFORM private.genuine_keyword_assert_capability_652(NEW.business_id);
  END IF;
  RETURN NEW;
END;
$$;

CREATE OR REPLACE FUNCTION private.trg_genuine_keyword_merchant_652()
RETURNS trigger LANGUAGE plpgsql SECURITY DEFINER SET search_path='' AS $$
DECLARE v_new text; v_old text;
BEGIN
  IF TG_TABLE_NAME='custom_flows' THEN
    v_new:=NEW.entry_keyword;
    IF TG_OP='UPDATE' THEN v_old:=OLD.entry_keyword; END IF;
  ELSE
    v_new:=NEW.keyword;
    IF TG_OP='UPDATE' THEN v_old:=OLD.keyword; END IF;
  END IF;
  IF upper(btrim(v_new)) IS DISTINCT FROM 'VERIFY' THEN RETURN NEW; END IF;
  IF TG_OP='UPDATE' THEN
    IF NEW.business_id IS NOT DISTINCT FROM OLD.business_id AND upper(btrim(v_old))='VERIFY' THEN RETURN NEW; END IF;
  END IF;
  PERFORM private.genuine_keyword_lock_652();
  IF private.genuine_effective_keyword_652(NEW.business_id) THEN
    RAISE EXCEPTION 'verify_keyword_conflict' USING ERRCODE='23514';
  END IF;
  RETURN NEW;
END;
$$;

CREATE OR REPLACE FUNCTION private.trg_genuine_keyword_bot_652()
RETURNS trigger LANGUAGE plpgsql SECURITY DEFINER SET search_path='' AS $$
BEGIN
  IF upper(btrim(NEW.keyword)) IS DISTINCT FROM 'VERIFY' THEN RETURN NEW; END IF;
  IF TG_OP='UPDATE' THEN
    IF upper(btrim(OLD.keyword))='VERIFY' AND NEW.scope IS NOT DISTINCT FROM OLD.scope
       AND NEW.business_id IS NOT DISTINCT FROM OLD.business_id AND NEW.category IS NOT DISTINCT FROM OLD.category THEN RETURN NEW; END IF;
  END IF;
  PERFORM private.genuine_keyword_lock_652();
  IF (NEW.scope='business' AND private.genuine_effective_keyword_652(NEW.business_id))
     OR (NEW.scope IN ('system','category') AND EXISTS (
       SELECT 1 FROM public.businesses b
       JOIN public.business_capabilities c ON c.business_id=b.id AND c.capability='genuine_check' AND c.is_enabled IS TRUE
       JOIN public.capability_overrides o ON o.business_id=b.id AND o.capability='genuine_check'
       WHERE NEW.scope='system' OR b.category::text=NEW.category
     )) THEN RAISE EXCEPTION 'verify_keyword_conflict' USING ERRCODE='23514'; END IF;
  RETURN NEW;
END;
$$;

CREATE OR REPLACE FUNCTION private.trg_genuine_keyword_category_652()
RETURNS trigger LANGUAGE plpgsql SECURITY DEFINER SET search_path='' AS $$
BEGIN
  IF NEW.category IS NOT DISTINCT FROM OLD.category THEN RETURN NEW; END IF;
  -- Every actual category transition can change the applicability of a category
  -- keyword; serialize before checking effective managed Verify in that tenant.
  PERFORM private.genuine_keyword_lock_652();
  IF private.genuine_effective_keyword_652(NEW.id) AND private.genuine_keyword_conflict_652(NEW.id,NEW.category::text) THEN
    RAISE EXCEPTION 'verify_keyword_conflict' USING ERRCODE='23514';
  END IF;
  RETURN NEW;
END;
$$;

-- Existing conflicting effective grants are not silently changed. A live
-- application requires an independently approved preflight.
DO $preflight$
BEGIN
  IF EXISTS (
    SELECT 1 FROM public.businesses b
    JOIN public.business_capabilities c ON c.business_id=b.id AND c.capability='genuine_check' AND c.is_enabled IS TRUE
    JOIN public.capability_overrides o ON o.business_id=b.id AND o.capability='genuine_check'
    WHERE private.genuine_keyword_conflict_652(b.id,b.category::text)
  ) THEN RAISE EXCEPTION 'Existing Verify keyword conflict requires review' USING ERRCODE='23514'; END IF;
END;
$preflight$;

CREATE TRIGGER genuine_keyword_capability_652 BEFORE INSERT OR UPDATE OF business_id,capability,is_enabled ON public.business_capabilities FOR EACH ROW EXECUTE FUNCTION private.trg_genuine_keyword_capability_652();
CREATE TRIGGER genuine_keyword_override_652 BEFORE INSERT OR UPDATE OF business_id,capability ON public.capability_overrides FOR EACH ROW EXECUTE FUNCTION private.trg_genuine_keyword_override_652();
CREATE TRIGGER genuine_keyword_promo_652 BEFORE INSERT OR UPDATE OF business_id,keyword ON public.promo_campaigns FOR EACH ROW EXECUTE FUNCTION private.trg_genuine_keyword_merchant_652();
CREATE TRIGGER genuine_keyword_campaign_652 BEFORE INSERT OR UPDATE OF business_id,keyword ON public.keyword_campaigns FOR EACH ROW EXECUTE FUNCTION private.trg_genuine_keyword_merchant_652();
CREATE TRIGGER genuine_keyword_flow_652 BEFORE INSERT OR UPDATE OF business_id,entry_keyword ON public.custom_flows FOR EACH ROW EXECUTE FUNCTION private.trg_genuine_keyword_merchant_652();
CREATE TRIGGER genuine_keyword_bot_652 BEFORE INSERT OR UPDATE OF business_id,scope,category,keyword ON public.bot_keywords FOR EACH ROW EXECUTE FUNCTION private.trg_genuine_keyword_bot_652();
CREATE TRIGGER genuine_keyword_category_652 BEFORE UPDATE OF category ON public.businesses FOR EACH ROW EXECUTE FUNCTION private.trg_genuine_keyword_category_652();

ALTER FUNCTION private.genuine_keyword_lock_652() OWNER TO postgres;
ALTER FUNCTION private.genuine_effective_keyword_652(uuid) OWNER TO postgres;
ALTER FUNCTION private.genuine_keyword_conflict_652(uuid,text) OWNER TO postgres;
ALTER FUNCTION private.genuine_keyword_assert_capability_652(uuid) OWNER TO postgres;
ALTER FUNCTION private.trg_genuine_keyword_capability_652() OWNER TO postgres;
ALTER FUNCTION private.trg_genuine_keyword_override_652() OWNER TO postgres;
ALTER FUNCTION private.trg_genuine_keyword_merchant_652() OWNER TO postgres;
ALTER FUNCTION private.trg_genuine_keyword_bot_652() OWNER TO postgres;
ALTER FUNCTION private.trg_genuine_keyword_category_652() OWNER TO postgres;
REVOKE ALL ON FUNCTION private.genuine_keyword_lock_652(),private.genuine_effective_keyword_652(uuid),private.genuine_keyword_conflict_652(uuid,text),private.genuine_keyword_assert_capability_652(uuid),private.trg_genuine_keyword_capability_652(),private.trg_genuine_keyword_override_652(),private.trg_genuine_keyword_merchant_652(),private.trg_genuine_keyword_bot_652(),private.trg_genuine_keyword_category_652() FROM PUBLIC,anon,authenticated,service_role;

DO $verify$
DECLARE f record; v_count integer:=0;
BEGIN
  FOR f IN SELECT p.oid,p.prosecdef,p.proconfig,p.proowner FROM pg_catalog.pg_proc p JOIN pg_catalog.pg_namespace n ON n.oid=p.pronamespace
    WHERE n.nspname='private' AND (p.proname LIKE 'genuine%keyword%652' OR p.proname LIKE 'trg_genuine_keyword_%652') LOOP
    v_count:=v_count+1;
    IF NOT f.prosecdef OR f.proowner<>'postgres'::regrole OR f.proconfig IS DISTINCT FROM ARRAY['search_path=""']
       OR has_function_privilege('anon',f.oid,'EXECUTE') OR has_function_privilege('authenticated',f.oid,'EXECUTE')
       OR has_function_privilege('service_role',f.oid,'EXECUTE') THEN RAISE EXCEPTION 'Verify keyword guard ACL mismatch'; END IF;
  END LOOP;
  IF v_count<>9 OR (SELECT count(*) FROM pg_catalog.pg_trigger WHERE tgname LIKE 'genuine_keyword_%652' AND NOT tgisinternal AND tgenabled='O')<>7 THEN
    RAISE EXCEPTION 'Verify keyword exclusion guard missing';
  END IF;
END;
$verify$;
COMMIT;
