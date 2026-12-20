-- Pre-configuration schema rollback only. After a ranked number is introduced,
-- retain the schema, preserve assigned shops and use the authorized routing
-- retirement procedure instead of dropping this column or changing pointers.
BEGIN;
SET LOCAL lock_timeout = '5s';
LOCK TABLE public.whatsapp_channels IN ACCESS EXCLUSIVE MODE;
DO $m667_unconfigured$
BEGIN
  IF EXISTS (SELECT 1 FROM public.whatsapp_channels WHERE shared_routing_priority <> 100) THEN
    RAISE EXCEPTION 'M667 rollback requires unconfigured shared priorities';
  END IF;
END $m667_unconfigured$;

DO $m667_after$
DECLARE v record; f record;
BEGIN
  FOR v IN SELECT * FROM (VALUES
    ('public.assign_first_shared_channel(uuid)','7e2c07cc4a6b2146d73a43a3e635e1ad725064c4f2243da647bbcb11c0b75f13','cf9fcd39899121ac85f6255ac9f2a08a','{postgres=X/postgres,service_role=X/postgres}','{"search_path=public, pg_temp"}',true),
    ('private.own_number_shared_target(text)','f8b5a24da851690a680ca603fd964fb7249ab52bc03db75c555f0a7b8d0ccfe6','4b9d9afb06c1411c64e9d694028bff60','{postgres=X/postgres}','{"search_path=\"\""}',false)
  ) AS t(signature, body_sha, definition_md5, acl, config, definer) LOOP
    SELECT * INTO f FROM pg_catalog.pg_proc WHERE oid = pg_catalog.to_regprocedure(v.signature);
    IF NOT FOUND
      OR pg_catalog.encode(pg_catalog.sha256(pg_catalog.convert_to(f.prosrc,'UTF8')),'hex') IS DISTINCT FROM v.body_sha
      OR pg_catalog.md5(pg_catalog.pg_get_functiondef(f.oid)) IS DISTINCT FROM v.definition_md5
      OR f.proacl::text IS DISTINCT FROM v.acl
      OR pg_catalog.pg_get_userbyid(f.proowner) IS DISTINCT FROM 'postgres'
      OR f.proconfig::text IS DISTINCT FROM v.config
      OR f.prosecdef IS DISTINCT FROM v.definer
      OR f.provolatile::text IS DISTINCT FROM 'v' THEN
      RAISE EXCEPTION 'M667 shared routing authority drift: %', v.signature;
    END IF;
  END LOOP;
END $m667_after$;

CREATE OR REPLACE FUNCTION public.assign_first_shared_channel(p_business_id uuid)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
  v_biz RECORD;
  v_countries text[];
  v_channel RECORD;
  v_updated integer;
BEGIN
  IF p_business_id IS NULL THEN
    RETURN jsonb_build_object('allocated', false, 'reason', 'missing_business');
  END IF;

  -- Serialize all first-assignment attempts for this business.
  SELECT id, country_code, wa_method, assigned_channel_id, whatsapp_channel_id
    INTO v_biz
    FROM businesses
   WHERE id = p_business_id
   FOR UPDATE;

  IF NOT FOUND THEN
    RETURN jsonb_build_object('allocated', false, 'reason', 'business_not_found');
  END IF;

  -- Already assigned: report it, never replace it.
  IF v_biz.assigned_channel_id IS NOT NULL THEN
    RETURN jsonb_build_object('allocated', true, 'idempotent', true, 'channel_id', v_biz.assigned_channel_id);
  END IF;

  -- Any other channel authority means this is not a first assignment.
  IF v_biz.whatsapp_channel_id IS NOT NULL THEN
    RETURN jsonb_build_object('allocated', false, 'reason', 'has_channel');
  END IF;
  IF v_biz.wa_method IS NOT NULL AND v_biz.wa_method <> 'shared' THEN
    RETURN jsonb_build_object('allocated', false, 'reason', 'not_shared_method');
  END IF;
  IF EXISTS (SELECT 1 FROM whatsapp_channels WHERE business_id = p_business_id) THEN
    RETURN jsonb_build_object('allocated', false, 'reason', 'has_dedicated_channel');
  END IF;

  -- Country comes from the business row, never from the caller.
  IF v_biz.country_code IS NULL OR length(trim(v_biz.country_code)) = 0 THEN
    RETURN jsonb_build_object('allocated', false, 'reason', 'missing_business_country');
  END IF;
  v_countries := CASE WHEN v_biz.country_code = 'GH'
                      THEN ARRAY['GH', 'NG']
                      ELSE ARRAY[v_biz.country_code::text] END;

  -- Eligible platform shared number; lock it so it cannot be deactivated mid-assignment.
  SELECT w.id, w.country_code
    INTO v_channel
    FROM whatsapp_channels w
   WHERE w.channel_type = 'shared'
     AND w.is_active = true
     AND w.connection_status = 'active'
     AND w.business_id IS NULL
     AND w.country_code::text = ANY (v_countries)
   ORDER BY array_position(v_countries, w.country_code::text), w.id
   LIMIT 1
   FOR SHARE;

  IF NOT FOUND THEN
    RETURN jsonb_build_object('allocated', false, 'reason', 'no_shared_channel_for_country');
  END IF;

  UPDATE businesses
     SET assigned_channel_id = v_channel.id
   WHERE id = p_business_id
     AND assigned_channel_id IS NULL
     AND whatsapp_channel_id IS NULL;
  GET DIAGNOSTICS v_updated = ROW_COUNT;
  IF v_updated <> 1 THEN
    RETURN jsonb_build_object('allocated', false, 'reason', 'concurrent_change');
  END IF;

  RETURN jsonb_build_object(
    'allocated', true,
    'idempotent', false,
    'channel_id', v_channel.id,
    'channel_country', v_channel.country_code,
    'fallback_used', v_channel.country_code::text <> v_biz.country_code::text
  );
