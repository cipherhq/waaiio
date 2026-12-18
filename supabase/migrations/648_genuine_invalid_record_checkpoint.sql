-- M648: durable, raw-free progress through an already-invalid CSV record.
-- A record counts once only when its boundary is known. No provider calls,
-- customer activation or changes to the historical M646 migration.
BEGIN;
SET LOCAL lock_timeout='5s';
DO $preflight$
BEGIN
  IF to_regprocedure('private.genuine_worker_unused_646()') IS NULL THEN RAISE EXCEPTION 'M648 requires M646'; END IF;
  IF NOT private.genuine_worker_unused_646() THEN RAISE EXCEPTION 'M648 requires unused inactive Verify'; END IF;
END $preflight$;

ALTER TABLE public.genuine_batch_jobs ADD COLUMN IF NOT EXISTS discard_record_start bigint,
  ADD COLUMN IF NOT EXISTS discard_offset bigint,
  ADD COLUMN IF NOT EXISTS discard_state text,
  ADD COLUMN IF NOT EXISTS discard_reason text;
ALTER TABLE public.genuine_batch_jobs DROP CONSTRAINT IF EXISTS genuine_discard_checkpoint_648;
ALTER TABLE public.genuine_batch_jobs ADD CONSTRAINT genuine_discard_checkpoint_648 CHECK (
  (discard_record_start IS NULL)=(discard_offset IS NULL)
  AND (discard_record_start IS NULL)=(discard_state IS NULL)
  AND (discard_record_start IS NULL)=(discard_reason IS NULL)
  AND (discard_record_start IS NULL OR (
    discard_record_start=scan_byte AND discard_record_start>0 AND discard_offset>discard_record_start
    AND object_bytes IS NOT NULL AND object_version IS NOT NULL AND discard_offset<object_bytes
    AND discard_state IN ('unquoted','quoted','after_quote','cr') AND discard_reason='invalid_csv'))
);

-- A parsed dependency makes M646 rollback impossible while this layer exists.
CREATE OR REPLACE FUNCTION private.genuine_discard_unused_648()
RETURNS boolean LANGUAGE sql STABLE SECURITY INVOKER SET search_path=''
BEGIN ATOMIC
  SELECT private.genuine_worker_unused_646()
    AND NOT EXISTS(SELECT 1 FROM public.genuine_batch_jobs WHERE discard_record_start IS NOT NULL);
END;
ALTER FUNCTION private.genuine_discard_unused_648() OWNER TO postgres;
REVOKE ALL ON FUNCTION private.genuine_discard_unused_648() FROM PUBLIC,anon,authenticated,service_role;

REVOKE ALL ON FUNCTION private.genuine_service_worker_batch_context_646(uuid,uuid),public.svc_genuine_worker_batch_context_646(uuid,uuid) FROM PUBLIC,anon,authenticated,service_role;
REVOKE ALL ON FUNCTION private.genuine_service_worker_validate_chunk_646(uuid,uuid,integer,bigint,bigint,jsonb),public.svc_genuine_worker_validate_chunk_646(uuid,uuid,integer,bigint,bigint,jsonb) FROM PUBLIC,anon,authenticated,service_role;
REVOKE ALL ON FUNCTION private.genuine_service_worker_finish_validation_646(uuid,uuid,text),public.svc_genuine_worker_finish_validation_646(uuid,uuid,text) FROM PUBLIC,anon,authenticated,service_role;

CREATE OR REPLACE FUNCTION private.genuine_service_worker_batch_context_648(p_batch_id uuid, p_token uuid)
RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path='' AS $$
DECLARE context jsonb; j public.genuine_batch_jobs%ROWTYPE;
BEGIN
  context:=private.genuine_service_worker_batch_context_646(p_batch_id,p_token);
  IF context IS NULL THEN RETURN NULL; END IF;
  SELECT * INTO j FROM public.genuine_batch_jobs WHERE batch_id=p_batch_id;
  RETURN context||jsonb_build_object('discard_record_start',j.discard_record_start,'discard_offset',j.discard_offset,
    'discard_state',j.discard_state,'discard_reason',j.discard_reason);
