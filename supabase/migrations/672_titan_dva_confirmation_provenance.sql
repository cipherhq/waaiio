-- M672: Preserve existing checkout sender provenance and scoped historical confirmation recovery.
BEGIN;
SET LOCAL lock_timeout='5s';

DO $step_up$
BEGIN
 IF md5((SELECT pg_get_constraintdef(oid) FROM pg_constraint WHERE conrelid='public.admin_step_up_authorizations'::regclass
   AND conname='admin_step_up_authorizations_action_type_check')) IS DISTINCT FROM '6cbb76eb364a3618ea6491ff16c771c2' THEN
   RAISE EXCEPTION 'M672 step-up action constraint drift'; END IF;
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
    'titan_dva_test_configure','titan_dva_shop_enrollment','titan_dva_test_rollout','titan_dva_refund_reserve','titan_dva_test_authorize_held_recovery','titan_dva_test_reconcile_held','titan_dva_test_repair_confirmation'));

-- Historical recovery is unconfigured until the explicitly reviewed test pin
-- is installed. The same row provides the single-use transaction fence.
CREATE TABLE private.dva_confirmation_repair_672 (
 singleton boolean PRIMARY KEY DEFAULT true CHECK(singleton),
 business_id uuid NOT NULL REFERENCES public.businesses(id) ON DELETE RESTRICT,
 integration_id bigint NOT NULL CHECK(integration_id>0),
 transfer_id uuid NOT NULL UNIQUE REFERENCES public.virtual_account_transfers(id) ON DELETE RESTRICT,
 payment_id uuid NOT NULL UNIQUE REFERENCES public.payments(id) ON DELETE RESTRICT,
 proof_sha256 text NOT NULL CHECK(proof_sha256 ~ '^[0-9a-f]{64}$'),
 evidence_sha256 text NOT NULL CHECK(evidence_sha256 ~ '^[0-9a-f]{64}$'),
 state text NOT NULL DEFAULT 'ready' CHECK(state IN ('ready','attempting','applied','denied')),
 request_id uuid UNIQUE,
 step_up_id uuid UNIQUE,
 actor_id uuid REFERENCES auth.users(id) ON DELETE RESTRICT,
 reason text,
 repair_txid xid8,
 channel_id uuid REFERENCES public.whatsapp_channels(id) ON DELETE RESTRICT,
 completed_at timestamptz,
 CHECK((state='ready')=(request_id IS NULL)),
 CHECK((request_id IS NULL)=(actor_id IS NULL)),
 CHECK((request_id IS NULL)=(step_up_id IS NULL)),
 CHECK((request_id IS NULL)=(reason IS NULL)),
 CHECK((request_id IS NULL)=(repair_txid IS NULL)),
 CHECK((state IN ('applied','denied'))=(completed_at IS NOT NULL)),
 CHECK((state='applied')=(channel_id IS NOT NULL) OR state='attempting')
);
ALTER TABLE private.dva_confirmation_repair_672 OWNER TO postgres;
ALTER TABLE private.dva_confirmation_repair_672 ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON TABLE private.dva_confirmation_repair_672 FROM PUBLIC,anon,authenticated,service_role;

-- Protect the reviewed pin and single-use audit even from ordinary SQL updates.
CREATE FUNCTION private.dva_confirmation_repair_guard_672() RETURNS trigger
LANGUAGE plpgsql SECURITY INVOKER SET search_path='' AS $$
BEGIN
 IF TG_OP='INSERT' THEN
   IF current_user='postgres' AND NEW.state='ready' THEN RETURN NEW; END IF;
 ELSIF TG_OP='UPDATE' THEN
   IF current_user='postgres' AND ROW(NEW.singleton,NEW.business_id,NEW.integration_id,NEW.transfer_id,NEW.payment_id,NEW.proof_sha256,NEW.evidence_sha256)
     IS NOT DISTINCT FROM ROW(OLD.singleton,OLD.business_id,OLD.integration_id,OLD.transfer_id,OLD.payment_id,OLD.proof_sha256,OLD.evidence_sha256)
     AND NEW.repair_txid=pg_current_xact_id() THEN
     IF OLD.state='ready' AND NEW.state='attempting' THEN RETURN NEW; END IF;
     IF OLD.state='attempting' AND OLD.repair_txid=pg_current_xact_id() AND NEW.state IN ('applied','denied')
       AND ROW(NEW.request_id,NEW.step_up_id,NEW.actor_id,NEW.reason) IS NOT DISTINCT FROM ROW(OLD.request_id,OLD.step_up_id,OLD.actor_id,OLD.reason)
       AND (NEW.channel_id IS NOT DISTINCT FROM OLD.channel_id OR (NEW.state='denied' AND NEW.channel_id IS NULL)) THEN RETURN NEW; END IF;
   END IF;
 END IF;
 RAISE EXCEPTION 'dva_confirmation_repair_history' USING ERRCODE='23514';
END; $$;
ALTER FUNCTION private.dva_confirmation_repair_guard_672() OWNER TO postgres;
REVOKE ALL ON FUNCTION private.dva_confirmation_repair_guard_672() FROM PUBLIC,anon,authenticated,service_role;
CREATE TRIGGER dva_confirmation_repair_guard_672 BEFORE INSERT OR UPDATE OR DELETE ON private.dva_confirmation_repair_672
 FOR EACH ROW EXECUTE FUNCTION private.dva_confirmation_repair_guard_672();

-- The verified account seed, current authenticated phone and exact recipient
-- must agree. Lock auth before profile, as in M670. NOWAIT avoids creating a
-- reverse wait against an unrelated account/session writer; failure denies
-- only notification provenance, not application of verified money.
CREATE FUNCTION private.dva_confirmation_phone_672(p_account uuid,p_order uuid) RETURNS text
LANGUAGE plpgsql SECURITY INVOKER SET search_path='' AS $$
DECLARE a public.customer_virtual_accounts%ROWTYPE; o public.orders%ROWTYPE; v_phone text; recipient text;
BEGIN
 SELECT * INTO a FROM public.customer_virtual_accounts WHERE id=p_account;
 SELECT * INTO o FROM public.orders WHERE id=p_order;
 IF a.id IS NULL OR o.id IS NULL OR o.business_id IS DISTINCT FROM a.business_id
   OR o.user_id IS DISTINCT FROM a.customer_id THEN RETURN NULL; END IF;
 SELECT verified_phone INTO v_phone FROM private.virtual_account_seed_snapshots WHERE account_id=a.id;
 IF v_phone IS NULL THEN RETURN NULL; END IF;
 PERFORM 1 FROM auth.users WHERE id=a.customer_id FOR SHARE NOWAIT;
 IF NOT FOUND THEN RETURN NULL; END IF;
 SELECT COALESCE(NULLIF(o.delivery_phone,''),phone) INTO recipient FROM public.profiles WHERE id=a.customer_id FOR SHARE NOWAIT;
 IF NOT FOUND OR private.dva_phone_matches_657(a.customer_id,v_phone) IS DISTINCT FROM true
   OR ('+'||ltrim(recipient,'+')) IS DISTINCT FROM v_phone THEN RETURN NULL; END IF;
 RETURN v_phone;
