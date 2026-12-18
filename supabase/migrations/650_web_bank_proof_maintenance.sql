-- #1201 managed Bank proof maintenance and owner late-funds history. Inert until separately approved application use.
BEGIN;
DO $before$
DECLARE f pg_catalog.pg_proc%ROWTYPE;
BEGIN
  SELECT * INTO STRICT f FROM pg_catalog.pg_proc WHERE oid='private.web_bank_storage_guard_644()'::regprocedure;
  IF pg_catalog.encode(pg_catalog.sha256(pg_catalog.convert_to(f.prosrc,'UTF8')),'hex') NOT IN ('1654a3b0e2f359dc2804105b4d65476ea9319c00a5508b7291787a5e1b6cf156','4f3ae1d82756e28587c385c387124af11620b73dc20a889c4df87dc470a16125')
     OR NOT f.prosecdef OR f.proowner<>'postgres'::regrole OR f.proconfig IS DISTINCT FROM ARRAY['search_path=""']
     OR pg_catalog.has_function_privilege('anon',f.oid,'EXECUTE') OR pg_catalog.has_function_privilege('authenticated',f.oid,'EXECUTE')
     OR pg_catalog.has_function_privilege('service_role',f.oid,'EXECUTE')
  THEN RAISE EXCEPTION 'M650 storage guard predecessor drift'; END IF;
END $before$;

CREATE TABLE IF NOT EXISTS private.web_bank_upload_maintenance_650 (
  upload_id uuid PRIMARY KEY REFERENCES private.web_bank_uploads_644(id) ON DELETE RESTRICT,
  object_path text NOT NULL UNIQUE,
  provider_grant_until timestamptz NOT NULL,
  cleanup_lease uuid,
  lease_until timestamptz,
  object_id uuid,
  object_version text,
  completed_at timestamptz,
  CHECK ((cleanup_lease IS NULL)=(lease_until IS NULL)),
  CHECK ((object_id IS NULL)=(object_version IS NULL)),
  CHECK (object_version IS NULL OR char_length(object_version) BETWEEN 1 AND 128),
  CHECK (completed_at IS NULL OR cleanup_lease IS NOT NULL),
  CHECK (cleanup_lease IS NOT NULL OR object_id IS NULL)
);
ALTER TABLE private.web_bank_upload_maintenance_650 ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON TABLE private.web_bank_upload_maintenance_650 FROM PUBLIC,anon,authenticated,service_role;
-- No guessed deadline for legacy capabilities. Managed proof admission is inert
-- ahead of this migration; any upload without a durable envelope needs review.
DO $tracked$
BEGIN
  IF EXISTS (SELECT 1 FROM private.web_bank_uploads_644 u LEFT JOIN private.web_bank_upload_maintenance_650 m ON m.upload_id=u.id
      WHERE m.upload_id IS NULL OR m.object_path IS DISTINCT FROM u.object_path)
  THEN RAISE EXCEPTION 'M650 requires every existing upload to have a reviewed provider grant envelope'; END IF;
END $tracked$;

CREATE OR REPLACE FUNCTION private.web_bank_storage_guard_644()
RETURNS trigger LANGUAGE plpgsql SECURITY DEFINER SET search_path='' AS $$
DECLARE v_upload private.web_bank_uploads_644%ROWTYPE;
  v_maintenance private.web_bank_upload_maintenance_650%ROWTYPE;
