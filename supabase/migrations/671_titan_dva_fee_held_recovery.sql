-- M671: fee authority readiness, pre-payment hold visibility and bounded test-only reconciliation.
-- No authorization row, rollout change, provider action, payment or fee setting on installation.
BEGIN;
SET LOCAL lock_timeout='5s';

-- Preserve all existing admin actions, extending only the exact pinned M665 list.
DO $step_up$
BEGIN
 IF md5((SELECT pg_get_constraintdef(oid) FROM pg_constraint WHERE conrelid='public.admin_step_up_authorizations'::regclass
   AND conname='admin_step_up_authorizations_action_type_check')) IS DISTINCT FROM '141257e3122e7d2b004f2981fe089602' THEN
   RAISE EXCEPTION 'M671 step-up action constraint drift'; END IF;
END $step_up$;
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
    'titan_dva_test_configure','titan_dva_shop_enrollment','titan_dva_test_rollout','titan_dva_refund_reserve','titan_dva_test_authorize_held_recovery','titan_dva_test_reconcile_held'));

-- Reuse M647 exactly. Availability checks never alter a configuration/payment.
CREATE FUNCTION private.dva_fee_ready_671(p_business uuid,p_amount numeric) RETURNS jsonb
LANGUAGE plpgsql SECURITY INVOKER SET search_path='' AS $$
DECLARE fee jsonb;
BEGIN
 IF p_business IS NULL OR p_amount IS NULL OR p_amount<=0 OR p_amount*100<>trunc(p_amount*100) THEN RETURN NULL; END IF;
 fee:=private.web_bank_fee_647(p_business,p_amount,'platform');
 IF fee->>'version' IS DISTINCT FROM '1' OR fee->>'config_version_id' IS NULL
   OR jsonb_typeof(fee->'basis') IS DISTINCT FROM 'object' OR jsonb_typeof(fee->'fee_total') IS DISTINCT FROM 'number'
   OR (fee->>'fee_total')::numeric NOT BETWEEN 0 AND p_amount THEN RETURN NULL; END IF;
 RETURN fee;
EXCEPTION WHEN invalid_text_representation OR numeric_value_out_of_range OR invalid_parameter_value THEN RETURN NULL;
END; $$;

CREATE FUNCTION public.svc_dva_fee_preflight(p_business_id uuid,p_amount numeric DEFAULT 100) RETURNS jsonb
LANGUAGE plpgsql SECURITY DEFINER SET search_path='' AS $$
DECLARE fee jsonb;
BEGIN
 fee:=private.dva_fee_ready_671(p_business_id,p_amount);
 RETURN jsonb_build_object('ready',fee IS NOT NULL,'config_version_id',fee->>'config_version_id');
END; $$;

-- A pre-payment review can only be disclosed for the exact durably bound order.
-- Missing or conflicting linkage is an indeterminate lookup, never permission to retry.
CREATE FUNCTION private.dva_pre_payment_hold_671(p_order uuid,p_business uuid,p_customer uuid) RETURNS jsonb
LANGUAGE plpgsql STABLE SECURITY INVOKER SET search_path='' AS $$
DECLARE n integer; t public.virtual_account_transfers%ROWTYPE; duty timestamptz;
BEGIN
 SELECT count(*) INTO n FROM public.virtual_account_transfers x
 WHERE (x.matched_order_id=p_order OR EXISTS(SELECT 1 FROM private.dva_apply_events_659 h WHERE h.transfer_id=x.id AND h.reason='fee_authority_unavailable' AND h.order_id=p_order))
   AND x.state='review' AND x.applied_payment_id IS NULL
   AND (x.review_reason='fee_authority_unavailable' OR x.decision_reason='fee_authority_unavailable'
     OR EXISTS(SELECT 1 FROM private.dva_w30_659 w WHERE w.transfer_id=x.id AND w.reason='fee_authority_unavailable'));
 IF n=0 THEN RETURN jsonb_build_object('status','none'); END IF;
 IF n<>1 THEN RETURN jsonb_build_object('status','invalid'); END IF;
 SELECT * INTO t FROM public.virtual_account_transfers x
 WHERE (x.matched_order_id=p_order OR EXISTS(SELECT 1 FROM private.dva_apply_events_659 h WHERE h.transfer_id=x.id AND h.reason='fee_authority_unavailable' AND h.order_id=p_order))
   AND x.state='review' AND x.applied_payment_id IS NULL
   AND (x.review_reason='fee_authority_unavailable' OR x.decision_reason='fee_authority_unavailable'
     OR EXISTS(SELECT 1 FROM private.dva_w30_659 w WHERE w.transfer_id=x.id AND w.reason='fee_authority_unavailable'));
 IF t.matched_order_id IS DISTINCT FROM p_order OR t.business_id IS DISTINCT FROM p_business OR t.customer_id IS DISTINCT FROM p_customer OR p_customer IS NULL
   OR t.provider_domain IS DISTINCT FROM 'test' OR t.custody_route IS DISTINCT FROM 'platform'
   OR t.review_reason IS DISTINCT FROM 'fee_authority_unavailable' OR t.decision_reason IS DISTINCT FROM 'fee_authority_unavailable'
   OR t.applied_amount_kobo<>0 OR t.applied_fee_kobo<>0 OR t.late_payment_id IS NOT NULL
   OR NOT EXISTS(SELECT 1 FROM public.customer_virtual_accounts a WHERE a.id=t.account_id AND a.business_id=p_business
     AND a.customer_id=p_customer AND a.provider_domain=t.provider_domain AND a.provider_integration_id=t.provider_integration_id
     AND a.custody_route=t.custody_route AND a.paystack_customer_code=t.paystack_customer_code)
   OR NOT EXISTS(SELECT 1 FROM private.dva_apply_events_659 e WHERE e.transfer_id=t.id AND e.reason=t.review_reason
     AND e.state='review' AND e.order_id=p_order AND e.payment_id IS NULL) THEN
   RETURN jsonb_build_object('status','invalid');
 END IF;
 SELECT w.created_at INTO duty FROM private.dva_w30_659 w WHERE w.transfer_id=t.id AND w.reason=t.review_reason;
 IF duty IS NULL THEN RETURN jsonb_build_object('status','invalid'); END IF;
 RETURN jsonb_build_object('status','review','created_at',duty);
END; $$;

