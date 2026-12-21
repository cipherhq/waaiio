-- M671 pristine-only rollback. Preserve all authorized recovery/audit history after use.
BEGIN;
SET LOCAL lock_timeout='5s';
LOCK TABLE private.dva_held_recovery_grants_671 IN ACCESS EXCLUSIVE MODE;
DO $rollback$
BEGIN
 IF EXISTS(SELECT 1 FROM private.dva_held_recovery_grants_671) OR EXISTS(SELECT 1 FROM public.admin_step_up_authorizations WHERE action_type IN ('titan_dva_test_authorize_held_recovery','titan_dva_test_reconcile_held')) THEN RAISE EXCEPTION 'M671 recovery authorization history exists; retain the compatible forward migration'; END IF;
END $rollback$;
CREATE OR REPLACE FUNCTION private.dva_eligibility_657(p_business_id uuid,p_customer_id uuid) RETURNS jsonb
LANGUAGE plpgsql SECURITY DEFINER SET search_path='' AS $$
BEGIN
 RETURN jsonb_build_object('available',private.dva_eligible_657(p_business_id,p_customer_id));
END; $$;

CREATE OR REPLACE FUNCTION private.dva_issue_email_challenge_657(p_business_id uuid,p_customer_id uuid,p_phone text,p_email text,p_code_hash text)
RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path='' AS $$
DECLARE v_id uuid; v_email text:=lower(btrim(p_email)); v_limit integer;
BEGIN
 IF NOT private.dva_eligible_657(p_business_id,p_customer_id) OR NOT private.dva_phone_matches_657(p_customer_id,p_phone)
    OR v_email IS NULL OR length(v_email)>254 OR v_email !~ '^[^[:space:]@]+@[^[:space:]@]+\.[^[:space:]@]+$'
    OR v_email ~ '\.(invalid|test|example|localhost)$' OR v_email ~ '@whatsapp\.waaiio\.com$'
    OR p_code_hash IS NULL OR p_code_hash !~ '^[0-9a-f]{64}$' THEN
   RETURN jsonb_build_object('status','ineligible');
 END IF;
 IF EXISTS(SELECT 1 FROM private.dva_customer_allocations_657 WHERE verified_email=v_email AND customer_id<>p_customer_id)
    OR EXISTS(SELECT 1 FROM private.dva_customer_allocations_657 WHERE customer_id=p_customer_id AND verified_email<>v_email) THEN
   RETURN jsonb_build_object('status','ineligible');
 END IF;
 SELECT customer_daily_attempt_limit INTO v_limit FROM private.dva_rollout_657 WHERE singleton;
 IF (SELECT count(*) FROM private.dva_email_challenges_657 WHERE customer_id=p_customer_id AND issued_at>clock_timestamp()-interval '24 hours')>=v_limit THEN
   RETURN jsonb_build_object('status','limited');
 END IF;
 INSERT INTO private.dva_email_challenges_657(business_id,customer_id,phone,email,code_hash,expires_at)
 VALUES(p_business_id,p_customer_id,p_phone,v_email,p_code_hash,clock_timestamp()+interval '10 minutes') RETURNING id INTO v_id;
 RETURN jsonb_build_object('status','issued','challenge_id',v_id);
END; $$;

