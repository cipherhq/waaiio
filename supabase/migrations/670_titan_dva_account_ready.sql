-- M670: inert, service-only account-ready notice authority. The original
-- provider-create claim, consent, merchant and verified contact remain the
-- authorities; this migration neither enables DVA nor sends a message.
BEGIN;
SET LOCAL lock_timeout = '5s';

CREATE TABLE private.dva_ready_notices_670 (
  account_id uuid PRIMARY KEY REFERENCES public.customer_virtual_accounts(id),
  business_id uuid NOT NULL,
  customer_id uuid NOT NULL,
  consent_id uuid NOT NULL,
  FOREIGN KEY (consent_id,business_id,customer_id)
    REFERENCES public.dva_consents(id,business_id,customer_id),
  requested_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  next_check_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  last_polled_at timestamptz,
  recovery_deadline timestamptz NOT NULL,
  attempt_count smallint NOT NULL DEFAULT 0 CHECK (attempt_count BETWEEN 0 AND 12),
  terminal_reason text CHECK (terminal_reason IN ('review','recovery_exhausted','claim_expired')),
  state text NOT NULL DEFAULT 'pending' CHECK (state IN ('pending','claimed','dispatched','sent','indeterminate','manual')),
  prompt_token uuid,
  prompt_until timestamptz,
  claim_token uuid,
  claim_until timestamptz,
  channel_id uuid REFERENCES public.whatsapp_channels(id),
  waba_id text,
  phone_number_id text,
  dispatched_at timestamptz,
  provider_message_id text,
  CHECK ((prompt_token IS NULL) = (prompt_until IS NULL)),
  CHECK ((claim_token IS NULL) = (claim_until IS NULL)),
  CHECK ((state IN ('pending','manual')) = (claim_token IS NULL)),
  CHECK ((state='manual') = (terminal_reason IS NOT NULL)),
  CHECK ((state IN ('dispatched','sent','indeterminate')) = (dispatched_at IS NOT NULL)),
  CHECK ((state='sent') = (provider_message_id IS NOT NULL)),
  CHECK (provider_message_id IS NULL OR
    (length(provider_message_id) BETWEEN 1 AND 500 AND provider_message_id !~ '[[:cntrl:]]')),
  CHECK (state IN ('pending','manual') OR (channel_id IS NOT NULL AND waba_id IS NOT NULL AND phone_number_id IS NOT NULL))
);
CREATE INDEX dva_ready_notice_due_670 ON private.dva_ready_notices_670(next_check_at,account_id)
  WHERE state IN ('pending','claimed');
ALTER TABLE private.dva_ready_notices_670 OWNER TO postgres;
ALTER TABLE private.dva_ready_notices_670 ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON TABLE private.dva_ready_notices_670 FROM PUBLIC,anon,authenticated,service_role;

-- Lock order is the M658/M665 order: rollout, test authority, business,
-- current sender, account, then notice intent. Do not hold these locks across
-- provider requests. All facts must still agree at the dispatch barrier.
CREATE FUNCTION private.dva_ready_context_670(p_account_id uuid,p_business_id uuid,p_customer_id uuid,p_phone text,
 p_integration_id bigint,p_channel_id uuid,p_waba_id text,p_phone_number_id text)
RETURNS jsonb LANGUAGE plpgsql SECURITY INVOKER SET search_path='' AS $$
DECLARE r private.dva_rollout_657%ROWTYPE; c private.dva_test_authority_664%ROWTYPE;
 b public.businesses%ROWTYPE; w public.whatsapp_channels%ROWTYPE;
 a public.customer_virtual_accounts%ROWTYPE; v_phone text;
