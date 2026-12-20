-- M659: apply one committed Stage 1 receipt to an exact ordinary order, or retain it.
-- No provider, refund, fee finalization or rollout activation is performed here.
BEGIN;
SET LOCAL lock_timeout='5s';
LOCK TABLE private.dva_rollout_657 IN SHARE ROW EXCLUSIVE MODE;
LOCK TABLE public.virtual_account_transfers IN ACCESS EXCLUSIVE MODE;
DO $guard$
BEGIN
  IF EXISTS(SELECT 1 FROM private.dva_rollout_657 WHERE singleton AND enabled)
    OR EXISTS(SELECT 1 FROM public.virtual_account_transfers) THEN
    RAISE EXCEPTION 'M659 requires inactive unused receipt foundation';
  END IF;
END; $guard$;

ALTER TABLE public.virtual_account_transfers
  DROP CONSTRAINT virtual_account_transfers_state_check,
  DROP CONSTRAINT virtual_account_transfers_review_reason_check,
  DROP CONSTRAINT virtual_account_transfers_check3,
  ADD COLUMN matched_order_id uuid REFERENCES public.orders(id) ON DELETE RESTRICT,
  ADD COLUMN applied_payment_id uuid REFERENCES public.payments(id) ON DELETE RESTRICT,
  ADD COLUMN late_payment_id uuid REFERENCES public.late_payments(id) ON DELETE RESTRICT,
  ADD COLUMN applied_amount_kobo bigint NOT NULL DEFAULT 0,
  ADD COLUMN applied_fee_kobo bigint NOT NULL DEFAULT 0,
  ADD COLUMN held_amount_kobo bigint GENERATED ALWAYS AS (amount_kobo-applied_amount_kobo) STORED,
  ADD COLUMN held_fee_kobo bigint GENERATED ALWAYS AS (gateway_fee_kobo-applied_fee_kobo) STORED,
  ADD COLUMN apply_attempts smallint NOT NULL DEFAULT 0 CHECK (apply_attempts BETWEEN 0 AND 3),
  ADD COLUMN charge_bearer text CHECK (charge_bearer IN ('shop','customer','waaiio')),
  ADD COLUMN decision_reason text,
  ADD CONSTRAINT virtual_account_transfers_state_check CHECK (state IN ('received','internal_review','applied','late','held_unmatched','held_mismatch','held_order_type','review')),
  ADD CONSTRAINT virtual_account_transfers_review_reason_check CHECK (review_reason IN ('unknown_number','customer_mismatch','inactive_number','rollout_off','shop_ineligible','custody_unproven','committed_marker','balance_order','managed_web_order','tax_unresolved','fee_authority_unavailable','could_not_apply','stage1_unexpected','stage2_refused','ambiguous_closed')),
  ADD CONSTRAINT virtual_account_transfers_check3 CHECK ((state IN ('internal_review','review')) = (review_reason IS NOT NULL)),
  ADD CONSTRAINT dva_allocation_conservation_659 CHECK (applied_amount_kobo BETWEEN 0 AND amount_kobo AND applied_fee_kobo BETWEEN 0 AND gateway_fee_kobo),
  ADD CONSTRAINT dva_payment_link_659 CHECK ((applied_payment_id IS NOT NULL OR applied_amount_kobo=0 AND applied_fee_kobo=0 AND late_payment_id IS NULL) AND (applied_payment_id IS NULL OR matched_order_id IS NOT NULL)),
  ADD CONSTRAINT dva_applied_exact_659 CHECK (state <> 'applied' OR applied_payment_id IS NOT NULL AND applied_amount_kobo=amount_kobo AND applied_fee_kobo=gateway_fee_kobo AND late_payment_id IS NULL),
  ADD CONSTRAINT dva_late_link_659 CHECK (state <> 'late' OR applied_payment_id IS NOT NULL AND late_payment_id IS NOT NULL AND applied_amount_kobo=0 AND applied_fee_kobo=0),
  ADD CONSTRAINT dva_held_without_payment_659 CHECK (state NOT IN ('received','internal_review','held_unmatched','held_mismatch','held_order_type') OR applied_payment_id IS NULL OR state='received'),
  ADD CONSTRAINT dva_decision_659 CHECK (state IN ('received','internal_review') OR decision_reason IS NOT NULL);
CREATE INDEX dva_transfer_payment_659 ON public.virtual_account_transfers(applied_payment_id) WHERE applied_payment_id IS NOT NULL;
CREATE INDEX dva_transfer_order_659 ON public.virtual_account_transfers(matched_order_id) WHERE matched_order_id IS NOT NULL;

