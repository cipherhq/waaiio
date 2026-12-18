-- #1201 managed web bank service authority. Admission remains disabled.
BEGIN;

CREATE TABLE IF NOT EXISTS private.web_bank_admission_647 (
  singleton boolean PRIMARY KEY DEFAULT true CHECK(singleton),
  enabled boolean NOT NULL DEFAULT false
);
INSERT INTO private.web_bank_admission_647(singleton,enabled) VALUES(true,false) ON CONFLICT(singleton) DO NOTHING;
CREATE TABLE IF NOT EXISTS private.web_bank_recovery_tokens_647 (
  token_id uuid PRIMARY KEY REFERENCES public.web_checkout_tokens(id) ON DELETE RESTRICT,
  business_id uuid NOT NULL,
  order_id uuid NOT NULL,
  customer_id uuid NOT NULL,
  FOREIGN KEY(business_id,order_id) REFERENCES public.web_order_tenders(business_id,order_id) ON DELETE RESTRICT
);
CREATE TABLE IF NOT EXISTS private.web_bank_card_routes_647 (
  attempt_id uuid PRIMARY KEY REFERENCES public.web_order_card_attempts(id) ON DELETE RESTRICT,
  request_id uuid NOT NULL,
  business_id uuid NOT NULL,
  order_id uuid NOT NULL,
  revision integer NOT NULL CHECK(revision>0),
  locator_kind text NOT NULL CHECK(locator_kind IN ('none','credential','payout_account')),
  locator_id uuid,
  payment_id uuid UNIQUE NOT NULL REFERENCES public.payments(id) ON DELETE RESTRICT,
  account_identity text NOT NULL CHECK(char_length(account_identity) BETWEEN 1 AND 160),
  metadata_connection_id uuid,
  payout_destination text,
  byo_platform_subaccount text,
  payment_origin text NOT NULL CHECK(payment_origin IN ('platform','connect','byo')),
  launch_fee numeric(20,2) NOT NULL CHECK(launch_fee>=0),
  created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  UNIQUE(order_id,revision,request_id),
  FOREIGN KEY(business_id,order_id,attempt_id) REFERENCES public.web_order_card_attempts(business_id,order_id,id) ON DELETE RESTRICT,
  CHECK((locator_kind='none')=(locator_id IS NULL))
);
CREATE TABLE IF NOT EXISTS private.web_bank_checkout_artifacts_647 (
  attempt_id uuid PRIMARY KEY REFERENCES private.web_bank_card_routes_647(attempt_id) ON DELETE RESTRICT,
  provider_reference text NOT NULL,
  checkout_url text NOT NULL CHECK(char_length(checkout_url) BETWEEN 1 AND 2048),
  access_code text,
  bound_at timestamptz NOT NULL DEFAULT clock_timestamp()
);
CREATE TABLE IF NOT EXISTS private.web_bank_proof_delivery_647 (
  proof_id uuid PRIMARY KEY REFERENCES private.web_bank_proof_notifications_644(proof_id) ON DELETE RESTRICT,
  lease_id uuid NOT NULL,
  lease_until timestamptz NOT NULL,
  delivered_at timestamptz
);
DO $acl$
DECLARE t text;
BEGIN
  FOREACH t IN ARRAY ARRAY['web_bank_admission_647','web_bank_recovery_tokens_647','web_bank_card_routes_647',
    'web_bank_checkout_artifacts_647','web_bank_proof_delivery_647'] LOOP
    EXECUTE format('ALTER TABLE private.%I ENABLE ROW LEVEL SECURITY',t);
    EXECUTE format('REVOKE ALL ON TABLE private.%I FROM PUBLIC,anon,authenticated,service_role',t);
  END LOOP;
END $acl$;

CREATE OR REPLACE FUNCTION private.web_bank_enabled_647()
RETURNS boolean LANGUAGE sql STABLE SECURITY DEFINER SET search_path='' AS $$
 SELECT COALESCE((SELECT enabled FROM private.web_bank_admission_647 WHERE singleton),false)
$$;

-- Lock the same accounting/order boundary before validating receipt authority.
CREATE OR REPLACE FUNCTION private.web_bank_customer_lock_647(p_business uuid,p_order uuid,p_customer uuid,p_digest text)
RETURNS public.web_order_tenders LANGUAGE plpgsql SECURITY DEFINER SET search_path='' AS $$
DECLARE t public.web_order_tenders%ROWTYPE;
BEGIN
  PERFORM private.web_tender_require_rc_640();
  IF p_business IS NULL OR p_order IS NULL OR p_customer IS NULL OR p_digest IS NULL OR p_digest !~ '^[0-9a-f]{64}$' THEN RETURN NULL; END IF;
  PERFORM accounting_private.accounting_business_lock(p_business);
  PERFORM id FROM public.orders WHERE id=p_order AND business_id=p_business AND channel='web' FOR UPDATE;
  IF NOT FOUND THEN RETURN NULL; END IF;
  SELECT * INTO t FROM public.web_order_tenders WHERE order_id=p_order AND business_id=p_business AND customer_user_id=p_customer FOR UPDATE;
  IF NOT FOUND OR NOT private.web_bank_credential_valid_644(p_business,p_order,p_customer,p_digest) THEN RETURN NULL; END IF;
  RETURN t;
END;
$$;

CREATE OR REPLACE FUNCTION private.web_bank_service_place_647(p_token uuid,p_business uuid,p_customer uuid,p_order jsonb,p_method text,p_digest text)
RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path='' AS $$
DECLARE t public.web_order_tenders%ROWTYPE; tok public.web_checkout_tokens%ROWTYPE; r jsonb; order_id uuid;
BEGIN
  PERFORM private.web_tender_require_rc_640();
  IF p_digest IS NULL OR p_digest !~ '^[0-9a-f]{64}$' OR p_method IS NULL OR p_method NOT IN ('card','bank_transfer')
    OR p_token IS NULL OR p_business IS NULL OR p_customer IS NULL THEN RETURN jsonb_build_object('error','invalid_request'); END IF;
  SELECT * INTO tok FROM public.web_checkout_tokens WHERE id=p_token AND business_id=p_business FOR UPDATE;
  IF NOT FOUND OR EXISTS(SELECT 1 FROM private.web_bank_recovery_tokens_647 WHERE token_id=p_token) THEN
    RETURN jsonb_build_object('error','token_not_found');
  END IF;
  IF tok.used_at IS NOT NULL THEN
    SELECT * INTO t FROM public.web_order_tenders WHERE original_token_id=p_token AND business_id=p_business AND customer_user_id=p_customer;
    IF NOT FOUND THEN RETURN jsonb_build_object('error','token_already_used'); END IF;
    t:=private.web_bank_customer_lock_647(p_business,t.order_id,p_customer,p_digest);
    IF t.order_id IS NULL THEN RETURN jsonb_build_object('error','token_already_used'); END IF;
    SELECT jsonb_build_object('order_id',id,'reference_code',reference_code,'revision',t.revision,'method',t.method,'replay',true)
      INTO r FROM public.orders WHERE id=t.order_id;
    RETURN r;
  END IF;
  IF NOT private.web_bank_enabled_647() THEN RETURN jsonb_build_object('error','managed_admission_disabled'); END IF;
  r:=private.web_tender_place_640(p_token,p_business,p_customer,p_order,p_method);
  IF r ? 'error' THEN RETURN r; END IF;
  order_id:=(r->>'order_id')::uuid;
  IF order_id IS NULL OR NOT private.web_bank_credential_issue_644(p_business,order_id,p_customer,p_token,p_digest,false) THEN
    RAISE EXCEPTION 'managed_web_receipt_issue_failed';
  END IF;
  RETURN r;
END;
$$;

-- Recovery uses M636's existing send budget and only the original stored
-- verified phone, even where the merchant is no longer admitting checkout.
CREATE OR REPLACE FUNCTION private.web_bank_service_recovery_issue_647(p_business uuid,p_order uuid,p_phone text,p_code_hash text,p_expires timestamptz)
RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path='' AS $$
DECLARE t public.web_order_tenders%ROWTYPE; r jsonb; tid uuid;
BEGIN
  PERFORM private.web_tender_require_rc_640();
  IF p_phone IS NULL OR p_code_hash IS NULL OR char_length(p_code_hash) NOT BETWEEN 32 AND 128
    OR p_expires IS NULL OR p_expires<=clock_timestamp() OR p_expires>clock_timestamp()+interval '5 minutes' THEN RETURN NULL; END IF;
  -- No business/accounting lock before M636's phone issuance lock; recovery
  -- records immutable order identity, then verification locks the token first.
  SELECT * INTO t FROM public.web_order_tenders WHERE order_id=p_order AND business_id=p_business AND verified_phone=p_phone;
  IF NOT FOUND THEN RETURN NULL; END IF;
  r:=private.web_checkout_issue_token(p_business,t.verified_phone,t.name_first,t.name_last,NULL,p_code_hash,NULL,p_expires);
  IF r ? 'error' THEN RETURN r; END IF;
  tid:=(r->>'token_id')::uuid;
  INSERT INTO private.web_bank_recovery_tokens_647(token_id,business_id,order_id,customer_id)
    VALUES(tid,p_business,p_order,t.customer_user_id);
  RETURN jsonb_build_object('token_id',tid);
END;
$$;

CREATE OR REPLACE FUNCTION private.web_bank_service_recovery_verify_647(p_business uuid,p_order uuid,p_token uuid,p_phone text,p_code_hash text,p_digest text)
RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path='' AS $$
DECLARE r private.web_bank_recovery_tokens_647%ROWTYPE; tok public.web_checkout_tokens%ROWTYPE; v jsonb;
BEGIN
  PERFORM private.web_tender_require_rc_640();
  IF p_digest IS NULL OR p_digest !~ '^[0-9a-f]{64}$' OR p_code_hash IS NULL THEN RETURN NULL; END IF;
  SELECT * INTO tok FROM public.web_checkout_tokens WHERE id=p_token AND business_id=p_business AND phone_e164=p_phone FOR UPDATE;
  IF NOT FOUND THEN RETURN NULL; END IF;
  SELECT * INTO r FROM private.web_bank_recovery_tokens_647 WHERE token_id=p_token AND business_id=p_business AND order_id=p_order;
  IF NOT FOUND THEN RETURN NULL; END IF;
  IF tok.used_at IS NOT NULL THEN
    IF tok.code_hash=p_code_hash AND private.web_bank_credential_issue_644(p_business,p_order,r.customer_id,p_token,p_digest,true) THEN
      RETURN jsonb_build_object('verified',true,'customer_id',r.customer_id,'replay',true);
    END IF;
    RETURN NULL;
  END IF;
  -- Already-verified generic M636 tokens still require the exact recovery code.
  IF tok.phone_verified AND (tok.code_hash IS DISTINCT FROM p_code_hash OR tok.expires_at<=clock_timestamp()) THEN RETURN NULL; END IF;
  v:=private.web_checkout_verify(p_token,p_phone,p_code_hash);
  IF (v->>'verified')::boolean IS DISTINCT FROM TRUE THEN RETURN v; END IF;
  IF NOT private.web_bank_credential_issue_644(p_business,p_order,r.customer_id,p_token,p_digest,true) THEN
    RAISE EXCEPTION 'managed_web_recovery_issue_failed';
  END IF;
  RETURN jsonb_build_object('verified',true,'customer_id',r.customer_id);
END;
$$;

CREATE OR REPLACE FUNCTION private.web_bank_service_status_647(p_business uuid,p_order uuid,p_customer uuid,p_digest text)
RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path='' AS $$
DECLARE t public.web_order_tenders%ROWTYPE; o public.orders%ROWTYPE; offer public.web_order_bank_offers%ROWTYPE; a private.web_bank_checkout_artifacts_647%ROWTYPE;
BEGIN
  t:=private.web_bank_customer_lock_647(p_business,p_order,p_customer,p_digest);
  IF t.order_id IS NULL THEN RETURN NULL; END IF;
  SELECT * INTO o FROM public.orders WHERE id=p_order;
  SELECT * INTO offer FROM public.web_order_bank_offers WHERE order_id=p_order AND revision=t.revision;
  IF t.state='open' AND t.method='card' AND t.card_deadline>clock_timestamp() AND o.status='pending' THEN
    SELECT x.* INTO a FROM private.web_bank_checkout_artifacts_647 x
      JOIN public.web_order_card_attempts c ON c.id=x.attempt_id JOIN public.payments p ON p.id=c.payment_id
      WHERE c.order_id=p_order AND c.business_id=p_business AND c.revision=t.revision AND c.state='dispatched'
        AND p.status='pending' AND p.provider_init_state='provider_confirmed' AND p.finalization_processing_at IS NULL AND p.finalization_completed_at IS NULL;
  END IF;
  RETURN jsonb_build_object('order_id',p_order,'reference_code',o.reference_code,'order_status',o.status,
    'method',t.method,'revision',t.revision,'state',t.state,'card_deadline',t.card_deadline,'bank_deadline',t.bank_deadline,
    'offer_id',offer.id,'offer_state',offer.state,'accepted_proof_id',offer.accepted_proof_id,
    'checkout_url',a.checkout_url);
END;
$$;

CREATE OR REPLACE FUNCTION private.web_bank_service_receipt_647(p_business uuid,p_order uuid,p_customer uuid,p_digest text,p_offer uuid)
RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path='' AS $$
DECLARE t public.web_order_tenders%ROWTYPE;
BEGIN
  t:=private.web_bank_customer_lock_647(p_business,p_order,p_customer,p_digest);
  IF t.order_id IS NULL THEN RETURN NULL; END IF;
  RETURN private.web_bank_receipt_644(p_business,p_order,p_customer,p_digest,p_offer);
END;
$$;

CREATE OR REPLACE FUNCTION private.web_bank_service_customer_decision_647(p_business uuid,p_order uuid,p_revision integer,p_customer uuid,
  p_digest text,p_offer uuid,p_action text,p_no_funds_sent boolean)
RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path='' AS $$
DECLARE t public.web_order_tenders%ROWTYPE;
BEGIN
  t:=private.web_bank_customer_lock_647(p_business,p_order,p_customer,p_digest);
  IF t.order_id IS NULL THEN RETURN NULL; END IF;
  IF p_action IS NULL OR p_action NOT IN ('switch_to_bank','switch_to_card','cancel') THEN RETURN jsonb_build_object('error','invalid_action'); END IF;
  IF p_action<>'cancel' AND NOT private.web_bank_enabled_647() THEN RETURN jsonb_build_object('error','managed_admission_disabled'); END IF;
  IF p_action='switch_to_bank' THEN
    IF p_offer IS NOT NULL OR p_no_funds_sent IS NOT NULL OR t.method NOT IN ('card','bank_transfer') THEN RETURN jsonb_build_object('error','invalid_action'); END IF;
    RETURN private.web_tender_open_offer_640(p_business,p_order,p_revision);
  END IF;
  RETURN private.web_tender_close_640(p_business,p_order,p_revision,p_offer,p_customer,p_action,p_no_funds_sent);
END;
$$;

CREATE OR REPLACE FUNCTION private.web_bank_service_expire_647(p_business uuid,p_order uuid,p_revision integer,p_offer uuid)
RETURNS jsonb LANGUAGE sql SECURITY DEFINER SET search_path='' AS $$
  SELECT private.web_tender_close_640(p_business,p_order,p_revision,p_offer,NULL,'expire',NULL)
$$;

-- Read-only candidate predicates mirror the locked close authority. This is
-- an advisory snapshot: expire must still recheck every row under its locks.
CREATE OR REPLACE FUNCTION private.web_bank_expiry_safe_647(p_business uuid,p_order uuid,p_revision integer,p_offer uuid,p_at timestamptz)
RETURNS boolean LANGUAGE sql STABLE SECURITY DEFINER SET search_path='' AS $$
 SELECT EXISTS(
   SELECT 1 FROM public.web_order_tenders t
   JOIN public.orders o ON o.id=t.order_id AND o.business_id=t.business_id
   JOIN public.order_stock_applications m ON m.order_id=t.order_id
   WHERE t.business_id=p_business AND t.order_id=p_order AND t.revision=p_revision
     AND t.state='open' AND t.winner_payment_id IS NULL
     AND o.channel='web' AND o.status='pending' AND o.payment_id IS NULL AND o.payment_due IS NULL
     AND m.payment_id IS NULL AND m.expires_at<=p_at
     AND ((t.method='card' AND p_offer IS NULL AND m.reservation_class='instant'
       AND m.expires_at=t.card_deadline)
       OR (t.method='bank_transfer' AND m.reservation_class='bank_transfer' AND EXISTS(
         SELECT 1 FROM public.web_order_bank_offers b JOIN public.pending_transfers p ON p.id=b.transfer_id
         WHERE b.id=p_offer AND b.business_id=t.business_id AND b.order_id=t.order_id AND b.revision=t.revision
           AND b.state='open' AND b.accepted_proof_id IS NULL AND m.expires_at=b.expires_at
           AND p.business_id=t.business_id AND p.order_id=t.order_id AND p.status='pending' AND p.expires_at=b.expires_at
           AND p.proof_submitted_at IS NULL AND p.proof_protected IS NOT TRUE
           AND p.proof_text IS NULL AND p.proof_image_url IS NULL)))
     AND NOT EXISTS(SELECT 1 FROM public.web_order_card_attempts a WHERE a.order_id=o.id AND a.state<>'terminal')
     AND NOT EXISTS(SELECT 1 FROM public.payments p WHERE (p.order_id=o.id OR p.metadata->>'order_id'=o.id::text)
       AND (p.status<>'failed' OR p.finalization_processing_at IS NOT NULL OR p.finalization_completed_at IS NOT NULL)))
$$;

-- Safe managed holds get a dedicated batch; unresolved cards and legacy web
-- orders cannot take this batch's capacity even if permanently blocked.
CREATE OR REPLACE FUNCTION private.web_bank_service_cleanup_candidates_647(p_limit integer)
RETURNS jsonb LANGUAGE sql STABLE SECURITY DEFINER SET search_path='' AS $$
 SELECT COALESCE(jsonb_agg(to_jsonb(x) ORDER BY x.deadline,x.order_id),'[]'::jsonb) FROM (
   SELECT t.order_id,t.business_id,t.revision,NULL::uuid offer_id,t.card_deadline deadline,true managed
   FROM public.web_order_tenders t
   WHERE t.state='open' AND t.method='card' AND t.card_deadline<=statement_timestamp()
     AND private.web_bank_expiry_safe_647(t.business_id,t.order_id,t.revision,NULL,statement_timestamp())
   ORDER BY 5,1 LIMIT greatest(0,least(COALESCE(p_limit,0),20))
 ) x
$$;

CREATE OR REPLACE FUNCTION private.web_bank_service_bank_expiry_candidates_647(p_limit integer)
RETURNS jsonb LANGUAGE sql STABLE SECURITY DEFINER SET search_path='' AS $$
 SELECT COALESCE(jsonb_agg(to_jsonb(x) ORDER BY x.deadline,x.order_id),'[]'::jsonb) FROM (
   SELECT t.order_id,t.business_id,t.revision,o.id offer_id,o.expires_at deadline
   FROM public.web_order_tenders t JOIN public.web_order_bank_offers o
     ON o.order_id=t.order_id AND o.business_id=t.business_id AND o.revision=t.revision
   WHERE t.state='open' AND t.method='bank_transfer' AND o.state='open' AND o.expires_at<=statement_timestamp()
     AND private.web_bank_expiry_safe_647(t.business_id,t.order_id,t.revision,o.id,statement_timestamp())
   ORDER BY 5,1 LIMIT greatest(0,least(COALESCE(p_limit,0),20))
 ) x
$$;

-- Separate reconciliation/legacy lane. Keep the exact deadline string and
-- order UUID from the last returned row as a durable cursor across ticks;
-- an empty page ends the sweep and the next tick starts with both NULL.
-- Legacy rows still go through the existing provider-checked cancel route.
-- Managed rows require current-state inspection, and a pre-dispatch abort
-- may only use card_release with its own locked, exact expiry authority.
CREATE OR REPLACE FUNCTION private.web_bank_service_expiry_reconciliation_candidates_647(p_limit integer,p_after_deadline timestamptz,p_after_order uuid)
RETURNS jsonb LANGUAGE sql STABLE SECURITY DEFINER SET search_path='' AS $$
 SELECT COALESCE(jsonb_agg(to_jsonb(x) ORDER BY x.deadline,x.order_id),'[]'::jsonb) FROM (
   SELECT o.id order_id,o.business_id,t.revision,b.id offer_id,
     CASE WHEN t.order_id IS NULL THEN o.created_at+interval '30 minutes'
       WHEN t.method='card' THEN t.card_deadline ELSE b.expires_at END deadline,
     CASE WHEN t.order_id IS NULL THEN 'legacy_check' ELSE 'managed_review' END action,
     a.id attempt_id,a.payment_id,a.state attempt_state
   FROM public.orders o LEFT JOIN public.web_order_tenders t ON t.order_id=o.id
   LEFT JOIN public.web_order_bank_offers b ON b.order_id=t.order_id AND b.business_id=t.business_id
     AND b.revision=t.revision AND b.state='open' AND t.method='bank_transfer'
   LEFT JOIN public.pending_transfers p ON p.id=b.transfer_id
   LEFT JOIN LATERAL (SELECT c.id,c.payment_id,c.state FROM public.web_order_card_attempts c
     WHERE c.order_id=t.order_id AND c.business_id=t.business_id AND c.state<>'terminal'
     ORDER BY c.created_at,c.id LIMIT 1) a ON true
   WHERE o.channel='web' AND o.status='pending'
     AND ((t.order_id IS NULL AND o.created_at+interval '30 minutes'<=statement_timestamp())
       OR (t.business_id=o.business_id AND t.state='open'
         AND ((t.method='card' AND t.card_deadline<=statement_timestamp())
           OR (t.method='bank_transfer' AND b.expires_at<=statement_timestamp() AND b.accepted_proof_id IS NULL
             AND p.proof_submitted_at IS NULL AND p.proof_protected IS NOT TRUE
             AND p.proof_text IS NULL AND p.proof_image_url IS NULL))
         AND NOT private.web_bank_expiry_safe_647(t.business_id,t.order_id,t.revision,b.id,statement_timestamp())))
     AND ((p_after_deadline IS NULL AND p_after_order IS NULL)
       OR (p_after_deadline IS NOT NULL AND p_after_order IS NOT NULL
         AND (CASE WHEN t.order_id IS NULL THEN o.created_at+interval '30 minutes'
           WHEN t.method='card' THEN t.card_deadline ELSE b.expires_at END,o.id)>(p_after_deadline,p_after_order)))
   ORDER BY 5,1 LIMIT greatest(0,least(COALESCE(p_limit,0),20))
 ) x
$$;

-- These wrappers keep the existing M644 proof/merchant functions private;
-- only the exact service capability can reach its respective operation.
CREATE OR REPLACE FUNCTION private.web_bank_service_upload_admit_647(p_business uuid,p_order uuid,p_revision integer,p_offer uuid,
  p_customer uuid,p_digest text,p_request uuid,p_sender_hash text,p_mime text,p_bytes integer)
RETURNS jsonb LANGUAGE sql SECURITY DEFINER SET search_path='' AS $$
 SELECT private.web_bank_upload_admit_644(p_business,p_order,p_revision,p_offer,p_customer,p_digest,p_request,p_sender_hash,p_mime,p_bytes)
$$;
CREATE OR REPLACE FUNCTION private.web_bank_service_upload_lease_647(p_business uuid,p_order uuid,p_revision integer,p_offer uuid,
  p_customer uuid,p_digest text,p_upload uuid,p_lease uuid)
RETURNS jsonb LANGUAGE sql SECURITY DEFINER SET search_path='' AS $$
 SELECT private.web_bank_upload_lease_644(p_business,p_order,p_revision,p_offer,p_customer,p_digest,p_upload,p_lease)
$$;
CREATE OR REPLACE FUNCTION private.web_bank_service_proof_accept_647(p_business uuid,p_order uuid,p_revision integer,p_offer uuid,
  p_customer uuid,p_digest text,p_request uuid,p_reference text,p_upload uuid,p_lease uuid,p_object uuid,p_version text,
  p_content_digest text,p_actual_mime text,p_actual_bytes integer)
RETURNS jsonb LANGUAGE sql SECURITY DEFINER SET search_path='' AS $$
 SELECT private.web_bank_proof_accept_644(p_business,p_order,p_revision,p_offer,p_customer,p_digest,p_request,p_reference,p_upload,p_lease,
    p_object,p_version,p_content_digest,p_actual_mime,p_actual_bytes)
$$;
CREATE OR REPLACE FUNCTION private.web_bank_service_proof_view_647(p_business uuid,p_order uuid,p_offer uuid,p_proof uuid,p_owner uuid)
RETURNS jsonb LANGUAGE sql SECURITY DEFINER SET search_path='' AS $$
 SELECT private.web_bank_proof_view_644(p_business,p_order,p_offer,p_proof,p_owner)
$$;
CREATE OR REPLACE FUNCTION private.web_bank_service_resolve_647(p_business uuid,p_order uuid,p_revision integer,p_offer uuid,
  p_proof uuid,p_owner uuid,p_request uuid,p_action text,p_approve boolean,p_reason text)
RETURNS jsonb LANGUAGE sql SECURITY DEFINER SET search_path='' AS $$
 SELECT private.web_bank_resolve_644(p_business,p_order,p_revision,p_offer,p_proof,p_owner,p_request,p_action,p_approve,p_reason)
$$;
CREATE OR REPLACE FUNCTION private.web_bank_service_fulfill_647(p_business uuid,p_order uuid,p_offer uuid,p_proof uuid,
  p_owner uuid,p_request uuid,p_action text,p_reason text)
RETURNS jsonb LANGUAGE sql SECURITY DEFINER SET search_path='' AS $$
 SELECT private.web_bank_fulfill_644(p_business,p_order,p_offer,p_proof,p_owner,p_request,p_action,p_reason)
$$;
CREATE OR REPLACE FUNCTION private.web_bank_service_late_disposition_647(p_business uuid,p_order uuid,p_offer uuid,p_owner uuid,
  p_request uuid,p_disposition text,p_amount bigint,p_reference text,p_received uuid)
RETURNS uuid LANGUAGE sql SECURITY DEFINER SET search_path='' AS $$
 SELECT private.web_bank_late_disposition_644(p_business,p_order,p_offer,p_owner,p_request,p_disposition,p_amount,p_reference,p_received)
$$;

-- Recovery-purpose tokens may be checked by the existing OTP machinery, but
-- cannot attach to a new order in either legacy or managed checkout.
CREATE OR REPLACE FUNCTION private.web_bank_recovery_guard_647()
RETURNS trigger LANGUAGE plpgsql SECURITY DEFINER SET search_path='' AS $$
BEGIN
 IF EXISTS(SELECT 1 FROM private.web_bank_recovery_tokens_647 WHERE token_id=OLD.id) AND
   (NEW.order_id IS NOT NULL OR NEW.business_id IS DISTINCT FROM OLD.business_id OR NEW.phone_e164 IS DISTINCT FROM OLD.phone_e164
     OR NEW.id IS DISTINCT FROM OLD.id OR NEW.code_hash IS DISTINCT FROM OLD.code_hash)
 THEN RAISE EXCEPTION 'web_bank_recovery_token_isolation' USING ERRCODE='42501'; END IF;
 RETURN NEW;
END;
$$;
DROP TRIGGER IF EXISTS web_bank_recovery_guard_647 ON public.web_checkout_tokens;
CREATE TRIGGER web_bank_recovery_guard_647 BEFORE UPDATE ON public.web_checkout_tokens
 FOR EACH ROW EXECUTE FUNCTION private.web_bank_recovery_guard_647();

-- Resolve the exact current typed custody route. This deliberately never
-- returns provider key material to the caller. Provider account identity for
-- platform/BYO is established by the compatible trusted adapter.
CREATE OR REPLACE FUNCTION private.web_bank_current_route_647(p_business uuid,p_gateway text,p_account text)
RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path='' AS $$
DECLARE b public.businesses%ROWTYPE; c public.business_payment_credentials%ROWTYPE; a public.payout_accounts%ROWTYPE;
  v_kind text:='none'; v_locator uuid; v_conn uuid; v_origin text:='platform'; v_dest text; v_byo_sub text; v_count integer;