BEGIN
  IF TG_OP='DELETE' AND OLD.bucket_id='web-bank-proof' THEN
    PERFORM private.web_tender_require_rc_640();
    IF current_setting('role',true) IS DISTINCT FROM 'service_role' AND session_user<>'service_role' THEN
      RAISE EXCEPTION 'web_bank_proof_storage_immutable' USING ERRCODE='42501';
    END IF;
    -- DELETE already holds the storage row. Never acquire the upload lock here:
    -- claims take the upload lock first and only read storage metadata; acceptance
    -- obtains its upload lock before checking the storage row.
    SELECT * INTO v_maintenance FROM private.web_bank_upload_maintenance_650 WHERE object_path=OLD.name FOR SHARE;
    IF NOT FOUND OR v_maintenance.completed_at IS NOT NULL OR v_maintenance.lease_until<=clock_timestamp()
      OR v_maintenance.cleanup_lease IS NULL OR OLD.id IS DISTINCT FROM v_maintenance.object_id
      OR to_jsonb(OLD)->>'version' IS DISTINCT FROM v_maintenance.object_version
      OR v_maintenance.provider_grant_until+interval '5 minutes'>clock_timestamp()
      OR NOT EXISTS (SELECT 1 FROM private.web_bank_uploads_644 u WHERE u.id=v_maintenance.upload_id
        AND u.object_path=OLD.name AND u.accepted_at IS NULL AND u.expires_at<=clock_timestamp()
        AND (u.validation_until IS NULL OR u.validation_until<=clock_timestamp()))
      OR EXISTS (SELECT 1 FROM private.web_bank_proofs_644 p WHERE p.upload_id=v_maintenance.upload_id OR p.object_id=OLD.id)
    THEN RAISE EXCEPTION 'web_bank_proof_storage_immutable' USING ERRCODE='42501'; END IF;
    RETURN OLD;
  END IF;
  IF TG_OP<>'INSERT' AND OLD.bucket_id='web-bank-proof' THEN
    RAISE EXCEPTION 'web_bank_proof_storage_immutable' USING ERRCODE='42501';
  END IF;
  IF TG_OP<>'DELETE' AND NEW.bucket_id='web-bank-proof' THEN
    PERFORM private.web_tender_require_rc_640();
    SELECT * INTO v_upload FROM private.web_bank_uploads_644 WHERE object_path=NEW.name FOR UPDATE;
    IF TG_OP<>'INSERT' OR NOT FOUND OR v_upload.expires_at<=clock_timestamp() OR v_upload.accepted_at IS NOT NULL
      OR NOT EXISTS (SELECT 1 FROM private.web_bank_upload_maintenance_650 m WHERE m.upload_id=v_upload.id
        AND m.object_path=NEW.name AND m.provider_grant_until>clock_timestamp() AND m.cleanup_lease IS NULL)
      OR EXISTS (SELECT 1 FROM storage.objects o WHERE o.bucket_id='web-bank-proof' AND o.name=NEW.name)
    THEN RAISE EXCEPTION 'web_bank_proof_storage_not_admitted' USING ERRCODE='42501'; END IF;
  END IF;
  IF TG_OP='DELETE' THEN RETURN OLD; END IF;
  RETURN NEW;
END;
$$;

-- Record a conservative bound for the Storage signed-upload capability before
-- returning authority to the signer. The application must withhold any token
-- whose post-sign 2-hour lifetime would exceed this bound, or if intent expired.
CREATE OR REPLACE FUNCTION private.web_bank_service_upload_admit_650(p_business uuid,p_order uuid,p_revision integer,p_offer uuid,
  p_customer uuid,p_digest text,p_request uuid,p_sender_hash text,p_mime text,p_bytes integer)
RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path='' AS $$
DECLARE v_result jsonb; v_until timestamptz;
BEGIN
  v_result:=private.web_bank_service_upload_admit_647(p_business,p_order,p_revision,p_offer,p_customer,p_digest,p_request,p_sender_hash,p_mime,p_bytes);
  IF v_result IS NULL THEN RETURN NULL; END IF;
  v_until:=clock_timestamp()+interval '2 hours 5 minutes';
  INSERT INTO private.web_bank_upload_maintenance_650(upload_id,object_path,provider_grant_until)
    VALUES((v_result->>'upload_id')::uuid,v_result->>'path',v_until)
  ON CONFLICT(upload_id) DO UPDATE SET provider_grant_until=greatest(private.web_bank_upload_maintenance_650.provider_grant_until,EXCLUDED.provider_grant_until)
    WHERE private.web_bank_upload_maintenance_650.object_path=EXCLUDED.object_path
      AND private.web_bank_upload_maintenance_650.cleanup_lease IS NULL
  RETURNING provider_grant_until INTO v_until;
  IF NOT FOUND THEN RAISE EXCEPTION 'web_bank_upload_grant_conflict'; END IF;
  RETURN v_result||jsonb_build_object('provider_grant_until',v_until);
END;
$$;