BEGIN
 SELECT * INTO r FROM private.dva_rollout_657 WHERE singleton FOR UPDATE;
 IF NOT FOUND OR NOT r.enabled OR NOT r.provider_certified OR r.provider_domain IS DISTINCT FROM 'test'
   OR r.provider_integration_id IS DISTINCT FROM p_integration_id THEN RETURN NULL; END IF;
 SELECT * INTO c FROM private.dva_test_authority_664 WHERE singleton FOR SHARE;
 IF NOT FOUND OR c.business_id IS DISTINCT FROM p_business_id OR c.integration_id IS DISTINCT FROM p_integration_id
   OR c.provider_evidence_sha256 IS NULL OR c.acceptance_sha256 IS NULL THEN RETURN NULL; END IF;
 IF NOT private.dva_eligible_657(p_business_id,p_customer_id) THEN RETURN NULL; END IF;
 SELECT * INTO b FROM public.businesses WHERE id=p_business_id FOR SHARE;
 IF NOT FOUND THEN RETURN NULL; END IF;
 SELECT * INTO w FROM public.whatsapp_channels WHERE id=p_channel_id FOR SHARE;
 IF NOT FOUND OR NOT w.is_active OR w.connection_status IS DISTINCT FROM 'active'
   OR w.provider IS DISTINCT FROM 'meta_cloud' OR w.waba_id IS DISTINCT FROM p_waba_id
   OR w.phone_number_id IS DISTINCT FROM p_phone_number_id OR COALESCE(w.waba_id,'') !~ '^[1-9][0-9]*$'
   OR COALESCE(w.phone_number_id,'') !~ '^[1-9][0-9]*$'
   OR (COALESCE(b.assigned_channel_id,b.whatsapp_channel_id) IS DISTINCT FROM w.id
       AND NOT (COALESCE(b.assigned_channel_id,b.whatsapp_channel_id) IS NULL
         AND w.channel_type='dedicated' AND w.business_id=b.id))
   OR NOT ((w.channel_type='shared' AND w.business_id IS NULL)
       OR (w.channel_type='dedicated' AND w.business_id=b.id))
   OR (w.channel_type='dedicated' AND w.connection_method='embedded_signup'
       AND (NULLIF(btrim(w.meta_access_token),'') IS NULL
         OR (w.meta_token_expires_at IS NOT NULL AND w.meta_token_expires_at<=clock_timestamp())))
 THEN RETURN NULL; END IF;
 SELECT * INTO a FROM public.customer_virtual_accounts
  WHERE id=p_account_id AND business_id=p_business_id AND customer_id=p_customer_id FOR UPDATE;
 IF NOT FOUND OR a.status NOT IN ('pending','active') OR a.provider_domain IS DISTINCT FROM 'test'
   OR a.provider_integration_id IS DISTINCT FROM p_integration_id OR a.provider_create_started_at IS NULL
   OR a.paystack_customer_code IS NULL OR NOT EXISTS (
     SELECT 1 FROM private.virtual_account_seed_snapshots s WHERE s.account_id=a.id AND s.verified_phone=p_phone)
   OR NOT EXISTS (SELECT 1 FROM public.dva_consents x WHERE x.id=a.consent_id
      AND x.business_id=a.business_id AND x.customer_id=a.customer_id AND x.phone=p_phone AND x.action='agree')
   OR EXISTS (SELECT 1 FROM public.dva_consents x WHERE x.business_id=a.business_id AND x.customer_id=a.customer_id AND x.action='withdraw')
 THEN RETURN NULL; END IF;
 -- Hold the same authenticated identity rows through the barrier; the auth
 -- user precedes its public profile (normal account/phone writer order).
 PERFORM 1 FROM auth.users WHERE id=p_customer_id FOR SHARE;
 IF NOT FOUND THEN RETURN NULL; END IF;
 PERFORM 1 FROM public.profiles WHERE id=p_customer_id FOR SHARE;
 IF NOT FOUND OR NOT private.dva_phone_matches_657(p_customer_id,p_phone) THEN RETURN NULL; END IF;
 v_phone:=ltrim(p_phone,'+');
 -- Mirror the current customer outbound refusal checks (STOP, shop block,
 -- platform suspension). No exception or missing context authorizes a send.
 IF EXISTS (SELECT 1 FROM public.messaging_opt_outs o WHERE o.phone IN (v_phone,p_phone)
      AND (o.business_id=b.id OR o.business_id IS NULL) AND o.channel='whatsapp' AND o.resubscribed_at IS NULL)
   OR EXISTS (SELECT 1 FROM public.blocked_phones x WHERE x.business_id=b.id AND x.phone IN (v_phone,p_phone))
   OR EXISTS (SELECT 1 FROM public.customer_suspensions x WHERE x.phone=v_phone)
   OR (jsonb_typeof(b.metadata->'blocked_phones')='array' AND
        ((b.metadata->'blocked_phones') ? v_phone OR (b.metadata->'blocked_phones') ? p_phone))
 THEN RETURN NULL; END IF;
 RETURN jsonb_build_object('status',a.status,'consent_id',a.consent_id,'shop',b.name,
   'recovery_deadline',a.provider_create_started_at+interval '2 hours');