BEGIN
 IF p_account IS NULL OR char_length(p_account) NOT BETWEEN 1 AND 160 OR p_account ~ '[[:cntrl:]]'
   OR p_gateway NOT IN ('stripe','paystack') THEN RETURN NULL; END IF;
 SELECT * INTO b FROM public.businesses WHERE id=p_business FOR SHARE;
 IF NOT FOUND THEN RETURN NULL; END IF;
 SELECT count(*) INTO v_count FROM public.business_payment_credentials WHERE business_id=p_business AND is_active IS TRUE AND verified_at IS NOT NULL;
 IF v_count>1 THEN RETURN NULL; END IF;
 IF v_count=1 THEN
   SELECT * INTO c FROM public.business_payment_credentials WHERE business_id=p_business AND is_active IS TRUE AND verified_at IS NOT NULL FOR SHARE;
   IF NOT FOUND OR c.gateway IS DISTINCT FROM p_gateway THEN RETURN NULL; END IF;
   v_kind:='credential'; v_locator:=c.id;
   IF c.platform_subaccount_code IS NOT NULL AND c.secret_key IS NULL THEN
     IF p_gateway<>'paystack' THEN RETURN NULL; END IF;
     v_dest:=c.platform_subaccount_code;
   ELSIF c.connect_account_id IS NOT NULL AND c.platform_subaccount_code IS NULL THEN
     IF p_account IS DISTINCT FROM c.connect_account_id THEN RETURN NULL; END IF;
     v_origin:='connect'; v_conn:=c.id; v_dest:=c.connect_account_id;
   ELSIF c.secret_key IS NOT NULL AND c.platform_subaccount_code IS NOT NULL THEN
     v_origin:='byo'; v_conn:=c.id; v_byo_sub:=c.platform_subaccount_code;
   ELSE RETURN NULL; END IF;
 ELSIF b.payout_mode='direct_split' THEN
   SELECT * INTO a FROM public.payout_accounts WHERE business_id=p_business AND is_active IS TRUE FOR SHARE;
   IF NOT FOUND OR COALESCE(a.gateway,'paystack') IS DISTINCT FROM p_gateway THEN RETURN NULL; END IF;
   v_dest:=CASE WHEN p_gateway='paystack' THEN a.subaccount_code ELSE a.stripe_account_id END;
   IF NULLIF(btrim(v_dest),'') IS NULL THEN RETURN NULL; END IF;
   v_kind:='payout_account'; v_locator:=a.id; v_conn:=a.id;
 ELSIF b.payout_mode IS DISTINCT FROM 'platform_managed' THEN RETURN NULL; END IF;
 RETURN jsonb_build_object('locator_kind',v_kind,'locator_id',v_locator,'provider_connection_id',v_conn,
   'payment_origin',v_origin,'payout_destination',v_dest,'byo_platform_subaccount',v_byo_sub,
   'account_identity',p_account);
END;
$$;

-- Resolve the same v1 pinned basis and legacy cent/kobo fee precedence as the
-- existing checkout, without taking amount, fee or routing from the customer.
CREATE OR REPLACE FUNCTION private.web_bank_fee_647(p_business uuid,p_amount numeric,p_origin text)
RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path='' AS $$
DECLARE b public.businesses%ROWTYPE; cfg record; snapshot jsonb; tier_config jsonb; legacy jsonb; tier text;
  pct numeric; flat numeric; basis jsonb; v_fee numeric; v_version integer;
BEGIN
 SELECT * INTO b FROM public.businesses WHERE id=p_business FOR SHARE;
 IF NOT FOUND OR p_amount IS NULL OR p_amount<=0 OR p_amount*100<>trunc(p_amount*100) THEN RETURN NULL; END IF;
 tier:=COALESCE(b.subscription_tier::text,'free');
 SELECT id,config_snapshot INTO cfg FROM public.platform_config_versions WHERE effective_from<=clock_timestamp()
   ORDER BY effective_from DESC,id DESC LIMIT 1;
 IF NOT FOUND OR cfg.config_snapshot IS NULL THEN RETURN NULL; END IF;
 snapshot:=cfg.config_snapshot;
 IF snapshot->'fee_policy_enabled'='true'::jsonb THEN
   v_version:=1; tier_config:=snapshot->'pricing_tiers'->tier;
   IF jsonb_typeof(tier_config->'feePercentage') IS DISTINCT FROM 'number'
     OR COALESCE(tier_config->'feeFlat','0'::jsonb)<>'0'::jsonb THEN RETURN NULL; END IF;
   IF snapshot->'category_fee_rates'->'ordering'->'feePercentage' IS NOT NULL
     AND jsonb_typeof(snapshot->'category_fee_rates'->'ordering'->'feePercentage') IS DISTINCT FROM 'number' THEN RETURN NULL; END IF;
   pct:=COALESCE(b.custom_fee_percentage,(snapshot->'category_fee_rates'->'ordering'->>'feePercentage')::numeric,
     (tier_config->>'feePercentage')::numeric); flat:=COALESCE(b.custom_fee_flat,0);
   basis:=jsonb_build_object('payment_routing',p_origin,'tier',tier,
     'is_in_trial',tier='free' AND COALESCE(b.feature_trial_ends_at>clock_timestamp(),false),
     'custom_fee_percentage',b.custom_fee_percentage,'custom_fee_flat',b.custom_fee_flat);
 ELSIF snapshot->'fee_policy_enabled'='false'::jsonb THEN
   v_version:=0; SELECT value::jsonb INTO legacy FROM public.platform_settings WHERE key='pricing_tiers';
   tier_config:=legacy->tier;
   IF (b.custom_fee_percentage IS NULL AND jsonb_typeof(tier_config->'feePercentage') IS DISTINCT FROM 'number')
      OR (b.custom_fee_flat IS NULL AND jsonb_typeof(tier_config->'feeFlat') IS DISTINCT FROM 'number') THEN RETURN NULL; END IF;
   pct:=COALESCE(b.custom_fee_percentage,(tier_config->>'feePercentage')::numeric);
   flat:=COALESCE(b.custom_fee_flat,(tier_config->>'feeFlat')::numeric);
 ELSE RETURN NULL; END IF;
 IF pct IS NULL OR flat IS NULL OR pct<0 OR flat<0 OR pct::text IN ('NaN','Infinity','-Infinity') OR flat::text IN ('NaN','Infinity','-Infinity') THEN RETURN NULL; END IF;
 IF flat>0 AND flat/p_amount>0.10 THEN flat:=0; END IF;
 v_fee:=round(round(p_amount*pct*100)/10000+flat,2);
 IF v_fee>p_amount THEN RETURN NULL; END IF;
 RETURN jsonb_build_object('version',v_version,'config_version_id',CASE WHEN v_version=1 THEN cfg.id ELSE NULL END,
   'basis',basis,'fee_total',v_fee);
END;
$$;

CREATE OR REPLACE FUNCTION private.web_bank_service_card_prepare_647(p_business uuid,p_order uuid,p_revision integer,
  p_customer uuid,p_digest text,p_request uuid,p_account text)
RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path='' AS $$
DECLARE t public.web_order_tenders%ROWTYPE; o public.orders%ROWTYPE; market public.countries%ROWTYPE;
  a public.web_order_card_attempts%ROWTYPE; r private.web_bank_card_routes_647%ROWTYPE; v_route jsonb; v_fee jsonb; v_tax jsonb;
  v_tax_fee jsonb; v_payload jsonb; v_meta jsonb; v_claim jsonb; v_payment uuid; v_attempt uuid; v_intent text; v_launch_fee numeric;
BEGIN
 t:=private.web_bank_customer_lock_647(p_business,p_order,p_customer,p_digest);
 IF t.order_id IS NULL OR t.revision<>p_revision OR t.method<>'card' OR t.state<>'open' OR p_request IS NULL THEN RETURN NULL; END IF;
 SELECT * INTO r FROM private.web_bank_card_routes_647 WHERE order_id=p_order AND revision=p_revision AND request_id=p_request;
 IF FOUND THEN
   IF r.account_identity IS DISTINCT FROM p_account THEN RETURN NULL; END IF;
   SELECT * INTO a FROM public.web_order_card_attempts WHERE id=r.attempt_id;
   RETURN jsonb_build_object('attempt_id',r.attempt_id,'payment_id',r.payment_id,'state',a.state,'replay',true,'fee_total',r.launch_fee);
 END IF;
 IF NOT private.web_bank_enabled_647() THEN RETURN jsonb_build_object('error','managed_admission_disabled'); END IF;
 SELECT * INTO o FROM public.orders WHERE id=p_order;
 market:=private.web_tender_market_640(p_business);
 IF market.code IS NULL OR o.status<>'pending' OR t.card_deadline<=clock_timestamp() THEN RETURN NULL; END IF;
 v_route:=private.web_bank_current_route_647(p_business,market.payment_gateway,p_account);
 IF v_route IS NULL THEN RETURN jsonb_build_object('error','route_not_available'); END IF;
 v_fee:=private.web_bank_fee_647(p_business,o.total_amount,v_route->>'payment_origin');
 IF v_fee IS NULL THEN RETURN jsonb_build_object('error','fee_authority_unavailable'); END IF;
 v_intent:='WB-'||p_order::text||'-'||p_request::text;
 v_claim:=private.web_tender_claim_card_640(p_business,p_order,p_revision,market.payment_gateway,v_intent,market.currency_code);
 IF v_claim ? 'error' THEN RETURN v_claim; END IF;
 v_attempt:=(v_claim->>'attempt_id')::uuid;
 IF v_attempt IS NULL OR COALESCE((v_claim->>'replay')::boolean,false)
   OR NOT private.web_tender_permit_card_row_640(p_business,p_order,p_revision,v_attempt) THEN RAISE EXCEPTION 'managed_card_claim_incomplete'; END IF;
 v_meta:=jsonb_strip_nulls(jsonb_build_object('reference_code',v_intent,'channel','web','_confirmation_origin','web',
   'source','web_shop','order_id',p_order,'payment_origin',v_route->>'payment_origin',
   'provider_connection_id',v_route->>'provider_connection_id','provider_account_id',v_route->>'payout_destination',
   'connect',CASE WHEN v_route->>'payment_origin'='connect' THEN true END,
   'connect_account_id',CASE WHEN v_route->>'payment_origin'='connect' THEN v_route->>'payout_destination' END,
   'byo',CASE WHEN v_route->>'payment_origin'='byo' THEN true END,
   'byo_business_id',CASE WHEN v_route->>'payment_origin'='byo' THEN p_business END,
   'provider_split',CASE WHEN market.payment_gateway='paystack' AND v_route->>'payment_origin'='platform'
      AND v_route->>'payout_destination' IS NOT NULL THEN 'paystack_subaccount' END));
 v_payload:=jsonb_build_object('business_id',p_business,'order_id',p_order,'user_id',t.customer_user_id,'amount',o.total_amount,
   'currency',market.currency_code,'gateway',market.payment_gateway,'gateway_reference',v_intent,'payment_authority_version',1,
   'fee_policy_version',(v_fee->>'version')::integer,'config_version_id',v_fee->>'config_version_id','transaction_category','ordering',
   'fee_basis',v_fee->'basis','metadata',v_meta);
 v_tax:=public.reserve_merchant_tax_payment_980(v_payload);
 IF (v_tax->>'taxable')::boolean IS TRUE THEN
   IF COALESCE((v_tax->>'reused')::boolean,false) OR v_tax->'payment'->>'id' IS NULL THEN RAISE EXCEPTION 'managed_tax_reservation_not_fresh'; END IF;
   v_payment:=(v_tax->'payment'->>'id')::uuid;

 ELSE
   INSERT INTO public.payments(business_id,order_id,user_id,amount,currency,gateway,gateway_reference,status,
     payment_authority_version,fee_policy_version,config_version_id,transaction_category,fee_basis,provider_init_state,metadata)
   VALUES(p_business,p_order,t.customer_user_id,o.total_amount,market.currency_code,market.payment_gateway,v_intent,'pending',1,
     (v_fee->>'version')::integer,(v_fee->>'config_version_id')::uuid,'ordering',NULLIF(v_fee->'basis','null'::jsonb),'pre_dispatch',v_meta)
   RETURNING id INTO v_payment;
   v_launch_fee:=(v_fee->>'fee_total')::numeric;
 END IF;
 IF v_payment IS NULL OR NOT private.web_tender_bind_card_640(p_business,p_order,p_revision,v_attempt,v_payment)
 THEN RAISE EXCEPTION 'managed_card_bind_failed'; END IF;
 -- The M644 payment guard requires the exact attempt binding before the
 -- canonical tax fee authority updates its already-reserved payment row.
 IF (v_tax->>'taxable')::boolean IS TRUE THEN
   v_tax_fee:=public.bind_merchant_tax_fee_980(v_payment);
   v_launch_fee:=(v_tax_fee->>'feeTotal')::numeric;
 END IF;
 IF v_launch_fee IS NULL OR v_launch_fee<0 OR v_launch_fee>o.total_amount THEN RAISE EXCEPTION 'managed_card_fee_invalid'; END IF;
 INSERT INTO private.web_card_provider_bindings_644(attempt_id,business_id,order_id,payment_id,gateway,intent_reference,
   account_identity,payment_origin,provider_connection_id,payout_destination,amount,currency)
 VALUES(v_attempt,p_business,p_order,v_payment,market.payment_gateway,v_intent,p_account,v_route->>'payment_origin',
   (v_route->>'provider_connection_id')::uuid,v_route->>'payout_destination',o.total_amount,market.currency_code);
 INSERT INTO private.web_bank_card_routes_647(attempt_id,request_id,business_id,order_id,revision,locator_kind,locator_id,payment_id,
   account_identity,metadata_connection_id,payout_destination,byo_platform_subaccount,payment_origin,launch_fee)
 VALUES(v_attempt,p_request,p_business,p_order,p_revision,v_route->>'locator_kind',(v_route->>'locator_id')::uuid,v_payment,
   p_account,(v_route->>'provider_connection_id')::uuid,v_route->>'payout_destination',v_route->>'byo_platform_subaccount',v_route->>'payment_origin',v_launch_fee);
 RETURN jsonb_build_object('attempt_id',v_attempt,'payment_id',v_payment,'state','pre_dispatch','fee_total',v_launch_fee);
