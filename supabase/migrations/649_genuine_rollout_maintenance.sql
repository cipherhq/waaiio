-- M649: atomic global Verify rollout fence with maintenance-only claims.
-- Default off. No activation, service setter, provider access or broader settings.
BEGIN;
SET LOCAL lock_timeout='5s';
DO $preflight$
BEGIN
  IF to_regprocedure('private.genuine_discard_unused_648()') IS NULL THEN RAISE EXCEPTION 'M649 requires M648'; END IF;
  IF NOT private.genuine_discard_unused_648() THEN RAISE EXCEPTION 'M649 requires unused inactive Verify'; END IF;
  IF to_regclass('private.genuine_rollout_state_649') IS NOT NULL THEN
    IF EXISTS(SELECT 1 FROM private.genuine_rollout_state_649 WHERE enabled OR revision<>0) THEN
      RAISE EXCEPTION 'M649 requires pristine rollout state';
    END IF;
  END IF;
END $preflight$;

CREATE TABLE IF NOT EXISTS private.genuine_rollout_state_649 (
  singleton boolean PRIMARY KEY CHECK(singleton),
  enabled boolean NOT NULL DEFAULT false,
  revision bigint NOT NULL DEFAULT 0 CHECK(revision>=0),
  changed_at timestamptz,
  changed_by uuid,
  CHECK ((revision=0)=(changed_at IS NULL) AND (revision=0)=(changed_by IS NULL))
);
CREATE TABLE IF NOT EXISTS private.genuine_rollout_audit_649 (
  revision bigint PRIMARY KEY CHECK(revision>0),
  old_enabled boolean NOT NULL,new_enabled boolean NOT NULL CHECK(new_enabled<>old_enabled),
  actor_id uuid NOT NULL,reason text NOT NULL CHECK(length(btrim(reason)) BETWEEN 1 AND 300 AND reason !~ '[[:cntrl:]]'),
  changed_at timestamptz NOT NULL
);
ALTER TABLE private.genuine_rollout_state_649 OWNER TO postgres;
ALTER TABLE private.genuine_rollout_audit_649 OWNER TO postgres;
ALTER TABLE private.genuine_rollout_state_649 ENABLE ROW LEVEL SECURITY;
ALTER TABLE private.genuine_rollout_audit_649 ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON TABLE private.genuine_rollout_state_649,private.genuine_rollout_audit_649 FROM PUBLIC,anon,authenticated,service_role;
INSERT INTO private.genuine_rollout_state_649(singleton,enabled) VALUES(true,false) ON CONFLICT(singleton) DO NOTHING;

-- Separate prepared (no POST authorized) from dispatched (a POST may have
-- reached the provider). A known response can be recorded while paused,
-- but an ambiguous dispatched attempt can never authorize a second POST.
ALTER TABLE private.genuine_export_assembly_646 ADD COLUMN IF NOT EXISTS provider_dispatched_at timestamptz,
  ADD COLUMN IF NOT EXISTS dispatch_rollout_revision bigint;
ALTER TABLE private.genuine_export_assembly_646 DROP CONSTRAINT IF EXISTS genuine_dispatch_receipt_649;
ALTER TABLE private.genuine_export_assembly_646 ADD CONSTRAINT genuine_dispatch_receipt_649 CHECK (
  (provider_dispatched_at IS NULL)=(dispatch_rollout_revision IS NULL)
  AND (provider_dispatched_at IS NULL OR (provider_attempt_started_at IS NOT NULL
    AND provider_dispatched_at>=provider_attempt_started_at AND dispatch_rollout_revision>0))
  AND (provider_locator IS NULL OR provider_dispatched_at IS NOT NULL)
);

-- All producing facades acquire this shared row lock before any domain lock.
-- An exclusive toggle waits active SQL transitions; later operations observe
-- the committed state. No connection retains a lock across provider calls.
CREATE OR REPLACE FUNCTION private.genuine_rollout_locked_649()
RETURNS boolean LANGUAGE plpgsql SECURITY INVOKER SET search_path='' AS $$
DECLARE on_now boolean;
BEGIN
  PERFORM private.genuine_rc_641();
  SELECT s.enabled INTO on_now FROM private.genuine_rollout_state_649 s WHERE singleton FOR SHARE;
  RETURN COALESCE(on_now,false);
END; $$;
ALTER FUNCTION private.genuine_rollout_locked_649() OWNER TO postgres;
REVOKE ALL ON FUNCTION private.genuine_rollout_locked_649() FROM PUBLIC,anon,authenticated,service_role;

-- Owner-only operation. A future admin route requires its own stepped-up
-- authorization and review. Actor matches the existing platform admin role.
CREATE OR REPLACE FUNCTION private.genuine_set_rollout_649(p_enabled boolean,p_actor uuid,p_reason text)
RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path='' AS $$
DECLARE prior private.genuine_rollout_state_649%ROWTYPE; next_revision bigint; at_time timestamptz;
BEGIN
  PERFORM private.genuine_rc_641();
  SELECT * INTO prior FROM private.genuine_rollout_state_649 WHERE singleton FOR UPDATE;
  IF NOT FOUND THEN RAISE EXCEPTION 'Verify rollout state unavailable'; END IF;
  IF p_actor IS NULL OR NOT EXISTS(SELECT 1 FROM auth.users WHERE id=p_actor AND raw_app_meta_data->>'role'='admin') THEN
    RAISE EXCEPTION 'Verify rollout actor is not a current platform administrator' USING ERRCODE='42501';
  END IF;
  IF p_enabled IS NULL OR p_reason IS NULL OR length(btrim(p_reason)) NOT BETWEEN 1 AND 300 OR p_reason ~ '[[:cntrl:]]' THEN
    RAISE EXCEPTION 'Verify rollout requires explicit state and reason' USING ERRCODE='22023';
  END IF;
  IF prior.enabled=p_enabled THEN RETURN jsonb_build_object('enabled',prior.enabled,'revision',prior.revision,'changed',false); END IF;
  at_time:=clock_timestamp();next_revision:=prior.revision+1;
  INSERT INTO private.genuine_rollout_audit_649(revision,old_enabled,new_enabled,actor_id,reason,changed_at)
    VALUES(next_revision,prior.enabled,p_enabled,p_actor,btrim(p_reason),at_time);
  UPDATE private.genuine_rollout_state_649 SET enabled=p_enabled,revision=next_revision,changed_at=at_time,changed_by=p_actor WHERE singleton;
  RETURN jsonb_build_object('enabled',p_enabled,'revision',next_revision,'changed',true);
END; $$;
ALTER FUNCTION private.genuine_set_rollout_649(boolean,uuid,text) OWNER TO postgres;
REVOKE ALL ON FUNCTION private.genuine_set_rollout_649(boolean,uuid,text) FROM PUBLIC,anon,authenticated,service_role;

CREATE OR REPLACE FUNCTION private.genuine_rollout_unused_649()
RETURNS boolean LANGUAGE sql STABLE SECURITY INVOKER SET search_path=''
BEGIN ATOMIC
  SELECT private.genuine_discard_unused_648()
    AND EXISTS(SELECT 1 FROM private.genuine_rollout_state_649 WHERE singleton AND NOT enabled AND revision=0)
    AND NOT EXISTS(SELECT 1 FROM private.genuine_rollout_audit_649);
END;
ALTER FUNCTION private.genuine_rollout_unused_649() OWNER TO postgres;
REVOKE ALL ON FUNCTION private.genuine_rollout_unused_649() FROM PUBLIC,anon,authenticated,service_role;

REVOKE ALL ON FUNCTION private.genuine_service_create_line_645(uuid, uuid, text, text, date, text, date, text, text, text, integer, boolean),public.svc_genuine_create_line_645(uuid, uuid, text, text, date, text, date, text, text, text, integer, boolean) FROM PUBLIC,anon,authenticated,service_role;
REVOKE ALL ON FUNCTION private.genuine_service_edit_line_645(uuid, uuid, uuid, text, text, date, text, date, text, text, text, integer, boolean),public.svc_genuine_edit_line_645(uuid, uuid, uuid, text, text, date, text, date, text, text, text, integer, boolean) FROM PUBLIC,anon,authenticated,service_role;
REVOKE ALL ON FUNCTION private.genuine_service_admit_batch_646(uuid, uuid, uuid, uuid, text, integer),public.svc_genuine_admit_batch_646(uuid, uuid, uuid, uuid, text, integer) FROM PUBLIC,anon,authenticated,service_role;
REVOKE ALL ON FUNCTION private.genuine_service_upload_grant_646(uuid, uuid, uuid, uuid),public.svc_genuine_upload_grant_646(uuid, uuid, uuid, uuid) FROM PUBLIC,anon,authenticated,service_role;
REVOKE ALL ON FUNCTION private.genuine_service_finalize_upload_645(uuid, uuid, uuid, uuid, bigint, text, text),public.svc_genuine_finalize_upload_645(uuid, uuid, uuid, uuid, bigint, text, text) FROM PUBLIC,anon,authenticated,service_role;
REVOKE ALL ON FUNCTION private.genuine_service_upload_status_646(uuid, uuid, uuid, uuid),public.svc_genuine_upload_status_646(uuid, uuid, uuid, uuid) FROM PUBLIC,anon,authenticated,service_role;
REVOKE ALL ON FUNCTION private.genuine_service_void_line_645(uuid, uuid, uuid, bigint, boolean),public.svc_genuine_void_line_645(uuid, uuid, uuid, bigint, boolean) FROM PUBLIC,anon,authenticated,service_role;
REVOKE ALL ON FUNCTION private.genuine_service_void_batch_645(uuid, uuid, uuid, uuid),public.svc_genuine_void_batch_645(uuid, uuid, uuid, uuid) FROM PUBLIC,anon,authenticated,service_role;
REVOKE ALL ON FUNCTION private.genuine_service_void_item_645(uuid, uuid, uuid, uuid, uuid),public.svc_genuine_void_item_645(uuid, uuid, uuid, uuid, uuid) FROM PUBLIC,anon,authenticated,service_role;
REVOKE ALL ON FUNCTION private.genuine_service_request_export_645(uuid, uuid, uuid, uuid, uuid),public.svc_genuine_request_export_645(uuid, uuid, uuid, uuid, uuid) FROM PUBLIC,anon,authenticated,service_role;
REVOKE ALL ON FUNCTION private.genuine_service_export_audit_link_645(uuid, uuid, uuid, timestamptz),public.svc_genuine_export_audit_link_645(uuid, uuid, uuid, timestamptz) FROM PUBLIC,anon,authenticated,service_role;
REVOKE ALL ON FUNCTION private.genuine_service_export_confirm_link_645(uuid, uuid, uuid, uuid),public.svc_genuine_export_confirm_link_645(uuid, uuid, uuid, uuid) FROM PUBLIC,anon,authenticated,service_role;
REVOKE ALL ON FUNCTION private.genuine_service_worker_validate_chunk_648(uuid, uuid, integer, bigint, bigint, jsonb),public.svc_genuine_worker_validate_chunk_648(uuid, uuid, integer, bigint, bigint, jsonb) FROM PUBLIC,anon,authenticated,service_role;
REVOKE ALL ON FUNCTION private.genuine_service_worker_discard_progress_648(uuid, uuid, text, bigint, bigint, bigint, text, text, text, boolean, boolean),public.svc_genuine_worker_discard_progress_648(uuid, uuid, text, bigint, bigint, bigint, text, text, text, boolean, boolean) FROM PUBLIC,anon,authenticated,service_role;
REVOKE ALL ON FUNCTION private.genuine_service_worker_source_hash_checkpoint_646(uuid, uuid, text, text, bigint, bigint, text, text),public.svc_genuine_worker_source_hash_checkpoint_646(uuid, uuid, text, text, bigint, bigint, text, text) FROM PUBLIC,anon,authenticated,service_role;
REVOKE ALL ON FUNCTION private.genuine_service_worker_insert_chunk_645(uuid, uuid, integer, bigint, bigint, jsonb),public.svc_genuine_worker_insert_chunk_645(uuid, uuid, integer, bigint, bigint, jsonb) FROM PUBLIC,anon,authenticated,service_role;
REVOKE ALL ON FUNCTION private.genuine_service_worker_finish_validation_648(uuid, uuid, text),public.svc_genuine_worker_finish_validation_648(uuid, uuid, text) FROM PUBLIC,anon,authenticated,service_role;
REVOKE ALL ON FUNCTION private.genuine_service_worker_complete_batch_646(uuid, uuid, text),public.svc_genuine_worker_complete_batch_646(uuid, uuid, text) FROM PUBLIC,anon,authenticated,service_role;
REVOKE ALL ON FUNCTION private.genuine_service_worker_export_page_645(uuid, uuid, uuid),public.svc_genuine_worker_export_page_645(uuid, uuid, uuid) FROM PUBLIC,anon,authenticated,service_role;
REVOKE ALL ON FUNCTION private.genuine_service_worker_export_commit_part_645(uuid, uuid, uuid, uuid, integer, text, bigint),public.svc_genuine_worker_export_commit_part_645(uuid, uuid, uuid, uuid, integer, text, bigint) FROM PUBLIC,anon,authenticated,service_role;
REVOKE ALL ON FUNCTION private.genuine_service_worker_prepare_assembly_646(uuid, uuid),public.svc_genuine_worker_prepare_assembly_646(uuid, uuid) FROM PUBLIC,anon,authenticated,service_role;
REVOKE ALL ON FUNCTION private.genuine_service_worker_begin_assembly_646(uuid, uuid, text, bigint),public.svc_genuine_worker_begin_assembly_646(uuid, uuid, text, bigint) FROM PUBLIC,anon,authenticated,service_role;
REVOKE ALL ON FUNCTION private.genuine_service_worker_advance_assembly_646(uuid, uuid, bigint, bigint, integer, bigint, integer, bigint),public.svc_genuine_worker_advance_assembly_646(uuid, uuid, bigint, bigint, integer, bigint, integer, bigint) FROM PUBLIC,anon,authenticated,service_role;
REVOKE ALL ON FUNCTION private.genuine_service_worker_verify_assembly_646(uuid, uuid, text, bigint, bigint, integer, bigint, integer, bigint, text, text),public.svc_genuine_worker_verify_assembly_646(uuid, uuid, text, bigint, bigint, integer, bigint, integer, bigint, text, text) FROM PUBLIC,anon,authenticated,service_role;
REVOKE ALL ON FUNCTION private.genuine_service_worker_export_finish_646(uuid, uuid, text, bigint),public.svc_genuine_worker_export_finish_646(uuid, uuid, text, bigint) FROM PUBLIC,anon,authenticated,service_role;
REVOKE ALL ON FUNCTION private.genuine_service_worker_claim_batch_645(),public.svc_genuine_worker_claim_batch_645() FROM PUBLIC,anon,authenticated,service_role;
REVOKE ALL ON FUNCTION private.genuine_service_worker_batch_context_648(uuid, uuid),public.svc_genuine_worker_batch_context_648(uuid, uuid) FROM PUBLIC,anon,authenticated,service_role;
REVOKE ALL ON FUNCTION private.genuine_service_worker_fail_batch_645(uuid, uuid, text, integer, jsonb),public.svc_genuine_worker_fail_batch_645(uuid, uuid, text, integer, jsonb) FROM PUBLIC,anon,authenticated,service_role;
REVOKE ALL ON FUNCTION private.genuine_service_worker_claim_export_645(),public.svc_genuine_worker_claim_export_645() FROM PUBLIC,anon,authenticated,service_role;
REVOKE ALL ON FUNCTION private.genuine_service_worker_export_assembly_context_646(uuid, uuid),public.svc_genuine_worker_export_assembly_context_646(uuid, uuid) FROM PUBLIC,anon,authenticated,service_role;
REVOKE ALL ON FUNCTION private.genuine_service_worker_export_parts_645(uuid, uuid, integer, integer),public.svc_genuine_worker_export_parts_645(uuid, uuid, integer, integer) FROM PUBLIC,anon,authenticated,service_role;
REVOKE ALL ON FUNCTION private.genuine_service_worker_export_fail_645(uuid, uuid),public.svc_genuine_worker_export_fail_645(uuid, uuid) FROM PUBLIC,anon,authenticated,service_role;
REVOKE ALL ON FUNCTION private.genuine_service_worker_claim_orphan_assembly_646(),public.svc_genuine_worker_claim_orphan_assembly_646() FROM PUBLIC,anon,authenticated,service_role;
REVOKE ALL ON FUNCTION private.genuine_check_v2(uuid,text,text,text,text,text,text,text),public.svc_genuine_check_v2(uuid,text,text,text,text,text,text,text) FROM PUBLIC,anon,authenticated,service_role;

