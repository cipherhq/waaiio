-- M662: isolated DVA refund ledger, exact source attribution and one-attempt fence.
-- No provider dispatch is enabled by installation.
BEGIN;
SET LOCAL lock_timeout='5s';
DO $guard$
BEGIN
 IF to_regprocedure('public.svc_dva_claim_finalization(uuid,boolean)') IS NULL
    OR EXISTS(SELECT 1 FROM private.dva_rollout_657 WHERE singleton AND enabled)
 THEN RAISE EXCEPTION 'M662 requires inactive DVA foundation'; END IF;
END; $guard$;

CREATE TABLE private.dva_refund_config_662 (
 singleton boolean PRIMARY KEY DEFAULT true CHECK(singleton),
 provider_certified boolean NOT NULL DEFAULT false,
 provider_domain text CHECK(provider_domain IN ('test','live')),
 provider_integration_id bigint CHECK(provider_integration_id>0),
 CHECK(NOT provider_certified OR provider_domain IS NOT NULL AND provider_integration_id IS NOT NULL)
);
INSERT INTO private.dva_refund_config_662(singleton) VALUES(true);
CREATE TABLE public.virtual_account_refunds (
 id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
 transfer_id uuid NOT NULL REFERENCES public.virtual_account_transfers(id) ON DELETE RESTRICT,
 business_id uuid NOT NULL REFERENCES public.businesses(id) ON DELETE RESTRICT,
 refund_id uuid UNIQUE REFERENCES public.refunds(id) ON DELETE RESTRICT,
 request_id uuid NOT NULL,
 sequence smallint NOT NULL DEFAULT 1 CHECK(sequence>0),
 purpose text NOT NULL CHECK(purpose IN ('held_unmatched','held_part','held_excess','held_order_type','late','sale')),
 amount_kobo bigint NOT NULL CHECK(amount_kobo>0 AND amount_kobo<=9007199254740991),
 charge_kobo bigint NOT NULL CHECK(charge_kobo>=0),
 charge_bearer text NOT NULL CHECK(charge_bearer IN ('shop','customer','waaiio')),
 provider_domain text NOT NULL CHECK(provider_domain IN ('test','live')),
 provider_integration_id bigint NOT NULL CHECK(provider_integration_id>0),
 initiated_by uuid NOT NULL REFERENCES public.profiles(id),
 initiated_by_role text NOT NULL CHECK(initiated_by_role IN ('admin','business')),
 reason text NOT NULL CHECK(length(btrim(reason)) BETWEEN 1 AND 500 AND reason !~ '[[:cntrl:]]'),
 state text NOT NULL DEFAULT 'reserved' CHECK(state IN ('reserved','returning','provider_unclear','verified_processed','returned','refund_failed','review','declined')),
 paystack_refund_id text CHECK(paystack_refund_id ~ '^[1-9][0-9]{0,15}$'),
 provider_refund_hint text CHECK(provider_refund_hint ~ '^[1-9][0-9]{0,15}$'),
 provider_status text CHECK(provider_status IN ('pending','processing','processed','failed','needs-attention')),
 needs_attention boolean NOT NULL DEFAULT false,
 last_checked_at timestamptz,
 lease_token uuid,
 lease_expires_at timestamptz,
 created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
 returned_at timestamptz,
 UNIQUE(transfer_id,request_id,sequence),
 UNIQUE(provider_domain,provider_integration_id,paystack_refund_id),
 CHECK((lease_token IS NULL)=(lease_expires_at IS NULL)),
 CHECK((state='returned')=(returned_at IS NOT NULL)),
 CHECK(state NOT IN ('verified_processed','returned') OR provider_status='processed' AND paystack_refund_id IS NOT NULL),
 CHECK(purpose IN ('sale','late') OR refund_id IS NULL)
);
CREATE UNIQUE INDEX dva_refund_active_part_662 ON public.virtual_account_refunds(transfer_id)
 WHERE state IN ('reserved','returning','provider_unclear','verified_processed','review');
CREATE INDEX dva_refund_recovery_662 ON public.virtual_account_refunds(provider_domain,provider_integration_id,state,created_at);
CREATE TABLE private.dva_refund_attempts_662 (
 ledger_id uuid NOT NULL REFERENCES public.virtual_account_refunds(id) ON DELETE RESTRICT,
 attempt_no smallint NOT NULL CHECK(attempt_no=1),
 token uuid NOT NULL UNIQUE,
 ledger_key text NOT NULL,
 attempted_at timestamptz NOT NULL DEFAULT clock_timestamp(),
 PRIMARY KEY(ledger_id,attempt_no)
);
ALTER TABLE private.dva_refund_config_662 OWNER TO postgres;
ALTER TABLE public.virtual_account_refunds OWNER TO postgres;
ALTER TABLE private.dva_refund_attempts_662 OWNER TO postgres;
ALTER TABLE private.dva_refund_config_662 ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.virtual_account_refunds ENABLE ROW LEVEL SECURITY;
ALTER TABLE private.dva_refund_attempts_662 ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON TABLE private.dva_refund_config_662,public.virtual_account_refunds,private.dva_refund_attempts_662 FROM PUBLIC,anon,authenticated,service_role;