END;
$$;

CREATE OR REPLACE FUNCTION private.web_bank_service_card_dispatch_647(p_business uuid,p_order uuid,p_revision integer,p_attempt uuid,
  p_customer uuid,p_digest text)
RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path='' AS $$
DECLARE t public.web_order_tenders%ROWTYPE; a public.web_order_card_attempts%ROWTYPE; r private.web_bank_card_routes_647%ROWTYPE;
  p public.payments%ROWTYPE; m public.order_stock_applications%ROWTYPE; market public.countries%ROWTYPE; route jsonb;
BEGIN
 t:=private.web_bank_customer_lock_647(p_business,p_order,p_customer,p_digest);
 IF t.order_id IS NULL OR t.revision<>p_revision OR t.method<>'card' OR t.state<>'open' OR t.card_deadline<=clock_timestamp()
   OR NOT private.web_bank_enabled_647() THEN RETURN NULL; END IF;
 SELECT * INTO a FROM public.web_order_card_attempts WHERE id=p_attempt AND order_id=p_order AND business_id=p_business
   AND revision=p_revision AND state='pre_dispatch' AND payment_id IS NOT NULL FOR UPDATE;
 IF NOT FOUND THEN RETURN NULL; END IF;
 SELECT * INTO r FROM private.web_bank_card_routes_647 WHERE attempt_id=p_attempt AND payment_id=a.payment_id;
 IF NOT FOUND THEN RETURN NULL; END IF;
 market:=private.web_tender_market_640(p_business);
 IF market.code IS NULL OR a.gateway IS DISTINCT FROM market.payment_gateway OR a.currency IS DISTINCT FROM market.currency_code THEN RETURN NULL; END IF;
 route:=private.web_bank_current_route_647(p_business,a.gateway,r.account_identity);
 IF route IS NULL OR route->>'locator_kind' IS DISTINCT FROM r.locator_kind OR (route->>'locator_id')::uuid IS DISTINCT FROM r.locator_id
   OR route->>'payment_origin' IS DISTINCT FROM r.payment_origin OR (route->>'provider_connection_id')::uuid IS DISTINCT FROM r.metadata_connection_id
   OR route->>'payout_destination' IS DISTINCT FROM r.payout_destination
   OR route->>'byo_platform_subaccount' IS DISTINCT FROM r.byo_platform_subaccount THEN RETURN NULL; END IF;
 PERFORM id FROM public.pending_transfers WHERE order_id=p_order FOR UPDATE;
 SELECT * INTO m FROM public.order_stock_applications WHERE order_id=p_order FOR UPDATE;
 IF NOT FOUND OR m.reservation_class<>'instant' OR m.payment_id IS NOT NULL OR m.expires_at IS DISTINCT FROM t.card_deadline
   OR m.expires_at<=clock_timestamp() THEN RETURN NULL; END IF;
 SELECT * INTO p FROM public.payments WHERE id=a.payment_id FOR UPDATE;
 IF NOT FOUND OR p.business_id IS DISTINCT FROM p_business OR p.order_id IS DISTINCT FROM p_order OR p.status<>'pending'
   OR p.provider_init_state IS DISTINCT FROM 'pre_dispatch' OR p.finalization_processing_at IS NOT NULL OR p.finalization_completed_at IS NOT NULL
   OR p.gateway_reference IS DISTINCT FROM a.intent_reference OR p.amount IS DISTINCT FROM a.amount OR p.currency IS DISTINCT FROM a.currency
   OR p.gateway IS DISTINCT FROM a.gateway OR NOT EXISTS(SELECT 1 FROM private.web_card_provider_bindings_644 b
      WHERE b.attempt_id=a.id AND b.payment_id=p.id AND b.account_identity=r.account_identity) THEN RETURN NULL; END IF;
 INSERT INTO private.web_tender_write_marks_640 VALUES(txid_current(),p_order,'card_payment');
 UPDATE public.payments SET provider_init_state='dispatched' WHERE id=p.id AND provider_init_state='pre_dispatch';
 IF NOT FOUND THEN RAISE EXCEPTION 'managed_card_dispatch_race'; END IF;
 UPDATE public.web_order_card_attempts SET state='dispatched',dispatched_at=clock_timestamp() WHERE id=a.id AND state='pre_dispatch';
 IF NOT FOUND THEN RAISE EXCEPTION 'managed_card_attempt_dispatch_race'; END IF;
 INSERT INTO public.web_order_tender_events(business_id,order_id,revision,event_type,attempt_id)
   VALUES(p_business,p_order,p_revision,'card_dispatched',p_attempt);
 DELETE FROM private.web_tender_write_marks_640 WHERE txid=txid_current() AND order_id=p_order AND purpose='card_payment';
 RETURN jsonb_build_object('attempt_id',a.id,'payment_id',p.id,'intent_reference',a.intent_reference,'amount',a.amount,
   'currency',a.currency,'gateway',a.gateway,'route',route,'fee_total',r.launch_fee,'deadline',t.card_deadline,
   'customer_id',t.customer_user_id,'verified_phone',t.verified_phone,'verified_email',t.verified_email);
END;
$$;

-- Provider-authenticated recovery can establish the immutable reference without
-- a checkout URL, including a Stripe session observed only after expiry. This
-- does not establish success, release authority or a client-visible pay link.
CREATE OR REPLACE FUNCTION private.web_bank_service_card_recover_reference_647(p_business uuid,p_order uuid,p_revision integer,p_attempt uuid,
  p_payment uuid,p_gateway text,p_account text,p_intent text,p_reference text)
RETURNS boolean LANGUAGE plpgsql SECURITY DEFINER SET search_path='' AS $$
DECLARE t public.web_order_tenders%ROWTYPE;
BEGIN
 t:=private.web_tender_lock_640(p_business,p_order,p_revision);
 IF t.order_id IS NULL OR t.method<>'card' OR t.state<>'open'
   OR NOT EXISTS(SELECT 1 FROM private.web_bank_card_routes_647 r JOIN public.web_order_card_attempts c ON c.id=r.attempt_id
      WHERE r.attempt_id=p_attempt AND r.business_id=p_business AND r.order_id=p_order AND r.revision=p_revision AND r.payment_id=p_payment
        AND r.account_identity=p_account AND c.gateway=p_gateway AND c.intent_reference=p_intent AND c.state='dispatched') THEN RETURN false; END IF;
 RETURN private.web_card_bind_reference_644(p_business,p_order,p_revision,p_attempt,p_payment,p_gateway,p_account,p_intent,p_reference);
END;
$$;

-- Record a definitive provider create response, including checkout artifacts,
-- before a URL may be returned. No success/paid mutation is exposed here.
CREATE OR REPLACE FUNCTION private.web_bank_service_card_response_647(p_business uuid,p_order uuid,p_revision integer,p_attempt uuid,
  p_payment uuid,p_gateway text,p_account text,p_intent text,p_reference text,p_url text,p_access_code text)
RETURNS boolean LANGUAGE plpgsql SECURITY DEFINER SET search_path='' AS $$
DECLARE t public.web_order_tenders%ROWTYPE; a private.web_bank_checkout_artifacts_647%ROWTYPE;
BEGIN
 t:=private.web_tender_lock_640(p_business,p_order,p_revision);
 IF t.order_id IS NULL OR t.method<>'card' OR t.state<>'open' OR p_url IS NULL OR char_length(p_url)>2048
   OR NOT ((p_gateway='paystack' AND p_url ~ '^https://checkout[.]paystack[.]com/[^[:space:]]+$')
        OR (p_gateway='stripe' AND p_url ~ '^https://checkout[.]stripe[.]com/[^[:space:]]+$'))
   OR (p_access_code IS NOT NULL AND (p_gateway<>'paystack' OR p_access_code !~ '^[A-Za-z0-9_-]{1,200}$'))
   OR NOT EXISTS(SELECT 1 FROM private.web_bank_card_routes_647 r JOIN public.web_order_card_attempts c ON c.id=r.attempt_id
      WHERE r.attempt_id=p_attempt AND r.business_id=p_business AND r.order_id=p_order AND r.revision=p_revision AND r.payment_id=p_payment
        AND r.account_identity=p_account AND c.gateway=p_gateway AND c.intent_reference=p_intent AND c.state='dispatched') THEN RETURN false; END IF;
 SELECT * INTO a FROM private.web_bank_checkout_artifacts_647 WHERE attempt_id=p_attempt;
 IF FOUND THEN RETURN a.provider_reference=p_reference AND a.checkout_url=p_url AND a.access_code IS NOT DISTINCT FROM p_access_code; END IF;
 IF NOT private.web_card_bind_reference_644(p_business,p_order,p_revision,p_attempt,p_payment,p_gateway,p_account,p_intent,p_reference)
 THEN RETURN false; END IF;
 UPDATE public.payments SET provider_init_state='provider_confirmed',metadata=metadata||jsonb_strip_nulls(
   jsonb_build_object('checkout_url',p_url,'stripe_session_id',CASE WHEN p_gateway='stripe' THEN p_reference END,'access_code',p_access_code))
 WHERE id=p_payment AND business_id=p_business AND order_id=p_order AND status='pending' AND provider_init_state='dispatched'
   AND gateway_reference=p_reference AND finalization_processing_at IS NULL AND finalization_completed_at IS NULL;
 IF NOT FOUND THEN RAISE EXCEPTION 'managed_card_response_race'; END IF;
 INSERT INTO private.web_bank_checkout_artifacts_647(attempt_id,provider_reference,checkout_url,access_code)
   VALUES(p_attempt,p_reference,p_url,p_access_code);
 RETURN true;
END;
$$;

CREATE OR REPLACE FUNCTION private.web_bank_service_card_release_647(p_business uuid,p_order uuid,p_revision integer,p_attempt uuid,
  p_customer uuid,p_digest text,p_expiry boolean)
RETURNS boolean LANGUAGE plpgsql SECURITY DEFINER SET search_path='' AS $$
DECLARE t public.web_order_tenders%ROWTYPE;
BEGIN
 IF p_expiry IS TRUE THEN
   IF p_customer IS NOT NULL OR p_digest IS NOT NULL THEN RETURN false; END IF;
   t:=private.web_tender_lock_640(p_business,p_order,p_revision);
   IF t.order_id IS NULL OR t.card_deadline>clock_timestamp() THEN RETURN false; END IF;
 ELSIF p_expiry IS FALSE THEN
   t:=private.web_bank_customer_lock_647(p_business,p_order,p_customer,p_digest);
 ELSE RETURN false; END IF;
 IF t.order_id IS NULL OR t.revision<>p_revision OR t.method<>'card' OR t.state<>'open'
   OR NOT EXISTS(SELECT 1 FROM private.web_bank_card_routes_647 r JOIN public.web_order_card_attempts a ON a.id=r.attempt_id
      WHERE r.attempt_id=p_attempt AND r.business_id=p_business AND r.order_id=p_order AND r.revision=p_revision
        AND a.state IN ('pre_dispatch','terminal') AND a.dispatched_at IS NULL) THEN RETURN false; END IF;
 RETURN private.web_tender_terminal_card_640(p_business,p_order,p_revision,p_attempt);
END;
$$;

-- Provider-origin verification uses the previously frozen typed route. A
-- provider success still takes the existing canonical payment lifecycle.
CREATE OR REPLACE FUNCTION private.web_bank_service_card_context_647(p_business uuid,p_order uuid,p_attempt uuid,p_payment uuid)
RETURNS jsonb LANGUAGE sql STABLE SECURITY DEFINER SET search_path='' AS $$
 SELECT jsonb_build_object('attempt_id',a.id,'payment_id',a.payment_id,'revision',a.revision,'gateway',a.gateway,
   'state',a.state,'intent_reference',a.intent_reference,'provider_reference',ref.provider_reference,
   'amount',a.amount,'currency',a.currency,'account_identity',r.account_identity,'locator_kind',r.locator_kind,
   'locator_id',r.locator_id,'payment_origin',r.payment_origin,'metadata_connection_id',r.metadata_connection_id,
   'payout_destination',r.payout_destination,'byo_platform_subaccount',r.byo_platform_subaccount,'dispatched_at',a.dispatched_at)
 FROM private.web_bank_card_routes_647 r JOIN public.web_order_card_attempts a ON a.id=r.attempt_id
 LEFT JOIN private.web_card_provider_references_644 ref ON ref.attempt_id=a.id
 WHERE r.business_id=p_business AND r.order_id=p_order AND r.attempt_id=p_attempt AND r.payment_id=p_payment
   AND a.payment_id=p_payment
$$;

CREATE OR REPLACE FUNCTION private.web_bank_service_card_terminal_647(p_business uuid,p_order uuid,p_revision integer,p_attempt uuid,
  p_payment uuid,p_gateway text,p_account text,p_intent text,p_reference text,p_amount numeric,p_currency text,
  p_evidence uuid,p_result text,p_observed timestamptz,p_response_digest text)
RETURNS boolean LANGUAGE plpgsql SECURITY DEFINER SET search_path='' AS $$
DECLARE t public.web_order_tenders%ROWTYPE; a public.web_order_card_attempts%ROWTYPE; pay public.payments%ROWTYPE;
  e private.web_card_terminal_observations_644%ROWTYPE;
