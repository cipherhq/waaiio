-- M655: scoped Verify dashboard, privacy and notification-job authority. No activation or provider calls.
BEGIN;
SET LOCAL lock_timeout='5s';
DO $dependency$
DECLARE enabled boolean;
BEGIN
  SELECT s.enabled INTO enabled FROM private.genuine_rollout_state_649 s WHERE singleton FOR UPDATE;
  IF NOT FOUND OR enabled THEN RAISE EXCEPTION 'M655 requires disabled Verify rollout'; END IF;
  IF to_regprocedure('public.svc_genuine_report_status_654(uuid,uuid,text)') IS NULL OR has_table_privilege('service_role','public.genuine_reports','SELECT') THEN RAISE EXCEPTION 'M655 requires M654 scoped report authority'; END IF;
END;
$dependency$;

CREATE TABLE private.genuine_dashboard_audit_655 (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  business_id uuid NOT NULL REFERENCES public.businesses(id) ON DELETE CASCADE,
  actor_id uuid NOT NULL,
  action text NOT NULL CHECK(action IN ('contact_reveal','mark_reviewed','dismiss','export_checks','export_reports','export_flags')),
  target_id uuid,
  created_at timestamptz NOT NULL DEFAULT clock_timestamp()
);
CREATE INDEX genuine_dashboard_audit_business_655 ON private.genuine_dashboard_audit_655(business_id,created_at);
CREATE TABLE private.genuine_flag_events_655 (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  business_id uuid NOT NULL REFERENCES public.businesses(id) ON DELETE CASCADE,
  item_id uuid NOT NULL,
  flagged_at timestamptz NOT NULL CHECK(isfinite(flagged_at)),
  UNIQUE(business_id,item_id,flagged_at),
  FOREIGN KEY(business_id,item_id) REFERENCES public.genuine_item_codes(business_id,id) ON DELETE CASCADE
);
CREATE INDEX genuine_flag_events_business_time_655 ON private.genuine_flag_events_655(business_id,flagged_at,id);
CREATE TABLE private.genuine_digest_jobs_655 (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  business_id uuid NOT NULL REFERENCES public.businesses(id) ON DELETE CASCADE,
  owner_id uuid NOT NULL,
  local_day date NOT NULL,
  cutoff_start timestamptz NOT NULL,
  cutoff_end timestamptz NOT NULL CHECK(cutoff_end>cutoff_start),
  state text NOT NULL DEFAULT 'claimed' CHECK(state IN ('claimed','dispatched','sent','failed')),
  lease_token uuid NOT NULL,
  lease_until timestamptz NOT NULL,
  dispatched_at timestamptz,
  finished_at timestamptz,
  provider_receipt text CHECK(length(provider_receipt) BETWEEN 1 AND 200 AND provider_receipt !~ '[[:cntrl:]]'),
  UNIQUE(business_id,local_day),
  CHECK((state='claimed')=(dispatched_at IS NULL)),
  CHECK((state IN ('sent','failed'))=(finished_at IS NOT NULL)),
  CHECK((state='sent')=(provider_receipt IS NOT NULL))
);
CREATE TABLE private.genuine_retention_runs_655 (
  day date PRIMARY KEY,
  cutoff timestamptz NOT NULL,
  state text NOT NULL DEFAULT 'running' CHECK(state IN ('running','complete','failed')),
  reports_cleared bigint NOT NULL DEFAULT 0 CHECK(reports_cleared>=0),
  ages_expired bigint NOT NULL DEFAULT 0 CHECK(ages_expired>=0),
  error_code text CHECK(error_code ~ '^[A-Z0-9]{5}$'),
  finished_at timestamptz,
  CHECK((state='running')=(finished_at IS NULL)),
  CHECK((state='failed')=(error_code IS NOT NULL))
);
CREATE INDEX genuine_dashboard_events_655 ON public.genuine_check_events(business_id,item_code_id,phone_key);
CREATE INDEX genuine_retention_reports_655 ON public.genuine_reports(created_at,id) WHERE cleared_at IS NULL;

DO $tables$
DECLARE t text;
BEGIN
 FOREACH t IN ARRAY ARRAY['genuine_dashboard_audit_655','genuine_flag_events_655','genuine_digest_jobs_655','genuine_retention_runs_655'] LOOP
   EXECUTE format('ALTER TABLE private.%I OWNER TO postgres',t);
   EXECUTE format('ALTER TABLE private.%I ENABLE ROW LEVEL SECURITY',t);
   EXECUTE format('REVOKE ALL ON TABLE private.%I FROM PUBLIC,anon,authenticated,service_role',t);
 END LOOP;
END;
$tables$;

-- Lock the current actor, tenant and contract authority before returning scoped data.
CREATE FUNCTION private.genuine_dashboard_access_655(p_business_id uuid,p_actor uuid,p_allow_manager boolean)
RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path='' AS $$
DECLARE b public.businesses%ROWTYPE; role_name text; contract_id uuid; history boolean;
BEGIN
 IF p_actor IS NULL THEN RETURN NULL; END IF;
 -- Historical reads remain available while globally off, but their authority shares the lifecycle lock.
 PERFORM private.genuine_rollout_locked_649();
 b:=private.genuine_lock_brand_641(p_business_id);
 IF b.id IS NULL OR b.status<>'active' THEN RETURN NULL; END IF;
 IF b.owner_id=p_actor THEN role_name:='owner';
 ELSE
   SELECT m.role::text INTO role_name FROM public.business_members m WHERE m.business_id=b.id AND m.user_id=p_actor AND m.status='active'
     AND (m.role='admin' OR (p_allow_manager AND m.role='manager'))
     ORDER BY CASE WHEN m.role='admin' THEN 0 ELSE 1 END,m.id LIMIT 1 FOR SHARE;
   IF NOT FOUND THEN RETURN NULL; END IF;
 END IF;
 SELECT co.id INTO contract_id FROM public.capability_overrides co JOIN public.business_capabilities bc USING(business_id,capability)
  WHERE co.business_id=b.id AND co.capability='genuine_check' AND bc.is_enabled AND NULLIF(btrim(co.reason),'') IS NOT NULL FOR SHARE OF co,bc;
 SELECT EXISTS(SELECT 1 FROM public.genuine_product_lines l WHERE l.business_id=b.id AND l.contract_admitted_at IS NOT NULL)
    OR EXISTS(SELECT 1 FROM public.genuine_check_events e WHERE e.business_id=b.id) INTO history;
 IF contract_id IS NULL AND NOT history THEN RETURN NULL; END IF;
 RETURN jsonb_build_object('role',role_name,'active_contract',contract_id IS NOT NULL,'has_history',history);
END; $$;