EXCEPTION WHEN lock_not_available THEN RETURN NULL;
END; $$;

-- Derive an exact order/root session and corroborating checkout pin while the
-- applying/repair authority holds its existing sorted order/source locks.
-- A missing proof leaves the original protected missing-channel behavior.
CREATE FUNCTION private.dva_confirmation_provenance_672(p_transfer uuid,p_order uuid) RETURNS jsonb
LANGUAGE plpgsql SECURITY INVOKER SET search_path='' AS $$
DECLARE t public.virtual_account_transfers%ROWTYPE; o public.orders%ROWTYPE; s public.bot_sessions%ROWTYPE;
 v_phone text; pin text; channel uuid; w public.whatsapp_channels%ROWTYPE; p public.payments%ROWTYPE;
 x public.pending_transfers%ROWTYPE; sources jsonb:='[]'::jsonb;
BEGIN
 SELECT * INTO t FROM public.virtual_account_transfers WHERE id=p_transfer;
 SELECT * INTO o FROM public.orders WHERE id=p_order;
 IF t.id IS NULL OR o.id IS NULL OR t.account_id IS NULL OR o.channel IS DISTINCT FROM 'whatsapp'
   OR o.business_id IS DISTINCT FROM t.business_id OR o.user_id IS DISTINCT FROM t.customer_id
   OR o.created_at>t.paid_at OR o.total_amount*100 IS DISTINCT FROM t.amount_kobo THEN RETURN NULL; END IF;
 v_phone:=private.dva_confirmation_phone_672(t.account_id,o.id);
 IF v_phone IS NULL OR o.bot_session_id IS NULL THEN RETURN NULL; END IF;
 SELECT * INTO s FROM public.bot_sessions WHERE id=o.bot_session_id FOR SHARE NOWAIT;
 IF NOT FOUND OR s.business_id IS DISTINCT FROM o.business_id OR s.user_id IS DISTINCT FROM o.user_id
   OR s.session_data->>'order_id' IS DISTINCT FROM o.id::text
   OR ('+'||ltrim(s.whatsapp_number,'+')) IS DISTINCT FROM v_phone THEN RETURN NULL; END IF;
 pin:=s.session_data->>'_inbound_channel_id';
 IF pin IS NULL OR pin !~ '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$' THEN RETURN NULL; END IF;
 channel:=pin::uuid;
 SELECT * INTO w FROM public.whatsapp_channels WHERE id=channel FOR SHARE NOWAIT;
 IF NOT FOUND OR w.provider IS DISTINCT FROM 'meta_cloud'
   OR NOT (w.channel_type='shared'
     OR (w.channel_type='dedicated' AND w.business_id=o.business_id)) THEN RETURN NULL; END IF;

 -- Versioned ordinary checkout rows are deliberately mutable on retry. Only
 -- candidate rows that corroborate this exact retained session may be frozen.
 FOR p IN SELECT * FROM public.payments
   WHERE (order_id=o.id OR metadata->>'order_id'=o.id::text)
     AND metadata->'dva' IS DISTINCT FROM 'true'::jsonb AND left(gateway_reference,4) IS DISTINCT FROM 'dva_'
     AND NULLIF(metadata->>'checkout_url','') IS NOT NULL
     AND created_at<=t.paid_at ORDER BY id FOR SHARE NOWAIT
 LOOP
   IF p.business_id IS DISTINCT FROM o.business_id OR p.user_id IS DISTINCT FROM o.user_id
     OR p.order_id IS DISTINCT FROM o.id OR (p.metadata?'order_id' AND p.metadata->>'order_id' IS DISTINCT FROM o.id::text)
     OR p.amount*100 IS DISTINCT FROM t.amount_kobo OR p.currency IS DISTINCT FROM t.currency
     OR p.metadata->>'_confirmation_origin' IS DISTINCT FROM 'whatsapp' OR p.metadata->>'checkout_url' NOT LIKE 'https://%'
     OR p.payment_authority_version IS DISTINCT FROM 1 OR p.gateway IS DISTINCT FROM 'paystack'
     OR (p.fee_policy_version=1 AND p.provider_init_state IS DISTINCT FROM 'provider_confirmed')
     OR p.metadata->>'payment_origin' IS DISTINCT FROM 'platform' OR p.metadata->'balance_request'='true'::jsonb
     OR p.booking_id IS NOT NULL OR p.invoice_id IS NOT NULL OR p.reservation_id IS NOT NULL OR p.campaign_id IS NOT NULL
     OR p.metadata->>'_inbound_channel_id' IS DISTINCT FROM pin THEN RETURN NULL; END IF;
   sources:=sources||jsonb_build_array(jsonb_build_array('checkout',p.id,extract(epoch FROM p.created_at),p.amount,p.currency,p.payment_authority_version,p.metadata->>'_inbound_channel_id'));
 END LOOP;
 -- M393 pins an order-linked direct bank prompt before sending. It has no
 -- version field; exact durable order, phone and amount identify its scope.
 FOR x IN SELECT * FROM public.pending_transfers WHERE order_id=o.id AND created_at<=t.paid_at ORDER BY id FOR SHARE NOWAIT
 LOOP
   IF x.business_id IS DISTINCT FROM o.business_id OR ('+'||ltrim(x.customer_phone,'+')) IS DISTINCT FROM v_phone
     OR x.booking_id IS NOT NULL OR x.invoice_id IS NOT NULL OR x.reservation_id IS NOT NULL OR x.campaign_id IS NOT NULL
     OR x.expected_amount IS DISTINCT FROM t.amount_kobo OR x.currency IS DISTINCT FROM t.currency
     OR x.metadata->>'_confirmation_origin' IS DISTINCT FROM 'whatsapp'
     OR x.metadata->>'_inbound_channel_id' IS DISTINCT FROM pin THEN RETURN NULL; END IF;
   sources:=sources||jsonb_build_array(jsonb_build_array('direct',x.id,extract(epoch FROM x.created_at),x.expected_amount,x.currency,x.metadata->>'_inbound_channel_id'));
 END LOOP;
 IF sources='[]'::jsonb THEN RETURN NULL; END IF;
 RETURN jsonb_build_object('channel_id',channel,'evidence_sha256',pg_catalog.encode(pg_catalog.sha256(pg_catalog.convert_to(
   jsonb_build_array(t.id,t.account_id,t.business_id,t.customer_id,o.id,s.id,v_phone,pin,sources)::text,'UTF8')),'hex'));
