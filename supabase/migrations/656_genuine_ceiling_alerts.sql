-- M656 Q18 A: durable per-business/local-hour ceiling alerts for the existing M642 claim.
-- No change to check limits, counters or billing; no provider calls or activation.
BEGIN;
SET LOCAL lock_timeout='5s';
DO $dependency$
DECLARE enabled boolean;
BEGIN
 SELECT s.enabled INTO enabled FROM private.genuine_rollout_state_649 s WHERE singleton FOR UPDATE;
 IF NOT FOUND OR enabled IS DISTINCT FROM false THEN RAISE EXCEPTION 'M656 requires disabled Verify rollout'; END IF;
 IF to_regprocedure('private.genuine_digest_eligible_655(uuid,uuid)') IS NULL THEN RAISE EXCEPTION 'M656 requires M655 dashboard authority'; END IF;
END; $dependency$;
LOCK TABLE public.genuine_business_hours IN SHARE ROW EXCLUSIVE MODE;

CREATE TABLE private.genuine_ceiling_events_656 (
 id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
 business_id uuid NOT NULL REFERENCES public.businesses(id) ON DELETE CASCADE,
 hour_start timestamptz NOT NULL CHECK(isfinite(hour_start)),
 alert_at timestamptz NOT NULL CHECK(isfinite(alert_at)),
 not_found_count integer NOT NULL CHECK(not_found_count>=0),
 alert_id uuid NOT NULL UNIQUE,
 UNIQUE(business_id,hour_start)
);
CREATE TABLE private.genuine_ceiling_outbox_656 (
 id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
 event_id uuid NOT NULL REFERENCES private.genuine_ceiling_events_656(id) ON DELETE CASCADE,
 audience text NOT NULL CHECK(audience IN ('owner','admin')),
 state text NOT NULL DEFAULT 'pending' CHECK(state IN ('pending','claimed','dispatched','sent','failed','skipped')),
 owner_id uuid,
 lease_token uuid,
 lease_until timestamptz,
 dispatched_at timestamptz,
 finished_at timestamptz,
 provider_receipt text CHECK(length(provider_receipt) BETWEEN 1 AND 200 AND btrim(provider_receipt)<>'' AND provider_receipt !~ '[[:cntrl:]]'),
 UNIQUE(event_id,audience),
 CHECK((lease_token IS NULL)=(lease_until IS NULL)),
 CHECK(state NOT IN ('claimed','dispatched','sent','failed') OR lease_token IS NOT NULL),
 CHECK(state<>'pending' OR lease_token IS NULL),
 CHECK(audience='owner' OR owner_id IS NULL),
 CHECK(audience<>'owner' OR state NOT IN ('claimed','dispatched','sent','failed') OR owner_id IS NOT NULL),
 CHECK((state IN ('dispatched','sent','failed'))=(dispatched_at IS NOT NULL)),
 CHECK((state IN ('sent','failed','skipped'))=(finished_at IS NOT NULL)),
 CHECK((state='sent')=(provider_receipt IS NOT NULL))
);
CREATE INDEX genuine_ceiling_events_hour_656 ON private.genuine_ceiling_events_656(hour_start,business_id);
CREATE INDEX genuine_ceiling_outbox_ready_656 ON private.genuine_ceiling_outbox_656(event_id,audience) WHERE state IN ('pending','claimed');
ALTER TABLE private.genuine_ceiling_events_656 OWNER TO postgres;
ALTER TABLE private.genuine_ceiling_outbox_656 OWNER TO postgres;
ALTER TABLE private.genuine_ceiling_events_656 ENABLE ROW LEVEL SECURITY;
ALTER TABLE private.genuine_ceiling_outbox_656 ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON TABLE private.genuine_ceiling_events_656,private.genuine_ceiling_outbox_656 FROM PUBLIC,anon,authenticated,service_role;

-- The invoker context is intentional: M642 runs as postgres, whereas raw
-- service_role changes cannot manufacture or erase the first-hour claim.
CREATE FUNCTION private.genuine_capture_ceiling_656()
RETURNS trigger LANGUAGE plpgsql SECURITY INVOKER SET search_path='' AS $$
DECLARE event_id uuid; alert_id uuid:=gen_random_uuid(); business_name text; business_tz text;
  reached_local text; next_hour_local text; next_hour timestamptz:=NEW.hour_start+interval '1 hour';