CREATE TABLE private.dva_apply_events_659 (
  transfer_id uuid NOT NULL REFERENCES public.virtual_account_transfers(id) ON DELETE RESTRICT,
  reason text NOT NULL,
  state text NOT NULL,
  order_id uuid REFERENCES public.orders(id) ON DELETE RESTRICT,
  payment_id uuid REFERENCES public.payments(id) ON DELETE RESTRICT,
  actor text NOT NULL DEFAULT 'system' CHECK (actor='system'),
  created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  PRIMARY KEY(transfer_id,reason)
);
CREATE TABLE private.dva_w30_659 (
  transfer_id uuid NOT NULL REFERENCES public.virtual_account_transfers(id) ON DELETE RESTRICT,
  reason text NOT NULL CHECK (reason IN ('unknown_number','customer_mismatch','inactive_number','rollout_off','shop_ineligible','custody_unproven','committed_marker','balance_order','managed_web_order','tax_unresolved','fee_authority_unavailable','could_not_apply','stage1_unexpected','stage2_refused','ambiguous_closed','waaiio_delivery','pay_on_delivery')),
  created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  PRIMARY KEY(transfer_id,reason)
);
-- A strong matched order can cover one non-late return. No sender name can
-- alter this record. Weak-link indexing and actual return authority are later work.
CREATE TABLE private.dva_charge_link_uses_659 (
  order_id uuid PRIMARY KEY REFERENCES public.orders(id) ON DELETE RESTRICT,
  transfer_id uuid NOT NULL UNIQUE REFERENCES public.virtual_account_transfers(id) ON DELETE RESTRICT,
  created_at timestamptz NOT NULL DEFAULT clock_timestamp()
);
ALTER TABLE private.dva_apply_events_659 OWNER TO postgres;
ALTER TABLE private.dva_w30_659 OWNER TO postgres;
ALTER TABLE private.dva_charge_link_uses_659 OWNER TO postgres;
ALTER TABLE private.dva_apply_events_659 ENABLE ROW LEVEL SECURITY;
ALTER TABLE private.dva_w30_659 ENABLE ROW LEVEL SECURITY;
ALTER TABLE private.dva_charge_link_uses_659 ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON TABLE private.dva_apply_events_659,private.dva_w30_659,private.dva_charge_link_uses_659 FROM PUBLIC,anon,authenticated,service_role;

-- Keep the provider identity and committed linkage immutable, while allowing
-- a later Stage-2 refusal to transition applied/late -> review without loss.
CREATE FUNCTION private.dva_receipt_guard_659() RETURNS trigger
LANGUAGE plpgsql SECURITY INVOKER SET search_path='' AS $$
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
END; $$;
CREATE TRIGGER dva_receipt_guard_659 BEFORE UPDATE OR DELETE ON public.virtual_account_transfers
 FOR EACH ROW EXECUTE FUNCTION private.dva_receipt_guard_659();

CREATE FUNCTION private.dva_decision_history_guard_659() RETURNS trigger
LANGUAGE plpgsql SECURITY INVOKER SET search_path='' AS $$
BEGIN RAISE EXCEPTION 'dva_decision_history' USING ERRCODE='23514'; END; $$;
CREATE TRIGGER dva_apply_events_guard_659 BEFORE UPDATE OR DELETE ON private.dva_apply_events_659 FOR EACH ROW EXECUTE FUNCTION private.dva_decision_history_guard_659();
CREATE TRIGGER dva_w30_guard_659 BEFORE UPDATE OR DELETE ON private.dva_w30_659 FOR EACH ROW EXECUTE FUNCTION private.dva_decision_history_guard_659();
CREATE TRIGGER dva_charge_link_guard_659 BEFORE UPDATE OR DELETE ON private.dva_charge_link_uses_659 FOR EACH ROW EXECUTE FUNCTION private.dva_decision_history_guard_659();

-- Generic payment rows are unaffected. A DVA row must be created against a
-- committed receipt selected by the applying definer, within that transaction.
-- The marker and durable attribution cannot subsequently be redirected.
CREATE FUNCTION private.dva_payment_identity_659() RETURNS trigger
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
CREATE TRIGGER dva_payment_identity_659 BEFORE INSERT OR UPDATE OR DELETE ON public.payments
 FOR EACH ROW EXECUTE FUNCTION private.dva_payment_identity_659();

CREATE FUNCTION private.dva_result_659(t public.virtual_account_transfers) RETURNS jsonb
LANGUAGE sql STABLE SECURITY INVOKER SET search_path='' AS $$
 SELECT jsonb_strip_nulls(jsonb_build_object('status',t.state,'transfer_id',t.id,'order_id',t.matched_order_id,
  'payment_id',t.applied_payment_id,'late_payment_id',t.late_payment_id,'reason',COALESCE(t.review_reason,t.decision_reason)));
$$;

