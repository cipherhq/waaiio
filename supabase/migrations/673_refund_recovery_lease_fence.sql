-- M673: retain ordinary recovered-send lease through result; fence immutable provider scope.
-- Preserve original cutoff, canonical approval and payout-stop authority. No new refund route.
BEGIN;
DO $before$
DECLARE f pg_catalog.pg_proc%ROWTYPE; sig text; expected text;
BEGIN
 FOR sig,expected IN SELECT * FROM (VALUES
   ('public.claim_refund_dispatch(uuid,uuid)','ab3a219c8f1ebd5e977b3100bd300dd192e1958581dc7fa0aafb538c0cc685e6'),
   ('public.recover_interrupted_dispatch(uuid)','00b311d2a1d4ea5aaa62413318c60dfaa4eb4612c3275571f7fafac6a0e340ab'),
   ('public.recover_ambiguous_refund(uuid)','180e149427461580e15f5350d9a1290be746013b0ec46555c8349400ad617b0a'),
   ('private.claim_refund_dispatch_gated(uuid,uuid,boolean)','260da44eb05678cf49f1b8798b64ec5eb31e2ab1fb3fbc467f4f42b504832d77')
 ) x(signature,body_hash) LOOP
   SELECT * INTO STRICT f FROM pg_catalog.pg_proc WHERE oid=sig::regprocedure;
   IF pg_catalog.encode(pg_catalog.sha256(pg_catalog.convert_to(f.prosrc,'UTF8')),'hex')<>expected
     OR NOT f.prosecdef OR f.proowner<>'postgres'::regrole OR f.proconfig IS DISTINCT FROM ARRAY['search_path=""']
     OR pg_catalog.has_function_privilege('anon',f.oid,'EXECUTE') OR pg_catalog.has_function_privilege('authenticated',f.oid,'EXECUTE') THEN
     RAISE EXCEPTION 'M673 predecessor drift: %',sig;
   END IF;
 END LOOP;
END $before$;
ALTER TABLE public.refunds ADD COLUMN recovery_dispatch_token uuid;
REVOKE INSERT (recovery_dispatch_token), UPDATE (recovery_dispatch_token) ON public.refunds FROM PUBLIC,anon,authenticated,service_role;

-- Legacy and current callers share the same eligibility and original clock anchor.
CREATE OR REPLACE FUNCTION private.acquire_refund_recovery_673(p_refund_id uuid,p_mode text,p_prior uuid,p_versioned boolean)
RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path='' AS $$
DECLARE r public.refunds%ROWTYPE; v_token uuid; v_business uuid; v_now timestamptz;
BEGIN
 SELECT business_id INTO v_business FROM public.refunds WHERE id=p_refund_id;
 IF NOT FOUND THEN RETURN jsonb_build_object('recovered',false,'reason','refund_not_found'); END IF;
 PERFORM accounting_private.accounting_business_lock(v_business);
 SELECT * INTO r FROM public.refunds WHERE id=p_refund_id AND business_id=v_business FOR UPDATE;
 v_now:=clock_timestamp();
 IF NOT FOUND THEN RETURN jsonb_build_object('recovered',false,'reason','refund_not_found'); END IF;
 IF r.recovery_dispatch_token IS DISTINCT FROM p_prior OR (NOT p_versioned AND r.recovery_dispatch_token IS NOT NULL) OR r.finalized_at IS NOT NULL THEN
   RETURN jsonb_build_object('recovered',false,'reason','refund_moved');
 END IF;
 IF p_mode='interrupted' AND (r.status<>'pending' OR r.dispatched_at IS NULL) THEN
   RETURN jsonb_build_object('recovered',false,'reason','not_interrupted');
 ELSIF p_mode='ambiguous' AND r.status<>'provider_ambiguous' THEN
   RETURN jsonb_build_object('recovered',false,'reason','not_ambiguous');
 ELSIF p_mode NOT IN ('interrupted','ambiguous') OR p_mode IS NULL THEN
   RETURN jsonb_build_object('recovered',false,'reason','invalid_mode');
 END IF;
 IF r.gateway IS NULL OR r.gateway NOT IN ('stripe','paypal') THEN
   RETURN jsonb_build_object('recovered',false,'reason','gateway_not_replay_safe');
 END IF;
 IF r.dispatched_at IS NULL OR r.dispatched_at<=v_now-INTERVAL '23 hours' THEN
   RETURN jsonb_build_object('recovered',false,'reason','replay_window_expired');
 END IF;
 IF r.recovery_claimed_at>v_now-INTERVAL '5 minutes' OR (r.status='pending' AND r.dispatched_at>v_now-INTERVAL '5 minutes') THEN
   RETURN jsonb_build_object('recovered',false,'reason','recovery_lease_active');
 END IF;
 v_token:=gen_random_uuid();
 UPDATE public.refunds SET status='pending',recovery_token=v_token,recovery_claimed_at=v_now WHERE id=r.id;
 RETURN jsonb_build_object('recovered',true,'recovery_token',v_token,'refund_id',r.id);