BEGIN
 t:=private.web_tender_lock_640(p_business,p_order,p_revision);
 IF t.order_id IS NULL OR t.method<>'card' OR p_evidence IS NULL OR p_observed IS NULL
   OR p_response_digest IS NULL OR p_response_digest !~ '^[0-9a-f]{64}$'
   OR p_result IS NULL OR NOT ((p_gateway='paystack' AND p_result IN ('failed','abandoned')) OR (p_gateway='stripe' AND p_result='expired'))
 THEN RETURN false; END IF;
 SELECT * INTO a FROM public.web_order_card_attempts WHERE id=p_attempt AND order_id=p_order AND business_id=p_business
   AND revision=p_revision AND payment_id=p_payment FOR UPDATE;
 IF NOT FOUND OR a.state NOT IN ('dispatched','terminal') OR a.dispatched_at IS NULL OR p_observed<a.dispatched_at
   OR p_observed>clock_timestamp() OR a.gateway IS DISTINCT FROM p_gateway OR a.intent_reference IS DISTINCT FROM p_intent
   OR a.amount IS DISTINCT FROM p_amount OR a.currency IS DISTINCT FROM p_currency
   OR NOT EXISTS(SELECT 1 FROM private.web_bank_card_routes_647 r JOIN private.web_card_provider_references_644 ref USING(attempt_id)
        WHERE r.attempt_id=p_attempt AND r.payment_id=p_payment AND r.account_identity=p_account
          AND ref.account_identity=p_account AND ref.gateway=p_gateway AND ref.provider_reference=p_reference) THEN RETURN false; END IF;
 PERFORM id FROM public.pending_transfers WHERE order_id=p_order FOR UPDATE;
 PERFORM id FROM public.order_stock_applications WHERE order_id=p_order FOR UPDATE;
 SELECT * INTO pay FROM public.payments WHERE id=p_payment FOR UPDATE;
 IF NOT FOUND OR pay.status NOT IN ('pending','failed') OR pay.finalization_processing_at IS NOT NULL OR pay.finalization_completed_at IS NOT NULL
   OR pay.gateway_reference IS DISTINCT FROM p_reference THEN RETURN false; END IF;
 IF pay.tax_allocation IS NULL THEN
    RETURN private.web_card_terminal_observe_644(p_business,p_order,p_revision,p_attempt,p_payment,p_gateway,p_account,p_intent,
      p_reference,p_amount,p_currency,p_evidence,p_result,p_observed,p_response_digest);
 END IF;
 SELECT * INTO e FROM private.web_card_terminal_observations_644 WHERE attempt_id=p_attempt;
 IF FOUND THEN RETURN a.state='terminal' AND e.evidence_id=p_evidence AND e.result=p_result AND e.observed_at=p_observed
   AND e.response_digest=p_response_digest; END IF;
 IF a.state<>'dispatched' OR t.state<>'open' THEN RETURN false; END IF;
 INSERT INTO private.web_card_terminal_observations_644(attempt_id,evidence_id,result,observed_at,response_digest)
  VALUES(p_attempt,p_evidence,p_result,p_observed,p_response_digest);
 IF NOT public.confirm_merchant_tax_payment_failure_980(p_payment,p_gateway,p_reference,p_result)
   OR NOT private.web_tender_terminal_card_640(p_business,p_order,p_revision,p_attempt)
 THEN RAISE EXCEPTION 'managed_tax_terminal_refused'; END IF;
 RETURN true;
END;
$$;

-- Existing provider dispatch must never reserve a managed direct refund.
-- The M644 merchant's post-paid rejection alone holds the exact transaction
-- mark and creates the existing direct obligation using canonical tax authority.
CREATE OR REPLACE FUNCTION private.web_bank_direct_refund_guard_647()
RETURNS trigger LANGUAGE plpgsql SECURITY DEFINER SET search_path='' AS $$
DECLARE p public.payments%ROWTYPE; t public.web_order_tenders%ROWTYPE;
BEGIN
 IF TG_OP='UPDATE' AND NEW.payment_id IS DISTINCT FROM OLD.payment_id AND EXISTS(
   SELECT 1 FROM public.payments old_pay JOIN public.web_order_tenders old_t
     ON old_t.order_id=old_pay.order_id AND old_t.winner_payment_id=old_pay.id
   WHERE old_pay.id=OLD.payment_id AND old_pay.gateway='direct' AND old_t.state='bank_paid')
 THEN RAISE EXCEPTION 'managed_direct_refund_identity' USING ERRCODE='42501'; END IF;
 SELECT * INTO p FROM public.payments WHERE id=NEW.payment_id;
 IF NOT FOUND OR p.gateway<>'direct' OR p.order_id IS NULL THEN RETURN NEW; END IF;
 SELECT * INTO t FROM public.web_order_tenders WHERE order_id=p.order_id AND business_id=p.business_id
   AND state='bank_paid' AND winner_payment_id=p.id;
 IF NOT FOUND THEN RETURN NEW; END IF;
 IF TG_OP='INSERT' THEN
   PERFORM private.web_tender_require_rc_640();
   IF NOT private.web_tender_marked_640(t.order_id,ARRAY['bank_paid_reject']) OR NEW.business_id IS DISTINCT FROM p.business_id
     OR NEW.gateway IS DISTINCT FROM 'direct' OR NEW.amount IS DISTINCT FROM p.amount OR NEW.refund_type IS DISTINCT FROM 'full'
     OR NEW.initiated_by_role IS DISTINCT FROM 'business' OR NOT EXISTS(SELECT 1 FROM public.businesses b
       WHERE b.id=p.business_id AND b.owner_id=NEW.initiated_by)
     OR NEW.provider_refund_id IS NOT NULL OR NEW.dispatched_at IS NOT NULL OR NEW.recovery_token IS NOT NULL
     OR NEW.recovery_claimed_at IS NOT NULL OR NEW.provider_connection_id IS NOT NULL OR NEW.connect_account_id IS NOT NULL
     OR NOT ((p.tax_allocation IS NULL AND NEW.status='merchant_obligation' AND NEW.is_direct_split IS FALSE)
        OR (p.tax_allocation IS NOT NULL AND NEW.status='pending' AND NEW.tax_allocation IS NOT NULL))
   THEN RAISE EXCEPTION 'managed_direct_refund_requires_merchant_obligation' USING ERRCODE='42501'; END IF;
 ELSE
   IF NEW.payment_id IS DISTINCT FROM OLD.payment_id OR NEW.business_id IS DISTINCT FROM OLD.business_id
     OR NEW.gateway IS DISTINCT FROM OLD.gateway OR NEW.amount IS DISTINCT FROM OLD.amount
     OR NEW.provider_refund_id IS NOT NULL OR NEW.dispatched_at IS NOT NULL OR NEW.recovery_token IS NOT NULL
     OR NEW.recovery_claimed_at IS NOT NULL OR NEW.provider_connection_id IS NOT NULL OR NEW.connect_account_id IS NOT NULL
     OR (OLD.status='pending' AND NOT (NEW.status='merchant_obligation' AND NEW.is_direct_split IS FALSE
       AND private.web_tender_marked_640(t.order_id,ARRAY['bank_paid_reject'])))
     OR (OLD.status<>'pending' AND (NEW.is_direct_split IS DISTINCT FROM FALSE
       OR NOT (NEW.status=OLD.status OR (OLD.status='merchant_obligation' AND NEW.status IN ('merchant_settled','admin_resolved')))))
   THEN RAISE EXCEPTION 'managed_direct_refund_non_provider_only' USING ERRCODE='42501'; END IF;
 END IF;
 RETURN NEW;
END;
$$;
DROP TRIGGER IF EXISTS web_bank_direct_refund_guard_647 ON public.refunds;
CREATE TRIGGER web_bank_direct_refund_guard_647 BEFORE INSERT OR UPDATE ON public.refunds FOR EACH ROW
 EXECUTE FUNCTION private.web_bank_direct_refund_guard_647();

CREATE OR REPLACE FUNCTION private.web_bank_direct_refund_commit_647()
RETURNS trigger LANGUAGE plpgsql SECURITY DEFINER SET search_path='' AS $$
BEGIN
 IF EXISTS(SELECT 1 FROM public.refunds r JOIN public.payments p ON p.id=r.payment_id
    JOIN public.web_order_tenders t ON t.order_id=p.order_id AND t.winner_payment_id=p.id
    WHERE r.id=NEW.id AND p.gateway='direct' AND t.state='bank_paid' AND r.status='pending')
 THEN RAISE EXCEPTION 'managed_direct_refund_not_obligation'; END IF;
 RETURN NULL;
END;
$$;
DROP TRIGGER IF EXISTS web_bank_direct_refund_commit_647 ON public.refunds;
CREATE CONSTRAINT TRIGGER web_bank_direct_refund_commit_647 AFTER INSERT ON public.refunds
 DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION private.web_bank_direct_refund_commit_647();

CREATE OR REPLACE FUNCTION private.web_bank_service_refund_mode_647(p_business uuid,p_payment uuid)
RETURNS boolean LANGUAGE sql STABLE SECURITY DEFINER SET search_path='' AS $$
 SELECT EXISTS(SELECT 1 FROM public.payments p JOIN public.web_order_tenders t ON t.order_id=p.order_id AND t.winner_payment_id=p.id
   WHERE p.id=p_payment AND p.business_id=p_business AND t.business_id=p_business AND p.gateway='direct' AND t.state='bank_paid')
$$;

CREATE OR REPLACE FUNCTION private.web_bank_service_receipt_contact_647(p_business uuid,p_order uuid,p_payment uuid)
RETURNS jsonb LANGUAGE sql STABLE SECURITY DEFINER SET search_path='' AS $$
 SELECT jsonb_build_object('name_first',t.name_first,'name_last',t.name_last,'verified_email',t.verified_email)
 FROM public.web_order_tenders t JOIN public.orders o ON o.id=t.order_id AND o.business_id=t.business_id
 JOIN public.payments p ON p.id=t.winner_payment_id AND p.order_id=t.order_id AND p.business_id=t.business_id
 WHERE t.business_id=p_business AND t.order_id=p_order AND t.winner_payment_id=p_payment AND o.payment_id=p_payment
   AND t.state IN ('bank_paid','card_paid') AND p.status IN ('success','refunded')
$$;

-- One durable notification intent per proof. A bounded lease enables retry;
-- the application uses proof ID as the provider idempotency key.
CREATE OR REPLACE FUNCTION private.web_bank_service_notification_claim_647(p_lease uuid,p_limit integer)
RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path='' AS $$
DECLARE q record; v jsonb:='[]'::jsonb; now_at timestamptz:=clock_timestamp();
BEGIN
 PERFORM private.web_tender_require_rc_640();
 IF p_lease IS NULL OR p_limit IS NULL OR p_limit NOT BETWEEN 1 AND 20 THEN RETURN v; END IF;
 FOR q IN SELECT n.proof_id,p.business_id,p.order_id,p.offer_id FROM private.web_bank_proof_notifications_644 n
   JOIN private.web_bank_proofs_644 p ON p.id=n.proof_id LEFT JOIN private.web_bank_proof_delivery_647 d ON d.proof_id=n.proof_id
   WHERE d.proof_id IS NULL OR (d.delivered_at IS NULL AND (d.lease_until<=now_at OR d.lease_id=p_lease))
   ORDER BY n.created_at,n.proof_id LIMIT p_limit FOR UPDATE OF n SKIP LOCKED
 LOOP
   INSERT INTO private.web_bank_proof_delivery_647(proof_id,lease_id,lease_until) VALUES(q.proof_id,p_lease,now_at+interval '5 minutes')
   ON CONFLICT(proof_id) DO UPDATE SET lease_id=EXCLUDED.lease_id,
     lease_until=CASE WHEN web_bank_proof_delivery_647.lease_id=EXCLUDED.lease_id AND web_bank_proof_delivery_647.lease_until>now_at
       THEN web_bank_proof_delivery_647.lease_until ELSE EXCLUDED.lease_until END
     WHERE web_bank_proof_delivery_647.delivered_at IS NULL AND
       (web_bank_proof_delivery_647.lease_until<=now_at OR web_bank_proof_delivery_647.lease_id=p_lease);
   IF FOUND THEN v:=v||jsonb_build_array(to_jsonb(q)); END IF;
 END LOOP;
 RETURN v;
END;
$$;

CREATE OR REPLACE FUNCTION private.web_bank_service_notification_complete_647(p_proof uuid,p_lease uuid)
RETURNS boolean LANGUAGE plpgsql SECURITY DEFINER SET search_path='' AS $$
BEGIN
 PERFORM private.web_tender_require_rc_640();
 UPDATE private.web_bank_proof_delivery_647 SET delivered_at=COALESCE(delivered_at,clock_timestamp())
   WHERE proof_id=p_proof AND lease_id=p_lease AND (delivered_at IS NOT NULL OR lease_until>clock_timestamp());
 RETURN FOUND;
END;
$$;