CREATE OR REPLACE FUNCTION private.genuine_service_create_line_649(p_business_id uuid, p_actor uuid, p_name text, p_batch text, p_made_on date, p_made_at text, p_best_before date, p_precision text, p_note text, p_placement text, p_threshold integer, p_age boolean)
RETURNS uuid LANGUAGE plpgsql SECURITY DEFINER SET search_path='' AS $$
BEGIN
  IF NOT private.genuine_rollout_locked_649() THEN RETURN NULL; END IF;
  RETURN private.genuine_service_create_line_645(p_business_id, p_actor, p_name, p_batch, p_made_on, p_made_at, p_best_before, p_precision, p_note, p_placement, p_threshold, p_age);
END;
$$;
CREATE OR REPLACE FUNCTION public.svc_genuine_create_line_649(p_business_id uuid, p_actor uuid, p_name text, p_batch text, p_made_on date, p_made_at text, p_best_before date, p_precision text, p_note text, p_placement text, p_threshold integer, p_age boolean)
RETURNS uuid LANGUAGE sql SECURITY INVOKER SET search_path='' AS $$
  SELECT private.genuine_service_create_line_649(p_business_id, p_actor, p_name, p_batch, p_made_on, p_made_at, p_best_before, p_precision, p_note, p_placement, p_threshold, p_age)
$$;
ALTER FUNCTION private.genuine_service_create_line_649(uuid, uuid, text, text, date, text, date, text, text, text, integer, boolean) OWNER TO postgres;
ALTER FUNCTION public.svc_genuine_create_line_649(uuid, uuid, text, text, date, text, date, text, text, text, integer, boolean) OWNER TO postgres;
REVOKE ALL ON FUNCTION private.genuine_service_create_line_649(uuid, uuid, text, text, date, text, date, text, text, text, integer, boolean), public.svc_genuine_create_line_649(uuid, uuid, text, text, date, text, date, text, text, text, integer, boolean) FROM PUBLIC,anon,authenticated,service_role;
GRANT EXECUTE ON FUNCTION private.genuine_service_create_line_649(uuid, uuid, text, text, date, text, date, text, text, text, integer, boolean), public.svc_genuine_create_line_649(uuid, uuid, text, text, date, text, date, text, text, text, integer, boolean) TO service_role;

CREATE OR REPLACE FUNCTION private.genuine_service_edit_line_649(p_business_id uuid, p_line_id uuid, p_actor uuid, p_name text, p_batch text, p_made_on date, p_made_at text, p_best_before date, p_precision text, p_note text, p_placement text, p_threshold integer, p_age boolean)
RETURNS boolean LANGUAGE plpgsql SECURITY DEFINER SET search_path='' AS $$
BEGIN
  IF NOT private.genuine_rollout_locked_649() THEN RETURN false; END IF;
  RETURN private.genuine_service_edit_line_645(p_business_id, p_line_id, p_actor, p_name, p_batch, p_made_on, p_made_at, p_best_before, p_precision, p_note, p_placement, p_threshold, p_age);
END;
$$;
CREATE OR REPLACE FUNCTION public.svc_genuine_edit_line_649(p_business_id uuid, p_line_id uuid, p_actor uuid, p_name text, p_batch text, p_made_on date, p_made_at text, p_best_before date, p_precision text, p_note text, p_placement text, p_threshold integer, p_age boolean)
RETURNS boolean LANGUAGE sql SECURITY INVOKER SET search_path='' AS $$
  SELECT private.genuine_service_edit_line_649(p_business_id, p_line_id, p_actor, p_name, p_batch, p_made_on, p_made_at, p_best_before, p_precision, p_note, p_placement, p_threshold, p_age)
$$;
ALTER FUNCTION private.genuine_service_edit_line_649(uuid, uuid, uuid, text, text, date, text, date, text, text, text, integer, boolean) OWNER TO postgres;
ALTER FUNCTION public.svc_genuine_edit_line_649(uuid, uuid, uuid, text, text, date, text, date, text, text, text, integer, boolean) OWNER TO postgres;
REVOKE ALL ON FUNCTION private.genuine_service_edit_line_649(uuid, uuid, uuid, text, text, date, text, date, text, text, text, integer, boolean), public.svc_genuine_edit_line_649(uuid, uuid, uuid, text, text, date, text, date, text, text, text, integer, boolean) FROM PUBLIC,anon,authenticated,service_role;
GRANT EXECUTE ON FUNCTION private.genuine_service_edit_line_649(uuid, uuid, uuid, text, text, date, text, date, text, text, text, integer, boolean), public.svc_genuine_edit_line_649(uuid, uuid, uuid, text, text, date, text, date, text, text, text, integer, boolean) TO service_role;

CREATE OR REPLACE FUNCTION private.genuine_service_admit_batch_649(p_business_id uuid, p_line_id uuid, p_actor uuid, p_request_id uuid, p_source text, p_reserved_rows integer)
RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path='' AS $$
BEGIN
  IF NOT private.genuine_rollout_locked_649() THEN RETURN jsonb_build_object('error','rollout_off'); END IF;
  RETURN private.genuine_service_admit_batch_646(p_business_id, p_line_id, p_actor, p_request_id, p_source, p_reserved_rows);
END;
$$;
CREATE OR REPLACE FUNCTION public.svc_genuine_admit_batch_649(p_business_id uuid, p_line_id uuid, p_actor uuid, p_request_id uuid, p_source text, p_reserved_rows integer)
RETURNS jsonb LANGUAGE sql SECURITY INVOKER SET search_path='' AS $$
  SELECT private.genuine_service_admit_batch_649(p_business_id, p_line_id, p_actor, p_request_id, p_source, p_reserved_rows)
$$;
ALTER FUNCTION private.genuine_service_admit_batch_649(uuid, uuid, uuid, uuid, text, integer) OWNER TO postgres;
ALTER FUNCTION public.svc_genuine_admit_batch_649(uuid, uuid, uuid, uuid, text, integer) OWNER TO postgres;
REVOKE ALL ON FUNCTION private.genuine_service_admit_batch_649(uuid, uuid, uuid, uuid, text, integer), public.svc_genuine_admit_batch_649(uuid, uuid, uuid, uuid, text, integer) FROM PUBLIC,anon,authenticated,service_role;
GRANT EXECUTE ON FUNCTION private.genuine_service_admit_batch_649(uuid, uuid, uuid, uuid, text, integer), public.svc_genuine_admit_batch_649(uuid, uuid, uuid, uuid, text, integer) TO service_role;

CREATE OR REPLACE FUNCTION private.genuine_service_upload_grant_649(p_business_id uuid, p_line_id uuid, p_batch_id uuid, p_actor uuid)
RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path='' AS $$
BEGIN
  IF NOT private.genuine_rollout_locked_649() THEN RETURN NULL; END IF;
  RETURN private.genuine_service_upload_grant_646(p_business_id, p_line_id, p_batch_id, p_actor);
END;
$$;
CREATE OR REPLACE FUNCTION public.svc_genuine_upload_grant_649(p_business_id uuid, p_line_id uuid, p_batch_id uuid, p_actor uuid)
RETURNS jsonb LANGUAGE sql SECURITY INVOKER SET search_path='' AS $$
  SELECT private.genuine_service_upload_grant_649(p_business_id, p_line_id, p_batch_id, p_actor)
$$;
ALTER FUNCTION private.genuine_service_upload_grant_649(uuid, uuid, uuid, uuid) OWNER TO postgres;
ALTER FUNCTION public.svc_genuine_upload_grant_649(uuid, uuid, uuid, uuid) OWNER TO postgres;
REVOKE ALL ON FUNCTION private.genuine_service_upload_grant_649(uuid, uuid, uuid, uuid), public.svc_genuine_upload_grant_649(uuid, uuid, uuid, uuid) FROM PUBLIC,anon,authenticated,service_role;
GRANT EXECUTE ON FUNCTION private.genuine_service_upload_grant_649(uuid, uuid, uuid, uuid), public.svc_genuine_upload_grant_649(uuid, uuid, uuid, uuid) TO service_role;

CREATE OR REPLACE FUNCTION private.genuine_service_finalize_upload_649(p_business_id uuid, p_line_id uuid, p_batch_id uuid, p_actor uuid, p_bytes bigint, p_digest text, p_object_version text)
RETURNS boolean LANGUAGE plpgsql SECURITY DEFINER SET search_path='' AS $$
BEGIN
  IF NOT private.genuine_rollout_locked_649() THEN RETURN false; END IF;
  RETURN private.genuine_service_finalize_upload_645(p_business_id, p_line_id, p_batch_id, p_actor, p_bytes, p_digest, p_object_version);
END;
$$;
CREATE OR REPLACE FUNCTION public.svc_genuine_finalize_upload_649(p_business_id uuid, p_line_id uuid, p_batch_id uuid, p_actor uuid, p_bytes bigint, p_digest text, p_object_version text)
RETURNS boolean LANGUAGE sql SECURITY INVOKER SET search_path='' AS $$
  SELECT private.genuine_service_finalize_upload_649(p_business_id, p_line_id, p_batch_id, p_actor, p_bytes, p_digest, p_object_version)
$$;
ALTER FUNCTION private.genuine_service_finalize_upload_649(uuid, uuid, uuid, uuid, bigint, text, text) OWNER TO postgres;
ALTER FUNCTION public.svc_genuine_finalize_upload_649(uuid, uuid, uuid, uuid, bigint, text, text) OWNER TO postgres;
REVOKE ALL ON FUNCTION private.genuine_service_finalize_upload_649(uuid, uuid, uuid, uuid, bigint, text, text), public.svc_genuine_finalize_upload_649(uuid, uuid, uuid, uuid, bigint, text, text) FROM PUBLIC,anon,authenticated,service_role;
GRANT EXECUTE ON FUNCTION private.genuine_service_finalize_upload_649(uuid, uuid, uuid, uuid, bigint, text, text), public.svc_genuine_finalize_upload_649(uuid, uuid, uuid, uuid, bigint, text, text) TO service_role;