CREATE FUNCTION private.dva_refund_history_guard_662() RETURNS trigger LANGUAGE plpgsql SECURITY INVOKER SET search_path='' AS $$
BEGIN
 IF TG_OP='DELETE' THEN RAISE EXCEPTION 'DVA refund history is immutable'; END IF;
 IF ROW(NEW.id,NEW.transfer_id,NEW.business_id,NEW.request_id,NEW.sequence,NEW.purpose,NEW.amount_kobo,NEW.charge_kobo,
   NEW.charge_bearer,NEW.provider_domain,NEW.provider_integration_id,NEW.initiated_by,NEW.initiated_by_role,NEW.reason,NEW.created_at)
   IS DISTINCT FROM ROW(OLD.id,OLD.transfer_id,OLD.business_id,OLD.request_id,OLD.sequence,OLD.purpose,OLD.amount_kobo,OLD.charge_kobo,
   OLD.charge_bearer,OLD.provider_domain,OLD.provider_integration_id,OLD.initiated_by,OLD.initiated_by_role,OLD.reason,OLD.created_at)
   OR OLD.refund_id IS NOT NULL AND NEW.refund_id IS DISTINCT FROM OLD.refund_id
   OR OLD.paystack_refund_id IS NOT NULL AND NEW.paystack_refund_id IS DISTINCT FROM OLD.paystack_refund_id
   OR OLD.state IN ('returned','refund_failed','declined') AND NEW IS DISTINCT FROM OLD
 THEN RAISE EXCEPTION 'DVA refund history is immutable'; END IF;
 RETURN NEW;
END; $$;
CREATE TRIGGER dva_refund_history_guard_662 BEFORE UPDATE OR DELETE ON public.virtual_account_refunds FOR EACH ROW EXECUTE FUNCTION private.dva_refund_history_guard_662();
CREATE FUNCTION private.dva_refund_attempt_guard_662() RETURNS trigger LANGUAGE plpgsql SECURITY INVOKER SET search_path='' AS $$
BEGIN RAISE EXCEPTION 'DVA refund attempts are append-only'; END; $$;
CREATE TRIGGER dva_refund_attempt_guard_662 BEFORE UPDATE OR DELETE ON private.dva_refund_attempts_662 FOR EACH ROW EXECUTE FUNCTION private.dva_refund_attempt_guard_662();
REVOKE ALL ON FUNCTION private.dva_refund_history_guard_662(),private.dva_refund_attempt_guard_662() FROM PUBLIC,anon,authenticated,service_role;

DO $receipt_predecessor$
BEGIN
 IF md5(pg_get_functiondef('private.dva_receipt_guard_659()'::regprocedure)) IS DISTINCT FROM '34be8438ee2aba7061a33100022f012d' THEN RAISE EXCEPTION 'M662 receipt guard drift'; END IF;
END; $receipt_predecessor$;
ALTER TABLE public.virtual_account_transfers DROP CONSTRAINT virtual_account_transfers_state_check,
 ADD CONSTRAINT virtual_account_transfers_state_check CHECK(state IN ('received','internal_review','applied','late','held_unmatched','held_mismatch','held_order_type','review','returning','returned','refund_failed'));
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

-- Only the DVA reservation authority may insert a refund for a DVA payment.
-- Its unlinked, locked ledger row and standard refund insertion commit together.
CREATE FUNCTION private.dva_standard_refund_guard_662() RETURNS trigger LANGUAGE plpgsql SECURITY INVOKER SET search_path='' AS $$
BEGIN
 IF NEW.payment_id IS NULL OR NOT EXISTS(SELECT 1 FROM public.payments p WHERE p.id=NEW.payment_id AND p.metadata->'dva'='true'::jsonb) THEN RETURN NEW; END IF;
 IF current_user<>'postgres' OR NOT EXISTS(SELECT 1 FROM public.virtual_account_refunds r
   JOIN public.virtual_account_transfers t ON t.id=r.transfer_id
   WHERE t.applied_payment_id=NEW.payment_id AND r.business_id=NEW.business_id AND r.refund_id IS NULL AND r.state='reserved'
    AND r.purpose IN ('sale','late') AND r.amount_kobo::numeric/100=NEW.amount AND NEW.gateway='paystack' AND NOT NEW.is_direct_split)
 THEN RAISE EXCEPTION 'DVA refund ledger required' USING ERRCODE='23514'; END IF;
 RETURN NEW;
END; $$;
CREATE TRIGGER dva_standard_refund_guard_662 BEFORE INSERT ON public.refunds FOR EACH ROW EXECUTE FUNCTION private.dva_standard_refund_guard_662();
REVOKE ALL ON FUNCTION private.dva_standard_refund_guard_662() FROM PUBLIC,anon,authenticated,service_role;

-- Private reservation core. The merchant/admin authorization wrappers are in
-- the subsequent administration authority; no service grant on this function.
CREATE FUNCTION private.dva_reserve_refund_662(p_transfer_id uuid,p_business_id uuid,p_request_id uuid,
 p_amount_kobo bigint,p_initiated_by uuid,p_role text,p_reason text,p_tax_selection jsonb DEFAULT NULL)
RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path='' AS $$
DECLARE
 t public.virtual_account_transfers%ROWTYPE; a public.customer_virtual_accounts%ROWTYPE;
 p public.payments%ROWTYPE; existing public.virtual_account_refunds%ROWTYPE; ledger_id uuid;
 ref uuid; purpose text; ceiling bigint; refund_amount bigint; charge bigint; allocated bigint; tax jsonb;
BEGIN
 IF p_request_id IS NULL OR p_initiated_by IS NULL OR p_role IS NULL OR p_role NOT IN ('admin','business') OR p_reason IS NULL
    OR length(btrim(p_reason)) NOT BETWEEN 1 AND 500 OR p_reason ~ '[[:cntrl:]]' THEN RETURN jsonb_build_object('status','invalid'); END IF;
 SELECT * INTO t FROM public.virtual_account_transfers WHERE id=p_transfer_id AND business_id=p_business_id;
 IF NOT FOUND OR t.account_id IS NULL THEN RETURN jsonb_build_object('status','ineligible'); END IF;
 SELECT * INTO a FROM public.customer_virtual_accounts WHERE id=t.account_id FOR UPDATE;
 PERFORM accounting_private.accounting_business_lock(p_business_id);
 SELECT * INTO t FROM public.virtual_account_transfers WHERE id=p_transfer_id FOR UPDATE;
 IF NOT FOUND OR t.business_id IS DISTINCT FROM p_business_id OR a.id IS DISTINCT FROM t.account_id
   OR a.business_id IS DISTINCT FROM t.business_id OR a.customer_id IS DISTINCT FROM t.customer_id
   OR a.custody_route IS DISTINCT FROM 'platform' OR t.custody_route IS DISTINCT FROM 'platform'
   OR a.provider_domain IS DISTINCT FROM t.provider_domain OR a.provider_integration_id IS DISTINCT FROM t.provider_integration_id
   OR a.paystack_customer_code IS DISTINCT FROM t.paystack_customer_code THEN RETURN jsonb_build_object('status','custody_unproven'); END IF;
 SELECT * INTO existing FROM public.virtual_account_refunds WHERE transfer_id=t.id AND request_id=p_request_id AND sequence=1;
 IF FOUND THEN
  IF existing.initiated_by IS DISTINCT FROM p_initiated_by OR existing.initiated_by_role IS DISTINCT FROM p_role OR existing.amount_kobo IS DISTINCT FROM p_amount_kobo THEN RETURN jsonb_build_object('status','request_conflict'); END IF;
  -- A DVA request must replay the same canonical item selection, not merely
  -- the same amount. Reuse the existing tax authority under the same locks.
  IF existing.purpose='sale' THEN
    SELECT * INTO p FROM public.payments WHERE id=t.applied_payment_id FOR UPDATE;
    IF NOT FOUND OR p.business_id IS DISTINCT FROM p_business_id THEN RETURN jsonb_build_object('status','request_conflict'); END IF;
    IF p.tax_allocation IS NOT NULL THEN
      -- The exact canonical refund must already exist. Never create one again
      -- from this replay branch if its linkage is incomplete.
      IF NOT EXISTS(SELECT 1 FROM public.merchant_tax_refund_ledger l WHERE l.business_id=p_business_id
          AND l.payment_id=p.id AND l.request_id=p_request_id AND l.refund_id=existing.refund_id) THEN
        RETURN jsonb_build_object('status','request_conflict');
      END IF;
      BEGIN
        tax:=public.reserve_merchant_tax_refund_980(p.id,p_business_id,p_amount_kobo::numeric/100,p_tax_selection,p_request_id,p_reason,p_initiated_by,p_role);
      EXCEPTION WHEN raise_exception THEN
        IF SQLERRM='tax_refund_request_mismatch' THEN RETURN jsonb_build_object('status','request_conflict'); END IF;
        RAISE;
      END;
      IF NOT COALESCE((tax->>'reused')::boolean,false) OR tax->>'refund_id' IS DISTINCT FROM existing.refund_id::text THEN
        RAISE EXCEPTION 'DVA tax refund replay link not exact';
      END IF;
    ELSIF p_tax_selection IS NOT NULL THEN RETURN jsonb_build_object('status','request_conflict'); END IF;
  ELSIF p_tax_selection IS NOT NULL THEN RETURN jsonb_build_object('status','request_conflict'); END IF;
  RETURN jsonb_build_object('status',existing.state,'ledger_id',existing.id,'refund_id',existing.refund_id);
 END IF;
 IF EXISTS(SELECT 1 FROM public.virtual_account_refunds WHERE transfer_id=t.id AND state IN ('reserved','returning','provider_unclear','verified_processed','review')) THEN RETURN jsonb_build_object('status','active_refund'); END IF;
 IF t.state='late' THEN
  -- L7's single late-refund writer and provider-charge accounting must be
  -- installed together; until then retain the money and existing review route.
  RETURN jsonb_build_object('status','late_authority_required');
 ELSIF t.state='applied' THEN
  SELECT * INTO p FROM public.payments WHERE id=t.applied_payment_id FOR UPDATE;
  IF NOT FOUND OR p.metadata->'dva' IS DISTINCT FROM 'true'::jsonb OR p.business_id IS DISTINCT FROM t.business_id
    OR p.finalization_completed_at IS NULL OR p.status NOT IN ('success','refunded') THEN RETURN jsonb_build_object('status','not_finalized'); END IF;
  IF p_role='business' AND NOT EXISTS(SELECT 1 FROM public.businesses b WHERE b.id=p_business_id AND b.owner_id=p_initiated_by) THEN RETURN jsonb_build_object('status','ineligible'); END IF;
  purpose:='sale'; ceiling:=t.applied_amount_kobo; charge:=0; refund_amount:=p_amount_kobo;
 ELSIF t.state IN ('held_unmatched','held_mismatch','held_order_type','refund_failed') THEN
  IF p_role<>'admin' OR t.charge_bearer IS NULL OR p_tax_selection IS NOT NULL THEN RETURN jsonb_build_object('status','ineligible'); END IF;
  purpose:=CASE t.state WHEN 'held_order_type' THEN 'held_order_type' WHEN 'held_mismatch' THEN 'held_part' ELSE 'held_unmatched' END;
  IF t.state='refund_failed' THEN SELECT l.purpose INTO purpose FROM public.virtual_account_refunds l WHERE l.transfer_id=t.id AND l.state='refund_failed' AND l.purpose NOT IN ('sale','late') ORDER BY l.created_at DESC LIMIT 1; IF purpose IS NULL THEN RETURN jsonb_build_object('status','ineligible'); END IF; END IF;
  ceiling:=t.held_amount_kobo; charge:=t.held_fee_kobo;
  refund_amount:=ceiling-CASE WHEN t.charge_bearer='customer' THEN charge ELSE 0 END;
  IF refund_amount<=0 THEN RETURN jsonb_build_object('status','too_small_to_return'); END IF;
  IF p_amount_kobo IS DISTINCT FROM refund_amount THEN RETURN jsonb_build_object('status','amount_mismatch'); END IF;
 ELSE RETURN jsonb_build_object('status','ineligible'); END IF;
 SELECT COALESCE(sum(r.amount_kobo),0)::bigint INTO allocated FROM public.virtual_account_refunds r WHERE r.transfer_id=t.id AND r.state NOT IN ('refund_failed','declined');
 IF refund_amount IS NULL OR refund_amount<=0 OR refund_amount>ceiling-allocated THEN RETURN jsonb_build_object('status','amount_mismatch'); END IF;
 INSERT INTO public.virtual_account_refunds(transfer_id,business_id,request_id,purpose,amount_kobo,charge_kobo,charge_bearer,
    provider_domain,provider_integration_id,initiated_by,initiated_by_role,reason)
 VALUES(t.id,t.business_id,p_request_id,purpose,refund_amount,charge,COALESCE(t.charge_bearer,'shop'),t.provider_domain,t.provider_integration_id,
    p_initiated_by,p_role,p_reason) RETURNING id INTO ledger_id;
 IF purpose='sale' THEN
  IF p.tax_allocation IS NOT NULL THEN
   tax:=public.reserve_merchant_tax_refund_980(p.id,p_business_id,refund_amount::numeric/100,p_tax_selection,p_request_id,p_reason,p_initiated_by,p_role);
   IF tax->>'refund_id' IS NULL OR COALESCE((tax->>'reused')::boolean,false) THEN RAISE EXCEPTION 'DVA tax refund link not fresh'; END IF;
   ref:=(tax->>'refund_id')::uuid;
  ELSE
   IF p_tax_selection IS NOT NULL THEN RAISE EXCEPTION 'DVA refund selection requires tax allocation'; END IF;
   INSERT INTO public.refunds(payment_id,business_id,amount,reason,status,gateway,refund_type,is_direct_split,initiated_by,initiated_by_role)
    VALUES(p.id,p.business_id,refund_amount::numeric/100,p_reason,'pending','paystack',CASE WHEN refund_amount=ceiling-allocated THEN 'full' ELSE 'partial' END,false,p_initiated_by,p_role)
    RETURNING id INTO ref;
  END IF;
  UPDATE public.virtual_account_refunds SET refund_id=ref WHERE id=ledger_id;
 END IF;
 RETURN jsonb_build_object('status','reserved','ledger_id',ledger_id,'refund_id',ref);