ALTER FUNCTION private.web_bank_enabled_647() OWNER TO postgres;
REVOKE ALL ON FUNCTION private.web_bank_enabled_647() FROM PUBLIC,anon,authenticated,service_role;
ALTER FUNCTION private.web_bank_customer_lock_647(uuid,uuid,uuid,text) OWNER TO postgres;
REVOKE ALL ON FUNCTION private.web_bank_customer_lock_647(uuid,uuid,uuid,text) FROM PUBLIC,anon,authenticated,service_role;
ALTER FUNCTION private.web_bank_service_place_647(uuid,uuid,uuid,jsonb,text,text) OWNER TO postgres;
REVOKE ALL ON FUNCTION private.web_bank_service_place_647(uuid,uuid,uuid,jsonb,text,text) FROM PUBLIC,anon,authenticated,service_role;
GRANT EXECUTE ON FUNCTION private.web_bank_service_place_647(uuid,uuid,uuid,jsonb,text,text) TO service_role;
CREATE OR REPLACE FUNCTION public.svc_web_bank_place_647(p_token uuid, p_business uuid, p_customer uuid, p_order jsonb, p_method text, p_digest text)
RETURNS jsonb LANGUAGE sql SECURITY INVOKER SET search_path='' AS $fn$ SELECT private.web_bank_service_place_647(p_token,p_business,p_customer,p_order,p_method,p_digest) $fn$;
ALTER FUNCTION public.svc_web_bank_place_647(uuid,uuid,uuid,jsonb,text,text) OWNER TO postgres;
REVOKE ALL ON FUNCTION public.svc_web_bank_place_647(uuid,uuid,uuid,jsonb,text,text) FROM PUBLIC,anon,authenticated,service_role;
GRANT EXECUTE ON FUNCTION public.svc_web_bank_place_647(uuid,uuid,uuid,jsonb,text,text) TO service_role;
ALTER FUNCTION private.web_bank_service_recovery_issue_647(uuid,uuid,text,text,timestamptz) OWNER TO postgres;
REVOKE ALL ON FUNCTION private.web_bank_service_recovery_issue_647(uuid,uuid,text,text,timestamptz) FROM PUBLIC,anon,authenticated,service_role;
GRANT EXECUTE ON FUNCTION private.web_bank_service_recovery_issue_647(uuid,uuid,text,text,timestamptz) TO service_role;
CREATE OR REPLACE FUNCTION public.svc_web_bank_recovery_issue_647(p_business uuid, p_order uuid, p_phone text, p_code_hash text, p_expires timestamptz)
RETURNS jsonb LANGUAGE sql SECURITY INVOKER SET search_path='' AS $fn$ SELECT private.web_bank_service_recovery_issue_647(p_business,p_order,p_phone,p_code_hash,p_expires) $fn$;
ALTER FUNCTION public.svc_web_bank_recovery_issue_647(uuid,uuid,text,text,timestamptz) OWNER TO postgres;
REVOKE ALL ON FUNCTION public.svc_web_bank_recovery_issue_647(uuid,uuid,text,text,timestamptz) FROM PUBLIC,anon,authenticated,service_role;
GRANT EXECUTE ON FUNCTION public.svc_web_bank_recovery_issue_647(uuid,uuid,text,text,timestamptz) TO service_role;
ALTER FUNCTION private.web_bank_service_recovery_verify_647(uuid,uuid,uuid,text,text,text) OWNER TO postgres;
REVOKE ALL ON FUNCTION private.web_bank_service_recovery_verify_647(uuid,uuid,uuid,text,text,text) FROM PUBLIC,anon,authenticated,service_role;
GRANT EXECUTE ON FUNCTION private.web_bank_service_recovery_verify_647(uuid,uuid,uuid,text,text,text) TO service_role;
CREATE OR REPLACE FUNCTION public.svc_web_bank_recovery_verify_647(p_business uuid, p_order uuid, p_token uuid, p_phone text, p_code_hash text, p_digest text)
RETURNS jsonb LANGUAGE sql SECURITY INVOKER SET search_path='' AS $fn$ SELECT private.web_bank_service_recovery_verify_647(p_business,p_order,p_token,p_phone,p_code_hash,p_digest) $fn$;
ALTER FUNCTION public.svc_web_bank_recovery_verify_647(uuid,uuid,uuid,text,text,text) OWNER TO postgres;
REVOKE ALL ON FUNCTION public.svc_web_bank_recovery_verify_647(uuid,uuid,uuid,text,text,text) FROM PUBLIC,anon,authenticated,service_role;
GRANT EXECUTE ON FUNCTION public.svc_web_bank_recovery_verify_647(uuid,uuid,uuid,text,text,text) TO service_role;
ALTER FUNCTION private.web_bank_service_status_647(uuid,uuid,uuid,text) OWNER TO postgres;
REVOKE ALL ON FUNCTION private.web_bank_service_status_647(uuid,uuid,uuid,text) FROM PUBLIC,anon,authenticated,service_role;
GRANT EXECUTE ON FUNCTION private.web_bank_service_status_647(uuid,uuid,uuid,text) TO service_role;
CREATE OR REPLACE FUNCTION public.svc_web_bank_status_647(p_business uuid, p_order uuid, p_customer uuid, p_digest text)
RETURNS jsonb LANGUAGE sql SECURITY INVOKER SET search_path='' AS $fn$ SELECT private.web_bank_service_status_647(p_business,p_order,p_customer,p_digest) $fn$;
ALTER FUNCTION public.svc_web_bank_status_647(uuid,uuid,uuid,text) OWNER TO postgres;
REVOKE ALL ON FUNCTION public.svc_web_bank_status_647(uuid,uuid,uuid,text) FROM PUBLIC,anon,authenticated,service_role;
GRANT EXECUTE ON FUNCTION public.svc_web_bank_status_647(uuid,uuid,uuid,text) TO service_role;
ALTER FUNCTION private.web_bank_service_receipt_647(uuid,uuid,uuid,text,uuid) OWNER TO postgres;
REVOKE ALL ON FUNCTION private.web_bank_service_receipt_647(uuid,uuid,uuid,text,uuid) FROM PUBLIC,anon,authenticated,service_role;
GRANT EXECUTE ON FUNCTION private.web_bank_service_receipt_647(uuid,uuid,uuid,text,uuid) TO service_role;
CREATE OR REPLACE FUNCTION public.svc_web_bank_receipt_647(p_business uuid, p_order uuid, p_customer uuid, p_digest text, p_offer uuid)
RETURNS jsonb LANGUAGE sql SECURITY INVOKER SET search_path='' AS $fn$ SELECT private.web_bank_service_receipt_647(p_business,p_order,p_customer,p_digest,p_offer) $fn$;
ALTER FUNCTION public.svc_web_bank_receipt_647(uuid,uuid,uuid,text,uuid) OWNER TO postgres;
REVOKE ALL ON FUNCTION public.svc_web_bank_receipt_647(uuid,uuid,uuid,text,uuid) FROM PUBLIC,anon,authenticated,service_role;
GRANT EXECUTE ON FUNCTION public.svc_web_bank_receipt_647(uuid,uuid,uuid,text,uuid) TO service_role;
ALTER FUNCTION private.web_bank_service_customer_decision_647(uuid,uuid,integer,uuid,text,uuid,text,boolean) OWNER TO postgres;
REVOKE ALL ON FUNCTION private.web_bank_service_customer_decision_647(uuid,uuid,integer,uuid,text,uuid,text,boolean) FROM PUBLIC,anon,authenticated,service_role;
GRANT EXECUTE ON FUNCTION private.web_bank_service_customer_decision_647(uuid,uuid,integer,uuid,text,uuid,text,boolean) TO service_role;
CREATE OR REPLACE FUNCTION public.svc_web_bank_customer_decision_647(p_business uuid, p_order uuid, p_revision integer, p_customer uuid, p_digest text, p_offer uuid, p_action text, p_no_funds_sent boolean)
RETURNS jsonb LANGUAGE sql SECURITY INVOKER SET search_path='' AS $fn$ SELECT private.web_bank_service_customer_decision_647(p_business,p_order,p_revision,p_customer,p_digest,p_offer,p_action,p_no_funds_sent) $fn$;
ALTER FUNCTION public.svc_web_bank_customer_decision_647(uuid,uuid,integer,uuid,text,uuid,text,boolean) OWNER TO postgres;
REVOKE ALL ON FUNCTION public.svc_web_bank_customer_decision_647(uuid,uuid,integer,uuid,text,uuid,text,boolean) FROM PUBLIC,anon,authenticated,service_role;
GRANT EXECUTE ON FUNCTION public.svc_web_bank_customer_decision_647(uuid,uuid,integer,uuid,text,uuid,text,boolean) TO service_role;
ALTER FUNCTION private.web_bank_service_expire_647(uuid,uuid,integer,uuid) OWNER TO postgres;
REVOKE ALL ON FUNCTION private.web_bank_service_expire_647(uuid,uuid,integer,uuid) FROM PUBLIC,anon,authenticated,service_role;
GRANT EXECUTE ON FUNCTION private.web_bank_service_expire_647(uuid,uuid,integer,uuid) TO service_role;
CREATE OR REPLACE FUNCTION public.svc_web_bank_expire_647(p_business uuid, p_order uuid, p_revision integer, p_offer uuid)
RETURNS jsonb LANGUAGE sql SECURITY INVOKER SET search_path='' AS $fn$ SELECT private.web_bank_service_expire_647(p_business,p_order,p_revision,p_offer) $fn$;
ALTER FUNCTION public.svc_web_bank_expire_647(uuid,uuid,integer,uuid) OWNER TO postgres;
REVOKE ALL ON FUNCTION public.svc_web_bank_expire_647(uuid,uuid,integer,uuid) FROM PUBLIC,anon,authenticated,service_role;
GRANT EXECUTE ON FUNCTION public.svc_web_bank_expire_647(uuid,uuid,integer,uuid) TO service_role;
ALTER FUNCTION private.web_bank_expiry_safe_647(uuid,uuid,integer,uuid,timestamptz) OWNER TO postgres;
REVOKE ALL ON FUNCTION private.web_bank_expiry_safe_647(uuid,uuid,integer,uuid,timestamptz) FROM PUBLIC,anon,authenticated,service_role;
ALTER FUNCTION private.web_bank_service_cleanup_candidates_647(integer) OWNER TO postgres;
REVOKE ALL ON FUNCTION private.web_bank_service_cleanup_candidates_647(integer) FROM PUBLIC,anon,authenticated,service_role;
GRANT EXECUTE ON FUNCTION private.web_bank_service_cleanup_candidates_647(integer) TO service_role;
CREATE OR REPLACE FUNCTION public.svc_web_bank_cleanup_candidates_647(p_limit integer)
RETURNS jsonb LANGUAGE sql SECURITY INVOKER SET search_path='' AS $fn$ SELECT private.web_bank_service_cleanup_candidates_647(p_limit) $fn$;
ALTER FUNCTION public.svc_web_bank_cleanup_candidates_647(integer) OWNER TO postgres;
REVOKE ALL ON FUNCTION public.svc_web_bank_cleanup_candidates_647(integer) FROM PUBLIC,anon,authenticated,service_role;
GRANT EXECUTE ON FUNCTION public.svc_web_bank_cleanup_candidates_647(integer) TO service_role;
ALTER FUNCTION private.web_bank_service_bank_expiry_candidates_647(integer) OWNER TO postgres;
REVOKE ALL ON FUNCTION private.web_bank_service_bank_expiry_candidates_647(integer) FROM PUBLIC,anon,authenticated,service_role;
GRANT EXECUTE ON FUNCTION private.web_bank_service_bank_expiry_candidates_647(integer) TO service_role;
CREATE OR REPLACE FUNCTION public.svc_web_bank_bank_expiry_candidates_647(p_limit integer)
RETURNS jsonb LANGUAGE sql SECURITY INVOKER SET search_path='' AS $fn$ SELECT private.web_bank_service_bank_expiry_candidates_647(p_limit) $fn$;
ALTER FUNCTION public.svc_web_bank_bank_expiry_candidates_647(integer) OWNER TO postgres;
REVOKE ALL ON FUNCTION public.svc_web_bank_bank_expiry_candidates_647(integer) FROM PUBLIC,anon,authenticated,service_role;
GRANT EXECUTE ON FUNCTION public.svc_web_bank_bank_expiry_candidates_647(integer) TO service_role;
ALTER FUNCTION private.web_bank_service_expiry_reconciliation_candidates_647(integer,timestamptz,uuid) OWNER TO postgres;
REVOKE ALL ON FUNCTION private.web_bank_service_expiry_reconciliation_candidates_647(integer,timestamptz,uuid) FROM PUBLIC,anon,authenticated,service_role;
GRANT EXECUTE ON FUNCTION private.web_bank_service_expiry_reconciliation_candidates_647(integer,timestamptz,uuid) TO service_role;
CREATE OR REPLACE FUNCTION public.svc_web_bank_expiry_reconciliation_candidates_647(p_limit integer, p_after_deadline timestamptz, p_after_order uuid)
RETURNS jsonb LANGUAGE sql SECURITY INVOKER SET search_path='' AS $fn$ SELECT private.web_bank_service_expiry_reconciliation_candidates_647(p_limit,p_after_deadline,p_after_order) $fn$;
ALTER FUNCTION public.svc_web_bank_expiry_reconciliation_candidates_647(integer,timestamptz,uuid) OWNER TO postgres;
REVOKE ALL ON FUNCTION public.svc_web_bank_expiry_reconciliation_candidates_647(integer,timestamptz,uuid) FROM PUBLIC,anon,authenticated,service_role;
GRANT EXECUTE ON FUNCTION public.svc_web_bank_expiry_reconciliation_candidates_647(integer,timestamptz,uuid) TO service_role;
ALTER FUNCTION private.web_bank_service_upload_admit_647(uuid,uuid,integer,uuid,uuid,text,uuid,text,text,integer) OWNER TO postgres;
REVOKE ALL ON FUNCTION private.web_bank_service_upload_admit_647(uuid,uuid,integer,uuid,uuid,text,uuid,text,text,integer) FROM PUBLIC,anon,authenticated,service_role;
GRANT EXECUTE ON FUNCTION private.web_bank_service_upload_admit_647(uuid,uuid,integer,uuid,uuid,text,uuid,text,text,integer) TO service_role;
CREATE OR REPLACE FUNCTION public.svc_web_bank_upload_admit_647(p_business uuid, p_order uuid, p_revision integer, p_offer uuid, p_customer uuid, p_digest text, p_request uuid, p_sender_hash text, p_mime text, p_bytes integer)
RETURNS jsonb LANGUAGE sql SECURITY INVOKER SET search_path='' AS $fn$ SELECT private.web_bank_service_upload_admit_647(p_business,p_order,p_revision,p_offer,p_customer,p_digest,p_request,p_sender_hash,p_mime,p_bytes) $fn$;
ALTER FUNCTION public.svc_web_bank_upload_admit_647(uuid,uuid,integer,uuid,uuid,text,uuid,text,text,integer) OWNER TO postgres;
REVOKE ALL ON FUNCTION public.svc_web_bank_upload_admit_647(uuid,uuid,integer,uuid,uuid,text,uuid,text,text,integer) FROM PUBLIC,anon,authenticated,service_role;
GRANT EXECUTE ON FUNCTION public.svc_web_bank_upload_admit_647(uuid,uuid,integer,uuid,uuid,text,uuid,text,text,integer) TO service_role;
ALTER FUNCTION private.web_bank_service_upload_lease_647(uuid,uuid,integer,uuid,uuid,text,uuid,uuid) OWNER TO postgres;
REVOKE ALL ON FUNCTION private.web_bank_service_upload_lease_647(uuid,uuid,integer,uuid,uuid,text,uuid,uuid) FROM PUBLIC,anon,authenticated,service_role;
GRANT EXECUTE ON FUNCTION private.web_bank_service_upload_lease_647(uuid,uuid,integer,uuid,uuid,text,uuid,uuid) TO service_role;
CREATE OR REPLACE FUNCTION public.svc_web_bank_upload_lease_647(p_business uuid, p_order uuid, p_revision integer, p_offer uuid, p_customer uuid, p_digest text, p_upload uuid, p_lease uuid)
RETURNS jsonb LANGUAGE sql SECURITY INVOKER SET search_path='' AS $fn$ SELECT private.web_bank_service_upload_lease_647(p_business,p_order,p_revision,p_offer,p_customer,p_digest,p_upload,p_lease) $fn$;
ALTER FUNCTION public.svc_web_bank_upload_lease_647(uuid,uuid,integer,uuid,uuid,text,uuid,uuid) OWNER TO postgres;
REVOKE ALL ON FUNCTION public.svc_web_bank_upload_lease_647(uuid,uuid,integer,uuid,uuid,text,uuid,uuid) FROM PUBLIC,anon,authenticated,service_role;
GRANT EXECUTE ON FUNCTION public.svc_web_bank_upload_lease_647(uuid,uuid,integer,uuid,uuid,text,uuid,uuid) TO service_role;
ALTER FUNCTION private.web_bank_service_proof_accept_647(uuid,uuid,integer,uuid,uuid,text,uuid,text,uuid,uuid,uuid,text,text,text,integer) OWNER TO postgres;
REVOKE ALL ON FUNCTION private.web_bank_service_proof_accept_647(uuid,uuid,integer,uuid,uuid,text,uuid,text,uuid,uuid,uuid,text,text,text,integer) FROM PUBLIC,anon,authenticated,service_role;
GRANT EXECUTE ON FUNCTION private.web_bank_service_proof_accept_647(uuid,uuid,integer,uuid,uuid,text,uuid,text,uuid,uuid,uuid,text,text,text,integer) TO service_role;
CREATE OR REPLACE FUNCTION public.svc_web_bank_proof_accept_647(p_business uuid, p_order uuid, p_revision integer, p_offer uuid, p_customer uuid, p_digest text, p_request uuid, p_reference text, p_upload uuid, p_lease uuid, p_object uuid, p_version text, p_content_digest text, p_actual_mime text, p_actual_bytes integer)
RETURNS jsonb LANGUAGE sql SECURITY INVOKER SET search_path='' AS $fn$ SELECT private.web_bank_service_proof_accept_647(p_business,p_order,p_revision,p_offer,p_customer,p_digest,p_request,p_reference,p_upload,p_lease,p_object,p_version,p_content_digest,p_actual_mime,p_actual_bytes) $fn$;
ALTER FUNCTION public.svc_web_bank_proof_accept_647(uuid,uuid,integer,uuid,uuid,text,uuid,text,uuid,uuid,uuid,text,text,text,integer) OWNER TO postgres;
REVOKE ALL ON FUNCTION public.svc_web_bank_proof_accept_647(uuid,uuid,integer,uuid,uuid,text,uuid,text,uuid,uuid,uuid,text,text,text,integer) FROM PUBLIC,anon,authenticated,service_role;
GRANT EXECUTE ON FUNCTION public.svc_web_bank_proof_accept_647(uuid,uuid,integer,uuid,uuid,text,uuid,text,uuid,uuid,uuid,text,text,text,integer) TO service_role;
ALTER FUNCTION private.web_bank_service_proof_view_647(uuid,uuid,uuid,uuid,uuid) OWNER TO postgres;
REVOKE ALL ON FUNCTION private.web_bank_service_proof_view_647(uuid,uuid,uuid,uuid,uuid) FROM PUBLIC,anon,authenticated,service_role;
GRANT EXECUTE ON FUNCTION private.web_bank_service_proof_view_647(uuid,uuid,uuid,uuid,uuid) TO service_role;
CREATE OR REPLACE FUNCTION public.svc_web_bank_proof_view_647(p_business uuid, p_order uuid, p_offer uuid, p_proof uuid, p_owner uuid)
RETURNS jsonb LANGUAGE sql SECURITY INVOKER SET search_path='' AS $fn$ SELECT private.web_bank_service_proof_view_647(p_business,p_order,p_offer,p_proof,p_owner) $fn$;
ALTER FUNCTION public.svc_web_bank_proof_view_647(uuid,uuid,uuid,uuid,uuid) OWNER TO postgres;
REVOKE ALL ON FUNCTION public.svc_web_bank_proof_view_647(uuid,uuid,uuid,uuid,uuid) FROM PUBLIC,anon,authenticated,service_role;
GRANT EXECUTE ON FUNCTION public.svc_web_bank_proof_view_647(uuid,uuid,uuid,uuid,uuid) TO service_role;
ALTER FUNCTION private.web_bank_service_resolve_647(uuid,uuid,integer,uuid,uuid,uuid,uuid,text,boolean,text) OWNER TO postgres;
REVOKE ALL ON FUNCTION private.web_bank_service_resolve_647(uuid,uuid,integer,uuid,uuid,uuid,uuid,text,boolean,text) FROM PUBLIC,anon,authenticated,service_role;
GRANT EXECUTE ON FUNCTION private.web_bank_service_resolve_647(uuid,uuid,integer,uuid,uuid,uuid,uuid,text,boolean,text) TO service_role;
CREATE OR REPLACE FUNCTION public.svc_web_bank_resolve_647(p_business uuid, p_order uuid, p_revision integer, p_offer uuid, p_proof uuid, p_owner uuid, p_request uuid, p_action text, p_approve boolean, p_reason text)
RETURNS jsonb LANGUAGE sql SECURITY INVOKER SET search_path='' AS $fn$ SELECT private.web_bank_service_resolve_647(p_business,p_order,p_revision,p_offer,p_proof,p_owner,p_request,p_action,p_approve,p_reason) $fn$;
ALTER FUNCTION public.svc_web_bank_resolve_647(uuid,uuid,integer,uuid,uuid,uuid,uuid,text,boolean,text) OWNER TO postgres;
REVOKE ALL ON FUNCTION public.svc_web_bank_resolve_647(uuid,uuid,integer,uuid,uuid,uuid,uuid,text,boolean,text) FROM PUBLIC,anon,authenticated,service_role;
GRANT EXECUTE ON FUNCTION public.svc_web_bank_resolve_647(uuid,uuid,integer,uuid,uuid,uuid,uuid,text,boolean,text) TO service_role;
ALTER FUNCTION private.web_bank_service_fulfill_647(uuid,uuid,uuid,uuid,uuid,uuid,text,text) OWNER TO postgres;
REVOKE ALL ON FUNCTION private.web_bank_service_fulfill_647(uuid,uuid,uuid,uuid,uuid,uuid,text,text) FROM PUBLIC,anon,authenticated,service_role;
GRANT EXECUTE ON FUNCTION private.web_bank_service_fulfill_647(uuid,uuid,uuid,uuid,uuid,uuid,text,text) TO service_role;
CREATE OR REPLACE FUNCTION public.svc_web_bank_fulfill_647(p_business uuid, p_order uuid, p_offer uuid, p_proof uuid, p_owner uuid, p_request uuid, p_action text, p_reason text)
RETURNS jsonb LANGUAGE sql SECURITY INVOKER SET search_path='' AS $fn$ SELECT private.web_bank_service_fulfill_647(p_business,p_order,p_offer,p_proof,p_owner,p_request,p_action,p_reason) $fn$;
ALTER FUNCTION public.svc_web_bank_fulfill_647(uuid,uuid,uuid,uuid,uuid,uuid,text,text) OWNER TO postgres;
REVOKE ALL ON FUNCTION public.svc_web_bank_fulfill_647(uuid,uuid,uuid,uuid,uuid,uuid,text,text) FROM PUBLIC,anon,authenticated,service_role;
GRANT EXECUTE ON FUNCTION public.svc_web_bank_fulfill_647(uuid,uuid,uuid,uuid,uuid,uuid,text,text) TO service_role;
ALTER FUNCTION private.web_bank_service_late_disposition_647(uuid,uuid,uuid,uuid,uuid,text,bigint,text,uuid) OWNER TO postgres;
REVOKE ALL ON FUNCTION private.web_bank_service_late_disposition_647(uuid,uuid,uuid,uuid,uuid,text,bigint,text,uuid) FROM PUBLIC,anon,authenticated,service_role;
GRANT EXECUTE ON FUNCTION private.web_bank_service_late_disposition_647(uuid,uuid,uuid,uuid,uuid,text,bigint,text,uuid) TO service_role;
CREATE OR REPLACE FUNCTION public.svc_web_bank_late_disposition_647(p_business uuid, p_order uuid, p_offer uuid, p_owner uuid, p_request uuid, p_disposition text, p_amount bigint, p_reference text, p_received uuid)
RETURNS uuid LANGUAGE sql SECURITY INVOKER SET search_path='' AS $fn$ SELECT private.web_bank_service_late_disposition_647(p_business,p_order,p_offer,p_owner,p_request,p_disposition,p_amount,p_reference,p_received) $fn$;
ALTER FUNCTION public.svc_web_bank_late_disposition_647(uuid,uuid,uuid,uuid,uuid,text,bigint,text,uuid) OWNER TO postgres;
REVOKE ALL ON FUNCTION public.svc_web_bank_late_disposition_647(uuid,uuid,uuid,uuid,uuid,text,bigint,text,uuid) FROM PUBLIC,anon,authenticated,service_role;
GRANT EXECUTE ON FUNCTION public.svc_web_bank_late_disposition_647(uuid,uuid,uuid,uuid,uuid,text,bigint,text,uuid) TO service_role;
ALTER FUNCTION private.web_bank_recovery_guard_647() OWNER TO postgres;
REVOKE ALL ON FUNCTION private.web_bank_recovery_guard_647() FROM PUBLIC,anon,authenticated,service_role;
ALTER FUNCTION private.web_bank_current_route_647(uuid,text,text) OWNER TO postgres;
REVOKE ALL ON FUNCTION private.web_bank_current_route_647(uuid,text,text) FROM PUBLIC,anon,authenticated,service_role;
ALTER FUNCTION private.web_bank_fee_647(uuid,numeric,text) OWNER TO postgres;
REVOKE ALL ON FUNCTION private.web_bank_fee_647(uuid,numeric,text) FROM PUBLIC,anon,authenticated,service_role;
ALTER FUNCTION private.web_bank_service_card_prepare_647(uuid,uuid,integer,uuid,text,uuid,text) OWNER TO postgres;
REVOKE ALL ON FUNCTION private.web_bank_service_card_prepare_647(uuid,uuid,integer,uuid,text,uuid,text) FROM PUBLIC,anon,authenticated,service_role;
GRANT EXECUTE ON FUNCTION private.web_bank_service_card_prepare_647(uuid,uuid,integer,uuid,text,uuid,text) TO service_role;
CREATE OR REPLACE FUNCTION public.svc_web_bank_card_prepare_647(p_business uuid, p_order uuid, p_revision integer, p_customer uuid, p_digest text, p_request uuid, p_account text)
RETURNS jsonb LANGUAGE sql SECURITY INVOKER SET search_path='' AS $fn$ SELECT private.web_bank_service_card_prepare_647(p_business,p_order,p_revision,p_customer,p_digest,p_request,p_account) $fn$;
ALTER FUNCTION public.svc_web_bank_card_prepare_647(uuid,uuid,integer,uuid,text,uuid,text) OWNER TO postgres;
REVOKE ALL ON FUNCTION public.svc_web_bank_card_prepare_647(uuid,uuid,integer,uuid,text,uuid,text) FROM PUBLIC,anon,authenticated,service_role;
GRANT EXECUTE ON FUNCTION public.svc_web_bank_card_prepare_647(uuid,uuid,integer,uuid,text,uuid,text) TO service_role;
ALTER FUNCTION private.web_bank_service_card_dispatch_647(uuid,uuid,integer,uuid,uuid,text) OWNER TO postgres;
REVOKE ALL ON FUNCTION private.web_bank_service_card_dispatch_647(uuid,uuid,integer,uuid,uuid,text) FROM PUBLIC,anon,authenticated,service_role;
GRANT EXECUTE ON FUNCTION private.web_bank_service_card_dispatch_647(uuid,uuid,integer,uuid,uuid,text) TO service_role;
CREATE OR REPLACE FUNCTION public.svc_web_bank_card_dispatch_647(p_business uuid, p_order uuid, p_revision integer, p_attempt uuid, p_customer uuid, p_digest text)
RETURNS jsonb LANGUAGE sql SECURITY INVOKER SET search_path='' AS $fn$ SELECT private.web_bank_service_card_dispatch_647(p_business,p_order,p_revision,p_attempt,p_customer,p_digest) $fn$;
ALTER FUNCTION public.svc_web_bank_card_dispatch_647(uuid,uuid,integer,uuid,uuid,text) OWNER TO postgres;
REVOKE ALL ON FUNCTION public.svc_web_bank_card_dispatch_647(uuid,uuid,integer,uuid,uuid,text) FROM PUBLIC,anon,authenticated,service_role;
GRANT EXECUTE ON FUNCTION public.svc_web_bank_card_dispatch_647(uuid,uuid,integer,uuid,uuid,text) TO service_role;
ALTER FUNCTION private.web_bank_service_card_recover_reference_647(uuid,uuid,integer,uuid,uuid,text,text,text,text) OWNER TO postgres;
REVOKE ALL ON FUNCTION private.web_bank_service_card_recover_reference_647(uuid,uuid,integer,uuid,uuid,text,text,text,text) FROM PUBLIC,anon,authenticated,service_role;
GRANT EXECUTE ON FUNCTION private.web_bank_service_card_recover_reference_647(uuid,uuid,integer,uuid,uuid,text,text,text,text) TO service_role;
CREATE OR REPLACE FUNCTION public.svc_web_bank_card_recover_reference_647(p_business uuid, p_order uuid, p_revision integer, p_attempt uuid, p_payment uuid, p_gateway text, p_account text, p_intent text, p_reference text)
RETURNS boolean LANGUAGE sql SECURITY INVOKER SET search_path='' AS $fn$ SELECT private.web_bank_service_card_recover_reference_647(p_business,p_order,p_revision,p_attempt,p_payment,p_gateway,p_account,p_intent,p_reference) $fn$;
ALTER FUNCTION public.svc_web_bank_card_recover_reference_647(uuid,uuid,integer,uuid,uuid,text,text,text,text) OWNER TO postgres;
REVOKE ALL ON FUNCTION public.svc_web_bank_card_recover_reference_647(uuid,uuid,integer,uuid,uuid,text,text,text,text) FROM PUBLIC,anon,authenticated,service_role;
GRANT EXECUTE ON FUNCTION public.svc_web_bank_card_recover_reference_647(uuid,uuid,integer,uuid,uuid,text,text,text,text) TO service_role;
ALTER FUNCTION private.web_bank_service_card_response_647(uuid,uuid,integer,uuid,uuid,text,text,text,text,text,text) OWNER TO postgres;
REVOKE ALL ON FUNCTION private.web_bank_service_card_response_647(uuid,uuid,integer,uuid,uuid,text,text,text,text,text,text) FROM PUBLIC,anon,authenticated,service_role;
GRANT EXECUTE ON FUNCTION private.web_bank_service_card_response_647(uuid,uuid,integer,uuid,uuid,text,text,text,text,text,text) TO service_role;
CREATE OR REPLACE FUNCTION public.svc_web_bank_card_response_647(p_business uuid, p_order uuid, p_revision integer, p_attempt uuid, p_payment uuid, p_gateway text, p_account text, p_intent text, p_reference text, p_url text, p_access_code text)
RETURNS boolean LANGUAGE sql SECURITY INVOKER SET search_path='' AS $fn$ SELECT private.web_bank_service_card_response_647(p_business,p_order,p_revision,p_attempt,p_payment,p_gateway,p_account,p_intent,p_reference,p_url,p_access_code) $fn$;
ALTER FUNCTION public.svc_web_bank_card_response_647(uuid,uuid,integer,uuid,uuid,text,text,text,text,text,text) OWNER TO postgres;
REVOKE ALL ON FUNCTION public.svc_web_bank_card_response_647(uuid,uuid,integer,uuid,uuid,text,text,text,text,text,text) FROM PUBLIC,anon,authenticated,service_role;
GRANT EXECUTE ON FUNCTION public.svc_web_bank_card_response_647(uuid,uuid,integer,uuid,uuid,text,text,text,text,text,text) TO service_role;
ALTER FUNCTION private.web_bank_service_card_release_647(uuid,uuid,integer,uuid,uuid,text,boolean) OWNER TO postgres;
REVOKE ALL ON FUNCTION private.web_bank_service_card_release_647(uuid,uuid,integer,uuid,uuid,text,boolean) FROM PUBLIC,anon,authenticated,service_role;
GRANT EXECUTE ON FUNCTION private.web_bank_service_card_release_647(uuid,uuid,integer,uuid,uuid,text,boolean) TO service_role;
CREATE OR REPLACE FUNCTION public.svc_web_bank_card_release_647(p_business uuid, p_order uuid, p_revision integer, p_attempt uuid, p_customer uuid, p_digest text, p_expiry boolean)
RETURNS boolean LANGUAGE sql SECURITY INVOKER SET search_path='' AS $fn$ SELECT private.web_bank_service_card_release_647(p_business,p_order,p_revision,p_attempt,p_customer,p_digest,p_expiry) $fn$;
ALTER FUNCTION public.svc_web_bank_card_release_647(uuid,uuid,integer,uuid,uuid,text,boolean) OWNER TO postgres;
REVOKE ALL ON FUNCTION public.svc_web_bank_card_release_647(uuid,uuid,integer,uuid,uuid,text,boolean) FROM PUBLIC,anon,authenticated,service_role;
GRANT EXECUTE ON FUNCTION public.svc_web_bank_card_release_647(uuid,uuid,integer,uuid,uuid,text,boolean) TO service_role;
ALTER FUNCTION private.web_bank_service_card_context_647(uuid,uuid,uuid,uuid) OWNER TO postgres;
REVOKE ALL ON FUNCTION private.web_bank_service_card_context_647(uuid,uuid,uuid,uuid) FROM PUBLIC,anon,authenticated,service_role;
GRANT EXECUTE ON FUNCTION private.web_bank_service_card_context_647(uuid,uuid,uuid,uuid) TO service_role;
CREATE OR REPLACE FUNCTION public.svc_web_bank_card_context_647(p_business uuid, p_order uuid, p_attempt uuid, p_payment uuid)
RETURNS jsonb LANGUAGE sql SECURITY INVOKER SET search_path='' AS $fn$ SELECT private.web_bank_service_card_context_647(p_business,p_order,p_attempt,p_payment) $fn$;
ALTER FUNCTION public.svc_web_bank_card_context_647(uuid,uuid,uuid,uuid) OWNER TO postgres;
REVOKE ALL ON FUNCTION public.svc_web_bank_card_context_647(uuid,uuid,uuid,uuid) FROM PUBLIC,anon,authenticated,service_role;
GRANT EXECUTE ON FUNCTION public.svc_web_bank_card_context_647(uuid,uuid,uuid,uuid) TO service_role;
ALTER FUNCTION private.web_bank_service_card_terminal_647(uuid,uuid,integer,uuid,uuid,text,text,text,text,numeric,text,uuid,text,timestamptz,text) OWNER TO postgres;
REVOKE ALL ON FUNCTION private.web_bank_service_card_terminal_647(uuid,uuid,integer,uuid,uuid,text,text,text,text,numeric,text,uuid,text,timestamptz,text) FROM PUBLIC,anon,authenticated,service_role;
GRANT EXECUTE ON FUNCTION private.web_bank_service_card_terminal_647(uuid,uuid,integer,uuid,uuid,text,text,text,text,numeric,text,uuid,text,timestamptz,text) TO service_role;
CREATE OR REPLACE FUNCTION public.svc_web_bank_card_terminal_647(p_business uuid, p_order uuid, p_revision integer, p_attempt uuid, p_payment uuid, p_gateway text, p_account text, p_intent text, p_reference text, p_amount numeric, p_currency text, p_evidence uuid, p_result text, p_observed timestamptz, p_response_digest text)
RETURNS boolean LANGUAGE sql SECURITY INVOKER SET search_path='' AS $fn$ SELECT private.web_bank_service_card_terminal_647(p_business,p_order,p_revision,p_attempt,p_payment,p_gateway,p_account,p_intent,p_reference,p_amount,p_currency,p_evidence,p_result,p_observed,p_response_digest) $fn$;
ALTER FUNCTION public.svc_web_bank_card_terminal_647(uuid,uuid,integer,uuid,uuid,text,text,text,text,numeric,text,uuid,text,timestamptz,text) OWNER TO postgres;
REVOKE ALL ON FUNCTION public.svc_web_bank_card_terminal_647(uuid,uuid,integer,uuid,uuid,text,text,text,text,numeric,text,uuid,text,timestamptz,text) FROM PUBLIC,anon,authenticated,service_role;
GRANT EXECUTE ON FUNCTION public.svc_web_bank_card_terminal_647(uuid,uuid,integer,uuid,uuid,text,text,text,text,numeric,text,uuid,text,timestamptz,text) TO service_role;
ALTER FUNCTION private.web_bank_direct_refund_guard_647() OWNER TO postgres;
REVOKE ALL ON FUNCTION private.web_bank_direct_refund_guard_647() FROM PUBLIC,anon,authenticated,service_role;
ALTER FUNCTION private.web_bank_direct_refund_commit_647() OWNER TO postgres;
REVOKE ALL ON FUNCTION private.web_bank_direct_refund_commit_647() FROM PUBLIC,anon,authenticated,service_role;
ALTER FUNCTION private.web_bank_service_refund_mode_647(uuid,uuid) OWNER TO postgres;
REVOKE ALL ON FUNCTION private.web_bank_service_refund_mode_647(uuid,uuid) FROM PUBLIC,anon,authenticated,service_role;
GRANT EXECUTE ON FUNCTION private.web_bank_service_refund_mode_647(uuid,uuid) TO service_role;
CREATE OR REPLACE FUNCTION public.svc_web_bank_refund_mode_647(p_business uuid, p_payment uuid)
RETURNS boolean LANGUAGE sql SECURITY INVOKER SET search_path='' AS $fn$ SELECT private.web_bank_service_refund_mode_647(p_business,p_payment) $fn$;
ALTER FUNCTION public.svc_web_bank_refund_mode_647(uuid,uuid) OWNER TO postgres;
REVOKE ALL ON FUNCTION public.svc_web_bank_refund_mode_647(uuid,uuid) FROM PUBLIC,anon,authenticated,service_role;
GRANT EXECUTE ON FUNCTION public.svc_web_bank_refund_mode_647(uuid,uuid) TO service_role;
ALTER FUNCTION private.web_bank_service_receipt_contact_647(uuid,uuid,uuid) OWNER TO postgres;
REVOKE ALL ON FUNCTION private.web_bank_service_receipt_contact_647(uuid,uuid,uuid) FROM PUBLIC,anon,authenticated,service_role;
GRANT EXECUTE ON FUNCTION private.web_bank_service_receipt_contact_647(uuid,uuid,uuid) TO service_role;
CREATE OR REPLACE FUNCTION public.svc_web_bank_receipt_contact_647(p_business uuid, p_order uuid, p_payment uuid)
RETURNS jsonb LANGUAGE sql SECURITY INVOKER SET search_path='' AS $fn$ SELECT private.web_bank_service_receipt_contact_647(p_business,p_order,p_payment) $fn$;
ALTER FUNCTION public.svc_web_bank_receipt_contact_647(uuid,uuid,uuid) OWNER TO postgres;
REVOKE ALL ON FUNCTION public.svc_web_bank_receipt_contact_647(uuid,uuid,uuid) FROM PUBLIC,anon,authenticated,service_role;
GRANT EXECUTE ON FUNCTION public.svc_web_bank_receipt_contact_647(uuid,uuid,uuid) TO service_role;
ALTER FUNCTION private.web_bank_service_notification_claim_647(uuid,integer) OWNER TO postgres;
REVOKE ALL ON FUNCTION private.web_bank_service_notification_claim_647(uuid,integer) FROM PUBLIC,anon,authenticated,service_role;
GRANT EXECUTE ON FUNCTION private.web_bank_service_notification_claim_647(uuid,integer) TO service_role;
CREATE OR REPLACE FUNCTION public.svc_web_bank_notification_claim_647(p_lease uuid, p_limit integer)
RETURNS jsonb LANGUAGE sql SECURITY INVOKER SET search_path='' AS $fn$ SELECT private.web_bank_service_notification_claim_647(p_lease,p_limit) $fn$;
ALTER FUNCTION public.svc_web_bank_notification_claim_647(uuid,integer) OWNER TO postgres;
REVOKE ALL ON FUNCTION public.svc_web_bank_notification_claim_647(uuid,integer) FROM PUBLIC,anon,authenticated,service_role;
GRANT EXECUTE ON FUNCTION public.svc_web_bank_notification_claim_647(uuid,integer) TO service_role;
ALTER FUNCTION private.web_bank_service_notification_complete_647(uuid,uuid) OWNER TO postgres;
REVOKE ALL ON FUNCTION private.web_bank_service_notification_complete_647(uuid,uuid) FROM PUBLIC,anon,authenticated,service_role;
GRANT EXECUTE ON FUNCTION private.web_bank_service_notification_complete_647(uuid,uuid) TO service_role;
CREATE OR REPLACE FUNCTION public.svc_web_bank_notification_complete_647(p_proof uuid, p_lease uuid)
RETURNS boolean LANGUAGE sql SECURITY INVOKER SET search_path='' AS $fn$ SELECT private.web_bank_service_notification_complete_647(p_proof,p_lease) $fn$;
ALTER FUNCTION public.svc_web_bank_notification_complete_647(uuid,uuid) OWNER TO postgres;
REVOKE ALL ON FUNCTION public.svc_web_bank_notification_complete_647(uuid,uuid) FROM PUBLIC,anon,authenticated,service_role;
GRANT EXECUTE ON FUNCTION public.svc_web_bank_notification_complete_647(uuid,uuid) TO service_role;
DO $verify$
DECLARE f record; r record;
BEGIN
 FOR f IN SELECT p.oid,p.proname,p.prosecdef,p.proconfig,p.proowner,n.nspname
   FROM pg_proc p JOIN pg_namespace n ON n.oid=p.pronamespace
   WHERE (n.nspname='private' AND p.proname LIKE 'web_bank_%_647')
      OR (n.nspname='public' AND p.proname LIKE 'svc_web_bank_%_647')
 LOOP
   IF f.prosecdef IS DISTINCT FROM (f.nspname='private') OR f.proowner<>'postgres'::regrole
      OR f.proconfig IS DISTINCT FROM ARRAY['search_path=""']::text[]
      OR has_function_privilege('anon',f.oid,'EXECUTE') OR has_function_privilege('authenticated',f.oid,'EXECUTE')
      OR has_function_privilege('service_role',f.oid,'EXECUTE') IS DISTINCT FROM
       (f.nspname='public' OR f.proname LIKE 'web_bank_service_%_647')
      OR EXISTS(SELECT 1 FROM pg_proc p,LATERAL aclexplode(COALESCE(p.proacl,acldefault('f',p.proowner))) a
        WHERE p.oid=f.oid AND (a.grantee NOT IN (p.proowner,'service_role'::regrole) OR a.is_grantable))
   THEN RAISE EXCEPTION 'M647 authority drift %',f.proname; END IF;
 END LOOP;
 FOR r IN SELECT c.oid,c.relname,c.relrowsecurity FROM pg_class c JOIN pg_namespace n ON n.oid=c.relnamespace
   WHERE n.nspname='private' AND c.relkind='r' AND c.relname LIKE 'web_bank_%_647'
 LOOP
   IF NOT r.relrowsecurity OR has_table_privilege('anon',r.oid,'SELECT,INSERT,UPDATE,DELETE,TRUNCATE,REFERENCES,TRIGGER')
     OR has_table_privilege('authenticated',r.oid,'SELECT,INSERT,UPDATE,DELETE,TRUNCATE,REFERENCES,TRIGGER')
     OR has_table_privilege('service_role',r.oid,'SELECT,INSERT,UPDATE,DELETE,TRUNCATE,REFERENCES,TRIGGER')
   THEN RAISE EXCEPTION 'M647 table authority drift %',r.relname; END IF;
 END LOOP;
END $verify$;
COMMIT;