-- A read failure within this optional provenance-only scope must not abort the
-- verified financial application. There are no writes in this helper.
EXCEPTION WHEN OTHERS THEN RETURN NULL;
END; $$;

CREATE OR REPLACE FUNCTION private.dva_payment_identity_659() RETURNS trigger
LANGUAGE plpgsql SECURITY INVOKER SET search_path='' AS $$
DECLARE d boolean; old_d boolean; t public.virtual_account_transfers%ROWTYPE;
BEGIN
  IF TG_OP<>'INSERT' THEN
    old_d:=COALESCE(OLD.metadata->'dva'='true'::jsonb,false) OR left(OLD.gateway_reference,4)='dva_';
  END IF;
  IF TG_OP='DELETE' THEN
    IF old_d THEN RAISE EXCEPTION 'dva_payment_history' USING ERRCODE='23514'; END IF;
    RETURN OLD;
  END IF;
  d:=COALESCE(NEW.metadata->'dva'='true'::jsonb,false) OR left(NEW.gateway_reference,4)='dva_';
  IF NOT d AND NOT COALESCE(old_d,false) THEN RETURN NEW; END IF;
  IF TG_OP='UPDATE' THEN
    IF ROW(NEW.id,NEW.business_id,NEW.user_id,NEW.order_id,NEW.amount,NEW.currency,NEW.gateway,NEW.gateway_reference,NEW.payment_method,
      NEW.metadata->'dva',NEW.metadata->'dva_account_id',NEW.metadata->'dva_transfer_id',NEW.metadata->'order_id',NEW.metadata->'payment_origin')
      IS DISTINCT FROM ROW(OLD.id,OLD.business_id,OLD.user_id,OLD.order_id,OLD.amount,OLD.currency,OLD.gateway,OLD.gateway_reference,OLD.payment_method,
      OLD.metadata->'dva',OLD.metadata->'dva_account_id',OLD.metadata->'dva_transfer_id',OLD.metadata->'order_id',OLD.metadata->'payment_origin')
    THEN RAISE EXCEPTION 'dva_payment_identity' USING ERRCODE='23514'; END IF;
    IF NEW.metadata->'channel' IS DISTINCT FROM OLD.metadata->'channel' THEN RAISE EXCEPTION 'dva_confirmation_origin_immutable' USING ERRCODE='23514'; END IF;
    IF NEW.metadata->'_confirmation_origin' IS DISTINCT FROM OLD.metadata->'_confirmation_origin'
      OR NEW.metadata->'_inbound_channel_id' IS DISTINCT FROM OLD.metadata->'_inbound_channel_id' THEN
      IF current_user<>'postgres' OR OLD.metadata->>'_inbound_channel_id' IS NOT NULL
        OR NEW.metadata IS DISTINCT FROM (OLD.metadata||jsonb_build_object('_inbound_channel_id',NEW.metadata->>'_inbound_channel_id'))
        OR NOT EXISTS(SELECT 1 FROM private.dva_confirmation_repair_672 r WHERE r.state='attempting'
          AND r.payment_id=OLD.id AND r.repair_txid=pg_current_xact_id() AND r.channel_id::text=NEW.metadata->>'_inbound_channel_id')
      THEN RAISE EXCEPTION 'dva_confirmation_pin_immutable' USING ERRCODE='23514'; END IF;
    END IF;
    RETURN NEW;
  END IF;
  IF current_user<>'postgres' OR NEW.metadata->'dva' IS DISTINCT FROM 'true'::jsonb
    OR NEW.gateway_reference !~ '^dva_[0-9a-f-]{36}$' OR NEW.gateway IS DISTINCT FROM 'paystack' OR NEW.currency IS DISTINCT FROM 'NGN'
    OR NEW.payment_method IS DISTINCT FROM 'dedicated_nuban' OR NEW.metadata->>'payment_origin' IS DISTINCT FROM 'platform'
    OR NEW.metadata->>'dva_transfer_id' IS NULL OR NEW.metadata->>'order_id' IS DISTINCT FROM NEW.order_id::text
    OR NEW.payment_authority_version IS DISTINCT FROM 1 OR NEW.fee_policy_version IS DISTINCT FROM 1
    OR NEW.gateway_fee_contract_version IS DISTINCT FROM 1 OR NEW.config_version_id IS NULL OR NEW.fee_basis IS NULL
    OR NEW.transaction_category IS DISTINCT FROM 'ordering' THEN RAISE EXCEPTION 'dva_payment_admission' USING ERRCODE='42501'; END IF;
  SELECT * INTO t FROM public.virtual_account_transfers WHERE id::text=NEW.metadata->>'dva_transfer_id';
  IF NOT FOUND OR t.state<>'received' OR t.applied_payment_id IS NOT NULL
    OR t.matched_order_id IS DISTINCT FROM NEW.order_id OR t.business_id IS DISTINCT FROM NEW.business_id
    OR t.customer_id IS DISTINCT FROM NEW.user_id OR t.amount_kobo IS DISTINCT FROM NEW.amount*100
    OR t.account_id::text IS DISTINCT FROM NEW.metadata->>'dva_account_id' THEN
    RAISE EXCEPTION 'dva_payment_admission' USING ERRCODE='42501'; END IF;
  RETURN NEW;
END; $$;

CREATE OR REPLACE FUNCTION public.svc_dva_apply_verified_transfer(p_transfer_id uuid) RETURNS jsonb
LANGUAGE plpgsql SECURITY DEFINER SET search_path='' AS $$
DECLARE
  t public.virtual_account_transfers%ROWTYPE; a public.customer_virtual_accounts%ROWTYPE;
  r private.dva_rollout_657%ROWTYPE; o public.orders%ROWTYPE;
  v_order_ids uuid[]; candidate record; v_selected uuid; v_late boolean;
  v_fee jsonb; v_tax jsonb; v_payload jsonb; v_provenance jsonb; v_meta jsonb; v_payment uuid; v_reference text;
  v_outcome jsonb; v_late_id uuid; v_reason text;
