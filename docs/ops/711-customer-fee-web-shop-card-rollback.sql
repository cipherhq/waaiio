-- ROLLBACK for M711 (the managed web-shop card charge carries the passed-on payment fee, #1608@r6).
-- Apply as a reviewed migration, with the Owner's authorization, AFTER the application has been
-- reverted to a build that calls public.svc_web_bank_card_prepare_651 with nine arguments.
--
-- ORDER (#1608@r5 S3.6). M711 rewrote functions that M647 and M651 created, and M651's own rollback
-- (docs/ops/651-web-bank-provider-credential-fence-rollback.sql) grants EXECUTE on the seven-argument
-- prepare pair that M711 drops. So this script MUST run BEFORE M651's rollback and before any later
-- in-place rewrite of the same functions; run in the other order, M651's rollback fails on a missing
-- function. It restores the definitions exactly as they stand at 6f9e948ac, the SHA M711 was written
-- against, and it is idempotent.
--
-- GRANTS ON THE SUPERSEDED SEVEN-ARGUMENT PAIR, raised as a review question and settled by
-- measurement: they are REVOKEd and never granted below because that is the pre-M711 state, not an
-- omission. On a chain that never had M711, pg_proc.proacl for both
-- private.web_bank_service_card_prepare_647(uuid,uuid,integer,uuid,text,uuid,text) and
-- public.svc_web_bank_card_prepare_647(same) is {postgres=X/postgres} — owner only, no service_role
-- EXECUTE — and this script reproduces exactly that. Adding a GRANT EXECUTE … TO service_role here
-- would make the rollback diverge from the state it claims to restore, and would widen execute
-- access on a wrapper that no caller uses. M651's rollback grants that pair because it restores an
-- older state in which the seven-argument wrapper was the live one; that is its business, not this
-- script's, which is why this one must run first.
BEGIN;

DO $guard$
BEGIN
  IF EXISTS (SELECT 1 FROM pg_proc p JOIN pg_namespace n ON n.oid=p.pronamespace
    WHERE n.nspname IN ('private','public') AND p.proname LIKE '%card_prepare%'
      AND pg_get_function_identity_arguments(p.oid) LIKE '%p_customer_fee numeric%'
      AND p.oid NOT IN (
        'private.web_bank_service_card_prepare_647(uuid,uuid,integer,uuid,text,uuid,text,numeric,numeric,uuid)'::regprocedure,
        'private.web_bank_service_card_prepare_651(uuid,uuid,integer,uuid,text,uuid,text,jsonb,uuid,numeric,numeric,uuid)'::regprocedure,
        'public.svc_web_bank_card_prepare_651(uuid,uuid,integer,uuid,text,uuid,text,jsonb,uuid,numeric,numeric,uuid)'::regprocedure))
  THEN RAISE EXCEPTION 'M711 rollback refused: a later dependent prepare authority exists'; END IF;
END $guard$;

-- 1. The pre-M711 definitions, verbatim from M647 and M651.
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

CREATE OR REPLACE FUNCTION public.svc_web_bank_card_prepare_647(p_business uuid, p_order uuid, p_revision integer, p_customer uuid, p_digest text, p_request uuid, p_account text)
RETURNS jsonb LANGUAGE sql SECURITY INVOKER SET search_path='' AS $fn$ SELECT private.web_bank_service_card_prepare_647(p_business,p_order,p_revision,p_customer,p_digest,p_request,p_account) $fn$;

CREATE OR REPLACE FUNCTION private.web_bank_service_card_prepare_651(p_business uuid,p_order uuid,p_revision integer,
  p_customer uuid,p_digest text,p_request uuid,p_account text,p_route jsonb,p_credential_revision uuid)
RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path='' AS $$
DECLARE t public.web_order_tenders%ROWTYPE; market public.countries%ROWTYPE; r private.web_bank_card_routes_647%ROWTYPE;
  result jsonb; v_attempt uuid; v_stored uuid;
BEGIN
  t:=private.web_bank_customer_lock_647(p_business,p_order,p_customer,p_digest);
  IF t.order_id IS NULL OR t.revision IS DISTINCT FROM p_revision OR t.method<>'card' OR t.state<>'open' OR p_request IS NULL THEN RETURN NULL; END IF;
  market:=private.web_tender_market_640(p_business);
  IF market.code IS NULL OR NOT private.web_bank_attested_route_651(p_business,market.payment_gateway,p_account,p_route,p_credential_revision) THEN RETURN NULL; END IF;
  SELECT * INTO r FROM private.web_bank_card_routes_647 WHERE order_id=p_order AND revision=p_revision AND request_id=p_request;
  IF FOUND THEN
    SELECT credential_revision INTO v_stored FROM private.web_bank_card_credential_fences_651 WHERE attempt_id=r.attempt_id;
    IF NOT FOUND OR private.web_bank_frozen_route_651(r.attempt_id) IS DISTINCT FROM p_route OR v_stored IS DISTINCT FROM p_credential_revision THEN RETURN NULL; END IF;
  END IF;
  result:=private.web_bank_service_card_prepare_647(p_business,p_order,p_revision,p_customer,p_digest,p_request,p_account);
  IF result->>'attempt_id' IS NULL THEN RETURN result; END IF;
  v_attempt:=(result->>'attempt_id')::uuid;
  IF private.web_bank_frozen_route_651(v_attempt) IS DISTINCT FROM p_route THEN RAISE EXCEPTION 'managed_card_attestation_prepare_race'; END IF;
  INSERT INTO private.web_bank_card_credential_fences_651(attempt_id,credential_revision) VALUES(v_attempt,p_credential_revision)
    ON CONFLICT(attempt_id) DO NOTHING;
  RETURN result;
END;
$$;

CREATE OR REPLACE FUNCTION public.svc_web_bank_card_prepare_651(p_business uuid,p_order uuid,p_revision integer,p_customer uuid,p_digest text,p_request uuid,p_account text,p_route jsonb,p_credential_revision uuid)
RETURNS jsonb LANGUAGE sql SECURITY INVOKER SET search_path='' AS $fn$ SELECT private.web_bank_service_card_prepare_651(p_business,p_order,p_revision,p_customer,p_digest,p_request,p_account,p_route,p_credential_revision) $fn$;

-- 2. The authority M647 and M651 left on them.
ALTER FUNCTION private.web_bank_service_card_prepare_647(uuid,uuid,integer,uuid,text,uuid,text) OWNER TO postgres;
REVOKE ALL ON FUNCTION private.web_bank_service_card_prepare_647(uuid,uuid,integer,uuid,text,uuid,text) FROM PUBLIC,anon,authenticated,service_role;
ALTER FUNCTION public.svc_web_bank_card_prepare_647(uuid,uuid,integer,uuid,text,uuid,text) OWNER TO postgres;
REVOKE ALL ON FUNCTION public.svc_web_bank_card_prepare_647(uuid,uuid,integer,uuid,text,uuid,text) FROM PUBLIC,anon,authenticated,service_role;
ALTER FUNCTION private.web_bank_service_card_prepare_651(uuid,uuid,integer,uuid,text,uuid,text,jsonb,uuid) OWNER TO postgres;
REVOKE ALL ON FUNCTION private.web_bank_service_card_prepare_651(uuid,uuid,integer,uuid,text,uuid,text,jsonb,uuid) FROM PUBLIC,anon,authenticated,service_role;
GRANT EXECUTE ON FUNCTION private.web_bank_service_card_prepare_651(uuid,uuid,integer,uuid,text,uuid,text,jsonb,uuid) TO service_role;
ALTER FUNCTION public.svc_web_bank_card_prepare_651(uuid,uuid,integer,uuid,text,uuid,text,jsonb,uuid) OWNER TO postgres;
REVOKE ALL ON FUNCTION public.svc_web_bank_card_prepare_651(uuid,uuid,integer,uuid,text,uuid,text,jsonb,uuid) FROM PUBLIC,anon,authenticated,service_role;
GRANT EXECUTE ON FUNCTION public.svc_web_bank_card_prepare_651(uuid,uuid,integer,uuid,text,uuid,text,jsonb,uuid) TO service_role;

-- 2b. The status payload loses the order total again (#1608@r6 S3.1c). An in-place body rewrite,
-- same signature, so there is nothing to drop: this restores M647's exact current text. It must run
-- before any later in-place rewrite of the same function, for the reason in this file's header.
CREATE OR REPLACE FUNCTION private.web_bank_service_status_647(p_business uuid, p_order uuid, p_customer uuid, p_digest text)
 RETURNS jsonb
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO ''
AS $function$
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
$function$;

ALTER FUNCTION private.web_bank_service_status_647(uuid,uuid,uuid,text) OWNER TO postgres;
REVOKE ALL ON FUNCTION private.web_bank_service_status_647(uuid,uuid,uuid,text) FROM PUBLIC,anon,authenticated,service_role;
GRANT EXECUTE ON FUNCTION private.web_bank_service_status_647(uuid,uuid,uuid,text) TO service_role;

-- 3. The M711 signatures go, so no caller can pass a line into a reverted chain.
DROP FUNCTION IF EXISTS public.svc_web_bank_card_prepare_651(uuid,uuid,integer,uuid,text,uuid,text,jsonb,uuid,numeric,numeric,uuid);
DROP FUNCTION IF EXISTS private.web_bank_service_card_prepare_651(uuid,uuid,integer,uuid,text,uuid,text,jsonb,uuid,numeric,numeric,uuid);
DROP FUNCTION IF EXISTS private.web_bank_service_card_prepare_647(uuid,uuid,integer,uuid,text,uuid,text,numeric,numeric,uuid);

COMMIT;