END; $$;
ALTER FUNCTION private.dva_reserve_refund_662(uuid,uuid,uuid,bigint,uuid,text,text,jsonb) OWNER TO postgres;
REVOKE ALL ON FUNCTION private.dva_reserve_refund_662(uuid,uuid,uuid,bigint,uuid,text,text,jsonb) FROM PUBLIC,anon,authenticated,service_role;

-- One claim before any network dispatch. Recovery never creates a second attempt.
CREATE FUNCTION public.svc_dva_claim_refund_dispatch(p_ledger_id uuid,p_domain text,p_integration_id bigint)
RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path='' AS $$
DECLARE l public.virtual_account_refunds%ROWTYPE; t public.virtual_account_transfers%ROWTYPE;
 a public.customer_virtual_accounts%ROWTYPE; cfg private.dva_refund_config_662%ROWTYPE; standard record; token uuid; ledger_key text;
BEGIN
 SELECT * INTO l FROM public.virtual_account_refunds WHERE id=p_ledger_id;
 IF NOT FOUND THEN RETURN jsonb_build_object('status','missing'); END IF;
 SELECT * INTO t FROM public.virtual_account_transfers WHERE id=l.transfer_id;
 SELECT * INTO a FROM public.customer_virtual_accounts WHERE id=t.account_id FOR UPDATE;
 PERFORM accounting_private.accounting_business_lock(l.business_id);
 SELECT * INTO cfg FROM private.dva_refund_config_662 WHERE singleton FOR UPDATE;
 SELECT * INTO t FROM public.virtual_account_transfers WHERE id=l.transfer_id FOR UPDATE;
 SELECT * INTO l FROM public.virtual_account_refunds WHERE id=p_ledger_id FOR UPDATE;
 IF NOT cfg.provider_certified OR cfg.provider_domain IS DISTINCT FROM p_domain OR cfg.provider_integration_id IS DISTINCT FROM p_integration_id
 OR l.provider_domain IS DISTINCT FROM p_domain OR l.provider_integration_id IS DISTINCT FROM p_integration_id
 OR t.account_id IS DISTINCT FROM a.id OR a.custody_route IS DISTINCT FROM 'platform' OR t.custody_route IS DISTINCT FROM 'platform'
 OR a.provider_domain IS DISTINCT FROM t.provider_domain OR a.provider_integration_id IS DISTINCT FROM t.provider_integration_id
 OR a.paystack_customer_code IS DISTINCT FROM t.paystack_customer_code THEN RETURN jsonb_build_object('status','unavailable'); END IF;
 IF l.state IS DISTINCT FROM 'reserved' OR EXISTS(SELECT 1 FROM private.dva_refund_attempts_662 WHERE ledger_id=l.id) THEN RETURN jsonb_build_object('status','not_claimable'); END IF;
 IF l.refund_id IS NOT NULL THEN
  SELECT * INTO standard FROM public.claim_refund_dispatch(l.refund_id,NULL,true);
  IF NOT COALESCE(standard.claimed,false) THEN RETURN jsonb_build_object('status',CASE WHEN standard.awaiting_approval THEN 'awaiting_approval' ELSE 'not_claimable' END); END IF;
 END IF;
 token:=gen_random_uuid();ledger_key:=l.transfer_id::text||':'||l.request_id::text||':'||l.sequence::text;
 INSERT INTO private.dva_refund_attempts_662(ledger_id,attempt_no,token,ledger_key) VALUES(l.id,1,token,ledger_key);
 UPDATE public.virtual_account_refunds SET state='returning',lease_token=token,lease_expires_at=clock_timestamp()+interval '60 seconds' WHERE id=l.id;
 IF l.purpose NOT IN ('sale','late') THEN UPDATE public.virtual_account_transfers SET state='returning' WHERE id=t.id; END IF;
 RETURN jsonb_build_object('status','claimed','lease_token',token,'ledger_key',ledger_key,'amount_kobo',l.amount_kobo,
   'source',jsonb_build_object('transactionId',t.paystack_transaction_id::text,'reference',t.provider_reference,'amountKobo',t.amount_kobo,
    'feeKobo',t.gateway_fee_kobo,'customerCode',t.paystack_customer_code,'accountNumber',a.account_number,'domain',t.provider_domain,'integrationId',t.provider_integration_id));
