-- M645: named service-only Verify inventory and worker facade. No feature activation.
-- Existing M641 routines remain private owner-only. M642 digest authority is unchanged.
BEGIN;
SET LOCAL lock_timeout='5s';
DO $preflight$
BEGIN
  IF to_regprocedure('public.svc_genuine_check_v2(uuid,text,text,text,text,text,text,text)') IS NULL
    OR to_regclass('private.genuine_v2_use_642') IS NULL THEN RAISE EXCEPTION 'M645 requires M641 and M642'; END IF;
  IF EXISTS(SELECT 1 FROM private.genuine_v2_use_642)
    OR EXISTS(SELECT 1 FROM public.genuine_batch_jobs)
    OR EXISTS(SELECT 1 FROM public.genuine_product_lines WHERE contract_admitted_at IS NOT NULL)
    OR EXISTS(SELECT 1 FROM public.capability_overrides WHERE capability='genuine_check')
    OR EXISTS(SELECT 1 FROM public.admin_audit_logs WHERE action='grant_capability' AND details->>'capability'='genuine_check') THEN
    RAISE EXCEPTION 'M645 requires unused, inactive managed Verify authority';
  END IF;
END $preflight$;

-- The three managed inventory relations have no remaining application table
-- callers. Replace their historical M627 direct grants with the scoped facade.
REVOKE ALL ON TABLE public.genuine_product_lines, public.genuine_upload_batches, public.genuine_item_codes FROM service_role;

-- A signed upload may be replayed until its provider token expires, even after
-- an early deletion. Record a conservative envelope before signing. The app
-- must return no token whose provider expiry exceeds this envelope. Actual
-- provider immutability, validity and object version are certification gates.
ALTER TABLE public.genuine_batch_jobs ADD COLUMN IF NOT EXISTS upload_token_valid_until timestamptz,
  ADD COLUMN IF NOT EXISTS object_version text,
  ADD COLUMN IF NOT EXISTS cleanup_deferred_until timestamptz;
ALTER TABLE public.genuine_batch_jobs DROP CONSTRAINT IF EXISTS genuine_upload_envelope_645;
ALTER TABLE public.genuine_batch_jobs ADD CONSTRAINT genuine_upload_envelope_645 CHECK (
  (upload_token_valid_until IS NULL OR (isfinite(upload_token_valid_until) AND upload_token_valid_until<=deadline))
  AND (object_version IS NULL OR (object_digest IS NOT NULL AND length(btrim(object_version)) BETWEEN 1 AND 200))
  AND (cleanup_deferred_until IS NULL OR (phase IN ('completed_cleanup','failed_cleanup') AND lease_token IS NULL
    AND upload_token_valid_until IS NOT NULL AND cleanup_deferred_until=upload_token_valid_until))
);

-- A contract may be revoked before any inventory is admitted, and operational
-- audit logs have a separate lifecycle. Record genuine contract admission
-- durably, without touching unrelated grants or changing capability behavior.
CREATE TABLE IF NOT EXISTS private.genuine_service_activation_645 (
  singleton boolean PRIMARY KEY CHECK(singleton),
  first_granted_at timestamptz NOT NULL DEFAULT clock_timestamp()
);
ALTER TABLE private.genuine_service_activation_645 OWNER TO postgres;
ALTER TABLE private.genuine_service_activation_645 ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON TABLE private.genuine_service_activation_645 FROM PUBLIC,anon,authenticated,service_role;
CREATE OR REPLACE FUNCTION private.genuine_record_activation_645()
RETURNS trigger LANGUAGE plpgsql SECURITY DEFINER SET search_path='' AS $$
BEGIN
  INSERT INTO private.genuine_service_activation_645(singleton) VALUES(true) ON CONFLICT DO NOTHING;
  RETURN NEW;
END; $$;
ALTER FUNCTION private.genuine_record_activation_645() OWNER TO postgres;
REVOKE ALL ON FUNCTION private.genuine_record_activation_645() FROM PUBLIC,anon,authenticated,service_role;
DROP TRIGGER IF EXISTS genuine_record_activation_645 ON public.capability_overrides;
CREATE TRIGGER genuine_record_activation_645 AFTER INSERT OR UPDATE ON public.capability_overrides
  FOR EACH ROW WHEN (NEW.capability='genuine_check' AND NULLIF(btrim(NEW.reason),'') IS NOT NULL)
  EXECUTE FUNCTION private.genuine_record_activation_645();

-- Parsed dependency deliberately prevents removal of M642 while its app-facing
-- facade exists. The predicate also conservatively fences rollback after use.
CREATE OR REPLACE FUNCTION private.genuine_facade_unused_645()
RETURNS boolean LANGUAGE sql STABLE SECURITY DEFINER SET search_path=''
BEGIN ATOMIC
  SELECT NOT EXISTS(SELECT 1 FROM private.genuine_v2_use_642)
    AND NOT EXISTS(SELECT 1 FROM private.genuine_service_activation_645)
    AND NOT EXISTS(SELECT 1 FROM public.capability_overrides WHERE capability='genuine_check')
    AND NOT EXISTS(SELECT 1 FROM public.admin_audit_logs WHERE action='grant_capability' AND details->>'capability'='genuine_check')
    AND NOT EXISTS(SELECT 1 FROM public.genuine_batch_jobs)
    AND NOT EXISTS(SELECT 1 FROM public.genuine_product_lines WHERE contract_admitted_at IS NOT NULL)
    AND NOT EXISTS(SELECT 1 FROM public.genuine_export_jobs)
    AND NOT EXISTS(SELECT 1 FROM public.genuine_void_jobs)
    AND NOT EXISTS(SELECT 1 FROM storage.objects WHERE bucket_id IN ('genuine-imports','genuine-exports'));
END;
ALTER FUNCTION private.genuine_facade_unused_645() OWNER TO postgres;
REVOKE ALL ON FUNCTION private.genuine_facade_unused_645() FROM PUBLIC,anon,authenticated,service_role;

CREATE OR REPLACE FUNCTION private.genuine_service_access_645(p_business_id uuid, p_actor uuid)
RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path='' AS $$
DECLARE active_contract boolean; has_history boolean; current_owner boolean;
BEGIN
  IF NOT private.genuine_actor_641(p_business_id,p_actor,true) THEN RETURN NULL; END IF;
  active_contract:=private.genuine_grant_641(p_business_id) IS NOT NULL;
  SELECT EXISTS(SELECT 1 FROM public.genuine_product_lines WHERE business_id=p_business_id AND contract_admitted_at IS NOT NULL)
    INTO has_history;
  IF NOT active_contract AND NOT has_history THEN RETURN NULL; END IF;
  SELECT owner_id=p_actor INTO current_owner FROM public.businesses WHERE id=p_business_id;
  RETURN jsonb_build_object('active_contract',active_contract,'has_history',has_history,'owner',current_owner,
    'can_create_line',active_contract,'can_generate',active_contract AND private.genuine_actor_641(p_business_id,p_actor,false),
    'can_manage_existing',has_history,'can_export',current_owner AND has_history);
END;
$$;
CREATE OR REPLACE FUNCTION public.svc_genuine_access_645(p_business_id uuid, p_actor uuid)
RETURNS jsonb LANGUAGE sql SECURITY INVOKER SET search_path='' AS $$
  SELECT private.genuine_service_access_645(p_business_id, p_actor)
$$;
ALTER FUNCTION private.genuine_service_access_645(uuid, uuid) OWNER TO postgres;
ALTER FUNCTION public.svc_genuine_access_645(uuid, uuid) OWNER TO postgres;
REVOKE ALL ON FUNCTION private.genuine_service_access_645(uuid, uuid), public.svc_genuine_access_645(uuid, uuid) FROM PUBLIC,anon,authenticated,service_role;
GRANT EXECUTE ON FUNCTION private.genuine_service_access_645(uuid, uuid), public.svc_genuine_access_645(uuid, uuid) TO service_role;

CREATE OR REPLACE FUNCTION private.genuine_service_list_lines_645(p_business_id uuid, p_actor uuid, p_after uuid, p_limit integer)
RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path='' AS $$
BEGIN
  IF private.genuine_service_access_645(p_business_id,p_actor) IS NULL OR p_limit IS NULL OR p_limit NOT BETWEEN 1 AND 100 THEN RETURN NULL; END IF;
  RETURN (SELECT COALESCE(jsonb_agg(to_jsonb(x) ORDER BY x.id),'[]'::jsonb) FROM (
    SELECT id,product_name,batch_label,made_on,made_at,best_before,best_before_precision,note,code_placement,
      flag_threshold,age_check,status,admission_generation,created_at
    FROM public.genuine_product_lines WHERE business_id=p_business_id AND contract_admitted_at IS NOT NULL
      AND private.genuine_actor_641(p_business_id,p_actor,true)
      AND (p_after IS NULL OR id>p_after) ORDER BY id LIMIT p_limit
  ) x);
END;
$$;
CREATE OR REPLACE FUNCTION public.svc_genuine_list_lines_645(p_business_id uuid, p_actor uuid, p_after uuid, p_limit integer)
RETURNS jsonb LANGUAGE sql SECURITY INVOKER SET search_path='' AS $$
  SELECT private.genuine_service_list_lines_645(p_business_id, p_actor, p_after, p_limit)