CREATE OR REPLACE FUNCTION private.genuine_service_upload_status_649(p_business_id uuid, p_line_id uuid, p_batch_id uuid, p_actor uuid)
RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path='' AS $$
BEGIN
  IF NOT private.genuine_rollout_locked_649() THEN RETURN NULL; END IF;
  RETURN private.genuine_service_upload_status_646(p_business_id, p_line_id, p_batch_id, p_actor);
END;
$$;
CREATE OR REPLACE FUNCTION public.svc_genuine_upload_status_649(p_business_id uuid, p_line_id uuid, p_batch_id uuid, p_actor uuid)
RETURNS jsonb LANGUAGE sql SECURITY INVOKER SET search_path='' AS $$
  SELECT private.genuine_service_upload_status_649(p_business_id, p_line_id, p_batch_id, p_actor)
$$;
ALTER FUNCTION private.genuine_service_upload_status_649(uuid, uuid, uuid, uuid) OWNER TO postgres;
ALTER FUNCTION public.svc_genuine_upload_status_649(uuid, uuid, uuid, uuid) OWNER TO postgres;
REVOKE ALL ON FUNCTION private.genuine_service_upload_status_649(uuid, uuid, uuid, uuid), public.svc_genuine_upload_status_649(uuid, uuid, uuid, uuid) FROM PUBLIC,anon,authenticated,service_role;
GRANT EXECUTE ON FUNCTION private.genuine_service_upload_status_649(uuid, uuid, uuid, uuid), public.svc_genuine_upload_status_649(uuid, uuid, uuid, uuid) TO service_role;

CREATE OR REPLACE FUNCTION private.genuine_service_void_line_649(p_business_id uuid, p_line_id uuid, p_actor uuid, p_expected_generation bigint, p_archive boolean)
RETURNS uuid LANGUAGE plpgsql SECURITY DEFINER SET search_path='' AS $$
BEGIN
  IF NOT private.genuine_rollout_locked_649() THEN RETURN NULL; END IF;
  RETURN private.genuine_service_void_line_645(p_business_id, p_line_id, p_actor, p_expected_generation, p_archive);
END;
$$;
CREATE OR REPLACE FUNCTION public.svc_genuine_void_line_649(p_business_id uuid, p_line_id uuid, p_actor uuid, p_expected_generation bigint, p_archive boolean)
RETURNS uuid LANGUAGE sql SECURITY INVOKER SET search_path='' AS $$
  SELECT private.genuine_service_void_line_649(p_business_id, p_line_id, p_actor, p_expected_generation, p_archive)
$$;
ALTER FUNCTION private.genuine_service_void_line_649(uuid, uuid, uuid, bigint, boolean) OWNER TO postgres;
ALTER FUNCTION public.svc_genuine_void_line_649(uuid, uuid, uuid, bigint, boolean) OWNER TO postgres;
REVOKE ALL ON FUNCTION private.genuine_service_void_line_649(uuid, uuid, uuid, bigint, boolean), public.svc_genuine_void_line_649(uuid, uuid, uuid, bigint, boolean) FROM PUBLIC,anon,authenticated,service_role;
GRANT EXECUTE ON FUNCTION private.genuine_service_void_line_649(uuid, uuid, uuid, bigint, boolean), public.svc_genuine_void_line_649(uuid, uuid, uuid, bigint, boolean) TO service_role;

CREATE OR REPLACE FUNCTION private.genuine_service_void_batch_649(p_business_id uuid, p_line_id uuid, p_batch_id uuid, p_actor uuid)
RETURNS uuid LANGUAGE plpgsql SECURITY DEFINER SET search_path='' AS $$
BEGIN
  IF NOT private.genuine_rollout_locked_649() THEN RETURN NULL; END IF;
  RETURN private.genuine_service_void_batch_645(p_business_id, p_line_id, p_batch_id, p_actor);
END;
$$;
CREATE OR REPLACE FUNCTION public.svc_genuine_void_batch_649(p_business_id uuid, p_line_id uuid, p_batch_id uuid, p_actor uuid)
RETURNS uuid LANGUAGE sql SECURITY INVOKER SET search_path='' AS $$
  SELECT private.genuine_service_void_batch_649(p_business_id, p_line_id, p_batch_id, p_actor)
$$;
ALTER FUNCTION private.genuine_service_void_batch_649(uuid, uuid, uuid, uuid) OWNER TO postgres;
ALTER FUNCTION public.svc_genuine_void_batch_649(uuid, uuid, uuid, uuid) OWNER TO postgres;
REVOKE ALL ON FUNCTION private.genuine_service_void_batch_649(uuid, uuid, uuid, uuid), public.svc_genuine_void_batch_649(uuid, uuid, uuid, uuid) FROM PUBLIC,anon,authenticated,service_role;
GRANT EXECUTE ON FUNCTION private.genuine_service_void_batch_649(uuid, uuid, uuid, uuid), public.svc_genuine_void_batch_649(uuid, uuid, uuid, uuid) TO service_role;

CREATE OR REPLACE FUNCTION private.genuine_service_void_item_649(p_business_id uuid, p_line_id uuid, p_batch_id uuid, p_item_id uuid, p_actor uuid)
RETURNS boolean LANGUAGE plpgsql SECURITY DEFINER SET search_path='' AS $$
BEGIN
  IF NOT private.genuine_rollout_locked_649() THEN RETURN false; END IF;
  RETURN private.genuine_service_void_item_645(p_business_id, p_line_id, p_batch_id, p_item_id, p_actor);
END;
$$;
CREATE OR REPLACE FUNCTION public.svc_genuine_void_item_649(p_business_id uuid, p_line_id uuid, p_batch_id uuid, p_item_id uuid, p_actor uuid)
RETURNS boolean LANGUAGE sql SECURITY INVOKER SET search_path='' AS $$
  SELECT private.genuine_service_void_item_649(p_business_id, p_line_id, p_batch_id, p_item_id, p_actor)
$$;
ALTER FUNCTION private.genuine_service_void_item_649(uuid, uuid, uuid, uuid, uuid) OWNER TO postgres;
ALTER FUNCTION public.svc_genuine_void_item_649(uuid, uuid, uuid, uuid, uuid) OWNER TO postgres;
REVOKE ALL ON FUNCTION private.genuine_service_void_item_649(uuid, uuid, uuid, uuid, uuid), public.svc_genuine_void_item_649(uuid, uuid, uuid, uuid, uuid) FROM PUBLIC,anon,authenticated,service_role;
GRANT EXECUTE ON FUNCTION private.genuine_service_void_item_649(uuid, uuid, uuid, uuid, uuid), public.svc_genuine_void_item_649(uuid, uuid, uuid, uuid, uuid) TO service_role;

CREATE OR REPLACE FUNCTION private.genuine_service_request_export_649(p_business_id uuid, p_line_id uuid, p_batch_id uuid, p_actor uuid, p_request_id uuid)
RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path='' AS $$
BEGIN
  IF NOT private.genuine_rollout_locked_649() THEN RETURN jsonb_build_object('error','rollout_off'); END IF;
  RETURN private.genuine_service_request_export_645(p_business_id, p_line_id, p_batch_id, p_actor, p_request_id);
END;
$$;
CREATE OR REPLACE FUNCTION public.svc_genuine_request_export_649(p_business_id uuid, p_line_id uuid, p_batch_id uuid, p_actor uuid, p_request_id uuid)
RETURNS jsonb LANGUAGE sql SECURITY INVOKER SET search_path='' AS $$
  SELECT private.genuine_service_request_export_649(p_business_id, p_line_id, p_batch_id, p_actor, p_request_id)
$$;
ALTER FUNCTION private.genuine_service_request_export_649(uuid, uuid, uuid, uuid, uuid) OWNER TO postgres;
ALTER FUNCTION public.svc_genuine_request_export_649(uuid, uuid, uuid, uuid, uuid) OWNER TO postgres;
REVOKE ALL ON FUNCTION private.genuine_service_request_export_649(uuid, uuid, uuid, uuid, uuid), public.svc_genuine_request_export_649(uuid, uuid, uuid, uuid, uuid) FROM PUBLIC,anon,authenticated,service_role;
GRANT EXECUTE ON FUNCTION private.genuine_service_request_export_649(uuid, uuid, uuid, uuid, uuid), public.svc_genuine_request_export_649(uuid, uuid, uuid, uuid, uuid) TO service_role;

CREATE OR REPLACE FUNCTION private.genuine_service_export_audit_link_649(p_business_id uuid, p_export_id uuid, p_actor uuid, p_expires_at timestamptz)
RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path='' AS $$
BEGIN
  IF NOT private.genuine_rollout_locked_649() THEN RETURN jsonb_build_object('error','rollout_off'); END IF;
  RETURN private.genuine_service_export_audit_link_645(p_business_id, p_export_id, p_actor, p_expires_at);
END;
$$;
CREATE OR REPLACE FUNCTION public.svc_genuine_export_audit_link_649(p_business_id uuid, p_export_id uuid, p_actor uuid, p_expires_at timestamptz)
RETURNS jsonb LANGUAGE sql SECURITY INVOKER SET search_path='' AS $$
  SELECT private.genuine_service_export_audit_link_649(p_business_id, p_export_id, p_actor, p_expires_at)
$$;
ALTER FUNCTION private.genuine_service_export_audit_link_649(uuid, uuid, uuid, timestamptz) OWNER TO postgres;
ALTER FUNCTION public.svc_genuine_export_audit_link_649(uuid, uuid, uuid, timestamptz) OWNER TO postgres;
REVOKE ALL ON FUNCTION private.genuine_service_export_audit_link_649(uuid, uuid, uuid, timestamptz), public.svc_genuine_export_audit_link_649(uuid, uuid, uuid, timestamptz) FROM PUBLIC,anon,authenticated,service_role;
GRANT EXECUTE ON FUNCTION private.genuine_service_export_audit_link_649(uuid, uuid, uuid, timestamptz), public.svc_genuine_export_audit_link_649(uuid, uuid, uuid, timestamptz) TO service_role;

CREATE OR REPLACE FUNCTION private.genuine_service_export_confirm_link_649(p_business_id uuid, p_export_id uuid, p_actor uuid, p_audit_id uuid)
RETURNS boolean LANGUAGE plpgsql SECURITY DEFINER SET search_path='' AS $$
BEGIN
  IF NOT private.genuine_rollout_locked_649() THEN RETURN false; END IF;
  RETURN private.genuine_service_export_confirm_link_645(p_business_id, p_export_id, p_actor, p_audit_id);
END;
$$;
CREATE OR REPLACE FUNCTION public.svc_genuine_export_confirm_link_649(p_business_id uuid, p_export_id uuid, p_actor uuid, p_audit_id uuid)
RETURNS boolean LANGUAGE sql SECURITY INVOKER SET search_path='' AS $$
  SELECT private.genuine_service_export_confirm_link_649(p_business_id, p_export_id, p_actor, p_audit_id)
$$;
ALTER FUNCTION private.genuine_service_export_confirm_link_649(uuid, uuid, uuid, uuid) OWNER TO postgres;
ALTER FUNCTION public.svc_genuine_export_confirm_link_649(uuid, uuid, uuid, uuid) OWNER TO postgres;
REVOKE ALL ON FUNCTION private.genuine_service_export_confirm_link_649(uuid, uuid, uuid, uuid), public.svc_genuine_export_confirm_link_649(uuid, uuid, uuid, uuid) FROM PUBLIC,anon,authenticated,service_role;
GRANT EXECUTE ON FUNCTION private.genuine_service_export_confirm_link_649(uuid, uuid, uuid, uuid), public.svc_genuine_export_confirm_link_649(uuid, uuid, uuid, uuid) TO service_role;

CREATE OR REPLACE FUNCTION private.genuine_service_worker_validate_chunk_649(p_batch_id uuid, p_token uuid, p_expected_cursor integer, p_expected_byte bigint, p_next_byte bigint, p_rows jsonb)
RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path='' AS $$
BEGIN
  IF NOT private.genuine_rollout_locked_649() THEN RETURN jsonb_build_object('advanced',false,'error','rollout_off'); END IF;
  RETURN private.genuine_service_worker_validate_chunk_648(p_batch_id, p_token, p_expected_cursor, p_expected_byte, p_next_byte, p_rows);
END;
$$;
CREATE OR REPLACE FUNCTION public.svc_genuine_worker_validate_chunk_649(p_batch_id uuid, p_token uuid, p_expected_cursor integer, p_expected_byte bigint, p_next_byte bigint, p_rows jsonb)
RETURNS jsonb LANGUAGE sql SECURITY INVOKER SET search_path='' AS $$
  SELECT private.genuine_service_worker_validate_chunk_649(p_batch_id, p_token, p_expected_cursor, p_expected_byte, p_next_byte, p_rows)