END; $$;

-- Admit the pending promise (first call) and recheck it just before the chat
-- reply (second call with the prompt token). While its short lease is live,
-- recovery cannot send a competing readiness notice.
CREATE FUNCTION private.dva_ready_prompt_670(p_account_id uuid,p_business_id uuid,p_customer_id uuid,p_phone text,
 p_integration_id bigint,p_channel_id uuid,p_waba_id text,p_phone_number_id text,p_prompt_token uuid)
RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path='' AS $$
DECLARE x jsonb; n private.dva_ready_notices_670%ROWTYPE; token uuid; now_at timestamptz;
BEGIN
 x:=private.dva_ready_context_670(p_account_id,p_business_id,p_customer_id,p_phone,p_integration_id,p_channel_id,p_waba_id,p_phone_number_id);
 IF x IS NULL THEN RETURN jsonb_build_object('status','unavailable'); END IF;
 SELECT * INTO n FROM private.dva_ready_notices_670 WHERE account_id=p_account_id FOR UPDATE;
 IF FOUND AND (n.business_id IS DISTINCT FROM p_business_id OR n.customer_id IS DISTINCT FROM p_customer_id
    OR n.consent_id IS DISTINCT FROM (x->>'consent_id')::uuid) THEN RETURN jsonb_build_object('status','unavailable'); END IF;
 now_at:=clock_timestamp();
 -- An active account with an attempted notice takes precedence over a stale
 -- prompt token, so a competing reply cannot incorrectly report pending.
 IF x->>'status'='active' AND n.state IN ('dispatched','sent','indeterminate')
 THEN RETURN jsonb_build_object('status','notice'); END IF;
 IF p_prompt_token IS NOT NULL AND (n.prompt_token IS DISTINCT FROM p_prompt_token OR n.prompt_until IS NULL OR n.prompt_until<=now_at)
 THEN RETURN jsonb_build_object('status','unavailable'); END IF;
 IF x->>'status'='active' THEN
   IF n.account_id IS NULL OR n.state='manual' OR n.recovery_deadline<=now_at
   THEN RETURN jsonb_build_object('status','active'); END IF;
   -- Claim the inline response before the async barrier. Only its later
   -- dispatch authorization crosses the no-retry boundary.
   token:=gen_random_uuid();
   UPDATE private.dva_ready_notices_670 SET state='claimed',prompt_token=NULL,prompt_until=NULL,
     claim_token=token,claim_until=now_at+interval '90 seconds',channel_id=p_channel_id,waba_id=p_waba_id,
     phone_number_id=p_phone_number_id WHERE account_id=p_account_id;
   RETURN jsonb_build_object('status','inline','token',token);
 END IF;
 IF (x->>'recovery_deadline')::timestamptz<=now_at OR
  (n.account_id IS NOT NULL AND (n.recovery_deadline<=now_at OR n.attempt_count>=12))
 THEN RETURN jsonb_build_object('status','unavailable'); END IF;
 IF p_prompt_token IS NOT NULL THEN
   IF n.state='pending' AND n.prompt_token=p_prompt_token AND n.prompt_until>now_at
   THEN RETURN jsonb_build_object('status','pending','token',p_prompt_token); END IF;
   RETURN jsonb_build_object('status','unavailable');
 END IF;
 IF n.account_id IS NOT NULL AND (n.state<>'pending' OR n.prompt_until>now_at)
 THEN RETURN jsonb_build_object('status','unavailable'); END IF;
 token:=gen_random_uuid();
 INSERT INTO private.dva_ready_notices_670(account_id,business_id,customer_id,consent_id,recovery_deadline,prompt_token,prompt_until)
 VALUES(p_account_id,p_business_id,p_customer_id,(x->>'consent_id')::uuid,(x->>'recovery_deadline')::timestamptz,token,now_at+interval '30 seconds')
 ON CONFLICT(account_id) DO UPDATE SET prompt_token=EXCLUDED.prompt_token,prompt_until=EXCLUDED.prompt_until;
 RETURN jsonb_build_object('status','pending','token',token);