END;
$$;
CREATE OR REPLACE FUNCTION public.svc_genuine_worker_batch_context_648(p_batch_id uuid, p_token uuid)
RETURNS jsonb LANGUAGE sql SECURITY INVOKER SET search_path='' AS $$
  SELECT private.genuine_service_worker_batch_context_648(p_batch_id, p_token)
$$;
ALTER FUNCTION private.genuine_service_worker_batch_context_648(uuid, uuid) OWNER TO postgres;
ALTER FUNCTION public.svc_genuine_worker_batch_context_648(uuid, uuid) OWNER TO postgres;
REVOKE ALL ON FUNCTION private.genuine_service_worker_batch_context_648(uuid, uuid), public.svc_genuine_worker_batch_context_648(uuid, uuid) FROM PUBLIC,anon,authenticated,service_role;
GRANT EXECUTE ON FUNCTION private.genuine_service_worker_batch_context_648(uuid, uuid), public.svc_genuine_worker_batch_context_648(uuid, uuid) TO service_role;

CREATE OR REPLACE FUNCTION private.genuine_service_worker_validate_chunk_648(p_batch_id uuid, p_token uuid, p_expected_cursor integer, p_expected_byte bigint, p_next_byte bigint, p_rows jsonb)
RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path='' AS $$
DECLARE j public.genuine_batch_jobs%ROWTYPE;
BEGIN
  j:=private.genuine_lock_batch_641(p_batch_id);
  IF NOT COALESCE(private.genuine_job_current_641(j,p_token),false) OR NOT COALESCE(private.genuine_job_publishable_641(j),false)
    OR j.phase<>'validating' THEN RETURN jsonb_build_object('advanced',false,'error','stale_worker'); END IF;
  IF j.discard_record_start IS NOT NULL THEN RETURN jsonb_build_object('advanced',false,'error','discard_in_progress'); END IF;
  RETURN private.genuine_service_worker_validate_chunk_646(p_batch_id,p_token,p_expected_cursor,p_expected_byte,p_next_byte,p_rows);
END;
$$;
CREATE OR REPLACE FUNCTION public.svc_genuine_worker_validate_chunk_648(p_batch_id uuid, p_token uuid, p_expected_cursor integer, p_expected_byte bigint, p_next_byte bigint, p_rows jsonb)
RETURNS jsonb LANGUAGE sql SECURITY INVOKER SET search_path='' AS $$
  SELECT private.genuine_service_worker_validate_chunk_648(p_batch_id, p_token, p_expected_cursor, p_expected_byte, p_next_byte, p_rows)
$$;
ALTER FUNCTION private.genuine_service_worker_validate_chunk_648(uuid, uuid, integer, bigint, bigint, jsonb) OWNER TO postgres;
ALTER FUNCTION public.svc_genuine_worker_validate_chunk_648(uuid, uuid, integer, bigint, bigint, jsonb) OWNER TO postgres;
REVOKE ALL ON FUNCTION private.genuine_service_worker_validate_chunk_648(uuid, uuid, integer, bigint, bigint, jsonb), public.svc_genuine_worker_validate_chunk_648(uuid, uuid, integer, bigint, bigint, jsonb) FROM PUBLIC,anon,authenticated,service_role;
GRANT EXECUTE ON FUNCTION private.genuine_service_worker_validate_chunk_648(uuid, uuid, integer, bigint, bigint, jsonb), public.svc_genuine_worker_validate_chunk_648(uuid, uuid, integer, bigint, bigint, jsonb) TO service_role;

