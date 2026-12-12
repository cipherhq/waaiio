-- #1352: immutable permission + reviewed snapshots on the onboarding record,
-- and service-only, replay-safe catalogue writes for a pending business.
-- Apply before the importer app. Existing services (NULL provenance) are unchanged.
BEGIN;

ALTER TABLE public.admin_onboarding_invites
  ADD COLUMN catalog_imports jsonb NOT NULL DEFAULT '{}'::jsonb,
  ADD COLUMN catalog_import_results jsonb NOT NULL DEFAULT '{}'::jsonb;
ALTER TABLE public.services ADD COLUMN onboarding_catalog_import_id uuid;
COMMENT ON COLUMN public.admin_onboarding_invites.catalog_imports IS
  'Append-only request snapshots, merchant permission and server-assigned catalogue IDs; private to server-owned onboarding.';
COMMENT ON COLUMN public.admin_onboarding_invites.catalog_import_results IS
  'Append-only successful outcomes, independent of later merchant edits or deletion.';
COMMENT ON COLUMN public.services.onboarding_catalog_import_id IS
  'Website-import provenance; immutable once assigned. Imported services need merchant booking configuration before activation.';

CREATE FUNCTION private.guard_onboarding_catalog_imports() RETURNS trigger
LANGUAGE plpgsql SECURITY INVOKER SET search_path = '' AS $$
DECLARE k text;
BEGIN
  IF TG_OP = 'DELETE' THEN
    IF OLD.catalog_imports <> '{}'::jsonb OR OLD.catalog_import_results <> '{}'::jsonb THEN
      RAISE EXCEPTION 'Catalogue permission records cannot be deleted' USING ERRCODE='23514';
    END IF;
    RETURN OLD;
  END IF;
  IF pg_catalog.jsonb_typeof(NEW.catalog_imports) IS DISTINCT FROM 'object'
    OR pg_catalog.jsonb_typeof(NEW.catalog_import_results) IS DISTINCT FROM 'object' THEN
    RAISE EXCEPTION 'Invalid catalogue permission records' USING ERRCODE='23514';
  END IF;
  IF TG_OP = 'UPDATE' THEN
    FOR k IN SELECT pg_catalog.jsonb_object_keys(OLD.catalog_imports) LOOP
      IF (NEW.catalog_imports -> k) IS DISTINCT FROM (OLD.catalog_imports -> k) THEN
        RAISE EXCEPTION 'Catalogue permission records are immutable' USING ERRCODE='23514';
      END IF;
    END LOOP;
    FOR k IN SELECT pg_catalog.jsonb_object_keys(OLD.catalog_import_results) LOOP
      IF (NEW.catalog_import_results -> k) IS DISTINCT FROM (OLD.catalog_import_results -> k) THEN
        RAISE EXCEPTION 'Catalogue outcomes are immutable' USING ERRCODE='23514';
      END IF;
    END LOOP;
    IF NEW.catalog_imports = OLD.catalog_imports AND NEW.catalog_import_results = OLD.catalog_import_results THEN RETURN NEW; END IF;
  ELSIF NEW.catalog_imports = '{}'::jsonb AND NEW.catalog_import_results = '{}'::jsonb THEN RETURN NEW;
  END IF;
  IF current_user NOT IN ('service_role', 'postgres', 'supabase_admin') THEN
    RAISE EXCEPTION 'Catalogue preparation is server-only' USING ERRCODE='42501';
  END IF;
  RETURN NEW;
END $$;
REVOKE ALL ON FUNCTION private.guard_onboarding_catalog_imports() FROM PUBLIC, anon, authenticated;
CREATE TRIGGER guard_onboarding_catalog_imports
  BEFORE INSERT OR UPDATE OR DELETE ON public.admin_onboarding_invites
  FOR EACH ROW EXECUTE FUNCTION private.guard_onboarding_catalog_imports();