END;
$$;

CREATE OR REPLACE FUNCTION private.own_number_shared_target(p_country text) RETURNS uuid
LANGUAGE sql VOLATILE SECURITY INVOKER SET search_path = '' AS $$
  SELECT w.id FROM public.whatsapp_channels w
   WHERE w.channel_type = 'shared' AND w.is_active AND w.connection_status = 'active' AND w.business_id IS NULL
     AND w.country_code::text = ANY (CASE WHEN p_country = 'GH' THEN ARRAY['GH', 'NG'] ELSE ARRAY[p_country] END)
   ORDER BY pg_catalog.array_position(CASE WHEN p_country = 'GH' THEN ARRAY['GH', 'NG'] ELSE ARRAY[p_country] END, w.country_code::text), w.id
   LIMIT 1
   FOR SHARE;
$$;

DO $m667_before$
DECLARE v record; f record;
BEGIN
  FOR v IN SELECT * FROM (VALUES
    ('public.assign_first_shared_channel(uuid)','8165bc587e2330a66a02886b6022b8c82d4877f9c3a3f40b4f1fede994f6d2da','220d0b179ffa7279656868149363db96','{postgres=X/postgres,service_role=X/postgres}','{"search_path=public, pg_temp"}',true),
    ('private.own_number_shared_target(text)','4b1e91379ba7a236b7f058c406e14c5b87a06722512173ad750d3d8d6d8ae957','e565e63886816ffabdab335396652a0d','{postgres=X/postgres}','{"search_path=\"\""}',false)
  ) AS t(signature, body_sha, definition_md5, acl, config, definer) LOOP
    SELECT * INTO f FROM pg_catalog.pg_proc WHERE oid = pg_catalog.to_regprocedure(v.signature);
    IF NOT FOUND
      OR pg_catalog.encode(pg_catalog.sha256(pg_catalog.convert_to(f.prosrc,'UTF8')),'hex') IS DISTINCT FROM v.body_sha
      OR pg_catalog.md5(pg_catalog.pg_get_functiondef(f.oid)) IS DISTINCT FROM v.definition_md5
      OR f.proacl::text IS DISTINCT FROM v.acl
      OR pg_catalog.pg_get_userbyid(f.proowner) IS DISTINCT FROM 'postgres'
      OR f.proconfig::text IS DISTINCT FROM v.config
      OR f.prosecdef IS DISTINCT FROM v.definer
      OR f.provolatile::text IS DISTINCT FROM 'v' THEN
      RAISE EXCEPTION 'M667 shared routing authority drift: %', v.signature;
    END IF;
  END LOOP;
END $m667_before$;
ALTER TABLE public.whatsapp_channels
  DROP CONSTRAINT whatsapp_channels_shared_routing_priority_nonnegative_667,
  DROP COLUMN shared_routing_priority;
COMMIT;