CREATE OR REPLACE FUNCTION private.dva_verify_email_challenge_657(p_business_id uuid,p_customer_id uuid,p_phone text,p_challenge_id uuid,p_code_hash text)
RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path='' AS $$
DECLARE c private.dva_email_challenges_657%ROWTYPE;
BEGIN
 IF NOT private.dva_eligible_657(p_business_id,p_customer_id) OR NOT private.dva_phone_matches_657(p_customer_id,p_phone) THEN
   RETURN jsonb_build_object('status','ineligible');
 END IF;
 SELECT * INTO c FROM private.dva_email_challenges_657 WHERE id=p_challenge_id AND business_id=p_business_id AND customer_id=p_customer_id AND phone=p_phone FOR UPDATE;
 IF NOT FOUND OR c.consumed_at IS NOT NULL OR c.expires_at<=clock_timestamp() OR c.failed_attempts>=5 THEN
   RETURN jsonb_build_object('status','invalid');
 END IF;
 IF p_code_hash IS DISTINCT FROM c.code_hash THEN
   IF c.verified_at IS NULL THEN UPDATE private.dva_email_challenges_657 SET failed_attempts=failed_attempts+1 WHERE id=c.id; END IF;
   RETURN jsonb_build_object('status','invalid');
 END IF;
 UPDATE private.dva_email_challenges_657 SET verified_at=COALESCE(verified_at,clock_timestamp()) WHERE id=c.id;
 RETURN jsonb_build_object('status','verified');
END; $$;

CREATE OR REPLACE FUNCTION private.dva_claim_provider_create_657(p_business_id uuid,p_customer_id uuid,p_account_id uuid,p_phone text)
RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path='' AS $$
DECLARE a public.customer_virtual_accounts%ROWTYPE; r private.dva_rollout_657%ROWTYPE;
BEGIN
 IF NOT private.dva_eligible_657(p_business_id,p_customer_id) OR NOT private.dva_phone_matches_657(p_customer_id,p_phone) THEN RETURN jsonb_build_object('status','unavailable'); END IF;
 SELECT * INTO a FROM public.customer_virtual_accounts WHERE id=p_account_id AND business_id=p_business_id AND customer_id=p_customer_id FOR UPDATE;
 IF NOT FOUND OR a.status<>'pending' OR a.paystack_customer_code IS NULL OR a.provider_create_started_at IS NOT NULL
    OR NOT EXISTS(SELECT 1 FROM private.virtual_account_seed_snapshots WHERE account_id=a.id AND verified_phone=p_phone)
    OR EXISTS(SELECT 1 FROM public.dva_consents WHERE customer_id=p_customer_id AND business_id=p_business_id AND action='withdraw')
 THEN RETURN jsonb_build_object('status','unavailable'); END IF;
 SELECT * INTO r FROM private.dva_rollout_657 WHERE singleton;
 IF a.provider_domain IS DISTINCT FROM r.provider_domain OR a.provider_integration_id IS DISTINCT FROM r.provider_integration_id THEN
  RETURN jsonb_build_object('status','unavailable');
 END IF;
 UPDATE public.customer_virtual_accounts SET provider_create_started_at=clock_timestamp(),updated_at=clock_timestamp() WHERE id=a.id;
 RETURN jsonb_build_object('status','claimed','account_id',a.id);
END; $$;

CREATE OR REPLACE FUNCTION private.dva_begin_657(p_business_id uuid,p_customer_id uuid,p_phone text,p_challenge_id uuid,
 p_first_name text,p_last_name text,p_consent_version text,p_consent_hash text,p_message_id text)
RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path='' AS $$
DECLARE r private.dva_rollout_657%ROWTYPE; c private.dva_email_challenges_657%ROWTYPE;
 a public.customer_virtual_accounts%ROWTYPE; v_consent uuid; v_id uuid; v_source text;
