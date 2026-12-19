-- Verify F12/Q4 B/Q5 A: service-only, event-bound private reporting.
-- No feature activation. Existing check decisions and billable counts are unchanged.
BEGIN;
SET LOCAL lock_timeout='5s';
DO $guard$
DECLARE enabled_now boolean;
BEGIN
  SELECT enabled INTO enabled_now FROM private.genuine_rollout_state_649 WHERE singleton FOR SHARE;
  IF NOT FOUND OR enabled_now IS DISTINCT FROM false THEN
    RAISE EXCEPTION 'M654 requires disabled Verify rollout';
  END IF;
END;
$guard$;
LOCK TABLE public.genuine_reports IN SHARE ROW EXCLUSIVE MODE;
REVOKE ALL ON TABLE public.genuine_reports FROM PUBLIC,anon,authenticated,service_role;

CREATE OR REPLACE FUNCTION private.genuine_report_event_654(p_business_id uuid,p_event_id uuid,p_phone_key text)
RETURNS public.genuine_check_events LANGUAGE plpgsql SECURITY INVOKER SET search_path='' AS $$
DECLARE matched public.genuine_check_events%ROWTYPE;
BEGIN
  IF p_business_id IS NULL OR p_event_id IS NULL OR p_phone_key IS NULL OR p_phone_key !~ '^[0-9a-f]{64}$'
     OR NOT private.genuine_rollout_locked_649() THEN RETURN NULL; END IF;
  PERFORM b.id FROM public.businesses b WHERE b.id=p_business_id FOR SHARE;
  IF NOT FOUND OR private.genuine_grant_641(p_business_id) IS NULL THEN RETURN NULL; END IF;
  SELECT e.* INTO matched FROM public.genuine_check_events e
    WHERE e.business_id=p_business_id AND e.id=p_event_id AND e.phone_key=p_phone_key
      AND e.result IN ('repeat_warning','not_found') FOR SHARE;
  IF NOT FOUND THEN RETURN NULL; END IF;
  RETURN matched;
END; $$;

CREATE OR REPLACE FUNCTION private.genuine_report_exists_654(p_event public.genuine_check_events)
RETURNS boolean LANGUAGE sql VOLATILE SECURITY INVOKER SET search_path='' AS $$
  SELECT EXISTS (SELECT 1 FROM public.genuine_reports r WHERE r.business_id=p_event.business_id AND r.phone_key=p_event.phone_key
    AND ((p_event.item_code_id IS NOT NULL AND r.item_code_id=p_event.item_code_id)
      OR (p_event.submitted_code_hash IS NOT NULL AND r.submitted_code_hash=p_event.submitted_code_hash)))
$$;

CREATE OR REPLACE FUNCTION private.genuine_report_status_654(p_business_id uuid,p_event_id uuid,p_phone_key text)
RETURNS text LANGUAGE plpgsql SECURITY DEFINER SET search_path='' AS $$
DECLARE matched public.genuine_check_events%ROWTYPE;
BEGIN
  matched:=private.genuine_report_event_654(p_business_id,p_event_id,p_phone_key);
  IF matched.id IS NULL THEN RETURN 'unavailable'; END IF;
  RETURN CASE WHEN private.genuine_report_exists_654(matched) THEN 'already' ELSE 'eligible' END;
END; $$;
CREATE OR REPLACE FUNCTION public.svc_genuine_report_status_654(p_business_id uuid,p_event_id uuid,p_phone_key text)
RETURNS text LANGUAGE sql SECURITY INVOKER SET search_path='' AS $$
  SELECT private.genuine_report_status_654(p_business_id,p_event_id,p_phone_key)
$$;