END $$;

CREATE OR REPLACE FUNCTION public.recover_interrupted_dispatch(p_refund_id uuid)
RETURNS jsonb LANGUAGE sql SECURITY DEFINER SET search_path='' AS $$
 SELECT private.acquire_refund_recovery_673(p_refund_id,'interrupted',NULL,false)
$$;
CREATE OR REPLACE FUNCTION public.recover_ambiguous_refund(p_refund_id uuid)
RETURNS jsonb LANGUAGE sql SECURITY DEFINER SET search_path='' AS $$
 SELECT private.acquire_refund_recovery_673(p_refund_id,'ambiguous',NULL,false)
$$;


CREATE OR REPLACE FUNCTION private.claim_refund_dispatch_673(p_refund_id uuid, p_recovery_token uuid, p_prior uuid, p_versioned boolean)
 RETURNS TABLE(claimed boolean, refund_id uuid, payment_id uuid, amount numeric, gateway text, gateway_reference text, refund_type text, is_direct_split boolean, connect_account_id text, provider_connection_id text)
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO ''
AS $function$
DECLARE v_refund RECORD; v_business UUID;
BEGIN
  -- M571: shop lock first, before the refund row (one lock order with payouts).
  SELECT r.business_id INTO v_business FROM public.refunds r WHERE r.id = p_refund_id;
  IF v_business IS NOT NULL THEN
    PERFORM accounting_private.accounting_business_lock(v_business);
  END IF;

  IF p_recovery_token IS NOT NULL THEN
    -- Consume the single-use recovery capability but retain its in-flight timestamp.
    -- PRESERVE dispatched_at: the replay-safety window is anchored to the FIRST
    -- provider dispatch, never refreshed by recovery/replay claims. This prevents
    -- repeated recoveries from extending eligibility beyond the provider's idempotency
    -- window (e.g., Stripe's 24h key pruning).
    UPDATE public.refunds r
    SET recovery_token = NULL,
        recovery_dispatch_token = CASE WHEN p_versioned THEN p_recovery_token ELSE r.recovery_dispatch_token END
    WHERE r.id = p_refund_id AND r.status = 'pending' AND r.recovery_token = p_recovery_token
      AND r.recovery_claimed_at > clock_timestamp() - INTERVAL '5 minutes'
      AND r.dispatched_at > clock_timestamp() - INTERVAL '23 hours'
      AND r.recovery_dispatch_token IS NOT DISTINCT FROM p_prior
      AND (p_versioned OR r.recovery_dispatch_token IS NULL)
    RETURNING r.id, r.payment_id, r.amount, r.gateway, r.refund_type, r.is_direct_split, r.connect_account_id, r.provider_connection_id
    INTO v_refund;
  ELSE
    -- Normal claim: pending + never dispatched
    UPDATE public.refunds r
    SET dispatched_at = clock_timestamp()
    WHERE r.id = p_refund_id AND r.status = 'pending' AND r.dispatched_at IS NULL AND r.recovery_token IS NULL AND r.recovery_dispatch_token IS NULL
    RETURNING r.id, r.payment_id, r.amount, r.gateway, r.refund_type, r.is_direct_split, r.connect_account_id, r.provider_connection_id
    INTO v_refund;
  END IF;

  IF NOT FOUND THEN
    claimed := false; RETURN NEXT; RETURN;
  END IF;

  claimed := true;
  refund_id := v_refund.id; payment_id := v_refund.payment_id; amount := v_refund.amount;
  gateway := v_refund.gateway; refund_type := v_refund.refund_type; is_direct_split := v_refund.is_direct_split;
  connect_account_id := v_refund.connect_account_id; provider_connection_id := v_refund.provider_connection_id;

  SELECT p.gateway_reference INTO gateway_reference FROM public.payments p WHERE p.id = v_refund.payment_id;

  -- M571: stop at sending. A refund never fails because of a payout: a failed
  -- stop is rolled back on its own and recorded; claim, approve, release and
  -- confirm re-check the amount before money leaves.
  BEGIN
    PERFORM private.stop_payouts_for_refund(v_refund.id);
  EXCEPTION WHEN OTHERS THEN
    INSERT INTO public.admin_audit_logs (actor_id, action, entity_type, entity_id, details)
    VALUES (NULL, 'payout_stop_failed', 'refund', v_refund.id, jsonb_build_object('sqlstate', SQLSTATE, 'message', SQLERRM));
  END;
  RETURN NEXT;
END;
$function$;

CREATE OR REPLACE FUNCTION public.claim_refund_dispatch(p_refund_id uuid, p_recovery_token uuid DEFAULT NULL::uuid)
 RETURNS TABLE(claimed boolean, refund_id uuid, payment_id uuid, amount numeric, gateway text, gateway_reference text, refund_type text, is_direct_split boolean, connect_account_id text, provider_connection_id text)
 LANGUAGE sql SECURITY DEFINER SET search_path = ''
AS $function$
 SELECT * FROM private.claim_refund_dispatch_673(p_refund_id,p_recovery_token,NULL,false)
$function$;

CREATE OR REPLACE FUNCTION private.claim_refund_dispatch_gated_673(p_refund_id uuid, p_recovery_token uuid, p_gate boolean, p_prior uuid, p_versioned boolean)
 RETURNS TABLE(claimed boolean, refund_id uuid, payment_id uuid, amount numeric, gateway text, gateway_reference text, refund_type text, is_direct_split boolean, connect_account_id text, provider_connection_id text, awaiting_approval boolean)
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO ''
AS $function$
-- M609: goods cap (the Waaiio Delivery part of a payment is never a merchant refund).
-- M573: the refund gate (first sending of a shop refund of a Waaiio-held sale).
DECLARE
  v record; v_currency text; v_debt numeric; v_after numeric; v_fee_only boolean;
BEGIN
  IF p_gate IS NULL THEN RAISE EXCEPTION 'refund_gate_flag_required'; END IF;
  SELECT x.business_id INTO v FROM public.refunds x WHERE x.id = p_refund_id;
  IF FOUND AND p_gate AND p_recovery_token IS NULL THEN
    PERFORM accounting_private.accounting_business_lock(v.business_id);
    SELECT x.id, x.business_id, x.payment_id, x.amount, x.gateway, x.refund_type, x.is_direct_split, x.connect_account_id,
           x.provider_connection_id, x.status, x.dispatched_at, x.recovery_token, x.approved_at, x.initiated_by_role
      INTO v FROM public.refunds x WHERE x.id = p_refund_id FOR UPDATE;
    IF v.status = 'pending' AND v.dispatched_at IS NULL AND v.recovery_token IS NULL AND v.approved_at IS NULL
       AND v.initiated_by_role IS DISTINCT FROM 'admin'
       AND EXISTS (SELECT 1 FROM public.platform_fees fr WHERE fr.payment_id = v.payment_id
                     AND fr.business_id = v.business_id AND fr.is_direct_transfer = false) THEN
      SELECT pay.currency INTO v_currency FROM public.payments pay WHERE pay.id = v.payment_id;
      v_debt := CASE WHEN v_currency ~ '^[A-Z]{3}$' THEN private.refund_gate_debt(v.business_id, v_currency) END;
      IF v_debt IS NULL THEN
        -- The figures cannot be worked out: the refund is not held (no payout
        -- is made while they are refused); the reason is recorded.
        INSERT INTO public.admin_audit_logs (actor_id, action, entity_type, entity_id, details)
        VALUES (NULL, 'refund_gate_skipped', 'refund', v.id,
                jsonb_build_object('reason', CASE WHEN v_currency ~ '^[A-Z]{3}$'
                                                  THEN private.payout_figures(v.business_id, v_currency)->>'refused'
                                                  ELSE 'currency_review' END));
      ELSE
        v_after := v_debt + private.refund_owed_effect(v.id);
        IF v_after < 0 THEN
          v_fee_only := COALESCE((SELECT COALESCE(pay.refund_amount, 0) + v.amount >= pay.amount - COALESCE(pay.waaiio_delivery_amount, 0) FROM public.payments pay WHERE pay.id = v.payment_id)
                                 AND NOT private.sale_paid_out(v.payment_id)
                                 AND v_after + private.fee_only_allowance(v.business_id, v_currency, v.id) >= 0, false);
          IF NOT v_fee_only THEN
            UPDATE public.refunds SET status = 'awaiting_approval' WHERE id = v.id;
            -- Held back from now: open payouts are re-checked (a refund never fails because of a payout).
            BEGIN
              PERFORM private.stop_payouts_for_refund(v.id);
            EXCEPTION WHEN OTHERS THEN
              INSERT INTO public.admin_audit_logs (actor_id, action, entity_type, entity_id, details)
              VALUES (NULL, 'payout_stop_failed', 'refund', v.id, jsonb_build_object('sqlstate', SQLSTATE, 'message', SQLERRM));
            END;
            INSERT INTO public.admin_audit_logs (actor_id, action, entity_type, entity_id, details)
            VALUES (NULL, 'refund_waiting_for_approval', 'refund', v.id,
                    jsonb_build_object('business_id', v.business_id, 'currency', v_currency, 'amount', v.amount, 'owing_after', -v_after));
            RETURN QUERY SELECT false, v.id, v.payment_id, v.amount, v.gateway, NULL::text, v.refund_type, v.is_direct_split,
                                v.connect_account_id, v.provider_connection_id, true;
            RETURN;
          END IF;
        END IF;
      END IF;
    END IF;
  END IF;
  RETURN QUERY SELECT c.claimed, c.refund_id, c.payment_id, c.amount, c.gateway, c.gateway_reference, c.refund_type,
                      c.is_direct_split, c.connect_account_id, c.provider_connection_id, false
                 FROM private.claim_refund_dispatch_673(p_refund_id, p_recovery_token, p_prior, p_versioned) c;
END
$function$;

CREATE OR REPLACE FUNCTION private.claim_refund_dispatch_gated(p_refund_id uuid, p_recovery_token uuid, p_gate boolean)
 RETURNS TABLE(claimed boolean, refund_id uuid, payment_id uuid, amount numeric, gateway text, gateway_reference text, refund_type text, is_direct_split boolean, connect_account_id text, provider_connection_id text, awaiting_approval boolean)
 LANGUAGE sql SECURITY DEFINER SET search_path = ''
AS $function$
 SELECT * FROM private.claim_refund_dispatch_gated_673(p_refund_id,p_recovery_token,p_gate,NULL,false)
$function$;

-- Verify the exact original payment and connected-account binding. The credential
-- revision is the existing M651 DB-generated opaque revision, never a secret.
CREATE OR REPLACE FUNCTION private.refund_recovery_scope_673(p_refund_id uuid,p_business_id uuid,p_payment_id uuid)
RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path='' AS $$
DECLARE r public.refunds%ROWTYPE; p public.payments%ROWTYPE; c public.business_payment_credentials%ROWTYPE;
 a public.payout_accounts%ROWTYPE; v_locator text; v_destination text; v_revision text; v_kind text;
BEGIN
 SELECT * INTO r FROM public.refunds WHERE id=p_refund_id AND business_id=p_business_id AND payment_id=p_payment_id FOR UPDATE;
 IF NOT FOUND OR r.gateway NOT IN ('stripe','paypal') OR r.gateway IS NULL OR r.is_direct_split OR r.finalized_at IS NOT NULL THEN RETURN NULL; END IF;
 SELECT * INTO p FROM public.payments WHERE id=p_payment_id AND business_id=p_business_id FOR SHARE;
 IF NOT FOUND OR p.gateway IS DISTINCT FROM r.gateway OR p.status NOT IN ('success','refunded')
   OR p.gateway_reference IS NULL OR btrim(p.gateway_reference)='' OR p.currency !~ '^[A-Z]{3}$' OR p.currency IS NULL
   OR r.amount<=0 OR r.amount>p.amount-COALESCE(p.waaiio_delivery_amount,0)-COALESCE(p.refund_amount,0)
   OR p.metadata->>'dva'='true' OR p.metadata->>'byo'='true' OR p.metadata->>'payment_origin'='byo'
   OR r.provider_connection_id IS DISTINCT FROM NULLIF(p.metadata->>'provider_connection_id','')
   OR r.connect_account_id IS DISTINCT FROM NULLIF(p.metadata->>'connect_account_id','')
 THEN RETURN NULL; END IF;
 v_locator:=r.provider_connection_id;
 v_destination:=r.connect_account_id;
 IF v_locator IS NOT NULL THEN
   IF v_locator !~ '^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$' THEN RETURN NULL; END IF;
   SELECT * INTO c FROM public.business_payment_credentials WHERE id=v_locator::uuid FOR SHARE;
   IF FOUND THEN
     IF c.business_id IS DISTINCT FROM p_business_id OR c.gateway IS DISTINCT FROM r.gateway OR c.is_active IS DISTINCT FROM true
        OR c.connection_type IS DISTINCT FROM 'connect' OR r.gateway<>'stripe' OR v_destination IS NULL
        OR c.connect_account_id IS DISTINCT FROM v_destination THEN RETURN NULL; END IF;
     v_revision:=c.web_bank_revision_651::text; v_kind:='credential';
   ELSE
     SELECT * INTO a FROM public.payout_accounts WHERE id=v_locator::uuid FOR SHARE;
     IF NOT FOUND OR a.business_id IS DISTINCT FROM p_business_id OR a.gateway IS DISTINCT FROM r.gateway OR a.is_active IS DISTINCT FROM true
        OR r.gateway<>'stripe' OR v_destination IS NULL OR a.stripe_account_id IS DISTINCT FROM v_destination THEN RETURN NULL; END IF;
     v_revision:=a.updated_at::text; v_kind:='payout_account';
   END IF;
 ELSIF v_destination IS NOT NULL THEN
   -- An historical destination without a provable linked route is not replay authority.
   RETURN NULL;
 END IF;
 IF p.metadata->>'payment_origin'='connect' AND v_destination IS NULL THEN RETURN NULL; END IF;
 RETURN jsonb_build_object('business_id',r.business_id,'payment_id',p.id,'gateway',r.gateway,
   'gateway_reference',p.gateway_reference,'currency',p.currency,'amount',r.amount,'payment_amount',p.amount,
   'reason',r.reason,'refund_type',r.refund_type,'dispatched_at',r.dispatched_at,'connection_id',v_locator,
   'destination',v_destination,'locator_kind',v_kind,'credential_revision',v_revision,
   'payment_origin',p.metadata->>'payment_origin','provider_account_id',p.metadata->>'provider_account_id',
   'payment_authority_version',p.payment_authority_version,'goods_delivery_amount',p.waaiio_delivery_amount,
   'tax_allocation',r.tax_allocation);
END $$;

-- The new path acquires and consumes the recovery capability in one transaction.
-- The same gated claim retains the lease, original dispatch time and payout protection.
CREATE OR REPLACE FUNCTION public.svc_claim_refund_recovery_673(p_refund_id uuid,p_business_id uuid,p_payment_id uuid,
 p_prior uuid,p_mode text,p_hourly boolean)
RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path='' AS $$
DECLARE r public.refunds%ROWTYPE; v_scope jsonb; v_rec jsonb; v_token uuid; v_claim record;
BEGIN
 PERFORM accounting_private.accounting_business_lock(p_business_id);
 SELECT * INTO r FROM public.refunds WHERE id=p_refund_id AND business_id=p_business_id AND payment_id=p_payment_id FOR UPDATE;
 IF NOT FOUND OR p_hourly IS NULL OR (p_hourly AND (p_mode IS DISTINCT FROM 'interrupted' OR r.approved_at IS NULL
   OR r.provider_refund_id IS NOT NULL OR r.dispatched_at IS NULL OR r.dispatched_at>clock_timestamp()-INTERVAL '15 minutes')) THEN
   RETURN jsonb_build_object('claimed',false,'reason','refund_scope'); END IF;
 v_scope:=private.refund_recovery_scope_673(p_refund_id,p_business_id,p_payment_id);
 IF v_scope IS NULL THEN RETURN jsonb_build_object('claimed',false,'reason','refund_scope'); END IF;
 v_rec:=private.acquire_refund_recovery_673(p_refund_id,p_mode,p_prior,true);
 IF v_rec->>'recovered' IS DISTINCT FROM 'true' THEN RETURN jsonb_build_object('claimed',false,'reason',v_rec->>'reason'); END IF;
 v_token:=(v_rec->>'recovery_token')::uuid;
 SELECT * INTO STRICT v_claim FROM private.claim_refund_dispatch_gated_673(p_refund_id,v_token,true,p_prior,true);
 IF v_claim.claimed IS DISTINCT FROM true THEN RAISE EXCEPTION 'refund_recovery_claim_moved'; END IF;
 RETURN jsonb_build_object('claimed',true,'token',v_token,'scope',v_scope);
END $$;

CREATE OR REPLACE FUNCTION public.svc_guard_refund_recovery_673(p_refund_id uuid,p_token uuid,p_scope jsonb)
RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path='' AS $$
DECLARE r public.refunds%ROWTYPE; v_scope jsonb; v_remaining numeric;
BEGIN
 IF p_token IS NULL OR p_scope IS NULL THEN RETURN jsonb_build_object('allowed',false); END IF;
 PERFORM accounting_private.accounting_business_lock((p_scope->>'business_id')::uuid);
 v_scope:=private.refund_recovery_scope_673(p_refund_id,(p_scope->>'business_id')::uuid,(p_scope->>'payment_id')::uuid);
 SELECT * INTO r FROM public.refunds WHERE id=p_refund_id FOR UPDATE;
 IF NOT FOUND OR v_scope IS NULL OR v_scope IS DISTINCT FROM p_scope OR r.status<>'pending'
   OR r.recovery_dispatch_token IS DISTINCT FROM p_token OR r.recovery_token IS NOT NULL OR r.recovery_claimed_at IS NULL THEN
   RETURN jsonb_build_object('allowed',false); END IF;
 v_remaining:=floor(extract(epoch FROM (least(r.recovery_claimed_at+INTERVAL '5 minutes',r.dispatched_at+INTERVAL '23 hours')-clock_timestamp()))*1000);
 IF v_remaining<=20000 THEN RETURN jsonb_build_object('allowed',false); END IF;
 RETURN jsonb_build_object('allowed',true,'remaining_ms',v_remaining);
END $$;

-- Classify exactly one attempt. A genuine result may arrive after expiry, but
-- only the current pending, un-replaced marker can classify. Preserve history.
CREATE OR REPLACE FUNCTION public.svc_record_refund_recovery_673(p_refund_id uuid,p_token uuid,p_scope jsonb,
 p_outcome text,p_provider_id text,p_provider_status text,p_gateway_reference text,p_response jsonb)
RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path='' AS $$
DECLARE r public.refunds%ROWTYPE; v_scope jsonb; v_state text; v_conflict boolean; v_proof boolean;
BEGIN
 IF p_token IS NULL OR p_scope IS NULL THEN RETURN jsonb_build_object('recorded',false); END IF;
 PERFORM accounting_private.accounting_business_lock((p_scope->>'business_id')::uuid);
 v_scope:=private.refund_recovery_scope_673(p_refund_id,(p_scope->>'business_id')::uuid,(p_scope->>'payment_id')::uuid);
 SELECT * INTO r FROM public.refunds WHERE id=p_refund_id FOR UPDATE;
 IF NOT FOUND OR v_scope IS NULL OR v_scope IS DISTINCT FROM p_scope OR r.status<>'pending'
   OR r.recovery_dispatch_token IS DISTINCT FROM p_token OR r.recovery_token IS NOT NULL OR r.recovery_claimed_at IS NULL THEN
   RETURN jsonb_build_object('recorded',false); END IF;
 v_proof:=NULLIF(btrim(p_provider_id),'') IS NOT NULL AND p_response->>'id' IS NOT DISTINCT FROM p_provider_id
   AND p_response->>'status' IS NOT DISTINCT FROM p_provider_status AND NULLIF(btrim(p_provider_status),'') IS NOT NULL
   AND (p_gateway_reference IS NULL OR p_gateway_reference=p_provider_id);
 v_conflict:=(r.provider_refund_id IS NOT NULL AND p_provider_id IS NOT NULL AND r.provider_refund_id<>p_provider_id)
   OR EXISTS(SELECT 1 FROM public.refunds x WHERE x.gateway=r.gateway AND x.provider_refund_id=p_provider_id AND x.id<>r.id);
 IF v_conflict OR p_outcome NOT IN ('terminal_success','terminal_failure','provider_pending','transport_unknown') OR p_outcome IS NULL THEN
   v_state:='provider_ambiguous';
 ELSIF p_outcome IN ('terminal_success','provider_pending') AND (NOT v_proof
    OR p_gateway_reference IS DISTINCT FROM p_provider_id OR NOT COALESCE(CASE WHEN r.gateway='stripe' THEN
     (p_outcome='terminal_success' AND p_provider_status='succeeded') OR (p_outcome='provider_pending' AND p_provider_status IN ('pending','requires_action'))
     ELSE (p_outcome='terminal_success' AND p_provider_status='COMPLETED') OR (p_outcome='provider_pending' AND p_provider_status='PENDING') END,false)) THEN
   v_state:='provider_ambiguous';
 ELSIF p_outcome='terminal_failure' AND (NOT v_proof OR NOT COALESCE(CASE WHEN r.gateway='stripe' THEN p_provider_status IN ('failed','canceled') ELSE p_provider_status='CANCELLED' END,false)
    OR (r.provider_refund_id IS NOT NULL AND p_provider_id IS DISTINCT FROM r.provider_refund_id)) THEN
   v_state:='provider_ambiguous';
 ELSE v_state:=CASE p_outcome WHEN 'terminal_success' THEN 'provider_success_unfinalized' WHEN 'provider_pending' THEN 'provider_pending'
   WHEN 'terminal_failure' THEN 'failed' ELSE 'provider_ambiguous' END; END IF;
 UPDATE public.refunds SET status=v_state,recovery_claimed_at=NULL,
   provider_refund_id=COALESCE(r.provider_refund_id,CASE WHEN NOT v_conflict AND v_proof THEN NULLIF(btrim(p_provider_id),'') END),
   provider_status=CASE WHEN NOT v_proof OR v_conflict OR (r.provider_refund_id IS NOT NULL AND p_provider_id IS DISTINCT FROM r.provider_refund_id) THEN r.provider_status ELSE COALESCE(p_provider_status,r.provider_status) END,
   gateway_refund_reference=CASE WHEN NOT v_proof OR v_conflict OR (r.provider_refund_id IS NOT NULL AND p_provider_id IS DISTINCT FROM r.provider_refund_id) THEN r.gateway_refund_reference ELSE COALESCE(p_gateway_reference,r.gateway_refund_reference) END,
   gateway_response=COALESCE(r.gateway_response,'{}'::jsonb)||CASE WHEN v_conflict THEN jsonb_build_object('recovery_review','conflicting_provider_identity') ELSE COALESCE(p_response,'{}'::jsonb) END
 WHERE id=r.id;
 RETURN jsonb_build_object('recorded',true,'state',v_state);
END $$;

CREATE OR REPLACE FUNCTION public.svc_mark_refund_unknown_673(p_refund_id uuid,p_business_id uuid,p_payment_id uuid,
 p_prior uuid,p_provider_id text,p_reason text)
RETURNS boolean LANGUAGE plpgsql SECURITY DEFINER SET search_path='' AS $$
DECLARE r public.refunds%ROWTYPE;
BEGIN
 PERFORM accounting_private.accounting_business_lock(p_business_id);
 SELECT * INTO r FROM public.refunds WHERE id=p_refund_id AND business_id=p_business_id AND payment_id=p_payment_id FOR UPDATE;
 IF NOT FOUND OR r.status<>'pending' OR r.finalized_at IS NOT NULL OR r.dispatched_at IS NULL
   OR r.recovery_dispatch_token IS DISTINCT FROM p_prior OR r.provider_refund_id IS DISTINCT FROM p_provider_id
   OR r.recovery_claimed_at>clock_timestamp()-INTERVAL '5 minutes' OR r.dispatched_at>clock_timestamp()-INTERVAL '5 minutes'
   OR EXISTS(SELECT 1 FROM public.payments p WHERE p.id=r.payment_id AND p.metadata->>'dva'='true') THEN RETURN false; END IF;
 IF NOT COALESCE((p_reason='status_write_failed_after_provider_answer' AND r.provider_refund_id IS NOT NULL)
   OR (p_reason='replay_window_expired' AND r.gateway IN ('stripe','paypal') AND r.dispatched_at<=clock_timestamp()-INTERVAL '23 hours')
   OR (p_reason='interrupted_dispatch_tier2' AND (r.gateway IS NULL OR r.gateway NOT IN ('stripe','paypal'))),false) THEN RETURN false; END IF;
 UPDATE public.refunds SET status='provider_ambiguous',recovery_token=NULL,recovery_claimed_at=NULL,
   gateway_response=COALESCE(r.gateway_response,'{}'::jsonb)||jsonb_build_object('error',p_reason) WHERE id=r.id;
 RETURN true;
END $$;

-- Direct writes by the pre-M673 deployment cannot overwrite versioned history.
-- Existing owner-scoped canonical reconciliation/finalization still works.
CREATE OR REPLACE FUNCTION private.guard_refund_recovery_673()
RETURNS trigger LANGUAGE plpgsql SECURITY INVOKER SET search_path='' AS $$
BEGIN
 IF current_user IN ('service_role','authenticated','anon') AND
    (NEW.status,NEW.provider_refund_id,NEW.provider_status,NEW.gateway_refund_reference,NEW.gateway_response,NEW.recovery_token,NEW.recovery_claimed_at,NEW.recovery_dispatch_token,NEW.dispatched_at)
    IS DISTINCT FROM
    (OLD.status,OLD.provider_refund_id,OLD.provider_status,OLD.gateway_refund_reference,OLD.gateway_response,OLD.recovery_token,OLD.recovery_claimed_at,OLD.recovery_dispatch_token,OLD.dispatched_at)
 THEN
   IF OLD.recovery_dispatch_token IS NOT NULL OR NEW.recovery_dispatch_token IS NOT NULL THEN
     RAISE EXCEPTION 'refund_recovery_authority_required';
   END IF;
   IF (NEW.recovery_token,NEW.recovery_claimed_at,NEW.dispatched_at) IS DISTINCT FROM (OLD.recovery_token,OLD.recovery_claimed_at,OLD.dispatched_at) THEN
     RAISE EXCEPTION 'refund_recovery_authority_required';
   END IF;
   IF OLD.gateway IN ('stripe','paypal') AND OLD.dispatched_at IS NOT NULL THEN
     IF OLD.finalized_at IS NOT NULL OR OLD.status<>'pending' THEN
       RAISE EXCEPTION 'refund_result_already_classified';
     END IF;
     IF OLD.status='pending' AND NEW.status IN ('provider_ambiguous','provider_pending','provider_success_unfinalized','failed') THEN
       NEW.recovery_claimed_at:=NULL;
       NEW.recovery_token:=NULL;
     END IF;
   END IF;
 END IF;
 RETURN NEW;
END $$;
CREATE TRIGGER guard_refund_recovery_673 BEFORE UPDATE ON public.refunds FOR EACH ROW EXECUTE FUNCTION private.guard_refund_recovery_673();

-- Legacy hourly passes gateway_response explicitly, even when the cutoff reason
-- is identical to the existing JSON. A genuine legacy unknown outcome writes
-- status alone and may retain that previous JSON; do not confuse the two.
CREATE OR REPLACE FUNCTION private.guard_refund_legacy_cutoff_673()
RETURNS trigger LANGUAGE plpgsql SECURITY INVOKER SET search_path='' AS $$
BEGIN
 IF current_user IN ('service_role','authenticated','anon') AND OLD.recovery_dispatch_token IS NULL
   AND OLD.gateway IN ('stripe','paypal') AND OLD.status='pending' AND NEW.status='provider_ambiguous'
   AND NEW.gateway_response->>'error' IN ('status_write_failed_after_provider_answer','replay_window_expired','interrupted_dispatch_tier2')
   AND (OLD.recovery_claimed_at>clock_timestamp()-INTERVAL '5 minutes' OR OLD.dispatched_at>clock_timestamp()-INTERVAL '5 minutes') THEN
   RAISE EXCEPTION 'refund_recovery_lease_active';
 END IF;
 RETURN NEW;
END $$;
CREATE TRIGGER guard_refund_legacy_cutoff_673 BEFORE UPDATE OF gateway_response ON public.refunds
 FOR EACH ROW EXECUTE FUNCTION private.guard_refund_legacy_cutoff_673();

REVOKE ALL ON FUNCTION private.acquire_refund_recovery_673(uuid,text,uuid,boolean),
 private.claim_refund_dispatch_673(uuid,uuid,uuid,boolean), private.claim_refund_dispatch_gated_673(uuid,uuid,boolean,uuid,boolean),
 private.refund_recovery_scope_673(uuid,uuid,uuid), private.guard_refund_recovery_673(), private.guard_refund_legacy_cutoff_673() FROM PUBLIC,anon,authenticated,service_role;
REVOKE ALL ON FUNCTION public.svc_claim_refund_recovery_673(uuid,uuid,uuid,uuid,text,boolean),public.svc_guard_refund_recovery_673(uuid,uuid,jsonb),
 public.svc_record_refund_recovery_673(uuid,uuid,jsonb,text,text,text,text,jsonb),public.svc_mark_refund_unknown_673(uuid,uuid,uuid,uuid,text,text) FROM PUBLIC,anon,authenticated,service_role;
GRANT EXECUTE ON FUNCTION public.svc_claim_refund_recovery_673(uuid,uuid,uuid,uuid,text,boolean),public.svc_guard_refund_recovery_673(uuid,uuid,jsonb),
 public.svc_record_refund_recovery_673(uuid,uuid,jsonb,text,text,text,text,jsonb),public.svc_mark_refund_unknown_673(uuid,uuid,uuid,uuid,text,text) TO service_role;
COMMIT;
