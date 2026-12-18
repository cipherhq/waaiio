-- M646: bounded resumable Verify scan and artifact checkpoint authority.
-- No provider access or activation. Older migration bytes are immutable.
BEGIN;
SET LOCAL lock_timeout='5s';
DO $preflight$
BEGIN
  IF to_regprocedure('private.genuine_facade_unused_645()') IS NULL THEN RAISE EXCEPTION 'M646 requires M645'; END IF;
  IF NOT private.genuine_facade_unused_645() THEN RAISE EXCEPTION 'M646 requires unused inactive Verify'; END IF;
END $preflight$;

ALTER TABLE public.genuine_batch_jobs ADD COLUMN IF NOT EXISTS scan_cursor integer NOT NULL DEFAULT 0,
  ADD COLUMN IF NOT EXISTS scan_byte bigint NOT NULL DEFAULT 0,
  ADD COLUMN IF NOT EXISTS scan_error_count integer NOT NULL DEFAULT 0,
  ADD COLUMN IF NOT EXISTS scan_errors jsonb NOT NULL DEFAULT '[]'::jsonb,
  ADD COLUMN IF NOT EXISTS scan_hash_offset bigint NOT NULL DEFAULT 0,
  ADD COLUMN IF NOT EXISTS scan_hash_state_hex text,
  ADD COLUMN IF NOT EXISTS scan_hash_digest text,
  ADD COLUMN IF NOT EXISTS insert_hash_offset bigint NOT NULL DEFAULT 0,
  ADD COLUMN IF NOT EXISTS insert_hash_state_hex text,
  ADD COLUMN IF NOT EXISTS insert_hash_digest text;
ALTER TABLE public.genuine_batch_jobs DROP CONSTRAINT IF EXISTS genuine_scan_checkpoint_646;
ALTER TABLE public.genuine_batch_jobs ADD CONSTRAINT genuine_scan_checkpoint_646 CHECK (
  scan_cursor BETWEEN 0 AND 5000000 AND scan_byte>=0 AND (object_bytes IS NULL OR scan_byte<=object_bytes)
  AND scan_error_count BETWEEN 0 AND 5000001 AND scan_error_count<=scan_cursor+1
  AND jsonb_typeof(scan_errors)='array' AND jsonb_array_length(scan_errors)=least(scan_error_count,100)
  AND scan_hash_offset BETWEEN 0 AND scan_byte AND insert_hash_offset BETWEEN 0 AND insertion_byte
  AND (scan_hash_state_hex IS NULL OR scan_hash_state_hex ~ '^[0-9a-f]{64}$')
  AND (insert_hash_state_hex IS NULL OR insert_hash_state_hex ~ '^[0-9a-f]{64}$')
  AND (scan_hash_digest IS NULL OR (scan_hash_digest=object_digest AND scan_hash_offset=object_bytes AND scan_hash_state_hex IS NULL))
  AND (insert_hash_digest IS NULL OR (insert_hash_digest=object_digest AND insert_hash_offset=object_bytes AND insert_hash_state_hex IS NULL))
);

-- Durable cleanup duty deliberately has no cascading FK to the export job.
-- Only the owner may inspect or change it, including the opaque worker locator.
CREATE TABLE IF NOT EXISTS private.genuine_export_assembly_646 (
  export_id uuid PRIMARY KEY, business_id uuid NOT NULL, export_expires_at timestamptz NOT NULL,
  created_at timestamptz NOT NULL DEFAULT clock_timestamp(), parent_deleted_at timestamptz, last_worker_lease_until timestamptz,
  provider_attempt_started_at timestamptz, provider_locator text, expected_bytes bigint,
  assembly_offset bigint NOT NULL DEFAULT 0, assembly_next_part integer NOT NULL DEFAULT 1, assembly_part_offset bigint NOT NULL DEFAULT 0,
  verification_offset bigint NOT NULL DEFAULT 0, verification_next_part integer NOT NULL DEFAULT 1, verification_part_offset bigint NOT NULL DEFAULT 0,
  verification_state_hex text, object_version text, verification_digest text,
  session_gone_at timestamptz, artifact_deleted_at timestamptz, parts_deleted_at timestamptz,
  orphan_lease_token uuid, orphan_lease_until timestamptz,
  CHECK (expected_bytes IS NULL OR expected_bytes>0),
  CHECK ((expected_bytes IS NULL)=(provider_attempt_started_at IS NULL)),
  CHECK (provider_locator IS NULL OR (provider_attempt_started_at IS NOT NULL AND length(provider_locator)<=1024)),
  CHECK (assembly_offset>=0 AND verification_offset>=0 AND verification_offset<=assembly_offset
    AND (expected_bytes IS NOT NULL OR assembly_offset=0) AND (expected_bytes IS NULL OR assembly_offset<=expected_bytes)),
  CHECK (assembly_next_part>=1 AND verification_next_part>=1 AND assembly_part_offset>=0 AND verification_part_offset>=0),
  CHECK (verification_state_hex IS NULL OR verification_state_hex ~ '^[0-9a-f]{64}$'),
  CHECK (verification_digest IS NULL OR (verification_digest ~ '^[0-9a-f]{64}$' AND verification_offset=expected_bytes AND verification_state_hex IS NULL)),
  CHECK (object_version IS NULL OR length(btrim(object_version)) BETWEEN 1 AND 200),
  CHECK ((orphan_lease_token IS NULL)=(orphan_lease_until IS NULL)),
  CHECK ((session_gone_at IS NULL)=(artifact_deleted_at IS NULL) AND (session_gone_at IS NULL)=(parts_deleted_at IS NULL))
);
ALTER TABLE private.genuine_export_assembly_646 OWNER TO postgres;
ALTER TABLE private.genuine_export_assembly_646 ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON TABLE private.genuine_export_assembly_646 FROM PUBLIC,anon,authenticated,service_role;
CREATE INDEX IF NOT EXISTS genuine_orphan_assembly_ready_646 ON private.genuine_export_assembly_646(parent_deleted_at,created_at,export_id)
  WHERE session_gone_at IS NULL;

CREATE OR REPLACE FUNCTION private.genuine_export_duty_646()
RETURNS trigger LANGUAGE plpgsql SECURITY DEFINER SET search_path='' AS $$
BEGIN
  IF TG_OP='INSERT' THEN
    INSERT INTO private.genuine_export_assembly_646(export_id,business_id,export_expires_at) VALUES(NEW.id,NEW.business_id,NEW.expires_at);
    RETURN NEW;
  END IF;
  -- Preserve the prior worker lease and a bounded post-delete grace before
  -- any orphan worker can reconcile storage.
  UPDATE private.genuine_export_assembly_646 SET parent_deleted_at=clock_timestamp(),last_worker_lease_until=OLD.lease_until
    WHERE export_id=OLD.id AND business_id=OLD.business_id;
  RETURN OLD;
END; $$;
ALTER FUNCTION private.genuine_export_duty_646() OWNER TO postgres;
REVOKE ALL ON FUNCTION private.genuine_export_duty_646() FROM PUBLIC,anon,authenticated,service_role;
DROP TRIGGER IF EXISTS genuine_export_duty_insert_646 ON public.genuine_export_jobs;
CREATE TRIGGER genuine_export_duty_insert_646 AFTER INSERT ON public.genuine_export_jobs FOR EACH ROW EXECUTE FUNCTION private.genuine_export_duty_646();
DROP TRIGGER IF EXISTS genuine_export_duty_delete_646 ON public.genuine_export_jobs;
CREATE TRIGGER genuine_export_duty_delete_646 BEFORE DELETE ON public.genuine_export_jobs FOR EACH ROW EXECUTE FUNCTION private.genuine_export_duty_646();

-- A browser upload capability may outlive a deleted job. Keep only its
-- canonical object identity and cleanup duty outside cascading tenant rows.
CREATE TABLE IF NOT EXISTS private.genuine_import_cleanup_646 (
  batch_id uuid PRIMARY KEY, business_id uuid NOT NULL, product_line_id uuid NOT NULL,
  source_path text NOT NULL, upload_token_valid_until timestamptz NOT NULL,
  created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  parent_deleted_at timestamptz, last_worker_lease_until timestamptz,
  object_deleted_at timestamptz, orphan_lease_token uuid, orphan_lease_until timestamptz,
  CHECK (source_path=business_id::text||'/'||batch_id::text||'/source.csv'),
  CHECK (isfinite(upload_token_valid_until)),
  CHECK ((orphan_lease_token IS NULL)=(orphan_lease_until IS NULL))
);
ALTER TABLE private.genuine_import_cleanup_646 OWNER TO postgres;
ALTER TABLE private.genuine_import_cleanup_646 ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON TABLE private.genuine_import_cleanup_646 FROM PUBLIC,anon,authenticated,service_role;
CREATE INDEX IF NOT EXISTS genuine_orphan_import_ready_646 ON private.genuine_import_cleanup_646(upload_token_valid_until,parent_deleted_at,batch_id)
  WHERE object_deleted_at IS NULL;
CREATE OR REPLACE FUNCTION private.genuine_import_parent_delete_646()
RETURNS trigger LANGUAGE plpgsql SECURITY DEFINER SET search_path='' AS $$
BEGIN
  UPDATE private.genuine_import_cleanup_646 SET parent_deleted_at=clock_timestamp(),last_worker_lease_until=OLD.lease_until
    WHERE batch_id=OLD.batch_id AND business_id=OLD.business_id AND product_line_id=OLD.product_line_id;
  RETURN OLD;
END; $$;
ALTER FUNCTION private.genuine_import_parent_delete_646() OWNER TO postgres;
REVOKE ALL ON FUNCTION private.genuine_import_parent_delete_646() FROM PUBLIC,anon,authenticated,service_role;
DROP TRIGGER IF EXISTS genuine_import_parent_delete_646 ON public.genuine_batch_jobs;
CREATE TRIGGER genuine_import_parent_delete_646 BEFORE DELETE ON public.genuine_batch_jobs
  FOR EACH ROW EXECUTE FUNCTION private.genuine_import_parent_delete_646();

-- Only fixed size hash state is persisted at whole SHA-256 input blocks.
-- The worker verifies actual immutable provider bytes independently.
CREATE OR REPLACE FUNCTION private.genuine_hash_step_646(p_offset bigint,p_size bigint,p_state text,p_digest text)
RETURNS boolean LANGUAGE sql IMMUTABLE SECURITY INVOKER SET search_path='' AS $$
  SELECT COALESCE(p_offset>0 AND p_offset<=p_size AND (
    (p_offset<p_size AND p_offset%64=0 AND p_state ~ '^[0-9a-f]{64}$' AND p_digest IS NULL)
    OR (p_offset=p_size AND p_state IS NULL AND p_digest ~ '^[0-9a-f]{64}$')),false)
$$;
CREATE OR REPLACE FUNCTION private.genuine_merge_errors_646(p_old jsonb,p_new jsonb)
RETURNS jsonb LANGUAGE sql IMMUTABLE SECURITY INVOKER SET search_path='' AS $$
  SELECT COALESCE(jsonb_agg(x.v ORDER BY (x.v->>'row')::integer),'[]'::jsonb)
  FROM (SELECT v FROM jsonb_array_elements(p_old||p_new) v ORDER BY (v->>'row')::integer LIMIT 100) x
$$;
CREATE OR REPLACE FUNCTION private.genuine_export_lease_646(j public.genuine_export_jobs,p_token uuid)
RETURNS boolean LANGUAGE sql STABLE SECURITY INVOKER SET search_path='' AS $$
  SELECT COALESCE(j.id IS NOT NULL AND p_token IS NOT NULL AND j.lease_token=p_token AND j.lease_until>clock_timestamp(),false)
$$;
CREATE OR REPLACE FUNCTION private.genuine_export_ready_646(j public.genuine_export_jobs)
RETURNS boolean LANGUAGE sql STABLE SECURITY INVOKER SET search_path='' AS $$
  SELECT COALESCE(j.id IS NOT NULL AND j.state='queued' AND private.genuine_export_owner_641(j)
    AND j.expires_at>clock_timestamp() AND j.exported_rows=j.expected_rows AND j.part_count>0
    AND NOT EXISTS(SELECT 1 FROM private.genuine_export_members_641(j)),false)
$$;
CREATE OR REPLACE FUNCTION private.genuine_export_cleanup_ready_646(j public.genuine_export_jobs)
RETURNS boolean LANGUAGE sql STABLE SECURITY INVOKER SET search_path='' AS $$
  SELECT COALESCE(j.id IS NOT NULL AND (j.state='failed' OR (j.state='complete' AND
    (j.expires_at<=clock_timestamp() OR NOT private.genuine_export_owner_641(j)))),false)