$$;
ALTER FUNCTION private.genuine_service_list_lines_645(uuid, uuid, uuid, integer) OWNER TO postgres;
ALTER FUNCTION public.svc_genuine_list_lines_645(uuid, uuid, uuid, integer) OWNER TO postgres;
REVOKE ALL ON FUNCTION private.genuine_service_list_lines_645(uuid, uuid, uuid, integer), public.svc_genuine_list_lines_645(uuid, uuid, uuid, integer) FROM PUBLIC,anon,authenticated,service_role;
GRANT EXECUTE ON FUNCTION private.genuine_service_list_lines_645(uuid, uuid, uuid, integer), public.svc_genuine_list_lines_645(uuid, uuid, uuid, integer) TO service_role;

CREATE OR REPLACE FUNCTION private.genuine_service_list_batches_645(p_business_id uuid, p_line_id uuid, p_actor uuid, p_after uuid, p_limit integer)
RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path='' AS $$
BEGIN
  IF NOT private.genuine_actor_641(p_business_id,p_actor,true) OR p_limit IS NULL OR p_limit NOT BETWEEN 1 AND 100 OR
    NOT EXISTS(SELECT 1 FROM public.genuine_product_lines WHERE business_id=p_business_id AND id=p_line_id AND contract_admitted_at IS NOT NULL)
    THEN RETURN NULL; END IF;
  RETURN (SELECT COALESCE(jsonb_agg(to_jsonb(x) ORDER BY x.id),'[]'::jsonb) FROM (
    SELECT b.id,b.source,b.status,b.total_rows,b.inserted_rows,b.error_count,b.failure_reason,b.error_rows,b.created_at,b.completed_at,
      j.phase,j.validation_cursor,j.insertion_cursor,
      (b.voided_at IS NOT NULL OR l.status='archived' OR b.admitted_generation<>l.admission_generation) AS logical_void
    FROM public.genuine_upload_batches b JOIN public.genuine_product_lines l ON l.business_id=b.business_id AND l.id=b.product_line_id
      JOIN public.genuine_batch_jobs j ON j.business_id=b.business_id AND j.batch_id=b.id
    WHERE b.business_id=p_business_id AND b.product_line_id=p_line_id AND b.admitted_generation IS NOT NULL
      AND private.genuine_actor_641(p_business_id,p_actor,true)
      AND (p_after IS NULL OR b.id>p_after) ORDER BY b.id LIMIT p_limit
  ) x);
END;
$$;
CREATE OR REPLACE FUNCTION public.svc_genuine_list_batches_645(p_business_id uuid, p_line_id uuid, p_actor uuid, p_after uuid, p_limit integer)
RETURNS jsonb LANGUAGE sql SECURITY INVOKER SET search_path='' AS $$
  SELECT private.genuine_service_list_batches_645(p_business_id, p_line_id, p_actor, p_after, p_limit)
$$;
ALTER FUNCTION private.genuine_service_list_batches_645(uuid, uuid, uuid, uuid, integer) OWNER TO postgres;
ALTER FUNCTION public.svc_genuine_list_batches_645(uuid, uuid, uuid, uuid, integer) OWNER TO postgres;
REVOKE ALL ON FUNCTION private.genuine_service_list_batches_645(uuid, uuid, uuid, uuid, integer), public.svc_genuine_list_batches_645(uuid, uuid, uuid, uuid, integer) FROM PUBLIC,anon,authenticated,service_role;
GRANT EXECUTE ON FUNCTION private.genuine_service_list_batches_645(uuid, uuid, uuid, uuid, integer), public.svc_genuine_list_batches_645(uuid, uuid, uuid, uuid, integer) TO service_role;

CREATE OR REPLACE FUNCTION private.genuine_service_list_items_645(p_business_id uuid, p_line_id uuid, p_batch_id uuid, p_actor uuid, p_after uuid, p_limit integer)
RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path='' AS $$
BEGIN
  IF NOT private.genuine_actor_641(p_business_id,p_actor,true) OR p_limit IS NULL OR p_limit NOT BETWEEN 1 AND 100 OR
    NOT EXISTS(SELECT 1 FROM public.genuine_upload_batches b JOIN public.genuine_product_lines l
      ON l.business_id=b.business_id AND l.id=b.product_line_id WHERE b.business_id=p_business_id AND b.product_line_id=p_line_id
      AND b.id=p_batch_id AND b.status='completed' AND b.admitted_generation IS NOT NULL AND l.contract_admitted_at IS NOT NULL)
    THEN RETURN NULL; END IF;
  RETURN (SELECT COALESCE(jsonb_agg(to_jsonb(x) ORDER BY x.id),'[]'::jsonb) FROM (
    SELECT c.id,c.display_suffix,c.first_checked_at,c.distinct_checkers,c.flagged_at,c.review_state,
      CASE WHEN c.status='void' OR b.voided_at IS NOT NULL OR l.status='archived' OR b.admitted_generation<>l.admission_generation
        THEN 'void' ELSE 'active' END AS status
    FROM public.genuine_item_codes c JOIN public.genuine_upload_batches b ON b.business_id=c.business_id AND b.id=c.batch_id
      JOIN public.genuine_product_lines l ON l.business_id=c.business_id AND l.id=c.product_line_id
    WHERE c.business_id=p_business_id AND c.product_line_id=p_line_id AND c.batch_id=p_batch_id
      AND private.genuine_actor_641(p_business_id,p_actor,true)
      AND (p_after IS NULL OR c.id>p_after) ORDER BY c.id LIMIT p_limit
  ) x);
END;
$$;
CREATE OR REPLACE FUNCTION public.svc_genuine_list_items_645(p_business_id uuid, p_line_id uuid, p_batch_id uuid, p_actor uuid, p_after uuid, p_limit integer)
RETURNS jsonb LANGUAGE sql SECURITY INVOKER SET search_path='' AS $$
  SELECT private.genuine_service_list_items_645(p_business_id, p_line_id, p_batch_id, p_actor, p_after, p_limit)
$$;
ALTER FUNCTION private.genuine_service_list_items_645(uuid, uuid, uuid, uuid, uuid, integer) OWNER TO postgres;
ALTER FUNCTION public.svc_genuine_list_items_645(uuid, uuid, uuid, uuid, uuid, integer) OWNER TO postgres;
REVOKE ALL ON FUNCTION private.genuine_service_list_items_645(uuid, uuid, uuid, uuid, uuid, integer), public.svc_genuine_list_items_645(uuid, uuid, uuid, uuid, uuid, integer) FROM PUBLIC,anon,authenticated,service_role;
GRANT EXECUTE ON FUNCTION private.genuine_service_list_items_645(uuid, uuid, uuid, uuid, uuid, integer), public.svc_genuine_list_items_645(uuid, uuid, uuid, uuid, uuid, integer) TO service_role;

CREATE OR REPLACE FUNCTION private.genuine_service_create_line_645(p_business_id uuid, p_actor uuid, p_name text, p_batch text, p_made_on date, p_made_at text, p_best_before date, p_precision text, p_note text, p_placement text, p_threshold integer, p_age boolean)
RETURNS uuid LANGUAGE sql SECURITY DEFINER SET search_path='' AS $$
SELECT private.genuine_create_line_641(p_business_id, p_actor, p_name, p_batch, p_made_on, p_made_at, p_best_before, p_precision, p_note, p_placement, p_threshold, p_age)
$$;
CREATE OR REPLACE FUNCTION public.svc_genuine_create_line_645(p_business_id uuid, p_actor uuid, p_name text, p_batch text, p_made_on date, p_made_at text, p_best_before date, p_precision text, p_note text, p_placement text, p_threshold integer, p_age boolean)
RETURNS uuid LANGUAGE sql SECURITY INVOKER SET search_path='' AS $$
  SELECT private.genuine_service_create_line_645(p_business_id, p_actor, p_name, p_batch, p_made_on, p_made_at, p_best_before, p_precision, p_note, p_placement, p_threshold, p_age)
$$;
ALTER FUNCTION private.genuine_service_create_line_645(uuid, uuid, text, text, date, text, date, text, text, text, integer, boolean) OWNER TO postgres;
ALTER FUNCTION public.svc_genuine_create_line_645(uuid, uuid, text, text, date, text, date, text, text, text, integer, boolean) OWNER TO postgres;
REVOKE ALL ON FUNCTION private.genuine_service_create_line_645(uuid, uuid, text, text, date, text, date, text, text, text, integer, boolean), public.svc_genuine_create_line_645(uuid, uuid, text, text, date, text, date, text, text, text, integer, boolean) FROM PUBLIC,anon,authenticated,service_role;
GRANT EXECUTE ON FUNCTION private.genuine_service_create_line_645(uuid, uuid, text, text, date, text, date, text, text, text, integer, boolean), public.svc_genuine_create_line_645(uuid, uuid, text, text, date, text, date, text, text, text, integer, boolean) TO service_role;