CREATE OR REPLACE FUNCTION private.genuine_service_worker_finish_validation_648(p_batch_id uuid, p_token uuid, p_digest text)
RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path='' AS $$
DECLARE j public.genuine_batch_jobs%ROWTYPE;
BEGIN
  j:=private.genuine_lock_batch_641(p_batch_id);
  IF NOT COALESCE(private.genuine_job_current_641(j,p_token),false) OR NOT COALESCE(private.genuine_job_publishable_641(j),false)
    OR j.phase<>'validating' OR j.discard_record_start IS NOT NULL THEN RETURN jsonb_build_object('state','stale'); END IF;
  RETURN private.genuine_service_worker_finish_validation_646(p_batch_id,p_token,p_digest);
END;
$$;
CREATE OR REPLACE FUNCTION public.svc_genuine_worker_finish_validation_648(p_batch_id uuid, p_token uuid, p_digest text)
RETURNS jsonb LANGUAGE sql SECURITY INVOKER SET search_path='' AS $$
  SELECT private.genuine_service_worker_finish_validation_648(p_batch_id, p_token, p_digest)
$$;
ALTER FUNCTION private.genuine_service_worker_finish_validation_648(uuid, uuid, text) OWNER TO postgres;
ALTER FUNCTION public.svc_genuine_worker_finish_validation_648(uuid, uuid, text) OWNER TO postgres;
REVOKE ALL ON FUNCTION private.genuine_service_worker_finish_validation_648(uuid, uuid, text), public.svc_genuine_worker_finish_validation_648(uuid, uuid, text) FROM PUBLIC,anon,authenticated,service_role;
GRANT EXECUTE ON FUNCTION private.genuine_service_worker_finish_validation_648(uuid, uuid, text), public.svc_genuine_worker_finish_validation_648(uuid, uuid, text) TO service_role;