$$;
CREATE OR REPLACE FUNCTION private.genuine_export_manifest_bytes_646(j public.genuine_export_jobs)
RETURNS bigint LANGUAGE sql STABLE SECURITY INVOKER SET search_path='' AS $$
  SELECT CASE WHEN count(*)=j.part_count AND min(part_number)=1 AND max(part_number)=j.part_count
    AND sum(row_count)=j.expected_rows AND count(*) FILTER(WHERE deleted_at IS NOT NULL)=0 THEN sum(object_bytes)::bigint END
  FROM public.genuine_export_parts WHERE export_id=j.id AND business_id=j.business_id
$$;

-- Verify cursor geometry against precisely the traversed committed parts.
-- next_part=part_count+1, offset=0 represents the end of the manifest.
CREATE OR REPLACE FUNCTION private.genuine_export_cursor_646(j public.genuine_export_jobs,p_from integer,p_from_offset bigint,p_to integer,p_to_offset bigint,p_delta bigint)
RETURNS boolean LANGUAGE plpgsql STABLE SECURITY INVOKER SET search_path='' AS $$
DECLARE from_bytes bigint; to_bytes bigint; traversed numeric; part_total bigint;
BEGIN
  IF p_from IS NULL OR p_to IS NULL OR p_from_offset IS NULL OR p_to_offset IS NULL OR p_delta IS NULL
    OR p_from<1 OR p_from>j.part_count OR p_to<p_from OR p_to>j.part_count+1 OR p_to-p_from>1000
    OR p_from_offset<0 OR p_to_offset<0 OR p_delta<=0 THEN RETURN false; END IF;
  SELECT object_bytes INTO from_bytes FROM public.genuine_export_parts WHERE export_id=j.id AND business_id=j.business_id
    AND part_number=p_from AND deleted_at IS NULL;
  IF from_bytes IS NULL OR p_from_offset>=from_bytes THEN RETURN false; END IF;
  IF p_to=j.part_count+1 THEN
    IF p_to_offset<>0 THEN RETURN false; END IF;
  ELSE
    SELECT object_bytes INTO to_bytes FROM public.genuine_export_parts WHERE export_id=j.id AND business_id=j.business_id
      AND part_number=p_to AND deleted_at IS NULL;
    IF to_bytes IS NULL OR p_to_offset>=to_bytes THEN RETURN false; END IF;
  END IF;
  SELECT COALESCE(sum(object_bytes),0),count(*) INTO traversed,part_total FROM public.genuine_export_parts
    WHERE export_id=j.id AND business_id=j.business_id AND part_number>=p_from AND part_number<p_to AND deleted_at IS NULL;
  RETURN part_total=p_to-p_from AND traversed-p_from_offset+p_to_offset=p_delta;
END; $$;

-- The parsed dependency blocks M645 rollback while M646 still exists.
CREATE OR REPLACE FUNCTION private.genuine_worker_unused_646()
RETURNS boolean LANGUAGE sql STABLE SECURITY INVOKER SET search_path=''
BEGIN ATOMIC
  SELECT private.genuine_facade_unused_645()
    AND NOT EXISTS(SELECT 1 FROM private.genuine_export_assembly_646)
    AND NOT EXISTS(SELECT 1 FROM private.genuine_import_cleanup_646)
    AND NOT EXISTS(SELECT 1 FROM public.genuine_batch_jobs WHERE scan_cursor<>0 OR scan_hash_offset<>0 OR insert_hash_offset<>0);
END;
ALTER FUNCTION private.genuine_hash_step_646(bigint,bigint,text,text) OWNER TO postgres;
REVOKE ALL ON FUNCTION private.genuine_hash_step_646(bigint,bigint,text,text) FROM PUBLIC,anon,authenticated,service_role;
ALTER FUNCTION private.genuine_merge_errors_646(jsonb,jsonb) OWNER TO postgres;
REVOKE ALL ON FUNCTION private.genuine_merge_errors_646(jsonb,jsonb) FROM PUBLIC,anon,authenticated,service_role;
ALTER FUNCTION private.genuine_export_lease_646(public.genuine_export_jobs,uuid) OWNER TO postgres;
REVOKE ALL ON FUNCTION private.genuine_export_lease_646(public.genuine_export_jobs,uuid) FROM PUBLIC,anon,authenticated,service_role;
ALTER FUNCTION private.genuine_export_ready_646(public.genuine_export_jobs) OWNER TO postgres;
REVOKE ALL ON FUNCTION private.genuine_export_ready_646(public.genuine_export_jobs) FROM PUBLIC,anon,authenticated,service_role;
ALTER FUNCTION private.genuine_export_cleanup_ready_646(public.genuine_export_jobs) OWNER TO postgres;
REVOKE ALL ON FUNCTION private.genuine_export_cleanup_ready_646(public.genuine_export_jobs) FROM PUBLIC,anon,authenticated,service_role;
ALTER FUNCTION private.genuine_export_manifest_bytes_646(public.genuine_export_jobs) OWNER TO postgres;
REVOKE ALL ON FUNCTION private.genuine_export_manifest_bytes_646(public.genuine_export_jobs) FROM PUBLIC,anon,authenticated,service_role;
ALTER FUNCTION private.genuine_export_cursor_646(public.genuine_export_jobs,integer,bigint,integer,bigint,bigint) OWNER TO postgres;
REVOKE ALL ON FUNCTION private.genuine_export_cursor_646(public.genuine_export_jobs,integer,bigint,integer,bigint,bigint) FROM PUBLIC,anon,authenticated,service_role;
ALTER FUNCTION private.genuine_worker_unused_646() OWNER TO postgres;
REVOKE ALL ON FUNCTION private.genuine_worker_unused_646() FROM PUBLIC,anon,authenticated,service_role;
REVOKE ALL ON FUNCTION private.genuine_service_worker_validate_chunk_645(uuid,uuid,integer,bigint,bigint,jsonb),public.svc_genuine_worker_validate_chunk_645(uuid,uuid,integer,bigint,bigint,jsonb) FROM PUBLIC,anon,authenticated,service_role;
REVOKE ALL ON FUNCTION private.genuine_service_worker_finish_validation_645(uuid,uuid,text),public.svc_genuine_worker_finish_validation_645(uuid,uuid,text) FROM PUBLIC,anon,authenticated,service_role;
REVOKE ALL ON FUNCTION private.genuine_service_worker_complete_batch_645(uuid,uuid,text),public.svc_genuine_worker_complete_batch_645(uuid,uuid,text) FROM PUBLIC,anon,authenticated,service_role;
REVOKE ALL ON FUNCTION private.genuine_service_worker_batch_context_645(uuid,uuid),public.svc_genuine_worker_batch_context_645(uuid,uuid) FROM PUBLIC,anon,authenticated,service_role;
REVOKE ALL ON FUNCTION private.genuine_service_worker_export_complete_645(uuid,uuid,text,bigint),public.svc_genuine_worker_export_complete_645(uuid,uuid,text,bigint) FROM PUBLIC,anon,authenticated,service_role;
REVOKE ALL ON FUNCTION private.genuine_service_worker_export_cleanup_645(uuid,uuid,integer,boolean),public.svc_genuine_worker_export_cleanup_645(uuid,uuid,integer,boolean) FROM PUBLIC,anon,authenticated,service_role;

CREATE OR REPLACE FUNCTION private.genuine_service_worker_batch_context_646(p_batch_id uuid, p_token uuid)
RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path='' AS $$
DECLARE context jsonb; j public.genuine_batch_jobs%ROWTYPE;
BEGIN
  context:=private.genuine_service_worker_batch_context_645(p_batch_id,p_token);
  IF context IS NULL THEN RETURN NULL; END IF;
  SELECT * INTO j FROM public.genuine_batch_jobs WHERE batch_id=p_batch_id;
  RETURN context||jsonb_build_object('scan_cursor',j.scan_cursor,'scan_byte',j.scan_byte,
    'scan_error_count',j.scan_error_count,'scan_errors',j.scan_errors,
    'scan_hash_offset',j.scan_hash_offset,'scan_hash_state_hex',j.scan_hash_state_hex,'scan_hash_verified',j.scan_hash_digest IS NOT NULL,
    'insert_hash_offset',j.insert_hash_offset,'insert_hash_state_hex',j.insert_hash_state_hex,'insert_hash_verified',j.insert_hash_digest IS NOT NULL);
END;
$$;
CREATE OR REPLACE FUNCTION public.svc_genuine_worker_batch_context_646(p_batch_id uuid, p_token uuid)
RETURNS jsonb LANGUAGE sql SECURITY INVOKER SET search_path='' AS $$
  SELECT private.genuine_service_worker_batch_context_646(p_batch_id, p_token)
$$;
ALTER FUNCTION private.genuine_service_worker_batch_context_646(uuid, uuid) OWNER TO postgres;
ALTER FUNCTION public.svc_genuine_worker_batch_context_646(uuid, uuid) OWNER TO postgres;
REVOKE ALL ON FUNCTION private.genuine_service_worker_batch_context_646(uuid, uuid), public.svc_genuine_worker_batch_context_646(uuid, uuid) FROM PUBLIC,anon,authenticated,service_role;
GRANT EXECUTE ON FUNCTION private.genuine_service_worker_batch_context_646(uuid, uuid), public.svc_genuine_worker_batch_context_646(uuid, uuid) TO service_role;

CREATE OR REPLACE FUNCTION private.genuine_service_worker_validate_chunk_646(p_batch_id uuid, p_token uuid, p_expected_cursor integer, p_expected_byte bigint, p_next_byte bigint, p_rows jsonb)
RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path='' AS $$
DECLARE j public.genuine_batch_jobs%ROWTYPE; n integer; error_count integer; errors jsonb; valid_count integer; summary jsonb;
BEGIN
  j:=private.genuine_lock_batch_641(p_batch_id);
  IF NOT COALESCE(private.genuine_job_current_641(j,p_token),false) OR NOT COALESCE(private.genuine_job_publishable_641(j),false)
    OR j.phase<>'validating' OR j.scan_cursor IS DISTINCT FROM p_expected_cursor OR j.scan_byte IS DISTINCT FROM p_expected_byte THEN
    RETURN jsonb_build_object('advanced',false,'error','stale_worker');
  END IF;
  IF p_next_byte IS NULL OR p_next_byte<=p_expected_byte OR p_next_byte>j.object_bytes OR jsonb_typeof(p_rows) IS DISTINCT FROM 'array' THEN
    RETURN jsonb_build_object('advanced',false,'error','invalid_chunk');
  END IF;
  n:=jsonb_array_length(p_rows);
  IF n>1000 OR EXISTS(SELECT 1 FROM jsonb_array_elements(p_rows) WITH ORDINALITY x(v,i)
    WHERE jsonb_typeof(v) IS DISTINCT FROM 'object' OR jsonb_typeof(v->'row_number') IS DISTINCT FROM 'number'
      OR CASE WHEN jsonb_typeof(v->'row_number')='number' THEN (v->>'row_number')::numeric<>p_expected_cursor+i ELSE true END
      OR NOT ( (v ?& ARRAY['row_number','reason'] AND v-'row_number'-'reason'='{}'::jsonb
          AND jsonb_typeof(v->'reason')='string' AND COALESCE(v->>'reason','') IN ('invalid_csv','invalid_code','row_limit'))
        OR (v ?& ARRAY['row_number','item_hash','promo_hash'] AND v-'row_number'-'item_hash'-'promo_hash'='{}'::jsonb
          AND jsonb_typeof(v->'item_hash')='string' AND jsonb_typeof(v->'promo_hash')='string'
          AND COALESCE(v->>'item_hash','') ~ '^[0-9a-f]{64}$' AND COALESCE(v->>'promo_hash','') ~ '^[0-9a-f]{64}$'
          AND v->>'item_hash'<>v->>'promo_hash') )) THEN
    RETURN jsonb_build_object('advanced',false,'error','invalid_rows');
  END IF;
  -- The worker may attest exactly one actual overflow record after the cap.
  -- Never scan or persist an unbounded row count from an oversized file.
  IF p_expected_cursor+n>5000000 THEN
    IF p_expected_cursor<>5000000 OR n<>1 OR (p_rows->0->>'reason') IS DISTINCT FROM 'row_limit' THEN
      RETURN jsonb_build_object('advanced',false,'error','scan_limit');
    END IF;
    summary:=private.genuine_merge_errors_646(j.scan_errors,jsonb_build_array(jsonb_build_object('row',5000001,'reason','row_limit')));
    IF NOT private.genuine_fail_batch_641(p_batch_id,p_token,'row_limit',j.scan_error_count+1,summary) THEN
      RETURN jsonb_build_object('advanced',false,'error','stale_worker');
    END IF;
    UPDATE public.genuine_batch_jobs SET scan_error_count=scan_error_count+1,scan_errors=summary WHERE batch_id=p_batch_id;
    RETURN jsonb_build_object('advanced',true,'state','failed');
  END IF;
  -- Each ordinal enters exactly one outcome. Prior accepted hashes and later
  -- duplicate positions are recognized without retaining raw input.
  WITH parsed AS (
    SELECT (v->>'row_number')::integer AS row_number,v->>'item_hash' AS item_hash,v->>'promo_hash' AS promo_hash,v->>'reason' AS supplied_reason,
      row_number() OVER(PARTITION BY v->>'item_hash' ORDER BY (v->>'row_number')::integer) AS occurrence
    FROM jsonb_array_elements(p_rows) v
  ), classified AS MATERIALIZED (
    SELECT q.*,CASE WHEN q.row_number>j.reserved_rows THEN 'row_limit'
      WHEN q.supplied_reason IS NOT NULL THEN q.supplied_reason
      WHEN q.occurrence>1 OR EXISTS(SELECT 1 FROM public.genuine_validation_rows s WHERE s.batch_id=p_batch_id AND s.item_hash=q.item_hash) THEN 'duplicate_code'
      WHEN EXISTS(SELECT 1 FROM public.genuine_item_codes c WHERE c.business_id=j.business_id AND c.normalized_code_hash=q.item_hash) THEN 'existing_code'
      WHEN EXISTS(SELECT 1 FROM public.promo_campaign_codes c JOIN public.promo_campaigns p ON p.id=c.campaign_id AND p.business_id=c.business_id
        WHERE c.business_id=j.business_id AND c.normalized_code_hash=q.promo_hash AND p.status IN ('active','scheduled') AND c.status IN ('unused','claimed')) THEN 'promo_conflict'
      END AS reason FROM parsed q
  ), inserted AS (
    INSERT INTO public.genuine_validation_rows(business_id,batch_id,row_number,item_hash,promo_hash)
      SELECT j.business_id,p_batch_id,row_number,item_hash,promo_hash FROM classified WHERE reason IS NULL RETURNING row_number
  )
  SELECT (SELECT count(*)::integer FROM classified WHERE reason IS NOT NULL),
    (SELECT COALESCE(jsonb_agg(jsonb_build_object('row',q.row_number,'reason',q.reason) ORDER BY q.row_number),'[]'::jsonb)
     FROM (SELECT row_number,reason FROM classified WHERE reason IS NOT NULL ORDER BY row_number LIMIT 100) q),
    (SELECT count(*)::integer FROM inserted)
    INTO error_count,errors,valid_count;
  summary:=private.genuine_merge_errors_646(j.scan_errors,errors);
  UPDATE public.genuine_batch_jobs SET scan_cursor=scan_cursor+n,scan_byte=p_next_byte,
    validation_cursor=validation_cursor+valid_count,scan_error_count=scan_error_count+error_count,scan_errors=summary
    WHERE batch_id=p_batch_id;
  RETURN jsonb_build_object('advanced',true);