$$;
ALTER FUNCTION private.genuine_service_worker_validate_chunk_649(uuid, uuid, integer, bigint, bigint, jsonb) OWNER TO postgres;
ALTER FUNCTION public.svc_genuine_worker_validate_chunk_649(uuid, uuid, integer, bigint, bigint, jsonb) OWNER TO postgres;
REVOKE ALL ON FUNCTION private.genuine_service_worker_validate_chunk_649(uuid, uuid, integer, bigint, bigint, jsonb), public.svc_genuine_worker_validate_chunk_649(uuid, uuid, integer, bigint, bigint, jsonb) FROM PUBLIC,anon,authenticated,service_role;
GRANT EXECUTE ON FUNCTION private.genuine_service_worker_validate_chunk_649(uuid, uuid, integer, bigint, bigint, jsonb), public.svc_genuine_worker_validate_chunk_649(uuid, uuid, integer, bigint, bigint, jsonb) TO service_role;

CREATE OR REPLACE FUNCTION private.genuine_service_worker_discard_progress_649(p_batch_id uuid, p_token uuid, p_object_version text, p_record_start bigint, p_expected_offset bigint, p_next_offset bigint, p_expected_state text, p_parser_state text, p_reason text, p_boundary boolean, p_terminal_structure boolean)
RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path='' AS $$
BEGIN
  IF NOT private.genuine_rollout_locked_649() THEN RETURN jsonb_build_object('advanced',false,'error','rollout_off'); END IF;
  RETURN private.genuine_service_worker_discard_progress_648(p_batch_id, p_token, p_object_version, p_record_start, p_expected_offset, p_next_offset, p_expected_state, p_parser_state, p_reason, p_boundary, p_terminal_structure);
END;
$$;
CREATE OR REPLACE FUNCTION public.svc_genuine_worker_discard_progress_649(p_batch_id uuid, p_token uuid, p_object_version text, p_record_start bigint, p_expected_offset bigint, p_next_offset bigint, p_expected_state text, p_parser_state text, p_reason text, p_boundary boolean, p_terminal_structure boolean)
RETURNS jsonb LANGUAGE sql SECURITY INVOKER SET search_path='' AS $$
  SELECT private.genuine_service_worker_discard_progress_649(p_batch_id, p_token, p_object_version, p_record_start, p_expected_offset, p_next_offset, p_expected_state, p_parser_state, p_reason, p_boundary, p_terminal_structure)
$$;
ALTER FUNCTION private.genuine_service_worker_discard_progress_649(uuid, uuid, text, bigint, bigint, bigint, text, text, text, boolean, boolean) OWNER TO postgres;
ALTER FUNCTION public.svc_genuine_worker_discard_progress_649(uuid, uuid, text, bigint, bigint, bigint, text, text, text, boolean, boolean) OWNER TO postgres;
REVOKE ALL ON FUNCTION private.genuine_service_worker_discard_progress_649(uuid, uuid, text, bigint, bigint, bigint, text, text, text, boolean, boolean), public.svc_genuine_worker_discard_progress_649(uuid, uuid, text, bigint, bigint, bigint, text, text, text, boolean, boolean) FROM PUBLIC,anon,authenticated,service_role;
GRANT EXECUTE ON FUNCTION private.genuine_service_worker_discard_progress_649(uuid, uuid, text, bigint, bigint, bigint, text, text, text, boolean, boolean), public.svc_genuine_worker_discard_progress_649(uuid, uuid, text, bigint, bigint, bigint, text, text, text, boolean, boolean) TO service_role;

CREATE OR REPLACE FUNCTION private.genuine_service_worker_source_hash_checkpoint_649(p_batch_id uuid, p_token uuid, p_phase text, p_object_version text, p_expected_offset bigint, p_next_offset bigint, p_sha256_state_hex text, p_final_digest text)
RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path='' AS $$
BEGIN
  IF NOT private.genuine_rollout_locked_649() THEN RETURN jsonb_build_object('advanced',false,'error','rollout_off'); END IF;
  RETURN private.genuine_service_worker_source_hash_checkpoint_646(p_batch_id, p_token, p_phase, p_object_version, p_expected_offset, p_next_offset, p_sha256_state_hex, p_final_digest);
END;
$$;
CREATE OR REPLACE FUNCTION public.svc_genuine_worker_source_hash_checkpoint_649(p_batch_id uuid, p_token uuid, p_phase text, p_object_version text, p_expected_offset bigint, p_next_offset bigint, p_sha256_state_hex text, p_final_digest text)
RETURNS jsonb LANGUAGE sql SECURITY INVOKER SET search_path='' AS $$
  SELECT private.genuine_service_worker_source_hash_checkpoint_649(p_batch_id, p_token, p_phase, p_object_version, p_expected_offset, p_next_offset, p_sha256_state_hex, p_final_digest)
$$;
ALTER FUNCTION private.genuine_service_worker_source_hash_checkpoint_649(uuid, uuid, text, text, bigint, bigint, text, text) OWNER TO postgres;
ALTER FUNCTION public.svc_genuine_worker_source_hash_checkpoint_649(uuid, uuid, text, text, bigint, bigint, text, text) OWNER TO postgres;
REVOKE ALL ON FUNCTION private.genuine_service_worker_source_hash_checkpoint_649(uuid, uuid, text, text, bigint, bigint, text, text), public.svc_genuine_worker_source_hash_checkpoint_649(uuid, uuid, text, text, bigint, bigint, text, text) FROM PUBLIC,anon,authenticated,service_role;
GRANT EXECUTE ON FUNCTION private.genuine_service_worker_source_hash_checkpoint_649(uuid, uuid, text, text, bigint, bigint, text, text), public.svc_genuine_worker_source_hash_checkpoint_649(uuid, uuid, text, text, bigint, bigint, text, text) TO service_role;

CREATE OR REPLACE FUNCTION private.genuine_service_worker_insert_chunk_649(p_batch_id uuid, p_token uuid, p_expected_cursor integer, p_expected_byte bigint, p_next_byte bigint, p_rows jsonb)
RETURNS boolean LANGUAGE plpgsql SECURITY DEFINER SET search_path='' AS $$
BEGIN
  IF NOT private.genuine_rollout_locked_649() THEN RETURN false; END IF;
  RETURN private.genuine_service_worker_insert_chunk_645(p_batch_id, p_token, p_expected_cursor, p_expected_byte, p_next_byte, p_rows);
END;
$$;
CREATE OR REPLACE FUNCTION public.svc_genuine_worker_insert_chunk_649(p_batch_id uuid, p_token uuid, p_expected_cursor integer, p_expected_byte bigint, p_next_byte bigint, p_rows jsonb)
RETURNS boolean LANGUAGE sql SECURITY INVOKER SET search_path='' AS $$
  SELECT private.genuine_service_worker_insert_chunk_649(p_batch_id, p_token, p_expected_cursor, p_expected_byte, p_next_byte, p_rows)
$$;
ALTER FUNCTION private.genuine_service_worker_insert_chunk_649(uuid, uuid, integer, bigint, bigint, jsonb) OWNER TO postgres;
ALTER FUNCTION public.svc_genuine_worker_insert_chunk_649(uuid, uuid, integer, bigint, bigint, jsonb) OWNER TO postgres;
REVOKE ALL ON FUNCTION private.genuine_service_worker_insert_chunk_649(uuid, uuid, integer, bigint, bigint, jsonb), public.svc_genuine_worker_insert_chunk_649(uuid, uuid, integer, bigint, bigint, jsonb) FROM PUBLIC,anon,authenticated,service_role;
GRANT EXECUTE ON FUNCTION private.genuine_service_worker_insert_chunk_649(uuid, uuid, integer, bigint, bigint, jsonb), public.svc_genuine_worker_insert_chunk_649(uuid, uuid, integer, bigint, bigint, jsonb) TO service_role;

CREATE OR REPLACE FUNCTION private.genuine_service_worker_finish_validation_649(p_batch_id uuid, p_token uuid, p_digest text)
RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path='' AS $$
BEGIN
  IF NOT private.genuine_rollout_locked_649() THEN RETURN jsonb_build_object('state','paused'); END IF;
  RETURN private.genuine_service_worker_finish_validation_648(p_batch_id, p_token, p_digest);
END;
$$;
CREATE OR REPLACE FUNCTION public.svc_genuine_worker_finish_validation_649(p_batch_id uuid, p_token uuid, p_digest text)
RETURNS jsonb LANGUAGE sql SECURITY INVOKER SET search_path='' AS $$
  SELECT private.genuine_service_worker_finish_validation_649(p_batch_id, p_token, p_digest)
$$;
ALTER FUNCTION private.genuine_service_worker_finish_validation_649(uuid, uuid, text) OWNER TO postgres;
ALTER FUNCTION public.svc_genuine_worker_finish_validation_649(uuid, uuid, text) OWNER TO postgres;
REVOKE ALL ON FUNCTION private.genuine_service_worker_finish_validation_649(uuid, uuid, text), public.svc_genuine_worker_finish_validation_649(uuid, uuid, text) FROM PUBLIC,anon,authenticated,service_role;
GRANT EXECUTE ON FUNCTION private.genuine_service_worker_finish_validation_649(uuid, uuid, text), public.svc_genuine_worker_finish_validation_649(uuid, uuid, text) TO service_role;

CREATE OR REPLACE FUNCTION private.genuine_service_worker_complete_batch_649(p_batch_id uuid, p_token uuid, p_digest text)
RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path='' AS $$
BEGIN
  IF NOT private.genuine_rollout_locked_649() THEN RETURN jsonb_build_object('state','paused'); END IF;
  RETURN private.genuine_service_worker_complete_batch_646(p_batch_id, p_token, p_digest);
END;
$$;
CREATE OR REPLACE FUNCTION public.svc_genuine_worker_complete_batch_649(p_batch_id uuid, p_token uuid, p_digest text)
RETURNS jsonb LANGUAGE sql SECURITY INVOKER SET search_path='' AS $$
  SELECT private.genuine_service_worker_complete_batch_649(p_batch_id, p_token, p_digest)
$$;
ALTER FUNCTION private.genuine_service_worker_complete_batch_649(uuid, uuid, text) OWNER TO postgres;
ALTER FUNCTION public.svc_genuine_worker_complete_batch_649(uuid, uuid, text) OWNER TO postgres;
REVOKE ALL ON FUNCTION private.genuine_service_worker_complete_batch_649(uuid, uuid, text), public.svc_genuine_worker_complete_batch_649(uuid, uuid, text) FROM PUBLIC,anon,authenticated,service_role;
GRANT EXECUTE ON FUNCTION private.genuine_service_worker_complete_batch_649(uuid, uuid, text), public.svc_genuine_worker_complete_batch_649(uuid, uuid, text) TO service_role;

CREATE OR REPLACE FUNCTION private.genuine_service_worker_export_page_649(p_export_id uuid, p_token uuid, p_expected_cursor uuid)
RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path='' AS $$
BEGIN
  IF NOT private.genuine_rollout_locked_649() THEN RETURN jsonb_build_object('error','rollout_off'); END IF;
  RETURN private.genuine_service_worker_export_page_645(p_export_id, p_token, p_expected_cursor);
END;
$$;
CREATE OR REPLACE FUNCTION public.svc_genuine_worker_export_page_649(p_export_id uuid, p_token uuid, p_expected_cursor uuid)
RETURNS jsonb LANGUAGE sql SECURITY INVOKER SET search_path='' AS $$
  SELECT private.genuine_service_worker_export_page_649(p_export_id, p_token, p_expected_cursor)
$$;
ALTER FUNCTION private.genuine_service_worker_export_page_649(uuid, uuid, uuid) OWNER TO postgres;
ALTER FUNCTION public.svc_genuine_worker_export_page_649(uuid, uuid, uuid) OWNER TO postgres;
REVOKE ALL ON FUNCTION private.genuine_service_worker_export_page_649(uuid, uuid, uuid), public.svc_genuine_worker_export_page_649(uuid, uuid, uuid) FROM PUBLIC,anon,authenticated,service_role;
GRANT EXECUTE ON FUNCTION private.genuine_service_worker_export_page_649(uuid, uuid, uuid), public.svc_genuine_worker_export_page_649(uuid, uuid, uuid) TO service_role;

CREATE OR REPLACE FUNCTION private.genuine_service_worker_export_commit_part_649(p_export_id uuid, p_token uuid, p_expected_cursor uuid, p_end_cursor uuid, p_count integer, p_digest text, p_bytes bigint)
RETURNS boolean LANGUAGE plpgsql SECURITY DEFINER SET search_path='' AS $$
BEGIN
  IF NOT private.genuine_rollout_locked_649() THEN RETURN false; END IF;
  RETURN private.genuine_service_worker_export_commit_part_645(p_export_id, p_token, p_expected_cursor, p_end_cursor, p_count, p_digest, p_bytes);
END;
$$;
CREATE OR REPLACE FUNCTION public.svc_genuine_worker_export_commit_part_649(p_export_id uuid, p_token uuid, p_expected_cursor uuid, p_end_cursor uuid, p_count integer, p_digest text, p_bytes bigint)
RETURNS boolean LANGUAGE sql SECURITY INVOKER SET search_path='' AS $$
  SELECT private.genuine_service_worker_export_commit_part_649(p_export_id, p_token, p_expected_cursor, p_end_cursor, p_count, p_digest, p_bytes)