CREATE FUNCTION private.genuine_dashboard_counts_655(p_business_id uuid,p_actor uuid,p_line_id uuid)
RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path='' AS $$
DECLARE line_data jsonb; business_data jsonb; access jsonb; active boolean; privileged boolean;
BEGIN
 access:=private.genuine_dashboard_access_655(p_business_id,p_actor,true);
 IF access IS NULL THEN RETURN NULL; END IF;
 active:=(access->>'active_contract')::boolean; privileged:=(access->>'role') IN ('owner','admin');
 SELECT jsonb_build_object('not_found_checks',coalesce(sum(d.not_found_checks),0),'not_found_reports',coalesce(sum(d.not_found_reports),0),
   'billable_checks',coalesce(sum(d.billable_checks),0)) INTO business_data FROM public.genuine_business_daily_counts d WHERE d.business_id=p_business_id;
 IF p_line_id IS NOT NULL THEN
   IF NOT EXISTS(SELECT 1 FROM public.genuine_product_lines l WHERE l.business_id=p_business_id AND l.id=p_line_id AND l.contract_admitted_at IS NOT NULL) THEN RETURN NULL; END IF;
   SELECT jsonb_build_object('line_id',p_line_id,
    'codes_loaded',(SELECT coalesce(sum(b.inserted_rows),0) FROM public.genuine_upload_batches b WHERE b.business_id=p_business_id AND b.product_line_id=p_line_id AND b.status='completed' AND b.admitted_generation IS NOT NULL AND b.completion_sequence IS NOT NULL),
    'checks',coalesce(sum(d.checks),0),'genuine_first_checks',coalesce(sum(d.genuine_first_checks),0),'warnings',coalesce(sum(d.warnings),0),
    'reports',coalesce(sum(d.reports),0),'flag_events',coalesce(sum(d.flagged_codes),0),
    'distinct_checkers',(SELECT count(DISTINCT e.phone_key) FROM public.genuine_check_events e JOIN public.genuine_item_codes c ON c.business_id=e.business_id AND c.id=e.item_code_id WHERE c.business_id=p_business_id AND c.product_line_id=p_line_id),
    'flagged_codes',(SELECT count(*) FROM public.genuine_item_codes c WHERE c.business_id=p_business_id AND c.product_line_id=p_line_id AND c.flagged_at IS NOT NULL AND c.review_state<>'dismissed'))
    INTO line_data FROM public.genuine_line_daily_counts d WHERE d.business_id=p_business_id AND d.product_line_id=p_line_id;
 END IF;
 RETURN jsonb_build_object('business',business_data,'line',line_data,'permissions',jsonb_build_object(
   'can_export_data',privileged,'can_reveal_contact',active AND privileged,'can_flag_action',active AND private.genuine_rollout_locked_649()));
END; $$;

-- All rows use stable time/UUID keysets and explicit projections; no hashes or encrypted/raw codes.
CREATE FUNCTION private.genuine_dashboard_flags_655(p_business_id uuid,p_actor uuid,p_after_at timestamptz,p_after_id uuid,p_limit integer)
RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path='' AS $$
BEGIN
 IF private.genuine_dashboard_access_655(p_business_id,p_actor,true) IS NULL OR p_limit IS NULL OR p_limit NOT BETWEEN 1 AND 100 OR (p_after_at IS NULL)<>(p_after_id IS NULL) THEN RETURN NULL; END IF;
 RETURN (SELECT coalesce(jsonb_agg(to_jsonb(q) ORDER BY q.flagged_at DESC,q.id DESC),'[]'::jsonb) FROM (
   SELECT c.id,c.product_line_id,c.batch_id,l.product_name,'••••'||c.display_suffix AS masked_code,c.distinct_checkers,c.first_checked_at,c.flagged_at,
     c.review_state,c.reviewed_at,c.dismissed_at,c.state_changed_at,
     CASE WHEN c.status='void' OR b.voided_at IS NOT NULL OR l.status='archived' OR b.admitted_generation<>l.admission_generation THEN 'void' ELSE 'active' END AS status,
     (SELECT count(*) FROM public.genuine_reports r WHERE r.business_id=c.business_id AND r.item_code_id=c.id) AS reports
   FROM public.genuine_item_codes c JOIN public.genuine_product_lines l ON l.business_id=c.business_id AND l.id=c.product_line_id
   JOIN public.genuine_upload_batches b ON b.business_id=c.business_id AND b.id=c.batch_id AND b.product_line_id=c.product_line_id
   WHERE c.business_id=p_business_id AND l.contract_admitted_at IS NOT NULL AND c.flagged_at IS NOT NULL
     AND (p_after_at IS NULL OR (c.flagged_at,c.id)<(p_after_at,p_after_id)) ORDER BY c.flagged_at DESC,c.id DESC LIMIT p_limit
 ) q);
END; $$;

CREATE FUNCTION private.genuine_dashboard_reports_655(p_business_id uuid,p_actor uuid,p_after_at timestamptz,p_after_id uuid,p_limit integer)
RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path='' AS $$
DECLARE access jsonb; active boolean;
BEGIN
 access:=private.genuine_dashboard_access_655(p_business_id,p_actor,true);
 IF access IS NULL OR p_limit IS NULL OR p_limit NOT BETWEEN 1 AND 100 OR (p_after_at IS NULL)<>(p_after_id IS NULL) THEN RETURN NULL; END IF;
 active:=(access->>'active_contract')::boolean;
 RETURN (SELECT coalesce(jsonb_agg(to_jsonb(q) ORDER BY q.created_at DESC,q.id DESC),'[]'::jsonb) FROM (
  SELECT r.id,r.item_code_id,c.product_line_id,l.product_name,CASE WHEN c.id IS NOT NULL THEN '••••'||c.display_suffix END AS masked_code,
    CASE WHEN r.reporter_phone IS NOT NULL THEN '••••'||right(r.reporter_phone,4) END AS masked_phone,r.created_at,r.cleared_at,
    CASE WHEN active THEN r.shop_text END AS shop_text,CASE WHEN active THEN r.location_lat END AS location_lat,CASE WHEN active THEN r.location_lng END AS location_lng,
    active AND r.reporter_phone IS NOT NULL AND access->>'role' IN ('owner','admin') AS contact_available
  FROM public.genuine_reports r LEFT JOIN public.genuine_item_codes c ON c.business_id=r.business_id AND c.id=r.item_code_id
  LEFT JOIN public.genuine_product_lines l ON l.business_id=c.business_id AND l.id=c.product_line_id
  WHERE r.business_id=p_business_id AND (p_after_at IS NULL OR (r.created_at,r.id)<(p_after_at,p_after_id)) ORDER BY r.created_at DESC,r.id DESC LIMIT p_limit
 ) q);
END; $$;

