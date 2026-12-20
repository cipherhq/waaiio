-- M664: staging test-mode capability, exact synthetic shop enrollment and
-- step-up-bound administration. Live provider configuration and refund
-- dispatch remain separately gated. No rollout is enabled on installation.
BEGIN;
SET LOCAL lock_timeout='5s';
LOCK TABLE private.dva_rollout_657 IN SHARE ROW EXCLUSIVE MODE;
LOCK TABLE public.virtual_account_transfers IN SHARE ROW EXCLUSIVE MODE;
DO $guard$
BEGIN
  IF EXISTS(SELECT 1 FROM private.dva_rollout_657 WHERE singleton AND enabled)
    OR EXISTS(SELECT 1 FROM public.virtual_account_transfers)
    OR EXISTS(SELECT 1 FROM public.payments WHERE metadata->'dva'='true'::jsonb) THEN
    RAISE EXCEPTION 'M664 requires inactive unused DVA authority';
  END IF;
END; $guard$;

-- Authenticated merchant payment history gets only the non-sensitive derived
-- flag, never raw payment metadata or finalization timestamps. Ordinary rows
-- retain their historical visibility, even if their old finalization is NULL.
ALTER TABLE public.payments ADD COLUMN dva_sale_visible boolean NOT NULL DEFAULT true;
CREATE FUNCTION private.dva_sale_visibility_664() RETURNS trigger
LANGUAGE plpgsql SECURITY INVOKER SET search_path='' AS $$
BEGIN
  NEW.dva_sale_visible:=NEW.metadata->'dva' IS DISTINCT FROM 'true'::jsonb OR NEW.finalization_completed_at IS NOT NULL;
  RETURN NEW;
END; $$;
CREATE TRIGGER dva_sale_visibility_664 BEFORE INSERT OR UPDATE OF metadata,finalization_completed_at,dva_sale_visible
  ON public.payments FOR EACH ROW EXECUTE FUNCTION private.dva_sale_visibility_664();
ALTER FUNCTION private.dva_sale_visibility_664() OWNER TO postgres;
REVOKE ALL ON FUNCTION private.dva_sale_visibility_664() FROM PUBLIC,anon,authenticated,service_role;
GRANT SELECT(dva_sale_visible) ON public.payments TO authenticated,service_role;

CREATE TABLE private.dva_test_authority_664 (
  singleton boolean PRIMARY KEY DEFAULT true CHECK(singleton),
  business_id uuid REFERENCES public.businesses(id) ON DELETE RESTRICT,
  integration_id bigint CHECK(integration_id BETWEEN 1 AND 9007199254740991),
  provider_evidence_sha256 text CHECK(provider_evidence_sha256 ~ '^[0-9a-f]{64}$'),
  configured_by uuid REFERENCES public.profiles(id),
  configured_at timestamptz,
  acceptance_sha256 text CHECK(acceptance_sha256 ~ '^[0-9a-f]{64}$'),
  accepted_by uuid REFERENCES public.profiles(id),
  accepted_at timestamptz,
  CHECK(num_nonnulls(business_id,integration_id,provider_evidence_sha256,configured_by,configured_at) IN (0,5)),
  CHECK(num_nonnulls(acceptance_sha256,accepted_by,accepted_at) IN (0,3)),
  CHECK(acceptance_sha256 IS NULL OR provider_evidence_sha256 IS NOT NULL)
);
ALTER TABLE private.dva_test_authority_664 OWNER TO postgres;
ALTER TABLE private.dva_test_authority_664 ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON TABLE private.dva_test_authority_664 FROM PUBLIC,anon,authenticated,service_role;
INSERT INTO private.dva_test_authority_664(singleton) VALUES(true);

-- Preserve every existing step-up action. The four DVA-specific actions are
-- fresh, single-use and parameter-bound by the existing M572 consumer.
DO $action_pin$
DECLARE v_definition text;
BEGIN
  SELECT pg_get_constraintdef(oid) INTO v_definition FROM pg_constraint
   WHERE conrelid='public.admin_step_up_authorizations'::regclass AND conname='admin_step_up_authorizations_action_type_check';
  IF md5(v_definition) IS DISTINCT FROM '224152030d0d674a054a648480ee02a8' THEN RAISE EXCEPTION 'M664 admin step-up action constraint drift'; END IF;
END; $action_pin$;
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