END; $$;

CREATE FUNCTION private.dva_ready_prompt_done_670(p_account_id uuid,p_token uuid)
RETURNS boolean LANGUAGE plpgsql SECURITY DEFINER SET search_path='' AS $$
BEGIN
 UPDATE private.dva_ready_notices_670 SET prompt_token=NULL,prompt_until=NULL
   WHERE account_id=p_account_id AND prompt_token=p_token AND state='pending';
 RETURN FOUND;
END; $$;

-- Bounded candidates contain only the original verified contact and account
-- scope needed for read-only reconciliation, not bank/account or provider data.
CREATE FUNCTION private.dva_ready_candidates_670(p_integration_id bigint,p_limit integer)
RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path='' AS $$
DECLARE result jsonb;
BEGIN
 IF NOT EXISTS(SELECT 1 FROM private.dva_rollout_657 r JOIN private.dva_test_authority_664 c ON c.singleton
   WHERE r.singleton AND r.enabled AND r.provider_certified AND r.provider_domain='test'
   AND r.provider_integration_id=p_integration_id AND c.integration_id=p_integration_id
   AND c.provider_evidence_sha256 IS NOT NULL AND c.acceptance_sha256 IS NOT NULL)
 THEN RETURN '[]'::jsonb; END IF;
 -- Resolve bounded stale leases without ever making a provider request.
 WITH stale AS (
   SELECT n.account_id FROM private.dva_ready_notices_670 n
   JOIN private.dva_test_authority_664 t ON t.singleton AND t.business_id=n.business_id
   WHERE (n.state='dispatched' AND n.claim_until<=clock_timestamp())
     OR (n.state IN ('pending','claimed') AND (n.recovery_deadline<=clock_timestamp() OR n.attempt_count>=12)
       AND (n.prompt_until IS NULL OR n.prompt_until<=clock_timestamp())
       AND (n.claim_until IS NULL OR n.claim_until<=clock_timestamp()))
   ORDER BY n.account_id LIMIT 20 FOR UPDATE OF n SKIP LOCKED
 ) UPDATE private.dva_ready_notices_670 n SET
   state=CASE WHEN n.state='dispatched' THEN 'indeterminate' ELSE 'manual' END,
   terminal_reason=CASE WHEN n.state='dispatched' THEN NULL WHEN n.attempt_count>=12 THEN 'recovery_exhausted' ELSE 'claim_expired' END,
   claim_token=CASE WHEN n.state='dispatched' THEN n.claim_token ELSE NULL END,
   claim_until=CASE WHEN n.state='dispatched' THEN n.claim_until ELSE NULL END,
   prompt_token=NULL,prompt_until=NULL
 FROM stale WHERE n.account_id=stale.account_id;
 WITH due AS (
   SELECT n.account_id,n.business_id,n.customer_id,c.phone
   FROM private.dva_ready_notices_670 n JOIN public.customer_virtual_accounts a ON a.id=n.account_id
    AND a.business_id=n.business_id AND a.customer_id=n.customer_id AND a.consent_id=n.consent_id
   JOIN public.dva_consents c ON c.id=n.consent_id
   JOIN private.dva_test_authority_664 t ON t.singleton AND t.business_id=n.business_id
   WHERE a.status IN ('active','pending') AND a.provider_domain='test' AND a.provider_integration_id=p_integration_id
    AND a.provider_create_started_at IS NOT NULL AND a.paystack_customer_code IS NOT NULL
    AND n.state IN ('pending','claimed') AND n.next_check_at<=clock_timestamp()
    AND n.recovery_deadline>clock_timestamp() AND n.attempt_count<12
    AND (n.prompt_until IS NULL OR n.prompt_until<=clock_timestamp())
    AND (n.claim_until IS NULL OR n.claim_until<=clock_timestamp())
   ORDER BY n.last_polled_at NULLS FIRST,n.next_check_at,n.account_id
   LIMIT greatest(1,least(coalesce(p_limit,10),20)) FOR UPDATE OF n SKIP LOCKED
 ), polled AS (
   UPDATE private.dva_ready_notices_670 n SET last_polled_at=clock_timestamp()
   FROM due WHERE n.account_id=due.account_id
   RETURNING n.account_id,n.business_id,n.customer_id,due.phone
 )
 SELECT COALESCE(jsonb_agg(jsonb_build_object('account_id',account_id,'business_id',business_id,
   'customer_id',customer_id,'phone',phone)), '[]'::jsonb) INTO result FROM polled;
 RETURN result;