CREATE FUNCTION private.guard_imported_service_readiness() RETURNS trigger
LANGUAGE plpgsql SECURITY INVOKER SET search_path = '' AS $$
BEGIN
  IF TG_OP = 'UPDATE' AND OLD.onboarding_catalog_import_id IS NOT NULL
    AND (NEW.onboarding_catalog_import_id IS DISTINCT FROM OLD.onboarding_catalog_import_id
      OR NEW.business_id IS DISTINCT FROM OLD.business_id) THEN
    RAISE EXCEPTION 'Imported service provenance is immutable' USING ERRCODE='23514';
  END IF;
  IF NEW.onboarding_catalog_import_id IS NULL THEN RETURN NEW; END IF;
  IF (TG_OP = 'INSERT' OR OLD.onboarding_catalog_import_id IS NULL)
    AND current_user NOT IN ('service_role', 'postgres', 'supabase_admin') THEN
    RAISE EXCEPTION 'Import provenance is server-only' USING ERRCODE='42501';
  END IF;
  IF NEW.is_active THEN
    IF COALESCE(NEW.duration_minutes, 0) <= 0
      OR COALESCE(pg_catalog.cardinality(NEW.available_days), 0) = 0
      OR NOT (NEW.available_days <@ ARRAY['monday','tuesday','wednesday','thursday','friday','saturday','sunday']::text[])
      OR pg_catalog.array_position(NEW.available_days, NULL) IS NOT NULL
      OR NEW.available_from IS NULL OR NEW.available_to IS NULL
      OR NEW.available_from >= NEW.available_to
      OR (NEW.max_capacity IS NOT NULL AND NEW.max_capacity <= 0) THEN
      RAISE EXCEPTION 'Set duration and availability before activating this imported service' USING ERRCODE='23514';
    END IF;
    IF COALESCE(NEW.requires_staff, false) AND
      (COALESCE(pg_catalog.cardinality(NEW.staff_ids), 0) = 0
       OR pg_catalog.array_position(NEW.staff_ids, NULL) IS NOT NULL
       OR EXISTS (SELECT 1 FROM pg_catalog.unnest(NEW.staff_ids) AS chosen(id)
          WHERE NOT EXISTS (SELECT 1 FROM public.business_staff s
            WHERE s.id=chosen.id AND s.business_id=NEW.business_id AND s.is_active AND NOT COALESCE(s.is_rider,false)))) THEN
      RAISE EXCEPTION 'Configure staff before activating this imported service' USING ERRCODE='23514';
    END IF;
  END IF;
  RETURN NEW;
END $$;
REVOKE ALL ON FUNCTION private.guard_imported_service_readiness() FROM PUBLIC, anon, authenticated;
-- Runs after trg_sync_service_status, so changing only status is also checked.
CREATE TRIGGER z_guard_imported_service_readiness
  BEFORE INSERT OR UPDATE ON public.services
  FOR EACH ROW EXECUTE FUNCTION private.guard_imported_service_readiness();

CREATE FUNCTION public.svc_prepare_onboarding_catalog(
  p_onboarding_id uuid, p_request_id uuid, p_actor_id uuid,
  p_source_url text, p_storage_origin text, p_consent jsonb, p_rows jsonb, p_review jsonb
) RETURNS jsonb
LANGUAGE plpgsql SECURITY INVOKER SET search_path = public, extensions AS $$
DECLARE
  invite public.admin_onboarding_invites%ROWTYPE;
  biz public.businesses%ROWTYPE;
  target uuid; prior jsonb; canonical jsonb; snapshot jsonb; row jsonb;
  prepared jsonb := '[]'::jsonb; seen text[] := ARRAY[]::text[]; review_ids text[] := ARRAY[]::text[]; currency text;