BEGIN
  SELECT * INTO t FROM public.virtual_account_transfers WHERE id=p_transfer_id;
  IF NOT FOUND THEN RETURN jsonb_build_object('status','missing'); END IF;
  IF t.state='internal_review' THEN
    SELECT * INTO t FROM public.virtual_account_transfers WHERE id=p_transfer_id FOR UPDATE;
    IF t.state='internal_review' THEN
      INSERT INTO private.dva_w30_659(transfer_id,reason) VALUES(t.id,t.review_reason) ON CONFLICT DO NOTHING;
    END IF;
    RETURN private.dva_result_659(t);
  END IF;
  IF t.state<>'received' THEN RETURN private.dva_result_659(t); END IF;
  SELECT * INTO r FROM private.dva_rollout_657 WHERE singleton FOR UPDATE;
  SELECT * INTO a FROM public.customer_virtual_accounts WHERE id=t.account_id FOR UPDATE;
  PERFORM accounting_private.accounting_business_lock(t.business_id);
  SELECT * INTO t FROM public.virtual_account_transfers WHERE id=p_transfer_id FOR UPDATE;
  IF t.state<>'received' THEN RETURN private.dva_result_659(t); END IF;
  IF a.id IS NULL OR a.business_id IS DISTINCT FROM t.business_id OR a.customer_id IS DISTINCT FROM t.customer_id
    OR a.provider_domain IS DISTINCT FROM t.provider_domain OR a.provider_integration_id IS DISTINCT FROM t.provider_integration_id
    OR a.paystack_customer_code IS DISTINCT FROM t.paystack_customer_code OR a.custody_route IS DISTINCT FROM 'platform'
    OR t.custody_route IS DISTINCT FROM 'platform' OR a.status IS DISTINCT FROM 'active'
    OR NOT COALESCE(r.enabled,false) OR NOT r.provider_certified
    OR r.provider_domain IS DISTINCT FROM t.provider_domain OR r.provider_integration_id IS DISTINCT FROM t.provider_integration_id
    OR NOT private.dva_eligible_657(t.business_id,t.customer_id)
    OR EXISTS(SELECT 1 FROM public.dva_consents WHERE customer_id=t.customer_id AND business_id=t.business_id AND action='withdraw')
  THEN RETURN private.dva_hold_659(t.id,'review','custody_unproven',NULL); END IF;

  -- Only orders that existed when the provider accepted the credit are candidates.
  -- Preserve the common accounting -> order -> pending transfer -> marker -> payment lock order.
  SELECT array_agg(id ORDER BY id) INTO v_order_ids FROM (
    SELECT x.id FROM public.orders x WHERE x.business_id=t.business_id AND x.user_id=t.customer_id
      AND x.deleted_at IS NULL AND x.created_at<=t.paid_at AND x.total_amount>0
      AND (x.created_at>=t.paid_at-interval '14 days' OR x.status<>'cancelled')
    ORDER BY x.id FOR UPDATE
  ) locked;
  IF v_order_ids IS NULL THEN RETURN private.dva_hold_659(t.id,'held_unmatched','no_candidate',NULL); END IF;
  PERFORM x.id FROM public.pending_transfers x WHERE x.business_id=t.business_id AND x.order_id=ANY(v_order_ids) ORDER BY x.id FOR UPDATE;
  PERFORM x.order_id FROM public.order_stock_applications x WHERE x.order_id=ANY(v_order_ids) ORDER BY x.order_id FOR UPDATE;
  PERFORM x.id FROM public.payments x WHERE x.order_id=ANY(v_order_ids)
    OR x.metadata->>'order_id'=ANY(ARRAY(SELECT unnest(v_order_ids)::text))
    OR x.id IN (SELECT payment_id FROM public.order_stock_applications WHERE order_id=ANY(v_order_ids)) ORDER BY x.id FOR UPDATE;

  -- Determine M601's existing P8 winner under the same lock, considering both
  -- order-link representations and committed stock. Select oldest exact open.
  WITH candidates AS (
    SELECT x.*, EXISTS (SELECT 1 FROM public.order_stock_applications m WHERE m.order_id=x.id AND m.reservation_class='committed') committed,
      EXISTS (SELECT 1 FROM public.payments p WHERE
        (p.status='success' OR p.status='refunded' AND EXISTS(SELECT 1 FROM public.order_stock_applications m WHERE m.order_id=x.id AND m.payment_id=p.id AND m.reservation_class='committed')
          OR p.gateway='direct' AND x.status='paid_pending_approval')
        AND (p.order_id=x.id OR p.metadata->>'order_id'=x.id::text OR EXISTS(SELECT 1 FROM public.order_stock_applications m WHERE m.order_id=x.id AND m.payment_id=p.id AND m.reservation_class='committed'))) won
    FROM public.orders x WHERE x.id=ANY(v_order_ids)
  ), ranked AS (
    SELECT id,created_at,total_amount, status='cancelled' OR won AS closed, committed,
      COALESCE(balance_amount,0)>0 AND balance_paid_at IS NULL AS unpaid_balance,
      CASE
        WHEN total_amount*100=t.amount_kobo AND status<>'cancelled' AND NOT won AND NOT committed
          AND NOT (COALESCE(balance_amount,0)>0 AND balance_paid_at IS NULL) THEN 1
        WHEN total_amount*100=t.amount_kobo AND status<>'cancelled' AND NOT won THEN 2
        WHEN total_amount*100=t.amount_kobo AND (status='cancelled' OR won) AND created_at>=t.paid_at-interval '14 days' THEN 3
        WHEN status<>'cancelled' AND NOT won AND NOT committed THEN 4
        ELSE 5 END AS priority
    FROM candidates
  ) SELECT *, count(*) OVER(PARTITION BY priority) AS peers INTO candidate
    FROM ranked WHERE priority<5 ORDER BY priority,created_at,id LIMIT 1;
  IF NOT FOUND THEN RETURN private.dva_hold_659(t.id,'held_unmatched','no_exact_order',NULL); END IF;
  v_selected:=candidate.id; v_late:=candidate.closed;
  IF candidate.priority=3 AND candidate.peers>1 THEN RETURN private.dva_hold_659(t.id,'review','ambiguous_closed',NULL); END IF;
  IF candidate.priority=4 AND candidate.peers>1 THEN RETURN private.dva_hold_659(t.id,'held_mismatch','ambiguous_open',NULL); END IF;
  SELECT * INTO o FROM public.orders WHERE id=v_selected;
  IF EXISTS(SELECT 1 FROM public.waaiio_delivery_orders WHERE order_id=o.id) THEN RETURN private.dva_hold_659(t.id,'held_order_type','waaiio_delivery',o.id,v_late); END IF;
  IF o.payment_due IS NOT NULL THEN RETURN private.dva_hold_659(t.id,'held_order_type','pay_on_delivery',o.id,v_late); END IF;
  IF candidate.unpaid_balance THEN RETURN private.dva_hold_659(t.id,'review','balance_order',o.id); END IF;
  IF candidate.committed AND NOT v_late THEN RETURN private.dva_hold_659(t.id,'review','committed_marker',o.id); END IF;
  -- Managed web checkout has its own card/bank winner authority, and a DVA
  -- payment has no supported winner slot in M644. Keep the funds for review.
  IF EXISTS(SELECT 1 FROM public.web_order_tenders WHERE order_id=o.id) THEN RETURN private.dva_hold_659(t.id,'review','managed_web_order',o.id); END IF;
  IF NOT v_late AND t.amount_kobo<10000 THEN RETURN private.dva_hold_659(t.id,'held_mismatch','below_minimum',o.id); END IF;
  IF candidate.priority=4 THEN RETURN private.dva_hold_659(t.id,'held_mismatch','amount_mismatch',o.id); END IF;
  IF o.tax_snapshot IS NOT NULL AND (v_late OR EXISTS(SELECT 1 FROM public.merchant_tax_payment_ledger l JOIN public.payments p ON p.id=l.payment_id
    WHERE l.business_id=t.business_id AND l.entity_kind='order' AND l.entity_id=o.id AND l.released_at IS NULL)) THEN
    RETURN private.dva_hold_659(t.id,'review','tax_unresolved',o.id);
  END IF;
  v_fee:=private.web_bank_fee_647(t.business_id,o.total_amount,'platform');
  IF v_fee IS NULL OR v_fee->>'version' IS DISTINCT FROM '1' OR v_fee->>'config_version_id' IS NULL OR v_fee->'basis' IS NULL THEN
    RETURN private.dva_hold_659(t.id,'review','fee_authority_unavailable',o.id);
  END IF;

  -- Establish the selected source on the locked receipt first. The payment
  -- trigger accepts only this still-received identity and immutable amount.
  UPDATE public.virtual_account_transfers SET matched_order_id=o.id WHERE id=t.id;
  v_reference:='dva_'||gen_random_uuid()::text;
  v_meta:=jsonb_build_object('dva',true,'dva_account_id',a.id,'dva_transfer_id',t.id,'payment_origin','platform',
    'order_id',o.id,'reference_code',o.reference_code,'channel',o.channel,'_confirmation_origin',o.channel);
  IF NOT v_late AND o.channel='whatsapp' THEN
    v_provenance:=private.dva_confirmation_provenance_672(t.id,o.id);
    IF v_provenance->>'channel_id' IS NOT NULL THEN
      v_meta:=v_meta||jsonb_build_object('_inbound_channel_id',v_provenance->>'channel_id');
    END IF;
  END IF;
  v_payload:=jsonb_build_object('business_id',t.business_id,'order_id',o.id,'user_id',t.customer_id,
    'amount',t.amount_kobo::numeric/100,'currency','NGN','gateway','paystack','gateway_reference',v_reference,
    'payment_method','dedicated_nuban','payment_authority_version',1,'gateway_fee_contract_version',1,'fee_policy_version',1,
    'config_version_id',v_fee->>'config_version_id','transaction_category','ordering','fee_basis',v_fee->'basis','metadata',v_meta);
  IF NOT v_late THEN
    v_tax:=public.reserve_merchant_tax_payment_980(v_payload);
  END IF;
  IF COALESCE((v_tax->>'taxable')::boolean,false) THEN
    IF COALESCE((v_tax->>'reused')::boolean,false) OR v_tax->'payment'->>'id' IS NULL THEN RAISE EXCEPTION 'dva_tax_reservation_not_fresh'; END IF;
    v_payment:=(v_tax->'payment'->>'id')::uuid;
    PERFORM public.bind_merchant_tax_fee_980(v_payment);
    UPDATE public.payments SET status='success',paid_at=t.paid_at,gateway_status='success',provider_init_state='dispatched' WHERE id=v_payment;
  ELSE
    INSERT INTO public.payments(business_id,order_id,user_id,amount,currency,gateway,gateway_reference,status,paid_at,gateway_status,
      payment_method,payment_authority_version,gateway_fee_contract_version,fee_policy_version,config_version_id,transaction_category,fee_basis,metadata,provider_init_state)
    VALUES(t.business_id,o.id,t.customer_id,t.amount_kobo::numeric/100,'NGN','paystack',v_reference,
      CASE WHEN v_late THEN 'pending'::public.payment_status ELSE 'success'::public.payment_status END,
      CASE WHEN NOT v_late THEN t.paid_at END,CASE WHEN v_late THEN 'pending' ELSE 'success' END,
      'dedicated_nuban',1,1,1,(v_fee->>'config_version_id')::uuid,'ordering',v_fee->'basis',v_meta,'pre_dispatch')
    RETURNING id INTO v_payment;
  END IF;
  UPDATE public.payments SET provider_init_state='dispatched' WHERE id=v_payment AND provider_init_state='pre_dispatch';
  UPDATE public.payments SET provider_init_state='provider_confirmed' WHERE id=v_payment AND provider_init_state='dispatched';
  UPDATE public.virtual_account_transfers SET applied_payment_id=v_payment WHERE id=t.id;
  IF v_late THEN
    v_outcome:=private.record_order_payment_stage1(v_payment,'success','waaiio_held',
      jsonb_build_object('dva_account_id',a.id,'paystack_customer_code',a.paystack_customer_code,'provider_integration_id',a.provider_integration_id),
      t.paystack_transaction_id::text,t.gateway_fee_kobo::numeric/100,0,'webhook');
    IF v_outcome->>'outcome' IS DISTINCT FROM 'late' OR COALESCE(v_outcome->>'reason','') NOT IN ('paid_online','paid_by_transfer','order_closed')
      OR v_outcome->>'record_id' IS NULL THEN RAISE EXCEPTION 'dva_stage1_unexpected'; END IF;
    v_late_id:=(v_outcome->>'record_id')::uuid;
    v_reason:=v_outcome->>'reason';
    UPDATE public.virtual_account_transfers SET state='late',late_payment_id=v_late_id,decision_reason=v_reason,charge_bearer='shop' WHERE id=t.id RETURNING * INTO t;
  ELSE
    UPDATE public.virtual_account_transfers SET state='applied',applied_amount_kobo=amount_kobo,applied_fee_kobo=gateway_fee_kobo,
      decision_reason='exact_order',charge_bearer='shop' WHERE id=t.id RETURNING * INTO t;
  END IF;
  INSERT INTO private.dva_apply_events_659(transfer_id,reason,state,order_id,payment_id)
    VALUES(t.id,t.decision_reason,t.state,t.matched_order_id,t.applied_payment_id);
  RETURN private.dva_result_659(t);
