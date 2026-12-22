-- M674: fence the customer on-the-way notice at the actual provider boundary.
-- Keep existing claim routes, delivery events, and billing authority intact.
BEGIN;
ALTER TABLE public.delivery_outbox
  ADD COLUMN customer_dispatch_attempt_id uuid,
  ADD COLUMN customer_dispatch_scope_sha256 text,
  ADD CONSTRAINT delivery_outbox_customer_dispatch_pair CHECK (
    (customer_dispatch_attempt_id IS NULL AND customer_dispatch_scope_sha256 IS NULL)
    OR (customer_dispatch_attempt_id IS NOT NULL AND customer_dispatch_scope_sha256 IS NOT NULL
      AND customer_dispatch_scope_sha256 ~ '^[0-9a-f]{64}$'
      AND kind = 'customer_on_the_way' AND done_at IS NOT NULL)
  );

-- The trigger runs with the issuing statement's identity. Ordinary service-role
-- writers cannot create or reset the protected provenance pair.
CREATE FUNCTION private.delivery_customer_dispatch_protect_674()
RETURNS trigger LANGUAGE plpgsql SECURITY INVOKER SET search_path = '' AS $$
BEGIN
  IF TG_OP = 'DELETE' THEN
    IF OLD.customer_dispatch_attempt_id IS NOT NULL THEN RAISE EXCEPTION 'customer dispatch fence is immutable'; END IF;
    RETURN OLD;
  END IF;
  IF TG_OP = 'INSERT' THEN
    IF NEW.customer_dispatch_attempt_id IS NOT NULL OR NEW.customer_dispatch_scope_sha256 IS NOT NULL THEN
      RAISE EXCEPTION 'customer dispatch provenance requires the dispatch authority';
    END IF;
    RETURN NEW;
  END IF;
  IF OLD.customer_dispatch_attempt_id IS NOT NULL THEN
    IF NEW.customer_dispatch_attempt_id IS DISTINCT FROM OLD.customer_dispatch_attempt_id
       OR NEW.customer_dispatch_scope_sha256 IS DISTINCT FROM OLD.customer_dispatch_scope_sha256
       OR NEW.done_at IS DISTINCT FROM OLD.done_at
       OR NEW.id IS DISTINCT FROM OLD.id OR NEW.business_id IS DISTINCT FROM OLD.business_id
       OR NEW.order_id IS DISTINCT FROM OLD.order_id OR NEW.job_id IS DISTINCT FROM OLD.job_id
       OR NEW.kind IS DISTINCT FROM OLD.kind OR NEW.step IS DISTINCT FROM OLD.step
       OR NEW.recipient_phone IS DISTINCT FROM OLD.recipient_phone
       OR NEW.attempts IS DISTINCT FROM OLD.attempts OR NEW.claimed_until IS DISTINCT FROM OLD.claimed_until THEN
      RAISE EXCEPTION 'customer dispatch fence is immutable';
    END IF;
  END IF;
  IF (NEW.customer_dispatch_attempt_id IS DISTINCT FROM OLD.customer_dispatch_attempt_id
      OR NEW.customer_dispatch_scope_sha256 IS DISTINCT FROM OLD.customer_dispatch_scope_sha256
      OR (OLD.customer_dispatch_attempt_id IS NOT NULL AND NEW.last_error IS DISTINCT FROM OLD.last_error))
     AND current_user <> pg_catalog.pg_get_userbyid((SELECT p.proowner FROM pg_catalog.pg_proc p
       WHERE p.oid = 'private.delivery_customer_dispatch_begin_674(jsonb,jsonb,uuid)'::pg_catalog.regprocedure)) THEN
    RAISE EXCEPTION 'customer dispatch provenance requires the dispatch authority';
  END IF;
  RETURN NEW;
END;
$$;