BEGIN
  IF p_request_id IS NULL OR p_actor_id IS NULL OR p_onboarding_id IS NULL THEN
    RAISE EXCEPTION 'Missing import identity' USING ERRCODE='22023';
  END IF;
  SELECT business_id INTO target FROM public.admin_onboarding_invites WHERE id=p_onboarding_id;
  SELECT * INTO biz FROM public.businesses WHERE id=target FOR UPDATE;
  SELECT * INTO invite FROM public.admin_onboarding_invites WHERE id=p_onboarding_id FOR UPDATE;
  IF invite.id IS NULL OR biz.id IS NULL OR invite.business_id IS DISTINCT FROM biz.id
    OR invite.target_user_id IS DISTINCT FROM biz.owner_id THEN
    RAISE EXCEPTION 'Onboarding target is unavailable' USING ERRCODE='22023';
  END IF;
  IF invite.catalog_import_results ? (p_request_id::text || '/!abandoned') THEN
    RAISE EXCEPTION 'Import was abandoned. Reconcile its completed items.' USING ERRCODE='22023';
  END IF;
  IF invite.status <> 'customer_action_required' OR biz.status <> 'pending' THEN
    RAISE EXCEPTION 'This onboarding changed. Reload it before importing.' USING ERRCODE='22023';
  END IF;
  IF p_source_url IS NULL OR pg_catalog.length(p_source_url)>2048 OR p_source_url !~ '^https?://' THEN
    RAISE EXCEPTION 'Invalid source URL' USING ERRCODE='22023';
  END IF;
  IF p_storage_origin IS NULL OR pg_catalog.length(p_storage_origin)>300
    OR p_storage_origin !~ '^https?://[a-z0-9.-]+(:[0-9]{1,5})?$' THEN
    RAISE EXCEPTION 'Trusted storage origin is unavailable' USING ERRCODE='22023';
  END IF;
  IF pg_catalog.jsonb_typeof(p_consent) IS DISTINCT FROM 'object'
    OR COALESCE(pg_catalog.length(pg_catalog.btrim(p_consent->>'merchant_name')),0) NOT BETWEEN 1 AND 200
    OR COALESCE(pg_catalog.length(pg_catalog.btrim(p_consent->>'merchant_contact')),0) NOT BETWEEN 1 AND 200
    OR COALESCE(pg_catalog.length(p_consent->>'evidence_reference'),0) NOT BETWEEN 8 AND 2048
    OR COALESCE(p_consent->>'evidence_reference','') !~ '^(https?://|message:|email:|screenshot:).{5,}$'
    OR (p_consent->>'permission_at') IS NULL
    OR (p_consent->>'permission_at')::timestamptz > pg_catalog.now()+interval '5 minutes'
    OR p_consent->'source_rights_confirmed' IS DISTINCT FROM 'true'::jsonb THEN
    RAISE EXCEPTION 'Record the merchant permission and evidence reference' USING ERRCODE='22023';
  END IF;
  IF pg_catalog.jsonb_typeof(p_rows) IS DISTINCT FROM 'array'
    OR pg_catalog.jsonb_array_length(p_rows) NOT BETWEEN 0 AND 50 THEN
    RAISE EXCEPTION 'Import at most 50 validated rows' USING ERRCODE='22023';
  END IF;
  IF pg_catalog.jsonb_typeof(p_review) IS DISTINCT FROM 'object'
    OR pg_catalog.jsonb_typeof(p_review->'rows') IS DISTINCT FROM 'array'
    OR pg_catalog.jsonb_array_length(p_review->'rows') NOT BETWEEN 1 AND 50
    OR pg_catalog.jsonb_typeof(p_review->'errors') IS DISTINCT FROM 'array'
    OR pg_catalog.jsonb_array_length(p_review->'errors')>50
    OR pg_catalog.octet_length(p_review::text)>300000 THEN
    RAISE EXCEPTION 'Invalid full catalogue review' USING ERRCODE='22023';
  END IF;
  FOR row IN SELECT value FROM pg_catalog.jsonb_array_elements(p_review->'rows') LOOP
    IF pg_catalog.jsonb_typeof(row) IS DISTINCT FROM 'object'
      OR pg_catalog.jsonb_typeof(row->'candidate_id') IS DISTINCT FROM 'string'
      OR COALESCE(row->>'candidate_id','') !~ '^[A-Za-z0-9_-]{1,100}$'
      OR row->>'candidate_id'=ANY(review_ids) THEN
      RAISE EXCEPTION 'Invalid full review identities' USING ERRCODE='22023';
    END IF;
    review_ids := pg_catalog.array_append(review_ids,row->>'candidate_id');
  END LOOP;
  SELECT currency_code INTO currency FROM public.countries WHERE code=biz.country_code;
  IF currency IS NULL THEN RAISE EXCEPTION 'Business currency is unavailable' USING ERRCODE='22023'; END IF;
  FOR row IN SELECT value FROM pg_catalog.jsonb_array_elements(p_rows) LOOP
    IF pg_catalog.jsonb_typeof(row->'candidate_id') IS DISTINCT FROM 'string'
      OR COALESCE(row->>'kind','') NOT IN ('product','service')
      OR COALESCE(row->>'candidate_id','') !~ '^[A-Za-z0-9_-]{1,100}$'
      OR row->>'candidate_id'=ANY(seen)
      OR NOT (row->>'candidate_id'=ANY(review_ids))
      OR COALESCE(pg_catalog.length(pg_catalog.btrim(row->>'name')),0) NOT BETWEEN 1 AND 200
      OR COALESCE(pg_catalog.length(row->>'description'),0)>4000
      OR COALESCE(pg_catalog.length(row->>'category'),0)>100
      OR COALESCE(pg_catalog.length(row->>'source_image_url'),0)>2048
      OR pg_catalog.jsonb_typeof(row->'price') IS DISTINCT FROM 'number'
      OR (row->>'price')::numeric NOT BETWEEN 0 AND 2147483647
      OR (row->>'price')::numeric <> pg_catalog.trunc((row->>'price')::numeric)
      OR row->>'currency' IS DISTINCT FROM currency
      OR row->'price_confirmed' IS DISTINCT FROM 'true'::jsonb THEN
      RAISE EXCEPTION 'Invalid reviewed catalogue row' USING ERRCODE='22023';
    END IF;
    seen := pg_catalog.array_append(seen,row->>'candidate_id');
    prepared := prepared || pg_catalog.jsonb_build_array(row || pg_catalog.jsonb_build_object('entity_id',pg_catalog.gen_random_uuid()));
  END LOOP;
  canonical := pg_catalog.jsonb_build_object('actor_id',p_actor_id,'source_url',p_source_url,
    'storage_origin',p_storage_origin,'consent',p_consent,'rows',p_rows,'review',p_review);
  prior := invite.catalog_imports->p_request_id::text;
  IF prior IS NOT NULL THEN
    IF prior->'input' IS DISTINCT FROM canonical THEN
      RAISE EXCEPTION 'Import request already has different reviewed content' USING ERRCODE='22023';
    END IF;
    RETURN prior;
  END IF;
  snapshot := pg_catalog.jsonb_build_object('input',canonical,'recorded_at',pg_catalog.now(),
    'business_id',biz.id,'owner_id',biz.owner_id,'request_id',p_request_id,'rows',prepared);
  UPDATE public.admin_onboarding_invites
    SET catalog_imports=catalog_imports || pg_catalog.jsonb_build_object(p_request_id::text,snapshot)
    WHERE id=invite.id;
  INSERT INTO public.admin_audit_logs(actor_id,action,entity_type,entity_id,details)
    VALUES(p_actor_id,'onboarding_catalog_prepared','admin_onboarding',invite.id,
      pg_catalog.jsonb_build_object('request_id',p_request_id,'business_id',biz.id,'row_count',pg_catalog.jsonb_array_length(prepared)));
  RETURN snapshot;