CREATE OR REPLACE FUNCTION private.genuine_service_edit_line_645(p_business_id uuid, p_line_id uuid, p_actor uuid, p_name text, p_batch text, p_made_on date, p_made_at text, p_best_before date, p_precision text, p_note text, p_placement text, p_threshold integer, p_age boolean)
RETURNS boolean LANGUAGE sql SECURITY DEFINER SET search_path='' AS $$
SELECT private.genuine_edit_line_641(p_business_id, p_line_id, p_actor, p_name, p_batch, p_made_on, p_made_at, p_best_before, p_precision, p_note, p_placement, p_threshold, p_age)
$$;
CREATE OR REPLACE FUNCTION public.svc_genuine_edit_line_645(p_business_id uuid, p_line_id uuid, p_actor uuid, p_name text, p_batch text, p_made_on date, p_made_at text, p_best_before date, p_precision text, p_note text, p_placement text, p_threshold integer, p_age boolean)
RETURNS boolean LANGUAGE sql SECURITY INVOKER SET search_path='' AS $$
  SELECT private.genuine_service_edit_line_645(p_business_id, p_line_id, p_actor, p_name, p_batch, p_made_on, p_made_at, p_best_before, p_precision, p_note, p_placement, p_threshold, p_age)
$$;
ALTER FUNCTION private.genuine_service_edit_line_645(uuid, uuid, uuid, text, text, date, text, date, text, text, text, integer, boolean) OWNER TO postgres;
ALTER FUNCTION public.svc_genuine_edit_line_645(uuid, uuid, uuid, text, text, date, text, date, text, text, text, integer, boolean) OWNER TO postgres;
REVOKE ALL ON FUNCTION private.genuine_service_edit_line_645(uuid, uuid, uuid, text, text, date, text, date, text, text, text, integer, boolean), public.svc_genuine_edit_line_645(uuid, uuid, uuid, text, text, date, text, date, text, text, text, integer, boolean) FROM PUBLIC,anon,authenticated,service_role;
GRANT EXECUTE ON FUNCTION private.genuine_service_edit_line_645(uuid, uuid, uuid, text, text, date, text, date, text, text, text, integer, boolean), public.svc_genuine_edit_line_645(uuid, uuid, uuid, text, text, date, text, date, text, text, text, integer, boolean) TO service_role;

CREATE OR REPLACE FUNCTION private.genuine_service_admit_batch_645(p_business_id uuid, p_line_id uuid, p_actor uuid, p_request_id uuid, p_source text, p_reserved_rows integer)
RETURNS jsonb LANGUAGE sql SECURITY DEFINER SET search_path='' AS $$
SELECT private.genuine_admit_batch_641(p_business_id, p_line_id, p_actor, p_request_id, p_source, p_reserved_rows)
$$;
CREATE OR REPLACE FUNCTION public.svc_genuine_admit_batch_645(p_business_id uuid, p_line_id uuid, p_actor uuid, p_request_id uuid, p_source text, p_reserved_rows integer)
RETURNS jsonb LANGUAGE sql SECURITY INVOKER SET search_path='' AS $$
  SELECT private.genuine_service_admit_batch_645(p_business_id, p_line_id, p_actor, p_request_id, p_source, p_reserved_rows)
$$;
ALTER FUNCTION private.genuine_service_admit_batch_645(uuid, uuid, uuid, uuid, text, integer) OWNER TO postgres;
ALTER FUNCTION public.svc_genuine_admit_batch_645(uuid, uuid, uuid, uuid, text, integer) OWNER TO postgres;
REVOKE ALL ON FUNCTION private.genuine_service_admit_batch_645(uuid, uuid, uuid, uuid, text, integer), public.svc_genuine_admit_batch_645(uuid, uuid, uuid, uuid, text, integer) FROM PUBLIC,anon,authenticated,service_role;
GRANT EXECUTE ON FUNCTION private.genuine_service_admit_batch_645(uuid, uuid, uuid, uuid, text, integer), public.svc_genuine_admit_batch_645(uuid, uuid, uuid, uuid, text, integer) TO service_role;

CREATE OR REPLACE FUNCTION private.genuine_service_upload_grant_645(p_business_id uuid, p_line_id uuid, p_batch_id uuid, p_actor uuid)
RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path='' AS $$
DECLARE j public.genuine_batch_jobs%ROWTYPE; v_path text; v_until timestamptz;
BEGIN
  j:=private.genuine_lock_batch_641(p_batch_id);
  v_until:=clock_timestamp()+interval '2 hours 5 minutes';
  IF j.batch_id IS NULL OR j.business_id IS DISTINCT FROM p_business_id OR j.product_line_id IS DISTINCT FROM p_line_id OR
    j.admitted_by IS DISTINCT FROM p_actor OR j.phase<>'awaiting_upload' OR
    NOT COALESCE(private.genuine_job_publishable_641(j),false) OR v_until>j.deadline THEN RETURN NULL; END IF;
  SELECT file_path INTO v_path FROM public.genuine_upload_batches WHERE id=p_batch_id AND source='uploaded';
  IF v_path IS NULL THEN RETURN NULL; END IF;
  UPDATE public.genuine_batch_jobs SET upload_token_valid_until=greatest(upload_token_valid_until,v_until) WHERE batch_id=p_batch_id;
  RETURN jsonb_build_object('object_path',v_path,'token_valid_until',v_until,'deadline',j.deadline);
END;
$$;
CREATE OR REPLACE FUNCTION public.svc_genuine_upload_grant_645(p_business_id uuid, p_line_id uuid, p_batch_id uuid, p_actor uuid)
RETURNS jsonb LANGUAGE sql SECURITY INVOKER SET search_path='' AS $$
  SELECT private.genuine_service_upload_grant_645(p_business_id, p_line_id, p_batch_id, p_actor)
$$;
ALTER FUNCTION private.genuine_service_upload_grant_645(uuid, uuid, uuid, uuid) OWNER TO postgres;
ALTER FUNCTION public.svc_genuine_upload_grant_645(uuid, uuid, uuid, uuid) OWNER TO postgres;
REVOKE ALL ON FUNCTION private.genuine_service_upload_grant_645(uuid, uuid, uuid, uuid), public.svc_genuine_upload_grant_645(uuid, uuid, uuid, uuid) FROM PUBLIC,anon,authenticated,service_role;
GRANT EXECUTE ON FUNCTION private.genuine_service_upload_grant_645(uuid, uuid, uuid, uuid), public.svc_genuine_upload_grant_645(uuid, uuid, uuid, uuid) TO service_role;

CREATE OR REPLACE FUNCTION private.genuine_service_finalize_upload_645(p_business_id uuid, p_line_id uuid, p_batch_id uuid, p_actor uuid, p_bytes bigint, p_digest text, p_object_version text)
RETURNS boolean LANGUAGE plpgsql SECURITY DEFINER SET search_path='' AS $$
DECLARE j public.genuine_batch_jobs%ROWTYPE;
BEGIN
  j:=private.genuine_lock_batch_641(p_batch_id);
  IF j.batch_id IS NULL OR j.business_id IS DISTINCT FROM p_business_id OR j.product_line_id IS DISTINCT FROM p_line_id
    OR j.admitted_by IS DISTINCT FROM p_actor OR j.upload_token_valid_until IS NULL
    OR p_object_version IS NULL OR length(btrim(p_object_version)) NOT BETWEEN 1 AND 200
    OR (j.object_version IS NOT NULL AND j.object_version IS DISTINCT FROM p_object_version) THEN RETURN false; END IF;
  IF NOT private.genuine_finalize_upload_641(p_business_id,p_batch_id,p_actor,p_bytes,p_digest) THEN RETURN false; END IF;
  UPDATE public.genuine_batch_jobs SET object_version=p_object_version WHERE batch_id=p_batch_id;
  RETURN true;
END;
$$;
CREATE OR REPLACE FUNCTION public.svc_genuine_finalize_upload_645(p_business_id uuid, p_line_id uuid, p_batch_id uuid, p_actor uuid, p_bytes bigint, p_digest text, p_object_version text)
RETURNS boolean LANGUAGE sql SECURITY INVOKER SET search_path='' AS $$
  SELECT private.genuine_service_finalize_upload_645(p_business_id, p_line_id, p_batch_id, p_actor, p_bytes, p_digest, p_object_version)
$$;
ALTER FUNCTION private.genuine_service_finalize_upload_645(uuid, uuid, uuid, uuid, bigint, text, text) OWNER TO postgres;
ALTER FUNCTION public.svc_genuine_finalize_upload_645(uuid, uuid, uuid, uuid, bigint, text, text) OWNER TO postgres;
REVOKE ALL ON FUNCTION private.genuine_service_finalize_upload_645(uuid, uuid, uuid, uuid, bigint, text, text), public.svc_genuine_finalize_upload_645(uuid, uuid, uuid, uuid, bigint, text, text) FROM PUBLIC,anon,authenticated,service_role;
GRANT EXECUTE ON FUNCTION private.genuine_service_finalize_upload_645(uuid, uuid, uuid, uuid, bigint, text, text), public.svc_genuine_finalize_upload_645(uuid, uuid, uuid, uuid, bigint, text, text) TO service_role;

CREATE OR REPLACE FUNCTION private.genuine_service_void_line_645(p_business_id uuid, p_line_id uuid, p_actor uuid, p_expected_generation bigint, p_archive boolean)
RETURNS uuid LANGUAGE sql SECURITY DEFINER SET search_path='' AS $$
SELECT private.genuine_void_line_641(p_business_id, p_line_id, p_actor, p_expected_generation, p_archive)
$$;
CREATE OR REPLACE FUNCTION public.svc_genuine_void_line_645(p_business_id uuid, p_line_id uuid, p_actor uuid, p_expected_generation bigint, p_archive boolean)
RETURNS uuid LANGUAGE sql SECURITY INVOKER SET search_path='' AS $$
  SELECT private.genuine_service_void_line_645(p_business_id, p_line_id, p_actor, p_expected_generation, p_archive)