-- One complete claim tuple, including a precise lease, identifies the worker.
-- Unlike attempt count alone, it cannot match a later release/reclaim.
CREATE FUNCTION private.delivery_customer_dispatch_settle_674(p_id bigint, p_business uuid, p_order uuid,
  p_job uuid, p_step text, p_recipient text, p_attempts integer, p_lease timestamptz,
  p_action text, p_note text)
RETURNS boolean LANGUAGE plpgsql SECURITY DEFINER SET search_path = '' AS $$
DECLARE r public.delivery_outbox%ROWTYPE; v_now timestamptz;
BEGIN
  IF p_action IS NULL OR p_action NOT IN ('done','retry','release','exhausted_expired_unfenced')
     OR p_attempts IS NULL OR p_attempts NOT BETWEEN 1 AND 5 OR p_lease IS NULL THEN RETURN false; END IF;
  SELECT * INTO r FROM public.delivery_outbox WHERE id = p_id FOR UPDATE;
  IF NOT FOUND OR r.kind <> 'customer_on_the_way' OR r.done_at IS NOT NULL
     OR r.customer_dispatch_attempt_id IS NOT NULL OR r.customer_dispatch_scope_sha256 IS NOT NULL
     OR r.business_id IS DISTINCT FROM p_business OR r.order_id IS DISTINCT FROM p_order
     OR r.job_id IS DISTINCT FROM p_job OR r.step IS DISTINCT FROM p_step
     OR r.recipient_phone IS DISTINCT FROM p_recipient OR r.attempts IS DISTINCT FROM p_attempts
     OR r.claimed_until IS DISTINCT FROM p_lease THEN RETURN false; END IF;
  v_now := pg_catalog.clock_timestamp();
  IF p_action = 'exhausted_expired_unfenced' THEN
    IF r.attempts <> 5 OR p_lease > v_now THEN RETURN false; END IF;
    UPDATE public.delivery_outbox SET done_at = v_now, last_error = 'dispatch_unproven_exhausted' WHERE id = r.id;
  ELSE
    IF p_lease <= v_now THEN RETURN false; END IF;
    IF p_action = 'release' THEN
      UPDATE public.delivery_outbox SET claimed_until = NULL, attempts = r.attempts - 1 WHERE id = r.id;
    ELSIF p_action = 'retry' THEN
      UPDATE public.delivery_outbox SET claimed_until = NULL, done_at = CASE WHEN r.attempts = 5 THEN v_now END,
        last_error = 'pre_fence:' || pg_catalog.left(COALESCE(p_note,'retry'), 290) WHERE id = r.id;
    ELSE
      UPDATE public.delivery_outbox SET done_at = v_now, last_error = pg_catalog.left(p_note, 300) WHERE id = r.id;
    END IF;
  END IF;
  RETURN true;
END;
$$;
CREATE FUNCTION public.svc_dispatch_customer_on_way_settle_unfenced(p_id bigint, p_business uuid, p_order uuid,
  p_job uuid, p_step text, p_recipient text, p_attempts integer, p_lease timestamptz,
  p_action text, p_note text)
RETURNS boolean LANGUAGE sql SECURITY INVOKER SET search_path = '' AS $$
  SELECT private.delivery_customer_dispatch_settle_674(p_id,p_business,p_order,p_job,p_step,p_recipient,p_attempts,p_lease,p_action,p_note);
$$;
REVOKE ALL ON FUNCTION private.delivery_customer_dispatch_settle_674(bigint,uuid,uuid,uuid,text,text,integer,timestamptz,text,text),
  public.svc_dispatch_customer_on_way_settle_unfenced(bigint,uuid,uuid,uuid,text,text,integer,timestamptz,text,text)
  FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION private.delivery_customer_dispatch_settle_674(bigint,uuid,uuid,uuid,text,text,integer,timestamptz,text,text),
  public.svc_dispatch_customer_on_way_settle_unfenced(bigint,uuid,uuid,uuid,text,text,integer,timestamptz,text,text) TO service_role;