BEGIN
 IF NOT private.dva_eligible_657(p_business_id,p_customer_id) OR NOT private.dva_phone_matches_657(p_customer_id,p_phone) THEN RETURN jsonb_build_object('status','ineligible'); END IF;
 SELECT * INTO a FROM public.customer_virtual_accounts WHERE business_id=p_business_id AND customer_id=p_customer_id;
 IF FOUND THEN RETURN jsonb_build_object('status','existing','account_id',a.id,'account_status',a.status); END IF;
 SELECT * INTO c FROM private.dva_email_challenges_657 WHERE id=p_challenge_id AND business_id=p_business_id AND customer_id=p_customer_id AND phone=p_phone FOR UPDATE;
 IF NOT FOUND OR c.verified_at IS NULL OR c.consumed_at IS NOT NULL OR c.expires_at<=clock_timestamp() THEN RETURN jsonb_build_object('status','verification_required'); END IF;
 IF p_first_name IS NULL OR length(btrim(p_first_name)) NOT BETWEEN 1 AND 100 OR p_first_name ~ '[[:cntrl:]]'
    OR p_last_name IS NULL OR length(btrim(p_last_name)) NOT BETWEEN 1 AND 100 OR p_last_name ~ '[[:cntrl:]]'
    OR p_consent_version IS NULL OR length(btrim(p_consent_version)) NOT BETWEEN 1 AND 80 OR p_consent_version ~ '[[:cntrl:]]'
    OR p_consent_hash IS NULL OR p_consent_hash !~ '^[0-9a-f]{64}$'
    OR p_message_id IS NULL OR length(btrim(p_message_id)) NOT BETWEEN 1 AND 500 OR p_message_id ~ '[[:cntrl:]]' THEN
   RETURN jsonb_build_object('status','invalid');
 END IF;
 SELECT * INTO r FROM private.dva_rollout_657 WHERE singleton;
 -- Pending/unknown reservations consume capacity until provider-confirmed
 -- deactivation, preserving the limit even when a network response is lost.
 IF (SELECT count(*) FROM public.customer_virtual_accounts WHERE provider_domain=r.provider_domain
     AND provider_integration_id=r.provider_integration_id AND provider_deactivated_at IS NULL)>=r.integration_limit
    OR (SELECT count(*) FROM public.customer_virtual_accounts WHERE business_id=p_business_id
     AND created_at>clock_timestamp()-interval '1 hour')>=r.shop_hourly_limit THEN RETURN jsonb_build_object('status','limited'); END IF;
 IF EXISTS(SELECT 1 FROM public.dva_consents WHERE inbound_message_id=p_message_id) THEN RETURN jsonb_build_object('status','invalid'); END IF;
 IF EXISTS(SELECT 1 FROM private.dva_customer_allocations_657 WHERE verified_email=c.email AND customer_id<>p_customer_id) THEN RETURN jsonb_build_object('status','ineligible'); END IF;
 INSERT INTO private.dva_customer_allocations_657(customer_id,business_id,verified_email)
 VALUES(p_customer_id,p_business_id,c.email)
 ON CONFLICT(customer_id) DO NOTHING;
 IF NOT EXISTS(SELECT 1 FROM private.dva_customer_allocations_657 WHERE customer_id=p_customer_id AND business_id=p_business_id AND verified_email=c.email) THEN
   RETURN jsonb_build_object('status','ineligible');
 END IF;
 INSERT INTO public.dva_consents(business_id,customer_id,action,wording_version,wording_hash,phone,inbound_message_id)
 VALUES(p_business_id,p_customer_id,'agree',p_consent_version,p_consent_hash,p_phone,p_message_id) RETURNING id INTO v_consent;
 INSERT INTO public.customer_virtual_accounts(business_id,customer_id,consent_id,provider_domain,provider_integration_id,bank_slug)
 VALUES(p_business_id,p_customer_id,v_consent,r.provider_domain,r.provider_integration_id,
        CASE r.provider_domain WHEN 'test' THEN 'test-bank' ELSE 'titan-paystack' END) RETURNING id INTO v_id;
 SELECT CASE WHEN btrim(p.first_name)=btrim(p_first_name) AND btrim(p.last_name)=btrim(p_last_name)
   THEN 'profile' ELSE 'dv_w3' END INTO v_source FROM public.profiles p WHERE p.id=p_customer_id;
 INSERT INTO private.virtual_account_seed_snapshots(account_id,seed_first_name,seed_last_name,seed_source,verified_phone)
 VALUES(v_id,btrim(p_first_name),btrim(p_last_name),v_source,p_phone);
 UPDATE private.dva_email_challenges_657 SET consumed_at=clock_timestamp() WHERE id=c.id;
 -- Only the successful insert returns dispatch identity. A retry receives
 -- 'existing', never a second permission to create a provider account.
 RETURN jsonb_build_object('status','created','account_id',v_id,'first_name',btrim(p_first_name),'last_name',btrim(p_last_name),
 'email',c.email,'phone',p_phone,'country','NG','provider_domain',r.provider_domain,'provider_integration_id',r.provider_integration_id,
 'bank_slug',CASE r.provider_domain WHEN 'test' THEN 'test-bank' ELSE 'titan-paystack' END);