-- The common accounting lock precedes any order/payment lock and serializes
-- the final new dispatch admission with M660's durable held disposition.
-- Existing provider URLs/requests admitted earlier remain under M601.
CREATE FUNCTION public.svc_dva_admit_order_payment_dispatch(p_order_id uuid,p_business_id uuid,p_payment_id uuid DEFAULT NULL) RETURNS jsonb
LANGUAGE plpgsql SECURITY DEFINER SET search_path='' AS $$
DECLARE o public.orders%ROWTYPE;
BEGIN
 IF p_order_id IS NULL OR p_business_id IS NULL THEN RETURN jsonb_build_object('status','blocked'); END IF;
 PERFORM accounting_private.accounting_business_lock(p_business_id);
 SELECT * INTO o FROM public.orders WHERE id=p_order_id AND business_id=p_business_id FOR UPDATE;
 IF NOT FOUND OR public.svc_dva_ive_paid(o.id,o.business_id,o.user_id)->>'status' IS DISTINCT FROM 'none' THEN
   RETURN jsonb_build_object('status','blocked');
 END IF;
 IF p_payment_id IS NOT NULL THEN
   UPDATE public.payments p SET provider_init_state='dispatched'
    WHERE p.id=p_payment_id AND p.business_id=o.business_id AND p.status='pending' AND p.provider_init_state='pre_dispatch'
      AND (p.order_id=o.id OR (p.order_id IS NULL AND p.metadata->>'order_id'=o.id::text))
      AND (p.metadata->>'order_id' IS NULL OR p.metadata->>'order_id'=o.id::text)
      AND (p.user_id IS NULL OR p.user_id IS NOT DISTINCT FROM o.user_id) AND p.metadata->'dva' IS DISTINCT FROM 'true'::jsonb;
   IF NOT FOUND THEN RETURN jsonb_build_object('status','blocked'); END IF;
 END IF;
 RETURN jsonb_build_object('status','authorized');
END; $$;

CREATE OR REPLACE FUNCTION private.dva_eligibility_657(p_business_id uuid,p_customer_id uuid) RETURNS jsonb
LANGUAGE plpgsql SECURITY DEFINER SET search_path='' AS $$
DECLARE available boolean;
BEGIN
 available:=private.dva_eligible_657(p_business_id,p_customer_id);
 RETURN jsonb_build_object('available',available,'can_enroll',available AND private.dva_fee_ready_671(p_business_id,100) IS NOT NULL);
END; $$;

CREATE OR REPLACE FUNCTION private.dva_issue_email_challenge_657(p_business_id uuid,p_customer_id uuid,p_phone text,p_email text,p_code_hash text)
RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path='' AS $$
DECLARE v_id uuid; v_email text:=lower(btrim(p_email)); v_limit integer;
BEGIN
 IF NOT private.dva_eligible_657(p_business_id,p_customer_id) OR NOT private.dva_phone_matches_657(p_customer_id,p_phone)
    OR private.dva_fee_ready_671(p_business_id,100) IS NULL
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
 IF NOT private.dva_eligible_657(p_business_id,p_customer_id) OR NOT private.dva_phone_matches_657(p_customer_id,p_phone)
    OR private.dva_fee_ready_671(p_business_id,100) IS NULL THEN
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
 IF NOT private.dva_eligible_657(p_business_id,p_customer_id) OR NOT private.dva_phone_matches_657(p_customer_id,p_phone)
    OR private.dva_fee_ready_671(p_business_id,100) IS NULL THEN RETURN jsonb_build_object('status','unavailable'); END IF;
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
 IF private.dva_fee_ready_671(p_business_id,100) IS NULL THEN RETURN jsonb_build_object('status','ineligible'); END IF;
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
  RETURN private.dva_fee_ready_671(p_business_id,100) IS NOT NULL
    AND EXISTS(SELECT 1 FROM public.countries WHERE code='NG' AND currency_code='NGN' AND payment_gateway='paystack' AND is_active)
    AND NOT EXISTS(SELECT 1 FROM public.business_payment_credentials WHERE business_id=p_business_id AND is_active)
    AND EXISTS(SELECT 1 FROM public.payout_accounts WHERE business_id=p_business_id AND is_active AND gateway='paystack'
      AND verified_at IS NOT NULL AND subaccount_code IS NULL AND stripe_account_id IS NULL AND account_name IS NOT NULL
      AND account_number ~ '^[0-9]{10}$' AND bank_code IS NOT NULL);
END; $$;