$$;
ALTER FUNCTION private.genuine_service_worker_export_commit_part_649(uuid, uuid, uuid, uuid, integer, text, bigint) OWNER TO postgres;
ALTER FUNCTION public.svc_genuine_worker_export_commit_part_649(uuid, uuid, uuid, uuid, integer, text, bigint) OWNER TO postgres;
REVOKE ALL ON FUNCTION private.genuine_service_worker_export_commit_part_649(uuid, uuid, uuid, uuid, integer, text, bigint), public.svc_genuine_worker_export_commit_part_649(uuid, uuid, uuid, uuid, integer, text, bigint) FROM PUBLIC,anon,authenticated,service_role;
GRANT EXECUTE ON FUNCTION private.genuine_service_worker_export_commit_part_649(uuid, uuid, uuid, uuid, integer, text, bigint), public.svc_genuine_worker_export_commit_part_649(uuid, uuid, uuid, uuid, integer, text, bigint) TO service_role;

CREATE OR REPLACE FUNCTION private.genuine_service_worker_prepare_assembly_649(p_export_id uuid, p_token uuid)
RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path='' AS $$
BEGIN
  IF NOT private.genuine_rollout_locked_649() THEN RETURN jsonb_build_object('prepared',false,'error','rollout_off'); END IF;
  RETURN private.genuine_service_worker_prepare_assembly_646(p_export_id, p_token);
END;
$$;
CREATE OR REPLACE FUNCTION public.svc_genuine_worker_prepare_assembly_649(p_export_id uuid, p_token uuid)
RETURNS jsonb LANGUAGE sql SECURITY INVOKER SET search_path='' AS $$
  SELECT private.genuine_service_worker_prepare_assembly_649(p_export_id, p_token)
$$;
ALTER FUNCTION private.genuine_service_worker_prepare_assembly_649(uuid, uuid) OWNER TO postgres;
ALTER FUNCTION public.svc_genuine_worker_prepare_assembly_649(uuid, uuid) OWNER TO postgres;
REVOKE ALL ON FUNCTION private.genuine_service_worker_prepare_assembly_649(uuid, uuid), public.svc_genuine_worker_prepare_assembly_649(uuid, uuid) FROM PUBLIC,anon,authenticated,service_role;
GRANT EXECUTE ON FUNCTION private.genuine_service_worker_prepare_assembly_649(uuid, uuid), public.svc_genuine_worker_prepare_assembly_649(uuid, uuid) TO service_role;

CREATE OR REPLACE FUNCTION private.genuine_service_worker_dispatch_assembly_649(p_export_id uuid, p_token uuid, p_attempt_started_at timestamptz, p_object_path text, p_expected_bytes bigint)
RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path='' AS $$
DECLARE j public.genuine_export_jobs%ROWTYPE; a private.genuine_export_assembly_646%ROWTYPE; rev bigint;
BEGIN
  -- Last database authorization before the external POST. There is never a
  -- positive replay: after this commits, an absent receipt is ambiguous.
  IF NOT private.genuine_rollout_locked_649() THEN RETURN jsonb_build_object('dispatched',false,'error','rollout_off'); END IF;
  SELECT revision INTO rev FROM private.genuine_rollout_state_649 WHERE singleton;
  j:=private.genuine_lock_export_641(p_export_id);
  IF NOT private.genuine_export_lease_646(j,p_token) OR NOT private.genuine_export_ready_646(j)
    OR p_object_path IS DISTINCT FROM j.business_id::text||'/'||j.id::text||'/codes.csv' THEN
    RETURN jsonb_build_object('dispatched',false,'error','stale_worker');
  END IF;
  SELECT * INTO a FROM private.genuine_export_assembly_646 WHERE export_id=j.id FOR UPDATE;
  IF NOT FOUND OR a.business_id IS DISTINCT FROM j.business_id OR a.provider_attempt_started_at IS NULL
    OR a.provider_attempt_started_at IS DISTINCT FROM p_attempt_started_at OR a.expected_bytes IS DISTINCT FROM p_expected_bytes
    OR p_expected_bytes IS NULL OR a.session_gone_at IS NOT NULL THEN RETURN jsonb_build_object('dispatched',false,'error','stale_worker'); END IF;
  IF a.provider_dispatched_at IS NOT NULL OR a.provider_locator IS NOT NULL THEN
    RETURN jsonb_build_object('dispatched',false,'error','dispatch_already_recorded');
  END IF;
  IF rev IS NULL OR rev<=0 OR a.assembly_offset<>0 OR a.verification_offset<>0 OR a.object_version IS NOT NULL THEN
    RETURN jsonb_build_object('dispatched',false,'error','stale_worker');
  END IF;
  UPDATE private.genuine_export_assembly_646 SET provider_dispatched_at=clock_timestamp(),dispatch_rollout_revision=rev
    WHERE export_id=j.id RETURNING * INTO a;
  RETURN jsonb_build_object('dispatched',true,'provider_dispatched_at',a.provider_dispatched_at,'dispatch_rollout_revision',a.dispatch_rollout_revision::text);
END;
$$;
CREATE OR REPLACE FUNCTION public.svc_genuine_worker_dispatch_assembly_649(p_export_id uuid, p_token uuid, p_attempt_started_at timestamptz, p_object_path text, p_expected_bytes bigint)
RETURNS jsonb LANGUAGE sql SECURITY INVOKER SET search_path='' AS $$
  SELECT private.genuine_service_worker_dispatch_assembly_649(p_export_id, p_token, p_attempt_started_at, p_object_path, p_expected_bytes)
$$;
ALTER FUNCTION private.genuine_service_worker_dispatch_assembly_649(uuid, uuid, timestamptz, text, bigint) OWNER TO postgres;
ALTER FUNCTION public.svc_genuine_worker_dispatch_assembly_649(uuid, uuid, timestamptz, text, bigint) OWNER TO postgres;
REVOKE ALL ON FUNCTION private.genuine_service_worker_dispatch_assembly_649(uuid, uuid, timestamptz, text, bigint), public.svc_genuine_worker_dispatch_assembly_649(uuid, uuid, timestamptz, text, bigint) FROM PUBLIC,anon,authenticated,service_role;
GRANT EXECUTE ON FUNCTION private.genuine_service_worker_dispatch_assembly_649(uuid, uuid, timestamptz, text, bigint), public.svc_genuine_worker_dispatch_assembly_649(uuid, uuid, timestamptz, text, bigint) TO service_role;

CREATE OR REPLACE FUNCTION private.genuine_service_worker_record_assembly_receipt_649(p_export_id uuid, p_token uuid, p_attempt_started_at timestamptz, p_dispatched_at timestamptz, p_dispatch_rollout_revision bigint, p_object_path text, p_expected_bytes bigint, p_provider_locator text)
RETURNS boolean LANGUAGE plpgsql SECURITY DEFINER SET search_path='' AS $$
DECLARE j public.genuine_export_jobs%ROWTYPE; a private.genuine_export_assembly_646%ROWTYPE;
BEGIN
  -- Take the same singleton lock first, but allow recording a known private
  -- response from one already-authorized POST even after OFF. This grants no
  -- provider append, verification, artifact publication or delivery authority.
  PERFORM private.genuine_rollout_locked_649();
  IF NOT EXISTS(SELECT 1 FROM private.genuine_rollout_state_649 WHERE singleton) THEN RETURN false; END IF;
  j:=private.genuine_lock_export_641(p_export_id);
  IF NOT private.genuine_export_lease_646(j,p_token) OR NOT private.genuine_export_ready_646(j)
    OR p_object_path IS DISTINCT FROM j.business_id::text||'/'||j.id::text||'/codes.csv' THEN RETURN false; END IF;
  SELECT * INTO a FROM private.genuine_export_assembly_646 WHERE export_id=j.id FOR UPDATE;
  IF NOT FOUND OR a.business_id IS DISTINCT FROM j.business_id OR a.provider_attempt_started_at IS NULL
    OR a.provider_attempt_started_at IS DISTINCT FROM p_attempt_started_at OR a.provider_dispatched_at IS NULL
    OR a.provider_dispatched_at IS DISTINCT FROM p_dispatched_at OR a.dispatch_rollout_revision IS DISTINCT FROM p_dispatch_rollout_revision
    OR a.expected_bytes IS DISTINCT FROM p_expected_bytes OR p_expected_bytes IS NULL OR a.session_gone_at IS NOT NULL THEN RETURN false; END IF;
  IF a.provider_locator IS NULL AND (a.assembly_offset<>0 OR a.verification_offset<>0 OR a.object_version IS NOT NULL) THEN RETURN false; END IF;
  -- Reuse the exact previous immutable locator and manifest checks. If the
  -- acknowledgement was lost, an exact locator replay remains safe.
  RETURN private.genuine_service_worker_begin_assembly_646(p_export_id,p_token,p_provider_locator,p_expected_bytes);
END;
$$;
CREATE OR REPLACE FUNCTION public.svc_genuine_worker_record_assembly_receipt_649(p_export_id uuid, p_token uuid, p_attempt_started_at timestamptz, p_dispatched_at timestamptz, p_dispatch_rollout_revision bigint, p_object_path text, p_expected_bytes bigint, p_provider_locator text)
RETURNS boolean LANGUAGE sql SECURITY INVOKER SET search_path='' AS $$
  SELECT private.genuine_service_worker_record_assembly_receipt_649(p_export_id, p_token, p_attempt_started_at, p_dispatched_at, p_dispatch_rollout_revision, p_object_path, p_expected_bytes, p_provider_locator)
$$;
ALTER FUNCTION private.genuine_service_worker_record_assembly_receipt_649(uuid, uuid, timestamptz, timestamptz, bigint, text, bigint, text) OWNER TO postgres;
ALTER FUNCTION public.svc_genuine_worker_record_assembly_receipt_649(uuid, uuid, timestamptz, timestamptz, bigint, text, bigint, text) OWNER TO postgres;
REVOKE ALL ON FUNCTION private.genuine_service_worker_record_assembly_receipt_649(uuid, uuid, timestamptz, timestamptz, bigint, text, bigint, text), public.svc_genuine_worker_record_assembly_receipt_649(uuid, uuid, timestamptz, timestamptz, bigint, text, bigint, text) FROM PUBLIC,anon,authenticated,service_role;
GRANT EXECUTE ON FUNCTION private.genuine_service_worker_record_assembly_receipt_649(uuid, uuid, timestamptz, timestamptz, bigint, text, bigint, text), public.svc_genuine_worker_record_assembly_receipt_649(uuid, uuid, timestamptz, timestamptz, bigint, text, bigint, text) TO service_role;

CREATE OR REPLACE FUNCTION private.genuine_service_worker_advance_assembly_649(p_export_id uuid, p_token uuid, p_expected_offset bigint, p_next_offset bigint, p_expected_part integer, p_expected_part_offset bigint, p_next_part integer, p_next_part_offset bigint)
RETURNS boolean LANGUAGE plpgsql SECURITY DEFINER SET search_path='' AS $$
BEGIN
  IF NOT private.genuine_rollout_locked_649() THEN RETURN false; END IF;
  RETURN private.genuine_service_worker_advance_assembly_646(p_export_id, p_token, p_expected_offset, p_next_offset, p_expected_part, p_expected_part_offset, p_next_part, p_next_part_offset);
END;
$$;
CREATE OR REPLACE FUNCTION public.svc_genuine_worker_advance_assembly_649(p_export_id uuid, p_token uuid, p_expected_offset bigint, p_next_offset bigint, p_expected_part integer, p_expected_part_offset bigint, p_next_part integer, p_next_part_offset bigint)
RETURNS boolean LANGUAGE sql SECURITY INVOKER SET search_path='' AS $$
  SELECT private.genuine_service_worker_advance_assembly_649(p_export_id, p_token, p_expected_offset, p_next_offset, p_expected_part, p_expected_part_offset, p_next_part, p_next_part_offset)
$$;
ALTER FUNCTION private.genuine_service_worker_advance_assembly_649(uuid, uuid, bigint, bigint, integer, bigint, integer, bigint) OWNER TO postgres;
ALTER FUNCTION public.svc_genuine_worker_advance_assembly_649(uuid, uuid, bigint, bigint, integer, bigint, integer, bigint) OWNER TO postgres;
REVOKE ALL ON FUNCTION private.genuine_service_worker_advance_assembly_649(uuid, uuid, bigint, bigint, integer, bigint, integer, bigint), public.svc_genuine_worker_advance_assembly_649(uuid, uuid, bigint, bigint, integer, bigint, integer, bigint) FROM PUBLIC,anon,authenticated,service_role;
GRANT EXECUTE ON FUNCTION private.genuine_service_worker_advance_assembly_649(uuid, uuid, bigint, bigint, integer, bigint, integer, bigint), public.svc_genuine_worker_advance_assembly_649(uuid, uuid, bigint, bigint, integer, bigint, integer, bigint) TO service_role;