CREATE FUNCTION private.genuine_dashboard_contact_655(p_business_id uuid,p_actor uuid,p_report_id uuid)
RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path='' AS $$
DECLARE access jsonb; r public.genuine_reports%ROWTYPE;
BEGIN
 access:=private.genuine_dashboard_access_655(p_business_id,p_actor,false);
 IF access IS NULL OR NOT (access->>'active_contract')::boolean THEN RETURN NULL; END IF;
 SELECT * INTO r FROM public.genuine_reports WHERE business_id=p_business_id AND id=p_report_id FOR SHARE;
 IF NOT FOUND OR r.cleared_at IS NOT NULL OR r.reporter_phone IS NULL THEN RETURN NULL; END IF;
 INSERT INTO private.genuine_dashboard_audit_655(business_id,actor_id,action,target_id) VALUES(p_business_id,p_actor,'contact_reveal',r.id);
 RETURN jsonb_build_object('report_id',r.id,'phone',r.reporter_phone,'name',r.reporter_name);
END; $$;

CREATE FUNCTION private.genuine_dashboard_flag_action_655(p_business_id uuid,p_actor uuid,p_item_id uuid,p_expected timestamptz,p_action text)
RETURNS boolean LANGUAGE plpgsql SECURITY DEFINER SET search_path='' AS $$
DECLARE access jsonb; c public.genuine_item_codes%ROWTYPE; stamp timestamptz;
BEGIN
 IF p_action IS NULL OR p_action NOT IN ('mark_reviewed','dismiss') OR p_expected IS NULL OR NOT private.genuine_rollout_locked_649() THEN RETURN false; END IF;
 access:=private.genuine_dashboard_access_655(p_business_id,p_actor,true);
 IF access IS NULL OR NOT (access->>'active_contract')::boolean THEN RETURN false; END IF;
 SELECT c1.* INTO c FROM public.genuine_item_codes c1 JOIN public.genuine_product_lines l ON l.business_id=c1.business_id AND l.id=c1.product_line_id
   JOIN public.genuine_upload_batches b ON b.business_id=c1.business_id AND b.id=c1.batch_id AND b.product_line_id=c1.product_line_id
   WHERE c1.business_id=p_business_id AND c1.id=p_item_id AND l.contract_admitted_at IS NOT NULL AND b.status='completed'
     AND b.admitted_generation IS NOT NULL AND b.completion_sequence IS NOT NULL AND b.voided_at IS NULL
     AND l.status='active' AND b.admitted_generation=l.admission_generation FOR UPDATE OF c1;
 IF NOT FOUND OR c.flagged_at IS NULL OR c.status<>'active' OR c.state_changed_at IS DISTINCT FROM p_expected OR c.review_state='dismissed' THEN RETURN false; END IF;
 IF p_action='mark_reviewed' AND c.review_state='reviewed' THEN RETURN true; END IF;
 stamp:=greatest(clock_timestamp(),c.state_changed_at+interval '1 microsecond');
 IF p_action='mark_reviewed' THEN
   UPDATE public.genuine_item_codes SET review_state='reviewed',reviewed_at=stamp WHERE id=c.id;
 ELSE
   UPDATE public.genuine_item_codes SET review_state='dismissed',dismissed_at=stamp,checkers_since_dismissal=0 WHERE id=c.id;
 END IF;
 INSERT INTO private.genuine_dashboard_audit_655(business_id,actor_id,action,target_id) VALUES(p_business_id,p_actor,p_action,c.id);
 RETURN true;
END; $$;

CREATE FUNCTION private.genuine_dashboard_data_export_655(p_business_id uuid,p_actor uuid,p_kind text,p_after_at timestamptz,p_after_id uuid,p_limit integer)
RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path='' AS $$
DECLARE result jsonb;
BEGIN
 IF p_kind IS NULL OR p_kind NOT IN ('checks','reports','flags') OR p_limit IS NULL OR p_limit NOT BETWEEN 1 AND 100 OR (p_after_at IS NULL)<>(p_after_id IS NULL)
   OR private.genuine_dashboard_access_655(p_business_id,p_actor,false) IS NULL THEN RETURN NULL; END IF;
 INSERT INTO private.genuine_dashboard_audit_655(business_id,actor_id,action) VALUES(p_business_id,p_actor,'export_'||p_kind);
 IF p_kind='reports' THEN RETURN private.genuine_dashboard_reports_655(p_business_id,p_actor,p_after_at,p_after_id,p_limit); END IF;
 IF p_kind='flags' THEN RETURN private.genuine_dashboard_flags_655(p_business_id,p_actor,p_after_at,p_after_id,p_limit); END IF;
 SELECT coalesce(jsonb_agg(to_jsonb(q) ORDER BY q.created_at DESC,q.id DESC),'[]'::jsonb) INTO result FROM (
   SELECT e.id,e.result,e.created_at,c.id AS item_code_id,c.product_line_id,l.product_name,CASE WHEN c.id IS NOT NULL THEN '••••'||c.display_suffix END AS masked_code
   FROM public.genuine_check_events e LEFT JOIN public.genuine_item_codes c ON c.business_id=e.business_id AND c.id=e.item_code_id
    LEFT JOIN public.genuine_product_lines l ON l.business_id=c.business_id AND l.id=c.product_line_id
   WHERE e.business_id=p_business_id AND (p_after_at IS NULL OR (e.created_at,e.id)<(p_after_at,p_after_id)) ORDER BY e.created_at DESC,e.id DESC LIMIT p_limit
 ) q;
 RETURN result;
END; $$;

CREATE FUNCTION private.genuine_dashboard_admin_655(p_actor uuid)
RETURNS boolean LANGUAGE plpgsql SECURITY DEFINER SET search_path='' AS $$
BEGIN
 PERFORM private.genuine_rollout_locked_649();
 PERFORM id FROM auth.users WHERE id=p_actor AND raw_app_meta_data->>'role'='admin' FOR SHARE;
 RETURN FOUND;
END; $$;
CREATE FUNCTION private.genuine_dashboard_admin_month_655(p_business_id uuid,p_actor uuid,p_month date)
RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path='' AS $$
BEGIN
 IF NOT private.genuine_dashboard_admin_655(p_actor) OR p_month IS NULL OR NOT isfinite(p_month) OR extract(day FROM p_month)<>1
   OR NOT EXISTS(SELECT 1 FROM public.businesses WHERE id=p_business_id) THEN RETURN NULL; END IF;
 RETURN (SELECT jsonb_build_object('business_id',p_business_id,'month',p_month,'billable_checks',coalesce(sum(d.billable_checks),0),
   'not_found_checks',coalesce(sum(d.not_found_checks),0),'not_found_ceiling',coalesce((SELECT per_hour FROM public.genuine_not_found_ceilings WHERE business_id=p_business_id),2000))
    FROM public.genuine_business_daily_counts d WHERE d.business_id=p_business_id AND d.day>=p_month AND d.day<p_month+interval '1 month');