END;
$$;
CREATE OR REPLACE FUNCTION public.svc_genuine_worker_validate_chunk_646(p_batch_id uuid, p_token uuid, p_expected_cursor integer, p_expected_byte bigint, p_next_byte bigint, p_rows jsonb)
RETURNS jsonb LANGUAGE sql SECURITY INVOKER SET search_path='' AS $$
  SELECT private.genuine_service_worker_validate_chunk_646(p_batch_id, p_token, p_expected_cursor, p_expected_byte, p_next_byte, p_rows)
$$;
ALTER FUNCTION private.genuine_service_worker_validate_chunk_646(uuid, uuid, integer, bigint, bigint, jsonb) OWNER TO postgres;
ALTER FUNCTION public.svc_genuine_worker_validate_chunk_646(uuid, uuid, integer, bigint, bigint, jsonb) OWNER TO postgres;
REVOKE ALL ON FUNCTION private.genuine_service_worker_validate_chunk_646(uuid, uuid, integer, bigint, bigint, jsonb), public.svc_genuine_worker_validate_chunk_646(uuid, uuid, integer, bigint, bigint, jsonb) FROM PUBLIC,anon,authenticated,service_role;
GRANT EXECUTE ON FUNCTION private.genuine_service_worker_validate_chunk_646(uuid, uuid, integer, bigint, bigint, jsonb), public.svc_genuine_worker_validate_chunk_646(uuid, uuid, integer, bigint, bigint, jsonb) TO service_role;

CREATE OR REPLACE FUNCTION private.genuine_service_worker_source_hash_checkpoint_646(p_batch_id uuid, p_token uuid, p_phase text, p_object_version text, p_expected_offset bigint, p_next_offset bigint, p_sha256_state_hex text, p_final_digest text)
RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path='' AS $$
DECLARE j public.genuine_batch_jobs%ROWTYPE; actual_offset bigint; available_byte bigint; already_verified text;
BEGIN
  j:=private.genuine_lock_batch_641(p_batch_id);
  IF NOT COALESCE(private.genuine_job_current_641(j,p_token),false) OR NOT COALESCE(private.genuine_job_publishable_641(j),false)
    OR p_phase NOT IN ('validating','inserting') OR j.phase IS DISTINCT FROM p_phase OR j.object_version IS NULL
    OR j.object_version IS DISTINCT FROM p_object_version THEN RETURN jsonb_build_object('advanced',false,'error','stale_worker'); END IF;
  IF p_phase='validating' THEN
    actual_offset:=j.scan_hash_offset; available_byte:=j.scan_byte; already_verified:=j.scan_hash_digest;
  ELSE
    actual_offset:=j.insert_hash_offset; available_byte:=j.insertion_byte; already_verified:=j.insert_hash_digest;
  END IF;
  IF actual_offset IS DISTINCT FROM p_expected_offset OR already_verified IS NOT NULL OR p_next_offset IS NULL
    OR p_next_offset<=actual_offset OR p_next_offset>available_byte OR
    NOT private.genuine_hash_step_646(p_next_offset,j.object_bytes,p_sha256_state_hex,p_final_digest) THEN
    RETURN jsonb_build_object('advanced',false,'error','invalid_checkpoint');
  END IF;
  IF p_final_digest IS NOT NULL AND p_final_digest IS DISTINCT FROM j.object_digest THEN
    RETURN jsonb_build_object('advanced',false,'error','digest_mismatch');
  END IF;
  IF p_phase='validating' THEN
    UPDATE public.genuine_batch_jobs SET scan_hash_offset=p_next_offset,scan_hash_state_hex=p_sha256_state_hex,scan_hash_digest=p_final_digest WHERE batch_id=p_batch_id;
  ELSE
    UPDATE public.genuine_batch_jobs SET insert_hash_offset=p_next_offset,insert_hash_state_hex=p_sha256_state_hex,insert_hash_digest=p_final_digest WHERE batch_id=p_batch_id;
  END IF;
  RETURN jsonb_build_object('advanced',true);
END;
$$;
CREATE OR REPLACE FUNCTION public.svc_genuine_worker_source_hash_checkpoint_646(p_batch_id uuid, p_token uuid, p_phase text, p_object_version text, p_expected_offset bigint, p_next_offset bigint, p_sha256_state_hex text, p_final_digest text)
RETURNS jsonb LANGUAGE sql SECURITY INVOKER SET search_path='' AS $$
  SELECT private.genuine_service_worker_source_hash_checkpoint_646(p_batch_id, p_token, p_phase, p_object_version, p_expected_offset, p_next_offset, p_sha256_state_hex, p_final_digest)
$$;
ALTER FUNCTION private.genuine_service_worker_source_hash_checkpoint_646(uuid, uuid, text, text, bigint, bigint, text, text) OWNER TO postgres;
ALTER FUNCTION public.svc_genuine_worker_source_hash_checkpoint_646(uuid, uuid, text, text, bigint, bigint, text, text) OWNER TO postgres;
REVOKE ALL ON FUNCTION private.genuine_service_worker_source_hash_checkpoint_646(uuid, uuid, text, text, bigint, bigint, text, text), public.svc_genuine_worker_source_hash_checkpoint_646(uuid, uuid, text, text, bigint, bigint, text, text) FROM PUBLIC,anon,authenticated,service_role;
GRANT EXECUTE ON FUNCTION private.genuine_service_worker_source_hash_checkpoint_646(uuid, uuid, text, text, bigint, bigint, text, text), public.svc_genuine_worker_source_hash_checkpoint_646(uuid, uuid, text, text, bigint, bigint, text, text) TO service_role;

CREATE OR REPLACE FUNCTION private.genuine_service_worker_finish_validation_646(p_batch_id uuid, p_token uuid, p_digest text)
RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path='' AS $$
DECLARE j public.genuine_batch_jobs%ROWTYPE; errors integer; rows_summary jsonb; summary jsonb; total_errors integer;
BEGIN
  j:=private.genuine_lock_batch_641(p_batch_id);
  IF NOT COALESCE(private.genuine_job_current_641(j,p_token),false) OR NOT COALESCE(private.genuine_job_publishable_641(j),false)
    OR j.phase<>'validating' OR j.object_digest IS DISTINCT FROM p_digest OR p_digest IS NULL
    OR j.object_bytes IS DISTINCT FROM j.scan_byte OR j.scan_hash_offset IS DISTINCT FROM j.object_bytes
    OR j.scan_hash_digest IS DISTINCT FROM p_digest THEN RETURN jsonb_build_object('state','stale'); END IF;
  -- Recheck accepted rows at the complete validation boundary. These are
  -- disjoint from previously rejected ordinals, so counts remain exact.
  WITH conflicts AS MATERIALIZED (
    SELECT s.row_number,CASE WHEN EXISTS(SELECT 1 FROM public.genuine_item_codes c
      WHERE c.business_id=s.business_id AND c.normalized_code_hash=s.item_hash) THEN 'existing_code'
      WHEN EXISTS(SELECT 1 FROM public.promo_campaign_codes c JOIN public.promo_campaigns p
        ON p.id=c.campaign_id AND p.business_id=c.business_id WHERE c.business_id=s.business_id
        AND c.normalized_code_hash=s.promo_hash AND p.status IN ('active','scheduled') AND c.status IN ('unused','claimed'))
      THEN 'promo_conflict' END reason FROM public.genuine_validation_rows s WHERE s.batch_id=p_batch_id
  )
  SELECT (SELECT count(*)::integer FROM conflicts WHERE reason IS NOT NULL),
    (SELECT COALESCE(jsonb_agg(jsonb_build_object('row',x.row_number,'reason',x.reason) ORDER BY x.row_number),'[]'::jsonb)
      FROM (SELECT row_number,reason FROM conflicts WHERE reason IS NOT NULL ORDER BY row_number LIMIT 100) x)
    INTO errors,rows_summary;
  total_errors:=j.scan_error_count+errors;
  summary:=private.genuine_merge_errors_646(j.scan_errors,rows_summary);
  IF total_errors>0 OR j.scan_cursor=0 THEN
    IF NOT private.genuine_fail_batch_641(p_batch_id,p_token,CASE WHEN total_errors=0 THEN 'empty_file' ELSE 'validation_failed' END,
      total_errors,CASE WHEN total_errors=0 THEN NULL ELSE summary END) THEN RETURN jsonb_build_object('state','stale'); END IF;
    UPDATE public.genuine_batch_jobs SET scan_error_count=total_errors,scan_errors=summary WHERE batch_id=p_batch_id;
    RETURN jsonb_build_object('state','failed');
  END IF;
  IF j.validation_cursor<>j.scan_cursor OR j.scan_cursor>j.reserved_rows THEN RETURN jsonb_build_object('state','stale'); END IF;
  UPDATE public.genuine_upload_batches SET total_rows=j.validation_cursor,status='inserting' WHERE id=p_batch_id;
  UPDATE public.genuine_batch_jobs SET phase='inserting',validation_byte=j.scan_byte WHERE batch_id=p_batch_id;
  RETURN jsonb_build_object('state','inserting');
END;
$$;
CREATE OR REPLACE FUNCTION public.svc_genuine_worker_finish_validation_646(p_batch_id uuid, p_token uuid, p_digest text)
RETURNS jsonb LANGUAGE sql SECURITY INVOKER SET search_path='' AS $$
  SELECT private.genuine_service_worker_finish_validation_646(p_batch_id, p_token, p_digest)