END; $$;

-- This is a recipient verification gate, not a new delivery authority. Keep
-- all existing confirmation/manifest and post-completion CAS rules.
CREATE FUNCTION public.svc_dva_confirmation_recipient(p_payment_id uuid,p_recipient text,p_channel_id uuid,p_claim_token uuid,p_followup_id uuid DEFAULT NULL)
RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path='' AS $$
DECLARE evidence jsonb; p public.payments%ROWTYPE; v_phone text;
BEGIN
 evidence:=private.dva_locked_finalization_660(p_payment_id);
 IF evidence->'allowed' IS DISTINCT FROM 'true'::jsonb OR evidence->>'finalized_at' IS NULL
   OR evidence->>'sealed_at' IS NULL OR (evidence->>'verified_fee')::numeric IS DISTINCT FROM (evidence->>'fee_snapshot')::numeric
   OR (evidence->>'verified_fee')::numeric IS DISTINCT FROM (evidence->>'fee')::numeric
   OR (evidence->>'gateway_fee')::numeric IS DISTINCT FROM (evidence->>'fee')::numeric
 THEN RETURN jsonb_build_object('allowed',false); END IF;
 SELECT * INTO p FROM public.payments WHERE id=p_payment_id;
 IF p.metadata->>'_confirmation_origin' IS DISTINCT FROM 'whatsapp' OR p_channel_id IS NULL
   OR p.metadata->>'_inbound_channel_id' IS DISTINCT FROM p_channel_id::text
   OR NOT EXISTS(SELECT 1 FROM public.whatsapp_channels w WHERE w.id=p_channel_id AND w.provider='meta_cloud'
     AND (w.channel_type='shared' OR (w.channel_type='dedicated' AND w.business_id=p.business_id)))
 THEN RETURN jsonb_build_object('allowed',false); END IF;
 v_phone:=private.dva_confirmation_phone_672((evidence->>'account_id')::uuid,p.order_id);
 IF v_phone IS NULL OR ('+'||ltrim(p_recipient,'+')) IS DISTINCT FROM v_phone THEN RETURN jsonb_build_object('allowed',false); END IF;
 IF p_followup_id IS NULL THEN
   IF p_claim_token IS NULL OR p.confirmation_claim_token IS DISTINCT FROM p_claim_token OR p.confirmation_sent_at IS NOT NULL
     OR p.confirmation_processing_at IS NULL OR p.confirmation_processing_at<=clock_timestamp()-interval '5 minutes'
     OR p.confirmation_terminal_reason IS NOT NULL THEN RETURN jsonb_build_object('allowed',false); END IF;
 ELSIF p_claim_token IS NOT NULL OR p.confirmation_sent_at IS NULL OR p.confirmation_terminal_reason IS NOT NULL
   OR NOT EXISTS(SELECT 1 FROM public.transaction_followups f WHERE f.id=p_followup_id AND f.payment_id=p.id
     AND f.business_id=p.business_id AND f.phone=v_phone AND f.channel_id=p_channel_id
     AND f.state IN ('optin_sending','menu_sending') AND f.claim_token IS NULL)
 THEN RETURN jsonb_build_object('allowed',false); END IF;
 RETURN jsonb_build_object('allowed',true);