CREATE OR REPLACE FUNCTION private.genuine_service_worker_verify_assembly_649(p_export_id uuid, p_token uuid, p_object_version text, p_expected_offset bigint, p_next_offset bigint, p_expected_part integer, p_expected_part_offset bigint, p_next_part integer, p_next_part_offset bigint, p_sha256_state_hex text, p_final_digest text)
RETURNS boolean LANGUAGE plpgsql SECURITY DEFINER SET search_path='' AS $$
BEGIN
  IF NOT private.genuine_rollout_locked_649() THEN RETURN false; END IF;
  RETURN private.genuine_service_worker_verify_assembly_646(p_export_id, p_token, p_object_version, p_expected_offset, p_next_offset, p_expected_part, p_expected_part_offset, p_next_part, p_next_part_offset, p_sha256_state_hex, p_final_digest);
END;
$$;
CREATE OR REPLACE FUNCTION public.svc_genuine_worker_verify_assembly_649(p_export_id uuid, p_token uuid, p_object_version text, p_expected_offset bigint, p_next_offset bigint, p_expected_part integer, p_expected_part_offset bigint, p_next_part integer, p_next_part_offset bigint, p_sha256_state_hex text, p_final_digest text)
RETURNS boolean LANGUAGE sql SECURITY INVOKER SET search_path='' AS $$
  SELECT private.genuine_service_worker_verify_assembly_649(p_export_id, p_token, p_object_version, p_expected_offset, p_next_offset, p_expected_part, p_expected_part_offset, p_next_part, p_next_part_offset, p_sha256_state_hex, p_final_digest)
$$;
ALTER FUNCTION private.genuine_service_worker_verify_assembly_649(uuid, uuid, text, bigint, bigint, integer, bigint, integer, bigint, text, text) OWNER TO postgres;
ALTER FUNCTION public.svc_genuine_worker_verify_assembly_649(uuid, uuid, text, bigint, bigint, integer, bigint, integer, bigint, text, text) OWNER TO postgres;
REVOKE ALL ON FUNCTION private.genuine_service_worker_verify_assembly_649(uuid, uuid, text, bigint, bigint, integer, bigint, integer, bigint, text, text), public.svc_genuine_worker_verify_assembly_649(uuid, uuid, text, bigint, bigint, integer, bigint, integer, bigint, text, text) FROM PUBLIC,anon,authenticated,service_role;
GRANT EXECUTE ON FUNCTION private.genuine_service_worker_verify_assembly_649(uuid, uuid, text, bigint, bigint, integer, bigint, integer, bigint, text, text), public.svc_genuine_worker_verify_assembly_649(uuid, uuid, text, bigint, bigint, integer, bigint, integer, bigint, text, text) TO service_role;

CREATE OR REPLACE FUNCTION private.genuine_service_worker_export_finish_649(p_export_id uuid, p_token uuid, p_digest text, p_bytes bigint)
RETURNS boolean LANGUAGE plpgsql SECURITY DEFINER SET search_path='' AS $$
BEGIN
  IF NOT private.genuine_rollout_locked_649() THEN RETURN false; END IF;
  RETURN private.genuine_service_worker_export_finish_646(p_export_id, p_token, p_digest, p_bytes);
END;
$$;
CREATE OR REPLACE FUNCTION public.svc_genuine_worker_export_finish_649(p_export_id uuid, p_token uuid, p_digest text, p_bytes bigint)
RETURNS boolean LANGUAGE sql SECURITY INVOKER SET search_path='' AS $$
  SELECT private.genuine_service_worker_export_finish_649(p_export_id, p_token, p_digest, p_bytes)
$$;
ALTER FUNCTION private.genuine_service_worker_export_finish_649(uuid, uuid, text, bigint) OWNER TO postgres;
ALTER FUNCTION public.svc_genuine_worker_export_finish_649(uuid, uuid, text, bigint) OWNER TO postgres;
REVOKE ALL ON FUNCTION private.genuine_service_worker_export_finish_649(uuid, uuid, text, bigint), public.svc_genuine_worker_export_finish_649(uuid, uuid, text, bigint) FROM PUBLIC,anon,authenticated,service_role;
GRANT EXECUTE ON FUNCTION private.genuine_service_worker_export_finish_649(uuid, uuid, text, bigint), public.svc_genuine_worker_export_finish_649(uuid, uuid, text, bigint) TO service_role;

CREATE OR REPLACE FUNCTION private.genuine_service_rollout_649()
RETURNS boolean LANGUAGE plpgsql SECURITY DEFINER SET search_path='' AS $$
BEGIN
  RETURN private.genuine_rollout_locked_649();
END;
$$;
CREATE OR REPLACE FUNCTION public.svc_genuine_rollout_649()
RETURNS boolean LANGUAGE sql SECURITY INVOKER SET search_path='' AS $$
  SELECT private.genuine_service_rollout_649()
$$;
ALTER FUNCTION private.genuine_service_rollout_649() OWNER TO postgres;
ALTER FUNCTION public.svc_genuine_rollout_649() OWNER TO postgres;
REVOKE ALL ON FUNCTION private.genuine_service_rollout_649(), public.svc_genuine_rollout_649() FROM PUBLIC,anon,authenticated,service_role;
GRANT EXECUTE ON FUNCTION private.genuine_service_rollout_649(), public.svc_genuine_rollout_649() TO service_role;

CREATE OR REPLACE FUNCTION private.genuine_service_confirm_upload_grant_649(p_business_id uuid, p_line_id uuid, p_batch_id uuid, p_actor uuid, p_token_valid_until timestamptz)
RETURNS boolean LANGUAGE plpgsql SECURITY DEFINER SET search_path='' AS $$
DECLARE j public.genuine_batch_jobs%ROWTYPE; duty private.genuine_import_cleanup_646%ROWTYPE;
BEGIN
  IF NOT private.genuine_rollout_locked_649() THEN RETURN false; END IF;
  j:=private.genuine_lock_batch_641(p_batch_id);
  IF j.batch_id IS NULL OR j.business_id IS DISTINCT FROM p_business_id OR j.product_line_id IS DISTINCT FROM p_line_id
    OR j.admitted_by IS DISTINCT FROM p_actor OR j.phase<>'awaiting_upload'
    OR NOT COALESCE(private.genuine_job_publishable_641(j),false)
    OR p_token_valid_until IS NULL OR p_token_valid_until<=clock_timestamp()
    OR j.upload_token_valid_until IS NULL OR p_token_valid_until>j.upload_token_valid_until THEN RETURN false; END IF;
  SELECT * INTO duty FROM private.genuine_import_cleanup_646 WHERE batch_id=p_batch_id FOR UPDATE;
  RETURN FOUND AND duty.business_id=p_business_id AND duty.product_line_id=p_line_id
    AND duty.source_path=p_business_id::text||'/'||p_batch_id::text||'/source.csv'
    AND duty.upload_token_valid_until=j.upload_token_valid_until AND duty.parent_deleted_at IS NULL AND duty.object_deleted_at IS NULL;
END;
$$;
CREATE OR REPLACE FUNCTION public.svc_genuine_confirm_upload_grant_649(p_business_id uuid, p_line_id uuid, p_batch_id uuid, p_actor uuid, p_token_valid_until timestamptz)
RETURNS boolean LANGUAGE sql SECURITY INVOKER SET search_path='' AS $$
  SELECT private.genuine_service_confirm_upload_grant_649(p_business_id, p_line_id, p_batch_id, p_actor, p_token_valid_until)
$$;
ALTER FUNCTION private.genuine_service_confirm_upload_grant_649(uuid, uuid, uuid, uuid, timestamptz) OWNER TO postgres;
ALTER FUNCTION public.svc_genuine_confirm_upload_grant_649(uuid, uuid, uuid, uuid, timestamptz) OWNER TO postgres;
REVOKE ALL ON FUNCTION private.genuine_service_confirm_upload_grant_649(uuid, uuid, uuid, uuid, timestamptz), public.svc_genuine_confirm_upload_grant_649(uuid, uuid, uuid, uuid, timestamptz) FROM PUBLIC,anon,authenticated,service_role;
GRANT EXECUTE ON FUNCTION private.genuine_service_confirm_upload_grant_649(uuid, uuid, uuid, uuid, timestamptz), public.svc_genuine_confirm_upload_grant_649(uuid, uuid, uuid, uuid, timestamptz) TO service_role;

CREATE OR REPLACE FUNCTION private.genuine_service_worker_claim_batch_649(p_maintenance_only boolean)
RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path='' AS $$
DECLARE j public.genuine_batch_jobs%ROWTYPE; previous public.genuine_batch_jobs%ROWTYPE; competing uuid; maintenance boolean;
BEGIN
  maintenance:=NOT private.genuine_rollout_locked_649();
  maintenance:=maintenance OR COALESCE(p_maintenance_only,true);
  -- Job-only claim: no brand lock acquired while a job lock is held.
  SELECT x.* INTO j FROM public.genuine_batch_jobs x
    WHERE (x.phase IN ('completed_cleanup','failed_cleanup')
       OR (x.phase IN ('awaiting_upload','validating','inserting') AND NOT COALESCE(private.genuine_job_publishable_641(x),false))
       OR (NOT maintenance AND x.phase IN ('validating','inserting')))
      AND (x.cleanup_deferred_until IS NULL OR x.cleanup_deferred_until<=clock_timestamp())
      AND (x.lease_token IS NULL OR x.lease_until<=clock_timestamp())
      AND NOT EXISTS(SELECT 1 FROM public.genuine_batch_jobs y WHERE y.business_id=x.business_id AND y.batch_id<>x.batch_id
        AND y.lease_token IS NOT NULL AND y.lease_until>clock_timestamp())
    ORDER BY x.created_at,x.batch_id FOR UPDATE OF x SKIP LOCKED LIMIT 1;
  IF NOT FOUND THEN RETURN NULL; END IF;

  -- The M641 unique lease includes expired rows. A valid paused job may
  -- therefore otherwise starve an eligible cleanup in the same brand.
  -- Release at most the one expired conflicting lease, under its own lock;
  -- skip a contended row and never steal a current lease.
  SELECT y.batch_id INTO competing FROM public.genuine_batch_jobs y WHERE y.business_id=j.business_id
    AND y.batch_id<>j.batch_id AND y.lease_token IS NOT NULL;
  IF FOUND THEN
    SELECT * INTO previous FROM public.genuine_batch_jobs WHERE batch_id=competing FOR UPDATE SKIP LOCKED;
    IF NOT FOUND OR previous.lease_token IS NULL OR previous.lease_until>clock_timestamp() THEN RETURN NULL; END IF;
    UPDATE public.genuine_batch_jobs SET lease_token=NULL,lease_until=NULL WHERE batch_id=competing;
  END IF;
  BEGIN
    UPDATE public.genuine_batch_jobs SET lease_token=private.genuine_lease_nonce_645(),
      lease_until=clock_timestamp()+interval '2 minutes',cleanup_deferred_until=NULL WHERE batch_id=j.batch_id RETURNING * INTO j;
  EXCEPTION WHEN unique_violation THEN RETURN NULL;
  END;
  RETURN jsonb_build_object('batch_id',j.batch_id,'lease_token',j.lease_token,'lease_until',j.lease_until,'maintenance_only',maintenance);
END;
$$;
CREATE OR REPLACE FUNCTION public.svc_genuine_worker_claim_batch_649(p_maintenance_only boolean)
RETURNS jsonb LANGUAGE sql SECURITY INVOKER SET search_path='' AS $$
  SELECT private.genuine_service_worker_claim_batch_649(p_maintenance_only)
$$;
ALTER FUNCTION private.genuine_service_worker_claim_batch_649(boolean) OWNER TO postgres;
ALTER FUNCTION public.svc_genuine_worker_claim_batch_649(boolean) OWNER TO postgres;
REVOKE ALL ON FUNCTION private.genuine_service_worker_claim_batch_649(boolean), public.svc_genuine_worker_claim_batch_649(boolean) FROM PUBLIC,anon,authenticated,service_role;
GRANT EXECUTE ON FUNCTION private.genuine_service_worker_claim_batch_649(boolean), public.svc_genuine_worker_claim_batch_649(boolean) TO service_role;

CREATE OR REPLACE FUNCTION private.genuine_service_worker_batch_context_649(p_batch_id uuid, p_token uuid, p_maintenance_only boolean)
RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path='' AS $$
DECLARE j public.genuine_batch_jobs%ROWTYPE; maintenance boolean; context jsonb;
BEGIN
  maintenance:=NOT private.genuine_rollout_locked_649();
  maintenance:=maintenance OR COALESCE(p_maintenance_only,true);
  j:=private.genuine_lock_batch_641(p_batch_id);
  IF NOT COALESCE(private.genuine_job_current_641(j,p_token),false) THEN RETURN NULL; END IF;
  IF maintenance AND j.phase IN ('awaiting_upload','validating','inserting')
    AND COALESCE(private.genuine_job_publishable_641(j),false) THEN RETURN NULL; END IF;
  context:=private.genuine_service_worker_batch_context_648(p_batch_id,p_token);
  IF context IS NULL THEN RETURN NULL; END IF;
  RETURN context||jsonb_build_object('maintenance_only',maintenance);