END; $$;

CREATE OR REPLACE FUNCTION private.dva_shop_eligible_664(p_business_id uuid) RETURNS boolean
LANGUAGE plpgsql VOLATILE SECURITY INVOKER SET search_path='' AS $$
DECLARE b public.businesses%ROWTYPE;
BEGIN
  SELECT * INTO b FROM public.businesses WHERE id=p_business_id FOR SHARE;
  IF NOT FOUND OR b.status IS DISTINCT FROM 'active' OR b.country_code IS DISTINCT FROM 'NG'
    OR b.payout_mode IS DISTINCT FROM 'platform_managed' OR COALESCE(b.messaging_suspended,false) THEN RETURN false; END IF;
  RETURN EXISTS(SELECT 1 FROM public.countries WHERE code='NG' AND currency_code='NGN' AND payment_gateway='paystack' AND is_active)
    AND NOT EXISTS(SELECT 1 FROM public.business_payment_credentials WHERE business_id=p_business_id AND is_active)
    AND EXISTS(SELECT 1 FROM public.payout_accounts WHERE business_id=p_business_id AND is_active AND gateway='paystack'
      AND verified_at IS NOT NULL AND subaccount_code IS NULL AND stripe_account_id IS NULL AND account_name IS NOT NULL
      AND account_number ~ '^[0-9]{10}$' AND bank_code IS NOT NULL);
END; $$;

CREATE OR REPLACE FUNCTION public.svc_dva_admin_status(p_admin_id uuid,p_session_id text) RETURNS jsonb
LANGUAGE plpgsql SECURITY DEFINER SET search_path='' AS $$
DECLARE c private.dva_test_authority_664%ROWTYPE; r private.dva_rollout_657%ROWTYPE; f private.dva_refund_config_662%ROWTYPE;
BEGIN
 IF NOT private.dva_admin_session_664(p_admin_id,p_session_id) THEN RAISE EXCEPTION 'dva_admin_required' USING ERRCODE='42501'; END IF;
 SELECT * INTO c FROM private.dva_test_authority_664 WHERE singleton;
 SELECT * INTO r FROM private.dva_rollout_657 WHERE singleton;
 SELECT * INTO f FROM private.dva_refund_config_662 WHERE singleton;
 RETURN jsonb_build_object('status','ok','test_business_id',c.business_id,'test_integration_id',c.integration_id,
   'test_provider_certified',r.provider_certified AND r.provider_domain='test' AND r.provider_integration_id=c.integration_id,
   'enrolled',EXISTS(SELECT 1 FROM private.dva_shop_enrollment_657 WHERE business_id=c.business_id AND enabled),
   'test_rollout_enabled',r.enabled AND r.provider_domain='test','acceptance_recorded',c.acceptance_sha256 IS NOT NULL,
   'refund_dispatch_certified',f.provider_certified,'live_activation','blocked','live_blockers',jsonb_build_array('provider_proofs','late_refund_authority','held_charge_accounting','live_acceptance'));
END; $$;

