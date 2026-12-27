-- M711: the managed web-shop card charge carries the passed-on payment fee (#1608@r5, F1-F7, S1-S9).
-- Approved requirements: issue #1608 revision r5, both req-reviewers APPROVED; parent contract
-- "Pass the payment fee on to its customer" r6 (sha256
-- ca99d6d3e2f583f0b8978857333571c5678feb593ea46e4c916f69b83d8ee8a2).
--
-- Everything stays OFF. No country carries an "allowed" reading and no shop can be switched on
-- (M706), so public.customer_fee_shop_settings has no enabled row, the application's writer always
-- answers "no line", p_customer_fee is always NULL here, and every figure below is exactly what it
-- is today for every payment that exists or can be made.
--
-- WHAT CHANGES (approach (C), #1608@r5 S3.1b): the application computes the line with
-- resolveCustomerFeeForPayment and passes it, the goods figure it computed it for, and the config
-- version it pinned, into prepare. The database stores; it never computes the line (S2).
--   * private.web_bank_service_card_prepare_647 gains three parameters, accepts or refuses the line,
--     and writes ONE computed total (sale + line) to the attempt, the M644 provider binding and
--     public.payments, with the line in the column and in fee_basis (S2.2, M709).
--   * private.web_bank_service_card_prepare_651 passes the three values through; its public wrapper
--     public.svc_web_bank_card_prepare_651 takes them from the application.
--   * The superseded overloads are dropped, so no path can write a payment row while ignoring the
--     line (S3.1a, asserted over pg_proc at the end of this migration).
--
-- ORDER MATTERS (S3.1b). private.web_tender_payment_guard_640, the BEFORE INSERT trigger on
-- public.payments (M640 §394, final-state body M644:1035-1110), refuses an insert whose amount is
-- not the claimed attempt's, and private.managed_web_payment_identity then refuses any later change
-- to that amount. So the attempt is moved to the total BETWEEN the claim and the payment INSERT.
-- Every other reader of that figure -- web_tender_bind_card_640 (M640:672), web_tender_card_winner_640
-- (M640:799), card_dispatch_647 (M647:542), card_context_647 (M647:632), card_terminal_647
-- (M647:657) and its web_card_terminal_observe_644 delegate (M644:791) -- is an equality against the
-- same total and therefore still passes unchanged. M640 and M644 are NOT modified.
--
-- WHAT DOES NOT CHANGE: private.web_bank_fee_647 still answers to the sale alone, so Waaiio's own
-- fee and the provider split arrangement are untouched; this migration changes no split figure.
-- A taxable order carries no line (F3) and keeps today's figures exactly. The v0 fee policy can
-- never carry one (S5). The replay branch, the attestation fence, dispatch, context, terminal,
-- release and recovery are untouched.
--
-- DB-002: both rewritten private functions keep SECURITY DEFINER, owner postgres and search_path '';
-- the public wrapper keeps SECURITY INVOKER with the same search_path, and EXECUTE stays revoked
-- from PUBLIC, anon and authenticated and granted only to service_role, exactly as M647 and M651
-- left them. DB-001/DB-006: no extension call. No new table, so no RLS decision.
-- ROLLBACK: docs/ops/711-customer-fee-web-shop-card-rollback.sql, as a reviewed migration. It
-- restores the M651-chain definitions as they stand at 6f9e948ac and must run BEFORE any later
-- in-place rewrite of the same functions. Revert the app first.
BEGIN;

-- 1. The inner prepare, rewritten from its current text (M647) with the three new parameters.
CREATE OR REPLACE FUNCTION private.web_bank_service_card_prepare_647(p_business uuid,p_order uuid,p_revision integer,
  p_customer uuid,p_digest text,p_request uuid,p_account text,p_customer_fee numeric,p_fee_goods numeric,p_fee_config uuid)
RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path='' AS $$
DECLARE t public.web_order_tenders%ROWTYPE; o public.orders%ROWTYPE; market public.countries%ROWTYPE;
  a public.web_order_card_attempts%ROWTYPE; r private.web_bank_card_routes_647%ROWTYPE; v_route jsonb; v_fee jsonb; v_tax jsonb;
  v_tax_fee jsonb; v_payload jsonb; v_meta jsonb; v_claim jsonb; v_payment uuid; v_attempt uuid; v_intent text; v_launch_fee numeric;
  v_line numeric; v_total numeric;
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
 -- The passed-on payment fee (#1608 F1, S2, S2.1, S5). The application computed it; this function
 -- only accepts or refuses it, and never recomputes it. Every condition below must hold, or the
 -- charge is the sale alone and no line is stored (F5, fail closed):
 --   the goods figure the line was computed for is the total this function itself read (S2.1);
 --   the fee policy is v1 and the application pinned the same config version this payment pins (S5);
 --   the line is positive, below the sale, and already rounded to the two decimals the column holds.
 v_line:=NULL;
 IF p_customer_fee IS NOT NULL AND (v_fee->>'version')::integer=1
    AND p_fee_config IS NOT NULL AND p_fee_config=(v_fee->>'config_version_id')::uuid
    AND p_fee_goods IS NOT DISTINCT FROM o.total_amount
    AND p_customer_fee>0 AND p_customer_fee<o.total_amount AND round(p_customer_fee,2)=p_customer_fee
 THEN v_line:=p_customer_fee; END IF;
 -- One computed total, used for every amount this function stores (S2.2). Until the tax authority
 -- has answered it is the sale alone, because a taxable order never carries a line (F3) and its
 -- payment row is created by public.reserve_merchant_tax_payment_980 from v_payload.
 v_total:=o.total_amount;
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
 v_payload:=jsonb_build_object('business_id',p_business,'order_id',p_order,'user_id',t.customer_user_id,'amount',v_total,
   'currency',market.currency_code,'gateway',market.payment_gateway,'gateway_reference',v_intent,'payment_authority_version',1,
   'fee_policy_version',(v_fee->>'version')::integer,'config_version_id',v_fee->>'config_version_id','transaction_category','ordering',
   'fee_basis',v_fee->'basis','metadata',v_meta);
 v_tax:=public.reserve_merchant_tax_payment_980(v_payload);
 IF (v_tax->>'taxable')::boolean IS TRUE THEN
   IF COALESCE((v_tax->>'reused')::boolean,false) OR v_tax->'payment'->>'id' IS NULL THEN RAISE EXCEPTION 'managed_tax_reservation_not_fresh'; END IF;
   v_payment:=(v_tax->'payment'->>'id')::uuid;
   -- A taxable order carries no line (F3): the figures above are the sale, exactly as before M711.
   v_line:=NULL;
 ELSE
   -- The charge, once, for every row that records it (S2.2). The attempt is moved to it BEFORE the
   -- payment INSERT, because private.web_tender_payment_guard_640 (M644) refuses an insert whose
   -- amount is not the attempt's: after the INSERT there is nothing left to correct (S3.1b).
   IF v_line IS NOT NULL THEN
     v_total:=round(o.total_amount+v_line,2);
     UPDATE public.web_order_card_attempts SET amount=v_total
       WHERE id=v_attempt AND business_id=p_business AND order_id=p_order AND revision=p_revision
         AND state='pre_dispatch' AND payment_id IS NULL;
     IF NOT FOUND THEN RAISE EXCEPTION 'managed_card_fee_attempt_unmoved'; END IF;
   END IF;
   INSERT INTO public.payments(business_id,order_id,user_id,amount,currency,gateway,gateway_reference,status,
     payment_authority_version,fee_policy_version,config_version_id,transaction_category,fee_basis,provider_init_state,metadata,
     customer_fee_amount)
   VALUES(p_business,p_order,t.customer_user_id,v_total,market.currency_code,market.payment_gateway,v_intent,'pending',1,
     (v_fee->>'version')::integer,(v_fee->>'config_version_id')::uuid,'ordering',
     CASE WHEN v_line IS NULL THEN NULLIF(v_fee->'basis','null'::jsonb)
       ELSE COALESCE(NULLIF(v_fee->'basis','null'::jsonb),'{}'::jsonb)||jsonb_build_object('customer_fee_amount',v_line) END,
     'pre_dispatch',v_meta,v_line)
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
   (v_route->>'provider_connection_id')::uuid,v_route->>'payout_destination',v_total,market.currency_code);
 INSERT INTO private.web_bank_card_routes_647(attempt_id,request_id,business_id,order_id,revision,locator_kind,locator_id,payment_id,
   account_identity,metadata_connection_id,payout_destination,byo_platform_subaccount,payment_origin,launch_fee)
 VALUES(v_attempt,p_request,p_business,p_order,p_revision,v_route->>'locator_kind',(v_route->>'locator_id')::uuid,v_payment,
   p_account,(v_route->>'provider_connection_id')::uuid,v_route->>'payout_destination',v_route->>'byo_platform_subaccount',v_route->>'payment_origin',v_launch_fee);
 RETURN jsonb_build_object('attempt_id',v_attempt,'payment_id',v_payment,'state','pre_dispatch','fee_total',v_launch_fee);
END;
$$;

-- 2. The attested-route caller passes the three values through, unchanged otherwise (M651).
CREATE OR REPLACE FUNCTION private.web_bank_service_card_prepare_651(p_business uuid,p_order uuid,p_revision integer,
  p_customer uuid,p_digest text,p_request uuid,p_account text,p_route jsonb,p_credential_revision uuid,
  p_customer_fee numeric,p_fee_goods numeric,p_fee_config uuid)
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
  result:=private.web_bank_service_card_prepare_647(p_business,p_order,p_revision,p_customer,p_digest,p_request,p_account,
    p_customer_fee,p_fee_goods,p_fee_config);
  IF result->>'attempt_id' IS NULL THEN RETURN result; END IF;
  v_attempt:=(result->>'attempt_id')::uuid;
  IF private.web_bank_frozen_route_651(v_attempt) IS DISTINCT FROM p_route THEN RAISE EXCEPTION 'managed_card_attestation_prepare_race'; END IF;
  INSERT INTO private.web_bank_card_credential_fences_651(attempt_id,credential_revision) VALUES(v_attempt,p_credential_revision)
    ON CONFLICT(attempt_id) DO NOTHING;
  RETURN result;
END;
$$;

-- 3. The public wrapper the application calls.
CREATE OR REPLACE FUNCTION public.svc_web_bank_card_prepare_651(p_business uuid,p_order uuid,p_revision integer,p_customer uuid,p_digest text,p_request uuid,p_account text,p_route jsonb,p_credential_revision uuid,p_customer_fee numeric,p_fee_goods numeric,p_fee_config uuid)
RETURNS jsonb LANGUAGE sql SECURITY INVOKER SET search_path='' AS $fn$ SELECT private.web_bank_service_card_prepare_651(p_business,p_order,p_revision,p_customer,p_digest,p_request,p_account,p_route,p_credential_revision,p_customer_fee,p_fee_goods,p_fee_config) $fn$;

-- 4. Authority on the new signatures, exactly as M647 and M651 set it on the old ones (DB-002).
ALTER FUNCTION private.web_bank_service_card_prepare_647(uuid,uuid,integer,uuid,text,uuid,text,numeric,numeric,uuid) OWNER TO postgres;
REVOKE ALL ON FUNCTION private.web_bank_service_card_prepare_647(uuid,uuid,integer,uuid,text,uuid,text,numeric,numeric,uuid) FROM PUBLIC,anon,authenticated,service_role;
GRANT EXECUTE ON FUNCTION private.web_bank_service_card_prepare_647(uuid,uuid,integer,uuid,text,uuid,text,numeric,numeric,uuid) TO service_role;
ALTER FUNCTION private.web_bank_service_card_prepare_651(uuid,uuid,integer,uuid,text,uuid,text,jsonb,uuid,numeric,numeric,uuid) OWNER TO postgres;
REVOKE ALL ON FUNCTION private.web_bank_service_card_prepare_651(uuid,uuid,integer,uuid,text,uuid,text,jsonb,uuid,numeric,numeric,uuid) FROM PUBLIC,anon,authenticated,service_role;
GRANT EXECUTE ON FUNCTION private.web_bank_service_card_prepare_651(uuid,uuid,integer,uuid,text,uuid,text,jsonb,uuid,numeric,numeric,uuid) TO service_role;
ALTER FUNCTION public.svc_web_bank_card_prepare_651(uuid,uuid,integer,uuid,text,uuid,text,jsonb,uuid,numeric,numeric,uuid) OWNER TO postgres;
REVOKE ALL ON FUNCTION public.svc_web_bank_card_prepare_651(uuid,uuid,integer,uuid,text,uuid,text,jsonb,uuid,numeric,numeric,uuid) FROM PUBLIC,anon,authenticated,service_role;
GRANT EXECUTE ON FUNCTION public.svc_web_bank_card_prepare_651(uuid,uuid,integer,uuid,text,uuid,text,jsonb,uuid,numeric,numeric,uuid) TO service_role;

-- 4b. The goods figure the application computes the line for (#1608@r6 S3.1c). The application
-- cannot read public.orders: no role but postgres holds a privilege on it, so every read of that
-- table goes through a SECURITY DEFINER function. This one already reads the order row under the
-- customer's own business+order+customer+digest scope and already returns two of its columns; it
-- now also returns the order's own total, which is the figure that customer is about to pay.
-- An in-place body rewrite, same signature, one added key: no new overload, nothing dropped, and
-- public.svc_web_bank_status_647 delegates to it unchanged. Body is M647's current text verbatim.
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
    'checkout_url',a.checkout_url,'total_amount',o.total_amount);
END;
$function$;

ALTER FUNCTION private.web_bank_service_status_647(uuid,uuid,uuid,text) OWNER TO postgres;
REVOKE ALL ON FUNCTION private.web_bank_service_status_647(uuid,uuid,uuid,text) FROM PUBLIC,anon,authenticated,service_role;
GRANT EXECUTE ON FUNCTION private.web_bank_service_status_647(uuid,uuid,uuid,text) TO service_role;

-- 5. No path may write a managed card payment while ignoring the line (S3.1a). The old overloads go.
DROP FUNCTION IF EXISTS public.svc_web_bank_card_prepare_651(uuid,uuid,integer,uuid,text,uuid,text,jsonb,uuid);
DROP FUNCTION IF EXISTS private.web_bank_service_card_prepare_651(uuid,uuid,integer,uuid,text,uuid,text,jsonb,uuid);
DROP FUNCTION IF EXISTS public.svc_web_bank_card_prepare_647(uuid,uuid,integer,uuid,text,uuid,text);
DROP FUNCTION IF EXISTS private.web_bank_service_card_prepare_647(uuid,uuid,integer,uuid,text,uuid,text);

DO $assert$
DECLARE f record; v_count integer;
BEGIN
  -- S3.1a: exactly one prepare overload per name, and each carries the line parameters.
  FOR f IN SELECT n.nspname,p.proname,pg_get_function_identity_arguments(p.oid) AS args,p.prosecdef,p.proconfig,p.proowner,p.oid
    FROM pg_proc p JOIN pg_namespace n ON n.oid=p.pronamespace
    WHERE (n.nspname='private' AND p.proname IN ('web_bank_service_card_prepare_647','web_bank_service_card_prepare_651'))
       OR (n.nspname='public' AND p.proname IN ('svc_web_bank_card_prepare_647','svc_web_bank_card_prepare_651'))
  LOOP
    IF f.args NOT LIKE '%p_customer_fee numeric, p_fee_goods numeric, p_fee_config uuid' THEN
      RAISE EXCEPTION 'M711: % .% (%) can still write a payment without the line', f.nspname, f.proname, f.args;
    END IF;
    IF f.prosecdef IS DISTINCT FROM (f.nspname='private') OR f.proowner<>'postgres'::regrole
       OR f.proconfig IS DISTINCT FROM ARRAY['search_path=""']::text[]
       OR has_function_privilege('anon',f.oid,'EXECUTE') OR has_function_privilege('authenticated',f.oid,'EXECUTE')
       OR NOT has_function_privilege('service_role',f.oid,'EXECUTE') THEN
      RAISE EXCEPTION 'M711 authority drift on % .%', f.nspname, f.proname;
    END IF;
  END LOOP;
  SELECT count(*) INTO v_count FROM pg_proc p JOIN pg_namespace n ON n.oid=p.pronamespace
    WHERE (n.nspname='private' AND p.proname LIKE 'web_bank_service_card_prepare_6%')
       OR (n.nspname='public' AND p.proname LIKE 'svc_web_bank_card_prepare_6%');
  IF v_count<>3 THEN RAISE EXCEPTION 'M711: expected 3 prepare functions after the drops, found %', v_count; END IF;

  -- S3.1a, extended in r6: exactly one status function, its signature unchanged, its authority intact.
  SELECT count(*) INTO v_count FROM pg_proc p JOIN pg_namespace n ON n.oid=p.pronamespace
    WHERE n.nspname='private' AND p.proname='web_bank_service_status_647';
  IF v_count<>1 THEN RAISE EXCEPTION 'M711: expected exactly 1 private.web_bank_service_status_647, found %', v_count; END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_proc p JOIN pg_namespace n ON n.oid=p.pronamespace
    WHERE n.nspname='private' AND p.proname='web_bank_service_status_647'
      AND pg_get_function_identity_arguments(p.oid)='p_business uuid, p_order uuid, p_customer uuid, p_digest text'
      AND p.prosecdef AND p.proowner='postgres'::regrole
      AND p.proconfig=ARRAY['search_path=""']::text[]
      AND NOT has_function_privilege('anon',p.oid,'EXECUTE') AND NOT has_function_privilege('authenticated',p.oid,'EXECUTE')
      AND has_function_privilege('service_role',p.oid,'EXECUTE')
      AND pg_get_functiondef(p.oid) LIKE '%''total_amount'',o.total_amount%')
  THEN RAISE EXCEPTION 'M711: private.web_bank_service_status_647 signature, authority or payload drift'; END IF;
END $assert$;

COMMIT;