CREATE OR REPLACE FUNCTION private.genuine_submit_report_654(p_business_id uuid,p_event_id uuid,p_phone_key text,p_reporter_phone text,p_shop_text text,p_location_lat numeric,p_location_lng numeric)
RETURNS text LANGUAGE plpgsql SECURITY DEFINER SET search_path='' AS $$
DECLARE matched public.genuine_check_events%ROWTYPE; inserted_id uuid; line_id uuid; report_day date; business_tz text; shard_id smallint;
BEGIN
  IF p_reporter_phone IS NULL OR p_reporter_phone !~ '^\+[1-9][0-9]{6,14}$'
     OR p_shop_text IS NULL OR length(btrim(p_shop_text)) NOT BETWEEN 1 AND 200 OR p_shop_text ~ '[[:cntrl:]]'
     OR (p_location_lat IS NULL)<>(p_location_lng IS NULL)
     OR (p_location_lat IS NOT NULL AND (p_location_lat NOT BETWEEN -90 AND 90 OR p_location_lng NOT BETWEEN -180 AND 180)) THEN
    RETURN 'unavailable';
  END IF;
  matched:=private.genuine_report_event_654(p_business_id,p_event_id,p_phone_key);
  IF matched.id IS NULL THEN RETURN 'unavailable'; END IF;
  IF private.genuine_report_exists_654(matched) THEN RETURN 'already'; END IF;
  -- Event-derived identity, never a caller-supplied item or submitted-code hash.
  INSERT INTO public.genuine_reports (business_id,check_event_id,item_code_id,submitted_code_hash,phone_key,shop_text,location_lat,location_lng,reporter_phone)
  VALUES (matched.business_id,matched.id,matched.item_code_id,matched.submitted_code_hash,matched.phone_key,btrim(p_shop_text),p_location_lat,p_location_lng,p_reporter_phone)
  ON CONFLICT DO NOTHING RETURNING id INTO inserted_id;
  IF inserted_id IS NULL THEN
    RETURN CASE WHEN private.genuine_report_exists_654(matched) THEN 'already' ELSE 'unavailable' END;
  END IF;
  SELECT coalesce(b.timezone,'UTC') INTO business_tz FROM public.businesses b WHERE b.id=matched.business_id;
  BEGIN report_day:=(now() AT TIME ZONE business_tz)::date;
  EXCEPTION WHEN invalid_parameter_value THEN report_day:=(now() AT TIME ZONE 'UTC')::date; END;
  shard_id:=get_byte(decode(substr(matched.phone_key,1,2),'hex'),0)%16;
  IF matched.item_code_id IS NOT NULL THEN
    SELECT c.product_line_id INTO STRICT line_id FROM public.genuine_item_codes c WHERE c.business_id=matched.business_id AND c.id=matched.item_code_id;
    INSERT INTO public.genuine_line_daily_counts AS t (business_id,product_line_id,day,shard,reports)
      VALUES (matched.business_id,line_id,report_day,shard_id,1)
      ON CONFLICT (product_line_id,day,shard) DO UPDATE SET reports=t.reports+1;
  ELSE
    INSERT INTO public.genuine_business_daily_counts AS t (business_id,day,shard,not_found_reports)
      VALUES (matched.business_id,report_day,shard_id,1)
      ON CONFLICT (business_id,day,shard) DO UPDATE SET not_found_reports=t.not_found_reports+1;
  END IF;
  RETURN 'created';
END; $$;
CREATE OR REPLACE FUNCTION public.svc_genuine_submit_report_654(p_business_id uuid,p_event_id uuid,p_phone_key text,p_reporter_phone text,p_shop_text text,p_location_lat numeric,p_location_lng numeric)
RETURNS text LANGUAGE sql SECURITY INVOKER SET search_path='' AS $$
  SELECT private.genuine_submit_report_654(p_business_id,p_event_id,p_phone_key,p_reporter_phone,p_shop_text,p_location_lat,p_location_lng)
$$;
ALTER FUNCTION private.genuine_report_event_654(uuid,uuid,text) OWNER TO postgres;
ALTER FUNCTION private.genuine_report_exists_654(public.genuine_check_events) OWNER TO postgres;
ALTER FUNCTION private.genuine_report_status_654(uuid,uuid,text) OWNER TO postgres;
ALTER FUNCTION public.svc_genuine_report_status_654(uuid,uuid,text) OWNER TO postgres;
ALTER FUNCTION private.genuine_submit_report_654(uuid,uuid,text,text,text,numeric,numeric) OWNER TO postgres;
ALTER FUNCTION public.svc_genuine_submit_report_654(uuid,uuid,text,text,text,numeric,numeric) OWNER TO postgres;
REVOKE ALL ON FUNCTION private.genuine_report_event_654(uuid,uuid,text),private.genuine_report_exists_654(public.genuine_check_events),private.genuine_report_status_654(uuid,uuid,text),public.svc_genuine_report_status_654(uuid,uuid,text),private.genuine_submit_report_654(uuid,uuid,text,text,text,numeric,numeric),public.svc_genuine_submit_report_654(uuid,uuid,text,text,text,numeric,numeric) FROM PUBLIC,anon,authenticated,service_role;
GRANT EXECUTE ON FUNCTION private.genuine_report_status_654(uuid,uuid,text),public.svc_genuine_report_status_654(uuid,uuid,text),private.genuine_submit_report_654(uuid,uuid,text,text,text,numeric,numeric),public.svc_genuine_submit_report_654(uuid,uuid,text,text,text,numeric,numeric) TO service_role;
COMMIT;