$$;
ALTER FUNCTION private.genuine_service_worker_finish_validation_646(uuid, uuid, text) OWNER TO postgres;
ALTER FUNCTION public.svc_genuine_worker_finish_validation_646(uuid, uuid, text) OWNER TO postgres;
REVOKE ALL ON FUNCTION private.genuine_service_worker_finish_validation_646(uuid, uuid, text), public.svc_genuine_worker_finish_validation_646(uuid, uuid, text) FROM PUBLIC,anon,authenticated,service_role;
GRANT EXECUTE ON FUNCTION private.genuine_service_worker_finish_validation_646(uuid, uuid, text), public.svc_genuine_worker_finish_validation_646(uuid, uuid, text) TO service_role;

CREATE OR REPLACE FUNCTION private.genuine_service_worker_complete_batch_646(p_batch_id uuid, p_token uuid, p_digest text)
RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path='' AS $$
DECLARE j public.genuine_batch_jobs%ROWTYPE; b public.genuine_upload_batches%ROWTYPE; seq bigint; errors integer; summary jsonb;
BEGIN
  j:=private.genuine_lock_batch_641(p_batch_id);
  IF NOT COALESCE(private.genuine_job_current_641(j,p_token),false) OR NOT COALESCE(private.genuine_job_publishable_641(j),false)
    OR j.phase<>'inserting' THEN RETURN jsonb_build_object('state','stale'); END IF;
  SELECT * INTO b FROM public.genuine_upload_batches WHERE id=p_batch_id;
  IF j.insertion_cursor<>b.total_rows OR b.inserted_rows<>b.total_rows
    OR (b.source='uploaded' AND (p_digest IS NULL OR j.object_digest IS DISTINCT FROM p_digest
      OR j.insertion_byte IS DISTINCT FROM j.object_bytes OR j.insert_hash_offset IS DISTINCT FROM j.object_bytes
      OR j.insert_hash_digest IS DISTINCT FROM p_digest OR j.scan_hash_digest IS DISTINCT FROM p_digest))
    OR (b.source='generated' AND p_digest IS NOT NULL) THEN RETURN jsonb_build_object('state','stale'); END IF;
  -- Like M641, this single live promo snapshot is the publication
  -- linearization point. Count every affected ordinal once and fail atomically.
  WITH conflicts AS MATERIALIZED (
    SELECT s.row_number FROM public.genuine_validation_rows s WHERE s.batch_id=p_batch_id AND EXISTS(
      SELECT 1 FROM public.promo_campaign_codes c JOIN public.promo_campaigns p ON p.id=c.campaign_id AND p.business_id=c.business_id
      WHERE c.business_id=s.business_id AND c.normalized_code_hash=s.promo_hash AND p.status IN ('active','scheduled') AND c.status IN ('unused','claimed'))
  )
  SELECT (SELECT count(*)::integer FROM conflicts),
    (SELECT COALESCE(jsonb_agg(jsonb_build_object('row',x.row_number,'reason','promo_conflict') ORDER BY x.row_number),'[]'::jsonb)
      FROM (SELECT row_number FROM conflicts ORDER BY row_number LIMIT 100) x)
    INTO errors,summary;
  IF errors>0 THEN
    IF NOT private.genuine_fail_batch_641(p_batch_id,p_token,'late_promo_conflict',errors,summary) THEN RETURN jsonb_build_object('state','stale'); END IF;
    RETURN jsonb_build_object('state','failed');
  END IF;
  UPDATE public.genuine_brand_capacity SET reserved_rows=reserved_rows-j.reserved_rows,committed_rows=committed_rows+b.total_rows,
    completion_highwater=completion_highwater+1 WHERE business_id=j.business_id AND reserved_rows>=j.reserved_rows
    RETURNING completion_highwater INTO seq;
  IF NOT FOUND THEN RAISE EXCEPTION 'Verify reservation missing'; END IF;
  UPDATE public.genuine_upload_batches SET status='completed',completed_at=clock_timestamp(),completion_sequence=seq WHERE id=p_batch_id;
  UPDATE public.genuine_batch_jobs SET phase='completed_cleanup',capacity_released_at=clock_timestamp() WHERE batch_id=p_batch_id;
  RETURN jsonb_build_object('state','completed');
END;
$$;
CREATE OR REPLACE FUNCTION public.svc_genuine_worker_complete_batch_646(p_batch_id uuid, p_token uuid, p_digest text)
RETURNS jsonb LANGUAGE sql SECURITY INVOKER SET search_path='' AS $$
  SELECT private.genuine_service_worker_complete_batch_646(p_batch_id, p_token, p_digest)
$$;
ALTER FUNCTION private.genuine_service_worker_complete_batch_646(uuid, uuid, text) OWNER TO postgres;
ALTER FUNCTION public.svc_genuine_worker_complete_batch_646(uuid, uuid, text) OWNER TO postgres;
REVOKE ALL ON FUNCTION private.genuine_service_worker_complete_batch_646(uuid, uuid, text), public.svc_genuine_worker_complete_batch_646(uuid, uuid, text) FROM PUBLIC,anon,authenticated,service_role;
GRANT EXECUTE ON FUNCTION private.genuine_service_worker_complete_batch_646(uuid, uuid, text), public.svc_genuine_worker_complete_batch_646(uuid, uuid, text) TO service_role;

CREATE OR REPLACE FUNCTION private.genuine_service_list_batches_646(p_business_id uuid, p_line_id uuid, p_actor uuid, p_after uuid, p_limit integer)
RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path='' AS $$
BEGIN
  IF NOT private.genuine_actor_641(p_business_id,p_actor,true) OR p_limit IS NULL OR p_limit NOT BETWEEN 1 AND 100 OR
    NOT EXISTS(SELECT 1 FROM public.genuine_product_lines WHERE business_id=p_business_id AND id=p_line_id AND contract_admitted_at IS NOT NULL)
    THEN RETURN NULL; END IF;
  RETURN (SELECT COALESCE(jsonb_agg(to_jsonb(x) ORDER BY x.id),'[]'::jsonb) FROM (
    SELECT b.id,b.source,b.status,b.total_rows,b.inserted_rows,b.error_count,b.failure_reason,b.error_rows,b.created_at,b.completed_at,
      j.phase,j.validation_cursor,j.insertion_cursor,j.scan_cursor,j.scan_error_count,
      (b.voided_at IS NOT NULL OR l.status='archived' OR b.admitted_generation<>l.admission_generation) AS logical_void
    FROM public.genuine_upload_batches b JOIN public.genuine_product_lines l ON l.business_id=b.business_id AND l.id=b.product_line_id
      JOIN public.genuine_batch_jobs j ON j.business_id=b.business_id AND j.batch_id=b.id
    WHERE b.business_id=p_business_id AND b.product_line_id=p_line_id AND b.admitted_generation IS NOT NULL
      AND private.genuine_actor_641(p_business_id,p_actor,true)
      AND (p_after IS NULL OR b.id>p_after) ORDER BY b.id LIMIT p_limit
  ) x);
END;
$$;
CREATE OR REPLACE FUNCTION public.svc_genuine_list_batches_646(p_business_id uuid, p_line_id uuid, p_actor uuid, p_after uuid, p_limit integer)
RETURNS jsonb LANGUAGE sql SECURITY INVOKER SET search_path='' AS $$
  SELECT private.genuine_service_list_batches_646(p_business_id, p_line_id, p_actor, p_after, p_limit)
$$;
ALTER FUNCTION private.genuine_service_list_batches_646(uuid, uuid, uuid, uuid, integer) OWNER TO postgres;
ALTER FUNCTION public.svc_genuine_list_batches_646(uuid, uuid, uuid, uuid, integer) OWNER TO postgres;
REVOKE ALL ON FUNCTION private.genuine_service_list_batches_646(uuid, uuid, uuid, uuid, integer), public.svc_genuine_list_batches_646(uuid, uuid, uuid, uuid, integer) FROM PUBLIC,anon,authenticated,service_role;
GRANT EXECUTE ON FUNCTION private.genuine_service_list_batches_646(uuid, uuid, uuid, uuid, integer), public.svc_genuine_list_batches_646(uuid, uuid, uuid, uuid, integer) TO service_role;

CREATE OR REPLACE FUNCTION private.genuine_service_worker_export_assembly_context_646(p_export_id uuid, p_token uuid)
RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path='' AS $$
DECLARE j public.genuine_export_jobs%ROWTYPE; a private.genuine_export_assembly_646%ROWTYPE; bytes bigint; eligible boolean;
BEGIN
  j:=private.genuine_lock_export_641(p_export_id);
  IF NOT private.genuine_export_lease_646(j,p_token) THEN RETURN NULL; END IF;
  SELECT * INTO a FROM private.genuine_export_assembly_646 WHERE export_id=j.id FOR UPDATE;
  IF NOT FOUND OR a.business_id IS DISTINCT FROM j.business_id THEN RETURN NULL; END IF;
  eligible:=private.genuine_export_ready_646(j);
  bytes:=a.expected_bytes;
  IF eligible AND bytes IS NULL THEN bytes:=private.genuine_export_manifest_bytes_646(j); END IF;
  RETURN jsonb_build_object('export_id',j.id,'business_id',j.business_id,'state',j.state,
    'owner_current',private.genuine_export_owner_641(j),'manifest_complete',eligible AND bytes IS NOT NULL,
    'expected_bytes',bytes,'part_count',j.part_count,'object_path',j.business_id::text||'/'||j.id::text||'/codes.csv',
    'provider_locator',a.provider_locator,'provider_attempt_started_at',a.provider_attempt_started_at,'export_expires_at',j.expires_at,
    'assembly_offset',a.assembly_offset,'next_part',a.assembly_next_part,'assembly_part_offset',a.assembly_part_offset,
    'verification_offset',a.verification_offset,'verification_next_part',a.verification_next_part,
    'verification_part_offset',a.verification_part_offset,'verification_state_hex',a.verification_state_hex,
    'object_version',a.object_version,'verified_digest',a.verification_digest,'session_gone',a.session_gone_at IS NOT NULL,
    'artifact_deleted',a.artifact_deleted_at IS NOT NULL,'parts_deleted',a.parts_deleted_at IS NOT NULL);
END;
$$;
CREATE OR REPLACE FUNCTION public.svc_genuine_worker_export_assembly_context_646(p_export_id uuid, p_token uuid)
RETURNS jsonb LANGUAGE sql SECURITY INVOKER SET search_path='' AS $$
  SELECT private.genuine_service_worker_export_assembly_context_646(p_export_id, p_token)
$$;
ALTER FUNCTION private.genuine_service_worker_export_assembly_context_646(uuid, uuid) OWNER TO postgres;
ALTER FUNCTION public.svc_genuine_worker_export_assembly_context_646(uuid, uuid) OWNER TO postgres;
REVOKE ALL ON FUNCTION private.genuine_service_worker_export_assembly_context_646(uuid, uuid), public.svc_genuine_worker_export_assembly_context_646(uuid, uuid) FROM PUBLIC,anon,authenticated,service_role;
GRANT EXECUTE ON FUNCTION private.genuine_service_worker_export_assembly_context_646(uuid, uuid), public.svc_genuine_worker_export_assembly_context_646(uuid, uuid) TO service_role;

CREATE OR REPLACE FUNCTION private.genuine_service_worker_prepare_assembly_646(p_export_id uuid, p_token uuid)
RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path='' AS $$
DECLARE j public.genuine_export_jobs%ROWTYPE; a private.genuine_export_assembly_646%ROWTYPE; bytes bigint;
BEGIN
  j:=private.genuine_lock_export_641(p_export_id);
  IF NOT private.genuine_export_lease_646(j,p_token) OR NOT private.genuine_export_ready_646(j) THEN RETURN jsonb_build_object('prepared',false); END IF;
  SELECT * INTO a FROM private.genuine_export_assembly_646 WHERE export_id=j.id FOR UPDATE;
  IF NOT FOUND OR a.business_id IS DISTINCT FROM j.business_id THEN RETURN jsonb_build_object('prepared',false); END IF;
  IF a.provider_attempt_started_at IS NOT NULL THEN
    RETURN jsonb_build_object('prepared',true,'replay',true,'provider_attempt_started_at',a.provider_attempt_started_at);
  END IF;
  bytes:=private.genuine_export_manifest_bytes_646(j);
  IF bytes IS NULL THEN RETURN jsonb_build_object('prepared',false); END IF;
  UPDATE private.genuine_export_assembly_646 SET expected_bytes=bytes,provider_attempt_started_at=clock_timestamp()
    WHERE export_id=j.id RETURNING * INTO a;
  RETURN jsonb_build_object('prepared',true,'replay',false,'provider_attempt_started_at',a.provider_attempt_started_at);
END;
$$;
CREATE OR REPLACE FUNCTION public.svc_genuine_worker_prepare_assembly_646(p_export_id uuid, p_token uuid)
RETURNS jsonb LANGUAGE sql SECURITY INVOKER SET search_path='' AS $$
  SELECT private.genuine_service_worker_prepare_assembly_646(p_export_id, p_token)