END; $$;

CREATE FUNCTION private.dva_ready_claim_670(p_account_id uuid,p_business_id uuid,p_customer_id uuid,p_phone text,
 p_integration_id bigint,p_channel_id uuid,p_waba_id text,p_phone_number_id text)
RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path='' AS $$
DECLARE x jsonb; token uuid:=gen_random_uuid(); now_at timestamptz;
BEGIN
 x:=private.dva_ready_context_670(p_account_id,p_business_id,p_customer_id,p_phone,p_integration_id,p_channel_id,p_waba_id,p_phone_number_id);
 IF x IS NULL THEN RETURN jsonb_build_object('status','unavailable'); END IF;
 now_at:=clock_timestamp();
 UPDATE private.dva_ready_notices_670 SET state='claimed',claim_token=token,claim_until=now_at+interval '90 seconds',
  prompt_token=NULL,prompt_until=NULL,channel_id=p_channel_id,waba_id=p_waba_id,phone_number_id=p_phone_number_id,
  attempt_count=attempt_count+1
 WHERE account_id=p_account_id AND business_id=p_business_id AND customer_id=p_customer_id
   AND consent_id=(x->>'consent_id')::uuid AND state IN ('pending','claimed') AND next_check_at<=now_at
   AND recovery_deadline>now_at AND attempt_count<12
   AND (prompt_until IS NULL OR prompt_until<=now_at) AND (claim_until IS NULL OR claim_until<=now_at);
 IF NOT FOUND THEN RETURN jsonb_build_object('status','unavailable'); END IF;
 RETURN jsonb_build_object('status','claimed','token',token,'account_status',x->>'status');
END; $$;

CREATE FUNCTION private.dva_ready_dispatch_670(p_account_id uuid,p_business_id uuid,p_customer_id uuid,p_phone text,
 p_integration_id bigint,p_channel_id uuid,p_waba_id text,p_phone_number_id text,p_token uuid)
RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path='' AS $$
DECLARE x jsonb; now_at timestamptz;
BEGIN
 x:=private.dva_ready_context_670(p_account_id,p_business_id,p_customer_id,p_phone,p_integration_id,p_channel_id,p_waba_id,p_phone_number_id);
 IF x IS NULL OR x->>'status' IS DISTINCT FROM 'active' THEN RETURN jsonb_build_object('status','unavailable'); END IF;
 now_at:=clock_timestamp();
 UPDATE private.dva_ready_notices_670 SET state='dispatched',dispatched_at=now_at
 WHERE account_id=p_account_id AND business_id=p_business_id AND customer_id=p_customer_id
   AND consent_id=(x->>'consent_id')::uuid AND state='claimed' AND claim_token=p_token AND claim_until>clock_timestamp()
   AND recovery_deadline>clock_timestamp()
   AND channel_id=p_channel_id AND waba_id=p_waba_id AND phone_number_id=p_phone_number_id;
 IF NOT FOUND THEN RETURN jsonb_build_object('status','unavailable'); END IF;
 RETURN jsonb_build_object('status','authorized','shop',x->>'shop');
END; $$;