CREATE OR REPLACE FUNCTION public.svc_dva_checkout_hint(p_order_id uuid,p_business_id uuid,p_customer_id uuid,p_phone text)
RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path='' AS $$
DECLARE o public.orders%ROWTYPE; a jsonb; v_test_shop uuid;
BEGIN
 IF NOT private.dva_phone_matches_657(p_customer_id,p_phone) OR NOT private.dva_eligible_657(p_business_id,p_customer_id) THEN RETURN jsonb_build_object('status','unavailable'); END IF;
 SELECT business_id INTO v_test_shop FROM private.dva_test_authority_664 WHERE singleton;
 IF v_test_shop IS DISTINCT FROM p_business_id THEN RETURN jsonb_build_object('status','unavailable'); END IF;
 SELECT * INTO o FROM public.orders WHERE id=p_order_id AND business_id=p_business_id AND user_id=p_customer_id AND deleted_at IS NULL FOR SHARE;
 IF NOT FOUND OR o.status='cancelled' OR o.total_amount<=0 OR o.payment_due IS NOT NULL
   OR COALESCE(o.balance_amount,0)>0 AND o.balance_paid_at IS NULL
   OR EXISTS(SELECT 1 FROM public.waaiio_delivery_orders WHERE order_id=o.id)
   OR EXISTS(SELECT 1 FROM public.web_order_tenders WHERE order_id=o.id)
   OR EXISTS(SELECT 1 FROM public.order_stock_applications WHERE order_id=o.id AND reservation_class='committed')
   OR EXISTS(SELECT 1 FROM public.payments w WHERE
      (w.order_id=o.id OR w.metadata->>'order_id'=o.id::text OR EXISTS(SELECT 1 FROM public.order_stock_applications m WHERE m.order_id=o.id AND m.payment_id=w.id AND m.reservation_class='committed'))
      AND (w.status='success' OR w.gateway='direct' AND o.status='paid_pending_approval'
        OR w.status='refunded' AND EXISTS(SELECT 1 FROM public.order_stock_applications m WHERE m.order_id=o.id AND m.payment_id=w.id AND m.reservation_class='committed')))
 THEN RETURN jsonb_build_object('status','unavailable'); END IF;
 a:=private.dva_read_account_657(p_business_id,p_customer_id,p_phone);
 IF a->>'status'='active' THEN RETURN jsonb_build_object('status','active','account_number',a->>'account_number','bank_slug',a->>'bank_slug','total_amount',o.total_amount); END IF;
 IF a->>'status'='missing' THEN RETURN jsonb_build_object('status','missing'); END IF;
 RETURN jsonb_build_object('status','unavailable');
END; $$;