END; $$;
CREATE FUNCTION private.genuine_dashboard_admin_ceiling_655(p_business_id uuid,p_actor uuid,p_per_hour integer)
RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path='' AS $$
BEGIN
 IF NOT private.genuine_dashboard_admin_655(p_actor) THEN RETURN NULL; END IF;
 RETURN private.genuine_set_not_found_ceiling(p_business_id,p_actor,p_per_hour);
END; $$;
REVOKE ALL ON FUNCTION private.genuine_set_not_found_ceiling(uuid,uuid,integer),public.svc_genuine_set_not_found_ceiling(uuid,uuid,integer) FROM PUBLIC,anon,authenticated,service_role;

-- Record each flag occurrence once, including re-flags after dismissal, and create the owner-readable dashboard alert.
CREATE FUNCTION private.genuine_capture_flag_655()
RETURNS trigger LANGUAGE plpgsql SECURITY DEFINER SET search_path='' AS $$
DECLARE event_id uuid;
BEGIN
 IF NEW.flagged_at IS NULL OR (TG_OP='UPDATE' AND NEW.flagged_at IS NOT DISTINCT FROM OLD.flagged_at) THEN RETURN NEW; END IF;
 IF NOT EXISTS(SELECT 1 FROM public.genuine_product_lines l WHERE l.business_id=NEW.business_id AND l.id=NEW.product_line_id AND l.contract_admitted_at IS NOT NULL) THEN RETURN NEW; END IF;
 INSERT INTO private.genuine_flag_events_655(business_id,item_id,flagged_at) VALUES(NEW.business_id,NEW.id,NEW.flagged_at) ON CONFLICT DO NOTHING RETURNING id INTO event_id;
 IF event_id IS NOT NULL THEN
   INSERT INTO public.alerts(business_id,type,severity,title,message,metadata) VALUES(NEW.business_id,'genuine_flagged','warning','Verify code flagged',
      'A verification code reached its warning threshold.',jsonb_build_object('item_id',NEW.id,'product_line_id',NEW.product_line_id,'masked_code','••••'||NEW.display_suffix,'flagged_at',NEW.flagged_at));
 END IF;
 RETURN NEW;
END; $$;
CREATE TRIGGER genuine_capture_flag_655 AFTER INSERT OR UPDATE OF flagged_at ON public.genuine_item_codes FOR EACH ROW EXECUTE FUNCTION private.genuine_capture_flag_655();
-- Preserve existing historical flags without creating duplicate alerts on installation.
INSERT INTO private.genuine_flag_events_655(business_id,item_id,flagged_at)
 SELECT c.business_id,c.id,c.flagged_at FROM public.genuine_item_codes c JOIN public.genuine_product_lines l ON l.business_id=c.business_id AND l.id=c.product_line_id
 WHERE c.flagged_at IS NOT NULL AND l.contract_admitted_at IS NOT NULL ON CONFLICT DO NOTHING;

CREATE FUNCTION private.genuine_digest_clock_655(zone text,at_time timestamptz)
RETURNS TABLE(local_day date,cutoff_start timestamptz,cutoff_end timestamptz,ready boolean) LANGUAGE sql STABLE SECURITY DEFINER SET search_path='' AS $$
 SELECT d,((d-1)+time '08:00') AT TIME ZONE tz,(d+time '08:00') AT TIME ZONE tz,local_time::time>=time '08:00'
 FROM (SELECT t.local_time,tz,t.local_time::date AS d FROM (
  SELECT coalesce((SELECT name FROM pg_catalog.pg_timezone_names WHERE name=zone),'UTC') AS tz
 ) z CROSS JOIN LATERAL (SELECT at_time AT TIME ZONE z.tz AS local_time) t) x;
$$;
CREATE FUNCTION private.genuine_digest_eligible_655(p_business_id uuid,p_owner uuid)
RETURNS text LANGUAGE sql STABLE SECURITY DEFINER SET search_path='' AS $$
 SELECT nullif(btrim(p.email),'') FROM public.businesses b JOIN public.profiles p ON p.id=b.owner_id
 LEFT JOIN public.whatsapp_config w ON w.business_id=b.id
 WHERE b.id=p_business_id AND b.owner_id=p_owner AND b.status='active' AND coalesce(w.notify_email_enabled,true)
 AND private.genuine_grant_641(b.id) IS NOT NULL;
$$;

CREATE FUNCTION private.genuine_digest_claim_655()
RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path='' AS $$
DECLARE target record; j private.genuine_digest_jobs_655%ROWTYPE; now_at timestamptz:=clock_timestamp(); new_token uuid:=gen_random_uuid();
BEGIN
 IF NOT private.genuine_rollout_locked_649() THEN RETURN NULL; END IF;
 SELECT b.id,b.owner_id,clk.local_day,clk.cutoff_start,clk.cutoff_end INTO target FROM public.businesses b
 CROSS JOIN LATERAL private.genuine_digest_clock_655(b.timezone,now_at) clk
 WHERE clk.ready AND private.genuine_digest_eligible_655(b.id,b.owner_id) IS NOT NULL
 AND EXISTS(SELECT 1 FROM private.genuine_flag_events_655 e WHERE e.business_id=b.id AND e.flagged_at>clk.cutoff_start AND e.flagged_at<=clk.cutoff_end)
 AND NOT EXISTS(SELECT 1 FROM private.genuine_digest_jobs_655 existing WHERE existing.business_id=b.id AND existing.local_day=clk.local_day
    AND (existing.state<>'claimed' OR existing.lease_until>now_at))
 ORDER BY b.id LIMIT 1 FOR UPDATE OF b SKIP LOCKED;
 IF NOT FOUND THEN RETURN NULL; END IF;
 IF private.genuine_digest_eligible_655(target.id,target.owner_id) IS NULL THEN RETURN NULL; END IF;
 INSERT INTO private.genuine_digest_jobs_655 AS jobs(business_id,owner_id,local_day,cutoff_start,cutoff_end,lease_token,lease_until)
 VALUES(target.id,target.owner_id,target.local_day,target.cutoff_start,target.cutoff_end,new_token,now_at+interval '10 minutes')
 ON CONFLICT(business_id,local_day) DO UPDATE SET owner_id=EXCLUDED.owner_id,lease_token=EXCLUDED.lease_token,lease_until=EXCLUDED.lease_until
 WHERE jobs.state='claimed' AND jobs.lease_until<=now_at RETURNING * INTO j;
 IF NOT FOUND THEN RETURN NULL; END IF;
 RETURN jsonb_build_object('job_id',j.id,'business_id',j.business_id,'local_day',j.local_day,'lease_token',j.lease_token,'lease_until',j.lease_until,
  'flag_count',(SELECT count(*) FROM private.genuine_flag_events_655 e WHERE e.business_id=j.business_id AND e.flagged_at>j.cutoff_start AND e.flagged_at<=j.cutoff_end));