$$;
ALTER FUNCTION private.genuine_service_void_line_645(uuid, uuid, uuid, bigint, boolean) OWNER TO postgres;
ALTER FUNCTION public.svc_genuine_void_line_645(uuid, uuid, uuid, bigint, boolean) OWNER TO postgres;
REVOKE ALL ON FUNCTION private.genuine_service_void_line_645(uuid, uuid, uuid, bigint, boolean), public.svc_genuine_void_line_645(uuid, uuid, uuid, bigint, boolean) FROM PUBLIC,anon,authenticated,service_role;
GRANT EXECUTE ON FUNCTION private.genuine_service_void_line_645(uuid, uuid, uuid, bigint, boolean), public.svc_genuine_void_line_645(uuid, uuid, uuid, bigint, boolean) TO service_role;

CREATE OR REPLACE FUNCTION private.genuine_service_void_batch_645(p_business_id uuid, p_line_id uuid, p_batch_id uuid, p_actor uuid)
RETURNS uuid LANGUAGE sql SECURITY DEFINER SET search_path='' AS $$
SELECT private.genuine_void_batch_641(p_business_id, p_line_id, p_batch_id, p_actor)
$$;
CREATE OR REPLACE FUNCTION public.svc_genuine_void_batch_645(p_business_id uuid, p_line_id uuid, p_batch_id uuid, p_actor uuid)
RETURNS uuid LANGUAGE sql SECURITY INVOKER SET search_path='' AS $$
  SELECT private.genuine_service_void_batch_645(p_business_id, p_line_id, p_batch_id, p_actor)
$$;
ALTER FUNCTION private.genuine_service_void_batch_645(uuid, uuid, uuid, uuid) OWNER TO postgres;
ALTER FUNCTION public.svc_genuine_void_batch_645(uuid, uuid, uuid, uuid) OWNER TO postgres;
REVOKE ALL ON FUNCTION private.genuine_service_void_batch_645(uuid, uuid, uuid, uuid), public.svc_genuine_void_batch_645(uuid, uuid, uuid, uuid) FROM PUBLIC,anon,authenticated,service_role;
GRANT EXECUTE ON FUNCTION private.genuine_service_void_batch_645(uuid, uuid, uuid, uuid), public.svc_genuine_void_batch_645(uuid, uuid, uuid, uuid) TO service_role;

CREATE OR REPLACE FUNCTION private.genuine_service_void_item_645(p_business_id uuid, p_line_id uuid, p_batch_id uuid, p_item_id uuid, p_actor uuid)
RETURNS boolean LANGUAGE sql SECURITY DEFINER SET search_path='' AS $$
SELECT private.genuine_void_item_641(p_business_id, p_line_id, p_batch_id, p_item_id, p_actor)
$$;
CREATE OR REPLACE FUNCTION public.svc_genuine_void_item_645(p_business_id uuid, p_line_id uuid, p_batch_id uuid, p_item_id uuid, p_actor uuid)
RETURNS boolean LANGUAGE sql SECURITY INVOKER SET search_path='' AS $$
  SELECT private.genuine_service_void_item_645(p_business_id, p_line_id, p_batch_id, p_item_id, p_actor)
$$;
ALTER FUNCTION private.genuine_service_void_item_645(uuid, uuid, uuid, uuid, uuid) OWNER TO postgres;
ALTER FUNCTION public.svc_genuine_void_item_645(uuid, uuid, uuid, uuid, uuid) OWNER TO postgres;
REVOKE ALL ON FUNCTION private.genuine_service_void_item_645(uuid, uuid, uuid, uuid, uuid), public.svc_genuine_void_item_645(uuid, uuid, uuid, uuid, uuid) FROM PUBLIC,anon,authenticated,service_role;
GRANT EXECUTE ON FUNCTION private.genuine_service_void_item_645(uuid, uuid, uuid, uuid, uuid), public.svc_genuine_void_item_645(uuid, uuid, uuid, uuid, uuid) TO service_role;

CREATE OR REPLACE FUNCTION private.genuine_service_request_export_645(p_business_id uuid, p_line_id uuid, p_batch_id uuid, p_actor uuid, p_request_id uuid)
RETURNS jsonb LANGUAGE sql SECURITY DEFINER SET search_path='' AS $$
SELECT private.genuine_request_export_641(p_business_id, p_line_id, p_batch_id, p_actor, p_request_id)
$$;
CREATE OR REPLACE FUNCTION public.svc_genuine_request_export_645(p_business_id uuid, p_line_id uuid, p_batch_id uuid, p_actor uuid, p_request_id uuid)
RETURNS jsonb LANGUAGE sql SECURITY INVOKER SET search_path='' AS $$
  SELECT private.genuine_service_request_export_645(p_business_id, p_line_id, p_batch_id, p_actor, p_request_id)
$$;
ALTER FUNCTION private.genuine_service_request_export_645(uuid, uuid, uuid, uuid, uuid) OWNER TO postgres;
ALTER FUNCTION public.svc_genuine_request_export_645(uuid, uuid, uuid, uuid, uuid) OWNER TO postgres;
REVOKE ALL ON FUNCTION private.genuine_service_request_export_645(uuid, uuid, uuid, uuid, uuid), public.svc_genuine_request_export_645(uuid, uuid, uuid, uuid, uuid) FROM PUBLIC,anon,authenticated,service_role;
GRANT EXECUTE ON FUNCTION private.genuine_service_request_export_645(uuid, uuid, uuid, uuid, uuid), public.svc_genuine_request_export_645(uuid, uuid, uuid, uuid, uuid) TO service_role;

CREATE OR REPLACE FUNCTION private.genuine_service_export_status_645(p_business_id uuid, p_line_id uuid, p_export_id uuid, p_actor uuid)
RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path='' AS $$
DECLARE j public.genuine_export_jobs%ROWTYPE;
BEGIN
  j:=private.genuine_lock_export_641(p_export_id);
  IF j.id IS NULL OR j.business_id IS DISTINCT FROM p_business_id OR j.product_line_id IS DISTINCT FROM p_line_id
    OR j.owner_id IS DISTINCT FROM p_actor OR NOT private.genuine_export_owner_641(j) THEN RETURN NULL; END IF;
  RETURN jsonb_build_object('id',j.id,'line_id',j.product_line_id,'batch_id',j.batch_id,'state',j.state,
    'expected_rows',j.expected_rows,'exported_rows',j.exported_rows,'expires_at',j.expires_at,
    'link_available',j.state='complete' AND j.artifact_deleted_at IS NULL AND j.expires_at>clock_timestamp());
END;
$$;
CREATE OR REPLACE FUNCTION public.svc_genuine_export_status_645(p_business_id uuid, p_line_id uuid, p_export_id uuid, p_actor uuid)
RETURNS jsonb LANGUAGE sql SECURITY INVOKER SET search_path='' AS $$
  SELECT private.genuine_service_export_status_645(p_business_id, p_line_id, p_export_id, p_actor)
$$;
ALTER FUNCTION private.genuine_service_export_status_645(uuid, uuid, uuid, uuid) OWNER TO postgres;
ALTER FUNCTION public.svc_genuine_export_status_645(uuid, uuid, uuid, uuid) OWNER TO postgres;
REVOKE ALL ON FUNCTION private.genuine_service_export_status_645(uuid, uuid, uuid, uuid), public.svc_genuine_export_status_645(uuid, uuid, uuid, uuid) FROM PUBLIC,anon,authenticated,service_role;
GRANT EXECUTE ON FUNCTION private.genuine_service_export_status_645(uuid, uuid, uuid, uuid), public.svc_genuine_export_status_645(uuid, uuid, uuid, uuid) TO service_role;

CREATE OR REPLACE FUNCTION private.genuine_service_export_audit_link_645(p_business_id uuid, p_export_id uuid, p_actor uuid, p_expires_at timestamptz)
RETURNS jsonb LANGUAGE sql SECURITY DEFINER SET search_path='' AS $$
SELECT private.genuine_export_audit_link_641(p_business_id, p_export_id, p_actor, p_expires_at)
$$;
CREATE OR REPLACE FUNCTION public.svc_genuine_export_audit_link_645(p_business_id uuid, p_export_id uuid, p_actor uuid, p_expires_at timestamptz)
RETURNS jsonb LANGUAGE sql SECURITY INVOKER SET search_path='' AS $$
  SELECT private.genuine_service_export_audit_link_645(p_business_id, p_export_id, p_actor, p_expires_at)
$$;
ALTER FUNCTION private.genuine_service_export_audit_link_645(uuid, uuid, uuid, timestamptz) OWNER TO postgres;
ALTER FUNCTION public.svc_genuine_export_audit_link_645(uuid, uuid, uuid, timestamptz) OWNER TO postgres;
REVOKE ALL ON FUNCTION private.genuine_service_export_audit_link_645(uuid, uuid, uuid, timestamptz), public.svc_genuine_export_audit_link_645(uuid, uuid, uuid, timestamptz) FROM PUBLIC,anon,authenticated,service_role;
GRANT EXECUTE ON FUNCTION private.genuine_service_export_audit_link_645(uuid, uuid, uuid, timestamptz), public.svc_genuine_export_audit_link_645(uuid, uuid, uuid, timestamptz) TO service_role;