-- Hash only the validated operation scope and durable attempt identity. The
-- caller supplies the original scope again at finish, never the hash itself.
CREATE FUNCTION private.delivery_customer_dispatch_digest_674(r public.delivery_outbox, a public.message_send_attempts, p_scope jsonb)
RETURNS text LANGUAGE sql IMMUTABLE SECURITY INVOKER SET search_path = '' AS $$
  SELECT pg_catalog.encode(pg_catalog.sha256(pg_catalog.convert_to(pg_catalog.jsonb_build_object(
    'version', 1, 'row', r.id, 'business', r.business_id, 'order', r.order_id, 'job', r.job_id,
    'kind', r.kind, 'step', r.step, 'rowRecipient', r.recipient_phone, 'attempts', r.attempts,
    'leaseEpoch', EXTRACT(epoch FROM r.claimed_until), 'physicalAttempt', a.id,
    'recipient', a.recipient_phone, 'channel', a.channel_id, 'providerPhone', a.phone_number_id,
    'category', a.message_category, 'template', a.template_name, 'transactionRef', a.transaction_ref,
    'scope', p_scope)::text, 'UTF8')), 'hex');
$$;

-- The scope contains only public identifiers, assignment metadata and a hash
-- of an encrypted stored merchant credential. Codes/tokens are never inputs.
CREATE FUNCTION private.delivery_customer_dispatch_begin_674(p_claim jsonb, p_scope jsonb, p_attempt uuid)
RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path = '' AS $$
DECLARE
  o public.orders%ROWTYPE; j public.delivery_jobs%ROWTYPE; w public.waaiio_delivery_jobs%ROWTYPE;
  s public.delivery_job_secrets%ROWTYPE; r public.delivery_outbox%ROWTYPE; a public.message_send_attempts%ROWTYPE;
  b public.businesses%ROWTYPE; c public.whatsapp_channels%ROWTYPE;
  courier public.waaiio_delivery_couriers%ROWTYPE; v_courier_id uuid; v_now timestamptz;
  v_expected_scope jsonb; v_hash text; v_source text; v_fingerprint text; v_gate jsonb;