END $$;
REVOKE ALL ON FUNCTION public.svc_prepare_onboarding_catalog(uuid,uuid,uuid,text,text,jsonb,jsonb,jsonb) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.svc_prepare_onboarding_catalog(uuid,uuid,uuid,text,text,jsonb,jsonb,jsonb) TO service_role;

CREATE FUNCTION public.svc_commit_onboarding_catalog(
  p_onboarding_id uuid, p_request_id uuid, p_actor_id uuid, p_images jsonb
) RETURNS jsonb
LANGUAGE plpgsql SECURITY INVOKER SET search_path = '' AS $$
DECLARE
  invite public.admin_onboarding_invites%ROWTYPE; biz public.businesses%ROWTYPE;
  target uuid; snapshot jsonb; row jsonb; image jsonb; entity uuid; image_url text;
  completion_key text; recorded jsonb; expected_image text;
  outcomes jsonb := '[]'::jsonb; seen text[] := ARRAY[]::text[]; already boolean; next_sort integer;
BEGIN
  SELECT business_id INTO target FROM public.admin_onboarding_invites WHERE id=p_onboarding_id;
  SELECT * INTO biz FROM public.businesses WHERE id=target FOR UPDATE;
  SELECT * INTO invite FROM public.admin_onboarding_invites WHERE id=p_onboarding_id FOR UPDATE;
  snapshot := invite.catalog_imports->p_request_id::text;
  IF invite.catalog_import_results ? (p_request_id::text || '/!abandoned') THEN
    RAISE EXCEPTION 'Import was abandoned. Reconcile its completed items.' USING ERRCODE='22023';
  END IF;
  IF snapshot IS NULL OR biz.id IS NULL OR invite.business_id IS DISTINCT FROM biz.id
    OR invite.target_user_id IS DISTINCT FROM biz.owner_id
    OR snapshot->>'business_id' IS DISTINCT FROM biz.id::text
    OR snapshot->>'owner_id' IS DISTINCT FROM biz.owner_id::text
    OR p_actor_id IS NULL OR snapshot->'input'->>'actor_id' IS DISTINCT FROM p_actor_id::text THEN
    RAISE EXCEPTION 'Prepared import target is unavailable' USING ERRCODE='22023';
  END IF;
  IF invite.status <> 'customer_action_required' OR biz.status <> 'pending' THEN
    RAISE EXCEPTION 'This onboarding changed. Reload it before importing.' USING ERRCODE='22023';
  END IF;
  IF pg_catalog.jsonb_typeof(p_images) IS DISTINCT FROM 'array'
    OR pg_catalog.jsonb_array_length(p_images)>50 THEN
    RAISE EXCEPTION 'Invalid import completion rows' USING ERRCODE='22023';
  END IF;
  FOR image IN SELECT value FROM pg_catalog.jsonb_array_elements(p_images) LOOP
    SELECT value INTO row FROM pg_catalog.jsonb_array_elements(snapshot->'rows')
      WHERE value->>'candidate_id'=image->>'candidate_id';
    IF row IS NULL OR image->>'candidate_id'=ANY(seen) THEN
      RAISE EXCEPTION 'Unknown or repeated import row' USING ERRCODE='22023';
    END IF;
    seen := pg_catalog.array_append(seen,image->>'candidate_id');
    entity := (row->>'entity_id')::uuid;
    completion_key := p_request_id::text || '/' || (row->>'candidate_id');
    recorded := invite.catalog_import_results->completion_key;
    IF recorded IS NOT NULL THEN
      outcomes := outcomes || pg_catalog.jsonb_build_array(recorded || '{"already_imported":true}'::jsonb);
      CONTINUE;
    END IF;
    expected_image := (snapshot->'input'->>'storage_origin') ||
      '/storage/v1/object/public/business-documents/' || biz.id::text || '/catalog-imports/' ||
      p_request_id::text || '/' || entity::text;
    image_url := NULLIF(image->>'image_url','');
    IF (NULLIF(row->>'source_image_url','') IS NOT NULL AND image_url IS NULL)
      OR (image_url IS NOT NULL AND (
        pg_catalog.length(image_url)>4096 OR image_url !~ '^https?://'
        OR image_url NOT IN (expected_image || '.jpg', expected_image || '.png', expected_image || '.webp'))) THEN
      RAISE EXCEPTION 'Image is missing or outside this import' USING ERRCODE='22023';
    END IF;
    IF row->>'kind'='product' THEN
      IF EXISTS(SELECT 1 FROM public.products WHERE id=entity AND business_id<>biz.id) THEN
        RAISE EXCEPTION 'Catalogue identity conflict' USING ERRCODE='22023';
      END IF;
      SELECT EXISTS(SELECT 1 FROM public.products WHERE id=entity) INTO already;
      SELECT COALESCE(pg_catalog.max(sort_order),-1)+1 INTO next_sort FROM public.products WHERE business_id=biz.id;
      INSERT INTO public.products(id,business_id,name,price,description,category,image_url,is_active,sort_order)
        VALUES(entity,biz.id,row->>'name',(row->>'price')::numeric::integer,NULLIF(row->>'description',''),
          NULLIF(row->>'category',''),image_url,true,next_sort) ON CONFLICT(id) DO NOTHING;
    ELSE
      IF EXISTS(SELECT 1 FROM public.services WHERE id=entity AND business_id<>biz.id) THEN
        RAISE EXCEPTION 'Catalogue identity conflict' USING ERRCODE='22023';
      END IF;
      SELECT EXISTS(SELECT 1 FROM public.services WHERE id=entity) INTO already;
      SELECT COALESCE(pg_catalog.max(sort_order),-1)+1 INTO next_sort FROM public.services WHERE business_id=biz.id;
      INSERT INTO public.services(id,business_id,name,price,description,image_url,status,is_active,sort_order,onboarding_catalog_import_id,metadata)
        VALUES(entity,biz.id,row->>'name',(row->>'price')::numeric::integer,NULLIF(row->>'description',''),
          image_url,'inactive',false,next_sort,p_request_id,
          pg_catalog.jsonb_build_object('import_category',NULLIF(row->>'category',''))) ON CONFLICT(id) DO NOTHING;
    END IF;
    recorded := pg_catalog.jsonb_build_object('candidate_id',row->>'candidate_id',
      'entity_id',entity,'kind',row->>'kind','committed_at',pg_catalog.now());
    invite.catalog_import_results := invite.catalog_import_results ||
      pg_catalog.jsonb_build_object(completion_key,recorded);
    outcomes := outcomes || pg_catalog.jsonb_build_array(recorded ||
      pg_catalog.jsonb_build_object('already_imported',already));
  END LOOP;
  UPDATE public.admin_onboarding_invites SET catalog_import_results=invite.catalog_import_results
    WHERE id=invite.id;
  INSERT INTO public.admin_audit_logs(actor_id,action,entity_type,entity_id,details)
    VALUES(p_actor_id,'onboarding_catalog_committed','admin_onboarding',invite.id,
      pg_catalog.jsonb_build_object('request_id',p_request_id,'business_id',biz.id,'outcomes',outcomes));
  RETURN outcomes;