BEGIN
 IF TG_OP='INSERT' THEN
   IF NEW.ceiling_alert_at IS NOT NULL THEN RAISE EXCEPTION 'Verify ceiling claim must be a first check transition' USING ERRCODE='42501'; END IF;
   RETURN NEW;
 END IF;
 IF NEW.ceiling_alert_at IS NOT DISTINCT FROM OLD.ceiling_alert_at THEN RETURN NEW; END IF;
 IF current_user<>'postgres' OR OLD.ceiling_alert_at IS NOT NULL OR NEW.ceiling_alert_at IS NULL
   OR NEW.business_id IS DISTINCT FROM OLD.business_id OR NEW.hour_start IS DISTINCT FROM OLD.hour_start
   OR NEW.not_found IS DISTINCT FROM OLD.not_found OR NEW.over_ceiling<>OLD.over_ceiling+1 THEN
   RAISE EXCEPTION 'Verify ceiling claim must be a first check transition' USING ERRCODE='42501';
 END IF;
 -- The canonical M649 check already holds this singleton before the brand/hour; never authorize a new alert while OFF.
 IF NOT private.genuine_rollout_locked_649() OR private.genuine_grant_641(NEW.business_id) IS NULL THEN
   RAISE EXCEPTION 'Verify ceiling claim lacks current rollout authority' USING ERRCODE='42501';
 END IF;
 INSERT INTO private.genuine_ceiling_events_656(business_id,hour_start,alert_at,not_found_count,alert_id)
 VALUES(NEW.business_id,NEW.hour_start,NEW.ceiling_alert_at,NEW.not_found,alert_id)
 ON CONFLICT(business_id,hour_start) DO NOTHING RETURNING id INTO event_id;
 IF event_id IS NULL THEN RETURN NEW; END IF;
 -- M642's locked business supplies the local clock; unknown time zones use UTC as in the check authority.
 SELECT b.name,coalesce(b.timezone,'UTC') INTO business_name,business_tz FROM public.businesses b WHERE b.id=NEW.business_id;
 BEGIN
   reached_local:=to_char(NEW.ceiling_alert_at AT TIME ZONE business_tz,'YYYY-MM-DD HH24:MI:SS')||' ('||business_tz||')';
   next_hour_local:=to_char(next_hour AT TIME ZONE business_tz,'YYYY-MM-DD HH24:MI:SS')||' ('||business_tz||')';
 EXCEPTION WHEN invalid_parameter_value THEN
   business_tz:='UTC';
   reached_local:=to_char(NEW.ceiling_alert_at AT TIME ZONE business_tz,'YYYY-MM-DD HH24:MI:SS')||' (UTC)';
   next_hour_local:=to_char(next_hour AT TIME ZONE business_tz,'YYYY-MM-DD HH24:MI:SS')||' (UTC)';
 END;
 -- Approved Appendix N copy; the same protected dashboard row is visible to owner and platform admins.
 INSERT INTO public.alerts(id,business_id,type,severity,title,message,metadata)
 VALUES(alert_id,NEW.business_id,'genuine_ceiling','warning','Verify hourly limit reached',
   format('Unknown-code checks for %s reached the hourly limit at %s. Further unknown codes get a short reply until %s.',business_name,reached_local,next_hour_local),
   jsonb_build_object('event_id',event_id,'hour_start',NEW.hour_start,'alert_at',NEW.ceiling_alert_at,'next_hour',next_hour,'timezone',business_tz,'not_found_count',NEW.not_found));
 INSERT INTO private.genuine_ceiling_outbox_656(event_id,audience) VALUES(event_id,'owner'),(event_id,'admin');
 RETURN NEW;
END; $$;
CREATE TRIGGER genuine_capture_ceiling_656 AFTER INSERT OR UPDATE OF ceiling_alert_at ON public.genuine_business_hours
 FOR EACH ROW EXECUTE FUNCTION private.genuine_capture_ceiling_656();
-- No historical marker backfill: old hours are not new alerts.

-- Parsed dependency keeps M655's current-owner and email preference gate installed.
CREATE FUNCTION private.genuine_ceiling_owner_email_656(p_business_id uuid,p_owner uuid)
RETURNS text LANGUAGE sql STABLE SECURITY INVOKER SET search_path=''
BEGIN ATOMIC SELECT private.genuine_digest_eligible_655(p_business_id,p_owner); END;