BEGIN
  IF pg_catalog.jsonb_typeof(p_claim) IS DISTINCT FROM 'object' OR pg_catalog.jsonb_typeof(p_scope) IS DISTINCT FROM 'object'
     OR p_attempt IS NULL THEN RETURN NULL; END IF;
  -- Canonical lock order shared with delivery state transitions.
  SELECT * INTO o FROM public.orders WHERE id = (p_claim->>'order')::uuid FOR UPDATE;
  IF NOT FOUND OR o.business_id IS DISTINCT FROM (p_claim->>'business')::uuid OR o.status::text <> 'shipped' THEN RETURN NULL; END IF;
  SELECT * INTO j FROM public.delivery_jobs WHERE id = (p_claim->>'job')::uuid FOR UPDATE;
  IF NOT FOUND OR j.order_id IS DISTINCT FROM o.id OR j.business_id IS DISTINCT FROM o.business_id
     OR j.status NOT IN ('picked_up','awaiting_code') OR j.source NOT IN ('shop_order','pool_order')
     OR p_claim->>'step' IS DISTINCT FROM 'v' || j.version::text THEN RETURN NULL; END IF;
  IF j.source = 'pool_order' THEN
    SELECT * INTO w FROM public.waaiio_delivery_jobs WHERE job_id = j.id FOR UPDATE;
    IF NOT FOUND OR w.business_id IS DISTINCT FROM o.business_id OR w.order_id IS DISTINCT FROM o.id
       OR w.assignment IS NULL OR w.assign_version IS NULL THEN RETURN NULL; END IF;
    IF w.assignment = 'courier' THEN
      SELECT (e.details->>'courier_id')::uuid INTO v_courier_id FROM public.waaiio_delivery_job_events e
        WHERE e.job_id = j.id AND e.business_id = j.business_id AND e.order_id = j.order_id AND e.kind = 'courier_booked'
        ORDER BY e.id DESC LIMIT 1;
      SELECT * INTO courier FROM public.waaiio_delivery_couriers WHERE id = v_courier_id AND job_id = j.id;
      IF NOT FOUND OR courier.company IS DISTINCT FROM j.rider_name THEN RETURN NULL; END IF;
    ELSIF w.assignment <> 'rider' OR j.rider_id IS NULL OR j.rider_phone IS NULL THEN RETURN NULL;
    END IF;
  ELSIF j.rider_id IS NULL OR j.rider_staff_id IS NULL OR j.rider_phone IS NULL THEN RETURN NULL;
  END IF;
  SELECT * INTO s FROM public.delivery_job_secrets WHERE job_id = j.id FOR UPDATE;
  IF NOT FOUND OR s.delivery_code IS NULL OR s.delivery_code !~ '^[0-9]{4}$'
     OR s.code_attempts >= 5 OR s.code_locked_at IS NOT NULL THEN RETURN NULL; END IF;
  SELECT * INTO r FROM public.delivery_outbox WHERE id = (p_claim->>'id')::bigint FOR UPDATE;
  IF NOT FOUND OR r.kind <> 'customer_on_the_way' OR r.done_at IS NOT NULL OR r.customer_dispatch_attempt_id IS NOT NULL
     OR r.business_id IS DISTINCT FROM o.business_id OR r.order_id IS DISTINCT FROM o.id OR r.job_id IS DISTINCT FROM j.id
     OR r.step IS DISTINCT FROM p_claim->>'step' OR r.recipient_phone IS DISTINCT FROM p_claim->>'rowRecipient'
     OR r.attempts IS DISTINCT FROM (p_claim->>'attempts')::integer
     OR r.claimed_until IS DISTINCT FROM (p_claim->>'lease')::timestamptz
     OR r.attempts NOT BETWEEN 1 AND 5 OR r.claimed_until IS NULL
     OR (r.attempts > 1 AND COALESCE(r.last_error,'') NOT LIKE 'pre_fence:%') THEN RETURN NULL; END IF;
  SELECT * INTO a FROM public.message_send_attempts WHERE id = p_attempt FOR UPDATE;
  IF NOT FOUND OR a.business_id IS DISTINCT FROM o.business_id OR a.attempt_scope <> 'business'
     OR a.status <> 'sending' OR a.meta_message_id IS NOT NULL OR a.meta_accepted_at IS NOT NULL
     OR a.billing_purpose IS DISTINCT FROM 'delivery_update'
     OR a.recipient_phone IS DISTINCT FROM pg_catalog.regexp_replace(COALESCE(o.delivery_phone,''),'[^0-9]','','g')
     OR a.recipient_phone !~ '^[1-9][0-9]{6,14}$'
     OR (r.recipient_phone IS NOT NULL AND r.recipient_phone IS DISTINCT FROM a.recipient_phone)
     OR a.transaction_ref IS DISTINCT FROM 'delivery-on-way:' || r.id::text || ':' || r.attempts::text
     OR (a.message_category IS DISTINCT FROM 'service' AND a.message_category IS DISTINCT FROM 'utility')
     OR (a.message_category = 'service' AND (a.template_name IS NOT NULL OR j.customer_no_thanks_at IS NOT NULL))
     OR (a.message_category = 'utility' AND COALESCE(a.template_name,'') NOT IN ('delivery_status_track_v1','delivery_on_the_way')) THEN RETURN NULL; END IF;
  SELECT * INTO b FROM public.businesses WHERE id = o.business_id FOR SHARE;
  IF NOT FOUND OR b.status IS DISTINCT FROM 'active' OR b.messaging_suspended IS DISTINCT FROM false THEN RETURN NULL; END IF;
  SELECT * INTO c FROM public.whatsapp_channels WHERE id = a.channel_id FOR SHARE;
  IF NOT FOUND OR c.is_active IS DISTINCT FROM true OR c.connection_status IS DISTINCT FROM 'active' OR c.provider IS DISTINCT FROM 'meta_cloud'
     OR c.phone_number_id IS DISTINCT FROM a.phone_number_id OR c.waba_id IS NULL OR c.phone_number_id IS NULL
     OR (c.channel_type = 'dedicated' AND c.business_id IS DISTINCT FROM b.id)
     OR c.channel_type NOT IN ('shared','dedicated')
     OR (COALESCE(b.assigned_channel_id,b.whatsapp_channel_id) IS NOT NULL
       AND COALESCE(b.assigned_channel_id,b.whatsapp_channel_id) IS DISTINCT FROM c.id)
     OR (COALESCE(b.assigned_channel_id,b.whatsapp_channel_id) IS NULL AND c.channel_type = 'shared'
       AND (b.wa_method IN ('shared','transfer') OR b.country_code IS DISTINCT FROM c.country_code
         OR EXISTS(SELECT 1 FROM public.whatsapp_channels x WHERE x.channel_type='dedicated' AND x.business_id=b.id AND x.is_active))) THEN RETURN NULL; END IF;
  IF c.channel_type = 'dedicated' AND c.connection_method = 'embedded_signup' THEN
    v_source := 'merchant';
    IF NULLIF(pg_catalog.btrim(c.meta_access_token),'') IS NULL THEN RETURN NULL; END IF;
    v_fingerprint := pg_catalog.encode(pg_catalog.sha256(pg_catalog.convert_to(c.meta_access_token,'UTF8')),'hex');
  ELSE
    v_source := 'platform'; v_fingerprint := NULL;
  END IF;
  -- Existing billing authority permits an unreserved attempt only for an own
  -- account or an explicitly gate-off/pre-bootstrap configuration.
  SELECT x.config_snapshot->'messaging_financial_gate' INTO v_gate FROM public.platform_config_versions x
    WHERE x.effective_from <= pg_catalog.clock_timestamp() ORDER BY x.effective_from DESC LIMIT 1;
  IF a.financial_disposition <> 'reserved' AND a.payer IS DISTINCT FROM 'merchant'
     AND v_gate IS NOT NULL AND v_gate IS DISTINCT FROM 'false'::jsonb THEN RETURN NULL; END IF;
  v_expected_scope := pg_catalog.jsonb_build_object(
    'source', j.source, 'jobVersion', j.version, 'riderId', j.rider_id, 'staffId', j.rider_staff_id,
    'riderPhone', j.rider_phone, 'riderName', j.rider_name, 'assignment', w.assignment, 'assignVersion', w.assign_version,
    'courierId', courier.id, 'courierCompany', courier.company,
    'channel', c.id, 'account', c.waba_id, 'providerPhone', c.phone_number_id, 'connectionMethod', c.connection_method,
    'credentialSource', v_source, 'credentialFingerprint', v_fingerprint,
    'credentialExpiry', p_scope->'credentialExpiry', 'secretUpdatedAt', p_scope->'secretUpdatedAt',
    'mode', CASE WHEN a.message_category='service' THEN 'service' ELSE 'utility' END,
    'recipient', a.recipient_phone);
  IF p_scope IS DISTINCT FROM v_expected_scope
     OR (p_scope->>'credentialExpiry')::timestamptz IS DISTINCT FROM c.meta_token_expires_at
     OR (p_scope->>'secretUpdatedAt')::timestamptz IS DISTINCT FROM s.updated_at THEN RETURN NULL; END IF;
  v_now := pg_catalog.clock_timestamp();
  IF r.claimed_until <= v_now OR (c.meta_token_expires_at IS NOT NULL AND c.meta_token_expires_at <= v_now)
     OR (j.status='awaiting_code' AND (s.awaiting_code_until IS NULL OR s.awaiting_code_until <= v_now)) THEN RETURN NULL; END IF;
  v_hash := private.delivery_customer_dispatch_digest_674(r,a,p_scope);
  UPDATE public.delivery_outbox SET done_at=v_now, last_error='dispatch_outcome_indeterminate',
    customer_dispatch_attempt_id=a.id, customer_dispatch_scope_sha256=v_hash WHERE id=r.id;
  RETURN pg_catalog.jsonb_build_object('id',r.id,'attempt',a.id,'lease',r.claimed_until,'fencedAt',v_now,'scopeSha256',v_hash);