-- Caller holds the receipt lock. One durable outcome and one W30 where needed.
CREATE FUNCTION private.dva_hold_659(p_transfer uuid,p_state text,p_reason text,p_order uuid,p_late_shadow boolean DEFAULT false)
RETURNS jsonb LANGUAGE plpgsql SECURITY INVOKER SET search_path='' AS $$
DECLARE t public.virtual_account_transfers%ROWTYPE; v_bearer text:='shop';
BEGIN
  SELECT * INTO t FROM public.virtual_account_transfers WHERE id=p_transfer FOR UPDATE;
  IF NOT FOUND THEN RETURN jsonb_build_object('status','missing'); END IF;
  IF t.state<>'received' THEN RETURN private.dva_result_659(t); END IF;
  IF p_order IS NOT NULL AND NOT p_late_shadow AND p_state IN ('held_mismatch','held_order_type') THEN
    INSERT INTO private.dva_charge_link_uses_659(order_id,transfer_id) VALUES(p_order,t.id) ON CONFLICT(order_id) DO NOTHING;
    IF NOT FOUND THEN v_bearer:='customer'; END IF;
  END IF;
  -- With no maintained weak-link index, unknown linkage remains conservative.
  -- No return or payment fee is charged by this migration.
  UPDATE public.virtual_account_transfers SET state=p_state,matched_order_id=p_order,decision_reason=p_reason,
    review_reason=CASE WHEN p_state='review' THEN p_reason END,charge_bearer=v_bearer
    WHERE id=t.id RETURNING * INTO t;
  INSERT INTO private.dva_apply_events_659(transfer_id,reason,state,order_id) VALUES(t.id,p_reason,p_state,p_order);
  IF p_state IN ('review','held_order_type') THEN
    INSERT INTO private.dva_w30_659(transfer_id,reason) VALUES(t.id,p_reason) ON CONFLICT DO NOTHING;
  END IF;
  RETURN private.dva_result_659(t);
END; $$;

CREATE FUNCTION public.svc_dva_apply_verified_transfer(p_transfer_id uuid) RETURNS jsonb
LANGUAGE plpgsql SECURITY DEFINER SET search_path='' AS $$
DECLARE
  t public.virtual_account_transfers%ROWTYPE; a public.customer_virtual_accounts%ROWTYPE;
  r private.dva_rollout_657%ROWTYPE; o public.orders%ROWTYPE;
  v_order_ids uuid[]; candidate record; v_selected uuid; v_late boolean;
  v_fee jsonb; v_tax jsonb; v_payload jsonb; v_meta jsonb; v_payment uuid; v_reference text;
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

-- A separately committed review is written only after an apply refusal. The
-- receipt lock makes redelivery/sweep races idempotent. Transient sweep errors
-- can be retried twice, then become a single durable W30 review duty.
CREATE FUNCTION public.svc_dva_review_failed_apply(p_transfer_id uuid,p_reason text,p_sweep boolean)
RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path='' AS $$
DECLARE t public.virtual_account_transfers%ROWTYPE;
BEGIN
  IF p_reason NOT IN ('could_not_apply','stage1_unexpected') OR p_reason IS NULL OR p_sweep IS NULL THEN RETURN jsonb_build_object('status','invalid'); END IF;
  SELECT * INTO t FROM public.virtual_account_transfers WHERE id=p_transfer_id FOR UPDATE;
  IF NOT FOUND THEN RETURN jsonb_build_object('status','missing'); END IF;
  IF t.state<>'received' THEN RETURN private.dva_result_659(t); END IF;
  IF p_sweep THEN
    IF t.received_at>clock_timestamp()-interval '10 minutes' THEN RETURN private.dva_result_659(t); END IF;
    UPDATE public.virtual_account_transfers SET apply_attempts=apply_attempts+1 WHERE id=t.id RETURNING * INTO t;
    IF t.apply_attempts<3 THEN RETURN private.dva_result_659(t); END IF;
    p_reason:='could_not_apply';
  END IF;
  RETURN private.dva_hold_659(t.id,'review',p_reason,NULL);
END; $$;

ALTER FUNCTION private.dva_receipt_guard_659() OWNER TO postgres;
ALTER FUNCTION private.dva_decision_history_guard_659() OWNER TO postgres;
ALTER FUNCTION private.dva_payment_identity_659() OWNER TO postgres;
ALTER FUNCTION private.dva_result_659(public.virtual_account_transfers) OWNER TO postgres;
ALTER FUNCTION private.dva_hold_659(uuid,text,text,uuid,boolean) OWNER TO postgres;
ALTER FUNCTION public.svc_dva_apply_verified_transfer(uuid) OWNER TO postgres;
ALTER FUNCTION public.svc_dva_review_failed_apply(uuid,text,boolean) OWNER TO postgres;
REVOKE ALL ON FUNCTION private.dva_receipt_guard_659(),private.dva_decision_history_guard_659(),private.dva_payment_identity_659(),
 private.dva_result_659(public.virtual_account_transfers),private.dva_hold_659(uuid,text,text,uuid,boolean),
 public.svc_dva_apply_verified_transfer(uuid),public.svc_dva_review_failed_apply(uuid,text,boolean) FROM PUBLIC,anon,authenticated,service_role;
GRANT EXECUTE ON FUNCTION public.svc_dva_apply_verified_transfer(uuid),public.svc_dva_review_failed_apply(uuid,text,boolean) TO service_role;
COMMIT;