CREATE FUNCTION private.genuine_ceiling_claim_656(p_notifications_enabled boolean)
RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path='' AS $$
DECLARE target record; j private.genuine_ceiling_outbox_656%ROWTYPE; e private.genuine_ceiling_events_656%ROWTYPE;
 now_at timestamptz:=clock_timestamp(); token uuid:=gen_random_uuid();
BEGIN
 IF p_notifications_enabled IS DISTINCT FROM true OR NOT private.genuine_rollout_locked_649() THEN RETURN NULL; END IF;
 -- Singleton -> tenant -> delivery. A competing claim may skip the locked tenant.
 SELECT b.id,b.owner_id,o.id AS job_id INTO target
 FROM private.genuine_ceiling_outbox_656 o JOIN private.genuine_ceiling_events_656 v ON v.id=o.event_id JOIN public.businesses b ON b.id=v.business_id
 WHERE v.hour_start+interval '1 hour'>now_at AND v.alert_at<=now_at
  AND (o.state='pending' OR (o.state='claimed' AND o.lease_until<=now_at))
  AND private.genuine_grant_641(b.id) IS NOT NULL
  AND (o.audience='admin' OR private.genuine_ceiling_owner_email_656(b.id,b.owner_id) IS NOT NULL)
 ORDER BY v.alert_at,o.id LIMIT 1 FOR UPDATE OF b SKIP LOCKED;
 IF NOT FOUND OR private.genuine_grant_641(target.id) IS NULL THEN RETURN NULL; END IF;
 SELECT * INTO j FROM private.genuine_ceiling_outbox_656 WHERE id=target.job_id
  AND (state='pending' OR (state='claimed' AND lease_until<=now_at)) FOR UPDATE;
 IF NOT FOUND THEN RETURN NULL; END IF;
 SELECT * INTO e FROM private.genuine_ceiling_events_656 WHERE id=j.event_id AND business_id=target.id;
 IF NOT FOUND OR e.hour_start+interval '1 hour'<=clock_timestamp() THEN RETURN NULL; END IF;
 IF j.audience='owner' AND private.genuine_ceiling_owner_email_656(target.id,target.owner_id) IS NULL THEN RETURN NULL; END IF;
 UPDATE private.genuine_ceiling_outbox_656 SET state='claimed',owner_id=CASE WHEN j.audience='owner' THEN target.owner_id END,
    lease_token=token,lease_until=least(now_at+interval '5 minutes',e.hour_start+interval '1 hour') WHERE id=j.id RETURNING * INTO j;
 RETURN jsonb_build_object('job_id',j.id,'event_id',e.id,'business_id',e.business_id,'audience',j.audience,
   'hour_start',e.hour_start,'alert_at',e.alert_at,'not_found_count',e.not_found_count,'lease_token',j.lease_token,'lease_until',j.lease_until);
END; $$;

CREATE FUNCTION private.genuine_ceiling_dispatch_656(p_job_id uuid,p_lease uuid,p_notifications_enabled boolean)
RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path='' AS $$
DECLARE j private.genuine_ceiling_outbox_656%ROWTYPE; e private.genuine_ceiling_events_656%ROWTYPE; b public.businesses%ROWTYPE; address text;
BEGIN
 IF p_notifications_enabled IS DISTINCT FROM true OR NOT private.genuine_rollout_locked_649() THEN RETURN NULL; END IF;
 SELECT * INTO j FROM private.genuine_ceiling_outbox_656 WHERE id=p_job_id AND lease_token=p_lease;
 IF NOT FOUND THEN RETURN NULL; END IF;
 SELECT * INTO e FROM private.genuine_ceiling_events_656 WHERE id=j.event_id;
 IF NOT FOUND THEN RETURN NULL; END IF;
 b:=private.genuine_lock_brand_641(e.business_id);
 IF b.id IS NULL OR NOT coalesce((private.genuine_dashboard_access_655(b.id,b.owner_id,false)->>'active_contract')::boolean,false) THEN RETURN NULL; END IF;
 SELECT * INTO j FROM private.genuine_ceiling_outbox_656 WHERE id=p_job_id AND lease_token=p_lease AND state='claimed' AND lease_until>clock_timestamp() FOR UPDATE;
 IF NOT FOUND OR e.hour_start+interval '1 hour'<=clock_timestamp() THEN RETURN NULL; END IF;
 IF j.audience='owner' THEN
   IF j.owner_id IS DISTINCT FROM b.owner_id THEN RETURN NULL; END IF;
   PERFORM id FROM public.profiles WHERE id=j.owner_id FOR SHARE;
   PERFORM id FROM public.whatsapp_config WHERE business_id=e.business_id FOR SHARE;
   address:=private.genuine_ceiling_owner_email_656(e.business_id,j.owner_id);
   IF address IS NULL THEN RETURN NULL; END IF;
 END IF;
 UPDATE private.genuine_ceiling_outbox_656 SET state='dispatched',dispatched_at=clock_timestamp() WHERE id=j.id;
 -- Platform-admin recipient is the established application operational inbox, never a caller-supplied address.
 RETURN jsonb_build_object('job_id',j.id,'event_id',e.id,'business_id',e.business_id,'audience',j.audience,'owner_id',j.owner_id,'email',address,
   'hour_start',e.hour_start,'alert_at',e.alert_at,'not_found_count',e.not_found_count,'idempotency_key','verify-ceiling/'||j.id::text);