END;
$$;

CREATE FUNCTION private.delivery_customer_dispatch_finish_674(p_claim jsonb, p_scope jsonb, p_attempt uuid,
  p_fenced_at timestamptz, p_outcome text, p_wamid text)
RETURNS boolean LANGUAGE plpgsql SECURITY DEFINER SET search_path = '' AS $$
DECLARE r public.delivery_outbox%ROWTYPE; a public.message_send_attempts%ROWTYPE; v_ref boolean;
BEGIN
  IF p_outcome IS NULL OR p_outcome NOT IN ('accepted','accepted_reference_unavailable','provider_not_accepted','known_no_emission')
     OR p_attempt IS NULL OR p_fenced_at IS NULL THEN RETURN false; END IF;
  SELECT * INTO r FROM public.delivery_outbox WHERE id=(p_claim->>'id')::bigint FOR UPDATE;
  IF NOT FOUND OR r.kind <> 'customer_on_the_way' OR r.done_at IS DISTINCT FROM p_fenced_at
     OR r.customer_dispatch_attempt_id IS DISTINCT FROM p_attempt OR r.customer_dispatch_scope_sha256 IS NULL
     OR r.business_id IS DISTINCT FROM (p_claim->>'business')::uuid OR r.order_id IS DISTINCT FROM (p_claim->>'order')::uuid
     OR r.job_id IS DISTINCT FROM (p_claim->>'job')::uuid OR r.recipient_phone IS DISTINCT FROM p_claim->>'rowRecipient'
     OR r.step IS DISTINCT FROM p_claim->>'step' OR r.attempts IS DISTINCT FROM (p_claim->>'attempts')::integer
     OR r.claimed_until IS DISTINCT FROM (p_claim->>'lease')::timestamptz THEN RETURN false; END IF;
  SELECT * INTO a FROM public.message_send_attempts WHERE id=p_attempt FOR UPDATE;
  IF NOT FOUND OR private.delivery_customer_dispatch_digest_674(r,a,p_scope) IS DISTINCT FROM r.customer_dispatch_scope_sha256 THEN RETURN false; END IF;
  IF p_outcome IN ('accepted','accepted_reference_unavailable') THEN
    IF a.status IS DISTINCT FROM 'accepted' OR p_wamid IS NULL OR p_wamid !~ '^wamid\.[^[:space:]]+$' OR a.meta_message_id IS DISTINCT FROM p_wamid
       OR a.meta_accepted_at IS NULL THEN RETURN false; END IF;
    SELECT EXISTS(SELECT 1 FROM public.delivery_message_refs f WHERE f.meta_message_id=p_wamid AND f.business_id=r.business_id
      AND f.job_id=r.job_id AND f.recipient_phone=a.recipient_phone AND f.kind=r.kind) INTO v_ref;
    IF p_outcome='accepted' AND NOT v_ref THEN RETURN false; END IF;
    IF p_outcome='accepted_reference_unavailable' AND v_ref THEN RETURN false; END IF;
  ELSIF a.status IS DISTINCT FROM 'failed_send' OR a.meta_message_id IS NOT NULL OR a.meta_accepted_at IS NOT NULL OR p_wamid IS NOT NULL THEN
    RETURN false;
  END IF;
  IF r.last_error IS DISTINCT FROM 'dispatch_outcome_indeterminate' THEN RETURN r.last_error=p_outcome; END IF;
  UPDATE public.delivery_outbox SET last_error=p_outcome WHERE id=r.id;
  RETURN true;