CREATE OR REPLACE FUNCTION public.svc_dva_ive_paid(p_order_id uuid,p_business_id uuid,p_customer_id uuid)
RETURNS jsonb LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path = '' AS $$
DECLARE p_id uuid; disposition text; duty_at timestamptz; finalized record;
BEGIN
  IF p_order_id IS NULL OR p_business_id IS NULL OR p_customer_id IS NULL OR NOT EXISTS (
    SELECT 1 FROM public.orders o WHERE o.id=p_order_id AND o.business_id=p_business_id AND o.user_id=p_customer_id
  ) THEN RETURN jsonb_build_object('status','invalid'); END IF;
  SELECT p.id,p.amount,o.reference_code INTO finalized FROM public.payments p
    JOIN public.orders o ON o.id=p.order_id
    JOIN public.virtual_account_transfers t ON t.applied_payment_id=p.id
    WHERE p.order_id=p_order_id AND p.business_id=p_business_id AND p.user_id=p_customer_id
      AND p.status='success' AND p.finalization_completed_at IS NOT NULL AND p.metadata->'dva'='true'::jsonb
      AND t.business_id=p_business_id AND t.customer_id=p_customer_id AND t.matched_order_id=p_order_id
    ORDER BY p.created_at,p.id LIMIT 1;
  IF FOUND THEN RETURN jsonb_build_object('status','finalized','amount',finalized.amount,'reference_code',finalized.reference_code); END IF;
  SELECT p.id INTO p_id FROM public.payments p WHERE p.order_id=p_order_id AND p.business_id=p_business_id
    AND p.user_id=p_customer_id AND p.status='success' AND p.finalization_completed_at IS NULL AND p.metadata->'dva'='true'::jsonb
    ORDER BY p.created_at,p.id LIMIT 1;
  IF NOT FOUND THEN RETURN jsonb_build_object('status','none'); END IF;
  SELECT t.state INTO disposition FROM public.virtual_account_transfers t WHERE t.applied_payment_id=p_id
    AND t.business_id=p_business_id AND t.customer_id=p_customer_id
    ORDER BY CASE t.state WHEN 'reversed' THEN 4 WHEN 'returned' THEN 3 WHEN 'returning' THEN 2 WHEN 'review' THEN 1 ELSE 0 END DESC,t.id LIMIT 1;
  IF disposition NOT IN ('review','returning','returned','reversed') OR disposition IS NULL THEN
    -- An existing but still unfinalized DVA credit is not a definitive unpaid order.
    RETURN jsonb_build_object('status','invalid');
  END IF;
  SELECT min(w.created_at) INTO duty_at FROM private.dva_w30_659 w JOIN public.virtual_account_transfers t ON t.id=w.transfer_id
    WHERE t.applied_payment_id=p_id AND t.business_id=p_business_id AND t.customer_id=p_customer_id;
  IF duty_at IS NULL THEN RETURN jsonb_build_object('status','invalid'); END IF;
  RETURN jsonb_build_object('status',disposition,'created_at',duty_at);
END;
$$;


CREATE OR REPLACE FUNCTION private.dva_receipt_guard_659()
 RETURNS trigger
 LANGUAGE plpgsql
 SET search_path TO ''