END; $$;

CREATE FUNCTION private.genuine_ceiling_finish_656(p_job_id uuid,p_lease uuid,p_outcome text,p_receipt text)
RETURNS boolean LANGUAGE plpgsql SECURITY DEFINER SET search_path='' AS $$
DECLARE j private.genuine_ceiling_outbox_656%ROWTYPE;
BEGIN
 -- Maintenance may record a known provider outcome after pausing Verify.
 PERFORM private.genuine_rollout_locked_649();
 IF p_outcome IS NULL OR p_outcome NOT IN ('sent','failed') OR (p_outcome='sent' AND (p_receipt IS NULL OR length(p_receipt) NOT BETWEEN 1 AND 200 OR btrim(p_receipt)='' OR p_receipt ~ '[[:cntrl:]]'))
   OR (p_outcome='failed' AND p_receipt IS NOT NULL) THEN RETURN false; END IF;
 SELECT * INTO j FROM private.genuine_ceiling_outbox_656 WHERE id=p_job_id AND lease_token=p_lease FOR UPDATE;
 IF NOT FOUND OR j.state NOT IN ('dispatched','sent','failed') THEN RETURN false; END IF;
 IF j.state IN ('sent','failed') THEN RETURN j.state=p_outcome AND j.provider_receipt IS NOT DISTINCT FROM p_receipt; END IF;
 UPDATE private.genuine_ceiling_outbox_656 SET state=p_outcome,provider_receipt=p_receipt,finished_at=clock_timestamp() WHERE id=j.id;
 RETURN true;
END; $$;
CREATE FUNCTION private.genuine_ceiling_cleanup_656(p_limit integer)
RETURNS integer LANGUAGE plpgsql SECURITY DEFINER SET search_path='' AS $$
DECLARE n integer; now_at timestamptz:=clock_timestamp();
BEGIN
 PERFORM private.genuine_rollout_locked_649();
 IF p_limit IS NULL OR p_limit NOT BETWEEN 1 AND 1000 THEN RETURN NULL; END IF;
 -- Never requeue a dispatch of uncertain provider outcome; only expire jobs that never obtained dispatch authority.
 WITH due AS (SELECT o.id FROM private.genuine_ceiling_outbox_656 o JOIN private.genuine_ceiling_events_656 e ON e.id=o.event_id
   WHERE o.state IN ('pending','claimed') AND e.hour_start+interval '1 hour'<=now_at ORDER BY e.hour_start,o.id LIMIT p_limit FOR UPDATE OF o SKIP LOCKED)
 UPDATE private.genuine_ceiling_outbox_656 o SET state='skipped',finished_at=now_at FROM due WHERE o.id=due.id;
 GET DIAGNOSTICS n=ROW_COUNT;
 RETURN n;
END; $$;