END; $$;
ALTER FUNCTION public.svc_dva_claim_refund_dispatch(uuid,text,bigint) OWNER TO postgres;
REVOKE ALL ON FUNCTION public.svc_dva_claim_refund_dispatch(uuid,text,bigint) FROM PUBLIC,anon,authenticated,service_role;
GRANT EXECUTE ON FUNCTION public.svc_dva_claim_refund_dispatch(uuid,text,bigint) TO service_role;

-- A POST answer supplies a hint only. Provider status is read independently.
CREATE FUNCTION public.svc_dva_record_refund_dispatch(p_ledger_id uuid,p_token uuid,p_refund_hint text)
RETURNS boolean LANGUAGE plpgsql SECURITY DEFINER SET search_path='' AS $$
DECLARE l public.virtual_account_refunds%ROWTYPE;
BEGIN
 IF p_token IS NULL OR p_refund_hint IS NOT NULL AND p_refund_hint !~ '^[1-9][0-9]{0,15}$' THEN RETURN false; END IF;
 SELECT * INTO l FROM public.virtual_account_refunds WHERE id=p_ledger_id;
 IF NOT FOUND THEN RETURN false; END IF;
 PERFORM accounting_private.accounting_business_lock(l.business_id);
 UPDATE public.virtual_account_refunds SET provider_refund_hint=p_refund_hint,
  state=CASE WHEN p_refund_hint IS NULL THEN 'provider_unclear' ELSE 'returning' END,
  lease_token=NULL,lease_expires_at=NULL WHERE id=p_ledger_id AND lease_token=p_token AND state='returning' RETURNING * INTO l;
 IF NOT FOUND THEN RETURN false; END IF;
 IF l.refund_id IS NOT NULL THEN UPDATE public.refunds SET status=CASE WHEN p_refund_hint IS NULL THEN 'provider_ambiguous' ELSE 'provider_pending' END
   WHERE id=l.refund_id AND status='pending'; END IF;
 RETURN true;