AS $function$
BEGIN
  IF TG_OP='DELETE' THEN RAISE EXCEPTION 'dva_receipt_history' USING ERRCODE='23514'; END IF;
  IF ROW(NEW.id,NEW.account_id,NEW.business_id,NEW.customer_id,NEW.provider_domain,NEW.provider_integration_id,
      NEW.paystack_transaction_id,NEW.provider_reference,NEW.paystack_customer_code,NEW.receiver_fingerprint,NEW.receiver_last4,
      NEW.amount_kobo,NEW.gateway_fee_kobo,NEW.currency,NEW.custody_route,NEW.paid_at,NEW.received_at,NEW.webhook_event_id)
    IS DISTINCT FROM ROW(OLD.id,OLD.account_id,OLD.business_id,OLD.customer_id,OLD.provider_domain,OLD.provider_integration_id,
      OLD.paystack_transaction_id,OLD.provider_reference,OLD.paystack_customer_code,OLD.receiver_fingerprint,OLD.receiver_last4,
      OLD.amount_kobo,OLD.gateway_fee_kobo,OLD.currency,OLD.custody_route,OLD.paid_at,OLD.received_at,OLD.webhook_event_id)
  THEN RAISE EXCEPTION 'dva_receipt_identity' USING ERRCODE='23514'; END IF;
  IF OLD.matched_order_id IS NOT NULL AND NEW.matched_order_id IS DISTINCT FROM OLD.matched_order_id
    OR OLD.applied_payment_id IS NOT NULL AND NEW.applied_payment_id IS DISTINCT FROM OLD.applied_payment_id
    OR OLD.late_payment_id IS NOT NULL AND NEW.late_payment_id IS DISTINCT FROM OLD.late_payment_id
    OR OLD.charge_bearer IS NOT NULL AND NEW.charge_bearer IS DISTINCT FROM OLD.charge_bearer
    OR NEW.apply_attempts<OLD.apply_attempts THEN RAISE EXCEPTION 'dva_receipt_decision_immutable' USING ERRCODE='23514'; END IF;
  -- Only a durable matching refund ledger can advance held money. Applied
  -- sales retain their paid state while their separate refund ledger advances.
  IF OLD.state IN ('held_unmatched','held_mismatch','held_order_type','refund_failed') AND NEW.state='returning'
    AND NEW.review_reason IS NULL AND ROW(NEW.applied_amount_kobo,NEW.applied_fee_kobo,NEW.matched_order_id,NEW.applied_payment_id,NEW.late_payment_id,NEW.charge_bearer,NEW.decision_reason)
      IS NOT DISTINCT FROM ROW(OLD.applied_amount_kobo,OLD.applied_fee_kobo,OLD.matched_order_id,OLD.applied_payment_id,OLD.late_payment_id,OLD.charge_bearer,OLD.decision_reason)
    AND EXISTS(SELECT 1 FROM public.virtual_account_refunds l WHERE l.transfer_id=OLD.id AND l.state='returning' AND l.purpose NOT IN ('sale','late'))
  THEN RETURN NEW; END IF;
  IF OLD.state='returning' AND NEW.state IN ('returned','refund_failed') AND NEW.review_reason IS NULL
    AND ROW(NEW.applied_amount_kobo,NEW.applied_fee_kobo,NEW.matched_order_id,NEW.applied_payment_id,NEW.late_payment_id,NEW.charge_bearer,NEW.decision_reason)
      IS NOT DISTINCT FROM ROW(OLD.applied_amount_kobo,OLD.applied_fee_kobo,OLD.matched_order_id,OLD.applied_payment_id,OLD.late_payment_id,OLD.charge_bearer,OLD.decision_reason)
    AND EXISTS(SELECT 1 FROM public.virtual_account_refunds l WHERE l.transfer_id=OLD.id AND l.state=NEW.state AND l.purpose NOT IN ('sale','late'))
  THEN RETURN NEW; END IF;
  IF OLD.state <> 'received' THEN
    IF OLD.state IN ('applied','late') AND NEW.state='review' AND NEW.review_reason='stage2_refused'
      AND ROW(NEW.applied_amount_kobo,NEW.applied_fee_kobo,NEW.matched_order_id,NEW.applied_payment_id)
          IS NOT DISTINCT FROM ROW(OLD.applied_amount_kobo,OLD.applied_fee_kobo,OLD.matched_order_id,OLD.applied_payment_id)
      AND (NEW.late_payment_id IS NOT DISTINCT FROM OLD.late_payment_id OR OLD.late_payment_id IS NULL AND EXISTS(
         SELECT 1 FROM public.late_payments l WHERE l.id=NEW.late_payment_id AND l.kind='internal_review'
          AND l.payment_id=NEW.applied_payment_id AND l.business_id=NEW.business_id))
    THEN RETURN NEW; END IF;
    IF OLD.state='applied' AND NEW.state='late' AND NEW.late_payment_id IS NOT NULL
      AND NEW.applied_amount_kobo=0 AND NEW.applied_fee_kobo=0 THEN RETURN NEW; END IF;
    RAISE EXCEPTION 'dva_receipt_terminal' USING ERRCODE='23514';
  END IF;
  RETURN NEW;
END; $function$;