$$;
ALTER FUNCTION private.genuine_service_worker_prepare_assembly_646(uuid, uuid) OWNER TO postgres;
ALTER FUNCTION public.svc_genuine_worker_prepare_assembly_646(uuid, uuid) OWNER TO postgres;
REVOKE ALL ON FUNCTION private.genuine_service_worker_prepare_assembly_646(uuid, uuid), public.svc_genuine_worker_prepare_assembly_646(uuid, uuid) FROM PUBLIC,anon,authenticated,service_role;
GRANT EXECUTE ON FUNCTION private.genuine_service_worker_prepare_assembly_646(uuid, uuid), public.svc_genuine_worker_prepare_assembly_646(uuid, uuid) TO service_role;

CREATE OR REPLACE FUNCTION private.genuine_service_worker_begin_assembly_646(p_export_id uuid, p_token uuid, p_provider_locator text, p_expected_bytes bigint)
RETURNS boolean LANGUAGE plpgsql SECURITY DEFINER SET search_path='' AS $$
DECLARE j public.genuine_export_jobs%ROWTYPE; a private.genuine_export_assembly_646%ROWTYPE;
BEGIN
  j:=private.genuine_lock_export_641(p_export_id);
  IF NOT private.genuine_export_lease_646(j,p_token) OR NOT private.genuine_export_ready_646(j) OR
    p_provider_locator IS NULL OR length(p_provider_locator)>1024 OR p_provider_locator !~ '^/storage/v1/upload/resumable/[A-Za-z0-9._~%+=/-]+$'
    OR p_provider_locator ~ '(^|/)[.]{1,2}(/|$)' OR p_provider_locator LIKE '%//%' OR p_provider_locator ~* '%(2e|2f|5c|25)' THEN RETURN false; END IF;
  SELECT * INTO a FROM private.genuine_export_assembly_646 WHERE export_id=j.id FOR UPDATE;
  IF NOT FOUND OR a.business_id IS DISTINCT FROM j.business_id OR a.provider_attempt_started_at IS NULL OR
    a.expected_bytes IS DISTINCT FROM p_expected_bytes OR a.session_gone_at IS NOT NULL THEN RETURN false; END IF;
  IF a.provider_locator IS NOT NULL THEN RETURN a.provider_locator=p_provider_locator; END IF;
  UPDATE private.genuine_export_assembly_646 SET provider_locator=p_provider_locator WHERE export_id=j.id;
  RETURN true;
END;
$$;
CREATE OR REPLACE FUNCTION public.svc_genuine_worker_begin_assembly_646(p_export_id uuid, p_token uuid, p_provider_locator text, p_expected_bytes bigint)
RETURNS boolean LANGUAGE sql SECURITY INVOKER SET search_path='' AS $$
  SELECT private.genuine_service_worker_begin_assembly_646(p_export_id, p_token, p_provider_locator, p_expected_bytes)
$$;
ALTER FUNCTION private.genuine_service_worker_begin_assembly_646(uuid, uuid, text, bigint) OWNER TO postgres;
ALTER FUNCTION public.svc_genuine_worker_begin_assembly_646(uuid, uuid, text, bigint) OWNER TO postgres;
REVOKE ALL ON FUNCTION private.genuine_service_worker_begin_assembly_646(uuid, uuid, text, bigint), public.svc_genuine_worker_begin_assembly_646(uuid, uuid, text, bigint) FROM PUBLIC,anon,authenticated,service_role;
GRANT EXECUTE ON FUNCTION private.genuine_service_worker_begin_assembly_646(uuid, uuid, text, bigint), public.svc_genuine_worker_begin_assembly_646(uuid, uuid, text, bigint) TO service_role;

CREATE OR REPLACE FUNCTION private.genuine_service_worker_advance_assembly_646(p_export_id uuid, p_token uuid, p_expected_offset bigint, p_next_offset bigint, p_expected_part integer, p_expected_part_offset bigint, p_next_part integer, p_next_part_offset bigint)
RETURNS boolean LANGUAGE plpgsql SECURITY DEFINER SET search_path='' AS $$
DECLARE j public.genuine_export_jobs%ROWTYPE; a private.genuine_export_assembly_646%ROWTYPE;
BEGIN
  j:=private.genuine_lock_export_641(p_export_id);
  IF NOT private.genuine_export_lease_646(j,p_token) OR NOT private.genuine_export_ready_646(j) THEN RETURN false; END IF;
  SELECT * INTO a FROM private.genuine_export_assembly_646 WHERE export_id=j.id FOR UPDATE;
  IF NOT FOUND OR a.business_id IS DISTINCT FROM j.business_id OR a.provider_locator IS NULL OR a.session_gone_at IS NOT NULL
    OR a.assembly_offset IS DISTINCT FROM p_expected_offset OR a.assembly_next_part IS DISTINCT FROM p_expected_part
    OR a.assembly_part_offset IS DISTINCT FROM p_expected_part_offset
    OR p_next_offset IS NULL OR p_next_offset<=p_expected_offset OR p_next_offset>a.expected_bytes
    OR NOT private.genuine_export_cursor_646(j,p_expected_part,p_expected_part_offset,p_next_part,p_next_part_offset,p_next_offset-p_expected_offset)
    OR (p_next_offset=a.expected_bytes) IS DISTINCT FROM (p_next_part=j.part_count+1 AND p_next_part_offset=0) THEN RETURN false; END IF;
  UPDATE private.genuine_export_assembly_646 SET assembly_offset=p_next_offset,assembly_next_part=p_next_part,assembly_part_offset=p_next_part_offset WHERE export_id=j.id;
  RETURN true;
END;
$$;
CREATE OR REPLACE FUNCTION public.svc_genuine_worker_advance_assembly_646(p_export_id uuid, p_token uuid, p_expected_offset bigint, p_next_offset bigint, p_expected_part integer, p_expected_part_offset bigint, p_next_part integer, p_next_part_offset bigint)
RETURNS boolean LANGUAGE sql SECURITY INVOKER SET search_path='' AS $$
  SELECT private.genuine_service_worker_advance_assembly_646(p_export_id, p_token, p_expected_offset, p_next_offset, p_expected_part, p_expected_part_offset, p_next_part, p_next_part_offset)
$$;
ALTER FUNCTION private.genuine_service_worker_advance_assembly_646(uuid, uuid, bigint, bigint, integer, bigint, integer, bigint) OWNER TO postgres;
ALTER FUNCTION public.svc_genuine_worker_advance_assembly_646(uuid, uuid, bigint, bigint, integer, bigint, integer, bigint) OWNER TO postgres;
REVOKE ALL ON FUNCTION private.genuine_service_worker_advance_assembly_646(uuid, uuid, bigint, bigint, integer, bigint, integer, bigint), public.svc_genuine_worker_advance_assembly_646(uuid, uuid, bigint, bigint, integer, bigint, integer, bigint) FROM PUBLIC,anon,authenticated,service_role;
GRANT EXECUTE ON FUNCTION private.genuine_service_worker_advance_assembly_646(uuid, uuid, bigint, bigint, integer, bigint, integer, bigint), public.svc_genuine_worker_advance_assembly_646(uuid, uuid, bigint, bigint, integer, bigint, integer, bigint) TO service_role;

CREATE OR REPLACE FUNCTION private.genuine_service_worker_verify_assembly_646(p_export_id uuid, p_token uuid, p_object_version text, p_expected_offset bigint, p_next_offset bigint, p_expected_part integer, p_expected_part_offset bigint, p_next_part integer, p_next_part_offset bigint, p_sha256_state_hex text, p_final_digest text)
RETURNS boolean LANGUAGE plpgsql SECURITY DEFINER SET search_path='' AS $$
DECLARE j public.genuine_export_jobs%ROWTYPE; a private.genuine_export_assembly_646%ROWTYPE;
BEGIN
  j:=private.genuine_lock_export_641(p_export_id);
  IF NOT private.genuine_export_lease_646(j,p_token) OR NOT private.genuine_export_ready_646(j) OR
    p_object_version IS NULL OR length(btrim(p_object_version)) NOT BETWEEN 1 AND 200 THEN RETURN false; END IF;
  SELECT * INTO a FROM private.genuine_export_assembly_646 WHERE export_id=j.id FOR UPDATE;
  IF NOT FOUND OR a.business_id IS DISTINCT FROM j.business_id OR a.provider_locator IS NULL OR a.artifact_deleted_at IS NOT NULL
    OR a.assembly_offset IS DISTINCT FROM a.expected_bytes OR a.assembly_next_part<>j.part_count+1 OR a.assembly_part_offset<>0
    OR (a.object_version IS NOT NULL AND a.object_version IS DISTINCT FROM p_object_version)
    OR a.verification_digest IS NOT NULL OR a.verification_offset IS DISTINCT FROM p_expected_offset
    OR a.verification_next_part IS DISTINCT FROM p_expected_part OR a.verification_part_offset IS DISTINCT FROM p_expected_part_offset
    OR p_next_offset IS NULL OR p_next_offset<=p_expected_offset OR p_next_offset>a.expected_bytes
    OR NOT private.genuine_export_cursor_646(j,p_expected_part,p_expected_part_offset,p_next_part,p_next_part_offset,p_next_offset-p_expected_offset)
    OR (p_next_offset=a.expected_bytes) IS DISTINCT FROM (p_next_part=j.part_count+1 AND p_next_part_offset=0)
    OR NOT private.genuine_hash_step_646(p_next_offset,a.expected_bytes,p_sha256_state_hex,p_final_digest) THEN RETURN false; END IF;
  UPDATE private.genuine_export_assembly_646 SET object_version=p_object_version,verification_offset=p_next_offset,
    verification_next_part=p_next_part,verification_part_offset=p_next_part_offset,
    verification_state_hex=p_sha256_state_hex,verification_digest=p_final_digest WHERE export_id=j.id;
  RETURN true;
END;
$$;
CREATE OR REPLACE FUNCTION public.svc_genuine_worker_verify_assembly_646(p_export_id uuid, p_token uuid, p_object_version text, p_expected_offset bigint, p_next_offset bigint, p_expected_part integer, p_expected_part_offset bigint, p_next_part integer, p_next_part_offset bigint, p_sha256_state_hex text, p_final_digest text)
RETURNS boolean LANGUAGE sql SECURITY INVOKER SET search_path='' AS $$
  SELECT private.genuine_service_worker_verify_assembly_646(p_export_id, p_token, p_object_version, p_expected_offset, p_next_offset, p_expected_part, p_expected_part_offset, p_next_part, p_next_part_offset, p_sha256_state_hex, p_final_digest)
$$;
ALTER FUNCTION private.genuine_service_worker_verify_assembly_646(uuid, uuid, text, bigint, bigint, integer, bigint, integer, bigint, text, text) OWNER TO postgres;
ALTER FUNCTION public.svc_genuine_worker_verify_assembly_646(uuid, uuid, text, bigint, bigint, integer, bigint, integer, bigint, text, text) OWNER TO postgres;
REVOKE ALL ON FUNCTION private.genuine_service_worker_verify_assembly_646(uuid, uuid, text, bigint, bigint, integer, bigint, integer, bigint, text, text), public.svc_genuine_worker_verify_assembly_646(uuid, uuid, text, bigint, bigint, integer, bigint, integer, bigint, text, text) FROM PUBLIC,anon,authenticated,service_role;
GRANT EXECUTE ON FUNCTION private.genuine_service_worker_verify_assembly_646(uuid, uuid, text, bigint, bigint, integer, bigint, integer, bigint, text, text), public.svc_genuine_worker_verify_assembly_646(uuid, uuid, text, bigint, bigint, integer, bigint, integer, bigint, text, text) TO service_role;

CREATE OR REPLACE FUNCTION private.genuine_service_worker_export_finish_646(p_export_id uuid, p_token uuid, p_digest text, p_bytes bigint)
RETURNS boolean LANGUAGE plpgsql SECURITY DEFINER SET search_path='' AS $$
DECLARE j public.genuine_export_jobs%ROWTYPE; a private.genuine_export_assembly_646%ROWTYPE;
BEGIN
  j:=private.genuine_lock_export_641(p_export_id);
  IF NOT private.genuine_export_lease_646(j,p_token) OR NOT private.genuine_export_ready_646(j) THEN RETURN false; END IF;
  SELECT * INTO a FROM private.genuine_export_assembly_646 WHERE export_id=j.id FOR UPDATE;
  IF NOT FOUND OR a.business_id IS DISTINCT FROM j.business_id OR a.object_version IS NULL OR a.verification_digest IS NULL
    OR a.expected_bytes IS DISTINCT FROM p_bytes OR a.assembly_offset IS DISTINCT FROM p_bytes OR a.verification_offset IS DISTINCT FROM p_bytes
    OR a.assembly_next_part<>j.part_count+1 OR a.verification_next_part<>j.part_count+1
    OR a.assembly_part_offset<>0 OR a.verification_part_offset<>0 OR a.verification_digest IS DISTINCT FROM p_digest
    OR a.artifact_deleted_at IS NOT NULL THEN RETURN false; END IF;
  RETURN private.genuine_export_complete_641(p_export_id,p_token,p_digest,p_bytes);