CREATE FUNCTION private.dva_ready_finish_670(p_account_id uuid,p_token uuid,p_outcome text,p_message_id text)
RETURNS boolean LANGUAGE plpgsql SECURITY DEFINER SET search_path='' AS $$
BEGIN
 IF p_outcome IN ('pending','review') AND p_message_id IS NULL THEN
   UPDATE private.dva_ready_notices_670 SET
     state=CASE WHEN p_outcome='review' OR attempt_count>=12 OR recovery_deadline<=clock_timestamp() THEN 'manual' ELSE 'pending' END,
     terminal_reason=CASE WHEN p_outcome='review' THEN 'review' WHEN attempt_count>=12 THEN 'recovery_exhausted'
       WHEN recovery_deadline<=clock_timestamp() THEN 'claim_expired' ELSE NULL END,
     claim_token=NULL,claim_until=NULL,
     channel_id=NULL,waba_id=NULL,phone_number_id=NULL,next_check_at=clock_timestamp()+interval '5 minutes'
   WHERE account_id=p_account_id AND claim_token=p_token AND state='claimed';
   RETURN FOUND;
 END IF;
 IF p_outcome IS NULL OR p_outcome NOT IN ('sent','indeterminate') OR
    (p_outcome='sent' AND (p_message_id IS NULL OR length(p_message_id) NOT BETWEEN 1 AND 500 OR p_message_id ~ '[[:cntrl:]]'))
    OR (p_outcome='indeterminate' AND p_message_id IS NOT NULL)
 THEN RETURN false; END IF;
 UPDATE private.dva_ready_notices_670 SET state=p_outcome,provider_message_id=p_message_id
   WHERE account_id=p_account_id AND claim_token=p_token AND state='dispatched';
 RETURN FOUND;
END; $$;