CREATE OR REPLACE FUNCTION public.svc_dva_admin_status(p_admin_id uuid,p_session_id text) RETURNS jsonb
LANGUAGE plpgsql SECURITY DEFINER SET search_path='' AS $$
DECLARE fee jsonb; c private.dva_test_authority_664%ROWTYPE; r private.dva_rollout_657%ROWTYPE; f private.dva_refund_config_662%ROWTYPE;
BEGIN
 IF NOT private.dva_admin_session_664(p_admin_id,p_session_id) THEN RAISE EXCEPTION 'dva_admin_required' USING ERRCODE='42501'; END IF;
 SELECT * INTO c FROM private.dva_test_authority_664 WHERE singleton;
 SELECT * INTO r FROM private.dva_rollout_657 WHERE singleton;
 SELECT * INTO f FROM private.dva_refund_config_662 WHERE singleton;
 fee:=private.dva_fee_ready_671(c.business_id,100);
 RETURN jsonb_build_object('fee_policy_ready',fee IS NOT NULL,'fee_config_version_id',fee->>'config_version_id','status','ok','test_business_id',c.business_id,'test_integration_id',c.integration_id,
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
 IF private.dva_fee_ready_671(p_business_id,o.total_amount) IS NULL
   OR private.dva_pre_payment_hold_671(o.id,o.business_id,o.user_id)->>'status' IS DISTINCT FROM 'none' THEN
   RETURN jsonb_build_object('status','unavailable'); END IF;
 a:=private.dva_read_account_657(p_business_id,p_customer_id,p_phone);
 IF a->>'status'='active' THEN RETURN jsonb_build_object('status','active','account_number',a->>'account_number','bank_slug',a->>'bank_slug','total_amount',o.total_amount); END IF;
 IF a->>'status'='missing' THEN RETURN jsonb_build_object('status','missing'); END IF;
 RETURN jsonb_build_object('status','unavailable');
END; $$;

CREATE OR REPLACE FUNCTION public.svc_dva_ive_paid(p_order_id uuid,p_business_id uuid,p_customer_id uuid)
RETURNS jsonb LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path = '' AS $$
DECLARE p_id uuid; disposition text; duty_at timestamptz; finalized record; order_customer uuid;
BEGIN
  IF p_order_id IS NULL OR p_business_id IS NULL THEN RETURN jsonb_build_object('status','invalid'); END IF;
  SELECT o.user_id INTO order_customer FROM public.orders o WHERE o.id=p_order_id AND o.business_id=p_business_id;
  IF NOT FOUND THEN RETURN jsonb_build_object('status','invalid'); END IF;
  IF p_customer_id IS NULL THEN
    -- Missing caller identity cannot turn an identified or durably DVA-linked
    -- order into a definitive unpaid order. Genuine old phone-only rows
    -- without any DVA evidence have no DVA allocation to disclose.
    IF order_customer IS NOT NULL
      OR EXISTS(SELECT 1 FROM public.virtual_account_transfers t WHERE t.matched_order_id=p_order_id)
      OR EXISTS(SELECT 1 FROM private.dva_apply_events_659 h WHERE h.order_id=p_order_id)
      OR EXISTS(SELECT 1 FROM public.payments p WHERE p.metadata->'dva'='true'::jsonb
         AND (p.order_id=p_order_id OR p.metadata->>'order_id'=p_order_id::text))
    THEN RETURN jsonb_build_object('status','invalid'); END IF;
    RETURN jsonb_build_object('status','none');
  END IF;
  IF order_customer IS DISTINCT FROM p_customer_id THEN RETURN jsonb_build_object('status','invalid'); END IF;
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
  IF NOT FOUND THEN RETURN private.dva_pre_payment_hold_671(p_order_id,p_business_id,p_customer_id); END IF;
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

-- One explicitly authorized request per exact test receipt. The grant is absent
-- by default. A refused attempt stays visible; it cannot be re-used.
CREATE TABLE private.dva_held_recovery_grants_671 (
 request_id uuid PRIMARY KEY,
 transfer_id uuid NOT NULL REFERENCES public.virtual_account_transfers(id) ON DELETE RESTRICT,
 business_id uuid NOT NULL REFERENCES public.businesses(id) ON DELETE RESTRICT,
 order_id uuid NOT NULL REFERENCES public.orders(id) ON DELETE RESTRICT,
 account_id uuid NOT NULL REFERENCES public.customer_virtual_accounts(id) ON DELETE RESTRICT,
 customer_id uuid NOT NULL REFERENCES public.profiles(id) ON DELETE RESTRICT,
 integration_id bigint NOT NULL CHECK(integration_id>0),
 proof_sha256 text NOT NULL CHECK(proof_sha256 ~ '^[0-9a-f]{64}$'),
 config_version_id uuid NOT NULL REFERENCES public.platform_config_versions(id) ON DELETE RESTRICT,
 authorization_step_id uuid NOT NULL UNIQUE,
 authorized_by uuid NOT NULL REFERENCES auth.users(id) ON DELETE RESTRICT,
 authorized_at timestamptz NOT NULL DEFAULT clock_timestamp(),
 expires_at timestamptz NOT NULL,
 authorization_reason text NOT NULL,
 state text NOT NULL DEFAULT 'authorized' CHECK(state IN ('authorized','attempting','denied','applied')),
 recovery_step_id uuid UNIQUE,
 recovery_actor uuid REFERENCES auth.users(id) ON DELETE RESTRICT,
 recovery_reason text,
 recovery_txid xid8,
 finished_at timestamptz,
 outcome text CHECK(outcome IN ('expired','ineligible','application_refused','applied')),
 payment_id uuid UNIQUE REFERENCES public.payments(id) ON DELETE RESTRICT,
 CHECK((state='applied')=(payment_id IS NOT NULL)),
 CHECK((state IN ('denied','applied'))=(finished_at IS NOT NULL)),
 CHECK((state IN ('denied','applied'))=(outcome IS NOT NULL)),
 CHECK((state='authorized')=(recovery_step_id IS NULL) OR (state='denied' AND outcome='expired')),
 CHECK((recovery_step_id IS NULL)=(recovery_actor IS NULL)),
 CHECK((recovery_step_id IS NULL)=(recovery_reason IS NULL)),
 CHECK((recovery_step_id IS NULL)=(recovery_txid IS NULL))
);
CREATE UNIQUE INDEX dva_held_recovery_active_671 ON private.dva_held_recovery_grants_671(transfer_id)
 WHERE state IN ('authorized','attempting','applied');
ALTER TABLE private.dva_held_recovery_grants_671 OWNER TO postgres;
ALTER TABLE private.dva_held_recovery_grants_671 ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON TABLE private.dva_held_recovery_grants_671 FROM PUBLIC,anon,authenticated,service_role;

-- The digest is canonical, independently derived from the original immutable
-- receipt and the exact completed event. No provider/bank identifiers are returned.
CREATE FUNCTION private.dva_held_proof_671(p_transfer uuid) RETURNS text
LANGUAGE sql STABLE SECURITY INVOKER SET search_path='' AS $$
 SELECT pg_catalog.encode(pg_catalog.sha256(pg_catalog.convert_to(jsonb_build_array(
   t.id,t.business_id,t.customer_id,t.account_id,t.provider_domain,t.provider_integration_id,
   t.paystack_transaction_id,t.provider_reference,t.paystack_customer_code,t.receiver_fingerprint,t.receiver_last4,
   t.amount_kobo,t.gateway_fee_kobo,t.currency,t.custody_route,extract(epoch FROM t.paid_at),extract(epoch FROM t.received_at),
   t.matched_order_id,e.id,e.event_id,e.gateway,e.event_type,e.status,e.attempts,e.claim_token,extract(epoch FROM e.completed_at),
   w.reason,extract(epoch FROM w.created_at),h.state,extract(epoch FROM h.created_at))::text,'UTF8')),'hex')
 FROM public.virtual_account_transfers t
 JOIN public.processed_webhook_events e ON e.event_id=t.webhook_event_id
 JOIN private.dva_w30_659 w ON w.transfer_id=t.id AND w.reason='fee_authority_unavailable'
 JOIN private.dva_apply_events_659 h ON h.transfer_id=t.id AND h.reason=w.reason AND h.state='review'
   AND h.order_id=t.matched_order_id AND h.payment_id IS NULL
 WHERE t.id=p_transfer AND t.provider_domain='test' AND t.currency='NGN' AND t.custody_route='platform'
   AND e.gateway='paystack' AND e.event_type='charge.success' AND e.status='completed'
   AND e.attempts=1 AND e.completed_at IS NOT NULL AND e.claim_token IS NOT NULL
   AND e.event_id=format('paystack-dva-charge-test-%s-%s',t.provider_integration_id,t.paystack_transaction_id)
$$;

-- Lock and prove precisely the original fee-unavailable test receipt and order.
-- Event before rollout follows M659/M661; then the M660 account/accounting/order
-- sequence. The commercial configuration write lock fences the reviewed version.
CREATE FUNCTION private.dva_held_context_671(p_transfer uuid,p_business uuid,p_order uuid,p_integration bigint,p_proof text,p_config uuid) RETURNS jsonb
LANGUAGE plpgsql SECURITY INVOKER SET search_path='' AS $$
DECLARE t public.virtual_account_transfers%ROWTYPE; a public.customer_virtual_accounts%ROWTYPE;
 r private.dva_rollout_657%ROWTYPE; c private.dva_test_authority_664%ROWTYPE; o public.orders%ROWTYPE;
 orders uuid[]; fee jsonb; v_phone text;
BEGIN
 IF p_transfer IS NULL OR p_business IS NULL OR p_order IS NULL OR p_integration IS NULL
   OR p_config IS NULL OR p_proof IS NULL OR p_proof !~ '^[0-9a-f]{64}$' THEN RETURN NULL; END IF;
 SELECT * INTO t FROM public.virtual_account_transfers WHERE id=p_transfer AND business_id=p_business
   AND matched_order_id=p_order AND provider_domain='test' AND provider_integration_id=p_integration;
 IF NOT FOUND OR t.account_id IS NULL OR t.customer_id IS NULL THEN RETURN NULL; END IF;
 PERFORM pg_advisory_xact_lock(hashtext('commercial_config_write'));
 PERFORM 1 FROM public.processed_webhook_events WHERE event_id=t.webhook_event_id FOR UPDATE;
 IF NOT FOUND THEN RETURN NULL; END IF;
 SELECT * INTO r FROM private.dva_rollout_657 WHERE singleton FOR UPDATE;
 SELECT * INTO c FROM private.dva_test_authority_664 WHERE singleton FOR SHARE;
 IF NOT COALESCE(r.enabled,false) OR NOT COALESCE(r.provider_certified,false) OR r.provider_domain IS DISTINCT FROM 'test'
   OR r.provider_integration_id IS DISTINCT FROM p_integration OR c.business_id IS DISTINCT FROM p_business
   OR c.integration_id IS DISTINCT FROM p_integration OR c.provider_evidence_sha256 IS NULL OR c.acceptance_sha256 IS NULL
   THEN RETURN NULL; END IF;
 SELECT * INTO a FROM public.customer_virtual_accounts WHERE id=t.account_id FOR UPDATE;
 PERFORM accounting_private.accounting_business_lock(p_business);
 SELECT * INTO t FROM public.virtual_account_transfers WHERE id=p_transfer FOR UPDATE;
 IF NOT FOUND OR t.business_id IS DISTINCT FROM p_business OR t.matched_order_id IS DISTINCT FROM p_order
   OR t.provider_domain IS DISTINCT FROM 'test' OR t.provider_integration_id IS DISTINCT FROM p_integration
   OR t.currency IS DISTINCT FROM 'NGN' OR t.custody_route IS DISTINCT FROM 'platform'
   OR t.state IS DISTINCT FROM 'review' OR t.review_reason IS DISTINCT FROM 'fee_authority_unavailable'
   OR t.decision_reason IS DISTINCT FROM 'fee_authority_unavailable' OR t.charge_bearer IS DISTINCT FROM 'shop'
   OR t.applied_payment_id IS NOT NULL OR t.late_payment_id IS NOT NULL OR t.applied_amount_kobo<>0 OR t.applied_fee_kobo<>0
   OR t.amount_kobo<10000 OR t.gateway_fee_kobo NOT BETWEEN 0 AND t.amount_kobo
   OR t.paid_at<clock_timestamp()-interval '14 days'
   OR a.id IS DISTINCT FROM t.account_id OR a.business_id IS DISTINCT FROM t.business_id
   OR a.customer_id IS DISTINCT FROM t.customer_id OR a.provider_domain IS DISTINCT FROM t.provider_domain
   OR a.provider_integration_id IS DISTINCT FROM t.provider_integration_id OR a.status IS DISTINCT FROM 'active'
   OR a.custody_route IS DISTINCT FROM 'platform' OR a.paystack_customer_code IS DISTINCT FROM t.paystack_customer_code
   OR a.paystack_account_id IS NULL OR a.provider_create_started_at IS NULL OR a.provider_deactivated_at IS NOT NULL
   OR a.account_number IS NULL OR pg_catalog.encode(pg_catalog.sha256(pg_catalog.convert_to(a.account_number,'UTF8')),'hex') IS DISTINCT FROM t.receiver_fingerprint
   OR right(a.account_number,4) IS DISTINCT FROM t.receiver_last4
   OR NOT private.dva_eligible_657(p_business,t.customer_id)
   OR EXISTS(SELECT 1 FROM public.dva_consents x WHERE x.business_id=p_business AND x.customer_id=t.customer_id AND x.action='withdraw')
   OR private.dva_held_proof_671(t.id) IS DISTINCT FROM p_proof
   OR EXISTS(SELECT 1 FROM public.virtual_account_refunds x WHERE x.transfer_id=t.id)
   THEN RETURN NULL; END IF;
 SELECT s.verified_phone INTO v_phone FROM private.virtual_account_seed_snapshots s WHERE s.account_id=a.id;
 PERFORM 1 FROM auth.users WHERE id=t.customer_id FOR SHARE;
 IF NOT FOUND THEN RETURN NULL; END IF;
 PERFORM 1 FROM public.profiles WHERE id=t.customer_id FOR SHARE;
 IF NOT FOUND OR v_phone IS NULL OR NOT private.dva_phone_matches_657(t.customer_id,v_phone)
   OR NOT EXISTS(SELECT 1 FROM public.dva_consents x WHERE x.id=a.consent_id AND x.business_id=p_business
      AND x.customer_id=t.customer_id AND x.phone=v_phone AND x.action='agree') THEN RETURN NULL; END IF;
 SELECT array_agg(id ORDER BY id) INTO orders FROM (
   SELECT x.id FROM public.orders x WHERE x.business_id=p_business AND x.user_id=t.customer_id AND x.deleted_at IS NULL
     AND x.created_at<=t.paid_at AND x.total_amount>0 AND (x.created_at>=t.paid_at-interval '14 days' OR x.status<>'cancelled')
     ORDER BY x.id FOR UPDATE
 ) locked;
 IF NOT COALESCE(p_order=ANY(orders),false) THEN RETURN NULL; END IF;
 PERFORM x.id FROM public.pending_transfers x WHERE x.business_id=p_business AND x.order_id=ANY(orders) ORDER BY x.id FOR UPDATE;
 PERFORM x.order_id FROM public.order_stock_applications x WHERE x.order_id=ANY(orders) ORDER BY x.order_id FOR UPDATE;
 PERFORM x.id FROM public.payments x WHERE x.order_id=ANY(orders)
   OR x.metadata->>'order_id'=ANY(ARRAY(SELECT unnest(orders)::text))
   OR x.id IN (SELECT payment_id FROM public.order_stock_applications WHERE order_id=ANY(orders)) ORDER BY x.id FOR UPDATE;
 SELECT * INTO o FROM public.orders WHERE id=p_order;
 IF o.business_id IS DISTINCT FROM p_business OR o.user_id IS DISTINCT FROM t.customer_id OR o.status IS DISTINCT FROM 'pending'
   OR o.channel IS DISTINCT FROM 'whatsapp' OR o.deleted_at IS NOT NULL OR o.total_amount*100 IS DISTINCT FROM t.amount_kobo
   OR o.payment_due IS NOT NULL OR (COALESCE(o.balance_amount,0)>0 AND o.balance_paid_at IS NULL) OR o.tax_snapshot IS NOT NULL
   OR EXISTS(SELECT 1 FROM public.pending_transfers x WHERE x.business_id=p_business AND x.order_id=o.id)
   OR EXISTS(SELECT 1 FROM public.order_stock_applications x WHERE x.order_id=o.id AND x.reservation_class='committed')
   OR EXISTS(SELECT 1 FROM public.waaiio_delivery_orders x WHERE x.order_id=o.id)
   OR EXISTS(SELECT 1 FROM public.web_order_tenders x WHERE x.order_id=o.id)
   OR EXISTS(SELECT 1 FROM public.merchant_tax_payment_ledger x WHERE x.business_id=p_business AND x.entity_kind='order' AND x.entity_id=o.id AND x.released_at IS NULL)
   OR EXISTS(SELECT 1 FROM public.late_payments x WHERE x.business_id=p_business AND x.order_id=o.id)
   OR EXISTS(SELECT 1 FROM public.payments p WHERE (p.order_id=o.id OR p.metadata->>'order_id'=o.id::text OR p.id=o.payment_id)
      AND (p.status IN ('success','refunded') OR p.finalization_processing_at IS NOT NULL OR p.finalization_completed_at IS NOT NULL
       OR p.metadata->'dva'='true'::jsonb OR EXISTS(SELECT 1 FROM public.refunds f WHERE f.payment_id=p.id)))
   OR EXISTS(SELECT 1 FROM public.orders peer WHERE peer.id=ANY(orders) AND peer.id<>o.id AND peer.total_amount*100=t.amount_kobo
      AND peer.status<>'cancelled' AND NOT EXISTS(SELECT 1 FROM public.payments p WHERE p.status='success'
        AND (p.order_id=peer.id OR p.metadata->>'order_id'=peer.id::text)))
   OR EXISTS(SELECT 1 FROM public.virtual_account_transfers x WHERE x.id<>t.id AND (x.matched_order_id=o.id
     OR (x.business_id=p_business AND x.customer_id=t.customer_id AND x.amount_kobo=t.amount_kobo
       AND x.state IN ('received','review','held_unmatched','held_mismatch','held_order_type','internal_review'))))
   THEN RETURN NULL; END IF;
 fee:=private.dva_fee_ready_671(p_business,o.total_amount);
 IF fee->>'config_version_id' IS DISTINCT FROM p_config::text THEN RETURN NULL; END IF;
 RETURN jsonb_build_object('account_id',a.id,'customer_id',a.customer_id,'fee',fee);
END; $$;

CREATE FUNCTION private.dva_held_params_671(p_business uuid,p_integration bigint,p_transfer uuid,p_order uuid,p_request uuid,p_proof text,p_config uuid,p_reason text) RETURNS jsonb
LANGUAGE sql IMMUTABLE SECURITY INVOKER SET search_path='' AS $$
 SELECT jsonb_build_object('business_id',p_business,'integration_id',p_integration,'transfer_id',p_transfer,'order_id',p_order,
    'request_id',p_request,'proof_sha256',p_proof,'config_version_id',p_config,'reason',p_reason)
$$;

CREATE FUNCTION public.svc_dva_authorize_held_test_recovery(p_admin_id uuid,p_session_id text,p_step_up_id uuid,p_business_id uuid,
 p_integration_id bigint,p_transfer_id uuid,p_order_id uuid,p_request_id uuid,p_proof_sha256 text,p_config_version_id uuid,p_reason text) RETURNS jsonb
LANGUAGE plpgsql SECURITY DEFINER SET search_path='' AS $$
DECLARE reason text:=btrim(p_reason); context jsonb; old_grant record;
BEGIN
 IF p_request_id IS NULL OR p_transfer_id IS NULL OR reason IS NULL OR length(reason) NOT BETWEEN 3 AND 500
   OR reason ~ '[[:cntrl:]]' OR p_business_id IS NULL OR p_order_id IS NULL OR p_integration_id IS NULL
   OR p_proof_sha256 IS NULL OR p_proof_sha256 !~ '^[0-9a-f]{64}$' OR p_config_version_id IS NULL THEN RETURN jsonb_build_object('status','invalid'); END IF;
 PERFORM private.dva_step_664(p_admin_id,p_session_id,p_step_up_id,'titan_dva_test_authorize_held_recovery',p_transfer_id::text,
   private.dva_held_params_671(p_business_id,p_integration_id,p_transfer_id,p_order_id,p_request_id,p_proof_sha256,p_config_version_id,reason));
 context:=private.dva_held_context_671(p_transfer_id,p_business_id,p_order_id,p_integration_id,p_proof_sha256,p_config_version_id);
 IF context IS NULL THEN
   PERFORM private.dva_admin_audit_664(p_admin_id,p_business_id,'titan_dva_test_held_authorization_refused',p_step_up_id,reason,jsonb_build_object('transfer_id',p_transfer_id,'request_id',p_request_id));
   RETURN jsonb_build_object('status','ineligible'); END IF;
 -- The context lock serializes all same-test-scope grants. Retire expired
 -- prior authorizations without deleting history; a fresh step-up is required.
 FOR old_grant IN UPDATE private.dva_held_recovery_grants_671 SET state='denied',outcome='expired',finished_at=clock_timestamp()
   WHERE transfer_id=p_transfer_id AND state='authorized' AND expires_at<=clock_timestamp() RETURNING request_id LOOP
   PERFORM private.dva_admin_audit_664(p_admin_id,p_business_id,'titan_dva_test_held_authorization_expired',p_step_up_id,reason,jsonb_build_object('transfer_id',p_transfer_id,'request_id',old_grant.request_id));
 END LOOP;
 INSERT INTO private.dva_held_recovery_grants_671(request_id,transfer_id,business_id,order_id,account_id,customer_id,integration_id,
   proof_sha256,config_version_id,authorization_step_id,authorized_by,expires_at,authorization_reason)
 VALUES(p_request_id,p_transfer_id,p_business_id,p_order_id,(context->>'account_id')::uuid,(context->>'customer_id')::uuid,p_integration_id,
   p_proof_sha256,p_config_version_id,p_step_up_id,p_admin_id,clock_timestamp()+interval '15 minutes',reason)
 ON CONFLICT DO NOTHING;
 IF NOT FOUND THEN RETURN jsonb_build_object('status','conflict'); END IF;
 PERFORM private.dva_admin_audit_664(p_admin_id,p_business_id,'titan_dva_test_held_authorized',p_step_up_id,reason,
   jsonb_build_object('transfer_id',p_transfer_id,'order_id',p_order_id,'request_id',p_request_id,'config_version_id',p_config_version_id,'proof_sha256',p_proof_sha256));
 RETURN jsonb_build_object('status','authorized','request_id',p_request_id);
END; $$;

CREATE FUNCTION public.svc_dva_reconcile_held_test_receipt(p_admin_id uuid,p_session_id text,p_step_up_id uuid,p_business_id uuid,
 p_integration_id bigint,p_transfer_id uuid,p_order_id uuid,p_request_id uuid,p_proof_sha256 text,p_config_version_id uuid,p_reason text) RETURNS jsonb
LANGUAGE plpgsql SECURITY DEFINER SET search_path='' AS $$
DECLARE reason text:=btrim(p_reason); g private.dva_held_recovery_grants_671%ROWTYPE;
 context jsonb; outcome jsonb; t public.virtual_account_transfers%ROWTYPE; p public.payments%ROWTYPE;
 final_status text:='ineligible';
BEGIN
 IF NOT private.dva_admin_session_664(p_admin_id,p_session_id) THEN RAISE EXCEPTION 'dva_admin_required' USING ERRCODE='42501'; END IF;
 IF p_request_id IS NULL OR p_transfer_id IS NULL OR reason IS NULL OR length(reason) NOT BETWEEN 3 AND 500
   OR reason ~ '[[:cntrl:]]' OR p_business_id IS NULL OR p_order_id IS NULL OR p_integration_id IS NULL
   OR p_proof_sha256 IS NULL OR p_proof_sha256 !~ '^[0-9a-f]{64}$' OR p_config_version_id IS NULL THEN RETURN jsonb_build_object('status','invalid'); END IF;
 SELECT * INTO g FROM private.dva_held_recovery_grants_671 WHERE request_id=p_request_id;
 IF NOT FOUND OR ROW(g.business_id,g.integration_id,g.transfer_id,g.order_id,g.proof_sha256,g.config_version_id)
   IS DISTINCT FROM ROW(p_business_id,p_integration_id,p_transfer_id,p_order_id,p_proof_sha256,p_config_version_id) THEN
   RETURN jsonb_build_object('status','ineligible'); END IF;
 -- Successful replays are a read-only exact result for a currently authorized
 -- admin session, not a new application or dispatch. Deny changed params.
 IF g.state='applied' THEN
   IF g.recovery_reason IS DISTINCT FROM reason OR g.recovery_actor IS DISTINCT FROM p_admin_id
      OR private.dva_held_proof_671(g.transfer_id) IS DISTINCT FROM p_proof_sha256
      OR NOT EXISTS(SELECT 1 FROM private.dva_test_authority_664 c WHERE c.singleton AND c.business_id=g.business_id AND c.integration_id=g.integration_id)
      OR NOT EXISTS(SELECT 1 FROM public.virtual_account_transfers x JOIN public.payments pay ON pay.id=x.applied_payment_id
         WHERE x.id=g.transfer_id AND x.business_id=g.business_id AND x.customer_id=g.customer_id AND x.account_id=g.account_id
          AND x.provider_domain='test' AND x.provider_integration_id=g.integration_id AND x.matched_order_id=g.order_id
          AND pay.id=g.payment_id AND pay.business_id=g.business_id AND pay.order_id=g.order_id AND pay.user_id=g.customer_id) THEN
      RETURN jsonb_build_object('status','ineligible'); END IF;
   RETURN jsonb_build_object('status','applied','replay',true,'payment_id',g.payment_id,'transfer_id',g.transfer_id,'order_id',g.order_id,
     'finalized',EXISTS(SELECT 1 FROM public.payments pay WHERE pay.id=g.payment_id AND pay.finalization_completed_at IS NOT NULL));
 END IF;
 PERFORM private.dva_step_664(p_admin_id,p_session_id,p_step_up_id,'titan_dva_test_reconcile_held',p_transfer_id::text,
   private.dva_held_params_671(p_business_id,p_integration_id,p_transfer_id,p_order_id,p_request_id,p_proof_sha256,p_config_version_id,reason));
 -- Acquire existing financial locks before the grant lock, same order as authorization.
 context:=private.dva_held_context_671(p_transfer_id,p_business_id,p_order_id,p_integration_id,p_proof_sha256,p_config_version_id);
 SELECT * INTO g FROM private.dva_held_recovery_grants_671 WHERE request_id=p_request_id FOR UPDATE;
 IF NOT FOUND OR g.state<>'authorized' OR ROW(g.business_id,g.integration_id,g.transfer_id,g.order_id,g.proof_sha256,g.config_version_id)
   IS DISTINCT FROM ROW(p_business_id,p_integration_id,p_transfer_id,p_order_id,p_proof_sha256,p_config_version_id) THEN RETURN jsonb_build_object('status','conflict'); END IF;
 -- Commit the consumed authority even if inner application is refused. The
 -- fence is valid only for this exact transaction/request/receipt.
 UPDATE private.dva_held_recovery_grants_671 SET state='attempting',recovery_step_id=p_step_up_id,recovery_actor=p_admin_id,
   recovery_reason=reason,recovery_txid=pg_current_xact_id() WHERE request_id=g.request_id;
 PERFORM private.dva_admin_audit_664(p_admin_id,p_business_id,'titan_dva_test_held_recovery_attempt',p_step_up_id,reason,
   jsonb_build_object('transfer_id',p_transfer_id,'request_id',p_request_id));
 IF g.expires_at<=clock_timestamp() THEN final_status:='expired';
 ELSIF context IS NOT NULL AND (context->>'account_id')::uuid=g.account_id AND (context->>'customer_id')::uuid=g.customer_id THEN
   BEGIN
     UPDATE public.virtual_account_transfers SET state='received',review_reason=NULL WHERE id=p_transfer_id;
     outcome:=public.svc_dva_apply_verified_transfer(p_transfer_id);
     SELECT * INTO t FROM public.virtual_account_transfers WHERE id=p_transfer_id;
     SELECT * INTO p FROM public.payments WHERE id=t.applied_payment_id;
     IF outcome->>'status' IS DISTINCT FROM 'applied' OR t.state IS DISTINCT FROM 'applied'
       OR t.matched_order_id IS DISTINCT FROM p_order_id OR t.applied_payment_id IS NULL OR t.late_payment_id IS NOT NULL
       OR t.business_id IS DISTINCT FROM g.business_id OR t.account_id IS DISTINCT FROM g.account_id OR t.customer_id IS DISTINCT FROM g.customer_id
       OR t.applied_amount_kobo<>t.amount_kobo OR t.applied_fee_kobo<>t.gateway_fee_kobo OR t.decision_reason IS DISTINCT FROM 'exact_order'
       OR p.id IS DISTINCT FROM t.applied_payment_id OR p.status IS DISTINCT FROM 'success' OR p.amount*100 IS DISTINCT FROM t.amount_kobo
       OR p.order_id IS DISTINCT FROM p_order_id OR p.business_id IS DISTINCT FROM g.business_id OR p.user_id IS DISTINCT FROM g.customer_id
       OR p.currency IS DISTINCT FROM 'NGN' OR p.gateway IS DISTINCT FROM 'paystack' OR p.payment_method IS DISTINCT FROM 'dedicated_nuban'
       OR p.metadata->>'payment_origin' IS DISTINCT FROM 'platform' OR p.config_version_id IS DISTINCT FROM g.config_version_id
       OR p.fee_policy_version IS DISTINCT FROM 1 OR p.fee_basis IS DISTINCT FROM context->'fee'->'basis'
       OR private.dva_held_proof_671(p_transfer_id) IS DISTINCT FROM p_proof_sha256
       OR (SELECT count(*) FROM public.payments x WHERE x.metadata->>'dva_transfer_id'=t.id::text)<>1
       OR (SELECT count(*) FROM public.payments x WHERE x.status='success' AND (x.order_id=p_order_id OR x.metadata->>'order_id'=p_order_id::text))<>1
       OR NOT EXISTS(SELECT 1 FROM private.dva_apply_events_659 e WHERE e.transfer_id=t.id AND e.state='applied' AND e.reason='exact_order' AND e.order_id=p_order_id AND e.payment_id=p.id)
       THEN RAISE EXCEPTION 'dva_held_recovery_application_refused'; END IF;
     final_status:='applied';
   EXCEPTION WHEN OTHERS THEN
     final_status:='application_refused';
   END;
 END IF;
 IF final_status='applied' THEN
   UPDATE private.dva_held_recovery_grants_671 SET state='applied',outcome='applied',payment_id=p.id,finished_at=clock_timestamp() WHERE request_id=g.request_id;
   PERFORM private.dva_admin_audit_664(p_admin_id,p_business_id,'titan_dva_test_held_recovered',p_step_up_id,reason,
     jsonb_build_object('transfer_id',p_transfer_id,'order_id',p_order_id,'request_id',p_request_id,'payment_id',p.id,'proof_sha256',p_proof_sha256,'config_version_id',p_config_version_id));
   RETURN jsonb_build_object('status','applied','replay',false,'payment_id',p.id,'transfer_id',p_transfer_id,'order_id',p_order_id);
 END IF;
 UPDATE private.dva_held_recovery_grants_671 SET state='denied',outcome=final_status,finished_at=clock_timestamp() WHERE request_id=g.request_id;
 PERFORM private.dva_admin_audit_664(p_admin_id,p_business_id,'titan_dva_test_held_recovery_refused',p_step_up_id,reason,
   jsonb_build_object('transfer_id',p_transfer_id,'request_id',p_request_id,'outcome',final_status));
 RETURN jsonb_build_object('status','denied','reason',final_status);
END; $$;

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
  -- A single exact test recovery may enter the existing application engine
  -- in the same transaction only. No caller-controlled session setting can
  -- satisfy this private, step-up-bound grant/transaction fence.
  IF current_user='postgres' AND OLD.state='review' AND OLD.review_reason='fee_authority_unavailable'
    AND OLD.decision_reason='fee_authority_unavailable' AND OLD.provider_domain='test' AND OLD.charge_bearer='shop'
    AND OLD.applied_payment_id IS NULL AND OLD.late_payment_id IS NULL AND OLD.applied_amount_kobo=0 AND OLD.applied_fee_kobo=0
    AND NEW.state='received' AND NEW.review_reason IS NULL
    AND ROW(NEW.applied_amount_kobo,NEW.applied_fee_kobo,NEW.matched_order_id,NEW.applied_payment_id,NEW.late_payment_id,
       NEW.charge_bearer,NEW.decision_reason,NEW.apply_attempts)
      IS NOT DISTINCT FROM ROW(OLD.applied_amount_kobo,OLD.applied_fee_kobo,OLD.matched_order_id,OLD.applied_payment_id,OLD.late_payment_id,
       OLD.charge_bearer,OLD.decision_reason,OLD.apply_attempts)
    AND EXISTS(SELECT 1 FROM private.dva_held_recovery_grants_671 g WHERE g.state='attempting' AND g.recovery_txid=pg_current_xact_id()
      AND g.transfer_id=OLD.id AND g.business_id=OLD.business_id AND g.customer_id=OLD.customer_id AND g.account_id=OLD.account_id
      AND g.order_id=OLD.matched_order_id AND g.integration_id=OLD.provider_integration_id)
  THEN RETURN NEW; END IF;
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
   SELECT w.transfer_id,t.business_id,t.amount_kobo,t.provider_reference AS reference,w.reason,w.created_at,
      CASE WHEN w.reason='fee_authority_unavailable' THEN t.matched_order_id END AS matched_order_id,
      CASE WHEN w.reason='fee_authority_unavailable' THEN CASE WHEN g.state IN ('authorized','applied') THEN g.proof_sha256
       WHEN t.state='review' AND t.applied_payment_id IS NULL THEN private.dva_held_proof_671(t.id) END END AS recovery_proof_sha256,
      CASE WHEN w.reason='fee_authority_unavailable' THEN CASE WHEN g.state IN ('authorized','applied') THEN g.config_version_id::text
       WHEN t.state='review' AND t.applied_payment_id IS NULL THEN private.dva_fee_ready_671(t.business_id,t.amount_kobo::numeric/100)->>'config_version_id' END END AS recovery_config_version_id,
      CASE WHEN w.reason='fee_authority_unavailable' THEN g.state END AS recovery_grant_state,
      CASE WHEN w.reason='fee_authority_unavailable' THEN g.request_id END AS recovery_request_id
     FROM private.dva_test_authority_664 c
     JOIN public.virtual_account_transfers t ON t.provider_domain='test' AND t.provider_integration_id=c.integration_id
     JOIN private.dva_w30_659 w ON w.transfer_id=t.id
     LEFT JOIN LATERAL (SELECT x.proof_sha256,x.config_version_id,CASE WHEN x.state='authorized' AND x.expires_at<=clock_timestamp() THEN 'expired' ELSE x.state END AS state,x.request_id FROM private.dva_held_recovery_grants_671 x
       WHERE x.transfer_id=t.id ORDER BY x.authorized_at DESC,x.request_id LIMIT 1) g ON true
    WHERE c.singleton AND c.provider_evidence_sha256 IS NOT NULL AND c.business_id=p_test_business_id
      AND c.integration_id=p_integration_id
      AND (t.business_id=c.business_id OR (t.business_id IS NULL AND t.account_id IS NULL AND t.customer_id IS NULL
        AND t.state='internal_review' AND t.review_reason='unknown_number' AND w.reason='unknown_number'))
    ORDER BY w.created_at DESC,w.transfer_id LIMIT greatest(0,least(coalesce(p_limit,0),100))
 ) q;
 RETURN items;