END;
$$;
CREATE OR REPLACE FUNCTION public.svc_genuine_worker_export_finish_646(p_export_id uuid, p_token uuid, p_digest text, p_bytes bigint)
RETURNS boolean LANGUAGE sql SECURITY INVOKER SET search_path='' AS $$
  SELECT private.genuine_service_worker_export_finish_646(p_export_id, p_token, p_digest, p_bytes)
$$;
ALTER FUNCTION private.genuine_service_worker_export_finish_646(uuid, uuid, text, bigint) OWNER TO postgres;
ALTER FUNCTION public.svc_genuine_worker_export_finish_646(uuid, uuid, text, bigint) OWNER TO postgres;
REVOKE ALL ON FUNCTION private.genuine_service_worker_export_finish_646(uuid, uuid, text, bigint), public.svc_genuine_worker_export_finish_646(uuid, uuid, text, bigint) FROM PUBLIC,anon,authenticated,service_role;
GRANT EXECUTE ON FUNCTION private.genuine_service_worker_export_finish_646(uuid, uuid, text, bigint), public.svc_genuine_worker_export_finish_646(uuid, uuid, text, bigint) TO service_role;

CREATE OR REPLACE FUNCTION private.genuine_service_worker_export_assembly_cleanup_646(p_export_id uuid, p_token uuid, p_session_gone boolean, p_artifact_deleted boolean, p_parts_deleted boolean)
RETURNS boolean LANGUAGE plpgsql SECURITY DEFINER SET search_path='' AS $$
DECLARE j public.genuine_export_jobs%ROWTYPE; a private.genuine_export_assembly_646%ROWTYPE;
BEGIN
  j:=private.genuine_lock_export_641(p_export_id);
  IF NOT private.genuine_export_lease_646(j,p_token) OR NOT private.genuine_export_cleanup_ready_646(j)
    OR p_session_gone IS NOT TRUE OR p_artifact_deleted IS NOT TRUE OR p_parts_deleted IS NOT TRUE THEN RETURN false; END IF;
  SELECT * INTO a FROM private.genuine_export_assembly_646 WHERE export_id=j.id FOR UPDATE;
  IF NOT FOUND OR a.business_id IS DISTINCT FROM j.business_id THEN RETURN false; END IF;
  UPDATE private.genuine_export_assembly_646 SET session_gone_at=COALESCE(session_gone_at,clock_timestamp()),
    artifact_deleted_at=COALESCE(artifact_deleted_at,clock_timestamp()),parts_deleted_at=COALESCE(parts_deleted_at,clock_timestamp()),
    provider_locator=NULL WHERE export_id=j.id;
  RETURN true;
END;
$$;
CREATE OR REPLACE FUNCTION public.svc_genuine_worker_export_assembly_cleanup_646(p_export_id uuid, p_token uuid, p_session_gone boolean, p_artifact_deleted boolean, p_parts_deleted boolean)
RETURNS boolean LANGUAGE sql SECURITY INVOKER SET search_path='' AS $$
  SELECT private.genuine_service_worker_export_assembly_cleanup_646(p_export_id, p_token, p_session_gone, p_artifact_deleted, p_parts_deleted)
$$;
ALTER FUNCTION private.genuine_service_worker_export_assembly_cleanup_646(uuid, uuid, boolean, boolean, boolean) OWNER TO postgres;
ALTER FUNCTION public.svc_genuine_worker_export_assembly_cleanup_646(uuid, uuid, boolean, boolean, boolean) OWNER TO postgres;
REVOKE ALL ON FUNCTION private.genuine_service_worker_export_assembly_cleanup_646(uuid, uuid, boolean, boolean, boolean), public.svc_genuine_worker_export_assembly_cleanup_646(uuid, uuid, boolean, boolean, boolean) FROM PUBLIC,anon,authenticated,service_role;
GRANT EXECUTE ON FUNCTION private.genuine_service_worker_export_assembly_cleanup_646(uuid, uuid, boolean, boolean, boolean), public.svc_genuine_worker_export_assembly_cleanup_646(uuid, uuid, boolean, boolean, boolean) TO service_role;

CREATE OR REPLACE FUNCTION private.genuine_service_worker_export_cleanup_646(p_export_id uuid, p_token uuid, p_part integer, p_artifact_deleted boolean)
RETURNS boolean LANGUAGE plpgsql SECURITY DEFINER SET search_path='' AS $$
DECLARE j public.genuine_export_jobs%ROWTYPE; a private.genuine_export_assembly_646%ROWTYPE;
BEGIN
  j:=private.genuine_lock_export_641(p_export_id);
  IF NOT private.genuine_export_lease_646(j,p_token) OR NOT private.genuine_export_cleanup_ready_646(j) THEN RETURN false; END IF;
  IF p_artifact_deleted IS NOT TRUE THEN RETURN false; END IF;
  IF p_part IS NULL THEN
    SELECT * INTO a FROM private.genuine_export_assembly_646 WHERE export_id=j.id FOR UPDATE;
    IF NOT FOUND OR a.business_id IS DISTINCT FROM j.business_id OR a.session_gone_at IS NULL OR a.artifact_deleted_at IS NULL OR a.parts_deleted_at IS NULL
      OR p_artifact_deleted IS NOT TRUE THEN RETURN false; END IF;
  END IF;
  RETURN private.genuine_export_cleanup_641(p_export_id,p_token,p_part,p_artifact_deleted);
END;
$$;
CREATE OR REPLACE FUNCTION public.svc_genuine_worker_export_cleanup_646(p_export_id uuid, p_token uuid, p_part integer, p_artifact_deleted boolean)
RETURNS boolean LANGUAGE sql SECURITY INVOKER SET search_path='' AS $$
  SELECT private.genuine_service_worker_export_cleanup_646(p_export_id, p_token, p_part, p_artifact_deleted)
$$;
ALTER FUNCTION private.genuine_service_worker_export_cleanup_646(uuid, uuid, integer, boolean) OWNER TO postgres;
ALTER FUNCTION public.svc_genuine_worker_export_cleanup_646(uuid, uuid, integer, boolean) OWNER TO postgres;
REVOKE ALL ON FUNCTION private.genuine_service_worker_export_cleanup_646(uuid, uuid, integer, boolean), public.svc_genuine_worker_export_cleanup_646(uuid, uuid, integer, boolean) FROM PUBLIC,anon,authenticated,service_role;
GRANT EXECUTE ON FUNCTION private.genuine_service_worker_export_cleanup_646(uuid, uuid, integer, boolean), public.svc_genuine_worker_export_cleanup_646(uuid, uuid, integer, boolean) TO service_role;

CREATE OR REPLACE FUNCTION private.genuine_service_worker_claim_orphan_assembly_646()
RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path='' AS $$
DECLARE a private.genuine_export_assembly_646%ROWTYPE;
BEGIN
  PERFORM private.genuine_rc_641();
  SELECT x.* INTO a FROM private.genuine_export_assembly_646 x
    WHERE (x.session_gone_at IS NULL OR x.artifact_deleted_at IS NULL OR x.parts_deleted_at IS NULL)
      AND NOT EXISTS(SELECT 1 FROM public.genuine_export_jobs j WHERE j.id=x.export_id)
      AND x.parent_deleted_at IS NOT NULL AND x.parent_deleted_at+interval '2 minutes'<=clock_timestamp()
      AND (x.last_worker_lease_until IS NULL OR x.last_worker_lease_until+interval '2 minutes'<=clock_timestamp())
      AND (x.orphan_lease_token IS NULL OR x.orphan_lease_until<=clock_timestamp())
    ORDER BY x.created_at,x.export_id FOR UPDATE OF x SKIP LOCKED LIMIT 1;
  IF NOT FOUND THEN RETURN NULL; END IF;
  UPDATE private.genuine_export_assembly_646 SET orphan_lease_token=private.genuine_lease_nonce_645(),orphan_lease_until=clock_timestamp()+interval '2 minutes'
    WHERE export_id=a.export_id RETURNING * INTO a;
  RETURN jsonb_build_object('export_id',a.export_id,'business_id',a.business_id,'object_path',a.business_id::text||'/'||a.export_id::text||'/codes.csv',
    'provider_locator',a.provider_locator,'provider_attempt_started_at',a.provider_attempt_started_at,'export_expires_at',a.export_expires_at,'parent_deleted_at',a.parent_deleted_at,
    'lease_token',a.orphan_lease_token,'lease_until',a.orphan_lease_until);
END;
$$;
CREATE OR REPLACE FUNCTION public.svc_genuine_worker_claim_orphan_assembly_646()
RETURNS jsonb LANGUAGE sql SECURITY INVOKER SET search_path='' AS $$
  SELECT private.genuine_service_worker_claim_orphan_assembly_646()
$$;
ALTER FUNCTION private.genuine_service_worker_claim_orphan_assembly_646() OWNER TO postgres;
ALTER FUNCTION public.svc_genuine_worker_claim_orphan_assembly_646() OWNER TO postgres;
REVOKE ALL ON FUNCTION private.genuine_service_worker_claim_orphan_assembly_646(), public.svc_genuine_worker_claim_orphan_assembly_646() FROM PUBLIC,anon,authenticated,service_role;
GRANT EXECUTE ON FUNCTION private.genuine_service_worker_claim_orphan_assembly_646(), public.svc_genuine_worker_claim_orphan_assembly_646() TO service_role;

CREATE OR REPLACE FUNCTION private.genuine_service_worker_orphan_assembly_cleanup_646(p_export_id uuid, p_token uuid, p_session_gone boolean, p_artifact_deleted boolean, p_parts_deleted boolean)
RETURNS boolean LANGUAGE plpgsql SECURITY DEFINER SET search_path='' AS $$
DECLARE a private.genuine_export_assembly_646%ROWTYPE;
BEGIN
  PERFORM private.genuine_rc_641();
  SELECT * INTO a FROM private.genuine_export_assembly_646 WHERE export_id=p_export_id FOR UPDATE;
  IF NOT FOUND OR p_token IS NULL OR a.orphan_lease_token IS DISTINCT FROM p_token OR a.orphan_lease_until<=clock_timestamp()
    OR EXISTS(SELECT 1 FROM public.genuine_export_jobs j WHERE j.id=p_export_id)
    OR p_session_gone IS NOT TRUE OR p_artifact_deleted IS NOT TRUE OR p_parts_deleted IS NOT TRUE THEN RETURN false; END IF;
  UPDATE private.genuine_export_assembly_646 SET session_gone_at=COALESCE(session_gone_at,clock_timestamp()),
    artifact_deleted_at=COALESCE(artifact_deleted_at,clock_timestamp()),parts_deleted_at=COALESCE(parts_deleted_at,clock_timestamp()),
    provider_locator=NULL,orphan_lease_token=NULL,orphan_lease_until=NULL WHERE export_id=p_export_id;
  RETURN true;
END;
$$;
CREATE OR REPLACE FUNCTION public.svc_genuine_worker_orphan_assembly_cleanup_646(p_export_id uuid, p_token uuid, p_session_gone boolean, p_artifact_deleted boolean, p_parts_deleted boolean)
RETURNS boolean LANGUAGE sql SECURITY INVOKER SET search_path='' AS $$
  SELECT private.genuine_service_worker_orphan_assembly_cleanup_646(p_export_id, p_token, p_session_gone, p_artifact_deleted, p_parts_deleted)
$$;
ALTER FUNCTION private.genuine_service_worker_orphan_assembly_cleanup_646(uuid, uuid, boolean, boolean, boolean) OWNER TO postgres;
ALTER FUNCTION public.svc_genuine_worker_orphan_assembly_cleanup_646(uuid, uuid, boolean, boolean, boolean) OWNER TO postgres;
REVOKE ALL ON FUNCTION private.genuine_service_worker_orphan_assembly_cleanup_646(uuid, uuid, boolean, boolean, boolean), public.svc_genuine_worker_orphan_assembly_cleanup_646(uuid, uuid, boolean, boolean, boolean) FROM PUBLIC,anon,authenticated,service_role;
GRANT EXECUTE ON FUNCTION private.genuine_service_worker_orphan_assembly_cleanup_646(uuid, uuid, boolean, boolean, boolean), public.svc_genuine_worker_orphan_assembly_cleanup_646(uuid, uuid, boolean, boolean, boolean) TO service_role;