END $$;
REVOKE ALL ON FUNCTION public.svc_commit_onboarding_catalog(uuid,uuid,uuid,jsonb) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.svc_commit_onboarding_catalog(uuid,uuid,uuid,jsonb) TO service_role;

-- Fences even a not-yet-observable prepare; every later prepare/commit checks this marker.
CREATE FUNCTION public.svc_abandon_onboarding_catalog(
  p_onboarding_id uuid, p_request_id uuid, p_actor_id uuid
) RETURNS jsonb
LANGUAGE plpgsql SECURITY INVOKER SET search_path = '' AS $$
DECLARE
  invite public.admin_onboarding_invites%ROWTYPE; biz public.businesses%ROWTYPE;
  target uuid; snapshot jsonb; marker_key text; marker jsonb; outcomes jsonb;
BEGIN
  IF p_onboarding_id IS NULL OR p_request_id IS NULL OR p_actor_id IS NULL THEN
    RAISE EXCEPTION 'Missing import identity' USING ERRCODE='22023';
  END IF;
  SELECT business_id INTO target FROM public.admin_onboarding_invites WHERE id=p_onboarding_id;
  SELECT * INTO biz FROM public.businesses WHERE id=target FOR UPDATE;
  SELECT * INTO invite FROM public.admin_onboarding_invites WHERE id=p_onboarding_id FOR UPDATE;
  IF invite.id IS NULL THEN
    RAISE EXCEPTION 'Onboarding target is unavailable' USING ERRCODE='22023';
  END IF;
  marker_key := p_request_id::text || '/!abandoned';
  SELECT COALESCE(pg_catalog.jsonb_agg(value),'[]'::jsonb) INTO outcomes
    FROM pg_catalog.jsonb_each(invite.catalog_import_results)
    WHERE pg_catalog.left(key,37)=p_request_id::text || '/' AND key<>marker_key;
  marker := invite.catalog_import_results->marker_key;
  IF marker IS NOT NULL THEN
    RETURN pg_catalog.jsonb_build_object('abandoned',true,'marker',marker,'outcomes',outcomes);
  END IF;
  snapshot := invite.catalog_imports->p_request_id::text;
  IF biz.id IS NULL OR invite.business_id IS DISTINCT FROM biz.id
    OR invite.target_user_id IS DISTINCT FROM biz.owner_id
    OR (snapshot IS NOT NULL AND (snapshot->>'business_id' IS DISTINCT FROM biz.id::text
      OR snapshot->>'owner_id' IS DISTINCT FROM biz.owner_id::text)) THEN
    RAISE EXCEPTION 'Onboarding target is unavailable' USING ERRCODE='22023';
  END IF;
  IF invite.status <> 'customer_action_required' OR biz.status <> 'pending' THEN
    RAISE EXCEPTION 'This onboarding changed. Reload it before importing.' USING ERRCODE='22023';
  END IF;
  marker := pg_catalog.jsonb_build_object('request_id',p_request_id,'abandoned_at',pg_catalog.now(),'actor_id',p_actor_id);
  UPDATE public.admin_onboarding_invites SET catalog_import_results=catalog_import_results ||
    pg_catalog.jsonb_build_object(marker_key,marker) WHERE id=invite.id;
  INSERT INTO public.admin_audit_logs(actor_id,action,entity_type,entity_id,details)
    VALUES(p_actor_id,'onboarding_catalog_abandoned','admin_onboarding',invite.id,
      pg_catalog.jsonb_build_object('request_id',p_request_id,'business_id',biz.id,'outcomes',outcomes));
  RETURN pg_catalog.jsonb_build_object('abandoned',true,'marker',marker,'outcomes',outcomes);