END; $$;

ALTER FUNCTION private.dva_fee_ready_671(uuid,numeric) OWNER TO postgres;
REVOKE ALL ON FUNCTION private.dva_fee_ready_671(uuid,numeric) FROM PUBLIC,anon,authenticated,service_role;
ALTER FUNCTION private.dva_pre_payment_hold_671(uuid,uuid,uuid) OWNER TO postgres;
REVOKE ALL ON FUNCTION private.dva_pre_payment_hold_671(uuid,uuid,uuid) FROM PUBLIC,anon,authenticated,service_role;
ALTER FUNCTION private.dva_held_proof_671(uuid) OWNER TO postgres;
REVOKE ALL ON FUNCTION private.dva_held_proof_671(uuid) FROM PUBLIC,anon,authenticated,service_role;
ALTER FUNCTION private.dva_held_context_671(uuid,uuid,uuid,bigint,text,uuid) OWNER TO postgres;
REVOKE ALL ON FUNCTION private.dva_held_context_671(uuid,uuid,uuid,bigint,text,uuid) FROM PUBLIC,anon,authenticated,service_role;
ALTER FUNCTION private.dva_held_params_671(uuid,bigint,uuid,uuid,uuid,text,uuid,text) OWNER TO postgres;
REVOKE ALL ON FUNCTION private.dva_held_params_671(uuid,bigint,uuid,uuid,uuid,text,uuid,text) FROM PUBLIC,anon,authenticated,service_role;
ALTER FUNCTION public.svc_dva_fee_preflight(uuid,numeric) OWNER TO postgres;
REVOKE ALL ON FUNCTION public.svc_dva_fee_preflight(uuid,numeric) FROM PUBLIC,anon,authenticated,service_role;
GRANT EXECUTE ON FUNCTION public.svc_dva_fee_preflight(uuid,numeric) TO service_role;
ALTER FUNCTION public.svc_dva_admit_order_payment_dispatch(uuid,uuid,uuid) OWNER TO postgres;
REVOKE ALL ON FUNCTION public.svc_dva_admit_order_payment_dispatch(uuid,uuid,uuid) FROM PUBLIC,anon,authenticated,service_role;
GRANT EXECUTE ON FUNCTION public.svc_dva_admit_order_payment_dispatch(uuid,uuid,uuid) TO service_role;
ALTER FUNCTION public.svc_dva_authorize_held_test_recovery(uuid,text,uuid,uuid,bigint,uuid,uuid,uuid,text,uuid,text) OWNER TO postgres;
REVOKE ALL ON FUNCTION public.svc_dva_authorize_held_test_recovery(uuid,text,uuid,uuid,bigint,uuid,uuid,uuid,text,uuid,text) FROM PUBLIC,anon,authenticated,service_role;
GRANT EXECUTE ON FUNCTION public.svc_dva_authorize_held_test_recovery(uuid,text,uuid,uuid,bigint,uuid,uuid,uuid,text,uuid,text) TO service_role;
ALTER FUNCTION public.svc_dva_reconcile_held_test_receipt(uuid,text,uuid,uuid,bigint,uuid,uuid,uuid,text,uuid,text) OWNER TO postgres;
REVOKE ALL ON FUNCTION public.svc_dva_reconcile_held_test_receipt(uuid,text,uuid,uuid,bigint,uuid,uuid,uuid,text,uuid,text) FROM PUBLIC,anon,authenticated,service_role;
GRANT EXECUTE ON FUNCTION public.svc_dva_reconcile_held_test_receipt(uuid,text,uuid,uuid,bigint,uuid,uuid,uuid,text,uuid,text) TO service_role;