END; $$;
ALTER FUNCTION public.svc_dva_record_refund_dispatch(uuid,uuid,text) OWNER TO postgres;
REVOKE ALL ON FUNCTION public.svc_dva_record_refund_dispatch(uuid,uuid,text) FROM PUBLIC,anon,authenticated,service_role;
GRANT EXECUTE ON FUNCTION public.svc_dva_record_refund_dispatch(uuid,uuid,text) TO service_role;

-- Exact independent GET evidence and write-once provider refund identity.
CREATE FUNCTION public.svc_dva_observe_refund(p_ledger_id uuid,p_domain text,p_integration_id bigint,p_refund_id text,
 p_transaction_id bigint,p_reference text,p_amount_kobo bigint,p_status text,p_ledger_note text)
RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path='' AS $$
DECLARE l public.virtual_account_refunds%ROWTYPE; t public.virtual_account_transfers%ROWTYPE; attempt private.dva_refund_attempts_662%ROWTYPE;
BEGIN
 SELECT * INTO l FROM public.virtual_account_refunds WHERE id=p_ledger_id;
 IF NOT FOUND THEN RETURN jsonb_build_object('status','missing'); END IF;
 PERFORM accounting_private.accounting_business_lock(l.business_id);
 SELECT * INTO t FROM public.virtual_account_transfers WHERE id=l.transfer_id FOR UPDATE;
 SELECT * INTO l FROM public.virtual_account_refunds WHERE id=p_ledger_id FOR UPDATE;
 SELECT * INTO attempt FROM private.dva_refund_attempts_662 WHERE ledger_id=l.id;
 IF NOT FOUND OR l.state NOT IN ('returning','provider_unclear','review','verified_processed') OR p_refund_id IS NULL OR p_refund_id !~ '^[1-9][0-9]{0,15}$'
  OR l.provider_domain IS DISTINCT FROM p_domain OR l.provider_integration_id IS DISTINCT FROM p_integration_id
  OR t.paystack_transaction_id IS DISTINCT FROM p_transaction_id OR t.provider_reference IS DISTINCT FROM p_reference
  OR l.amount_kobo IS DISTINCT FROM p_amount_kobo OR p_status IS NULL OR p_status NOT IN ('pending','processing','processed','failed','needs-attention')
  OR l.paystack_refund_id IS NOT NULL AND l.paystack_refund_id IS DISTINCT FROM p_refund_id
  OR l.provider_refund_hint IS DISTINCT FROM p_refund_id AND l.paystack_refund_id IS DISTINCT FROM p_refund_id AND p_ledger_note IS DISTINCT FROM attempt.ledger_key
  OR l.state='verified_processed' AND p_status<>'processed' THEN RETURN jsonb_build_object('status','evidence_mismatch'); END IF;
 BEGIN
  UPDATE public.virtual_account_refunds SET paystack_refund_id=p_refund_id,provider_status=p_status,last_checked_at=clock_timestamp(),
   needs_attention=p_status='needs-attention',lease_token=NULL,lease_expires_at=NULL,
   state=CASE WHEN p_status='processed' THEN 'verified_processed' WHEN p_status='failed' THEN 'refund_failed' WHEN p_status='needs-attention' THEN 'review' ELSE 'returning' END
   WHERE id=l.id;
 EXCEPTION WHEN unique_violation THEN RETURN jsonb_build_object('status','provider_id_already_adopted'); END;
 IF l.refund_id IS NOT NULL THEN
  UPDATE public.refunds SET provider_refund_id=p_refund_id,gateway_refund_reference=p_refund_id,provider_status=p_status,
   status=CASE WHEN p_status='processed' THEN 'provider_success_unfinalized' WHEN p_status='failed' THEN 'failed' ELSE 'provider_pending' END
   WHERE id=l.refund_id AND status IN ('pending','provider_pending','provider_ambiguous','provider_success_unfinalized');
 END IF;
 IF p_status='failed' AND l.purpose NOT IN ('sale','late') THEN UPDATE public.virtual_account_transfers SET state='refund_failed' WHERE id=t.id; END IF;
 RETURN jsonb_build_object('status',CASE WHEN p_status='processed' THEN 'verified_processed' WHEN p_status='failed' THEN 'refund_failed' WHEN p_status='needs-attention' THEN 'review' ELSE 'returning' END);
END; $$;
ALTER FUNCTION public.svc_dva_observe_refund(uuid,text,bigint,text,bigint,text,bigint,text,text) OWNER TO postgres;
REVOKE ALL ON FUNCTION public.svc_dva_observe_refund(uuid,text,bigint,text,bigint,text,bigint,text,text) FROM PUBLIC,anon,authenticated,service_role;
GRANT EXECUTE ON FUNCTION public.svc_dva_observe_refund(uuid,text,bigint,text,bigint,text,bigint,text,text) TO service_role;