-- Public wrappers follow M658 service-only authority.
CREATE FUNCTION public.svc_dva_ready_prompt(p_account_id uuid,p_business_id uuid,p_customer_id uuid,p_phone text,p_integration_id bigint,p_channel_id uuid,p_waba_id text,p_phone_number_id text,p_prompt_token uuid) RETURNS jsonb
LANGUAGE sql SECURITY INVOKER SET search_path='' AS $$ SELECT private.dva_ready_prompt_670(p_account_id,p_business_id,p_customer_id,p_phone,p_integration_id,p_channel_id,p_waba_id,p_phone_number_id,p_prompt_token) $$;
ALTER FUNCTION private.dva_ready_prompt_670(uuid,uuid,uuid,text,bigint,uuid,text,text,uuid) OWNER TO postgres;
REVOKE ALL ON FUNCTION private.dva_ready_prompt_670(uuid,uuid,uuid,text,bigint,uuid,text,text,uuid) FROM PUBLIC,anon,authenticated,service_role;
GRANT EXECUTE ON FUNCTION private.dva_ready_prompt_670(uuid,uuid,uuid,text,bigint,uuid,text,text,uuid) TO service_role;
ALTER FUNCTION public.svc_dva_ready_prompt(uuid,uuid,uuid,text,bigint,uuid,text,text,uuid) OWNER TO postgres;
REVOKE ALL ON FUNCTION public.svc_dva_ready_prompt(uuid,uuid,uuid,text,bigint,uuid,text,text,uuid) FROM PUBLIC,anon,authenticated,service_role;
GRANT EXECUTE ON FUNCTION public.svc_dva_ready_prompt(uuid,uuid,uuid,text,bigint,uuid,text,text,uuid) TO service_role;
CREATE FUNCTION public.svc_dva_ready_prompt_done(p_account_id uuid,p_token uuid) RETURNS boolean
LANGUAGE sql SECURITY INVOKER SET search_path='' AS $$ SELECT private.dva_ready_prompt_done_670(p_account_id,p_token) $$;
ALTER FUNCTION private.dva_ready_prompt_done_670(uuid,uuid) OWNER TO postgres;
REVOKE ALL ON FUNCTION private.dva_ready_prompt_done_670(uuid,uuid) FROM PUBLIC,anon,authenticated,service_role;
GRANT EXECUTE ON FUNCTION private.dva_ready_prompt_done_670(uuid,uuid) TO service_role;
ALTER FUNCTION public.svc_dva_ready_prompt_done(uuid,uuid) OWNER TO postgres;
REVOKE ALL ON FUNCTION public.svc_dva_ready_prompt_done(uuid,uuid) FROM PUBLIC,anon,authenticated,service_role;
GRANT EXECUTE ON FUNCTION public.svc_dva_ready_prompt_done(uuid,uuid) TO service_role;
CREATE FUNCTION public.svc_dva_ready_candidates(p_integration_id bigint,p_limit integer) RETURNS jsonb
LANGUAGE sql SECURITY INVOKER SET search_path='' AS $$ SELECT private.dva_ready_candidates_670(p_integration_id,p_limit) $$;
ALTER FUNCTION private.dva_ready_candidates_670(bigint,integer) OWNER TO postgres;
REVOKE ALL ON FUNCTION private.dva_ready_candidates_670(bigint,integer) FROM PUBLIC,anon,authenticated,service_role;
GRANT EXECUTE ON FUNCTION private.dva_ready_candidates_670(bigint,integer) TO service_role;
ALTER FUNCTION public.svc_dva_ready_candidates(bigint,integer) OWNER TO postgres;
REVOKE ALL ON FUNCTION public.svc_dva_ready_candidates(bigint,integer) FROM PUBLIC,anon,authenticated,service_role;
GRANT EXECUTE ON FUNCTION public.svc_dva_ready_candidates(bigint,integer) TO service_role;
CREATE FUNCTION public.svc_dva_ready_claim(p_account_id uuid,p_business_id uuid,p_customer_id uuid,p_phone text,p_integration_id bigint,p_channel_id uuid,p_waba_id text,p_phone_number_id text) RETURNS jsonb
LANGUAGE sql SECURITY INVOKER SET search_path='' AS $$ SELECT private.dva_ready_claim_670(p_account_id,p_business_id,p_customer_id,p_phone,p_integration_id,p_channel_id,p_waba_id,p_phone_number_id) $$;
ALTER FUNCTION private.dva_ready_claim_670(uuid,uuid,uuid,text,bigint,uuid,text,text) OWNER TO postgres;
REVOKE ALL ON FUNCTION private.dva_ready_claim_670(uuid,uuid,uuid,text,bigint,uuid,text,text) FROM PUBLIC,anon,authenticated,service_role;
GRANT EXECUTE ON FUNCTION private.dva_ready_claim_670(uuid,uuid,uuid,text,bigint,uuid,text,text) TO service_role;
ALTER FUNCTION public.svc_dva_ready_claim(uuid,uuid,uuid,text,bigint,uuid,text,text) OWNER TO postgres;
REVOKE ALL ON FUNCTION public.svc_dva_ready_claim(uuid,uuid,uuid,text,bigint,uuid,text,text) FROM PUBLIC,anon,authenticated,service_role;
GRANT EXECUTE ON FUNCTION public.svc_dva_ready_claim(uuid,uuid,uuid,text,bigint,uuid,text,text) TO service_role;
CREATE FUNCTION public.svc_dva_ready_dispatch(p_account_id uuid,p_business_id uuid,p_customer_id uuid,p_phone text,p_integration_id bigint,p_channel_id uuid,p_waba_id text,p_phone_number_id text,p_token uuid) RETURNS jsonb
LANGUAGE sql SECURITY INVOKER SET search_path='' AS $$ SELECT private.dva_ready_dispatch_670(p_account_id,p_business_id,p_customer_id,p_phone,p_integration_id,p_channel_id,p_waba_id,p_phone_number_id,p_token) $$;
ALTER FUNCTION private.dva_ready_dispatch_670(uuid,uuid,uuid,text,bigint,uuid,text,text,uuid) OWNER TO postgres;
REVOKE ALL ON FUNCTION private.dva_ready_dispatch_670(uuid,uuid,uuid,text,bigint,uuid,text,text,uuid) FROM PUBLIC,anon,authenticated,service_role;
GRANT EXECUTE ON FUNCTION private.dva_ready_dispatch_670(uuid,uuid,uuid,text,bigint,uuid,text,text,uuid) TO service_role;
ALTER FUNCTION public.svc_dva_ready_dispatch(uuid,uuid,uuid,text,bigint,uuid,text,text,uuid) OWNER TO postgres;
REVOKE ALL ON FUNCTION public.svc_dva_ready_dispatch(uuid,uuid,uuid,text,bigint,uuid,text,text,uuid) FROM PUBLIC,anon,authenticated,service_role;
GRANT EXECUTE ON FUNCTION public.svc_dva_ready_dispatch(uuid,uuid,uuid,text,bigint,uuid,text,text,uuid) TO service_role;
CREATE FUNCTION public.svc_dva_ready_finish(p_account_id uuid,p_token uuid,p_outcome text,p_message_id text) RETURNS boolean
LANGUAGE sql SECURITY INVOKER SET search_path='' AS $$ SELECT private.dva_ready_finish_670(p_account_id,p_token,p_outcome,p_message_id) $$;
ALTER FUNCTION private.dva_ready_finish_670(uuid,uuid,text,text) OWNER TO postgres;
REVOKE ALL ON FUNCTION private.dva_ready_finish_670(uuid,uuid,text,text) FROM PUBLIC,anon,authenticated,service_role;
GRANT EXECUTE ON FUNCTION private.dva_ready_finish_670(uuid,uuid,text,text) TO service_role;
ALTER FUNCTION public.svc_dva_ready_finish(uuid,uuid,text,text) OWNER TO postgres;
REVOKE ALL ON FUNCTION public.svc_dva_ready_finish(uuid,uuid,text,text) FROM PUBLIC,anon,authenticated,service_role;
GRANT EXECUTE ON FUNCTION public.svc_dva_ready_finish(uuid,uuid,text,text) TO service_role;
ALTER FUNCTION private.dva_ready_context_670(uuid,uuid,uuid,text,bigint,uuid,text,text) OWNER TO postgres;
REVOKE ALL ON FUNCTION private.dva_ready_context_670(uuid,uuid,uuid,text,bigint,uuid,text,text) FROM PUBLIC,anon,authenticated,service_role;