CREATE OR REPLACE FUNCTION private.genuine_service_worker_export_cleanup_manifest_chunk_646(p_export_id uuid, p_token uuid)
RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path='' AS $$
DECLARE j public.genuine_export_jobs%ROWTYPE; n integer;
BEGIN
  j:=private.genuine_lock_export_641(p_export_id);
  IF NOT private.genuine_export_lease_646(j,p_token) OR NOT private.genuine_export_cleanup_ready_646(j)
    OR NOT EXISTS(SELECT 1 FROM private.genuine_export_assembly_646 a WHERE a.export_id=j.id AND a.business_id=j.business_id
      AND a.session_gone_at IS NOT NULL AND a.artifact_deleted_at IS NOT NULL AND a.parts_deleted_at IS NOT NULL) THEN
    RETURN jsonb_build_object('done',false,'error','stale_cleanup');
  END IF;
  UPDATE public.genuine_export_parts SET deleted_at=clock_timestamp() WHERE export_id=j.id AND part_number IN (
    SELECT part_number FROM public.genuine_export_parts WHERE export_id=j.id AND deleted_at IS NULL ORDER BY part_number LIMIT 1000);
  GET DIAGNOSTICS n=ROW_COUNT;
  RETURN jsonb_build_object('done',n=0,'removed',n);
END;
$$;
CREATE OR REPLACE FUNCTION public.svc_genuine_worker_export_cleanup_manifest_chunk_646(p_export_id uuid, p_token uuid)
RETURNS jsonb LANGUAGE sql SECURITY INVOKER SET search_path='' AS $$
  SELECT private.genuine_service_worker_export_cleanup_manifest_chunk_646(p_export_id, p_token)
$$;
ALTER FUNCTION private.genuine_service_worker_export_cleanup_manifest_chunk_646(uuid, uuid) OWNER TO postgres;
ALTER FUNCTION public.svc_genuine_worker_export_cleanup_manifest_chunk_646(uuid, uuid) OWNER TO postgres;
REVOKE ALL ON FUNCTION private.genuine_service_worker_export_cleanup_manifest_chunk_646(uuid, uuid), public.svc_genuine_worker_export_cleanup_manifest_chunk_646(uuid, uuid) FROM PUBLIC,anon,authenticated,service_role;
GRANT EXECUTE ON FUNCTION private.genuine_service_worker_export_cleanup_manifest_chunk_646(uuid, uuid), public.svc_genuine_worker_export_cleanup_manifest_chunk_646(uuid, uuid) TO service_role;

CREATE OR REPLACE FUNCTION private.genuine_service_upload_status_646(p_business_id uuid, p_line_id uuid, p_batch_id uuid, p_actor uuid)
RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path='' AS $$
DECLARE j public.genuine_batch_jobs%ROWTYPE; b public.genuine_upload_batches%ROWTYPE;
BEGIN
  j:=private.genuine_lock_batch_641(p_batch_id);
  IF j.batch_id IS NULL OR j.business_id IS DISTINCT FROM p_business_id OR j.product_line_id IS DISTINCT FROM p_line_id
    OR j.admitted_by IS DISTINCT FROM p_actor OR NOT private.genuine_actor_641(p_business_id,p_actor,false)
    OR private.genuine_grant_641(p_business_id) IS DISTINCT FROM j.grant_id THEN RETURN NULL; END IF;
  SELECT * INTO b FROM public.genuine_upload_batches WHERE id=p_batch_id;
  IF b.source<>'uploaded' OR j.phase NOT IN ('awaiting_upload','validating','inserting','completed_cleanup','completed')
    OR (j.phase IN ('awaiting_upload','validating','inserting') AND NOT COALESCE(private.genuine_job_publishable_641(j),false)) THEN RETURN NULL; END IF;
  RETURN jsonb_build_object('phase',j.phase,'source_path',b.file_path,'object_bytes',j.object_bytes,
    'object_digest',j.object_digest,'object_version',j.object_version);
END;
$$;
CREATE OR REPLACE FUNCTION public.svc_genuine_upload_status_646(p_business_id uuid, p_line_id uuid, p_batch_id uuid, p_actor uuid)
RETURNS jsonb LANGUAGE sql SECURITY INVOKER SET search_path='' AS $$
  SELECT private.genuine_service_upload_status_646(p_business_id, p_line_id, p_batch_id, p_actor)
$$;
ALTER FUNCTION private.genuine_service_upload_status_646(uuid, uuid, uuid, uuid) OWNER TO postgres;
ALTER FUNCTION public.svc_genuine_upload_status_646(uuid, uuid, uuid, uuid) OWNER TO postgres;
REVOKE ALL ON FUNCTION private.genuine_service_upload_status_646(uuid, uuid, uuid, uuid), public.svc_genuine_upload_status_646(uuid, uuid, uuid, uuid) FROM PUBLIC,anon,authenticated,service_role;
GRANT EXECUTE ON FUNCTION private.genuine_service_upload_status_646(uuid, uuid, uuid, uuid), public.svc_genuine_upload_status_646(uuid, uuid, uuid, uuid) TO service_role;

REVOKE ALL ON FUNCTION private.genuine_service_admit_batch_645(uuid,uuid,uuid,uuid,text,integer),public.svc_genuine_admit_batch_645(uuid,uuid,uuid,uuid,text,integer) FROM PUBLIC,anon,authenticated,service_role;
REVOKE ALL ON FUNCTION private.genuine_service_upload_grant_645(uuid,uuid,uuid,uuid),public.svc_genuine_upload_grant_645(uuid,uuid,uuid,uuid) FROM PUBLIC,anon,authenticated,service_role;
REVOKE ALL ON FUNCTION private.genuine_service_worker_cleanup_batch_645(uuid,uuid,boolean),public.svc_genuine_worker_cleanup_batch_645(uuid,uuid,boolean) FROM PUBLIC,anon,authenticated,service_role;

CREATE OR REPLACE FUNCTION private.genuine_service_admit_batch_646(p_business_id uuid, p_line_id uuid, p_actor uuid, p_request_id uuid, p_source text, p_reserved_rows integer)
RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path='' AS $$
DECLARE b public.businesses%ROWTYPE;
BEGIN
  -- The M637 first-batch freeze and M641 admission serialize on this row.
  -- Only an otherwise eligible NEW admission receives the new refusal;
  -- existing request replay/conflict and all prior denials stay in M641.
  b:=private.genuine_lock_brand_641(p_business_id);
  IF b.id IS NOT NULL AND private.genuine_actor_641(p_business_id,p_actor,false)
    AND private.genuine_grant_641(p_business_id) IS NOT NULL
    AND p_source IN ('generated','uploaded') AND p_request_id IS NOT NULL AND p_reserved_rows BETWEEN 1 AND 5000000
    AND EXISTS(SELECT 1 FROM public.genuine_product_lines WHERE business_id=p_business_id AND id=p_line_id
      AND contract_admitted_at IS NOT NULL AND status='active')
    AND NOT EXISTS(SELECT 1 FROM public.genuine_batch_jobs WHERE business_id=p_business_id AND request_id=p_request_id)
    AND (b.bot_code IS NULL OR b.bot_code COLLATE pg_catalog."C" !~ '^[A-Z0-9-]{1,30}$'
      OR b.bot_code COLLATE pg_catalog."C" !~ '[A-Z0-9]') THEN
    RETURN jsonb_build_object('error','bot_code_unavailable');
  END IF;
  RETURN private.genuine_admit_batch_641(p_business_id,p_line_id,p_actor,p_request_id,p_source,p_reserved_rows);
END;
$$;
CREATE OR REPLACE FUNCTION public.svc_genuine_admit_batch_646(p_business_id uuid, p_line_id uuid, p_actor uuid, p_request_id uuid, p_source text, p_reserved_rows integer)
RETURNS jsonb LANGUAGE sql SECURITY INVOKER SET search_path='' AS $$
  SELECT private.genuine_service_admit_batch_646(p_business_id, p_line_id, p_actor, p_request_id, p_source, p_reserved_rows)
$$;
ALTER FUNCTION private.genuine_service_admit_batch_646(uuid, uuid, uuid, uuid, text, integer) OWNER TO postgres;
ALTER FUNCTION public.svc_genuine_admit_batch_646(uuid, uuid, uuid, uuid, text, integer) OWNER TO postgres;
REVOKE ALL ON FUNCTION private.genuine_service_admit_batch_646(uuid, uuid, uuid, uuid, text, integer), public.svc_genuine_admit_batch_646(uuid, uuid, uuid, uuid, text, integer) FROM PUBLIC,anon,authenticated,service_role;
GRANT EXECUTE ON FUNCTION private.genuine_service_admit_batch_646(uuid, uuid, uuid, uuid, text, integer), public.svc_genuine_admit_batch_646(uuid, uuid, uuid, uuid, text, integer) TO service_role;

CREATE OR REPLACE FUNCTION private.genuine_service_upload_grant_646(p_business_id uuid, p_line_id uuid, p_batch_id uuid, p_actor uuid)
RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path='' AS $$
DECLARE answer jsonb; j public.genuine_batch_jobs%ROWTYPE; canonical_path text;
BEGIN
  -- Reuse exact M645 admission, actor, deadline, and token-envelope authority.
  -- The provider token may be minted only after this transaction commits.
  answer:=private.genuine_service_upload_grant_645(p_business_id,p_line_id,p_batch_id,p_actor);
  IF answer IS NULL THEN RETURN NULL; END IF;
  SELECT * INTO j FROM public.genuine_batch_jobs WHERE batch_id=p_batch_id;
  canonical_path:=p_business_id::text||'/'||p_batch_id::text||'/source.csv';
  IF j.batch_id IS NULL OR j.business_id IS DISTINCT FROM p_business_id OR j.product_line_id IS DISTINCT FROM p_line_id
    OR j.upload_token_valid_until IS NULL OR answer->>'object_path' IS DISTINCT FROM canonical_path THEN
    RAISE EXCEPTION 'Verify import grant identity unavailable';
  END IF;
  INSERT INTO private.genuine_import_cleanup_646 AS d(batch_id,business_id,product_line_id,source_path,upload_token_valid_until)
    VALUES(p_batch_id,p_business_id,p_line_id,canonical_path,j.upload_token_valid_until)
    ON CONFLICT(batch_id) DO UPDATE SET upload_token_valid_until=greatest(d.upload_token_valid_until,EXCLUDED.upload_token_valid_until)
    WHERE d.business_id=EXCLUDED.business_id AND d.product_line_id=EXCLUDED.product_line_id
      AND d.source_path=EXCLUDED.source_path AND d.parent_deleted_at IS NULL AND d.object_deleted_at IS NULL;
  IF NOT FOUND THEN RAISE EXCEPTION 'Verify import cleanup duty unavailable'; END IF;
  RETURN answer;
END;
$$;
CREATE OR REPLACE FUNCTION public.svc_genuine_upload_grant_646(p_business_id uuid, p_line_id uuid, p_batch_id uuid, p_actor uuid)
RETURNS jsonb LANGUAGE sql SECURITY INVOKER SET search_path='' AS $$
  SELECT private.genuine_service_upload_grant_646(p_business_id, p_line_id, p_batch_id, p_actor)
$$;
ALTER FUNCTION private.genuine_service_upload_grant_646(uuid, uuid, uuid, uuid) OWNER TO postgres;
ALTER FUNCTION public.svc_genuine_upload_grant_646(uuid, uuid, uuid, uuid) OWNER TO postgres;
REVOKE ALL ON FUNCTION private.genuine_service_upload_grant_646(uuid, uuid, uuid, uuid), public.svc_genuine_upload_grant_646(uuid, uuid, uuid, uuid) FROM PUBLIC,anon,authenticated,service_role;
GRANT EXECUTE ON FUNCTION private.genuine_service_upload_grant_646(uuid, uuid, uuid, uuid), public.svc_genuine_upload_grant_646(uuid, uuid, uuid, uuid) TO service_role;