-- Explicit scoped private definer/public invoker pairs.
CREATE FUNCTION public.svc_genuine_ceiling_claim_656(p_notifications_enabled boolean) RETURNS jsonb LANGUAGE sql SECURITY INVOKER SET search_path='' AS $$ SELECT private.genuine_ceiling_claim_656(p_notifications_enabled) $$;
ALTER FUNCTION private.genuine_ceiling_claim_656(boolean) OWNER TO postgres;
REVOKE ALL ON FUNCTION private.genuine_ceiling_claim_656(boolean) FROM PUBLIC,anon,authenticated,service_role;
GRANT EXECUTE ON FUNCTION private.genuine_ceiling_claim_656(boolean) TO service_role;
ALTER FUNCTION public.svc_genuine_ceiling_claim_656(boolean) OWNER TO postgres;
REVOKE ALL ON FUNCTION public.svc_genuine_ceiling_claim_656(boolean) FROM PUBLIC,anon,authenticated,service_role;
GRANT EXECUTE ON FUNCTION public.svc_genuine_ceiling_claim_656(boolean) TO service_role;
CREATE FUNCTION public.svc_genuine_ceiling_dispatch_656(p_job_id uuid,p_lease uuid,p_notifications_enabled boolean) RETURNS jsonb LANGUAGE sql SECURITY INVOKER SET search_path='' AS $$ SELECT private.genuine_ceiling_dispatch_656(p_job_id,p_lease,p_notifications_enabled) $$;
ALTER FUNCTION private.genuine_ceiling_dispatch_656(uuid,uuid,boolean) OWNER TO postgres;
REVOKE ALL ON FUNCTION private.genuine_ceiling_dispatch_656(uuid,uuid,boolean) FROM PUBLIC,anon,authenticated,service_role;
GRANT EXECUTE ON FUNCTION private.genuine_ceiling_dispatch_656(uuid,uuid,boolean) TO service_role;
ALTER FUNCTION public.svc_genuine_ceiling_dispatch_656(uuid,uuid,boolean) OWNER TO postgres;
REVOKE ALL ON FUNCTION public.svc_genuine_ceiling_dispatch_656(uuid,uuid,boolean) FROM PUBLIC,anon,authenticated,service_role;
GRANT EXECUTE ON FUNCTION public.svc_genuine_ceiling_dispatch_656(uuid,uuid,boolean) TO service_role;
CREATE FUNCTION public.svc_genuine_ceiling_finish_656(p_job_id uuid,p_lease uuid,p_outcome text,p_receipt text) RETURNS boolean LANGUAGE sql SECURITY INVOKER SET search_path='' AS $$ SELECT private.genuine_ceiling_finish_656(p_job_id,p_lease,p_outcome,p_receipt) $$;
ALTER FUNCTION private.genuine_ceiling_finish_656(uuid,uuid,text,text) OWNER TO postgres;
REVOKE ALL ON FUNCTION private.genuine_ceiling_finish_656(uuid,uuid,text,text) FROM PUBLIC,anon,authenticated,service_role;
GRANT EXECUTE ON FUNCTION private.genuine_ceiling_finish_656(uuid,uuid,text,text) TO service_role;
ALTER FUNCTION public.svc_genuine_ceiling_finish_656(uuid,uuid,text,text) OWNER TO postgres;
REVOKE ALL ON FUNCTION public.svc_genuine_ceiling_finish_656(uuid,uuid,text,text) FROM PUBLIC,anon,authenticated,service_role;
GRANT EXECUTE ON FUNCTION public.svc_genuine_ceiling_finish_656(uuid,uuid,text,text) TO service_role;
CREATE FUNCTION public.svc_genuine_ceiling_cleanup_656(p_limit integer) RETURNS integer LANGUAGE sql SECURITY INVOKER SET search_path='' AS $$ SELECT private.genuine_ceiling_cleanup_656(p_limit) $$;
ALTER FUNCTION private.genuine_ceiling_cleanup_656(integer) OWNER TO postgres;
REVOKE ALL ON FUNCTION private.genuine_ceiling_cleanup_656(integer) FROM PUBLIC,anon,authenticated,service_role;
GRANT EXECUTE ON FUNCTION private.genuine_ceiling_cleanup_656(integer) TO service_role;
ALTER FUNCTION public.svc_genuine_ceiling_cleanup_656(integer) OWNER TO postgres;
REVOKE ALL ON FUNCTION public.svc_genuine_ceiling_cleanup_656(integer) FROM PUBLIC,anon,authenticated,service_role;
GRANT EXECUTE ON FUNCTION public.svc_genuine_ceiling_cleanup_656(integer) TO service_role;
ALTER FUNCTION private.genuine_capture_ceiling_656() OWNER TO postgres;
REVOKE ALL ON FUNCTION private.genuine_capture_ceiling_656() FROM PUBLIC,anon,authenticated,service_role;
ALTER FUNCTION private.genuine_ceiling_owner_email_656(uuid,uuid) OWNER TO postgres;
REVOKE ALL ON FUNCTION private.genuine_ceiling_owner_email_656(uuid,uuid) FROM PUBLIC,anon,authenticated,service_role;
COMMIT;