CREATE FUNCTION public.svc_dva_finalize_verified_refund(p_ledger_id uuid)
RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path='' AS $$
DECLARE l public.virtual_account_refunds%ROWTYPE; fin jsonb;
BEGIN
 SELECT * INTO l FROM public.virtual_account_refunds WHERE id=p_ledger_id;
 IF NOT FOUND THEN RETURN jsonb_build_object('status','missing'); END IF;
 PERFORM accounting_private.accounting_business_lock(l.business_id);
 PERFORM 1 FROM public.virtual_account_transfers WHERE id=l.transfer_id FOR UPDATE;
 SELECT * INTO l FROM public.virtual_account_refunds WHERE id=p_ledger_id FOR UPDATE;
 IF l.state='returned' THEN RETURN jsonb_build_object('status','returned'); END IF;
 IF l.state<>'verified_processed' OR l.paystack_refund_id IS NULL OR l.provider_status IS DISTINCT FROM 'processed' THEN RETURN jsonb_build_object('status','not_verified'); END IF;
 IF l.refund_id IS NOT NULL THEN
  fin:=public.finalize_refund_execution(l.refund_id);
  IF NOT COALESCE((fin->>'finalized')::boolean,false) THEN RETURN jsonb_build_object('status','accounting_pending'); END IF;
 END IF;
 UPDATE public.virtual_account_refunds SET state='returned',returned_at=clock_timestamp() WHERE id=l.id;
 IF l.purpose NOT IN ('sale','late') THEN UPDATE public.virtual_account_transfers SET state='returned' WHERE id=l.transfer_id; END IF;
 RETURN jsonb_build_object('status','returned');
END; $$;
ALTER FUNCTION public.svc_dva_finalize_verified_refund(uuid) OWNER TO postgres;
REVOKE ALL ON FUNCTION public.svc_dva_finalize_verified_refund(uuid) FROM PUBLIC,anon,authenticated,service_role;
GRANT EXECUTE ON FUNCTION public.svc_dva_finalize_verified_refund(uuid) TO service_role;

-- Recheck the exact one-use lease after provider source verification, before the POST.
CREATE FUNCTION public.svc_dva_validate_refund_dispatch(p_ledger_id uuid,p_token uuid,p_domain text,p_integration_id bigint)
RETURNS boolean LANGUAGE sql VOLATILE SECURITY DEFINER SET search_path='' AS $$
 SELECT COALESCE(EXISTS(SELECT 1 FROM public.virtual_account_refunds l
  JOIN private.dva_refund_attempts_662 x ON x.ledger_id=l.id AND x.token=l.lease_token
  JOIN private.dva_refund_config_662 c ON c.singleton AND c.provider_certified
  WHERE l.id=p_ledger_id AND l.state='returning' AND l.lease_token=p_token AND l.lease_expires_at>clock_timestamp()
    AND l.provider_domain=p_domain AND l.provider_integration_id=p_integration_id
    AND c.provider_domain=p_domain AND c.provider_integration_id=p_integration_id),false)
$$;
ALTER FUNCTION public.svc_dva_validate_refund_dispatch(uuid,uuid,text,bigint) OWNER TO postgres;
REVOKE ALL ON FUNCTION public.svc_dva_validate_refund_dispatch(uuid,uuid,text,bigint) FROM PUBLIC,anon,authenticated,service_role;
GRANT EXECUTE ON FUNCTION public.svc_dva_validate_refund_dispatch(uuid,uuid,text,bigint) TO service_role;

CREATE FUNCTION public.svc_dva_expire_refund_lease(p_ledger_id uuid,p_domain text,p_integration_id bigint)
RETURNS boolean LANGUAGE plpgsql SECURITY DEFINER SET search_path='' AS $$
DECLARE l public.virtual_account_refunds%ROWTYPE;
BEGIN
 SELECT * INTO l FROM public.virtual_account_refunds WHERE id=p_ledger_id AND provider_domain=p_domain AND provider_integration_id=p_integration_id;
 IF NOT FOUND THEN RETURN false; END IF;
 PERFORM accounting_private.accounting_business_lock(l.business_id);
 UPDATE public.virtual_account_refunds SET lease_token=NULL,lease_expires_at=NULL,state='provider_unclear'
  WHERE id=l.id AND state='returning' AND lease_token IS NOT NULL AND lease_expires_at<=clock_timestamp() RETURNING * INTO l;
 IF NOT FOUND THEN RETURN false; END IF;
 IF l.refund_id IS NOT NULL THEN UPDATE public.refunds SET status='provider_ambiguous' WHERE id=l.refund_id AND status='pending'; END IF;
 RETURN true;
END; $$;
ALTER FUNCTION public.svc_dva_expire_refund_lease(uuid,text,bigint) OWNER TO postgres;
REVOKE ALL ON FUNCTION public.svc_dva_expire_refund_lease(uuid,text,bigint) FROM PUBLIC,anon,authenticated,service_role;
GRANT EXECUTE ON FUNCTION public.svc_dva_expire_refund_lease(uuid,text,bigint) TO service_role;

CREATE FUNCTION public.svc_dva_read_refund_work(p_ledger_id uuid,p_domain text,p_integration_id bigint)
RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path='' AS $$
DECLARE l public.virtual_account_refunds%ROWTYPE; t public.virtual_account_transfers%ROWTYPE;
 a public.customer_virtual_accounts%ROWTYPE; x private.dva_refund_attempts_662%ROWTYPE; ids jsonb;