CREATE OR REPLACE FUNCTION private.genuine_service_export_confirm_link_645(p_business_id uuid, p_export_id uuid, p_actor uuid, p_audit_id uuid)
RETURNS boolean LANGUAGE plpgsql SECURITY DEFINER SET search_path='' AS $$
DECLARE j public.genuine_export_jobs%ROWTYPE;
BEGIN
  j:=private.genuine_lock_export_641(p_export_id);
  IF j.id IS NULL OR j.business_id IS DISTINCT FROM p_business_id OR j.owner_id IS DISTINCT FROM p_actor OR
    NOT private.genuine_export_owner_641(j) OR j.state<>'complete' OR j.artifact_deleted_at IS NOT NULL
    OR j.expires_at<=clock_timestamp() THEN RETURN false; END IF;
  RETURN EXISTS(SELECT 1 FROM public.genuine_export_link_audit a WHERE a.id=p_audit_id AND a.business_id=p_business_id
    AND a.export_id=p_export_id AND a.owner_id=p_actor AND a.row_count=j.expected_rows
    AND a.link_expires_at>clock_timestamp() AND a.link_expires_at<=j.expires_at);
END;
$$;
CREATE OR REPLACE FUNCTION public.svc_genuine_export_confirm_link_645(p_business_id uuid, p_export_id uuid, p_actor uuid, p_audit_id uuid)
RETURNS boolean LANGUAGE sql SECURITY INVOKER SET search_path='' AS $$
  SELECT private.genuine_service_export_confirm_link_645(p_business_id, p_export_id, p_actor, p_audit_id)
$$;
ALTER FUNCTION private.genuine_service_export_confirm_link_645(uuid, uuid, uuid, uuid) OWNER TO postgres;
ALTER FUNCTION public.svc_genuine_export_confirm_link_645(uuid, uuid, uuid, uuid) OWNER TO postgres;
REVOKE ALL ON FUNCTION private.genuine_service_export_confirm_link_645(uuid, uuid, uuid, uuid), public.svc_genuine_export_confirm_link_645(uuid, uuid, uuid, uuid) FROM PUBLIC,anon,authenticated,service_role;
GRANT EXECUTE ON FUNCTION private.genuine_service_export_confirm_link_645(uuid, uuid, uuid, uuid), public.svc_genuine_export_confirm_link_645(uuid, uuid, uuid, uuid) TO service_role;

-- Owner-only nonce helper uses the same trusted extension search path as M641.
-- Every service-facing definer retains an empty search path.
CREATE OR REPLACE FUNCTION private.genuine_lease_nonce_645()
RETURNS uuid LANGUAGE sql SECURITY INVOKER SET search_path=pg_catalog, extensions AS $$
  SELECT pg_catalog.gen_random_uuid()
$$;
ALTER FUNCTION private.genuine_lease_nonce_645() OWNER TO postgres;
REVOKE ALL ON FUNCTION private.genuine_lease_nonce_645() FROM PUBLIC,anon,authenticated,service_role;

CREATE OR REPLACE FUNCTION private.genuine_service_worker_claim_batch_645()
RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path='' AS $$
DECLARE j public.genuine_batch_jobs%ROWTYPE;
BEGIN
  PERFORM private.genuine_rc_641();
  SELECT x.* INTO j FROM public.genuine_batch_jobs x
    WHERE (x.phase IN ('validating','inserting','completed_cleanup','failed_cleanup')
       OR (x.phase='awaiting_upload' AND x.deadline<=clock_timestamp()))
      AND (x.cleanup_deferred_until IS NULL OR x.cleanup_deferred_until<=clock_timestamp())
      AND (x.lease_token IS NULL OR x.lease_until<=clock_timestamp())
      AND NOT EXISTS(SELECT 1 FROM public.genuine_batch_jobs y WHERE y.business_id=x.business_id AND y.batch_id<>x.batch_id AND y.lease_token IS NOT NULL)
    ORDER BY x.created_at,x.batch_id FOR UPDATE OF x SKIP LOCKED LIMIT 1;
  IF NOT FOUND THEN RETURN NULL; END IF;
  BEGIN
    UPDATE public.genuine_batch_jobs SET lease_token=private.genuine_lease_nonce_645(),lease_until=clock_timestamp()+interval '2 minutes',
      cleanup_deferred_until=NULL WHERE batch_id=j.batch_id RETURNING * INTO j;
  EXCEPTION WHEN unique_violation THEN RETURN NULL;
  END;
  RETURN jsonb_build_object('batch_id',j.batch_id,'lease_token',j.lease_token,'lease_until',j.lease_until);
END;
$$;
CREATE OR REPLACE FUNCTION public.svc_genuine_worker_claim_batch_645()
RETURNS jsonb LANGUAGE sql SECURITY INVOKER SET search_path='' AS $$
  SELECT private.genuine_service_worker_claim_batch_645()
$$;
ALTER FUNCTION private.genuine_service_worker_claim_batch_645() OWNER TO postgres;
ALTER FUNCTION public.svc_genuine_worker_claim_batch_645() OWNER TO postgres;
REVOKE ALL ON FUNCTION private.genuine_service_worker_claim_batch_645(), public.svc_genuine_worker_claim_batch_645() FROM PUBLIC,anon,authenticated,service_role;
GRANT EXECUTE ON FUNCTION private.genuine_service_worker_claim_batch_645(), public.svc_genuine_worker_claim_batch_645() TO service_role;

CREATE OR REPLACE FUNCTION private.genuine_service_worker_batch_context_645(p_batch_id uuid, p_token uuid)
RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path='' AS $$
DECLARE j public.genuine_batch_jobs%ROWTYPE; b public.genuine_upload_batches%ROWTYPE;
BEGIN
  j:=private.genuine_lock_batch_641(p_batch_id);
  IF NOT COALESCE(private.genuine_job_current_641(j,p_token),false) THEN RETURN NULL; END IF;
  SELECT * INTO b FROM public.genuine_upload_batches WHERE id=p_batch_id;
  RETURN jsonb_build_object('business_id',j.business_id,'batch_id',j.batch_id,'line_id',j.product_line_id,'phase',j.phase,
    'source',b.source,'source_path',CASE WHEN j.phase IN ('completed_cleanup','failed_cleanup') OR
      COALESCE(private.genuine_job_publishable_641(j),false) THEN b.file_path END,
    'object_bytes',j.object_bytes,'object_digest',j.object_digest,'object_version',j.object_version,'reserved_rows',j.reserved_rows,
    'validation_cursor',j.validation_cursor,'validation_byte',j.validation_byte,'insertion_cursor',j.insertion_cursor,
    'insertion_byte',j.insertion_byte,'total_rows',b.total_rows,'deadline',j.deadline,
    'publishable',COALESCE(private.genuine_job_publishable_641(j),false),
    'may_delete_upload',j.phase IN ('completed_cleanup','failed_cleanup') AND (j.upload_token_valid_until IS NULL OR j.upload_token_valid_until<=clock_timestamp()),
    'upload_token_valid_until',j.upload_token_valid_until);
END;
$$;
CREATE OR REPLACE FUNCTION public.svc_genuine_worker_batch_context_645(p_batch_id uuid, p_token uuid)
RETURNS jsonb LANGUAGE sql SECURITY INVOKER SET search_path='' AS $$
  SELECT private.genuine_service_worker_batch_context_645(p_batch_id, p_token)
$$;
ALTER FUNCTION private.genuine_service_worker_batch_context_645(uuid, uuid) OWNER TO postgres;
ALTER FUNCTION public.svc_genuine_worker_batch_context_645(uuid, uuid) OWNER TO postgres;
REVOKE ALL ON FUNCTION private.genuine_service_worker_batch_context_645(uuid, uuid), public.svc_genuine_worker_batch_context_645(uuid, uuid) FROM PUBLIC,anon,authenticated,service_role;
GRANT EXECUTE ON FUNCTION private.genuine_service_worker_batch_context_645(uuid, uuid), public.svc_genuine_worker_batch_context_645(uuid, uuid) TO service_role;

CREATE OR REPLACE FUNCTION private.genuine_service_worker_validate_chunk_645(p_batch_id uuid, p_token uuid, p_expected_cursor integer, p_expected_byte bigint, p_next_byte bigint, p_rows jsonb)
RETURNS boolean LANGUAGE sql SECURITY DEFINER SET search_path='' AS $$
SELECT private.genuine_validate_chunk_641(p_batch_id, p_token, p_expected_cursor, p_expected_byte, p_next_byte, p_rows)
$$;
CREATE OR REPLACE FUNCTION public.svc_genuine_worker_validate_chunk_645(p_batch_id uuid, p_token uuid, p_expected_cursor integer, p_expected_byte bigint, p_next_byte bigint, p_rows jsonb)
RETURNS boolean LANGUAGE sql SECURITY INVOKER SET search_path='' AS $$
  SELECT private.genuine_service_worker_validate_chunk_645(p_batch_id, p_token, p_expected_cursor, p_expected_byte, p_next_byte, p_rows)
$$;
ALTER FUNCTION private.genuine_service_worker_validate_chunk_645(uuid, uuid, integer, bigint, bigint, jsonb) OWNER TO postgres;
ALTER FUNCTION public.svc_genuine_worker_validate_chunk_645(uuid, uuid, integer, bigint, bigint, jsonb) OWNER TO postgres;
REVOKE ALL ON FUNCTION private.genuine_service_worker_validate_chunk_645(uuid, uuid, integer, bigint, bigint, jsonb), public.svc_genuine_worker_validate_chunk_645(uuid, uuid, integer, bigint, bigint, jsonb) FROM PUBLIC,anon,authenticated,service_role;
GRANT EXECUTE ON FUNCTION private.genuine_service_worker_validate_chunk_645(uuid, uuid, integer, bigint, bigint, jsonb), public.svc_genuine_worker_validate_chunk_645(uuid, uuid, integer, bigint, bigint, jsonb) TO service_role;