END $$;
REVOKE ALL ON FUNCTION public.svc_abandon_onboarding_catalog(uuid,uuid,uuid) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.svc_abandon_onboarding_catalog(uuid,uuid,uuid) TO service_role;

DO $$
DECLARE f regprocedure; role_name text;
BEGIN
  FOREACH f IN ARRAY ARRAY[
    'public.svc_prepare_onboarding_catalog(uuid,uuid,uuid,text,text,jsonb,jsonb,jsonb)'::regprocedure,
    'public.svc_commit_onboarding_catalog(uuid,uuid,uuid,jsonb)'::regprocedure,
    'public.svc_abandon_onboarding_catalog(uuid,uuid,uuid)'::regprocedure
  ] LOOP
    IF NOT pg_catalog.has_function_privilege('service_role',f,'EXECUTE') THEN
      RAISE EXCEPTION 'M615 service access missing: %',f;
    END IF;
    FOREACH role_name IN ARRAY ARRAY['anon','authenticated'] LOOP
      IF pg_catalog.has_function_privilege(role_name,f,'EXECUTE') THEN RAISE EXCEPTION 'M615 unintended execute: %',f; END IF;
    END LOOP;
    IF (SELECT prosecdef OR NOT COALESCE(proconfig @> ARRAY[CASE WHEN f='public.svc_prepare_onboarding_catalog(uuid,uuid,uuid,text,text,jsonb,jsonb,jsonb)'::regprocedure
      THEN 'search_path=public, extensions' ELSE 'search_path=""' END],false) FROM pg_catalog.pg_proc WHERE oid=f) THEN
      RAISE EXCEPTION 'M615 invoker/search_path verification failed: %',f;
    END IF;
  END LOOP;
END $$;
COMMIT;