END; $$;

-- This reads the exact canonical paid receipt; the parent payment is locked
-- before any manifestation/confirmation state is admitted for repair.
CREATE FUNCTION private.dva_confirmation_repair_context_672(p_business uuid,p_integration bigint,p_transfer uuid,p_payment uuid,p_proof text,p_evidence text)
RETURNS jsonb LANGUAGE plpgsql SECURITY INVOKER SET search_path='' AS $$
DECLARE t public.virtual_account_transfers%ROWTYPE; p public.payments%ROWTYPE; c private.dva_test_authority_664%ROWTYPE;
 r private.dva_rollout_657%ROWTYPE; proof jsonb; provenance jsonb; fee numeric;
BEGIN
 IF p_business IS NULL OR p_transfer IS NULL OR p_payment IS NULL OR p_integration IS NULL
  OR p_proof IS NULL OR p_proof !~ '^[0-9a-f]{64}$' OR p_evidence IS NULL OR p_evidence !~ '^[0-9a-f]{64}$' THEN RETURN NULL; END IF;
 -- Preserve M671 event -> rollout -> account -> accounting -> order -> payment.
 SELECT * INTO t FROM public.virtual_account_transfers WHERE id=p_transfer AND applied_payment_id=p_payment
   AND business_id=p_business AND provider_domain='test' AND provider_integration_id=p_integration;
 IF NOT FOUND THEN RETURN NULL; END IF;
 PERFORM 1 FROM public.processed_webhook_events WHERE event_id=t.webhook_event_id FOR UPDATE;
 IF NOT FOUND THEN RETURN NULL; END IF;
 SELECT * INTO r FROM private.dva_rollout_657 WHERE singleton FOR SHARE;
 SELECT * INTO c FROM private.dva_test_authority_664 WHERE singleton FOR SHARE;
 IF c.business_id IS DISTINCT FROM p_business OR c.integration_id IS DISTINCT FROM p_integration
   OR c.provider_evidence_sha256 IS NULL OR c.acceptance_sha256 IS NULL
   OR r.provider_domain IS DISTINCT FROM 'test' OR r.provider_integration_id IS DISTINCT FROM p_integration
   OR r.provider_certified IS DISTINCT FROM true OR r.enabled IS DISTINCT FROM false THEN RETURN NULL; END IF;
 -- Existing finalization read authority proves the original receipt, payer,
 -- custody, provider fee seal and successful finalized payment.
 proof:=private.dva_locked_finalization_660(p_payment);
 fee:=(proof->>'fee')::numeric;
 IF proof->'allowed' IS DISTINCT FROM 'true'::jsonb OR proof->>'transfer_id' IS DISTINCT FROM p_transfer::text
   OR proof->>'finalized_at' IS NULL OR proof->>'sealed_at' IS NULL
   OR (proof->>'verified_fee')::numeric IS DISTINCT FROM fee OR (proof->>'fee_snapshot')::numeric IS DISTINCT FROM fee
   OR (proof->>'gateway_fee')::numeric IS DISTINCT FROM fee THEN RETURN NULL; END IF;
 SELECT * INTO t FROM public.virtual_account_transfers WHERE id=p_transfer;
 SELECT * INTO p FROM public.payments WHERE id=p_payment;
 IF p.metadata->>'_confirmation_origin' IS DISTINCT FROM 'whatsapp' OR p.metadata->>'_inbound_channel_id' IS NOT NULL
   OR p.confirmation_claim_token IS NOT NULL OR p.confirmation_processing_at IS NOT NULL
   OR p.confirmation_sent_at IS NOT NULL OR p.confirmation_terminal_reason IS NOT NULL
   OR private.dva_held_proof_671(t.id) IS DISTINCT FROM p_proof
   OR NOT EXISTS(SELECT 1 FROM private.dva_held_recovery_grants_671 g WHERE g.transfer_id=t.id AND g.payment_id=p.id
     AND g.state='applied' AND g.business_id=t.business_id AND g.order_id=t.matched_order_id
     AND g.account_id=t.account_id AND g.customer_id=t.customer_id AND g.integration_id=t.provider_integration_id
     AND g.proof_sha256=p_proof AND g.config_version_id=p.config_version_id)
   OR NOT EXISTS(SELECT 1 FROM public.orders o WHERE o.id=p.order_id AND o.business_id=p.business_id AND o.user_id=p.user_id
     AND o.total_amount=p.amount AND o.status='confirmed')
   OR NOT EXISTS(SELECT 1 FROM public.order_stock_applications m WHERE m.order_id=p.order_id AND m.payment_id=p.id AND m.reservation_class='committed')
   OR (SELECT count(*) FROM public.platform_fees f WHERE f.payment_id=p.id AND f.business_id=p.business_id
     AND f.gateway_fee=p.verified_gateway_fee AND private.dva_payable_at_661(p,f.created_at) IS NOT NULL)<>1
   OR EXISTS(SELECT 1 FROM public.payment_confirmation_deliveries d WHERE d.payment_id=p.id)
   OR (SELECT count(*) FROM public.payment_terminal_effects e WHERE e.payment_id=p.id)<>7
   OR NOT EXISTS(SELECT 1 FROM public.payment_terminal_effects e WHERE e.payment_id=p.id AND e.effect_key='customer_whatsapp'
     AND e.status='pending' AND e.emission_started_at IS NULL AND e.claim_token IS NULL)
   -- The one exact approved stage continuation preserves the observed partial
   -- manifest. In particular it cannot begin or repeat an owner notification.
   OR (SELECT count(*) FROM public.payment_terminal_effects e WHERE e.payment_id=p.id AND e.status='completed'
     AND e.effect_key IN ('crm_visit_increment','receipt_pdf_generation','owner_notif_email'))<>3
   OR NOT EXISTS(SELECT 1 FROM public.payment_terminal_effects e WHERE e.payment_id=p.id AND e.effect_key='owner_notif_email' AND e.emission_started_at IS NOT NULL)
   OR NOT EXISTS(SELECT 1 FROM public.payment_terminal_effects e WHERE e.payment_id=p.id AND e.effect_key='owner_notif_whatsapp'
     AND e.status='indeterminate' AND e.emission_started_at IS NOT NULL)
   OR (SELECT count(*) FROM public.payment_terminal_effects e WHERE e.payment_id=p.id AND e.status='pending'
     AND e.effect_key IN ('receipt_pdf_delivery','feedback_marker') AND e.emission_started_at IS NULL AND e.claim_token IS NULL)<>2
 THEN RETURN NULL; END IF;
 provenance:=private.dva_confirmation_provenance_672(t.id,p.order_id);
 -- The provenance helper has locked the exact original session. A historical
 -- repair is only the already-completed, inactive checkout, never a new flow.
 IF provenance->>'evidence_sha256' IS DISTINCT FROM p_evidence
   OR NOT EXISTS(SELECT 1 FROM public.orders o JOIN public.bot_sessions s ON s.id=o.bot_session_id
     WHERE o.id=p.order_id AND s.is_active IS FALSE AND s.current_step='complete') THEN RETURN NULL; END IF;
 RETURN provenance;