END; $$;
CREATE FUNCTION private.genuine_digest_rows_655(p_job_id uuid,p_lease uuid,p_after_at timestamptz,p_after_id uuid,p_limit integer)
RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path='' AS $$
DECLARE j private.genuine_digest_jobs_655%ROWTYPE;
BEGIN
 IF p_limit IS NULL OR p_limit NOT BETWEEN 1 AND 100 OR (p_after_at IS NULL)<>(p_after_id IS NULL) OR NOT private.genuine_rollout_locked_649() THEN RETURN NULL; END IF;
 SELECT * INTO j FROM private.genuine_digest_jobs_655 WHERE id=p_job_id AND lease_token=p_lease AND state='claimed' AND lease_until>clock_timestamp();
 IF NOT FOUND OR private.genuine_digest_eligible_655(j.business_id,j.owner_id) IS NULL THEN RETURN NULL; END IF;
 RETURN (SELECT coalesce(jsonb_agg(to_jsonb(q) ORDER BY q.flagged_at,q.event_id),'[]'::jsonb) FROM (
  SELECT e.id AS event_id,e.flagged_at,l.product_name,'••••'||c.display_suffix AS masked_code,c.distinct_checkers,c.first_checked_at,
    (SELECT count(*) FROM public.genuine_reports r WHERE r.business_id=e.business_id AND r.item_code_id=e.item_id) AS reports
  FROM private.genuine_flag_events_655 e JOIN public.genuine_item_codes c ON c.business_id=e.business_id AND c.id=e.item_id
    JOIN public.genuine_product_lines l ON l.business_id=c.business_id AND l.id=c.product_line_id
  WHERE e.business_id=j.business_id AND e.flagged_at>j.cutoff_start AND e.flagged_at<=j.cutoff_end AND (p_after_at IS NULL OR (e.flagged_at,e.id)>(p_after_at,p_after_id))
  ORDER BY e.flagged_at,e.id LIMIT p_limit
 ) q);
END; $$;
CREATE FUNCTION private.genuine_digest_dispatch_655(p_job_id uuid,p_lease uuid)
RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path='' AS $$
DECLARE j private.genuine_digest_jobs_655%ROWTYPE; b public.businesses%ROWTYPE; address text; clk record;
BEGIN
 IF NOT private.genuine_rollout_locked_649() THEN RETURN NULL; END IF;
 SELECT * INTO j FROM private.genuine_digest_jobs_655 WHERE id=p_job_id AND lease_token=p_lease;
 IF NOT FOUND THEN RETURN NULL; END IF;
 b:=private.genuine_lock_brand_641(j.business_id);
 IF b.id IS NULL THEN RETURN NULL; END IF;
 SELECT * INTO j FROM private.genuine_digest_jobs_655 WHERE id=p_job_id AND lease_token=p_lease AND state='claimed' AND lease_until>clock_timestamp() FOR UPDATE;
 IF NOT FOUND THEN RETURN NULL; END IF;
 -- Stabilize current recipient and preferences until dispatch authorization commits.
 PERFORM id FROM public.profiles WHERE id=j.owner_id FOR SHARE;
 PERFORM id FROM public.whatsapp_config WHERE business_id=j.business_id FOR SHARE;
 address:=private.genuine_digest_eligible_655(j.business_id,j.owner_id);
 SELECT * INTO clk FROM private.genuine_digest_clock_655(b.timezone,clock_timestamp());
 IF address IS NULL OR NOT clk.ready OR clk.local_day<>j.local_day OR clk.cutoff_end<>j.cutoff_end
   OR NOT coalesce((private.genuine_dashboard_access_655(j.business_id,j.owner_id,false)->>'active_contract')::boolean,false) THEN RETURN NULL; END IF;
 UPDATE private.genuine_digest_jobs_655 SET state='dispatched',dispatched_at=clock_timestamp() WHERE id=j.id;
 RETURN jsonb_build_object('job_id',j.id,'business_id',j.business_id,'owner_id',j.owner_id,'email',address,'local_day',j.local_day);
END; $$;
CREATE FUNCTION private.genuine_digest_finish_655(p_job_id uuid,p_lease uuid,p_outcome text,p_receipt text)
RETURNS boolean LANGUAGE plpgsql SECURITY DEFINER SET search_path='' AS $$
DECLARE j private.genuine_digest_jobs_655%ROWTYPE;
BEGIN
 PERFORM private.genuine_rollout_locked_649();
 IF p_outcome IS NULL OR p_outcome NOT IN ('sent','failed') OR (p_outcome='sent' AND (p_receipt IS NULL OR length(p_receipt) NOT BETWEEN 1 AND 200 OR btrim(p_receipt)='' OR p_receipt ~ '[[:cntrl:]]'))
   OR (p_outcome='failed' AND p_receipt IS NOT NULL) THEN RETURN false; END IF;
 SELECT * INTO j FROM private.genuine_digest_jobs_655 WHERE id=p_job_id AND lease_token=p_lease FOR UPDATE;
 IF NOT FOUND OR j.state='claimed' THEN RETURN false; END IF;
 IF j.state IN ('sent','failed') THEN RETURN j.state=p_outcome AND j.provider_receipt IS NOT DISTINCT FROM p_receipt; END IF;
 UPDATE private.genuine_digest_jobs_655 SET state=p_outcome,provider_receipt=p_receipt,finished_at=clock_timestamp() WHERE id=j.id;
 RETURN true;
END; $$;