END;
$$;
CREATE FUNCTION public.svc_dispatch_customer_on_way_begin(p_claim jsonb,p_scope jsonb,p_attempt uuid)
RETURNS jsonb LANGUAGE sql SECURITY INVOKER SET search_path = '' AS $$
  SELECT private.delivery_customer_dispatch_begin_674(p_claim,p_scope,p_attempt);
$$;
CREATE FUNCTION public.svc_dispatch_customer_on_way_finish(p_claim jsonb,p_scope jsonb,p_attempt uuid,
  p_fenced_at timestamptz,p_outcome text,p_wamid text)
RETURNS boolean LANGUAGE sql SECURITY INVOKER SET search_path = '' AS $$
  SELECT private.delivery_customer_dispatch_finish_674(p_claim,p_scope,p_attempt,p_fenced_at,p_outcome,p_wamid);
$$;
ALTER FUNCTION private.delivery_customer_dispatch_begin_674(jsonb,jsonb,uuid) OWNER TO postgres;
ALTER FUNCTION private.delivery_customer_dispatch_finish_674(jsonb,jsonb,uuid,timestamptz,text,text) OWNER TO postgres;
REVOKE ALL ON FUNCTION private.delivery_customer_dispatch_protect_674(),
  private.delivery_customer_dispatch_digest_674(public.delivery_outbox,public.message_send_attempts,jsonb)
  FROM PUBLIC, anon, authenticated, service_role;