CREATE OR REPLACE FUNCTION private.web_bank_service_late_funds_list_650(p_business uuid,p_order uuid,p_offer uuid,p_owner uuid,
  p_limit integer,p_after_created_at timestamptz,p_after_id uuid)
RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path='' AS $$
DECLARE v_currency text; v_rows jsonb; v_cursor jsonb; v_more boolean;
BEGIN
  PERFORM private.web_tender_require_rc_640();
  IF p_limit IS NULL OR p_limit NOT BETWEEN 1 AND 20 OR ((p_after_created_at IS NULL)<>(p_after_id IS NULL)) THEN RETURN NULL; END IF;
  PERFORM id FROM public.businesses WHERE id=p_business AND owner_id=p_owner FOR SHARE;
  IF NOT FOUND THEN RETURN NULL; END IF;
  SELECT o.currency INTO v_currency FROM public.web_order_bank_offers o
    JOIN public.orders ord ON ord.id=o.order_id AND ord.business_id=o.business_id AND ord.channel='web'
    JOIN public.web_order_tenders t ON t.order_id=o.order_id AND t.business_id=o.business_id
    WHERE o.id=p_offer AND o.business_id=p_business AND o.order_id=p_order
      AND o.state IN ('switched','cancelled','expired','rejected');
  IF NOT FOUND THEN RETURN NULL; END IF;
  WITH page AS (
    SELECT f.id,f.disposition,f.amount_minor,v_currency AS currency,f.evidence_reference,f.received_id,f.occurred_at AS created_at,
      CASE WHEN f.disposition='received' THEN f.amount_minor-(SELECT COALESCE(sum(r.amount_minor),0)
        FROM private.web_bank_late_funds_644 r WHERE r.received_id=f.id AND r.business_id=p_business AND r.order_id=p_order AND r.offer_id=p_offer)
        ELSE NULL END AS remaining_minor
    FROM private.web_bank_late_funds_644 f
    WHERE f.business_id=p_business AND f.order_id=p_order AND f.offer_id=p_offer
      AND (p_after_id IS NULL OR (f.occurred_at,f.id)>(p_after_created_at,p_after_id))
    ORDER BY f.occurred_at,f.id LIMIT p_limit+1
  ), visible AS (SELECT * FROM page ORDER BY created_at,id LIMIT p_limit)
  SELECT COALESCE((SELECT jsonb_agg(to_jsonb(v) ORDER BY created_at,id) FROM visible v),'[]'::jsonb),
    (SELECT jsonb_build_object('created_at',created_at,'id',id) FROM visible ORDER BY created_at DESC,id DESC LIMIT 1),
    (SELECT count(*)>p_limit FROM page) INTO v_rows,v_cursor,v_more;
  RETURN jsonb_build_object('records',v_rows,'next_cursor',CASE WHEN v_more THEN v_cursor ELSE NULL END);
END;
$$;

CREATE OR REPLACE FUNCTION private.web_bank_service_proof_cleanup_claim_650(p_lease uuid,p_limit integer)
RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path='' AS $$
DECLARE v_upload private.web_bank_uploads_644%ROWTYPE; v_state private.web_bank_upload_maintenance_650%ROWTYPE;
  v_object jsonb; v_result jsonb:='[]'::jsonb; v_now timestamptz:=clock_timestamp();