-- Daily, bounded, idempotent retention. Never clear keyed identities or count records.
CREATE FUNCTION private.genuine_retention_step_655(p_limit integer)
RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path='' AS $$
DECLARE current_day date:=(clock_timestamp() AT TIME ZONE 'UTC')::date; run private.genuine_retention_runs_655%ROWTYPE; r_count bigint; a_count bigint; done boolean; code text; report_cutoff timestamptz; age_cutoff timestamptz;
BEGIN
 PERFORM private.genuine_rollout_locked_649();
 IF p_limit IS NULL OR p_limit NOT BETWEEN 1 AND 1000 THEN RETURN NULL; END IF;
 INSERT INTO private.genuine_retention_runs_655(day,cutoff) VALUES(current_day,clock_timestamp()) ON CONFLICT DO NOTHING;
 SELECT * INTO run FROM private.genuine_retention_runs_655 WHERE day=current_day FOR UPDATE;
 IF run.state<>'running' THEN RETURN to_jsonb(run); END IF;
 report_cutoff:=((run.cutoff AT TIME ZONE 'UTC')-interval '24 months') AT TIME ZONE 'UTC';
 age_cutoff:=((run.cutoff AT TIME ZONE 'UTC')-interval '30 days') AT TIME ZONE 'UTC';
 BEGIN
  WITH targets AS (SELECT id FROM public.genuine_reports WHERE cleared_at IS NULL AND created_at<=report_cutoff ORDER BY created_at,id LIMIT p_limit FOR UPDATE)
  UPDATE public.genuine_reports r SET shop_text=NULL,location_lat=NULL,location_lng=NULL,reporter_phone=NULL,reporter_name=NULL,cleared_at=clock_timestamp()
    FROM targets WHERE r.id=targets.id;
  GET DIAGNOSTICS r_count=ROW_COUNT;
  WITH targets AS (SELECT business_id,phone_key FROM public.genuine_age_confirmations WHERE confirmed_at<=age_cutoff ORDER BY confirmed_at,business_id,phone_key LIMIT p_limit FOR UPDATE)
  DELETE FROM public.genuine_age_confirmations a USING targets WHERE a.business_id=targets.business_id AND a.phone_key=targets.phone_key;
  GET DIAGNOSTICS a_count=ROW_COUNT;
  done:=NOT EXISTS(SELECT 1 FROM public.genuine_reports WHERE cleared_at IS NULL AND created_at<=report_cutoff)
    AND NOT EXISTS(SELECT 1 FROM public.genuine_age_confirmations WHERE confirmed_at<=age_cutoff);
  UPDATE private.genuine_retention_runs_655 SET reports_cleared=reports_cleared+r_count,ages_expired=ages_expired+a_count,state=CASE WHEN done THEN 'complete' ELSE 'running' END,
    finished_at=CASE WHEN done THEN clock_timestamp() END WHERE day=current_day RETURNING * INTO run;
 EXCEPTION WHEN OTHERS THEN
  GET STACKED DIAGNOSTICS code=RETURNED_SQLSTATE;
  UPDATE private.genuine_retention_runs_655 SET state='failed',error_code=code,finished_at=clock_timestamp() WHERE day=current_day RETURNING * INTO run;
 END;
 RETURN to_jsonb(run);
END; $$;

-- A parsed dependency prevents M649 rollback while this authority exists.
CREATE FUNCTION private.genuine_dashboard_dependency_655() RETURNS boolean LANGUAGE sql SECURITY INVOKER SET search_path=''
BEGIN ATOMIC SELECT EXISTS(SELECT 1 FROM private.genuine_rollout_state_649 WHERE singleton) AND public.svc_genuine_report_status_654(NULL::uuid,NULL::uuid,NULL::text) IS NOT NULL; END;