CREATE OR REPLACE FUNCTION private.genuine_service_worker_discard_progress_648(p_batch_id uuid, p_token uuid, p_object_version text, p_record_start bigint, p_expected_offset bigint, p_next_offset bigint, p_expected_state text, p_parser_state text, p_reason text, p_boundary boolean, p_terminal_structure boolean)
RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path='' AS $$
DECLARE j public.genuine_batch_jobs%ROWTYPE; answer jsonb; summary jsonb;
BEGIN
  j:=private.genuine_lock_batch_641(p_batch_id);
  IF NOT COALESCE(private.genuine_job_current_641(j,p_token),false) OR NOT COALESCE(private.genuine_job_publishable_641(j),false)
    OR j.phase<>'validating' OR j.object_version IS NULL OR j.object_version IS DISTINCT FROM p_object_version
    OR j.scan_byte IS DISTINCT FROM p_record_start OR p_record_start IS NULL OR p_record_start<=0
    OR COALESCE(j.discard_record_start,j.scan_byte) IS DISTINCT FROM p_record_start
    OR COALESCE(j.discard_offset,j.scan_byte) IS DISTINCT FROM p_expected_offset
    OR j.discard_state IS DISTINCT FROM p_expected_state THEN
    RETURN jsonb_build_object('advanced',false,'error','stale_worker');
  END IF;
  -- The header has been validated and the worker has identified an actual
  -- invalid data record. A row-limit sentinel still uses the M646 path.
  IF j.scan_cursor>=5000000 OR p_reason IS DISTINCT FROM 'invalid_csv'
    OR p_parser_state IS NULL OR p_parser_state NOT IN ('unquoted','quoted','after_quote','cr')
    OR p_boundary IS NULL OR p_terminal_structure IS NULL OR (p_boundary AND p_terminal_structure)
    OR p_next_offset IS NULL OR p_next_offset<p_expected_offset OR p_next_offset>j.object_bytes
    OR p_next_offset<=p_record_start
    OR (p_next_offset=p_expected_offset AND (p_boundary IS NOT TRUE OR j.discard_state IS DISTINCT FROM 'cr'))
    OR (j.discard_state='cr' AND (p_boundary IS NOT TRUE OR p_next_offset-p_expected_offset>1)) THEN
    RETURN jsonb_build_object('advanced',false,'error','invalid_checkpoint');
  END IF;

  IF p_terminal_structure THEN
    -- At EOF an unclosed quote defines one invalid terminal record. Do not
    -- invent any more ordinals or claim a well-delimited scan boundary.
    IF p_next_offset IS DISTINCT FROM j.object_bytes OR p_parser_state<>'quoted' THEN
      RETURN jsonb_build_object('advanced',false,'error','invalid_checkpoint');
    END IF;
    summary:=private.genuine_merge_errors_646(j.scan_errors,jsonb_build_array(jsonb_build_object('row',j.scan_cursor+1,'reason','invalid_csv')));
    IF NOT private.genuine_fail_batch_641(p_batch_id,p_token,'invalid_csv_structure',j.scan_error_count+1,summary) THEN
      RETURN jsonb_build_object('advanced',false,'error','stale_worker');
    END IF;
    UPDATE public.genuine_batch_jobs SET scan_error_count=scan_error_count+1,scan_errors=summary,
      discard_record_start=NULL,discard_offset=NULL,discard_state=NULL,discard_reason=NULL WHERE batch_id=p_batch_id;
    RETURN jsonb_build_object('advanced',true,'state','failed');
  END IF;

  IF p_boundary THEN
    IF p_parser_state='quoted' THEN RETURN jsonb_build_object('advanced',false,'error','invalid_checkpoint'); END IF;
    -- Clear the partial checkpoint only inside this transaction so the
    -- existing M646 scan authority can commit the single complete ordinal.
    -- If the delegated authority declines, restore the exact checkpoint.
    UPDATE public.genuine_batch_jobs SET discard_record_start=NULL,discard_offset=NULL,discard_state=NULL,discard_reason=NULL
      WHERE batch_id=p_batch_id;
    answer:=private.genuine_service_worker_validate_chunk_646(p_batch_id,p_token,j.scan_cursor,j.scan_byte,p_next_offset,
      jsonb_build_array(jsonb_build_object('row_number',j.scan_cursor+1,'reason','invalid_csv')));
    IF answer->>'advanced'='true' THEN
      RETURN answer||jsonb_build_object('state',COALESCE(answer->>'state','record_committed'));
    END IF;
    UPDATE public.genuine_batch_jobs SET discard_record_start=j.discard_record_start,discard_offset=j.discard_offset,
      discard_state=j.discard_state,discard_reason=j.discard_reason WHERE batch_id=p_batch_id;
    RETURN answer;
  END IF;

  -- Partial progress is always strictly before EOF. The worker must resolve
  -- a known boundary or terminal quote structure at EOF in that same CAS.
  IF p_next_offset>=j.object_bytes THEN RETURN jsonb_build_object('advanced',false,'error','invalid_checkpoint'); END IF;
  UPDATE public.genuine_batch_jobs SET discard_record_start=p_record_start,discard_offset=p_next_offset,
    discard_state=p_parser_state,discard_reason=p_reason WHERE batch_id=p_batch_id;
  RETURN jsonb_build_object('advanced',true,'state','discarding');
END;
$$;
CREATE OR REPLACE FUNCTION public.svc_genuine_worker_discard_progress_648(p_batch_id uuid, p_token uuid, p_object_version text, p_record_start bigint, p_expected_offset bigint, p_next_offset bigint, p_expected_state text, p_parser_state text, p_reason text, p_boundary boolean, p_terminal_structure boolean)
RETURNS jsonb LANGUAGE sql SECURITY INVOKER SET search_path='' AS $$
  SELECT private.genuine_service_worker_discard_progress_648(p_batch_id, p_token, p_object_version, p_record_start, p_expected_offset, p_next_offset, p_expected_state, p_parser_state, p_reason, p_boundary, p_terminal_structure)