BEGIN
  PERFORM private.web_tender_require_rc_640();
  IF p_lease IS NULL OR p_limit IS NULL OR p_limit NOT BETWEEN 1 AND 20 THEN RETURN v_result; END IF;
  FOR v_upload IN SELECT u.* FROM private.web_bank_uploads_644 u
    JOIN private.web_bank_upload_maintenance_650 m ON m.upload_id=u.id
    WHERE u.accepted_at IS NULL AND u.expires_at<=v_now AND (u.validation_until IS NULL OR u.validation_until<=v_now)
      AND m.completed_at IS NULL AND m.provider_grant_until+interval '5 minutes'<=v_now
      AND (m.cleanup_lease IS NULL OR m.lease_until<=v_now OR m.cleanup_lease=p_lease)
      AND NOT EXISTS (SELECT 1 FROM private.web_bank_proofs_644 p WHERE p.upload_id=u.id)
      AND NOT EXISTS (SELECT 1 FROM storage.objects o WHERE o.bucket_id='web-bank-proof' AND o.name=u.object_path
        AND (to_jsonb(o)->>'version' IS NULL OR char_length(to_jsonb(o)->>'version') NOT BETWEEN 1 AND 128
          OR (m.cleanup_lease IS NOT NULL AND (o.id IS DISTINCT FROM m.object_id OR to_jsonb(o)->>'version' IS DISTINCT FROM m.object_version))))
    ORDER BY m.provider_grant_until,u.id LIMIT p_limit FOR UPDATE OF u SKIP LOCKED
  LOOP
    SELECT * INTO STRICT v_state FROM private.web_bank_upload_maintenance_650 WHERE upload_id=v_upload.id FOR UPDATE;
    IF v_state.completed_at IS NOT NULL OR v_state.object_path IS DISTINCT FROM v_upload.object_path
      OR v_state.provider_grant_until+interval '5 minutes'>v_now
      OR (v_state.lease_until>v_now AND v_state.cleanup_lease IS DISTINCT FROM p_lease)
      OR EXISTS (SELECT 1 FROM private.web_bank_proofs_644 p WHERE p.upload_id=v_upload.id) THEN CONTINUE; END IF;
    -- Metadata read only: never lock a storage row while holding maintenance.
    SELECT to_jsonb(o) INTO v_object FROM storage.objects o WHERE o.bucket_id='web-bank-proof' AND o.name=v_upload.object_path;
    IF v_object IS NOT NULL AND (v_object->>'version' IS NULL OR char_length(v_object->>'version') NOT BETWEEN 1 AND 128
      OR EXISTS (SELECT 1 FROM private.web_bank_proofs_644 p WHERE p.object_id=(v_object->>'id')::uuid)
      OR (v_state.cleanup_lease IS NOT NULL AND ((v_object->>'id')::uuid IS DISTINCT FROM v_state.object_id
        OR v_object->>'version' IS DISTINCT FROM v_state.object_version))) THEN CONTINUE; END IF;
    UPDATE private.web_bank_upload_maintenance_650 SET
      object_id=CASE WHEN cleanup_lease IS NULL THEN (v_object->>'id')::uuid ELSE object_id END,
      object_version=CASE WHEN cleanup_lease IS NULL THEN v_object->>'version' ELSE object_version END,
      lease_until=CASE WHEN cleanup_lease=p_lease AND lease_until>v_now THEN lease_until ELSE v_now+interval '5 minutes' END,
      cleanup_lease=p_lease WHERE upload_id=v_upload.id RETURNING * INTO v_state;
    v_result:=v_result||jsonb_build_array(jsonb_build_object('upload_id',v_state.upload_id,'path',v_state.object_path,
      'object_id',v_state.object_id,'version',v_state.object_version,'lease_until',v_state.lease_until));
  END LOOP;
  RETURN v_result;
END;
$$;

CREATE OR REPLACE FUNCTION private.web_bank_service_proof_cleanup_complete_650(p_upload uuid,p_lease uuid,p_object uuid,p_version text,p_provider_absent boolean)
RETURNS boolean LANGUAGE plpgsql SECURITY DEFINER SET search_path='' AS $$
DECLARE v_upload private.web_bank_uploads_644%ROWTYPE; v_state private.web_bank_upload_maintenance_650%ROWTYPE;
BEGIN
  PERFORM private.web_tender_require_rc_640();
  IF p_upload IS NULL OR p_lease IS NULL OR p_provider_absent IS DISTINCT FROM TRUE THEN RETURN false; END IF;
  SELECT * INTO v_upload FROM private.web_bank_uploads_644 WHERE id=p_upload FOR UPDATE;
  IF NOT FOUND OR v_upload.accepted_at IS NOT NULL OR v_upload.expires_at>clock_timestamp()
    OR v_upload.validation_until>clock_timestamp() THEN RETURN false; END IF;
  SELECT * INTO v_state FROM private.web_bank_upload_maintenance_650 WHERE upload_id=p_upload FOR UPDATE;
  IF NOT FOUND OR v_state.cleanup_lease IS DISTINCT FROM p_lease OR v_state.object_path IS DISTINCT FROM v_upload.object_path
    OR v_state.object_id IS DISTINCT FROM p_object OR v_state.object_version IS DISTINCT FROM p_version
    OR v_state.provider_grant_until+interval '5 minutes'>clock_timestamp()
    OR EXISTS(SELECT 1 FROM private.web_bank_proofs_644 p WHERE p.upload_id=p_upload OR p.object_id=p_object)
    OR EXISTS(SELECT 1 FROM storage.objects o WHERE o.bucket_id='web-bank-proof' AND (o.name=v_state.object_path OR o.id=p_object))
  THEN RETURN false; END IF;
  IF v_state.completed_at IS NOT NULL THEN RETURN true; END IF;
  IF v_state.lease_until<=clock_timestamp() THEN RETURN false; END IF;
  UPDATE private.web_bank_upload_maintenance_650 SET completed_at=clock_timestamp() WHERE upload_id=p_upload;
  RETURN true;