BEGIN
 SELECT * INTO l FROM public.virtual_account_refunds WHERE id=p_ledger_id AND provider_domain=p_domain AND provider_integration_id=p_integration_id;
 IF NOT FOUND THEN RETURN jsonb_build_object('status','missing'); END IF;
 IF l.state IN ('reserved','returned','refund_failed','declined') THEN RETURN jsonb_build_object('status',l.state,'state',l.state,'refund_id',l.refund_id); END IF;
 SELECT * INTO t FROM public.virtual_account_transfers WHERE id=l.transfer_id;
 SELECT * INTO a FROM public.customer_virtual_accounts WHERE id=t.account_id;
 SELECT * INTO x FROM private.dva_refund_attempts_662 WHERE ledger_id=l.id;
 IF NOT FOUND OR a.id IS NULL OR a.business_id IS DISTINCT FROM l.business_id OR t.business_id IS DISTINCT FROM l.business_id
  OR a.provider_domain IS DISTINCT FROM p_domain OR a.provider_integration_id IS DISTINCT FROM p_integration_id
  OR t.provider_domain IS DISTINCT FROM p_domain OR t.provider_integration_id IS DISTINCT FROM p_integration_id
  OR a.custody_route IS DISTINCT FROM 'platform' OR t.custody_route IS DISTINCT FROM 'platform' OR a.paystack_customer_code IS DISTINCT FROM t.paystack_customer_code
 THEN RETURN jsonb_build_object('status','unavailable'); END IF;
 IF l.lease_token IS NOT NULL AND l.lease_expires_at>clock_timestamp() AND l.provider_refund_hint IS NULL THEN RETURN jsonb_build_object('status','processing'); END IF;
 SELECT COALESCE(jsonb_agg(r.paystack_refund_id),'[]'::jsonb) INTO ids FROM public.virtual_account_refunds r
  WHERE r.transfer_id=t.id AND r.id<>l.id AND r.paystack_refund_id IS NOT NULL;
 RETURN jsonb_build_object('status','ready','state',l.state,'refund_id',l.refund_id,'ledger_key',x.ledger_key,'amount_kobo',l.amount_kobo,
   'attempted_at',x.attempted_at,'provider_refund_id',l.paystack_refund_id,'provider_refund_hint',l.provider_refund_hint,'adopted_refund_ids',ids,
   'source',jsonb_build_object('transactionId',t.paystack_transaction_id::text,'reference',t.provider_reference,'amountKobo',t.amount_kobo,
    'feeKobo',t.gateway_fee_kobo,'customerCode',t.paystack_customer_code,'accountNumber',a.account_number,'domain',t.provider_domain,'integrationId',t.provider_integration_id));
END; $$;
ALTER FUNCTION public.svc_dva_read_refund_work(uuid,text,bigint) OWNER TO postgres;
REVOKE ALL ON FUNCTION public.svc_dva_read_refund_work(uuid,text,bigint) FROM PUBLIC,anon,authenticated,service_role;
GRANT EXECUTE ON FUNCTION public.svc_dva_read_refund_work(uuid,text,bigint) TO service_role;

-- Fair recovery rotation after a complete or failed provider lookup; changes no money or status.
CREATE FUNCTION public.svc_dva_record_refund_lookup(p_ledger_id uuid,p_domain text,p_integration_id bigint)
RETURNS boolean LANGUAGE plpgsql SECURITY DEFINER SET search_path='' AS $$
BEGIN
 UPDATE public.virtual_account_refunds SET last_checked_at=clock_timestamp()
  WHERE id=p_ledger_id AND provider_domain=p_domain AND provider_integration_id=p_integration_id
   AND state IN ('returning','provider_unclear','review');
 RETURN FOUND;
END; $$;
ALTER FUNCTION public.svc_dva_record_refund_lookup(uuid,text,bigint) OWNER TO postgres;
REVOKE ALL ON FUNCTION public.svc_dva_record_refund_lookup(uuid,text,bigint) FROM PUBLIC,anon,authenticated,service_role;
GRANT EXECUTE ON FUNCTION public.svc_dva_record_refund_lookup(uuid,text,bigint) TO service_role;

CREATE FUNCTION public.svc_dva_list_refund_recovery(p_domain text,p_integration_id bigint,p_limit integer DEFAULT 10)
RETURNS jsonb LANGUAGE sql STABLE SECURITY DEFINER SET search_path='' AS $$
 SELECT COALESCE(jsonb_agg(x),'[]'::jsonb) FROM (
  SELECT l.id AS ledger_id FROM public.virtual_account_refunds l WHERE l.provider_domain=p_domain AND l.provider_integration_id=p_integration_id
   AND l.state IN ('returning','provider_unclear','verified_processed','review') AND (l.lease_token IS NULL OR l.lease_expires_at<=now())
   AND (l.state='verified_processed' OR l.last_checked_at IS NULL OR l.last_checked_at<=now()-
     CASE WHEN l.created_at>=now()-interval '1 hour' THEN interval '10 minutes' ELSE interval '1 hour' END)
  ORDER BY COALESCE(l.last_checked_at,l.created_at),l.id LIMIT LEAST(GREATEST(COALESCE(p_limit,10),1),50)
 ) x
$$;
ALTER FUNCTION public.svc_dva_list_refund_recovery(text,bigint,integer) OWNER TO postgres;
REVOKE ALL ON FUNCTION public.svc_dva_list_refund_recovery(text,bigint,integer) FROM PUBLIC,anon,authenticated,service_role;
GRANT EXECUTE ON FUNCTION public.svc_dva_list_refund_recovery(text,bigint,integer) TO service_role;

COMMIT;