CREATE OR REPLACE FUNCTION private.genuine_service_worker_cleanup_batch_646(p_batch_id uuid, p_token uuid, p_object_deleted boolean)
RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path='' AS $$
DECLARE j public.genuine_batch_jobs%ROWTYPE; duty private.genuine_import_cleanup_646%ROWTYPE; answer jsonb;
BEGIN
  j:=private.genuine_lock_batch_641(p_batch_id);
  IF NOT COALESCE(private.genuine_job_current_641(j,p_token),false) OR j.phase NOT IN ('completed_cleanup','failed_cleanup') THEN
    RETURN jsonb_build_object('error','stale_cleanup');
  END IF;
  IF j.upload_token_valid_until IS NOT NULL THEN
    SELECT * INTO duty FROM private.genuine_import_cleanup_646 WHERE batch_id=p_batch_id FOR UPDATE;
    IF NOT FOUND OR duty.business_id IS DISTINCT FROM j.business_id OR duty.product_line_id IS DISTINCT FROM j.product_line_id
      OR duty.upload_token_valid_until IS DISTINCT FROM j.upload_token_valid_until OR duty.parent_deleted_at IS NOT NULL THEN
      RETURN jsonb_build_object('error','import_cleanup_duty_missing');
    END IF;
    IF p_object_deleted IS TRUE AND duty.upload_token_valid_until>clock_timestamp() THEN
      RETURN jsonb_build_object('error','upload_token_live');
    END IF;
  END IF;
  -- p_object_deleted is the trusted worker's certified expiry and actual
  -- provider absence acknowledgement. The migration makes no storage call.
  answer:=private.genuine_service_worker_cleanup_batch_645(p_batch_id,p_token,p_object_deleted);
  IF p_object_deleted IS TRUE AND duty.batch_id IS NOT NULL AND NOT (answer ? 'error')
    AND EXISTS(SELECT 1 FROM public.genuine_batch_jobs WHERE batch_id=p_batch_id AND object_deleted_at IS NOT NULL) THEN
    UPDATE private.genuine_import_cleanup_646 SET object_deleted_at=COALESCE(object_deleted_at,clock_timestamp()) WHERE batch_id=p_batch_id;
  END IF;
  RETURN answer;
END;
$$;
CREATE OR REPLACE FUNCTION public.svc_genuine_worker_cleanup_batch_646(p_batch_id uuid, p_token uuid, p_object_deleted boolean)
RETURNS jsonb LANGUAGE sql SECURITY INVOKER SET search_path='' AS $$
  SELECT private.genuine_service_worker_cleanup_batch_646(p_batch_id, p_token, p_object_deleted)
$$;
ALTER FUNCTION private.genuine_service_worker_cleanup_batch_646(uuid, uuid, boolean) OWNER TO postgres;
ALTER FUNCTION public.svc_genuine_worker_cleanup_batch_646(uuid, uuid, boolean) OWNER TO postgres;
REVOKE ALL ON FUNCTION private.genuine_service_worker_cleanup_batch_646(uuid, uuid, boolean), public.svc_genuine_worker_cleanup_batch_646(uuid, uuid, boolean) FROM PUBLIC,anon,authenticated,service_role;
GRANT EXECUTE ON FUNCTION private.genuine_service_worker_cleanup_batch_646(uuid, uuid, boolean), public.svc_genuine_worker_cleanup_batch_646(uuid, uuid, boolean) TO service_role;

CREATE OR REPLACE FUNCTION private.genuine_service_worker_claim_orphan_import_646()
RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path='' AS $$
DECLARE d private.genuine_import_cleanup_646%ROWTYPE;
BEGIN
  PERFORM private.genuine_rc_641();
  SELECT x.* INTO d FROM private.genuine_import_cleanup_646 x
    WHERE x.object_deleted_at IS NULL AND x.upload_token_valid_until<=clock_timestamp()
      AND x.parent_deleted_at IS NOT NULL AND x.parent_deleted_at+interval '2 minutes'<=clock_timestamp()
      AND (x.last_worker_lease_until IS NULL OR x.last_worker_lease_until+interval '2 minutes'<=clock_timestamp())
      AND NOT EXISTS(SELECT 1 FROM public.genuine_batch_jobs j WHERE j.batch_id=x.batch_id)
      AND (x.orphan_lease_token IS NULL OR x.orphan_lease_until<=clock_timestamp())
    ORDER BY x.upload_token_valid_until,x.parent_deleted_at,x.batch_id FOR UPDATE OF x SKIP LOCKED LIMIT 1;
  IF NOT FOUND THEN RETURN NULL; END IF;
  UPDATE private.genuine_import_cleanup_646 SET orphan_lease_token=private.genuine_lease_nonce_645(),orphan_lease_until=clock_timestamp()+interval '2 minutes'
    WHERE batch_id=d.batch_id RETURNING * INTO d;
  RETURN jsonb_build_object('business_id',d.business_id,'batch_id',d.batch_id,'source_path',d.source_path,
    'upload_token_valid_until',d.upload_token_valid_until,'lease_token',d.orphan_lease_token,'lease_until',d.orphan_lease_until);
END;
$$;
CREATE OR REPLACE FUNCTION public.svc_genuine_worker_claim_orphan_import_646()
RETURNS jsonb LANGUAGE sql SECURITY INVOKER SET search_path='' AS $$
  SELECT private.genuine_service_worker_claim_orphan_import_646()
$$;
ALTER FUNCTION private.genuine_service_worker_claim_orphan_import_646() OWNER TO postgres;
ALTER FUNCTION public.svc_genuine_worker_claim_orphan_import_646() OWNER TO postgres;
REVOKE ALL ON FUNCTION private.genuine_service_worker_claim_orphan_import_646(), public.svc_genuine_worker_claim_orphan_import_646() FROM PUBLIC,anon,authenticated,service_role;
GRANT EXECUTE ON FUNCTION private.genuine_service_worker_claim_orphan_import_646(), public.svc_genuine_worker_claim_orphan_import_646() TO service_role;

CREATE OR REPLACE FUNCTION private.genuine_service_worker_orphan_import_cleanup_646(p_batch_id uuid, p_token uuid, p_object_deleted boolean)
RETURNS boolean LANGUAGE plpgsql SECURITY DEFINER SET search_path='' AS $$
DECLARE d private.genuine_import_cleanup_646%ROWTYPE;
BEGIN
  PERFORM private.genuine_rc_641();
  SELECT * INTO d FROM private.genuine_import_cleanup_646 WHERE batch_id=p_batch_id FOR UPDATE;
  IF NOT FOUND OR p_token IS NULL OR d.orphan_lease_token IS DISTINCT FROM p_token OR d.orphan_lease_until<=clock_timestamp()
    OR d.upload_token_valid_until>clock_timestamp() OR d.parent_deleted_at IS NULL OR d.parent_deleted_at+interval '2 minutes'>clock_timestamp()
    OR (d.last_worker_lease_until IS NOT NULL AND d.last_worker_lease_until+interval '2 minutes'>clock_timestamp())
    OR d.object_deleted_at IS NOT NULL OR EXISTS(SELECT 1 FROM public.genuine_batch_jobs j WHERE j.batch_id=p_batch_id)
    OR p_object_deleted IS NOT TRUE THEN RETURN false; END IF;
  UPDATE private.genuine_import_cleanup_646 SET object_deleted_at=clock_timestamp(),orphan_lease_token=NULL,orphan_lease_until=NULL
    WHERE batch_id=p_batch_id;
  RETURN true;
END;
$$;
CREATE OR REPLACE FUNCTION public.svc_genuine_worker_orphan_import_cleanup_646(p_batch_id uuid, p_token uuid, p_object_deleted boolean)
RETURNS boolean LANGUAGE sql SECURITY INVOKER SET search_path='' AS $$
  SELECT private.genuine_service_worker_orphan_import_cleanup_646(p_batch_id, p_token, p_object_deleted)
$$;
ALTER FUNCTION private.genuine_service_worker_orphan_import_cleanup_646(uuid, uuid, boolean) OWNER TO postgres;
ALTER FUNCTION public.svc_genuine_worker_orphan_import_cleanup_646(uuid, uuid, boolean) OWNER TO postgres;
REVOKE ALL ON FUNCTION private.genuine_service_worker_orphan_import_cleanup_646(uuid, uuid, boolean), public.svc_genuine_worker_orphan_import_cleanup_646(uuid, uuid, boolean) FROM PUBLIC,anon,authenticated,service_role;
GRANT EXECUTE ON FUNCTION private.genuine_service_worker_orphan_import_cleanup_646(uuid, uuid, boolean), public.svc_genuine_worker_orphan_import_cleanup_646(uuid, uuid, boolean) TO service_role;

DO $verify$
DECLARE f record; n integer:=0;
BEGIN
  FOR f IN SELECT p.oid,p.prosecdef,p.proowner,p.proconfig,s.nspname FROM pg_proc p JOIN pg_namespace s ON s.oid=p.pronamespace
       WHERE (s.nspname='public' AND p.proname LIKE 'svc_genuine_%_646')
          OR (s.nspname='private' AND p.proname LIKE 'genuine_service_%_646') LOOP
    n:=n+1;
    IF f.proowner<>'postgres'::regrole OR f.prosecdef IS DISTINCT FROM (f.nspname='private')
      OR f.proconfig IS DISTINCT FROM ARRAY['search_path=""'] OR has_function_privilege('anon',f.oid,'EXECUTE')
      OR has_function_privilege('authenticated',f.oid,'EXECUTE') OR NOT has_function_privilege('service_role',f.oid,'EXECUTE')
      OR EXISTS(SELECT 1 FROM aclexplode(COALESCE((SELECT proacl FROM pg_proc WHERE oid=f.oid),acldefault('f',f.proowner))) a
        WHERE a.grantee NOT IN (f.proowner,'service_role'::regrole) OR a.is_grantable) THEN
      RAISE EXCEPTION 'M646 unexpected facade authority: %',f.oid::regprocedure;
    END IF;
  END LOOP;
  IF n<>46 THEN RAISE EXCEPTION 'M646 facade inventory differs'; END IF;
  IF EXISTS(SELECT 1 FROM pg_proc p JOIN pg_namespace s ON s.oid=p.pronamespace WHERE
    ((s.nspname='private' AND p.proname IN ('genuine_service_worker_validate_chunk_645','genuine_service_worker_finish_validation_645','genuine_service_worker_complete_batch_645','genuine_service_worker_batch_context_645','genuine_service_worker_export_complete_645','genuine_service_worker_export_cleanup_645','genuine_service_admit_batch_645','genuine_service_upload_grant_645','genuine_service_worker_cleanup_batch_645')) OR
     (s.nspname='public' AND p.proname IN ('svc_genuine_worker_validate_chunk_645','svc_genuine_worker_finish_validation_645','svc_genuine_worker_complete_batch_645','svc_genuine_worker_batch_context_645','svc_genuine_worker_export_complete_645','svc_genuine_worker_export_cleanup_645','svc_genuine_admit_batch_645','svc_genuine_upload_grant_645','svc_genuine_worker_cleanup_batch_645')))
    AND (has_function_privilege('service_role',p.oid,'EXECUTE') OR has_function_privilege('authenticated',p.oid,'EXECUTE') OR has_function_privilege('anon',p.oid,'EXECUTE')))
    THEN RAISE EXCEPTION 'M646 obsolete worker authority callable'; END IF;
  IF NOT EXISTS(SELECT 1 FROM pg_class WHERE oid='private.genuine_import_cleanup_646'::regclass AND relrowsecurity AND relowner='postgres'::regrole)
    OR has_table_privilege('service_role','private.genuine_import_cleanup_646','SELECT,INSERT,UPDATE,DELETE,TRUNCATE,REFERENCES,TRIGGER')
    OR has_table_privilege('authenticated','private.genuine_import_cleanup_646','SELECT,INSERT,UPDATE,DELETE,TRUNCATE,REFERENCES,TRIGGER')
    OR has_table_privilege('anon','private.genuine_import_cleanup_646','SELECT,INSERT,UPDATE,DELETE,TRUNCATE,REFERENCES,TRIGGER')
    OR has_function_privilege('service_role','private.genuine_import_parent_delete_646()','EXECUTE')
    OR has_function_privilege('authenticated','private.genuine_import_parent_delete_646()','EXECUTE')
    OR has_function_privilege('anon','private.genuine_import_parent_delete_646()','EXECUTE') THEN
    RAISE EXCEPTION 'M646 unexpected direct import cleanup authority';
  END IF;
  IF NOT EXISTS(SELECT 1 FROM pg_class WHERE oid='private.genuine_export_assembly_646'::regclass AND relrowsecurity AND relowner='postgres'::regrole)
    OR has_table_privilege('service_role','private.genuine_export_assembly_646','SELECT,INSERT,UPDATE,DELETE,TRUNCATE,REFERENCES,TRIGGER')
    OR has_table_privilege('authenticated','private.genuine_export_assembly_646','SELECT,INSERT,UPDATE,DELETE,TRUNCATE,REFERENCES,TRIGGER')
    OR has_table_privilege('anon','private.genuine_export_assembly_646','SELECT,INSERT,UPDATE,DELETE,TRUNCATE,REFERENCES,TRIGGER') THEN
    RAISE EXCEPTION 'M646 unexpected direct assembly authority';
  END IF;
END $verify$;
COMMIT;