END;
$$;

ALTER FUNCTION private.web_bank_service_upload_admit_650(uuid,uuid,integer,uuid,uuid,text,uuid,text,text,integer) OWNER TO postgres;
REVOKE ALL ON FUNCTION private.web_bank_service_upload_admit_650(uuid,uuid,integer,uuid,uuid,text,uuid,text,text,integer) FROM PUBLIC,anon,authenticated,service_role;
GRANT EXECUTE ON FUNCTION private.web_bank_service_upload_admit_650(uuid,uuid,integer,uuid,uuid,text,uuid,text,text,integer) TO service_role;
CREATE OR REPLACE FUNCTION public.svc_web_bank_upload_admit_650(p_business uuid,p_order uuid,p_revision integer,p_offer uuid,p_customer uuid,p_digest text,p_request uuid,p_sender_hash text,p_mime text,p_bytes integer)
RETURNS jsonb LANGUAGE sql SECURITY INVOKER SET search_path='' AS $fn$ SELECT private.web_bank_service_upload_admit_650(p_business,p_order,p_revision,p_offer,p_customer,p_digest,p_request,p_sender_hash,p_mime,p_bytes) $fn$;
ALTER FUNCTION public.svc_web_bank_upload_admit_650(uuid,uuid,integer,uuid,uuid,text,uuid,text,text,integer) OWNER TO postgres;
REVOKE ALL ON FUNCTION public.svc_web_bank_upload_admit_650(uuid,uuid,integer,uuid,uuid,text,uuid,text,text,integer) FROM PUBLIC,anon,authenticated,service_role;
GRANT EXECUTE ON FUNCTION public.svc_web_bank_upload_admit_650(uuid,uuid,integer,uuid,uuid,text,uuid,text,text,integer) TO service_role;
ALTER FUNCTION private.web_bank_service_late_funds_list_650(uuid,uuid,uuid,uuid,integer,timestamptz,uuid) OWNER TO postgres;
REVOKE ALL ON FUNCTION private.web_bank_service_late_funds_list_650(uuid,uuid,uuid,uuid,integer,timestamptz,uuid) FROM PUBLIC,anon,authenticated,service_role;
GRANT EXECUTE ON FUNCTION private.web_bank_service_late_funds_list_650(uuid,uuid,uuid,uuid,integer,timestamptz,uuid) TO service_role;
CREATE OR REPLACE FUNCTION public.svc_web_bank_late_funds_list_650(p_business uuid,p_order uuid,p_offer uuid,p_owner uuid,p_limit integer,p_after_created_at timestamptz,p_after_id uuid)
RETURNS jsonb LANGUAGE sql SECURITY INVOKER SET search_path='' AS $fn$ SELECT private.web_bank_service_late_funds_list_650(p_business,p_order,p_offer,p_owner,p_limit,p_after_created_at,p_after_id) $fn$;
ALTER FUNCTION public.svc_web_bank_late_funds_list_650(uuid,uuid,uuid,uuid,integer,timestamptz,uuid) OWNER TO postgres;
REVOKE ALL ON FUNCTION public.svc_web_bank_late_funds_list_650(uuid,uuid,uuid,uuid,integer,timestamptz,uuid) FROM PUBLIC,anon,authenticated,service_role;
GRANT EXECUTE ON FUNCTION public.svc_web_bank_late_funds_list_650(uuid,uuid,uuid,uuid,integer,timestamptz,uuid) TO service_role;
ALTER FUNCTION private.web_bank_service_proof_cleanup_claim_650(uuid,integer) OWNER TO postgres;
REVOKE ALL ON FUNCTION private.web_bank_service_proof_cleanup_claim_650(uuid,integer) FROM PUBLIC,anon,authenticated,service_role;
GRANT EXECUTE ON FUNCTION private.web_bank_service_proof_cleanup_claim_650(uuid,integer) TO service_role;
CREATE OR REPLACE FUNCTION public.svc_web_bank_proof_cleanup_claim_650(p_lease uuid,p_limit integer)
RETURNS jsonb LANGUAGE sql SECURITY INVOKER SET search_path='' AS $fn$ SELECT private.web_bank_service_proof_cleanup_claim_650(p_lease,p_limit) $fn$;
ALTER FUNCTION public.svc_web_bank_proof_cleanup_claim_650(uuid,integer) OWNER TO postgres;
REVOKE ALL ON FUNCTION public.svc_web_bank_proof_cleanup_claim_650(uuid,integer) FROM PUBLIC,anon,authenticated,service_role;
GRANT EXECUTE ON FUNCTION public.svc_web_bank_proof_cleanup_claim_650(uuid,integer) TO service_role;
ALTER FUNCTION private.web_bank_service_proof_cleanup_complete_650(uuid,uuid,uuid,text,boolean) OWNER TO postgres;
REVOKE ALL ON FUNCTION private.web_bank_service_proof_cleanup_complete_650(uuid,uuid,uuid,text,boolean) FROM PUBLIC,anon,authenticated,service_role;
GRANT EXECUTE ON FUNCTION private.web_bank_service_proof_cleanup_complete_650(uuid,uuid,uuid,text,boolean) TO service_role;
CREATE OR REPLACE FUNCTION public.svc_web_bank_proof_cleanup_complete_650(p_upload uuid,p_lease uuid,p_object uuid,p_version text,p_provider_absent boolean)
RETURNS boolean LANGUAGE sql SECURITY INVOKER SET search_path='' AS $fn$ SELECT private.web_bank_service_proof_cleanup_complete_650(p_upload,p_lease,p_object,p_version,p_provider_absent) $fn$;
ALTER FUNCTION public.svc_web_bank_proof_cleanup_complete_650(uuid,uuid,uuid,text,boolean) OWNER TO postgres;
REVOKE ALL ON FUNCTION public.svc_web_bank_proof_cleanup_complete_650(uuid,uuid,uuid,text,boolean) FROM PUBLIC,anon,authenticated,service_role;
GRANT EXECUTE ON FUNCTION public.svc_web_bank_proof_cleanup_complete_650(uuid,uuid,uuid,text,boolean) TO service_role;
REVOKE ALL ON FUNCTION private.web_bank_service_upload_admit_647(uuid,uuid,integer,uuid,uuid,text,uuid,text,text,integer) FROM PUBLIC,anon,authenticated,service_role;
REVOKE ALL ON FUNCTION public.svc_web_bank_upload_admit_647(uuid,uuid,integer,uuid,uuid,text,uuid,text,text,integer) FROM PUBLIC,anon,authenticated,service_role;
DO $after$
DECLARE f record;
BEGIN
  FOR f IN SELECT p.* ,n.nspname FROM pg_proc p JOIN pg_namespace n ON n.oid=p.pronamespace
    WHERE (n.nspname='private' AND p.proname LIKE 'web_bank_service_%_650') OR (n.nspname='public' AND p.proname LIKE 'svc_web_bank_%_650') LOOP
    IF f.prosecdef IS DISTINCT FROM (f.nspname='private') OR f.proowner<>'postgres'::regrole OR f.proconfig IS DISTINCT FROM ARRAY['search_path=""']
      OR NOT pg_catalog.has_function_privilege('service_role',f.oid,'EXECUTE') OR pg_catalog.has_function_privilege('anon',f.oid,'EXECUTE')
      OR pg_catalog.has_function_privilege('authenticated',f.oid,'EXECUTE') THEN RAISE EXCEPTION 'M650 service function ACL drift: %',f.proname; END IF;
  END LOOP;
END $after$;
COMMIT;