CREATE OR REPLACE FUNCTION private.genuine_service_worker_finish_validation_645(p_batch_id uuid, p_token uuid, p_digest text)
RETURNS boolean LANGUAGE sql SECURITY DEFINER SET search_path='' AS $$
SELECT private.genuine_finish_validation_641(p_batch_id, p_token, p_digest)
$$;
CREATE OR REPLACE FUNCTION public.svc_genuine_worker_finish_validation_645(p_batch_id uuid, p_token uuid, p_digest text)
RETURNS boolean LANGUAGE sql SECURITY INVOKER SET search_path='' AS $$
  SELECT private.genuine_service_worker_finish_validation_645(p_batch_id, p_token, p_digest)
$$;
ALTER FUNCTION private.genuine_service_worker_finish_validation_645(uuid, uuid, text) OWNER TO postgres;
ALTER FUNCTION public.svc_genuine_worker_finish_validation_645(uuid, uuid, text) OWNER TO postgres;
REVOKE ALL ON FUNCTION private.genuine_service_worker_finish_validation_645(uuid, uuid, text), public.svc_genuine_worker_finish_validation_645(uuid, uuid, text) FROM PUBLIC,anon,authenticated,service_role;
GRANT EXECUTE ON FUNCTION private.genuine_service_worker_finish_validation_645(uuid, uuid, text), public.svc_genuine_worker_finish_validation_645(uuid, uuid, text) TO service_role;

CREATE OR REPLACE FUNCTION private.genuine_service_worker_insert_chunk_645(p_batch_id uuid, p_token uuid, p_expected_cursor integer, p_expected_byte bigint, p_next_byte bigint, p_rows jsonb)
RETURNS boolean LANGUAGE plpgsql SECURITY DEFINER SET search_path='' AS $$
BEGIN
  IF jsonb_typeof(p_rows) IS DISTINCT FROM 'array' THEN RETURN false; END IF;
  IF EXISTS(SELECT 1 FROM jsonb_array_elements(p_rows) x(v)
    WHERE COALESCE(v->>'encrypted_code','') !~ '^[0-9a-f]{24}:[0-9a-f]{32}:([0-9a-f]{2}){10,24}$') THEN RETURN false; END IF;
  RETURN private.genuine_insert_chunk_641(p_batch_id,p_token,p_expected_cursor,p_expected_byte,p_next_byte,p_rows);
END;
$$;
CREATE OR REPLACE FUNCTION public.svc_genuine_worker_insert_chunk_645(p_batch_id uuid, p_token uuid, p_expected_cursor integer, p_expected_byte bigint, p_next_byte bigint, p_rows jsonb)
RETURNS boolean LANGUAGE sql SECURITY INVOKER SET search_path='' AS $$
  SELECT private.genuine_service_worker_insert_chunk_645(p_batch_id, p_token, p_expected_cursor, p_expected_byte, p_next_byte, p_rows)
$$;
ALTER FUNCTION private.genuine_service_worker_insert_chunk_645(uuid, uuid, integer, bigint, bigint, jsonb) OWNER TO postgres;
ALTER FUNCTION public.svc_genuine_worker_insert_chunk_645(uuid, uuid, integer, bigint, bigint, jsonb) OWNER TO postgres;
REVOKE ALL ON FUNCTION private.genuine_service_worker_insert_chunk_645(uuid, uuid, integer, bigint, bigint, jsonb), public.svc_genuine_worker_insert_chunk_645(uuid, uuid, integer, bigint, bigint, jsonb) FROM PUBLIC,anon,authenticated,service_role;
GRANT EXECUTE ON FUNCTION private.genuine_service_worker_insert_chunk_645(uuid, uuid, integer, bigint, bigint, jsonb), public.svc_genuine_worker_insert_chunk_645(uuid, uuid, integer, bigint, bigint, jsonb) TO service_role;

CREATE OR REPLACE FUNCTION private.genuine_service_worker_complete_batch_645(p_batch_id uuid, p_token uuid, p_digest text)
RETURNS boolean LANGUAGE sql SECURITY DEFINER SET search_path='' AS $$
SELECT private.genuine_complete_batch_641(p_batch_id, p_token, p_digest)
$$;
CREATE OR REPLACE FUNCTION public.svc_genuine_worker_complete_batch_645(p_batch_id uuid, p_token uuid, p_digest text)
RETURNS boolean LANGUAGE sql SECURITY INVOKER SET search_path='' AS $$
  SELECT private.genuine_service_worker_complete_batch_645(p_batch_id, p_token, p_digest)
$$;
ALTER FUNCTION private.genuine_service_worker_complete_batch_645(uuid, uuid, text) OWNER TO postgres;
ALTER FUNCTION public.svc_genuine_worker_complete_batch_645(uuid, uuid, text) OWNER TO postgres;
REVOKE ALL ON FUNCTION private.genuine_service_worker_complete_batch_645(uuid, uuid, text), public.svc_genuine_worker_complete_batch_645(uuid, uuid, text) FROM PUBLIC,anon,authenticated,service_role;
GRANT EXECUTE ON FUNCTION private.genuine_service_worker_complete_batch_645(uuid, uuid, text), public.svc_genuine_worker_complete_batch_645(uuid, uuid, text) TO service_role;

CREATE OR REPLACE FUNCTION private.genuine_service_worker_fail_batch_645(p_batch_id uuid, p_token uuid, p_reason text, p_error_count integer, p_errors jsonb)
RETURNS boolean LANGUAGE sql SECURITY DEFINER SET search_path='' AS $$
SELECT private.genuine_fail_batch_641(p_batch_id, p_token, p_reason, p_error_count, p_errors)
$$;
CREATE OR REPLACE FUNCTION public.svc_genuine_worker_fail_batch_645(p_batch_id uuid, p_token uuid, p_reason text, p_error_count integer, p_errors jsonb)
RETURNS boolean LANGUAGE sql SECURITY INVOKER SET search_path='' AS $$
  SELECT private.genuine_service_worker_fail_batch_645(p_batch_id, p_token, p_reason, p_error_count, p_errors)
$$;
ALTER FUNCTION private.genuine_service_worker_fail_batch_645(uuid, uuid, text, integer, jsonb) OWNER TO postgres;
ALTER FUNCTION public.svc_genuine_worker_fail_batch_645(uuid, uuid, text, integer, jsonb) OWNER TO postgres;
REVOKE ALL ON FUNCTION private.genuine_service_worker_fail_batch_645(uuid, uuid, text, integer, jsonb), public.svc_genuine_worker_fail_batch_645(uuid, uuid, text, integer, jsonb) FROM PUBLIC,anon,authenticated,service_role;
GRANT EXECUTE ON FUNCTION private.genuine_service_worker_fail_batch_645(uuid, uuid, text, integer, jsonb), public.svc_genuine_worker_fail_batch_645(uuid, uuid, text, integer, jsonb) TO service_role;

CREATE OR REPLACE FUNCTION private.genuine_service_worker_cleanup_batch_645(p_batch_id uuid, p_token uuid, p_object_deleted boolean)
RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path='' AS $$
DECLARE j public.genuine_batch_jobs%ROWTYPE; answer jsonb;
BEGIN
  j:=private.genuine_lock_batch_641(p_batch_id);
  IF NOT COALESCE(private.genuine_job_current_641(j,p_token),false) THEN RETURN jsonb_build_object('error','stale_cleanup'); END IF;
  IF p_object_deleted IS TRUE AND j.upload_token_valid_until>clock_timestamp() THEN
    RETURN jsonb_build_object('error','upload_token_live'); END IF;
  answer:=private.genuine_cleanup_batch_641(p_batch_id,p_token,p_object_deleted);
  IF answer->>'storage_cleanup_pending'='true' AND j.upload_token_valid_until>clock_timestamp() THEN
    UPDATE public.genuine_batch_jobs SET cleanup_deferred_until=j.upload_token_valid_until,lease_token=NULL,lease_until=NULL WHERE batch_id=p_batch_id;
    RETURN answer||jsonb_build_object('deferred_until',j.upload_token_valid_until);
  END IF;
  RETURN answer;
END;
$$;
CREATE OR REPLACE FUNCTION public.svc_genuine_worker_cleanup_batch_645(p_batch_id uuid, p_token uuid, p_object_deleted boolean)
RETURNS jsonb LANGUAGE sql SECURITY INVOKER SET search_path='' AS $$
  SELECT private.genuine_service_worker_cleanup_batch_645(p_batch_id, p_token, p_object_deleted)
$$;
ALTER FUNCTION private.genuine_service_worker_cleanup_batch_645(uuid, uuid, boolean) OWNER TO postgres;
ALTER FUNCTION public.svc_genuine_worker_cleanup_batch_645(uuid, uuid, boolean) OWNER TO postgres;
REVOKE ALL ON FUNCTION private.genuine_service_worker_cleanup_batch_645(uuid, uuid, boolean), public.svc_genuine_worker_cleanup_batch_645(uuid, uuid, boolean) FROM PUBLIC,anon,authenticated,service_role;
GRANT EXECUTE ON FUNCTION private.genuine_service_worker_cleanup_batch_645(uuid, uuid, boolean), public.svc_genuine_worker_cleanup_batch_645(uuid, uuid, boolean) TO service_role;