END;
$$;
CREATE OR REPLACE FUNCTION public.svc_genuine_worker_batch_context_649(p_batch_id uuid, p_token uuid, p_maintenance_only boolean)
RETURNS jsonb LANGUAGE sql SECURITY INVOKER SET search_path='' AS $$
  SELECT private.genuine_service_worker_batch_context_649(p_batch_id, p_token, p_maintenance_only)
$$;
ALTER FUNCTION private.genuine_service_worker_batch_context_649(uuid, uuid, boolean) OWNER TO postgres;
ALTER FUNCTION public.svc_genuine_worker_batch_context_649(uuid, uuid, boolean) OWNER TO postgres;
REVOKE ALL ON FUNCTION private.genuine_service_worker_batch_context_649(uuid, uuid, boolean), public.svc_genuine_worker_batch_context_649(uuid, uuid, boolean) FROM PUBLIC,anon,authenticated,service_role;
GRANT EXECUTE ON FUNCTION private.genuine_service_worker_batch_context_649(uuid, uuid, boolean), public.svc_genuine_worker_batch_context_649(uuid, uuid, boolean) TO service_role;

CREATE OR REPLACE FUNCTION private.genuine_service_worker_fail_batch_649(p_batch_id uuid, p_token uuid, p_reason text, p_error_count integer, p_errors jsonb, p_maintenance_only boolean)
RETURNS boolean LANGUAGE plpgsql SECURITY DEFINER SET search_path='' AS $$
DECLARE j public.genuine_batch_jobs%ROWTYPE; maintenance boolean; publishable boolean;
BEGIN
  maintenance:=NOT private.genuine_rollout_locked_649();
  maintenance:=maintenance OR COALESCE(p_maintenance_only,true);
  j:=private.genuine_lock_batch_641(p_batch_id);
  IF NOT COALESCE(private.genuine_job_current_641(j,p_token),false) THEN RETURN false; END IF;
  publishable:=COALESCE(private.genuine_job_publishable_641(j),false);
  IF (maintenance OR p_reason='authority_or_deadline') AND publishable THEN RETURN false; END IF;
  IF maintenance AND (p_reason IS DISTINCT FROM 'authority_or_deadline' OR p_error_count IS DISTINCT FROM 0 OR p_errors IS NOT NULL) THEN RETURN false; END IF;
  RETURN private.genuine_service_worker_fail_batch_645(p_batch_id,p_token,p_reason,p_error_count,p_errors);
END;
$$;
CREATE OR REPLACE FUNCTION public.svc_genuine_worker_fail_batch_649(p_batch_id uuid, p_token uuid, p_reason text, p_error_count integer, p_errors jsonb, p_maintenance_only boolean)
RETURNS boolean LANGUAGE sql SECURITY INVOKER SET search_path='' AS $$
  SELECT private.genuine_service_worker_fail_batch_649(p_batch_id, p_token, p_reason, p_error_count, p_errors, p_maintenance_only)
$$;
ALTER FUNCTION private.genuine_service_worker_fail_batch_649(uuid, uuid, text, integer, jsonb, boolean) OWNER TO postgres;
ALTER FUNCTION public.svc_genuine_worker_fail_batch_649(uuid, uuid, text, integer, jsonb, boolean) OWNER TO postgres;
REVOKE ALL ON FUNCTION private.genuine_service_worker_fail_batch_649(uuid, uuid, text, integer, jsonb, boolean), public.svc_genuine_worker_fail_batch_649(uuid, uuid, text, integer, jsonb, boolean) FROM PUBLIC,anon,authenticated,service_role;
GRANT EXECUTE ON FUNCTION private.genuine_service_worker_fail_batch_649(uuid, uuid, text, integer, jsonb, boolean), public.svc_genuine_worker_fail_batch_649(uuid, uuid, text, integer, jsonb, boolean) TO service_role;

CREATE OR REPLACE FUNCTION private.genuine_service_worker_claim_export_649(p_maintenance_only boolean)
RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path='' AS $$
DECLARE j public.genuine_export_jobs%ROWTYPE; maintenance boolean;
BEGIN
  maintenance:=NOT private.genuine_rollout_locked_649();
  maintenance:=maintenance OR COALESCE(p_maintenance_only,true);
  SELECT x.* INTO j FROM public.genuine_export_jobs x WHERE
    (x.state='failed' OR (x.state='complete' AND (x.expires_at<=clock_timestamp() OR NOT private.genuine_export_owner_641(x)))
     OR (x.state='queued' AND (NOT maintenance OR x.expires_at<=clock_timestamp() OR NOT private.genuine_export_owner_641(x))))
    AND (x.lease_token IS NULL OR x.lease_until<=clock_timestamp())
    ORDER BY x.created_at,x.id FOR UPDATE OF x SKIP LOCKED LIMIT 1;
  IF NOT FOUND THEN RETURN NULL; END IF;
  UPDATE public.genuine_export_jobs SET lease_token=private.genuine_lease_nonce_645(),lease_until=clock_timestamp()+interval '2 minutes'
    WHERE id=j.id RETURNING * INTO j;
  RETURN to_jsonb(j)||jsonb_build_object('owner_current',private.genuine_export_owner_641(j),'maintenance_only',maintenance);
END;
$$;
CREATE OR REPLACE FUNCTION public.svc_genuine_worker_claim_export_649(p_maintenance_only boolean)
RETURNS jsonb LANGUAGE sql SECURITY INVOKER SET search_path='' AS $$
  SELECT private.genuine_service_worker_claim_export_649(p_maintenance_only)
$$;
ALTER FUNCTION private.genuine_service_worker_claim_export_649(boolean) OWNER TO postgres;
ALTER FUNCTION public.svc_genuine_worker_claim_export_649(boolean) OWNER TO postgres;
REVOKE ALL ON FUNCTION private.genuine_service_worker_claim_export_649(boolean), public.svc_genuine_worker_claim_export_649(boolean) FROM PUBLIC,anon,authenticated,service_role;
GRANT EXECUTE ON FUNCTION private.genuine_service_worker_claim_export_649(boolean), public.svc_genuine_worker_claim_export_649(boolean) TO service_role;

CREATE OR REPLACE FUNCTION private.genuine_service_worker_export_assembly_context_649(p_export_id uuid, p_token uuid, p_maintenance_only boolean)
RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path='' AS $$
DECLARE j public.genuine_export_jobs%ROWTYPE; a private.genuine_export_assembly_646%ROWTYPE; context jsonb; maintenance boolean;
BEGIN
  maintenance:=NOT private.genuine_rollout_locked_649();
  maintenance:=maintenance OR COALESCE(p_maintenance_only,true);
  j:=private.genuine_lock_export_641(p_export_id);
  IF NOT private.genuine_export_lease_646(j,p_token) THEN RETURN NULL; END IF;
  IF maintenance AND NOT private.genuine_export_cleanup_ready_646(j)
    AND NOT (j.state='queued' AND (j.expires_at<=clock_timestamp() OR NOT private.genuine_export_owner_641(j))) THEN RETURN NULL; END IF;
  context:=private.genuine_service_worker_export_assembly_context_646(p_export_id,p_token);
  IF context IS NULL THEN RETURN NULL; END IF;
  SELECT * INTO a FROM private.genuine_export_assembly_646 WHERE export_id=j.id;
  IF NOT FOUND OR a.business_id IS DISTINCT FROM j.business_id THEN RETURN NULL; END IF;
  RETURN context||jsonb_build_object('maintenance_only',maintenance,'provider_dispatched_at',a.provider_dispatched_at,'dispatch_rollout_revision',a.dispatch_rollout_revision::text);
END;
$$;
CREATE OR REPLACE FUNCTION public.svc_genuine_worker_export_assembly_context_649(p_export_id uuid, p_token uuid, p_maintenance_only boolean)
RETURNS jsonb LANGUAGE sql SECURITY INVOKER SET search_path='' AS $$
  SELECT private.genuine_service_worker_export_assembly_context_649(p_export_id, p_token, p_maintenance_only)
$$;
ALTER FUNCTION private.genuine_service_worker_export_assembly_context_649(uuid, uuid, boolean) OWNER TO postgres;
ALTER FUNCTION public.svc_genuine_worker_export_assembly_context_649(uuid, uuid, boolean) OWNER TO postgres;
REVOKE ALL ON FUNCTION private.genuine_service_worker_export_assembly_context_649(uuid, uuid, boolean), public.svc_genuine_worker_export_assembly_context_649(uuid, uuid, boolean) FROM PUBLIC,anon,authenticated,service_role;
GRANT EXECUTE ON FUNCTION private.genuine_service_worker_export_assembly_context_649(uuid, uuid, boolean), public.svc_genuine_worker_export_assembly_context_649(uuid, uuid, boolean) TO service_role;

CREATE OR REPLACE FUNCTION private.genuine_service_worker_export_parts_649(p_export_id uuid, p_token uuid, p_after integer, p_limit integer, p_maintenance_only boolean)
RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path='' AS $$
DECLARE j public.genuine_export_jobs%ROWTYPE; maintenance boolean;
BEGIN
  maintenance:=NOT private.genuine_rollout_locked_649();
  maintenance:=maintenance OR COALESCE(p_maintenance_only,true);
  j:=private.genuine_lock_export_641(p_export_id);
  IF NOT private.genuine_export_lease_646(j,p_token) THEN RETURN NULL; END IF;
  IF maintenance AND NOT private.genuine_export_cleanup_ready_646(j) THEN RETURN NULL; END IF;
  RETURN private.genuine_service_worker_export_parts_645(p_export_id,p_token,p_after,p_limit);
END;
$$;
CREATE OR REPLACE FUNCTION public.svc_genuine_worker_export_parts_649(p_export_id uuid, p_token uuid, p_after integer, p_limit integer, p_maintenance_only boolean)
RETURNS jsonb LANGUAGE sql SECURITY INVOKER SET search_path='' AS $$
  SELECT private.genuine_service_worker_export_parts_649(p_export_id, p_token, p_after, p_limit, p_maintenance_only)
$$;
ALTER FUNCTION private.genuine_service_worker_export_parts_649(uuid, uuid, integer, integer, boolean) OWNER TO postgres;
ALTER FUNCTION public.svc_genuine_worker_export_parts_649(uuid, uuid, integer, integer, boolean) OWNER TO postgres;
REVOKE ALL ON FUNCTION private.genuine_service_worker_export_parts_649(uuid, uuid, integer, integer, boolean), public.svc_genuine_worker_export_parts_649(uuid, uuid, integer, integer, boolean) FROM PUBLIC,anon,authenticated,service_role;
GRANT EXECUTE ON FUNCTION private.genuine_service_worker_export_parts_649(uuid, uuid, integer, integer, boolean), public.svc_genuine_worker_export_parts_649(uuid, uuid, integer, integer, boolean) TO service_role;

CREATE OR REPLACE FUNCTION private.genuine_service_worker_export_fail_649(p_export_id uuid, p_token uuid, p_maintenance_only boolean)
RETURNS boolean LANGUAGE plpgsql SECURITY DEFINER SET search_path='' AS $$
DECLARE j public.genuine_export_jobs%ROWTYPE; maintenance boolean;
BEGIN
  maintenance:=NOT private.genuine_rollout_locked_649();
  maintenance:=maintenance OR COALESCE(p_maintenance_only,true);
  j:=private.genuine_lock_export_641(p_export_id);
  IF NOT private.genuine_export_lease_646(j,p_token) THEN RETURN false; END IF;
  IF maintenance AND j.state='queued' AND private.genuine_export_owner_641(j) AND j.expires_at>clock_timestamp() THEN RETURN false; END IF;
  RETURN private.genuine_service_worker_export_fail_645(p_export_id,p_token);
END;
$$;
CREATE OR REPLACE FUNCTION public.svc_genuine_worker_export_fail_649(p_export_id uuid, p_token uuid, p_maintenance_only boolean)
RETURNS boolean LANGUAGE sql SECURITY INVOKER SET search_path='' AS $$
  SELECT private.genuine_service_worker_export_fail_649(p_export_id, p_token, p_maintenance_only)
$$;
ALTER FUNCTION private.genuine_service_worker_export_fail_649(uuid, uuid, boolean) OWNER TO postgres;
ALTER FUNCTION public.svc_genuine_worker_export_fail_649(uuid, uuid, boolean) OWNER TO postgres;
REVOKE ALL ON FUNCTION private.genuine_service_worker_export_fail_649(uuid, uuid, boolean), public.svc_genuine_worker_export_fail_649(uuid, uuid, boolean) FROM PUBLIC,anon,authenticated,service_role;
GRANT EXECUTE ON FUNCTION private.genuine_service_worker_export_fail_649(uuid, uuid, boolean), public.svc_genuine_worker_export_fail_649(uuid, uuid, boolean) TO service_role;

CREATE OR REPLACE FUNCTION private.genuine_service_check_v2_649(p_business_id uuid, p_genuine_hash text, p_promo_hash text, p_phone_key text, p_promo_phone text, p_inbound_message_id text, p_mode text, p_age_answer text)
RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path='' AS $$
BEGIN
  IF NOT private.genuine_rollout_locked_649() THEN RETURN jsonb_build_object('result','rollout_off','replay',false); END IF;
  RETURN private.genuine_check_v2(p_business_id,p_genuine_hash,p_promo_hash,p_phone_key,p_promo_phone,p_inbound_message_id,p_mode,p_age_answer);