-- SQL counterpart of the established recursive stableStringify operation.
-- Known parameter keys are ASCII; integer minor units and tax quantities are exact.
CREATE FUNCTION private.dva_canonical_json_664(p_value jsonb) RETURNS text
LANGUAGE plpgsql IMMUTABLE SECURITY INVOKER SET search_path='' AS $$
DECLARE result text;
BEGIN
  CASE jsonb_typeof(p_value)
    WHEN 'object' THEN
      SELECT '{'||COALESCE(string_agg(to_json(k)::text||':'||private.dva_canonical_json_664(v),',' ORDER BY k COLLATE "C"),'')||'}'
        INTO result FROM jsonb_each(p_value) e(k,v);
    WHEN 'array' THEN
      SELECT '['||COALESCE(string_agg(private.dva_canonical_json_664(v),',' ORDER BY i),'')||']'
        INTO result FROM jsonb_array_elements(p_value) WITH ORDINALITY e(v,i);
    WHEN 'number' THEN result:=trim_scale((p_value#>>'{}')::numeric)::text;
    ELSE result:=COALESCE(p_value::text,'null');
  END CASE;
  RETURN result;
END; $$;

-- The HTTP route verifies the bearer token and canonical staging deployment;
-- the database additionally rechecks live admin authority and the same aal2
-- session before consuming the tightly bound step-up. No profile-role trust.
CREATE FUNCTION private.dva_admin_session_664(p_admin_id uuid,p_session_id text) RETURNS boolean
LANGUAGE plpgsql VOLATILE SECURITY INVOKER SET search_path='' AS $$
BEGIN
  IF p_admin_id IS NULL OR p_session_id IS NULL OR p_session_id !~ '^[0-9a-fA-F-]{36}$' THEN RETURN false; END IF;
  PERFORM 1 FROM auth.users u WHERE u.id=p_admin_id AND u.raw_app_meta_data->>'role' IN ('admin','finance') FOR SHARE;
  IF NOT FOUND THEN RETURN false; END IF;
  PERFORM 1 FROM auth.sessions s WHERE s.id=p_session_id::uuid AND s.user_id=p_admin_id AND s.aal::text='aal2' FOR SHARE;
  RETURN FOUND;
EXCEPTION WHEN invalid_text_representation THEN RETURN false;
END; $$;

CREATE FUNCTION private.dva_shop_eligible_664(p_business_id uuid) RETURNS boolean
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

CREATE FUNCTION private.dva_step_664(p_admin uuid,p_session text,p_step uuid,p_action text,p_target text,p_params jsonb)
RETURNS void LANGUAGE plpgsql SECURITY INVOKER SET search_path='' AS $$
BEGIN
  IF NOT private.dva_admin_session_664(p_admin,p_session) THEN RAISE EXCEPTION 'dva_admin_required' USING ERRCODE='42501'; END IF;
  PERFORM private.consume_admin_step_up(p_step,p_admin,p_session,p_action,p_target,private.dva_canonical_json_664(p_params));
END; $$;

CREATE FUNCTION private.dva_admin_audit_664(p_admin uuid,p_business uuid,p_action text,p_step uuid,p_reason text,p_details jsonb)
RETURNS void LANGUAGE sql SECURITY INVOKER SET search_path='' AS $$
  INSERT INTO public.admin_audit_logs(actor_id,action,entity_type,entity_id,details)
    VALUES(p_admin,p_action,'titan_dva',p_business,COALESCE(p_details,'{}'::jsonb)||jsonb_build_object('reason',p_reason,'step_up_id',p_step));
$$;

CREATE FUNCTION public.svc_dva_admin_status(p_admin_id uuid,p_session_id text) RETURNS jsonb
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

-- Admin review is bound to the configured test shop and exact provider
-- integration before the limit. Unattributed unknown-account receipts belong
-- in the same provider review queue, never in another merchant's queue.
CREATE FUNCTION public.svc_dva_admin_w30_list(p_admin_id uuid,p_session_id text,p_test_business_id uuid,p_integration_id bigint,p_limit integer)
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
ALTER FUNCTION public.svc_dva_admin_w30_list(uuid,text,uuid,bigint,integer) OWNER TO postgres;
REVOKE ALL ON FUNCTION public.svc_dva_admin_w30_list(uuid,text,uuid,bigint,integer) FROM PUBLIC,anon,authenticated,service_role;
GRANT EXECUTE ON FUNCTION public.svc_dva_admin_w30_list(uuid,text,uuid,bigint,integer) TO service_role;

CREATE FUNCTION public.svc_dva_admin_configure_test(p_admin_id uuid,p_session_id text,p_step_up_id uuid,p_test_business_id uuid,
 p_integration_id bigint,p_evidence_sha256 text,p_reason text) RETURNS jsonb
LANGUAGE plpgsql SECURITY DEFINER SET search_path='' AS $$
DECLARE r private.dva_rollout_657%ROWTYPE; c private.dva_test_authority_664%ROWTYPE; reason text:=btrim(p_reason);
BEGIN
 IF p_test_business_id IS NULL OR p_integration_id IS NULL OR p_integration_id NOT BETWEEN 1 AND 9007199254740991
   OR p_evidence_sha256 IS NULL OR p_evidence_sha256 !~ '^[0-9a-f]{64}$' OR reason IS NULL OR length(reason) NOT BETWEEN 3 AND 500 OR reason ~ '[[:cntrl:]]' THEN RETURN jsonb_build_object('status','invalid'); END IF;
 PERFORM private.dva_step_664(p_admin_id,p_session_id,p_step_up_id,'titan_dva_test_configure',p_test_business_id::text,
   jsonb_build_object('business_id',p_test_business_id,'integration_id',p_integration_id,'evidence_sha256',p_evidence_sha256,'reason',reason));
 SELECT * INTO r FROM private.dva_rollout_657 WHERE singleton FOR UPDATE;
 SELECT * INTO c FROM private.dva_test_authority_664 WHERE singleton FOR UPDATE;
 IF r.enabled OR NOT private.dva_shop_eligible_664(p_test_business_id)
   OR EXISTS(SELECT 1 FROM private.dva_shop_enrollment_657 e WHERE e.enabled AND e.business_id<>p_test_business_id)
   OR EXISTS(SELECT 1 FROM public.customer_virtual_accounts a WHERE a.business_id<>p_test_business_id
      OR a.provider_domain<>'test' OR a.provider_integration_id<>p_integration_id) THEN
   PERFORM private.dva_admin_audit_664(p_admin_id,p_test_business_id,'titan_dva_test_configuration_refused',p_step_up_id,reason,jsonb_build_object('integration_id',p_integration_id));
   RETURN jsonb_build_object('status','ineligible_or_active');
 END IF;
 UPDATE private.dva_rollout_657 SET enabled=false,provider_domain='test',provider_integration_id=p_integration_id,provider_certified=true WHERE singleton;
 UPDATE private.dva_test_authority_664 SET business_id=p_test_business_id,integration_id=p_integration_id,
   provider_evidence_sha256=p_evidence_sha256,configured_by=p_admin_id,configured_at=clock_timestamp(),
   acceptance_sha256=NULL,accepted_by=NULL,accepted_at=NULL WHERE singleton;
 PERFORM private.dva_admin_audit_664(p_admin_id,p_test_business_id,'titan_dva_test_configured',p_step_up_id,reason,
   jsonb_build_object('provider_domain','test','integration_id',p_integration_id,'evidence_sha256',p_evidence_sha256,'rollout_enabled',false));
 RETURN jsonb_build_object('status','configured','domain','test','integration_id',p_integration_id,'enabled',false);
END; $$;

CREATE FUNCTION public.svc_dva_admin_set_shop(p_admin_id uuid,p_session_id text,p_step_up_id uuid,p_business_id uuid,p_enabled boolean,p_reason text)
RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path='' AS $$
DECLARE c private.dva_test_authority_664%ROWTYPE; reason text:=btrim(p_reason);
BEGIN
 IF p_business_id IS NULL OR p_enabled IS NULL OR reason IS NULL OR length(reason) NOT BETWEEN 3 AND 500 OR reason ~ '[[:cntrl:]]' THEN RETURN jsonb_build_object('status','invalid'); END IF;
 PERFORM private.dva_step_664(p_admin_id,p_session_id,p_step_up_id,'titan_dva_shop_enrollment',p_business_id::text,
   jsonb_build_object('business_id',p_business_id,'enabled',p_enabled,'reason',reason));
 PERFORM 1 FROM private.dva_rollout_657 WHERE singleton FOR UPDATE;
 SELECT * INTO c FROM private.dva_test_authority_664 WHERE singleton FOR UPDATE;
 IF p_enabled AND (c.business_id IS DISTINCT FROM p_business_id OR c.provider_evidence_sha256 IS NULL OR NOT private.dva_shop_eligible_664(p_business_id)) THEN
   PERFORM private.dva_admin_audit_664(p_admin_id,p_business_id,'titan_dva_shop_enrollment_refused',p_step_up_id,reason,jsonb_build_object('enabled',false));
   RETURN jsonb_build_object('status','ineligible');
 END IF;
 -- A pause may disable any existing enrollment without requiring current
 -- eligibility or successful provider configuration.
 IF p_enabled THEN
   INSERT INTO private.dva_shop_enrollment_657(business_id,enabled) VALUES(p_business_id,true) ON CONFLICT(business_id) DO UPDATE SET enabled=true;
 ELSE
   UPDATE private.dva_shop_enrollment_657 SET enabled=false WHERE business_id=p_business_id;
 END IF;
 PERFORM private.dva_admin_audit_664(p_admin_id,p_business_id,'titan_dva_shop_enrollment',p_step_up_id,reason,jsonb_build_object('enabled',p_enabled));
 RETURN jsonb_build_object('status','configured','enabled',p_enabled);
END; $$;

CREATE FUNCTION public.svc_dva_admin_set_rollout(p_admin_id uuid,p_session_id text,p_step_up_id uuid,p_enabled boolean,
 p_integration_id bigint,p_acceptance_sha256 text,p_reason text) RETURNS jsonb
LANGUAGE plpgsql SECURITY DEFINER SET search_path='' AS $$
DECLARE r private.dva_rollout_657%ROWTYPE; c private.dva_test_authority_664%ROWTYPE; reason text:=btrim(p_reason);
BEGIN
 IF p_enabled IS NULL OR reason IS NULL OR length(reason) NOT BETWEEN 3 AND 500 OR reason ~ '[[:cntrl:]]'
   OR p_acceptance_sha256 IS NOT NULL AND p_acceptance_sha256 !~ '^[0-9a-f]{64}$' THEN RETURN jsonb_build_object('status','invalid'); END IF;
 PERFORM private.dva_step_664(p_admin_id,p_session_id,p_step_up_id,'titan_dva_test_rollout','titan-dva',
   jsonb_build_object('enabled',p_enabled,'integration_id',p_integration_id,'acceptance_sha256',p_acceptance_sha256,'reason',reason));
 SELECT * INTO r FROM private.dva_rollout_657 WHERE singleton FOR UPDATE;
 SELECT * INTO c FROM private.dva_test_authority_664 WHERE singleton FOR UPDATE;
 IF p_enabled THEN
   IF p_acceptance_sha256 IS NULL OR c.provider_evidence_sha256 IS NULL OR c.business_id IS NULL
      OR NOT r.provider_certified OR r.provider_domain IS DISTINCT FROM 'test'
      OR r.provider_integration_id IS DISTINCT FROM c.integration_id OR p_integration_id IS DISTINCT FROM c.integration_id
      OR NOT private.dva_shop_eligible_664(c.business_id)
      OR NOT EXISTS(SELECT 1 FROM private.dva_shop_enrollment_657 e WHERE e.business_id=c.business_id AND e.enabled)
      OR EXISTS(SELECT 1 FROM private.dva_shop_enrollment_657 e WHERE e.business_id<>c.business_id AND e.enabled) THEN
     PERFORM private.dva_admin_audit_664(p_admin_id,c.business_id,'titan_dva_test_activation_refused',p_step_up_id,reason,jsonb_build_object('enabled',false));
     RETURN jsonb_build_object('status','activation_blocked','reason','test_acceptance_or_eligibility_missing');
   END IF;
   UPDATE private.dva_test_authority_664 SET acceptance_sha256=p_acceptance_sha256,accepted_by=p_admin_id,accepted_at=clock_timestamp() WHERE singleton;
 END IF;
 UPDATE private.dva_rollout_657 SET enabled=p_enabled WHERE singleton;
 PERFORM private.dva_admin_audit_664(p_admin_id,c.business_id,'titan_dva_test_rollout',p_step_up_id,reason,
   jsonb_build_object('enabled',p_enabled,'domain','test','integration_id',c.integration_id,'acceptance_sha256',p_acceptance_sha256));
 RETURN jsonb_build_object('status','configured','enabled',p_enabled,'domain','test','live_activation','blocked','refund_dispatch_certified',false);
END; $$;

-- This certification checkpoint only admits refund reservation for the exact
-- configured test shop. It cannot dispatch a provider refund. Held-money charge
-- accounting and the L7 late refund writer require their own completed authority.
CREATE FUNCTION private.dva_test_refund_admitted_664(p_transfer_id uuid,p_business_id uuid) RETURNS boolean
LANGUAGE sql STABLE SECURITY INVOKER SET search_path='' AS $$
 SELECT EXISTS(SELECT 1 FROM private.dva_test_authority_664 c JOIN public.virtual_account_transfers t
    ON t.business_id=c.business_id AND t.provider_integration_id=c.integration_id
    WHERE c.singleton AND c.provider_evidence_sha256 IS NOT NULL AND c.business_id=p_business_id
      AND t.id=p_transfer_id AND t.provider_domain='test' AND t.custody_route='platform');
$$;
CREATE FUNCTION public.svc_dva_reserve_owner_refund(p_transfer_id uuid,p_business_id uuid,p_request_id uuid,p_amount_kobo bigint,
 p_owner_id uuid,p_reason text,p_tax_selection jsonb DEFAULT NULL) RETURNS jsonb
LANGUAGE plpgsql SECURITY DEFINER SET search_path='' AS $$
BEGIN
 IF p_request_id IS NULL OR p_owner_id IS NULL OR NOT private.dva_test_refund_admitted_664(p_transfer_id,p_business_id)
   OR NOT EXISTS(SELECT 1 FROM public.businesses b WHERE b.id=p_business_id AND b.owner_id=p_owner_id AND b.status='active') THEN RETURN jsonb_build_object('status','ineligible'); END IF;
 RETURN private.dva_reserve_refund_662(p_transfer_id,p_business_id,p_request_id,p_amount_kobo,p_owner_id,'business',p_reason,p_tax_selection);
END; $$;
CREATE FUNCTION public.svc_dva_reserve_admin_refund(p_admin_id uuid,p_session_id text,p_step_up_id uuid,p_transfer_id uuid,
 p_business_id uuid,p_request_id uuid,p_amount_kobo bigint,p_reason text,p_tax_selection jsonb DEFAULT NULL) RETURNS jsonb
LANGUAGE plpgsql SECURITY DEFINER SET search_path='' AS $$
DECLARE reason text:=btrim(p_reason); result jsonb;
BEGIN
 IF p_request_id IS NULL OR p_transfer_id IS NULL OR p_business_id IS NULL OR p_amount_kobo IS NULL OR p_amount_kobo NOT BETWEEN 1 AND 9007199254740991
   OR reason IS NULL OR length(reason) NOT BETWEEN 3 AND 500 OR reason ~ '[[:cntrl:]]' THEN RETURN jsonb_build_object('status','invalid'); END IF;
 PERFORM private.dva_step_664(p_admin_id,p_session_id,p_step_up_id,'titan_dva_refund_reserve',p_transfer_id::text,
   jsonb_build_object('business_id',p_business_id,'request_id',p_request_id,'amount_kobo',p_amount_kobo,'reason',reason,'tax_selection',p_tax_selection));
 IF NOT private.dva_test_refund_admitted_664(p_transfer_id,p_business_id) THEN result:=jsonb_build_object('status','ineligible');
 ELSIF EXISTS(SELECT 1 FROM public.virtual_account_transfers t WHERE t.id=p_transfer_id
   AND t.state IN ('held_unmatched','held_mismatch','held_order_type','refund_failed') AND t.charge_bearer='shop' AND t.held_fee_kobo>0)
 THEN result:=jsonb_build_object('status','held_charge_authority_required');
 ELSE result:=private.dva_reserve_refund_662(p_transfer_id,p_business_id,p_request_id,p_amount_kobo,p_admin_id,'admin',reason,p_tax_selection); END IF;
 PERFORM private.dva_admin_audit_664(p_admin_id,p_business_id,'titan_dva_refund_reserve',p_step_up_id,reason,
   jsonb_build_object('transfer_id',p_transfer_id,'request_id',p_request_id,'amount_kobo',p_amount_kobo,'result',result->>'status'));
 RETURN result;
END; $$;

CREATE FUNCTION public.svc_dva_lookup_standard_refund(p_refund_id uuid) RETURNS jsonb
LANGUAGE sql STABLE SECURITY DEFINER SET search_path='' AS $$
 SELECT COALESCE((SELECT jsonb_build_object('status','found','ledger_id',l.id,'state',l.state,'refund_id',l.refund_id)
  FROM public.virtual_account_refunds l JOIN public.virtual_account_transfers t ON t.id=l.transfer_id
  JOIN public.customer_virtual_accounts a ON a.id=t.account_id
  JOIN public.refunds r ON r.id=l.refund_id AND r.payment_id=t.applied_payment_id
  JOIN public.payments p ON p.id=r.payment_id
  WHERE l.refund_id=p_refund_id AND l.purpose IN ('sale','late') AND p.metadata->'dva'='true'::jsonb
    AND p.metadata->>'dva_transfer_id'=t.id::text AND p.metadata->>'dva_account_id'=a.id::text
    AND p.gateway='paystack' AND p.currency='NGN' AND p.business_id=l.business_id AND p.user_id=t.customer_id
    AND a.business_id=l.business_id AND a.customer_id=t.customer_id AND t.business_id=l.business_id
    AND r.business_id=l.business_id AND r.gateway='paystack' AND r.is_direct_split=false
    AND r.amount*100=l.amount_kobo AND a.custody_route='platform' AND t.custody_route='platform'
    AND l.provider_domain=t.provider_domain AND a.provider_domain=t.provider_domain
    AND l.provider_integration_id=t.provider_integration_id AND a.provider_integration_id=t.provider_integration_id
    AND a.paystack_customer_code=t.paystack_customer_code),jsonb_build_object('status','none'));
$$;

-- Expose only a fresh ordinary unpaid order's own account hint. An eligible
-- first-shop customer without an account may be offered opt-in; closed or
-- unsupported order types never expose a number.
CREATE FUNCTION public.svc_dva_checkout_hint(p_order_id uuid,p_business_id uuid,p_customer_id uuid,p_phone text)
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
ALTER FUNCTION public.svc_dva_checkout_hint(uuid,uuid,uuid,text) OWNER TO postgres;
REVOKE ALL ON FUNCTION public.svc_dva_checkout_hint(uuid,uuid,uuid,text) FROM PUBLIC,anon,authenticated,service_role;
GRANT EXECUTE ON FUNCTION public.svc_dva_checkout_hint(uuid,uuid,uuid,text) TO service_role;

ALTER FUNCTION private.dva_canonical_json_664(jsonb) OWNER TO postgres;
ALTER FUNCTION private.dva_admin_session_664(uuid,text) OWNER TO postgres;
ALTER FUNCTION private.dva_shop_eligible_664(uuid) OWNER TO postgres;
ALTER FUNCTION private.dva_step_664(uuid,text,uuid,text,text,jsonb) OWNER TO postgres;
ALTER FUNCTION private.dva_admin_audit_664(uuid,uuid,text,uuid,text,jsonb) OWNER TO postgres;
ALTER FUNCTION private.dva_test_refund_admitted_664(uuid,uuid) OWNER TO postgres;
ALTER FUNCTION public.svc_dva_admin_status(uuid,text) OWNER TO postgres;
ALTER FUNCTION public.svc_dva_admin_configure_test(uuid,text,uuid,uuid,bigint,text,text) OWNER TO postgres;
ALTER FUNCTION public.svc_dva_admin_set_shop(uuid,text,uuid,uuid,boolean,text) OWNER TO postgres;
ALTER FUNCTION public.svc_dva_admin_set_rollout(uuid,text,uuid,boolean,bigint,text,text) OWNER TO postgres;
ALTER FUNCTION public.svc_dva_reserve_owner_refund(uuid,uuid,uuid,bigint,uuid,text,jsonb) OWNER TO postgres;
ALTER FUNCTION public.svc_dva_reserve_admin_refund(uuid,text,uuid,uuid,uuid,uuid,bigint,text,jsonb) OWNER TO postgres;
ALTER FUNCTION public.svc_dva_lookup_standard_refund(uuid) OWNER TO postgres;
REVOKE ALL ON FUNCTION private.dva_canonical_json_664(jsonb),private.dva_admin_session_664(uuid,text),private.dva_shop_eligible_664(uuid),
 private.dva_step_664(uuid,text,uuid,text,text,jsonb),private.dva_admin_audit_664(uuid,uuid,text,uuid,text,jsonb),private.dva_test_refund_admitted_664(uuid,uuid),
 public.svc_dva_admin_status(uuid,text),public.svc_dva_admin_configure_test(uuid,text,uuid,uuid,bigint,text,text),
 public.svc_dva_admin_set_shop(uuid,text,uuid,uuid,boolean,text),public.svc_dva_admin_set_rollout(uuid,text,uuid,boolean,bigint,text,text),
 public.svc_dva_reserve_owner_refund(uuid,uuid,uuid,bigint,uuid,text,jsonb),public.svc_dva_reserve_admin_refund(uuid,text,uuid,uuid,uuid,uuid,bigint,text,jsonb),
 public.svc_dva_lookup_standard_refund(uuid) FROM PUBLIC,anon,authenticated,service_role;
GRANT EXECUTE ON FUNCTION public.svc_dva_admin_status(uuid,text),public.svc_dva_admin_configure_test(uuid,text,uuid,uuid,bigint,text,text),
 public.svc_dva_admin_set_shop(uuid,text,uuid,uuid,boolean,text),public.svc_dva_admin_set_rollout(uuid,text,uuid,boolean,bigint,text,text),
 public.svc_dva_reserve_owner_refund(uuid,uuid,uuid,bigint,uuid,text,jsonb),public.svc_dva_reserve_admin_refund(uuid,text,uuid,uuid,uuid,uuid,bigint,text,jsonb),
 public.svc_dva_lookup_standard_refund(uuid) TO service_role;
-- Existing admin sale/fee reports preserve ordinary rows and exclude only
-- a DVA row whose payment never completed. The held DVA queue is separate.
DO $report_before$
BEGIN
 IF md5(pg_get_functiondef('private.admin_platform_money(timestamp with time zone,timestamp with time zone,text,text,integer)'::regprocedure)) IS DISTINCT FROM 'af553785ad8299a0fe72f3d0be9bec0d' OR (SELECT proacl::text FROM pg_proc WHERE oid='private.admin_platform_money(timestamp with time zone,timestamp with time zone,text,text,integer)'::regprocedure) IS DISTINCT FROM '{postgres=X/postgres,service_role=X/postgres}' THEN RAISE EXCEPTION 'M664 report authority drift'; END IF;
 IF md5(pg_get_functiondef('private.admin_finance_money(timestamp with time zone,timestamp with time zone,text,uuid,text)'::regprocedure)) IS DISTINCT FROM '1ab8996452367a747c309f0c198b0e7b' OR (SELECT proacl::text FROM pg_proc WHERE oid='private.admin_finance_money(timestamp with time zone,timestamp with time zone,text,uuid,text)'::regprocedure) IS DISTINCT FROM '{postgres=X/postgres,service_role=X/postgres}' THEN RAISE EXCEPTION 'M664 report authority drift'; END IF;
END; $report_before$;
CREATE OR REPLACE FUNCTION private.admin_platform_money(p_from timestamp with time zone, p_to timestamp with time zone, p_tz text, p_bucket text DEFAULT NULL::text, p_top_shops integer DEFAULT 0)
 RETURNS jsonb
 LANGUAGE plpgsql
 STABLE SECURITY DEFINER
 SET search_path TO ''
AS $function$
-- M592: Dashboard money (read only). p_from NULL = from the start.
DECLARE
  v_result jsonb;
BEGIN
  IF p_to IS NULL OR (p_from IS NOT NULL AND p_from >= p_to) THEN
    RAISE EXCEPTION 'admin_platform_money: invalid window' USING ERRCODE = '22023';
  END IF;
  IF p_bucket IS NOT NULL AND p_bucket NOT IN ('day', 'week', 'month') THEN
    RAISE EXCEPTION 'admin_platform_money: invalid bucket' USING ERRCODE = '22023';
  END IF;
  IF p_top_shops IS NULL OR p_top_shops < 0 OR p_top_shops > 50 THEN
    RAISE EXCEPTION 'admin_platform_money: invalid top shops' USING ERRCODE = '22023';
  END IF;
  IF p_tz IS NULL OR NOT EXISTS (SELECT 1 FROM pg_catalog.pg_timezone_names z WHERE z.name = p_tz) THEN
    RAISE EXCEPTION 'admin_platform_money: invalid time zone' USING ERRCODE = '22023';
  END IF;

  WITH lines AS (
    SELECT f.business_id, f.created_at AS at,
           CASE WHEN pg_catalog.upper(pg_catalog.btrim(p.currency)) ~ '^[A-Z]{3}$'
                THEN pg_catalog.upper(pg_catalog.btrim(p.currency)) END AS currency,
           pg_catalog.round(f.fee_total * 100)::bigint AS fees,
           pg_catalog.round(COALESCE(f.reseller_commission, 0) * 100)::bigint AS reseller_share,
           0::bigint AS plans,
           0::bigint AS customer_payments
      FROM public.platform_fees f
      LEFT JOIN public.payments p ON p.id = f.payment_id
     WHERE f.waived = false AND f.refunded_at IS NULL
       AND COALESCE(p.dva_sale_visible,true)
       AND (p_from IS NULL OR f.created_at >= p_from) AND f.created_at < p_to
    UNION ALL
    SELECT s.business_id, s.created_at,
           CASE WHEN pg_catalog.upper(pg_catalog.btrim(s.currency)) ~ '^[A-Z]{3}$'
                THEN pg_catalog.upper(pg_catalog.btrim(s.currency)) END,
           0, 0, s.amount::bigint, 0
      FROM public.subscription_payments s
     WHERE s.status = 'success'
       AND (p_from IS NULL OR s.created_at >= p_from) AND s.created_at < p_to
    UNION ALL
    SELECT p.business_id, p.created_at,
           CASE WHEN pg_catalog.upper(pg_catalog.btrim(p.currency)) ~ '^[A-Z]{3}$'
                THEN pg_catalog.upper(pg_catalog.btrim(p.currency)) END,
           0, 0, 0, pg_catalog.round((p.amount - COALESCE(p.refund_amount, 0)) * 100)::bigint
      FROM public.payments p
     WHERE p.status = 'success' AND p.dva_sale_visible
       AND (p_from IS NULL OR p.created_at >= p_from) AND p.created_at < p_to
  ),
  totals AS (
    SELECT l.currency, sum(l.fees)::bigint AS fees, sum(l.reseller_share)::bigint AS reseller_share,
           sum(l.plans)::bigint AS plans, sum(l.customer_payments)::bigint AS customer_payments
      FROM lines l GROUP BY l.currency
  ),
  buckets AS (
    SELECT (pg_catalog.date_trunc(p_bucket, l.at AT TIME ZONE p_tz))::date AS bucket, l.currency,
           sum(l.fees)::bigint AS fees, sum(l.reseller_share)::bigint AS reseller_share,
           sum(l.plans)::bigint AS plans, sum(l.customer_payments)::bigint AS customer_payments
      FROM lines l WHERE p_bucket IS NOT NULL GROUP BY 1, 2
  ),
  shops AS (
    SELECT l.business_id, l.currency,
           sum(l.fees)::bigint AS fees, sum(l.plans)::bigint AS plans,
           sum(l.customer_payments)::bigint AS customer_payments
      FROM lines l WHERE p_top_shops > 0 AND l.business_id IS NOT NULL GROUP BY 1, 2
  ),
  ranked AS (
    SELECT s.*, pg_catalog.row_number() OVER (PARTITION BY s.currency ORDER BY s.fees + s.plans DESC, s.business_id) AS rank
      FROM shops s WHERE s.fees + s.plans > 0
  )
  SELECT pg_catalog.jsonb_build_object(
    'currencies', COALESCE((SELECT pg_catalog.jsonb_agg(pg_catalog.jsonb_build_object(
        'currency', t.currency, 'fees', t.fees, 'reseller_share', t.reseller_share,
        'plans', t.plans, 'customer_payments', t.customer_payments) ORDER BY t.currency NULLS LAST) FROM totals t), '[]'::jsonb),
    'buckets', COALESCE((SELECT pg_catalog.jsonb_agg(pg_catalog.jsonb_build_object(
        'bucket', b.bucket, 'currency', b.currency, 'fees', b.fees, 'reseller_share', b.reseller_share,
        'plans', b.plans, 'customer_payments', b.customer_payments) ORDER BY b.bucket, b.currency NULLS LAST) FROM buckets b), '[]'::jsonb),
    'shops', COALESCE((SELECT pg_catalog.jsonb_agg(pg_catalog.jsonb_build_object(
        'business_id', r.business_id, 'name', biz.name, 'currency', r.currency, 'fees', r.fees,
        'plans', r.plans, 'customer_payments', r.customer_payments) ORDER BY r.currency NULLS LAST, r.rank)
        FROM ranked r LEFT JOIN public.businesses biz ON biz.id = r.business_id
       WHERE r.rank <= p_top_shops), '[]'::jsonb)
  ) INTO v_result;
  RETURN v_result;
END
$function$;

CREATE OR REPLACE FUNCTION private.admin_finance_money(p_from timestamp with time zone, p_to timestamp with time zone, p_tz text, p_business_id uuid DEFAULT NULL::uuid, p_country text DEFAULT NULL::text)
 RETURNS jsonb
 LANGUAGE plpgsql
 STABLE SECURITY DEFINER
 SET search_path TO ''
AS $function$
-- M609: Waaiio Delivery refunds line, and delivery_refunds in the totals and months (gross ties out).
-- M594: Finance and Accounts money (read only). NULL p_from / p_to = open.
DECLARE
  v_result jsonb;
BEGIN
  IF p_from IS NOT NULL AND p_to IS NOT NULL AND p_from >= p_to THEN
    RAISE EXCEPTION 'admin_finance_money: invalid window' USING ERRCODE = '22023';
  END IF;
  IF p_tz IS NULL OR NOT EXISTS (SELECT 1 FROM pg_catalog.pg_timezone_names z WHERE z.name = p_tz) THEN
    RAISE EXCEPTION 'admin_finance_money: invalid time zone' USING ERRCODE = '22023';
  END IF;
  IF p_country IS NOT NULL AND p_country !~ '^[A-Z]{2}$' THEN
    RAISE EXCEPTION 'admin_finance_money: invalid country' USING ERRCODE = '22023';
  END IF;

  -- Every source keeps rows without a shop (as M592 does) unless a shop or
  -- country filter is given; the shop's country is its businesses row.
  WITH pay AS (
    SELECT p.id, p.business_id, p.created_at AS at, p.status, p.gateway, b.category, b.country_code,
           CASE WHEN pg_catalog.upper(pg_catalog.btrim(p.currency)) ~ '^[A-Z]{3}$'
                THEN pg_catalog.upper(pg_catalog.btrim(p.currency)) END AS currency,
           pg_catalog.round(p.amount * 100)::bigint AS amount,
           pg_catalog.round(COALESCE(p.refund_amount, 0) * 100)::bigint AS refund_amount
      FROM public.payments p
      LEFT JOIN public.businesses b ON b.id = p.business_id
     WHERE (p_business_id IS NULL OR p.business_id = p_business_id) AND (p_country IS NULL OR b.country_code = p_country)
       AND (p.status<>'success' OR p.dva_sale_visible)
       AND (p_from IS NULL OR p.created_at >= p_from) AND (p_to IS NULL OR p.created_at < p_to)
  ),
  fee AS (
    SELECT f.business_id, f.created_at AS at, f.waived, f.refunded_at, f.is_direct_transfer,
           CASE WHEN pg_catalog.upper(pg_catalog.btrim(p.currency)) ~ '^[A-Z]{3}$'
                THEN pg_catalog.upper(pg_catalog.btrim(p.currency)) END AS currency,
           pg_catalog.round(f.fee_total * 100)::bigint AS fee_total,
           pg_catalog.round(COALESCE(f.reseller_commission, 0) * 100)::bigint AS reseller_share,
           pg_catalog.round(COALESCE(f.gateway_fee, 0) * 100)::bigint AS gateway_fee
      FROM public.platform_fees f
      LEFT JOIN public.payments p ON p.id = f.payment_id
      LEFT JOIN public.businesses b ON b.id = f.business_id
     WHERE f.refunded_at IS NULL AND COALESCE(p.dva_sale_visible,true)
       AND (p_business_id IS NULL OR f.business_id = p_business_id) AND (p_country IS NULL OR b.country_code = p_country)
       AND (p_from IS NULL OR f.created_at >= p_from) AND (p_to IS NULL OR f.created_at < p_to)
  ),
  plan AS (
    SELECT sp.business_id, sp.created_at AS at,
           CASE WHEN pg_catalog.upper(pg_catalog.btrim(sp.currency)) ~ '^[A-Z]{3}$'
                THEN pg_catalog.upper(pg_catalog.btrim(sp.currency)) END AS currency,
           sp.amount::bigint AS amount
      FROM public.subscription_payments sp
      LEFT JOIN public.businesses b ON b.id = sp.business_id
     WHERE sp.status = 'success'
       AND (p_business_id IS NULL OR sp.business_id = p_business_id) AND (p_country IS NULL OR b.country_code = p_country)
       AND (p_from IS NULL OR sp.created_at >= p_from) AND (p_to IS NULL OR sp.created_at < p_to)
  ),
  refund AS (
    SELECT r.business_id, r.created_at AS at,
           CASE WHEN pg_catalog.upper(pg_catalog.btrim(p.currency)) ~ '^[A-Z]{3}$'
                THEN pg_catalog.upper(pg_catalog.btrim(p.currency)) END AS currency,
           pg_catalog.round(r.amount * 100)::bigint AS amount
      FROM public.refunds r
      LEFT JOIN public.payments p ON p.id = r.payment_id
      LEFT JOIN public.businesses b ON b.id = r.business_id
     WHERE r.status = 'success'
       AND (p_business_id IS NULL OR r.business_id = p_business_id) AND (p_country IS NULL OR b.country_code = p_country)
       AND (p_from IS NULL OR r.created_at >= p_from) AND (p_to IS NULL OR r.created_at < p_to)
  ),
  -- M609: Waaiio Delivery refunds sent, by refund date (tie-out: gross counts the whole payment, delivery part too).
  delivery_refund AS (
    SELECT d.created_at AS at, d.currency, pg_catalog.round(d.amount * 100)::bigint AS amount
      FROM public.waaiio_delivery_refunds d
      LEFT JOIN public.businesses b ON b.id = d.business_id
     WHERE d.status = 'success'
       AND (p_business_id IS NULL OR d.business_id = p_business_id) AND (p_country IS NULL OR b.country_code = p_country)
       AND (p_from IS NULL OR d.created_at >= p_from) AND (p_to IS NULL OR d.created_at < p_to)
  ),
  payout AS (
    SELECT bp.business_id, bp.status,
           CASE WHEN pg_catalog.upper(pg_catalog.btrim(bp.currency)) ~ '^[A-Z]{3}$'
                THEN pg_catalog.upper(pg_catalog.btrim(bp.currency)) END AS currency,
           pg_catalog.round(COALESCE(bp.net_amount, 0) * 100)::bigint AS amount
      FROM public.business_payouts bp
      LEFT JOIN public.businesses b ON b.id = bp.business_id
     WHERE (p_business_id IS NULL OR bp.business_id = p_business_id) AND (p_country IS NULL OR b.country_code = p_country)
       AND (p_from IS NULL OR bp.created_at >= p_from) AND (p_to IS NULL OR bp.created_at < p_to)
  ),
  -- One line per money row; each column is 0 where it does not apply.
  lines AS (
    SELECT f.currency, f.at,
           CASE WHEN NOT f.waived THEN f.fee_total ELSE 0 END AS fees,
           CASE WHEN NOT f.waived THEN f.reseller_share ELSE 0 END AS reseller_share,
           0::bigint AS plans, 0::bigint AS customer_payments,
           CASE WHEN NOT f.waived AND f.is_direct_transfer IS TRUE THEN f.fee_total ELSE 0 END AS fees_direct,
           CASE WHEN NOT f.waived AND f.is_direct_transfer IS NOT TRUE THEN f.fee_total ELSE 0 END AS fees_gateway,
           f.gateway_fee AS provider_fees,
           0::bigint AS gross, 0::bigint AS payments, 0::bigint AS refunded_on_payments, 0::bigint AS refunds,
           0::bigint AS delivery_refunds
      FROM fee f
    UNION ALL
    SELECT pl.currency, pl.at, 0, 0, pl.amount, 0, 0, 0, 0, 0, 0, 0, 0, 0 FROM plan pl
    UNION ALL
    SELECT p.currency, p.at, 0, 0, 0,
           CASE WHEN p.status = 'success' THEN p.amount - p.refund_amount ELSE 0 END,
           0, 0, 0,
           CASE WHEN p.status IN ('success', 'refunded') THEN p.amount ELSE 0 END,
           CASE WHEN p.status IN ('success', 'refunded') THEN 1 ELSE 0 END,
           CASE WHEN p.status IN ('success', 'refunded') THEN p.refund_amount ELSE 0 END,
           0, 0
      FROM pay p
    UNION ALL
    SELECT r.currency, r.at, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, r.amount, 0 FROM refund r
    UNION ALL
    SELECT dr.currency, dr.at, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, dr.amount FROM delivery_refund dr
  ),
  totals AS (
    SELECT l.currency,
           sum(l.fees)::bigint AS fees, sum(l.reseller_share)::bigint AS reseller_share,
           sum(l.plans)::bigint AS plans, sum(l.customer_payments)::bigint AS customer_payments,
           sum(l.fees_direct)::bigint AS fees_direct, sum(l.fees_gateway)::bigint AS fees_gateway,
           sum(l.provider_fees)::bigint AS provider_fees, sum(l.gross)::bigint AS gross,
           sum(l.payments)::bigint AS payments, sum(l.refunded_on_payments)::bigint AS refunded_on_payments,
           sum(l.refunds)::bigint AS refunds, sum(l.delivery_refunds)::bigint AS delivery_refunds
      FROM lines l GROUP BY l.currency
  ),
  months AS (
    SELECT (pg_catalog.date_trunc('month', l.at AT TIME ZONE p_tz))::date AS month, l.currency,
           sum(l.payments)::bigint AS transactions, sum(l.gross)::bigint AS gross,
           sum(l.refunds)::bigint AS refunds, sum(l.delivery_refunds)::bigint AS delivery_refunds, sum(l.fees)::bigint AS fees
      FROM lines l GROUP BY 1, 2
    HAVING sum(l.payments) <> 0 OR sum(l.gross) <> 0 OR sum(l.refunds) <> 0 OR sum(l.delivery_refunds) <> 0 OR sum(l.fees) <> 0
  )
  SELECT pg_catalog.jsonb_build_object(
    'currencies', COALESCE((SELECT pg_catalog.jsonb_agg(pg_catalog.to_jsonb(t) ORDER BY t.currency NULLS LAST) FROM totals t), '[]'::jsonb),
    'payouts', COALESCE((SELECT pg_catalog.jsonb_agg(pg_catalog.jsonb_build_object('currency', x.currency,
        'paid_out', x.paid_out, 'outstanding', x.outstanding) ORDER BY x.currency NULLS LAST)
        FROM (SELECT o.currency,
                     sum(CASE WHEN o.status = 'paid' THEN o.amount ELSE 0 END)::bigint AS paid_out,
                     sum(CASE WHEN o.status IN ('pending', 'approved', 'processing') THEN o.amount ELSE 0 END)::bigint AS outstanding
                FROM payout o GROUP BY o.currency) x), '[]'::jsonb),
    'months', COALESCE((SELECT pg_catalog.jsonb_agg(pg_catalog.to_jsonb(m) ORDER BY m.month DESC, m.currency NULLS LAST) FROM months m), '[]'::jsonb),
    'payment_status', COALESCE((SELECT pg_catalog.jsonb_agg(pg_catalog.to_jsonb(x) ORDER BY x.status, x.currency NULLS LAST)
        FROM (SELECT p.status, p.currency, count(*)::bigint AS count, sum(p.amount)::bigint AS amount
                FROM pay p GROUP BY 1, 2) x), '[]'::jsonb),
    'payout_status', COALESCE((SELECT pg_catalog.jsonb_agg(pg_catalog.to_jsonb(x) ORDER BY x.status, x.currency NULLS LAST)
        FROM (SELECT o.status, o.currency, count(*)::bigint AS count, sum(o.amount)::bigint AS amount
                FROM payout o GROUP BY 1, 2) x), '[]'::jsonb),
    'gateways', COALESCE((SELECT pg_catalog.jsonb_agg(pg_catalog.to_jsonb(x) ORDER BY x.gateway NULLS LAST, x.currency NULLS LAST)
        FROM (SELECT p.gateway, p.currency, count(*)::bigint AS count, sum(p.amount)::bigint AS amount
                FROM pay p WHERE p.status IN ('success', 'refunded') GROUP BY 1, 2) x), '[]'::jsonb),
    'categories', COALESCE((SELECT pg_catalog.jsonb_agg(pg_catalog.to_jsonb(x) ORDER BY x.category NULLS LAST, x.currency NULLS LAST)
        FROM (SELECT p.category, p.currency, count(*)::bigint AS count, sum(p.amount)::bigint AS amount
                FROM pay p
               WHERE p.status IN ('success', 'refunded') GROUP BY 1, 2) x), '[]'::jsonb),
    'countries', COALESCE((SELECT pg_catalog.jsonb_agg(pg_catalog.to_jsonb(x) ORDER BY x.country NULLS LAST, x.currency NULLS LAST)
        FROM (SELECT p.country_code AS country, p.currency, count(*)::bigint AS count, sum(p.amount)::bigint AS amount
                FROM pay p
               WHERE p.status IN ('success', 'refunded') GROUP BY 1, 2) x), '[]'::jsonb),
    -- M609: Waaiio Delivery refunds (Waaiio's own money, never in the shop's refunds or refund_amount), their own line.
    'waaiio_delivery_refunds', COALESCE((SELECT pg_catalog.jsonb_agg(pg_catalog.to_jsonb(x) ORDER BY x.currency)
        FROM (SELECT d.currency, count(*)::bigint AS count, sum(pg_catalog.round(d.amount * 100))::bigint AS amount
                FROM public.waaiio_delivery_refunds d
                LEFT JOIN public.businesses b ON b.id = d.business_id
               WHERE d.status = 'success'
                 AND (p_business_id IS NULL OR d.business_id = p_business_id) AND (p_country IS NULL OR b.country_code = p_country)
                 AND (p_from IS NULL OR d.created_at >= p_from) AND (p_to IS NULL OR d.created_at < p_to)
               GROUP BY 1) x), '[]'::jsonb)
  ) INTO v_result;
  RETURN v_result;
END
$function$;
DO $report_after$
BEGIN
 IF md5(pg_get_functiondef('private.admin_platform_money(timestamp with time zone,timestamp with time zone,text,text,integer)'::regprocedure)) IS DISTINCT FROM '853e60f9d2ce236b2566a1e0d0d2b316' OR (SELECT proacl::text FROM pg_proc WHERE oid='private.admin_platform_money(timestamp with time zone,timestamp with time zone,text,text,integer)'::regprocedure) IS DISTINCT FROM '{postgres=X/postgres,service_role=X/postgres}' THEN RAISE EXCEPTION 'M664 report authority drift'; END IF;
 IF md5(pg_get_functiondef('private.admin_finance_money(timestamp with time zone,timestamp with time zone,text,uuid,text)'::regprocedure)) IS DISTINCT FROM '81e42ea031a9a522e8475384e155ed41' OR (SELECT proacl::text FROM pg_proc WHERE oid='private.admin_finance_money(timestamp with time zone,timestamp with time zone,text,uuid,text)'::regprocedure) IS DISTINCT FROM '{postgres=X/postgres,service_role=X/postgres}' THEN RAISE EXCEPTION 'M664 report authority drift'; END IF;
END; $report_after$;

COMMIT;