END; $$;

CREATE FUNCTION public.svc_dva_test_confirmation_repair_status(p_admin_id uuid,p_session_id text,p_business_id uuid,p_integration_id bigint)
RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path='' AS $$
DECLARE pin private.dva_confirmation_repair_672%ROWTYPE;
BEGIN
 IF NOT private.dva_admin_session_664(p_admin_id,p_session_id) THEN RAISE EXCEPTION 'dva_admin_required' USING ERRCODE='42501'; END IF;
 SELECT * INTO pin FROM private.dva_confirmation_repair_672 WHERE singleton AND business_id=p_business_id AND integration_id=p_integration_id;
 IF NOT FOUND OR pin.state NOT IN ('ready','applied')
   OR NOT EXISTS(SELECT 1 FROM private.dva_test_authority_664 c WHERE c.singleton AND c.business_id=pin.business_id AND c.integration_id=pin.integration_id)
 THEN RETURN jsonb_build_object('candidate',NULL); END IF;
 IF pin.state='ready' AND private.dva_confirmation_repair_context_672(pin.business_id,pin.integration_id,pin.transfer_id,pin.payment_id,pin.proof_sha256,pin.evidence_sha256) IS NULL
 THEN RETURN jsonb_build_object('candidate',NULL); END IF;
 RETURN jsonb_build_object('candidate',jsonb_build_object('transfer_id',pin.transfer_id,'payment_id',pin.payment_id,
   'proof_sha256',pin.proof_sha256,'evidence_sha256',pin.evidence_sha256,'state',pin.state));
END; $$;

CREATE FUNCTION public.svc_dva_test_repair_confirmation(p_admin_id uuid,p_session_id text,p_step_up_id uuid,p_business_id uuid,
 p_integration_id bigint,p_transfer_id uuid,p_payment_id uuid,p_request_id uuid,p_proof_sha256 text,p_evidence_sha256 text,p_reason text)
RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path='' AS $$
DECLARE pin private.dva_confirmation_repair_672%ROWTYPE; repair_reason text:=btrim(p_reason); context jsonb;
 final_state text:='denied';