-- Explicit scoped service invoker/definer pairs.
CREATE FUNCTION public.svc_genuine_dashboard_counts_655(p_business_id uuid,p_actor uuid,p_line_id uuid) RETURNS jsonb LANGUAGE sql SECURITY INVOKER SET search_path='' AS $$ SELECT private.genuine_dashboard_counts_655(p_business_id,p_actor,p_line_id) $$;
ALTER FUNCTION private.genuine_dashboard_counts_655(uuid,uuid,uuid) OWNER TO postgres;
REVOKE ALL ON FUNCTION private.genuine_dashboard_counts_655(uuid,uuid,uuid) FROM PUBLIC,anon,authenticated,service_role;
GRANT EXECUTE ON FUNCTION private.genuine_dashboard_counts_655(uuid,uuid,uuid) TO service_role;
ALTER FUNCTION public.svc_genuine_dashboard_counts_655(uuid,uuid,uuid) OWNER TO postgres;
REVOKE ALL ON FUNCTION public.svc_genuine_dashboard_counts_655(uuid,uuid,uuid) FROM PUBLIC,anon,authenticated,service_role;
GRANT EXECUTE ON FUNCTION public.svc_genuine_dashboard_counts_655(uuid,uuid,uuid) TO service_role;
CREATE FUNCTION public.svc_genuine_dashboard_flags_655(p_business_id uuid,p_actor uuid,p_after_at timestamptz,p_after_id uuid,p_limit integer) RETURNS jsonb LANGUAGE sql SECURITY INVOKER SET search_path='' AS $$ SELECT private.genuine_dashboard_flags_655(p_business_id,p_actor,p_after_at,p_after_id,p_limit) $$;
ALTER FUNCTION private.genuine_dashboard_flags_655(uuid,uuid,timestamptz,uuid,integer) OWNER TO postgres;
REVOKE ALL ON FUNCTION private.genuine_dashboard_flags_655(uuid,uuid,timestamptz,uuid,integer) FROM PUBLIC,anon,authenticated,service_role;
GRANT EXECUTE ON FUNCTION private.genuine_dashboard_flags_655(uuid,uuid,timestamptz,uuid,integer) TO service_role;
ALTER FUNCTION public.svc_genuine_dashboard_flags_655(uuid,uuid,timestamptz,uuid,integer) OWNER TO postgres;
REVOKE ALL ON FUNCTION public.svc_genuine_dashboard_flags_655(uuid,uuid,timestamptz,uuid,integer) FROM PUBLIC,anon,authenticated,service_role;
GRANT EXECUTE ON FUNCTION public.svc_genuine_dashboard_flags_655(uuid,uuid,timestamptz,uuid,integer) TO service_role;
CREATE FUNCTION public.svc_genuine_dashboard_reports_655(p_business_id uuid,p_actor uuid,p_after_at timestamptz,p_after_id uuid,p_limit integer) RETURNS jsonb LANGUAGE sql SECURITY INVOKER SET search_path='' AS $$ SELECT private.genuine_dashboard_reports_655(p_business_id,p_actor,p_after_at,p_after_id,p_limit) $$;
ALTER FUNCTION private.genuine_dashboard_reports_655(uuid,uuid,timestamptz,uuid,integer) OWNER TO postgres;
REVOKE ALL ON FUNCTION private.genuine_dashboard_reports_655(uuid,uuid,timestamptz,uuid,integer) FROM PUBLIC,anon,authenticated,service_role;
GRANT EXECUTE ON FUNCTION private.genuine_dashboard_reports_655(uuid,uuid,timestamptz,uuid,integer) TO service_role;
ALTER FUNCTION public.svc_genuine_dashboard_reports_655(uuid,uuid,timestamptz,uuid,integer) OWNER TO postgres;
REVOKE ALL ON FUNCTION public.svc_genuine_dashboard_reports_655(uuid,uuid,timestamptz,uuid,integer) FROM PUBLIC,anon,authenticated,service_role;
GRANT EXECUTE ON FUNCTION public.svc_genuine_dashboard_reports_655(uuid,uuid,timestamptz,uuid,integer) TO service_role;
CREATE FUNCTION public.svc_genuine_contact_655(p_business_id uuid,p_actor uuid,p_report_id uuid) RETURNS jsonb LANGUAGE sql SECURITY INVOKER SET search_path='' AS $$ SELECT private.genuine_dashboard_contact_655(p_business_id,p_actor,p_report_id) $$;
ALTER FUNCTION private.genuine_dashboard_contact_655(uuid,uuid,uuid) OWNER TO postgres;
REVOKE ALL ON FUNCTION private.genuine_dashboard_contact_655(uuid,uuid,uuid) FROM PUBLIC,anon,authenticated,service_role;
GRANT EXECUTE ON FUNCTION private.genuine_dashboard_contact_655(uuid,uuid,uuid) TO service_role;
ALTER FUNCTION public.svc_genuine_contact_655(uuid,uuid,uuid) OWNER TO postgres;
REVOKE ALL ON FUNCTION public.svc_genuine_contact_655(uuid,uuid,uuid) FROM PUBLIC,anon,authenticated,service_role;
GRANT EXECUTE ON FUNCTION public.svc_genuine_contact_655(uuid,uuid,uuid) TO service_role;
CREATE FUNCTION public.svc_genuine_flag_action_655(p_business_id uuid,p_actor uuid,p_item_id uuid,p_expected timestamptz,p_action text) RETURNS boolean LANGUAGE sql SECURITY INVOKER SET search_path='' AS $$ SELECT private.genuine_dashboard_flag_action_655(p_business_id,p_actor,p_item_id,p_expected,p_action) $$;
ALTER FUNCTION private.genuine_dashboard_flag_action_655(uuid,uuid,uuid,timestamptz,text) OWNER TO postgres;
REVOKE ALL ON FUNCTION private.genuine_dashboard_flag_action_655(uuid,uuid,uuid,timestamptz,text) FROM PUBLIC,anon,authenticated,service_role;
GRANT EXECUTE ON FUNCTION private.genuine_dashboard_flag_action_655(uuid,uuid,uuid,timestamptz,text) TO service_role;
ALTER FUNCTION public.svc_genuine_flag_action_655(uuid,uuid,uuid,timestamptz,text) OWNER TO postgres;
REVOKE ALL ON FUNCTION public.svc_genuine_flag_action_655(uuid,uuid,uuid,timestamptz,text) FROM PUBLIC,anon,authenticated,service_role;
GRANT EXECUTE ON FUNCTION public.svc_genuine_flag_action_655(uuid,uuid,uuid,timestamptz,text) TO service_role;
CREATE FUNCTION public.svc_genuine_data_export_655(p_business_id uuid,p_actor uuid,p_kind text,p_after_at timestamptz,p_after_id uuid,p_limit integer) RETURNS jsonb LANGUAGE sql SECURITY INVOKER SET search_path='' AS $$ SELECT private.genuine_dashboard_data_export_655(p_business_id,p_actor,p_kind,p_after_at,p_after_id,p_limit) $$;
ALTER FUNCTION private.genuine_dashboard_data_export_655(uuid,uuid,text,timestamptz,uuid,integer) OWNER TO postgres;
REVOKE ALL ON FUNCTION private.genuine_dashboard_data_export_655(uuid,uuid,text,timestamptz,uuid,integer) FROM PUBLIC,anon,authenticated,service_role;
GRANT EXECUTE ON FUNCTION private.genuine_dashboard_data_export_655(uuid,uuid,text,timestamptz,uuid,integer) TO service_role;
ALTER FUNCTION public.svc_genuine_data_export_655(uuid,uuid,text,timestamptz,uuid,integer) OWNER TO postgres;
REVOKE ALL ON FUNCTION public.svc_genuine_data_export_655(uuid,uuid,text,timestamptz,uuid,integer) FROM PUBLIC,anon,authenticated,service_role;
GRANT EXECUTE ON FUNCTION public.svc_genuine_data_export_655(uuid,uuid,text,timestamptz,uuid,integer) TO service_role;
CREATE FUNCTION public.svc_genuine_admin_month_655(p_business_id uuid,p_actor uuid,p_month date) RETURNS jsonb LANGUAGE sql SECURITY INVOKER SET search_path='' AS $$ SELECT private.genuine_dashboard_admin_month_655(p_business_id,p_actor,p_month) $$;
ALTER FUNCTION private.genuine_dashboard_admin_month_655(uuid,uuid,date) OWNER TO postgres;
REVOKE ALL ON FUNCTION private.genuine_dashboard_admin_month_655(uuid,uuid,date) FROM PUBLIC,anon,authenticated,service_role;
GRANT EXECUTE ON FUNCTION private.genuine_dashboard_admin_month_655(uuid,uuid,date) TO service_role;
ALTER FUNCTION public.svc_genuine_admin_month_655(uuid,uuid,date) OWNER TO postgres;
REVOKE ALL ON FUNCTION public.svc_genuine_admin_month_655(uuid,uuid,date) FROM PUBLIC,anon,authenticated,service_role;
GRANT EXECUTE ON FUNCTION public.svc_genuine_admin_month_655(uuid,uuid,date) TO service_role;
CREATE FUNCTION public.svc_genuine_admin_ceiling_655(p_business_id uuid,p_actor uuid,p_per_hour integer) RETURNS jsonb LANGUAGE sql SECURITY INVOKER SET search_path='' AS $$ SELECT private.genuine_dashboard_admin_ceiling_655(p_business_id,p_actor,p_per_hour) $$;
ALTER FUNCTION private.genuine_dashboard_admin_ceiling_655(uuid,uuid,integer) OWNER TO postgres;
REVOKE ALL ON FUNCTION private.genuine_dashboard_admin_ceiling_655(uuid,uuid,integer) FROM PUBLIC,anon,authenticated,service_role;
GRANT EXECUTE ON FUNCTION private.genuine_dashboard_admin_ceiling_655(uuid,uuid,integer) TO service_role;
ALTER FUNCTION public.svc_genuine_admin_ceiling_655(uuid,uuid,integer) OWNER TO postgres;
REVOKE ALL ON FUNCTION public.svc_genuine_admin_ceiling_655(uuid,uuid,integer) FROM PUBLIC,anon,authenticated,service_role;
GRANT EXECUTE ON FUNCTION public.svc_genuine_admin_ceiling_655(uuid,uuid,integer) TO service_role;
CREATE FUNCTION public.svc_genuine_digest_claim_655() RETURNS jsonb LANGUAGE sql SECURITY INVOKER SET search_path='' AS $$ SELECT private.genuine_digest_claim_655() $$;
ALTER FUNCTION private.genuine_digest_claim_655() OWNER TO postgres;
REVOKE ALL ON FUNCTION private.genuine_digest_claim_655() FROM PUBLIC,anon,authenticated,service_role;
GRANT EXECUTE ON FUNCTION private.genuine_digest_claim_655() TO service_role;
ALTER FUNCTION public.svc_genuine_digest_claim_655() OWNER TO postgres;
REVOKE ALL ON FUNCTION public.svc_genuine_digest_claim_655() FROM PUBLIC,anon,authenticated,service_role;
GRANT EXECUTE ON FUNCTION public.svc_genuine_digest_claim_655() TO service_role;
CREATE FUNCTION public.svc_genuine_digest_rows_655(p_job_id uuid,p_lease uuid,p_after_at timestamptz,p_after_id uuid,p_limit integer) RETURNS jsonb LANGUAGE sql SECURITY INVOKER SET search_path='' AS $$ SELECT private.genuine_digest_rows_655(p_job_id,p_lease,p_after_at,p_after_id,p_limit) $$;
ALTER FUNCTION private.genuine_digest_rows_655(uuid,uuid,timestamptz,uuid,integer) OWNER TO postgres;
REVOKE ALL ON FUNCTION private.genuine_digest_rows_655(uuid,uuid,timestamptz,uuid,integer) FROM PUBLIC,anon,authenticated,service_role;
GRANT EXECUTE ON FUNCTION private.genuine_digest_rows_655(uuid,uuid,timestamptz,uuid,integer) TO service_role;
ALTER FUNCTION public.svc_genuine_digest_rows_655(uuid,uuid,timestamptz,uuid,integer) OWNER TO postgres;
REVOKE ALL ON FUNCTION public.svc_genuine_digest_rows_655(uuid,uuid,timestamptz,uuid,integer) FROM PUBLIC,anon,authenticated,service_role;
GRANT EXECUTE ON FUNCTION public.svc_genuine_digest_rows_655(uuid,uuid,timestamptz,uuid,integer) TO service_role;
CREATE FUNCTION public.svc_genuine_digest_dispatch_655(p_job_id uuid,p_lease uuid) RETURNS jsonb LANGUAGE sql SECURITY INVOKER SET search_path='' AS $$ SELECT private.genuine_digest_dispatch_655(p_job_id,p_lease) $$;
ALTER FUNCTION private.genuine_digest_dispatch_655(uuid,uuid) OWNER TO postgres;
REVOKE ALL ON FUNCTION private.genuine_digest_dispatch_655(uuid,uuid) FROM PUBLIC,anon,authenticated,service_role;
GRANT EXECUTE ON FUNCTION private.genuine_digest_dispatch_655(uuid,uuid) TO service_role;
ALTER FUNCTION public.svc_genuine_digest_dispatch_655(uuid,uuid) OWNER TO postgres;
REVOKE ALL ON FUNCTION public.svc_genuine_digest_dispatch_655(uuid,uuid) FROM PUBLIC,anon,authenticated,service_role;
GRANT EXECUTE ON FUNCTION public.svc_genuine_digest_dispatch_655(uuid,uuid) TO service_role;
CREATE FUNCTION public.svc_genuine_digest_finish_655(p_job_id uuid,p_lease uuid,p_outcome text,p_receipt text) RETURNS boolean LANGUAGE sql SECURITY INVOKER SET search_path='' AS $$ SELECT private.genuine_digest_finish_655(p_job_id,p_lease,p_outcome,p_receipt) $$;
ALTER FUNCTION private.genuine_digest_finish_655(uuid,uuid,text,text) OWNER TO postgres;
REVOKE ALL ON FUNCTION private.genuine_digest_finish_655(uuid,uuid,text,text) FROM PUBLIC,anon,authenticated,service_role;
GRANT EXECUTE ON FUNCTION private.genuine_digest_finish_655(uuid,uuid,text,text) TO service_role;
ALTER FUNCTION public.svc_genuine_digest_finish_655(uuid,uuid,text,text) OWNER TO postgres;
REVOKE ALL ON FUNCTION public.svc_genuine_digest_finish_655(uuid,uuid,text,text) FROM PUBLIC,anon,authenticated,service_role;
GRANT EXECUTE ON FUNCTION public.svc_genuine_digest_finish_655(uuid,uuid,text,text) TO service_role;
CREATE FUNCTION public.svc_genuine_retention_step_655(p_limit integer) RETURNS jsonb LANGUAGE sql SECURITY INVOKER SET search_path='' AS $$ SELECT private.genuine_retention_step_655(p_limit) $$;
ALTER FUNCTION private.genuine_retention_step_655(integer) OWNER TO postgres;
REVOKE ALL ON FUNCTION private.genuine_retention_step_655(integer) FROM PUBLIC,anon,authenticated,service_role;
GRANT EXECUTE ON FUNCTION private.genuine_retention_step_655(integer) TO service_role;
ALTER FUNCTION public.svc_genuine_retention_step_655(integer) OWNER TO postgres;
REVOKE ALL ON FUNCTION public.svc_genuine_retention_step_655(integer) FROM PUBLIC,anon,authenticated,service_role;
GRANT EXECUTE ON FUNCTION public.svc_genuine_retention_step_655(integer) TO service_role;
ALTER FUNCTION private.genuine_dashboard_access_655(uuid,uuid,boolean) OWNER TO postgres;
REVOKE ALL ON FUNCTION private.genuine_dashboard_access_655(uuid,uuid,boolean) FROM PUBLIC,anon,authenticated,service_role;
ALTER FUNCTION private.genuine_dashboard_admin_655(uuid) OWNER TO postgres;
REVOKE ALL ON FUNCTION private.genuine_dashboard_admin_655(uuid) FROM PUBLIC,anon,authenticated,service_role;
ALTER FUNCTION private.genuine_capture_flag_655() OWNER TO postgres;
REVOKE ALL ON FUNCTION private.genuine_capture_flag_655() FROM PUBLIC,anon,authenticated,service_role;
ALTER FUNCTION private.genuine_digest_clock_655(text,timestamptz) OWNER TO postgres;
REVOKE ALL ON FUNCTION private.genuine_digest_clock_655(text,timestamptz) FROM PUBLIC,anon,authenticated,service_role;
ALTER FUNCTION private.genuine_digest_eligible_655(uuid,uuid) OWNER TO postgres;
REVOKE ALL ON FUNCTION private.genuine_digest_eligible_655(uuid,uuid) FROM PUBLIC,anon,authenticated,service_role;
ALTER FUNCTION private.genuine_dashboard_dependency_655() OWNER TO postgres;
REVOKE ALL ON FUNCTION private.genuine_dashboard_dependency_655() FROM PUBLIC,anon,authenticated,service_role;
COMMIT;