DO $verify$
DECLARE f record; rel record;
BEGIN
 FOR f IN SELECT p.oid,n.nspname,p.proname,p.prosecdef,p.proconfig,p.proowner FROM pg_proc p JOIN pg_namespace n ON n.oid=p.pronamespace
   WHERE (n.nspname='private' AND p.proname LIKE 'dva_%_671') OR (n.nspname='public' AND p.proname IN
     ('svc_dva_fee_preflight','svc_dva_admit_order_payment_dispatch','svc_dva_authorize_held_test_recovery','svc_dva_reconcile_held_test_receipt'))
 LOOP
   IF f.prosecdef IS DISTINCT FROM (f.nspname='public') OR f.proowner<>'postgres'::regrole OR f.proconfig IS DISTINCT FROM ARRAY['search_path=""']::text[]
     OR has_function_privilege('anon',f.oid,'EXECUTE') OR has_function_privilege('authenticated',f.oid,'EXECUTE')
     OR has_function_privilege('service_role',f.oid,'EXECUTE') IS DISTINCT FROM (f.nspname='public')
     OR EXISTS(SELECT 1 FROM pg_proc p,LATERAL aclexplode(COALESCE(p.proacl,acldefault('f',p.proowner))) a
       WHERE p.oid=f.oid AND (a.grantee NOT IN (p.proowner,'service_role'::regrole) OR a.is_grantable))
   THEN RAISE EXCEPTION 'M671 authority drift %',f.proname; END IF;
 END LOOP;
 SELECT c.oid,c.relrowsecurity INTO rel FROM pg_class c WHERE c.oid='private.dva_held_recovery_grants_671'::regclass;
 IF NOT rel.relrowsecurity OR EXISTS(SELECT 1 FROM pg_class c,LATERAL aclexplode(COALESCE(c.relacl,acldefault('r',c.relowner))) a WHERE c.oid=rel.oid AND a.grantee<>c.relowner)
   OR EXISTS(SELECT 1 FROM private.dva_held_recovery_grants_671) THEN RAISE EXCEPTION 'M671 grant scope drift'; END IF;
END $verify$;
COMMIT;