DO $verify$
DECLARE f record; v_count integer:=0;
BEGIN
 IF NOT EXISTS (SELECT 1 FROM pg_class c JOIN pg_namespace n ON n.oid=c.relnamespace
   WHERE n.nspname='private' AND c.relname='dva_ready_notices_670' AND c.relrowsecurity AND c.relowner='postgres'::regrole)
   OR EXISTS (SELECT 1 FROM unnest(ARRAY['anon','authenticated','service_role']) AS r(role_name)
     WHERE has_table_privilege(r.role_name,'private.dva_ready_notices_670','SELECT,INSERT,UPDATE,DELETE'))
 THEN RAISE EXCEPTION 'M670 notice table authority invalid'; END IF;
 FOR f IN SELECT p.oid,p.prosecdef,p.proowner,p.proconfig,n.nspname,p.proname FROM pg_proc p
   JOIN pg_namespace n ON n.oid=p.pronamespace
   WHERE (n.nspname='public' AND p.proname IN ('svc_dva_ready_prompt','svc_dva_ready_prompt_done','svc_dva_ready_candidates','svc_dva_ready_claim','svc_dva_ready_dispatch','svc_dva_ready_finish'))
     OR (n.nspname='private' AND p.proname IN ('dva_ready_prompt_670','dva_ready_prompt_done_670','dva_ready_candidates_670','dva_ready_claim_670','dva_ready_dispatch_670','dva_ready_finish_670','dva_ready_context_670'))
 LOOP
   v_count:=v_count+1;
   IF f.proowner<>'postgres'::regrole OR f.proconfig IS DISTINCT FROM ARRAY['search_path=""']::text[]
      OR f.prosecdef IS DISTINCT FROM (f.nspname='private' AND f.proname<>'dva_ready_context_670')
      OR has_function_privilege('anon',f.oid,'EXECUTE') OR has_function_privilege('authenticated',f.oid,'EXECUTE')
      OR has_function_privilege('service_role',f.oid,'EXECUTE') IS DISTINCT FROM (f.proname<>'dva_ready_context_670')
   THEN RAISE EXCEPTION 'M670 function authority invalid'; END IF;
 END LOOP;
 IF v_count<>13 THEN RAISE EXCEPTION 'M670 function authority incomplete'; END IF;
END $verify$;
COMMIT;