END;
$$;
CREATE OR REPLACE FUNCTION public.svc_genuine_check_v2_649(p_business_id uuid, p_genuine_hash text, p_promo_hash text, p_phone_key text, p_promo_phone text, p_inbound_message_id text, p_mode text, p_age_answer text)
RETURNS jsonb LANGUAGE sql SECURITY INVOKER SET search_path='' AS $$
  SELECT private.genuine_service_check_v2_649(p_business_id, p_genuine_hash, p_promo_hash, p_phone_key, p_promo_phone, p_inbound_message_id, p_mode, p_age_answer)
$$;
ALTER FUNCTION private.genuine_service_check_v2_649(uuid, text, text, text, text, text, text, text) OWNER TO postgres;
ALTER FUNCTION public.svc_genuine_check_v2_649(uuid, text, text, text, text, text, text, text) OWNER TO postgres;
REVOKE ALL ON FUNCTION private.genuine_service_check_v2_649(uuid, text, text, text, text, text, text, text), public.svc_genuine_check_v2_649(uuid, text, text, text, text, text, text, text) FROM PUBLIC,anon,authenticated,service_role;
GRANT EXECUTE ON FUNCTION private.genuine_service_check_v2_649(uuid, text, text, text, text, text, text, text), public.svc_genuine_check_v2_649(uuid, text, text, text, text, text, text, text) TO service_role;

CREATE OR REPLACE FUNCTION private.genuine_service_worker_claim_orphan_assembly_649()
RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path='' AS $$
DECLARE answer jsonb; a private.genuine_export_assembly_646%ROWTYPE;
BEGIN
  -- Existing fenced orphan claim holds only the registry row and performs
  -- no new provider work. Expose dispatch (not prepare) time for cleanup.
  answer:=private.genuine_service_worker_claim_orphan_assembly_646();
  IF answer IS NULL THEN RETURN NULL; END IF;
  SELECT * INTO a FROM private.genuine_export_assembly_646 WHERE export_id=(answer->>'export_id')::uuid;
  IF NOT FOUND OR a.orphan_lease_token IS DISTINCT FROM (answer->>'lease_token')::uuid THEN RETURN NULL; END IF;
  RETURN answer||jsonb_build_object('provider_dispatched_at',a.provider_dispatched_at,'dispatch_rollout_revision',a.dispatch_rollout_revision::text);
END;
$$;
CREATE OR REPLACE FUNCTION public.svc_genuine_worker_claim_orphan_assembly_649()
RETURNS jsonb LANGUAGE sql SECURITY INVOKER SET search_path='' AS $$
  SELECT private.genuine_service_worker_claim_orphan_assembly_649()
$$;
ALTER FUNCTION private.genuine_service_worker_claim_orphan_assembly_649() OWNER TO postgres;
ALTER FUNCTION public.svc_genuine_worker_claim_orphan_assembly_649() OWNER TO postgres;
REVOKE ALL ON FUNCTION private.genuine_service_worker_claim_orphan_assembly_649(), public.svc_genuine_worker_claim_orphan_assembly_649() FROM PUBLIC,anon,authenticated,service_role;
GRANT EXECUTE ON FUNCTION private.genuine_service_worker_claim_orphan_assembly_649(), public.svc_genuine_worker_claim_orphan_assembly_649() TO service_role;

DO $verify$
DECLARE f record; n integer:=0; signature text; rel text;
BEGIN
  FOR f IN SELECT p.oid,p.prosecdef,p.proowner,p.proconfig,s.nspname FROM pg_proc p JOIN pg_namespace s ON s.oid=p.pronamespace
      WHERE (s.nspname='public' AND p.proname LIKE 'svc_genuine_%_649')
        OR (s.nspname='private' AND p.proname LIKE 'genuine_service_%_649') LOOP
    n:=n+1;
    IF f.proowner<>'postgres'::regrole OR f.prosecdef IS DISTINCT FROM (f.nspname='private')
      OR f.proconfig IS DISTINCT FROM ARRAY['search_path=""'] OR has_function_privilege('anon',f.oid,'EXECUTE')
      OR has_function_privilege('authenticated',f.oid,'EXECUTE') OR NOT has_function_privilege('service_role',f.oid,'EXECUTE')
      OR EXISTS(SELECT 1 FROM aclexplode(COALESCE((SELECT proacl FROM pg_proc WHERE oid=f.oid),acldefault('f',f.proowner))) a
        WHERE a.grantee NOT IN (f.proowner,'service_role'::regrole) OR a.is_grantable) THEN
      RAISE EXCEPTION 'M649 unexpected facade authority: %',f.oid::regprocedure;
    END IF;
  END LOOP;
  IF n<>74 THEN RAISE EXCEPTION 'M649 facade inventory differs'; END IF;
  FOREACH signature IN ARRAY ARRAY[
    'private.genuine_service_create_line_645(uuid, uuid, text, text, date, text, date, text, text, text, integer, boolean)',
    'public.svc_genuine_create_line_645(uuid, uuid, text, text, date, text, date, text, text, text, integer, boolean)',
    'private.genuine_service_edit_line_645(uuid, uuid, uuid, text, text, date, text, date, text, text, text, integer, boolean)',
    'public.svc_genuine_edit_line_645(uuid, uuid, uuid, text, text, date, text, date, text, text, text, integer, boolean)',
    'private.genuine_service_admit_batch_646(uuid, uuid, uuid, uuid, text, integer)',
    'public.svc_genuine_admit_batch_646(uuid, uuid, uuid, uuid, text, integer)',
    'private.genuine_service_upload_grant_646(uuid, uuid, uuid, uuid)',
    'public.svc_genuine_upload_grant_646(uuid, uuid, uuid, uuid)',
    'private.genuine_service_finalize_upload_645(uuid, uuid, uuid, uuid, bigint, text, text)',
    'public.svc_genuine_finalize_upload_645(uuid, uuid, uuid, uuid, bigint, text, text)',
    'private.genuine_service_upload_status_646(uuid, uuid, uuid, uuid)',
    'public.svc_genuine_upload_status_646(uuid, uuid, uuid, uuid)',
    'private.genuine_service_void_line_645(uuid, uuid, uuid, bigint, boolean)',
    'public.svc_genuine_void_line_645(uuid, uuid, uuid, bigint, boolean)',
    'private.genuine_service_void_batch_645(uuid, uuid, uuid, uuid)',
    'public.svc_genuine_void_batch_645(uuid, uuid, uuid, uuid)',
    'private.genuine_service_void_item_645(uuid, uuid, uuid, uuid, uuid)',
    'public.svc_genuine_void_item_645(uuid, uuid, uuid, uuid, uuid)',
    'private.genuine_service_request_export_645(uuid, uuid, uuid, uuid, uuid)',
    'public.svc_genuine_request_export_645(uuid, uuid, uuid, uuid, uuid)',
    'private.genuine_service_export_audit_link_645(uuid, uuid, uuid, timestamptz)',
    'public.svc_genuine_export_audit_link_645(uuid, uuid, uuid, timestamptz)',
    'private.genuine_service_export_confirm_link_645(uuid, uuid, uuid, uuid)',
    'public.svc_genuine_export_confirm_link_645(uuid, uuid, uuid, uuid)',
    'private.genuine_service_worker_validate_chunk_648(uuid, uuid, integer, bigint, bigint, jsonb)',
    'public.svc_genuine_worker_validate_chunk_648(uuid, uuid, integer, bigint, bigint, jsonb)',
    'private.genuine_service_worker_discard_progress_648(uuid, uuid, text, bigint, bigint, bigint, text, text, text, boolean, boolean)',
    'public.svc_genuine_worker_discard_progress_648(uuid, uuid, text, bigint, bigint, bigint, text, text, text, boolean, boolean)',
    'private.genuine_service_worker_source_hash_checkpoint_646(uuid, uuid, text, text, bigint, bigint, text, text)',
    'public.svc_genuine_worker_source_hash_checkpoint_646(uuid, uuid, text, text, bigint, bigint, text, text)',
    'private.genuine_service_worker_insert_chunk_645(uuid, uuid, integer, bigint, bigint, jsonb)',
    'public.svc_genuine_worker_insert_chunk_645(uuid, uuid, integer, bigint, bigint, jsonb)',
    'private.genuine_service_worker_finish_validation_648(uuid, uuid, text)',
    'public.svc_genuine_worker_finish_validation_648(uuid, uuid, text)',
    'private.genuine_service_worker_complete_batch_646(uuid, uuid, text)',
    'public.svc_genuine_worker_complete_batch_646(uuid, uuid, text)',
    'private.genuine_service_worker_export_page_645(uuid, uuid, uuid)',
    'public.svc_genuine_worker_export_page_645(uuid, uuid, uuid)',
    'private.genuine_service_worker_export_commit_part_645(uuid, uuid, uuid, uuid, integer, text, bigint)',
    'public.svc_genuine_worker_export_commit_part_645(uuid, uuid, uuid, uuid, integer, text, bigint)',
    'private.genuine_service_worker_prepare_assembly_646(uuid, uuid)',
    'public.svc_genuine_worker_prepare_assembly_646(uuid, uuid)',
    'private.genuine_service_worker_begin_assembly_646(uuid, uuid, text, bigint)',
    'public.svc_genuine_worker_begin_assembly_646(uuid, uuid, text, bigint)',
    'private.genuine_service_worker_advance_assembly_646(uuid, uuid, bigint, bigint, integer, bigint, integer, bigint)',
    'public.svc_genuine_worker_advance_assembly_646(uuid, uuid, bigint, bigint, integer, bigint, integer, bigint)',
    'private.genuine_service_worker_verify_assembly_646(uuid, uuid, text, bigint, bigint, integer, bigint, integer, bigint, text, text)',
    'public.svc_genuine_worker_verify_assembly_646(uuid, uuid, text, bigint, bigint, integer, bigint, integer, bigint, text, text)',
    'private.genuine_service_worker_export_finish_646(uuid, uuid, text, bigint)',
    'public.svc_genuine_worker_export_finish_646(uuid, uuid, text, bigint)',
    'private.genuine_service_worker_claim_batch_645()',
    'public.svc_genuine_worker_claim_batch_645()',
    'private.genuine_service_worker_batch_context_648(uuid, uuid)',
    'public.svc_genuine_worker_batch_context_648(uuid, uuid)',
    'private.genuine_service_worker_fail_batch_645(uuid, uuid, text, integer, jsonb)',
    'public.svc_genuine_worker_fail_batch_645(uuid, uuid, text, integer, jsonb)',
    'private.genuine_service_worker_claim_export_645()',
    'public.svc_genuine_worker_claim_export_645()',
    'private.genuine_service_worker_export_assembly_context_646(uuid, uuid)',
    'public.svc_genuine_worker_export_assembly_context_646(uuid, uuid)',
    'private.genuine_service_worker_export_parts_645(uuid, uuid, integer, integer)',
    'public.svc_genuine_worker_export_parts_645(uuid, uuid, integer, integer)',
    'private.genuine_service_worker_export_fail_645(uuid, uuid)',
    'public.svc_genuine_worker_export_fail_645(uuid, uuid)',
    'private.genuine_service_worker_claim_orphan_assembly_646()',
    'public.svc_genuine_worker_claim_orphan_assembly_646()',
    'private.genuine_check_v2(uuid,text,text,text,text,text,text,text)',
    'public.svc_genuine_check_v2(uuid,text,text,text,text,text,text,text)',
    'private.genuine_rollout_locked_649()','private.genuine_set_rollout_649(boolean,uuid,text)','private.genuine_rollout_unused_649()'
  ] LOOP
    IF has_function_privilege('service_role',signature,'EXECUTE') OR has_function_privilege('authenticated',signature,'EXECUTE')
      OR has_function_privilege('anon',signature,'EXECUTE') THEN RAISE EXCEPTION 'M649 obsolete or owner-only authority callable: %',signature; END IF;
  END LOOP;
  FOREACH rel IN ARRAY ARRAY['private.genuine_rollout_state_649','private.genuine_rollout_audit_649'] LOOP
    IF NOT EXISTS(SELECT 1 FROM pg_class WHERE oid=rel::regclass AND relrowsecurity AND relowner='postgres'::regrole)
      OR has_table_privilege('service_role',rel,'SELECT,INSERT,UPDATE,DELETE,TRUNCATE,REFERENCES,TRIGGER')
      OR has_table_privilege('authenticated',rel,'SELECT,INSERT,UPDATE,DELETE,TRUNCATE,REFERENCES,TRIGGER')
      OR has_table_privilege('anon',rel,'SELECT,INSERT,UPDATE,DELETE,TRUNCATE,REFERENCES,TRIGGER') THEN
      RAISE EXCEPTION 'M649 unexpected rollout table authority';
    END IF;
  END LOOP;
  IF NOT EXISTS(SELECT 1 FROM private.genuine_rollout_state_649 WHERE singleton AND NOT enabled AND revision=0)
    OR EXISTS(SELECT 1 FROM private.genuine_rollout_audit_649) THEN RAISE EXCEPTION 'M649 initial rollout must be off'; END IF;
END $verify$;
COMMIT;