$$;
ALTER FUNCTION private.genuine_service_worker_discard_progress_648(uuid, uuid, text, bigint, bigint, bigint, text, text, text, boolean, boolean) OWNER TO postgres;
ALTER FUNCTION public.svc_genuine_worker_discard_progress_648(uuid, uuid, text, bigint, bigint, bigint, text, text, text, boolean, boolean) OWNER TO postgres;
REVOKE ALL ON FUNCTION private.genuine_service_worker_discard_progress_648(uuid, uuid, text, bigint, bigint, bigint, text, text, text, boolean, boolean), public.svc_genuine_worker_discard_progress_648(uuid, uuid, text, bigint, bigint, bigint, text, text, text, boolean, boolean) FROM PUBLIC,anon,authenticated,service_role;
GRANT EXECUTE ON FUNCTION private.genuine_service_worker_discard_progress_648(uuid, uuid, text, bigint, bigint, bigint, text, text, text, boolean, boolean), public.svc_genuine_worker_discard_progress_648(uuid, uuid, text, bigint, bigint, bigint, text, text, text, boolean, boolean) TO service_role;

DO $verify$
DECLARE f record; n integer:=0;
BEGIN
  FOR f IN SELECT p.oid,p.prosecdef,p.proowner,p.proconfig,s.nspname FROM pg_proc p JOIN pg_namespace s ON s.oid=p.pronamespace
      WHERE (s.nspname='public' AND p.proname LIKE 'svc_genuine_%_648')
        OR (s.nspname='private' AND p.proname LIKE 'genuine_service_%_648') LOOP
    n:=n+1;
    IF f.proowner<>'postgres'::regrole OR f.prosecdef IS DISTINCT FROM (f.nspname='private')
      OR f.proconfig IS DISTINCT FROM ARRAY['search_path=""'] OR has_function_privilege('anon',f.oid,'EXECUTE')
      OR has_function_privilege('authenticated',f.oid,'EXECUTE') OR NOT has_function_privilege('service_role',f.oid,'EXECUTE')
      OR EXISTS(SELECT 1 FROM aclexplode(COALESCE((SELECT proacl FROM pg_proc WHERE oid=f.oid),acldefault('f',f.proowner))) a
        WHERE a.grantee NOT IN (f.proowner,'service_role'::regrole) OR a.is_grantable) THEN
      RAISE EXCEPTION 'M648 unexpected facade authority: %',f.oid::regprocedure;
    END IF;
  END LOOP;
  IF n<>8 THEN RAISE EXCEPTION 'M648 facade inventory differs'; END IF;
  IF EXISTS(SELECT 1 FROM pg_proc p JOIN pg_namespace s ON s.oid=p.pronamespace WHERE
    ((s.nspname='private' AND p.proname IN ('genuine_service_worker_batch_context_646','genuine_service_worker_validate_chunk_646','genuine_service_worker_finish_validation_646'))
      OR (s.nspname='public' AND p.proname IN ('svc_genuine_worker_batch_context_646','svc_genuine_worker_validate_chunk_646','svc_genuine_worker_finish_validation_646')))
    AND (has_function_privilege('service_role',p.oid,'EXECUTE') OR has_function_privilege('authenticated',p.oid,'EXECUTE') OR has_function_privilege('anon',p.oid,'EXECUTE')))
    THEN RAISE EXCEPTION 'M648 obsolete validation authority callable'; END IF;
  IF has_function_privilege('service_role','private.genuine_discard_unused_648()','EXECUTE')
    OR has_function_privilege('authenticated','private.genuine_discard_unused_648()','EXECUTE')
    OR has_function_privilege('anon','private.genuine_discard_unused_648()','EXECUTE')
    OR has_table_privilege('service_role','public.genuine_batch_jobs','SELECT,INSERT,UPDATE,DELETE,TRUNCATE,REFERENCES,TRIGGER')
    OR has_table_privilege('authenticated','public.genuine_batch_jobs','SELECT,INSERT,UPDATE,DELETE,TRUNCATE,REFERENCES,TRIGGER')
    OR has_table_privilege('anon','public.genuine_batch_jobs','SELECT,INSERT,UPDATE,DELETE,TRUNCATE,REFERENCES,TRIGGER') THEN
    RAISE EXCEPTION 'M648 unexpected direct checkpoint authority';
  END IF;
END $verify$;
COMMIT;