CREATE OR REPLACE FUNCTION private.genuine_service_worker_claim_void_645()
RETURNS jsonb LANGUAGE sql SECURITY DEFINER SET search_path='' AS $$
SELECT private.genuine_claim_void_641()
$$;
CREATE OR REPLACE FUNCTION public.svc_genuine_worker_claim_void_645()
RETURNS jsonb LANGUAGE sql SECURITY INVOKER SET search_path='' AS $$
  SELECT private.genuine_service_worker_claim_void_645()
$$;
ALTER FUNCTION private.genuine_service_worker_claim_void_645() OWNER TO postgres;
ALTER FUNCTION public.svc_genuine_worker_claim_void_645() OWNER TO postgres;
REVOKE ALL ON FUNCTION private.genuine_service_worker_claim_void_645(), public.svc_genuine_worker_claim_void_645() FROM PUBLIC,anon,authenticated,service_role;
GRANT EXECUTE ON FUNCTION private.genuine_service_worker_claim_void_645(), public.svc_genuine_worker_claim_void_645() TO service_role;

CREATE OR REPLACE FUNCTION private.genuine_service_worker_void_chunk_645(p_job_id uuid, p_token uuid, p_expected_cursor uuid)
RETURNS jsonb LANGUAGE sql SECURITY DEFINER SET search_path='' AS $$
SELECT private.genuine_void_chunk_641(p_job_id, p_token, p_expected_cursor)
$$;
CREATE OR REPLACE FUNCTION public.svc_genuine_worker_void_chunk_645(p_job_id uuid, p_token uuid, p_expected_cursor uuid)
RETURNS jsonb LANGUAGE sql SECURITY INVOKER SET search_path='' AS $$
  SELECT private.genuine_service_worker_void_chunk_645(p_job_id, p_token, p_expected_cursor)
$$;
ALTER FUNCTION private.genuine_service_worker_void_chunk_645(uuid, uuid, uuid) OWNER TO postgres;
ALTER FUNCTION public.svc_genuine_worker_void_chunk_645(uuid, uuid, uuid) OWNER TO postgres;
REVOKE ALL ON FUNCTION private.genuine_service_worker_void_chunk_645(uuid, uuid, uuid), public.svc_genuine_worker_void_chunk_645(uuid, uuid, uuid) FROM PUBLIC,anon,authenticated,service_role;
GRANT EXECUTE ON FUNCTION private.genuine_service_worker_void_chunk_645(uuid, uuid, uuid), public.svc_genuine_worker_void_chunk_645(uuid, uuid, uuid) TO service_role;

CREATE OR REPLACE FUNCTION private.genuine_service_worker_claim_export_645()
RETURNS jsonb LANGUAGE sql SECURITY DEFINER SET search_path='' AS $$
SELECT private.genuine_claim_export_641()
$$;
CREATE OR REPLACE FUNCTION public.svc_genuine_worker_claim_export_645()
RETURNS jsonb LANGUAGE sql SECURITY INVOKER SET search_path='' AS $$
  SELECT private.genuine_service_worker_claim_export_645()
$$;
ALTER FUNCTION private.genuine_service_worker_claim_export_645() OWNER TO postgres;
ALTER FUNCTION public.svc_genuine_worker_claim_export_645() OWNER TO postgres;
REVOKE ALL ON FUNCTION private.genuine_service_worker_claim_export_645(), public.svc_genuine_worker_claim_export_645() FROM PUBLIC,anon,authenticated,service_role;
GRANT EXECUTE ON FUNCTION private.genuine_service_worker_claim_export_645(), public.svc_genuine_worker_claim_export_645() TO service_role;

CREATE OR REPLACE FUNCTION private.genuine_service_worker_export_page_645(p_export_id uuid, p_token uuid, p_expected_cursor uuid)
RETURNS jsonb LANGUAGE sql SECURITY DEFINER SET search_path='' AS $$
SELECT private.genuine_export_page_641(p_export_id, p_token, p_expected_cursor)
$$;
CREATE OR REPLACE FUNCTION public.svc_genuine_worker_export_page_645(p_export_id uuid, p_token uuid, p_expected_cursor uuid)
RETURNS jsonb LANGUAGE sql SECURITY INVOKER SET search_path='' AS $$
  SELECT private.genuine_service_worker_export_page_645(p_export_id, p_token, p_expected_cursor)
$$;
ALTER FUNCTION private.genuine_service_worker_export_page_645(uuid, uuid, uuid) OWNER TO postgres;
ALTER FUNCTION public.svc_genuine_worker_export_page_645(uuid, uuid, uuid) OWNER TO postgres;
REVOKE ALL ON FUNCTION private.genuine_service_worker_export_page_645(uuid, uuid, uuid), public.svc_genuine_worker_export_page_645(uuid, uuid, uuid) FROM PUBLIC,anon,authenticated,service_role;
GRANT EXECUTE ON FUNCTION private.genuine_service_worker_export_page_645(uuid, uuid, uuid), public.svc_genuine_worker_export_page_645(uuid, uuid, uuid) TO service_role;

CREATE OR REPLACE FUNCTION private.genuine_service_worker_export_commit_part_645(p_export_id uuid, p_token uuid, p_expected_cursor uuid, p_end_cursor uuid, p_count integer, p_digest text, p_bytes bigint)
RETURNS boolean LANGUAGE sql SECURITY DEFINER SET search_path='' AS $$
SELECT private.genuine_export_commit_part_641(p_export_id, p_token, p_expected_cursor, p_end_cursor, p_count, p_digest, p_bytes)
$$;
CREATE OR REPLACE FUNCTION public.svc_genuine_worker_export_commit_part_645(p_export_id uuid, p_token uuid, p_expected_cursor uuid, p_end_cursor uuid, p_count integer, p_digest text, p_bytes bigint)
RETURNS boolean LANGUAGE sql SECURITY INVOKER SET search_path='' AS $$
  SELECT private.genuine_service_worker_export_commit_part_645(p_export_id, p_token, p_expected_cursor, p_end_cursor, p_count, p_digest, p_bytes)
$$;
ALTER FUNCTION private.genuine_service_worker_export_commit_part_645(uuid, uuid, uuid, uuid, integer, text, bigint) OWNER TO postgres;
ALTER FUNCTION public.svc_genuine_worker_export_commit_part_645(uuid, uuid, uuid, uuid, integer, text, bigint) OWNER TO postgres;
REVOKE ALL ON FUNCTION private.genuine_service_worker_export_commit_part_645(uuid, uuid, uuid, uuid, integer, text, bigint), public.svc_genuine_worker_export_commit_part_645(uuid, uuid, uuid, uuid, integer, text, bigint) FROM PUBLIC,anon,authenticated,service_role;
GRANT EXECUTE ON FUNCTION private.genuine_service_worker_export_commit_part_645(uuid, uuid, uuid, uuid, integer, text, bigint), public.svc_genuine_worker_export_commit_part_645(uuid, uuid, uuid, uuid, integer, text, bigint) TO service_role;

CREATE OR REPLACE FUNCTION private.genuine_service_worker_export_parts_645(p_export_id uuid, p_token uuid, p_after integer, p_limit integer)
RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path='' AS $$
DECLARE j public.genuine_export_jobs%ROWTYPE;
BEGIN
  j:=private.genuine_lock_export_641(p_export_id);
  IF j.id IS NULL OR p_token IS NULL OR j.lease_token IS DISTINCT FROM p_token OR j.lease_until<=clock_timestamp()
    OR p_after IS NULL OR p_after<0 OR p_limit IS NULL OR p_limit NOT BETWEEN 1 AND 1000
    OR (j.state='queued' AND (NOT private.genuine_export_owner_641(j) OR j.expires_at<=clock_timestamp()))
    OR j.state NOT IN ('queued','complete','failed') THEN RETURN NULL; END IF;
  RETURN (SELECT COALESCE(jsonb_agg(to_jsonb(x) ORDER BY x.part_number),'[]'::jsonb) FROM (
    SELECT part_number,end_cursor,row_count,object_digest,object_bytes,deleted_at FROM public.genuine_export_parts
    WHERE business_id=j.business_id AND export_id=j.id AND part_number>p_after ORDER BY part_number LIMIT p_limit
  ) x);
END;
$$;
CREATE OR REPLACE FUNCTION public.svc_genuine_worker_export_parts_645(p_export_id uuid, p_token uuid, p_after integer, p_limit integer)
RETURNS jsonb LANGUAGE sql SECURITY INVOKER SET search_path='' AS $$
  SELECT private.genuine_service_worker_export_parts_645(p_export_id, p_token, p_after, p_limit)
$$;
ALTER FUNCTION private.genuine_service_worker_export_parts_645(uuid, uuid, integer, integer) OWNER TO postgres;
ALTER FUNCTION public.svc_genuine_worker_export_parts_645(uuid, uuid, integer, integer) OWNER TO postgres;
REVOKE ALL ON FUNCTION private.genuine_service_worker_export_parts_645(uuid, uuid, integer, integer), public.svc_genuine_worker_export_parts_645(uuid, uuid, integer, integer) FROM PUBLIC,anon,authenticated,service_role;
GRANT EXECUTE ON FUNCTION private.genuine_service_worker_export_parts_645(uuid, uuid, integer, integer), public.svc_genuine_worker_export_parts_645(uuid, uuid, integer, integer) TO service_role;