REVOKE ALL ON FUNCTION private.delivery_customer_dispatch_begin_674(jsonb,jsonb,uuid),
  private.delivery_customer_dispatch_finish_674(jsonb,jsonb,uuid,timestamptz,text,text),
  public.svc_dispatch_customer_on_way_begin(jsonb,jsonb,uuid),
  public.svc_dispatch_customer_on_way_finish(jsonb,jsonb,uuid,timestamptz,text,text) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION private.delivery_customer_dispatch_begin_674(jsonb,jsonb,uuid),
  private.delivery_customer_dispatch_finish_674(jsonb,jsonb,uuid,timestamptz,text,text),
  public.svc_dispatch_customer_on_way_begin(jsonb,jsonb,uuid),
  public.svc_dispatch_customer_on_way_finish(jsonb,jsonb,uuid,timestamptz,text,text) TO service_role;
CREATE TRIGGER delivery_customer_dispatch_protect_674 BEFORE INSERT OR UPDATE OR DELETE ON public.delivery_outbox
  FOR EACH ROW EXECUTE FUNCTION private.delivery_customer_dispatch_protect_674();


-- Select expired work from its own authoritative lane before limiting.
CREATE FUNCTION public.svc_dispatch_customer_on_way_expired(p_source text,p_limit integer)
RETURNS SETOF public.delivery_outbox LANGUAGE sql SECURITY INVOKER SET search_path = '' AS $$
  SELECT r.* FROM public.delivery_outbox r JOIN public.delivery_jobs j
    ON j.id=r.job_id AND j.business_id=r.business_id AND j.order_id=r.order_id
  WHERE p_source IN ('shop_order','pool_order') AND j.source=p_source AND r.kind='customer_on_the_way'
    AND r.attempts=5 AND r.done_at IS NULL AND r.customer_dispatch_attempt_id IS NULL
    AND r.claimed_until<pg_catalog.clock_timestamp()
  ORDER BY r.id LIMIT LEAST(GREATEST(p_limit,0),50);
$$;
REVOKE ALL ON FUNCTION public.svc_dispatch_customer_on_way_expired(text,integer) FROM PUBLIC,anon,authenticated;
GRANT EXECUTE ON FUNCTION public.svc_dispatch_customer_on_way_expired(text,integer) TO service_role;
COMMIT;