CREATE OR REPLACE FUNCTION public.svc_dva_admin_w30_list(p_admin_id uuid,p_session_id text,p_test_business_id uuid,p_integration_id bigint,p_limit integer)
RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path='' AS $$
DECLARE items jsonb;
BEGIN
 IF NOT private.dva_admin_session_664(p_admin_id,p_session_id) THEN RAISE EXCEPTION 'dva_admin_required' USING ERRCODE='42501'; END IF;
 SELECT COALESCE(jsonb_agg(to_jsonb(q) ORDER BY q.created_at DESC,q.transfer_id),'[]'::jsonb) INTO items FROM (
   SELECT w.transfer_id,t.business_id,t.amount_kobo,t.provider_reference AS reference,w.reason,w.created_at
     FROM private.dva_test_authority_664 c
     JOIN public.virtual_account_transfers t ON t.provider_domain='test' AND t.provider_integration_id=c.integration_id
     JOIN private.dva_w30_659 w ON w.transfer_id=t.id
    WHERE c.singleton AND c.provider_evidence_sha256 IS NOT NULL AND c.business_id=p_test_business_id
      AND c.integration_id=p_integration_id
      AND (t.business_id=c.business_id OR (t.business_id IS NULL AND t.account_id IS NULL AND t.customer_id IS NULL
        AND t.state='internal_review' AND t.review_reason='unknown_number' AND w.reason='unknown_number'))
    ORDER BY w.created_at DESC,w.transfer_id LIMIT greatest(0,least(coalesce(p_limit,0),100))
 ) q;
 RETURN items;
END; $$;

DROP FUNCTION public.svc_dva_reconcile_held_test_receipt(uuid,text,uuid,uuid,bigint,uuid,uuid,uuid,text,uuid,text);
DROP FUNCTION public.svc_dva_authorize_held_test_recovery(uuid,text,uuid,uuid,bigint,uuid,uuid,uuid,text,uuid,text);
DROP FUNCTION public.svc_dva_admit_order_payment_dispatch(uuid,uuid,uuid);
DROP FUNCTION public.svc_dva_fee_preflight(uuid,numeric);
DROP FUNCTION private.dva_held_params_671(uuid,bigint,uuid,uuid,uuid,text,uuid,text);
DROP FUNCTION private.dva_held_context_671(uuid,uuid,uuid,bigint,text,uuid);
DROP FUNCTION private.dva_held_proof_671(uuid);
DROP FUNCTION private.dva_pre_payment_hold_671(uuid,uuid,uuid);
DROP FUNCTION private.dva_fee_ready_671(uuid,numeric);
DROP TABLE private.dva_held_recovery_grants_671;
ALTER TABLE public.admin_step_up_authorizations DROP CONSTRAINT admin_step_up_authorizations_action_type_check;
ALTER TABLE public.admin_step_up_authorizations ADD CONSTRAINT admin_step_up_authorizations_action_type_check CHECK (action_type IN (
    'payout_approve','payout_reject','payout_generate','payout_confirm_settlement','payout_force_settle',
    'provider_config','team_grant','team_revoke','impersonate','refund',
    'reseller_payout_approve','reseller_payout_reject','reseller_payout_mark_paid','reseller_payout_generate',
    'commercial_config','messaging_config','messaging_suspension','business_status','channel_change_execute',
    'passkey_approve','passkey_remove','customer_suspension','admin_broadcast','subscription_admin_action',
    'signin_pause_clear','mfa_factor_remove','two_step_rollout','payout_record_sent','payout_cancel_unsent','refund_record_outside','refund_outside_close',
    'refund_debt_approve','payout_release_withheld','debt_writeoff_prepare','debt_writeoff_approve','refund_request_decide',
    'reply_topup','reply_rate_set','reply_rate_remove','delivery_tariff_create','delivery_setting_change','delivery_rider_bank_approve',
    'delivery_rider_adjust','delivery_rider_approve','delivery_refund','delivery_desk_action','late_payment_hand_close','late_payment_reclassify','late_payment_custody_correct',
    'titan_dva_test_configure','titan_dva_shop_enrollment','titan_dva_test_rollout','titan_dva_refund_reserve'));
DO $restore$ BEGIN IF md5((SELECT pg_get_constraintdef(oid) FROM pg_constraint WHERE conrelid='public.admin_step_up_authorizations'::regclass AND conname='admin_step_up_authorizations_action_type_check')) IS DISTINCT FROM '141257e3122e7d2b004f2981fe089602' THEN RAISE EXCEPTION 'M671 predecessor step-up constraint not restored'; END IF; END $restore$;
COMMIT;