CREATE OR REPLACE FUNCTION private.genuine_service_worker_export_complete_645(p_export_id uuid, p_token uuid, p_digest text, p_bytes bigint)
RETURNS boolean LANGUAGE sql SECURITY DEFINER SET search_path='' AS $$
SELECT private.genuine_export_complete_641(p_export_id, p_token, p_digest, p_bytes)
$$;
CREATE OR REPLACE FUNCTION public.svc_genuine_worker_export_complete_645(p_export_id uuid, p_token uuid, p_digest text, p_bytes bigint)
RETURNS boolean LANGUAGE sql SECURITY INVOKER SET search_path='' AS $$
  SELECT private.genuine_service_worker_export_complete_645(p_export_id, p_token, p_digest, p_bytes)
$$;
ALTER FUNCTION private.genuine_service_worker_export_complete_645(uuid, uuid, text, bigint) OWNER TO postgres;
ALTER FUNCTION public.svc_genuine_worker_export_complete_645(uuid, uuid, text, bigint) OWNER TO postgres;
REVOKE ALL ON FUNCTION private.genuine_service_worker_export_complete_645(uuid, uuid, text, bigint), public.svc_genuine_worker_export_complete_645(uuid, uuid, text, bigint) FROM PUBLIC,anon,authenticated,service_role;
GRANT EXECUTE ON FUNCTION private.genuine_service_worker_export_complete_645(uuid, uuid, text, bigint), public.svc_genuine_worker_export_complete_645(uuid, uuid, text, bigint) TO service_role;

CREATE OR REPLACE FUNCTION private.genuine_service_worker_export_fail_645(p_export_id uuid, p_token uuid)
RETURNS boolean LANGUAGE sql SECURITY DEFINER SET search_path='' AS $$
SELECT private.genuine_export_fail_641(p_export_id, p_token)
$$;
CREATE OR REPLACE FUNCTION public.svc_genuine_worker_export_fail_645(p_export_id uuid, p_token uuid)
RETURNS boolean LANGUAGE sql SECURITY INVOKER SET search_path='' AS $$
  SELECT private.genuine_service_worker_export_fail_645(p_export_id, p_token)
$$;
ALTER FUNCTION private.genuine_service_worker_export_fail_645(uuid, uuid) OWNER TO postgres;
ALTER FUNCTION public.svc_genuine_worker_export_fail_645(uuid, uuid) OWNER TO postgres;
REVOKE ALL ON FUNCTION private.genuine_service_worker_export_fail_645(uuid, uuid), public.svc_genuine_worker_export_fail_645(uuid, uuid) FROM PUBLIC,anon,authenticated,service_role;
GRANT EXECUTE ON FUNCTION private.genuine_service_worker_export_fail_645(uuid, uuid), public.svc_genuine_worker_export_fail_645(uuid, uuid) TO service_role;

CREATE OR REPLACE FUNCTION private.genuine_service_worker_export_cleanup_645(p_export_id uuid, p_token uuid, p_part integer, p_artifact_deleted boolean)
RETURNS boolean LANGUAGE sql SECURITY DEFINER SET search_path='' AS $$
SELECT private.genuine_export_cleanup_641(p_export_id, p_token, p_part, p_artifact_deleted)
$$;
CREATE OR REPLACE FUNCTION public.svc_genuine_worker_export_cleanup_645(p_export_id uuid, p_token uuid, p_part integer, p_artifact_deleted boolean)
RETURNS boolean LANGUAGE sql SECURITY INVOKER SET search_path='' AS $$
  SELECT private.genuine_service_worker_export_cleanup_645(p_export_id, p_token, p_part, p_artifact_deleted)
$$;
ALTER FUNCTION private.genuine_service_worker_export_cleanup_645(uuid, uuid, integer, boolean) OWNER TO postgres;
ALTER FUNCTION public.svc_genuine_worker_export_cleanup_645(uuid, uuid, integer, boolean) OWNER TO postgres;
REVOKE ALL ON FUNCTION private.genuine_service_worker_export_cleanup_645(uuid, uuid, integer, boolean), public.svc_genuine_worker_export_cleanup_645(uuid, uuid, integer, boolean) FROM PUBLIC,anon,authenticated,service_role;
GRANT EXECUTE ON FUNCTION private.genuine_service_worker_export_cleanup_645(uuid, uuid, integer, boolean), public.svc_genuine_worker_export_cleanup_645(uuid, uuid, integer, boolean) TO service_role;

DO $verify$
DECLARE f record; n integer:=0;
BEGIN
  FOR f IN SELECT p.oid,p.prosecdef,p.proowner,p.proconfig,s.nspname FROM pg_proc p JOIN pg_namespace s ON s.oid=p.pronamespace
       WHERE (s.nspname='public' AND p.proname LIKE 'svc_genuine_%_645')
          OR (s.nspname='private' AND p.proname LIKE 'genuine_service_%_645') LOOP
    n:=n+1;
    IF f.proowner<>'postgres'::regrole OR f.prosecdef IS DISTINCT FROM (f.nspname='private')
      OR f.proconfig IS DISTINCT FROM ARRAY['search_path=""'] OR has_function_privilege('anon',f.oid,'EXECUTE')
      OR has_function_privilege('authenticated',f.oid,'EXECUTE') OR NOT has_function_privilege('service_role',f.oid,'EXECUTE')
      OR EXISTS(SELECT 1 FROM aclexplode(COALESCE((SELECT proacl FROM pg_proc WHERE oid=f.oid),acldefault('f',f.proowner))) a
        WHERE a.grantee NOT IN (f.proowner,'service_role'::regrole) OR a.is_grantable) THEN
      RAISE EXCEPTION 'M645 unexpected facade authority: %',f.oid::regprocedure;
    END IF;
  END LOOP;
  IF NOT EXISTS(SELECT 1 FROM pg_class WHERE oid='private.genuine_service_activation_645'::regclass AND relrowsecurity AND relowner='postgres'::regrole)
    OR has_table_privilege('service_role','private.genuine_service_activation_645','SELECT,INSERT,UPDATE,DELETE,TRUNCATE,REFERENCES,TRIGGER')
    OR has_table_privilege('authenticated','private.genuine_service_activation_645','SELECT,INSERT,UPDATE,DELETE,TRUNCATE,REFERENCES,TRIGGER')
    OR has_table_privilege('anon','private.genuine_service_activation_645','SELECT,INSERT,UPDATE,DELETE,TRUNCATE,REFERENCES,TRIGGER')
    OR has_function_privilege('service_role','private.genuine_record_activation_645()','EXECUTE')
    OR has_function_privilege('authenticated','private.genuine_record_activation_645()','EXECUTE')
    OR has_function_privilege('anon','private.genuine_record_activation_645()','EXECUTE') THEN
    RAISE EXCEPTION 'M645 unexpected activation marker authority';
  END IF;
  IF NOT EXISTS(SELECT 1 FROM pg_proc WHERE oid='private.genuine_lease_nonce_645()'::regprocedure
    AND proowner='postgres'::regrole AND NOT prosecdef AND proconfig=ARRAY['search_path=pg_catalog, extensions'])
    OR has_function_privilege('service_role','private.genuine_lease_nonce_645()','EXECUTE')
    OR has_function_privilege('authenticated','private.genuine_lease_nonce_645()','EXECUTE')
    OR has_function_privilege('anon','private.genuine_lease_nonce_645()','EXECUTE')
    OR has_schema_privilege('service_role','extensions','CREATE')
    OR has_schema_privilege('authenticated','extensions','CREATE') OR has_schema_privilege('anon','extensions','CREATE')
    OR EXISTS(SELECT 1 FROM pg_namespace n,LATERAL aclexplode(COALESCE(n.nspacl,acldefault('n',n.nspowner))) a
      WHERE n.nspname='extensions' AND a.grantee=0 AND a.privilege_type='CREATE') THEN
    RAISE EXCEPTION 'M645 unexpected nonce helper authority';
  END IF;
  IF EXISTS(SELECT 1 FROM unnest(ARRAY['public.genuine_product_lines','public.genuine_upload_batches','public.genuine_item_codes']) t(name)
    WHERE has_table_privilege('service_role',t.name,'SELECT,INSERT,UPDATE,DELETE,TRUNCATE,REFERENCES,TRIGGER')
       OR has_table_privilege('anon',t.name,'SELECT,INSERT,UPDATE,DELETE,TRUNCATE,REFERENCES,TRIGGER')
       OR has_table_privilege('authenticated',t.name,'SELECT,INSERT,UPDATE,DELETE,TRUNCATE,REFERENCES,TRIGGER')) THEN
    RAISE EXCEPTION 'M645 unexpected direct inventory authority';
  END IF;
  IF n<>66 OR EXISTS(SELECT 1 FROM pg_proc p JOIN pg_namespace s ON s.oid=p.pronamespace WHERE s.nspname='private'
    AND p.proname LIKE 'genuine_%_641' AND has_function_privilege('service_role',p.oid,'EXECUTE')) THEN
    RAISE EXCEPTION 'M645 facade inventory or predecessor authority differs';
  END IF;
END $verify$;
COMMIT;