BEGIN
 IF NOT private.dva_admin_session_664(p_admin_id,p_session_id) THEN RAISE EXCEPTION 'dva_admin_required' USING ERRCODE='42501'; END IF;
 IF p_request_id IS NULL OR repair_reason IS NULL OR length(repair_reason) NOT BETWEEN 3 AND 500 OR repair_reason ~ '[[:cntrl:]]'
   OR p_proof_sha256 IS NULL OR p_proof_sha256 !~ '^[0-9a-f]{64}$' OR p_evidence_sha256 IS NULL OR p_evidence_sha256 !~ '^[0-9a-f]{64}$'
 THEN RETURN jsonb_build_object('status','denied'); END IF;
 SELECT * INTO pin FROM private.dva_confirmation_repair_672 WHERE singleton AND business_id=p_business_id AND integration_id=p_integration_id
   AND transfer_id=p_transfer_id AND payment_id=p_payment_id AND proof_sha256=p_proof_sha256 AND evidence_sha256=p_evidence_sha256;
 IF NOT FOUND OR NOT EXISTS(SELECT 1 FROM private.dva_test_authority_664 c WHERE c.singleton AND c.business_id=pin.business_id AND c.integration_id=pin.integration_id)
 THEN RETURN jsonb_build_object('status','denied'); END IF;
 IF pin.state='applied' AND pin.request_id=p_request_id AND pin.actor_id=p_admin_id AND pin.reason=repair_reason THEN
   RETURN jsonb_build_object('status','applied','replay',true,'payment_id',p_payment_id,'transfer_id',p_transfer_id);
 END IF;
 IF pin.state<>'ready' THEN RETURN jsonb_build_object('status','denied'); END IF;
 PERFORM private.dva_step_664(p_admin_id,p_session_id,p_step_up_id,'titan_dva_test_repair_confirmation',p_transfer_id::text,
   jsonb_build_object('business_id',p_business_id,'integration_id',p_integration_id,'transfer_id',p_transfer_id,'payment_id',p_payment_id,
     'request_id',p_request_id,'proof_sha256',p_proof_sha256,'evidence_sha256',p_evidence_sha256,'reason',repair_reason));
 context:=private.dva_confirmation_repair_context_672(p_business_id,p_integration_id,p_transfer_id,p_payment_id,p_proof_sha256,p_evidence_sha256);
 SELECT * INTO pin FROM private.dva_confirmation_repair_672 WHERE singleton FOR UPDATE;
 IF NOT FOUND OR pin.state<>'ready' OR ROW(pin.business_id,pin.integration_id,pin.transfer_id,pin.payment_id,pin.proof_sha256,pin.evidence_sha256)
   IS DISTINCT FROM ROW(p_business_id,p_integration_id,p_transfer_id,p_payment_id,p_proof_sha256,p_evidence_sha256)
 THEN RETURN jsonb_build_object('status','denied'); END IF;
 UPDATE private.dva_confirmation_repair_672 SET state='attempting',request_id=p_request_id,step_up_id=p_step_up_id,actor_id=p_admin_id,
   reason=repair_reason,repair_txid=pg_current_xact_id(),channel_id=(context->>'channel_id')::uuid WHERE singleton;
 IF context IS NOT NULL THEN
   BEGIN
     UPDATE public.payments SET metadata=metadata||jsonb_build_object('_inbound_channel_id',context->>'channel_id')
       WHERE id=p_payment_id AND metadata->>'_inbound_channel_id' IS NULL
       AND confirmation_claim_token IS NULL AND confirmation_processing_at IS NULL
       AND confirmation_sent_at IS NULL AND confirmation_terminal_reason IS NULL;
     IF NOT FOUND THEN RAISE EXCEPTION 'dva_confirmation_repair_refused'; END IF;
     final_state:='applied';
   EXCEPTION WHEN OTHERS THEN
     final_state:='denied';
   END;
 END IF;
 UPDATE private.dva_confirmation_repair_672 SET state=final_state,completed_at=clock_timestamp(),
   channel_id=CASE WHEN final_state='applied' THEN channel_id ELSE NULL END WHERE singleton;
 PERFORM private.dva_admin_audit_664(p_admin_id,p_business_id,'titan_dva_test_confirmation_repair_'||final_state,p_step_up_id,repair_reason,
   jsonb_build_object('transfer_id',p_transfer_id,'payment_id',p_payment_id,'request_id',p_request_id,
     'proof_sha256',p_proof_sha256,'evidence_sha256',p_evidence_sha256));
 RETURN jsonb_build_object('status',final_state,'replay',false,'payment_id',p_payment_id,'transfer_id',p_transfer_id);
END; $$;

ALTER FUNCTION private.dva_confirmation_phone_672(uuid,uuid) OWNER TO postgres;
ALTER FUNCTION private.dva_confirmation_provenance_672(uuid,uuid) OWNER TO postgres;
ALTER FUNCTION private.dva_confirmation_repair_context_672(uuid,bigint,uuid,uuid,text,text) OWNER TO postgres;
ALTER FUNCTION public.svc_dva_confirmation_recipient(uuid,text,uuid,uuid,uuid) OWNER TO postgres;
ALTER FUNCTION public.svc_dva_test_confirmation_repair_status(uuid,text,uuid,bigint) OWNER TO postgres;
ALTER FUNCTION public.svc_dva_test_repair_confirmation(uuid,text,uuid,uuid,bigint,uuid,uuid,uuid,text,text,text) OWNER TO postgres;
REVOKE ALL ON FUNCTION private.dva_confirmation_phone_672(uuid,uuid),private.dva_confirmation_provenance_672(uuid,uuid),
 private.dva_confirmation_repair_context_672(uuid,bigint,uuid,uuid,text,text),
 public.svc_dva_confirmation_recipient(uuid,text,uuid,uuid,uuid),public.svc_dva_test_confirmation_repair_status(uuid,text,uuid,bigint),
 public.svc_dva_test_repair_confirmation(uuid,text,uuid,uuid,bigint,uuid,uuid,uuid,text,text,text) FROM PUBLIC,anon,authenticated,service_role;
GRANT EXECUTE ON FUNCTION public.svc_dva_confirmation_recipient(uuid,text,uuid,uuid,uuid),
 public.svc_dva_test_confirmation_repair_status(uuid,text,uuid,bigint),
 public.svc_dva_test_repair_confirmation(uuid,text,uuid,uuid,bigint,uuid,uuid,uuid,text,text,text) TO service_role;
-- Assert final catalog shape and absent repair authority at installation.
DO $verify$
DECLARE role_name text; sig text;
BEGIN
 IF EXISTS(SELECT 1 FROM private.dva_confirmation_repair_672)
   OR NOT EXISTS(SELECT 1 FROM pg_class WHERE oid='private.dva_confirmation_repair_672'::regclass AND relrowsecurity)
 THEN RAISE EXCEPTION 'M672 repair scope was installed active or without RLS'; END IF;
 FOREACH role_name IN ARRAY ARRAY['anon','authenticated','service_role'] LOOP
   IF pg_catalog.has_table_privilege(role_name,'private.dva_confirmation_repair_672','SELECT,INSERT,UPDATE,DELETE')
     OR pg_catalog.has_function_privilege(role_name,'private.dva_confirmation_provenance_672(uuid,uuid)','EXECUTE')
     OR pg_catalog.has_function_privilege(role_name,'private.dva_confirmation_phone_672(uuid,uuid)','EXECUTE')
     OR pg_catalog.has_function_privilege(role_name,'private.dva_confirmation_repair_context_672(uuid,bigint,uuid,uuid,text,text)','EXECUTE')
   THEN RAISE EXCEPTION 'M672 private scope grants drift'; END IF;
   FOREACH sig IN ARRAY ARRAY['public.svc_dva_confirmation_recipient(uuid,text,uuid,uuid,uuid)',
     'public.svc_dva_test_confirmation_repair_status(uuid,text,uuid,bigint)',
     'public.svc_dva_test_repair_confirmation(uuid,text,uuid,uuid,bigint,uuid,uuid,uuid,text,text,text)'] LOOP
     IF pg_catalog.has_function_privilege(role_name,sig,'EXECUTE') IS DISTINCT FROM (role_name='service_role')
       OR NOT EXISTS(SELECT 1 FROM pg_proc WHERE oid=pg_catalog.to_regprocedure(sig) AND prosecdef
         AND proconfig=ARRAY['search_path=""'] AND proowner='postgres'::regrole)
     THEN RAISE EXCEPTION 'M672 service RPC scope drift'; END IF;
   END LOOP;
 END LOOP;
END $verify$;
COMMIT;
