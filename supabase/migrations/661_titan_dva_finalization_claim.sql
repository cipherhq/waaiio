-- M660: DVA-only aggregate fee claim and current-token admission for the existing finalizer.
-- Installs no rollout, provider configuration, or payment mutation outside the service RPCs.
BEGIN;
SET LOCAL lock_timeout = '5s';

DO $dependency$
BEGIN
  IF to_regprocedure('public.svc_dva_apply_verified_transfer(uuid)') IS NULL
    OR EXISTS (SELECT 1 FROM private.dva_rollout_657 WHERE singleton AND enabled) THEN
    RAISE EXCEPTION 'M660 requires inactive M659 authority';
  END IF;
END
$dependency$;

-- Stage 1 applies exactly one independently verified transfer per payment. Take
-- the account, accounting, transfer, order and payment locks before deriving any fee evidence.
-- Historical provider authority comes from the assigned account and receipt.
CREATE FUNCTION private.dva_locked_finalization_660(p_payment_id uuid)
RETURNS jsonb LANGUAGE plpgsql SECURITY INVOKER SET search_path = '' AS $$
DECLARE
  pay public.payments%ROWTYPE;
  transfer public.virtual_account_transfers%ROWTYPE;
  account public.customer_virtual_accounts%ROWTYPE;
  ord public.orders%ROWTYPE;
  fee numeric(20,2);
BEGIN
  SELECT * INTO pay FROM public.payments WHERE id=p_payment_id;
  IF NOT FOUND OR pay.metadata->'dva' IS DISTINCT FROM 'true'::jsonb THEN
    RETURN jsonb_build_object('allowed',false,'reason','not_dva');
  END IF;
  SELECT * INTO transfer FROM public.virtual_account_transfers
    WHERE applied_payment_id=p_payment_id ORDER BY id LIMIT 1;
  IF NOT FOUND OR transfer.state <> 'applied' OR transfer.account_id IS NULL
    OR EXISTS (SELECT 1 FROM public.virtual_account_transfers t
      WHERE t.applied_payment_id=p_payment_id AND t.id<>transfer.id) THEN
    RETURN jsonb_build_object('allowed',false,'reason','transfer_not_applied');
  END IF;
  SELECT * INTO account FROM public.customer_virtual_accounts WHERE id=transfer.account_id FOR UPDATE;
  PERFORM accounting_private.accounting_business_lock(transfer.business_id);
  SELECT * INTO transfer FROM public.virtual_account_transfers
    WHERE id=transfer.id AND applied_payment_id=p_payment_id FOR UPDATE;
  IF NOT FOUND OR transfer.state <> 'applied' OR transfer.account_id IS DISTINCT FROM account.id THEN
    RETURN jsonb_build_object('allowed',false,'reason','transfer_not_applied');
  END IF;
  SELECT * INTO ord FROM public.orders WHERE id=transfer.matched_order_id FOR UPDATE;
  SELECT * INTO pay FROM public.payments WHERE id=p_payment_id FOR UPDATE;
  IF NOT FOUND OR account.id IS NULL OR ord.id IS NULL
    OR pay.metadata->'dva' IS DISTINCT FROM 'true'::jsonb
    OR pay.metadata->>'payment_origin' IS DISTINCT FROM 'platform'
    OR pay.metadata->>'dva_account_id' IS DISTINCT FROM account.id::text
    OR pay.metadata->>'dva_transfer_id' IS DISTINCT FROM transfer.id::text
    OR pay.metadata->>'order_id' IS DISTINCT FROM ord.id::text
    OR pay.order_id IS DISTINCT FROM ord.id
    OR pay.business_id IS DISTINCT FROM transfer.business_id
    OR pay.user_id IS DISTINCT FROM transfer.customer_id
    OR account.business_id IS DISTINCT FROM transfer.business_id
    OR account.customer_id IS DISTINCT FROM transfer.customer_id
    OR ord.business_id IS DISTINCT FROM transfer.business_id
    OR ord.user_id IS DISTINCT FROM transfer.customer_id
    OR account.provider_domain IS DISTINCT FROM transfer.provider_domain
    OR account.provider_integration_id IS DISTINCT FROM transfer.provider_integration_id
    OR account.paystack_customer_code IS DISTINCT FROM transfer.paystack_customer_code
    OR account.custody_route IS DISTINCT FROM 'platform'
    OR transfer.custody_route IS DISTINCT FROM 'platform'
    OR pay.gateway IS DISTINCT FROM 'paystack' OR pay.currency IS DISTINCT FROM 'NGN'
    OR pay.payment_method IS DISTINCT FROM 'dedicated_nuban'
    OR pay.gateway_fee_contract_version IS DISTINCT FROM 1
    OR pay.payment_authority_version IS DISTINCT FROM 1
    OR pay.amount IS DISTINCT FROM transfer.applied_amount_kobo::numeric/100
    OR transfer.applied_amount_kobo<=0
    OR transfer.applied_fee_kobo<0 OR transfer.applied_fee_kobo>transfer.gateway_fee_kobo
    OR left(pay.gateway_reference,4) IS DISTINCT FROM 'dva_' THEN
    RETURN jsonb_build_object('allowed',false,'reason','evidence_mismatch');
  END IF;
  IF pay.status <> 'success' THEN RETURN jsonb_build_object('allowed',false,'reason','not_successful'); END IF;
  fee := transfer.applied_fee_kobo::numeric/100;
  IF fee>2147483647 THEN RETURN jsonb_build_object('allowed',false,'reason','fee_out_of_range'); END IF;
  RETURN jsonb_build_object('allowed',true,'payment_id',pay.id,'reference',pay.gateway_reference,
    'amount',pay.amount,'fee',fee,'transaction_id',transfer.paystack_transaction_id::text,
    'transfer_id',transfer.id,'account_id',account.id,'integration_id',account.provider_integration_id,
    'customer_code',transfer.paystack_customer_code,'provider_domain',transfer.provider_domain,
    'finalized_at',pay.finalization_completed_at,'sealed_at',pay.gateway_fee_claim_sealed_at,
    'verified_fee',pay.verified_gateway_fee,'fee_snapshot',pay.gateway_fee_claim_snapshot,
    'gateway_fee',pay.gateway_fee,'claim_token',pay.finalization_claim_token,
    'processing_at',pay.finalization_processing_at);
END;
$$;
ALTER FUNCTION private.dva_locked_finalization_660(uuid) OWNER TO postgres;
REVOKE ALL ON FUNCTION private.dva_locked_finalization_660(uuid) FROM PUBLIC,anon,authenticated,service_role;

-- The first seal uses the same single atomic M485/M529 pattern.
-- Every fee value comes exclusively from the locked receipt.
CREATE FUNCTION public.svc_dva_claim_finalization(p_payment_id uuid,p_recovery boolean DEFAULT false)
RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path = '' AS $$
DECLARE
  evidence jsonb;
  result jsonb;
  fee numeric;
  pay public.payments%ROWTYPE;
  token uuid;
BEGIN
  IF p_recovery IS NULL THEN RETURN jsonb_build_object('claimed',false,'reason','invalid_input'); END IF;
  evidence := private.dva_locked_finalization_660(p_payment_id);
  IF NOT COALESCE((evidence->>'allowed')::boolean,false) THEN
    RETURN jsonb_build_object('claimed',false,'reason',evidence->>'reason');
  END IF;
  IF evidence->>'finalized_at' IS NOT NULL THEN
    RETURN jsonb_build_object('claimed',false,'reason','already_finalized');
  END IF;
  fee := (evidence->>'fee')::numeric;
  IF evidence->>'sealed_at' IS NULL THEN
    IF evidence->>'processing_at' IS NOT NULL OR evidence->>'claim_token' IS NOT NULL THEN
      RETURN jsonb_build_object('claimed',false,'reason','unsealed_existing_claim');
    END IF;
    -- Recovery may also finish the first seal if the worker died before claiming.
    token := gen_random_uuid();
    UPDATE public.payments SET gateway_fee=fee,verified_gateway_fee=fee,
      gateway_fee_claim_snapshot=fee,gateway_fee_claim_sealed_at=now(),
      finalization_processing_at=now(),finalization_claim_token=token
      WHERE id=p_payment_id RETURNING * INTO pay;
    IF pay.gateway_fee IS DISTINCT FROM fee OR pay.verified_gateway_fee IS DISTINCT FROM fee
      OR pay.gateway_fee_claim_snapshot IS DISTINCT FROM fee OR pay.gateway_fee_claim_sealed_at IS NULL
      OR pay.finalization_claim_token IS DISTINCT FROM token THEN
      RAISE EXCEPTION 'DVA fee claim postcondition failed';
    END IF;
    result := jsonb_build_object('claimed',true,'claim_token',token);
  ELSE
    IF NOT p_recovery THEN RETURN jsonb_build_object('claimed',false,'reason','already_sealed'); END IF;
    IF (evidence->>'verified_fee')::numeric IS DISTINCT FROM fee
      OR (evidence->>'fee_snapshot')::numeric IS DISTINCT FROM fee
      OR (evidence->>'gateway_fee')::numeric IS DISTINCT FROM fee THEN
      RETURN jsonb_build_object('claimed',false,'reason','sealed_fee_mismatch');
    END IF;
    result := public.claim_payment_finalization(p_payment_id);
  END IF;
  RETURN result;
END;
$$;
ALTER FUNCTION public.svc_dva_claim_finalization(uuid,boolean) OWNER TO postgres;
REVOKE ALL ON FUNCTION public.svc_dva_claim_finalization(uuid,boolean) FROM PUBLIC,anon,authenticated,service_role;
GRANT EXECUTE ON FUNCTION public.svc_dva_claim_finalization(uuid,boolean) TO service_role;

-- Narrow payment projection shared by held-token and already-finalized admission.
CREATE FUNCTION private.dva_payment_snapshot_660(p_payment_id uuid)
RETURNS jsonb LANGUAGE sql STABLE SECURITY INVOKER SET search_path = '' AS $$
  SELECT jsonb_build_object('id',pay.id,'business_id',pay.business_id,'amount',pay.amount,'currency',pay.currency,
    'gateway',pay.gateway,'status',pay.status,'booking_id',pay.booking_id,'invoice_id',pay.invoice_id,
    'campaign_id',pay.campaign_id,'reservation_id',pay.reservation_id,'order_id',pay.order_id,
    'metadata',pay.metadata,'gateway_fee',pay.gateway_fee,'finalization_completed_at',pay.finalization_completed_at,
    'payment_authority_version',pay.payment_authority_version,'fee_policy_version',pay.fee_policy_version,
    'config_version_id',pay.config_version_id,'transaction_category',pay.transaction_category,'fee_basis',pay.fee_basis)
  FROM public.payments pay WHERE pay.id=p_payment_id
$$;
ALTER FUNCTION private.dva_payment_snapshot_660(uuid) OWNER TO postgres;
REVOKE ALL ON FUNCTION private.dva_payment_snapshot_660(uuid) FROM PUBLIC,anon,authenticated,service_role;

-- This is the only held-token admission. Re-read the sealed evidence under the
-- same locks in a fresh transaction; the caller may not supply an amount or fee.
CREATE FUNCTION public.svc_dva_validate_finalization_claim(p_payment_id uuid,p_claim_token uuid)
RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path = '' AS $$
DECLARE
  evidence jsonb;
  fee numeric;
BEGIN
  evidence := private.dva_locked_finalization_660(p_payment_id);
  IF NOT COALESCE((evidence->>'allowed')::boolean,false) THEN
    RETURN jsonb_build_object('allowed',false,'reason',evidence->>'reason');
  END IF;
  fee := (evidence->>'fee')::numeric;
  IF evidence->>'finalized_at' IS NOT NULL OR p_claim_token IS NULL OR (evidence->>'claim_token')::uuid IS DISTINCT FROM p_claim_token
    OR evidence->>'processing_at' IS NULL OR (evidence->>'processing_at')::timestamptz <= now()-interval '5 minutes'
    OR evidence->>'sealed_at' IS NULL OR (evidence->>'verified_fee')::numeric IS DISTINCT FROM fee
    OR (evidence->>'fee_snapshot')::numeric IS DISTINCT FROM fee
    OR (evidence->>'gateway_fee')::numeric IS DISTINCT FROM fee THEN
    RETURN jsonb_build_object('allowed',false,'reason','claim_not_held');
  END IF;
  RETURN jsonb_build_object('allowed',true,'claim_token',p_claim_token,'provider_transaction_id',evidence->>'transaction_id',
    'custody_evidence',jsonb_build_object('rule','dva_platform_account','gateway','paystack',
      'account_id',evidence->>'account_id','transfer_id',evidence->>'transfer_id',
      'integration_id',evidence->>'integration_id','customer_code',evidence->>'customer_code',
      'provider_domain',evidence->>'provider_domain'),
    'payment',private.dva_payment_snapshot_660(p_payment_id));
END;
$$;
ALTER FUNCTION public.svc_dva_validate_finalization_claim(uuid,uuid) OWNER TO postgres;
REVOKE ALL ON FUNCTION public.svc_dva_validate_finalization_claim(uuid,uuid) FROM PUBLIC,anon,authenticated,service_role;
GRANT EXECUTE ON FUNCTION public.svc_dva_validate_finalization_claim(uuid,uuid) TO service_role;

-- DVA business finalization is already complete. Recover only the existing
-- session/confirmation stages, without another stock or fee claim.
CREATE FUNCTION public.svc_dva_read_finalized_confirmation(p_payment_id uuid)
RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path = '' AS $$
DECLARE evidence jsonb; fee numeric;
BEGIN
  evidence := private.dva_locked_finalization_660(p_payment_id);
  fee := (evidence->>'fee')::numeric;
  IF NOT COALESCE((evidence->>'allowed')::boolean,false)
    OR evidence->>'finalized_at' IS NULL OR evidence->>'sealed_at' IS NULL
    OR (evidence->>'verified_fee')::numeric IS DISTINCT FROM fee
    OR (evidence->>'fee_snapshot')::numeric IS DISTINCT FROM fee
    OR (evidence->>'gateway_fee')::numeric IS DISTINCT FROM fee THEN
    RETURN jsonb_build_object('allowed',false);
  END IF;
  RETURN jsonb_build_object('allowed',true,'payment',private.dva_payment_snapshot_660(p_payment_id));
END;
$$;
ALTER FUNCTION public.svc_dva_read_finalized_confirmation(uuid) OWNER TO postgres;
REVOKE ALL ON FUNCTION public.svc_dva_read_finalized_confirmation(uuid) FROM PUBLIC,anon,authenticated,service_role;
GRANT EXECUTE ON FUNCTION public.svc_dva_read_finalized_confirmation(uuid) TO service_role;

-- M660 late-payment marker and old-notice suppression fragment.
-- Run inside the M660 transaction, AFTER M659's transfer link schema and BEFORE
-- the DVA Stage 2 wrapper. The two sender identity gates are disabled in Stage 1.
-- No provider messages are sent. A notice row is a durable W30 duty;
-- w30_created_at is stamped only when the eventual alert has been created.
-- Exact predecessor definitions and ACLs from the disposable PostgreSQL 17 oracle.

DO $dva_late_drift$
DECLARE r record;
BEGIN
  FOR r IN SELECT * FROM (VALUES
    ('private.late_payment_claim_customer_notice(uuid)', '170e80baa4f72e80e4f5454d7676672d', 'f30f890466cce99fd4388da5d8c06f74', '{postgres=X/postgres,service_role=X/postgres}'),
    ('private.late_payment_claim_notice(uuid,text)', 'bda9b98f44738489a83299c92bf05f0c', '6397b1c438f438d266dd1dc222cf8c1c', '{postgres=X/postgres,service_role=X/postgres}'),
    ('private.late_payment_record_guard_601()', 'dbeacbf20f889f837e596ee9f7163b5b', 'a8a3edbbc9be24d27acc0b6700fea707', '{postgres=X/postgres}'),
    ('private.record_order_payment_stage1(uuid,text,text,jsonb,text,numeric,numeric,text)', '933160c38576146896f2f870680f417b', 'ef995113a6172d5c3dbcee708c6cbac7', '{postgres=X/postgres,service_role=X/postgres}'),
    ('private.record_order_payment_stage2(uuid,uuid,text,text,jsonb,text,numeric)', '3f3df13f9a7d76c16807d53a46fa7f85', '5017eaa5204bee4ac362fae302adc89b', '{postgres=X/postgres,service_role=X/postgres}')
  ) AS v(signature, predecessor_md5, replacement_md5, acl)
  LOOP
    IF md5(pg_get_functiondef(r.signature::regprocedure)) NOT IN (r.predecessor_md5,r.replacement_md5)
      OR (SELECT proacl::text FROM pg_proc WHERE oid=r.signature::regprocedure) IS DISTINCT FROM r.acl
    THEN RAISE EXCEPTION 'M660 late-payment predecessor drift: %',r.signature; END IF;
  END LOOP;
END;
$dva_late_drift$;

ALTER TABLE public.late_payments
  ADD COLUMN dva_transfer_id uuid UNIQUE REFERENCES public.virtual_account_transfers(id) ON DELETE RESTRICT,
  ADD COLUMN customer_notice_route text NOT NULL DEFAULT 'l4',
  ADD CONSTRAINT late_payment_dva_notice_route_660 CHECK (customer_notice_route IN ('l4','dva','none_stranger')),
  ADD CONSTRAINT late_payment_dva_notice_pair_660 CHECK ((dva_transfer_id IS NULL) = (customer_notice_route='l4'));

CREATE TABLE public.dva_late_notices (
  late_payment_id uuid PRIMARY KEY REFERENCES public.late_payments(id) ON DELETE RESTRICT,
  w11a_due_at timestamptz,
  w11a_claimed_at timestamptz,
  w11a_attempts smallint NOT NULL DEFAULT 0 CHECK (w11a_attempts BETWEEN 0 AND 2),
  w11a_sent_at timestamptz,
  w11a_outcome text CHECK (w11a_outcome IN ('sent','not_due','not_eligible','expired','not_told')),
  w11b_due_at timestamptz,
  w11b_claimed_at timestamptz,
  w11b_attempts smallint NOT NULL DEFAULT 0 CHECK (w11b_attempts BETWEEN 0 AND 2),
  w11b_sent_at timestamptz,
  w22b_due_at timestamptz,
  w22b_claimed_at timestamptz,
  w22b_attempts smallint NOT NULL DEFAULT 0 CHECK (w22b_attempts BETWEEN 0 AND 2),
  w22b_sent_at timestamptz,
  w30_created_at timestamptz
);
ALTER TABLE public.dva_late_notices OWNER TO postgres;
ALTER TABLE public.dva_late_notices ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON TABLE public.dva_late_notices FROM PUBLIC,anon,authenticated,service_role;
GRANT SELECT ON TABLE public.dva_late_notices TO service_role;

CREATE OR REPLACE FUNCTION private.late_payment_claim_customer_notice(p_record_id uuid)
 RETURNS jsonb
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO ''
AS $function$
-- M622: claim the customer notice. 'claimed' means send it now; anything else means
-- do not. Only an open late or payment_review case younger than 24 hours.
DECLARE rec record;
BEGIN
  SELECT r.id, r.kind, r.state, r.created_at, r.customer_notice_claimed_at, r.customer_notice_sent_at,
         r.customer_notice_attempts, r.customer_notice_route
    INTO rec FROM public.late_payments r WHERE r.id = p_record_id FOR UPDATE;
  IF NOT FOUND THEN RAISE EXCEPTION 'late_notice_record_not_found' USING ERRCODE = 'P0002'; END IF;
  IF rec.customer_notice_route <> 'l4' THEN RETURN jsonb_build_object('status', 'not_eligible'); END IF;
  IF rec.customer_notice_sent_at IS NOT NULL THEN RETURN jsonb_build_object('status', 'already_sent'); END IF;
  IF rec.kind NOT IN ('late', 'payment_review') OR rec.state NOT IN ('open', 'refund_started') THEN
    RETURN jsonb_build_object('status', 'not_eligible');
  END IF;
  IF rec.created_at < now() - interval '24 hours' THEN RETURN jsonb_build_object('status', 'expired'); END IF;
  IF rec.customer_notice_claimed_at IS NULL THEN
    UPDATE public.late_payments SET customer_notice_claimed_at = now(), customer_notice_attempts = 1 WHERE id = rec.id;
    RETURN jsonb_build_object('status', 'claimed', 'retry', false);
  END IF;
  -- One retry only (r6.1: "retry once"); after that the case stays "not told".
  IF rec.customer_notice_attempts >= 2 THEN RETURN jsonb_build_object('status', 'not_told'); END IF;
  IF rec.customer_notice_claimed_at < now() - interval '1 hour' THEN
    UPDATE public.late_payments SET customer_notice_claimed_at = now(), customer_notice_attempts = 2 WHERE id = rec.id;
    RETURN jsonb_build_object('status', 'claimed', 'retry', true);
  END IF;
  RETURN jsonb_build_object('status', 'in_progress');
END
$function$;

CREATE OR REPLACE FUNCTION private.late_payment_claim_notice(p_record_id uuid, p_which text)
 RETURNS jsonb
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO ''
AS $function$
-- M616: claim one notice (shop or admin) for a late record. 'claimed' means this
-- caller should send it; 'already_sent' and 'in_progress' mean it must not. A
-- failed send leaves the claim set with no stamp; an hour later the claim is
-- reclaimable, so the reconciliation job resends it (S11).
DECLARE rec record;
BEGIN
  IF p_which IS NULL OR p_which NOT IN ('shop', 'admin') THEN
    RAISE EXCEPTION 'late_notice_invalid_which' USING ERRCODE = '22023';
  END IF;
  SELECT id, shop_notice_claimed_at, shop_notice_sent_at, admin_email_claimed_at, admin_email_sent_at, customer_notice_route
    INTO rec FROM public.late_payments WHERE id = p_record_id FOR UPDATE;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'late_notice_record_not_found' USING ERRCODE = 'P0002';
  END IF;
  IF rec.customer_notice_route <> 'l4' THEN
    RETURN jsonb_build_object('status', 'not_eligible', 'which', p_which);
  END IF;
  -- 'retry' is false on the first claim (no claim stamped yet) and true on a
  -- reclaim after a failed send, so the caller fires a once-only side effect
  -- (the dashboard alert) on the first claim only, while the email still retries.
  IF p_which = 'shop' THEN
    IF rec.shop_notice_sent_at IS NOT NULL THEN
      RETURN jsonb_build_object('status', 'already_sent', 'which', 'shop');
    END IF;
    IF rec.shop_notice_claimed_at IS NULL THEN
      UPDATE public.late_payments SET shop_notice_claimed_at = now() WHERE id = p_record_id;
      RETURN jsonb_build_object('status', 'claimed', 'which', 'shop', 'retry', false);
    END IF;
    IF rec.shop_notice_claimed_at < now() - interval '1 hour' THEN
      UPDATE public.late_payments SET shop_notice_claimed_at = now() WHERE id = p_record_id;
      RETURN jsonb_build_object('status', 'claimed', 'which', 'shop', 'retry', true);
    END IF;
    RETURN jsonb_build_object('status', 'in_progress', 'which', 'shop');
  ELSE
    IF rec.admin_email_sent_at IS NOT NULL THEN
      RETURN jsonb_build_object('status', 'already_sent', 'which', 'admin');
    END IF;
    IF rec.admin_email_claimed_at IS NULL THEN
      UPDATE public.late_payments SET admin_email_claimed_at = now() WHERE id = p_record_id;
      RETURN jsonb_build_object('status', 'claimed', 'which', 'admin', 'retry', false);
    END IF;
    IF rec.admin_email_claimed_at < now() - interval '1 hour' THEN
      UPDATE public.late_payments SET admin_email_claimed_at = now() WHERE id = p_record_id;
      RETURN jsonb_build_object('status', 'claimed', 'which', 'admin', 'retry', true);
    END IF;
    RETURN jsonb_build_object('status', 'in_progress', 'which', 'admin');
  END IF;
END
$function$;

CREATE OR REPLACE FUNCTION private.late_payment_record_guard_601()
 RETURNS trigger
 LANGUAGE plpgsql
 SET search_path TO ''
AS $function$
-- M601: identity and money columns never change; only the S6a moves are allowed.
BEGIN
  IF TG_OP = 'DELETE' THEN
    RAISE EXCEPTION 'late_payment_record_immutable: delete' USING ERRCODE = '42501';
  END IF;
  IF (NEW.id, NEW.payment_id, NEW.business_id, NEW.order_id, NEW.reason, NEW.provider, NEW.provider_transaction_id,
      NEW.amount, NEW.currency, NEW.provider_fee, NEW.waaiio_share_taken, NEW.detected_via, NEW.created_at,
      NEW.dva_transfer_id, NEW.customer_notice_route)
     IS DISTINCT FROM
     (OLD.id, OLD.payment_id, OLD.business_id, OLD.order_id, OLD.reason, OLD.provider, OLD.provider_transaction_id,
      OLD.amount, OLD.currency, OLD.provider_fee, OLD.waaiio_share_taken, OLD.detected_via, OLD.created_at,
      OLD.dva_transfer_id, OLD.customer_notice_route) THEN
    RAISE EXCEPTION 'late_payment_record_immutable: identity or money column' USING ERRCODE = '42501';
  END IF;
  -- Part 1: the stored refund id can never be set (part 7 restates this guard for start_late_refund).
  IF NEW.refund_id IS DISTINCT FROM OLD.refund_id THEN
    RAISE EXCEPTION 'late_payment_record_immutable: refund id' USING ERRCODE = '42501';
  END IF;
  IF NEW.return_path IS DISTINCT FROM OLD.return_path AND OLD.return_path IS NOT NULL THEN
    RAISE EXCEPTION 'late_payment_record_immutable: return path' USING ERRCODE = '42501';
  END IF;
  -- Kind: payment_review -> late once; a P2 internal_review -> payment_review or late once; only while open.
  IF NEW.kind IS DISTINCT FROM OLD.kind THEN
    IF OLD.state <> 'open' OR NEW.state <> 'open'
       OR NOT ((OLD.kind = 'payment_review' AND NEW.kind = 'late')
               OR (OLD.kind = 'internal_review' AND NEW.kind IN ('payment_review', 'late')
                   AND OLD.reason IN ('two_orders', 'business_mismatch'))) THEN
      RAISE EXCEPTION 'late_payment_illegal_move: kind % -> %', OLD.kind, NEW.kind USING ERRCODE = '42501';
    END IF;
  END IF;
  -- Custody: unknown -> known once, with evidence.
  IF NEW.custody IS DISTINCT FROM OLD.custody THEN
    IF OLD.custody <> 'unknown' OR NEW.custody = 'unknown' OR NEW.custody_evidence = '{}'::jsonb
       OR NEW.custody_evidence IS NOT DISTINCT FROM OLD.custody_evidence THEN
      RAISE EXCEPTION 'late_payment_illegal_move: custody % -> %', OLD.custody, NEW.custody USING ERRCODE = '42501';
    END IF;
  ELSIF NEW.custody_evidence IS DISTINCT FROM OLD.custody_evidence THEN
    RAISE EXCEPTION 'late_payment_record_immutable: custody evidence' USING ERRCODE = '42501';
  END IF;
  -- State: open -> refund_started -> refunded; refund_started -> open; open -> closed_by_hand.
  -- Only a late record can be refunded; a review record can only be closed by hand.
  IF NEW.state IN ('refund_started', 'refunded') AND NEW.kind <> 'late' THEN
    RAISE EXCEPTION 'late_payment_illegal_move: % cannot be refunded', NEW.kind USING ERRCODE = '42501';
  END IF;
  IF NEW.state IS DISTINCT FROM OLD.state THEN
    IF NOT ((OLD.state = 'open' AND NEW.state IN ('refund_started', 'closed_by_hand'))
            OR (OLD.state = 'refund_started' AND NEW.state IN ('refunded', 'open'))) THEN
      RAISE EXCEPTION 'late_payment_illegal_move: state % -> %', OLD.state, NEW.state USING ERRCODE = '42501';
    END IF;
  END IF;
  IF OLD.state IN ('refunded', 'closed_by_hand')
     AND (NEW.close_result, NEW.closed_at) IS DISTINCT FROM (OLD.close_result, OLD.closed_at) THEN
    RAISE EXCEPTION 'late_payment_record_immutable: closed' USING ERRCODE = '42501';
  END IF;
  NEW.updated_at := now();
  RETURN NEW;
END
$function$;

CREATE OR REPLACE FUNCTION private.record_order_payment_stage1(p_payment_id uuid, p_gateway_status text, p_custody text, p_custody_evidence jsonb, p_provider_transaction_id text, p_provider_fee numeric, p_waaiio_share_taken numeric, p_detected_via text)
 RETURNS jsonb
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO ''
AS $function$
-- M601: lock the order, then the payment; apply the §6.1 table (first match wins);
-- then either mark the payment paid exactly as today's Stage 1 statement does, or
-- close it and write the record and its first event, in one transaction.
-- A deadlock or serialization error ends the call; the caller (part 2) retries.
DECLARE
  v_dva_transfer uuid;
  v_dva_route text;
  pay record; ord record; rec record; v_order uuid; v_meta_text text; v_meta uuid; v_col uuid;
  v_attempt integer := 0; v_kind text; v_reason text; v_winner record; v_id uuid; v_today text;
BEGIN
  IF p_payment_id IS NULL OR p_detected_via IS NULL THEN RAISE EXCEPTION 'stage1_invalid' USING ERRCODE = '22023'; END IF;
  IF p_custody IS NULL OR p_custody NOT IN ('merchant_own', 'merchant_split', 'waaiio_held', 'unknown') THEN
    RAISE EXCEPTION 'stage1_invalid_custody' USING ERRCODE = '22023';
  END IF;

  LOOP
    v_attempt := v_attempt + 1;
    -- Read the payment (no lock) to learn its order link.
    SELECT x.id, x.order_id, x.metadata, x.gateway INTO pay FROM public.payments x WHERE x.id = p_payment_id;
    IF NOT FOUND THEN RAISE EXCEPTION 'stage1_payment_not_found' USING ERRCODE = 'P0002'; END IF;
    v_col := pay.order_id;
    v_meta_text := pay.metadata->>'order_id';
    v_meta := CASE WHEN v_meta_text ~* '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$' THEN v_meta_text::uuid END;
    v_order := COALESCE(v_col, v_meta);
    -- P1: not linked to an order, or a bank-transfer (direct) payment: not handled here.
    IF v_order IS NULL OR pay.gateway = 'direct' THEN
      RETURN jsonb_build_object('outcome', 'not_handled');
    END IF;
    -- Lock order, then payment (S8), then check the link again.
    SELECT o.id, o.business_id, o.status::text AS status, o.balance_amount, o.balance_paid_at INTO ord
      FROM public.orders o WHERE o.id = v_order FOR UPDATE;
    IF NOT FOUND THEN RETURN jsonb_build_object('outcome', 'not_handled'); END IF;
    SELECT x.id, x.business_id, x.order_id, x.metadata, x.gateway, x.status::text AS status, x.amount, x.currency
      INTO pay FROM public.payments x WHERE x.id = p_payment_id FOR UPDATE;
    -- The link read before the locks must still hold; otherwise start again.
    IF pay.order_id IS NOT DISTINCT FROM v_col AND (pay.metadata->>'order_id') IS NOT DISTINCT FROM v_meta_text THEN
      EXIT;
    END IF;
    IF v_attempt >= 3 THEN RAISE EXCEPTION 'stage1_link_changed' USING ERRCODE = '40001'; END IF;
  END LOOP;

  SELECT r.id, r.kind INTO rec FROM public.late_payments r WHERE r.payment_id = pay.id;
  v_today := CASE pay.status WHEN 'success' THEN 'already_paid' WHEN 'refunded' THEN 'already_resolved' ELSE 'closed' END;

  -- P2: linked to two orders, or payment and order of different businesses: internal review,
  -- and the payment keeps exactly today's result.
  IF (pay.order_id IS NOT NULL AND v_meta IS NOT NULL AND pay.order_id <> v_meta) OR pay.business_id <> ord.business_id THEN
    IF rec.id IS NOT NULL THEN
      RETURN jsonb_build_object('outcome', v_today, 'internal_review_id', rec.id);
    END IF;
    v_reason := CASE WHEN pay.business_id <> ord.business_id THEN 'business_mismatch' ELSE 'two_orders' END;
    -- DVA Stage 1: both sender-identity source gates are off.
    SELECT t.id INTO v_dva_transfer FROM public.virtual_account_transfers t
     WHERE t.applied_payment_id=pay.id AND t.business_id=pay.business_id
     ORDER BY t.paid_at DESC, t.id DESC LIMIT 1;
    IF pay.metadata->'dva'='true'::jsonb AND v_dva_transfer IS NULL THEN
      RAISE EXCEPTION 'dva_transfer_link_missing' USING ERRCODE='23514';
    ELSIF pay.metadata->'dva' IS DISTINCT FROM 'true'::jsonb AND v_dva_transfer IS NOT NULL THEN
      RAISE EXCEPTION 'dva_marker_mismatch' USING ERRCODE='23514';
    END IF;
    v_dva_route := CASE WHEN v_dva_transfer IS NULL THEN 'l4' ELSE 'dva' END;
    INSERT INTO public.late_payments (payment_id, business_id, order_id, kind, reason, custody, custody_evidence, provider,
      provider_transaction_id, amount, currency, provider_fee, waaiio_share_taken, detected_via, dva_transfer_id, customer_notice_route)
    VALUES (pay.id, pay.business_id, ord.id, 'internal_review', v_reason, p_custody, COALESCE(p_custody_evidence, '{}'::jsonb),
      pay.gateway, p_provider_transaction_id, pay.amount, pay.currency, p_provider_fee, p_waaiio_share_taken, p_detected_via, v_dva_transfer, v_dva_route)
    RETURNING id INTO v_id;
    IF v_dva_transfer IS NOT NULL THEN
      INSERT INTO public.dva_late_notices (late_payment_id, w11a_due_at, w11a_outcome, w22b_due_at)
        SELECT id, CASE WHEN kind='late' AND customer_notice_route='dva' THEN now() END,
          CASE WHEN kind<>'late' OR customer_notice_route<>'dva' THEN 'not_due' END,
          CASE WHEN kind='late' THEN now() END
          FROM public.late_payments WHERE id=v_id;
    END IF;
    INSERT INTO public.late_payment_events (late_payment_id, role, from_state, to_state, reason)
    VALUES (v_id, 'system', NULL, 'open', v_reason);
    IF pay.status = 'pending' THEN
      UPDATE public.payments SET status = 'success', paid_at = now(), gateway_status = COALESCE(p_gateway_status, 'success')
       WHERE id = pay.id AND status = 'pending';
      RETURN jsonb_build_object('outcome', 'paid', 'internal_review_id', v_id);
    END IF;
    RETURN jsonb_build_object('outcome', v_today, 'internal_review_id', v_id);
  END IF;

  -- P3, P4.
  IF pay.status = 'refunded' THEN RETURN jsonb_build_object('outcome', 'already_resolved'); END IF;
  IF pay.status = 'success' THEN RETURN jsonb_build_object('outcome', 'already_paid'); END IF;
  -- P5: already recorded: the same record is returned.
  IF rec.id IS NOT NULL THEN
    RETURN jsonb_build_object('outcome', 'already_recorded', 'record_id', rec.id, 'kind', rec.kind);
  END IF;

  -- Another payment that has won this order (P7, P8).
  SELECT w.id, w.gateway INTO v_winner FROM public.payments w
   WHERE w.id <> pay.id
     AND (w.status = 'success'
          OR (w.status::text = 'refunded' AND EXISTS (SELECT 1 FROM public.order_stock_applications m
                WHERE m.order_id = ord.id AND m.payment_id = w.id AND m.reservation_class = 'committed'))
          OR (w.gateway = 'direct' AND ord.status = 'paid_pending_approval'))
     AND (w.order_id = ord.id OR w.metadata->>'order_id' = ord.id::text
          OR EXISTS (SELECT 1 FROM public.order_stock_applications m
                      WHERE m.order_id = ord.id AND m.payment_id = w.id AND m.reservation_class = 'committed'))
   ORDER BY (w.gateway = 'direct') DESC, w.id
   LIMIT 1;

  IF ord.status = 'cancelled' THEN
    -- P6: wins over everything below, balance payments included.
    v_kind := 'late'; v_reason := 'order_closed';
  ELSIF v_winner.id IS NOT NULL AND COALESCE(ord.balance_amount, 0) > 0 AND ord.balance_paid_at IS NULL
        AND pay.amount = ord.balance_amount THEN
    -- P7: a balance payment on a live order keeps today's result while pending; closed -> payment review.
    IF pay.status = 'pending' THEN v_kind := NULL; ELSE v_kind := 'payment_review'; v_reason := 'balance_closed'; END IF;
  ELSIF v_winner.id IS NOT NULL THEN
    -- P8 (Q6 = A): already paid by transfer or online.
    v_kind := 'late'; v_reason := CASE WHEN v_winner.gateway = 'direct' THEN 'paid_by_transfer' ELSE 'paid_online' END;
  ELSIF pay.status = 'pending' THEN
    -- P9: today's behaviour.
    v_kind := NULL;
  ELSIF ord.status = 'pending' AND EXISTS (SELECT 1 FROM public.order_stock_applications m WHERE m.order_id = ord.id) THEN
    -- P10: declined, then paid (Q5 open): payment review until answered.
    v_kind := 'payment_review'; v_reason := 'held_marker_closed';
  ELSIF ord.status = 'pending' THEN
    -- P11.
    v_kind := 'payment_review'; v_reason := 'pending_order_closed';
  ELSE
    -- P12: draft, or confirmed and later with no winner.
    v_kind := 'payment_review'; v_reason := 'order_moved_closed';
  END IF;

  IF v_kind IS NULL THEN
    -- Today's statement (authority.ts Stage 1), unchanged.
    UPDATE public.payments SET status = 'success', paid_at = now(), gateway_status = COALESCE(p_gateway_status, 'success')
     WHERE id = pay.id AND status = 'pending';
    RETURN jsonb_build_object('outcome', 'paid');
  END IF;

  -- Close the payment (S5: it stays failed until refunded) and write the record.
  IF pay.status = 'pending' THEN
    UPDATE public.payments SET status = 'failed', gateway_status = 'late_payment_recorded' WHERE id = pay.id AND status = 'pending';
  END IF;
  -- DVA Stage 1: both sender-identity source gates are off.
  SELECT t.id INTO v_dva_transfer FROM public.virtual_account_transfers t
   WHERE t.applied_payment_id=pay.id AND t.business_id=pay.business_id
   ORDER BY t.paid_at DESC, t.id DESC LIMIT 1;
  IF pay.metadata->'dva'='true'::jsonb AND v_dva_transfer IS NULL THEN
    RAISE EXCEPTION 'dva_transfer_link_missing' USING ERRCODE='23514';
  ELSIF pay.metadata->'dva' IS DISTINCT FROM 'true'::jsonb AND v_dva_transfer IS NOT NULL THEN
    RAISE EXCEPTION 'dva_marker_mismatch' USING ERRCODE='23514';
  END IF;
  v_dva_route := CASE WHEN v_dva_transfer IS NULL THEN 'l4' ELSE 'dva' END;
  INSERT INTO public.late_payments (payment_id, business_id, order_id, kind, reason, custody, custody_evidence, provider,
    provider_transaction_id, amount, currency, provider_fee, waaiio_share_taken, detected_via, dva_transfer_id, customer_notice_route)
  VALUES (pay.id, pay.business_id, ord.id, v_kind, v_reason, p_custody, COALESCE(p_custody_evidence, '{}'::jsonb),
    pay.gateway, p_provider_transaction_id, pay.amount, pay.currency, p_provider_fee, p_waaiio_share_taken, p_detected_via, v_dva_transfer, v_dva_route)
  RETURNING id INTO v_id;
  IF v_dva_transfer IS NOT NULL THEN
    INSERT INTO public.dva_late_notices (late_payment_id, w11a_due_at, w11a_outcome, w22b_due_at)
      SELECT id, CASE WHEN kind='late' AND customer_notice_route='dva' THEN now() END,
        CASE WHEN kind<>'late' OR customer_notice_route<>'dva' THEN 'not_due' END,
        CASE WHEN kind='late' THEN now() END
        FROM public.late_payments WHERE id=v_id;
  END IF;
  INSERT INTO public.late_payment_events (late_payment_id, role, from_state, to_state, reason)
  VALUES (v_id, 'system', NULL, 'open', v_reason);
  RETURN jsonb_build_object('outcome', v_kind, 'record_id', v_id, 'reason', v_reason);
END
$function$;

CREATE OR REPLACE FUNCTION private.record_order_payment_stage2(p_payment_id uuid, p_claim_token uuid, p_stock_reason text, p_custody text, p_custody_evidence jsonb, p_provider_transaction_id text, p_provider_fee numeric)
 RETURNS jsonb
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO ''
AS $function$
-- M607: the stock step did not apply this payment. Lock the order, then the payment;
-- late (S15a) only when nothing of a sale exists; otherwise an internal review (S15c).
DECLARE
  v_dva_transfer uuid;
  v_dva_route text;
  pay record; ord record; rec record; v_winner record;
  v_order uuid; v_meta_text text; v_meta uuid; v_col uuid; v_attempt integer := 0;
  v_reason text; v_sale boolean; v_id uuid;
BEGIN
  IF p_payment_id IS NULL OR p_claim_token IS NULL OR p_stock_reason IS NULL THEN
    RAISE EXCEPTION 'stage2_invalid' USING ERRCODE = '22023';
  END IF;
  IF p_custody IS NULL OR p_custody NOT IN ('merchant_own', 'merchant_split', 'waaiio_held', 'unknown') THEN
    RAISE EXCEPTION 'stage2_invalid_custody' USING ERRCODE = '22023';
  END IF;

  LOOP
    v_attempt := v_attempt + 1;
    SELECT x.id, x.order_id, x.metadata, x.gateway INTO pay FROM public.payments x WHERE x.id = p_payment_id;
    IF NOT FOUND THEN RAISE EXCEPTION 'stage2_payment_not_found' USING ERRCODE = 'P0002'; END IF;
    v_col := pay.order_id;
    v_meta_text := pay.metadata->>'order_id';
    v_meta := CASE WHEN v_meta_text ~* '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$' THEN v_meta_text::uuid END;
    v_order := COALESCE(v_col, v_meta);
    IF v_order IS NULL OR pay.gateway = 'direct' THEN
      RETURN jsonb_build_object('outcome', 'not_handled');
    END IF;
    -- Lock order, then payment (S8), then check the link again.
    SELECT o.id, o.business_id, o.status::text AS status INTO ord
      FROM public.orders o WHERE o.id = v_order FOR UPDATE;
    SELECT x.id, x.business_id, x.order_id, x.metadata, x.gateway, x.status::text AS status, x.amount, x.currency,
           x.tax_allocation, x.finalization_completed_at, x.finalization_claim_token
      INTO pay FROM public.payments x WHERE x.id = p_payment_id FOR UPDATE;
    IF pay.order_id IS NOT DISTINCT FROM v_col AND (pay.metadata->>'order_id') IS NOT DISTINCT FROM v_meta_text THEN
      EXIT;
    END IF;
    IF v_attempt >= 3 THEN RAISE EXCEPTION 'stage2_link_changed' USING ERRCODE = '40001'; END IF;
  END LOOP;

  SELECT r.id, r.kind INTO rec FROM public.late_payments r WHERE r.payment_id = pay.id;
  IF rec.id IS NOT NULL THEN
    RETURN jsonb_build_object('outcome', 'already_recorded', 'record_id', rec.id, 'kind', rec.kind);
  END IF;
  -- Only the worker that holds the current claim may decide; another worker writes nothing.
  IF pay.finalization_completed_at IS NOT NULL OR pay.finalization_claim_token IS DISTINCT FROM p_claim_token THEN
    RETURN jsonb_build_object('outcome', 'claim_not_held');
  END IF;

  -- Anything of a sale already written for this payment makes it a real sale (S15c).
  v_sale := EXISTS (SELECT 1 FROM public.platform_fees f WHERE f.payment_id = pay.id)
    OR EXISTS (SELECT 1 FROM public.order_stock_applications m WHERE m.payment_id = pay.id AND m.reservation_class = 'committed')
    OR EXISTS (SELECT 1 FROM public.order_spend_applications s WHERE s.payment_id = pay.id)
    OR EXISTS (SELECT 1 FROM public.refunds r WHERE r.payment_id = pay.id);

  IF pay.tax_allocation IS NOT NULL THEN
    v_reason := 'stage2_taxed';
  ELSIF v_sale THEN
    v_reason := 'stage2_real_sale';
  ELSIF pay.status <> 'success' OR ord.id IS NULL OR pay.business_id <> ord.business_id
        OR p_stock_reason NOT IN ('order_cancelled', 'payment_conflict', 'payment_link_conflict') THEN
    v_reason := 'stage2_refused';
  ELSIF ord.status = 'cancelled' THEN
    v_reason := 'order_closed';
  ELSE
    -- Another payment that has won this order (same rule as Stage 1, P8; Q6 = A).
    SELECT w.id, w.gateway INTO v_winner FROM public.payments w
     WHERE w.id <> pay.id
       AND (w.status = 'success'
            OR (w.status::text = 'refunded' AND EXISTS (SELECT 1 FROM public.order_stock_applications m
                  WHERE m.order_id = ord.id AND m.payment_id = w.id AND m.reservation_class = 'committed'))
            OR (w.gateway = 'direct' AND ord.status = 'paid_pending_approval'))
       AND (w.order_id = ord.id OR w.metadata->>'order_id' = ord.id::text
            OR EXISTS (SELECT 1 FROM public.order_stock_applications m
                        WHERE m.order_id = ord.id AND m.payment_id = w.id AND m.reservation_class = 'committed'))
     ORDER BY (w.gateway = 'direct') DESC, w.id
     LIMIT 1;
    v_reason := CASE WHEN v_winner.id IS NULL THEN 'stage2_refused'
                     WHEN v_winner.gateway = 'direct' THEN 'paid_by_transfer' ELSE 'paid_online' END;
  END IF;

  IF v_reason IN ('order_closed', 'paid_by_transfer', 'paid_online') THEN
    -- S15a: close the payment and the claim, then write the record.
    UPDATE public.payments
       SET status = 'failed', gateway_status = 'late_payment_recorded',
           finalization_processing_at = NULL, finalization_claim_token = NULL
     WHERE id = pay.id AND status = 'success';
    -- DVA Stage 1: both sender-identity source gates are off.
    SELECT t.id INTO v_dva_transfer FROM public.virtual_account_transfers t
     WHERE t.applied_payment_id=pay.id AND t.business_id=pay.business_id
     ORDER BY t.paid_at DESC, t.id DESC LIMIT 1;
    IF pay.metadata->'dva'='true'::jsonb AND v_dva_transfer IS NULL THEN
      RAISE EXCEPTION 'dva_transfer_link_missing' USING ERRCODE='23514';
    ELSIF pay.metadata->'dva' IS DISTINCT FROM 'true'::jsonb AND v_dva_transfer IS NOT NULL THEN
      RAISE EXCEPTION 'dva_marker_mismatch' USING ERRCODE='23514';
    END IF;
    v_dva_route := CASE WHEN v_dva_transfer IS NULL THEN 'l4' ELSE 'dva' END;
    INSERT INTO public.late_payments (payment_id, business_id, order_id, kind, reason, custody, custody_evidence, provider,
      provider_transaction_id, amount, currency, provider_fee, waaiio_share_taken, detected_via, dva_transfer_id, customer_notice_route)
    VALUES (pay.id, pay.business_id, ord.id, 'late', v_reason, p_custody, COALESCE(p_custody_evidence, '{}'::jsonb),
      pay.gateway, p_provider_transaction_id, pay.amount, pay.currency, p_provider_fee, NULL, 'stage2', v_dva_transfer, v_dva_route)
    RETURNING id INTO v_id;
    IF v_dva_transfer IS NOT NULL THEN
      INSERT INTO public.dva_late_notices (late_payment_id, w11a_due_at, w11a_outcome, w22b_due_at)
        SELECT id, CASE WHEN kind='late' AND customer_notice_route='dva' THEN now() END,
          CASE WHEN kind<>'late' OR customer_notice_route<>'dva' THEN 'not_due' END,
          CASE WHEN kind='late' THEN now() END
          FROM public.late_payments WHERE id=v_id;
    END IF;
    INSERT INTO public.late_payment_events (late_payment_id, role, from_state, to_state, reason)
    VALUES (v_id, 'system', NULL, 'open', v_reason);
    RETURN jsonb_build_object('outcome', 'late', 'record_id', v_id, 'reason', v_reason);
  END IF;

  -- S15c: an internal review; the payment and its claim are left as they are.
  -- DVA Stage 1: both sender-identity source gates are off.
  SELECT t.id INTO v_dva_transfer FROM public.virtual_account_transfers t
   WHERE t.applied_payment_id=pay.id AND t.business_id=pay.business_id
   ORDER BY t.paid_at DESC, t.id DESC LIMIT 1;
  IF pay.metadata->'dva'='true'::jsonb AND v_dva_transfer IS NULL THEN
    RAISE EXCEPTION 'dva_transfer_link_missing' USING ERRCODE='23514';
  ELSIF pay.metadata->'dva' IS DISTINCT FROM 'true'::jsonb AND v_dva_transfer IS NOT NULL THEN
    RAISE EXCEPTION 'dva_marker_mismatch' USING ERRCODE='23514';
  END IF;
  v_dva_route := CASE WHEN v_dva_transfer IS NULL THEN 'l4' ELSE 'dva' END;
  INSERT INTO public.late_payments (payment_id, business_id, order_id, kind, reason, custody, custody_evidence, provider,
    provider_transaction_id, amount, currency, provider_fee, waaiio_share_taken, detected_via, dva_transfer_id, customer_notice_route)
  VALUES (pay.id, pay.business_id, ord.id, 'internal_review', v_reason, p_custody, COALESCE(p_custody_evidence, '{}'::jsonb),
    pay.gateway, p_provider_transaction_id, pay.amount, pay.currency, p_provider_fee, NULL, 'stage2', v_dva_transfer, v_dva_route)
  RETURNING id INTO v_id;
  IF v_dva_transfer IS NOT NULL THEN
    INSERT INTO public.dva_late_notices (late_payment_id, w11a_due_at, w11a_outcome, w22b_due_at)
      SELECT id, CASE WHEN kind='late' AND customer_notice_route='dva' THEN now() END,
        CASE WHEN kind<>'late' OR customer_notice_route<>'dva' THEN 'not_due' END,
        CASE WHEN kind='late' THEN now() END
        FROM public.late_payments WHERE id=v_id;
  END IF;
  INSERT INTO public.late_payment_events (late_payment_id, role, from_state, to_state, reason)
  VALUES (v_id, 'system', NULL, 'open', v_reason);
  RETURN jsonb_build_object('outcome', 'internal_review', 'record_id', v_id, 'reason', v_reason);
END
$function$;

DO $dva_late_verify$
DECLARE r record;
BEGIN
  FOR r IN SELECT * FROM (VALUES
    ('private.late_payment_claim_customer_notice(uuid)', '170e80baa4f72e80e4f5454d7676672d', 'f30f890466cce99fd4388da5d8c06f74', '{postgres=X/postgres,service_role=X/postgres}'),
    ('private.late_payment_claim_notice(uuid,text)', 'bda9b98f44738489a83299c92bf05f0c', '6397b1c438f438d266dd1dc222cf8c1c', '{postgres=X/postgres,service_role=X/postgres}'),
    ('private.late_payment_record_guard_601()', 'dbeacbf20f889f837e596ee9f7163b5b', 'a8a3edbbc9be24d27acc0b6700fea707', '{postgres=X/postgres}'),
    ('private.record_order_payment_stage1(uuid,text,text,jsonb,text,numeric,numeric,text)', '933160c38576146896f2f870680f417b', 'ef995113a6172d5c3dbcee708c6cbac7', '{postgres=X/postgres,service_role=X/postgres}'),
    ('private.record_order_payment_stage2(uuid,uuid,text,text,jsonb,text,numeric)', '3f3df13f9a7d76c16807d53a46fa7f85', '5017eaa5204bee4ac362fae302adc89b', '{postgres=X/postgres,service_role=X/postgres}')
  ) AS v(signature, predecessor_md5, replacement_md5, acl)
  LOOP
    IF md5(pg_get_functiondef(r.signature::regprocedure)) IS DISTINCT FROM r.replacement_md5
      OR NOT EXISTS(SELECT 1 FROM pg_proc WHERE oid=r.signature::regprocedure
        AND proowner='postgres'::regrole
        AND proconfig=ARRAY['search_path=""']
        AND prosecdef=(r.signature<>'private.late_payment_record_guard_601()')
        AND proacl::text=r.acl)
    THEN RAISE EXCEPTION 'M660 late-payment successor drift or ACLs: %',r.signature; END IF;
  END LOOP;
  IF NOT EXISTS (SELECT 1 FROM pg_trigger WHERE tgrelid='public.late_payments'::regclass
       AND tgname='late_payment_record_guard_601' AND tgenabled='O'
       AND tgfoid='private.late_payment_record_guard_601()'::regprocedure)
    OR has_column_privilege('authenticated','public.late_payments','dva_transfer_id','SELECT')
    OR has_column_privilege('authenticated','public.late_payments','customer_notice_route','SELECT')
    OR has_table_privilege('authenticated','public.dva_late_notices','SELECT')
    OR has_table_privilege('anon','public.dva_late_notices','SELECT')
    OR NOT has_table_privilege('service_role','public.dva_late_notices','SELECT')
    OR has_table_privilege('service_role','public.dva_late_notices','INSERT,UPDATE,DELETE')
    OR NOT EXISTS(SELECT 1 FROM pg_class WHERE oid='public.dva_late_notices'::regclass AND relrowsecurity)
  THEN RAISE EXCEPTION 'M660 late-payment notice boundary'; END IF;
END;
$dva_late_verify$;

-- Stage 2 may refuse a stock application after an exact applied transfer. The
-- existing M607 late authority owns the payment transition; DVA links and review
-- evidence are coupled to its result in this one transaction.
CREATE FUNCTION public.svc_dva_record_stage2_late(p_payment_id uuid,p_claim_token uuid,p_stock_reason text)
RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path = '' AS $$
DECLARE
  admission jsonb;
  evidence jsonb;
  outcome jsonb;
  v_transfer_id uuid;
  late_id uuid;
  result_kind text;
  reason text;
BEGIN
  admission := public.svc_dva_validate_finalization_claim(p_payment_id,p_claim_token);
  IF NOT COALESCE((admission->>'allowed')::boolean,false) THEN
    RETURN jsonb_build_object('outcome','claim_not_held');
  END IF;
  evidence := admission->'custody_evidence';
  v_transfer_id := (evidence->>'transfer_id')::uuid;
  outcome := private.record_order_payment_stage2(p_payment_id,p_claim_token,p_stock_reason,
    'waaiio_held',evidence,admission->>'provider_transaction_id',(admission->'payment'->>'gateway_fee')::numeric);
  IF outcome->>'outcome' IN ('late','internal_review','already_recorded') THEN
    late_id := (outcome->>'record_id')::uuid;
    SELECT l.kind,l.reason INTO result_kind,reason FROM public.late_payments l
      WHERE l.id=late_id AND l.payment_id=p_payment_id AND l.dva_transfer_id=v_transfer_id;
    IF NOT FOUND THEN RAISE EXCEPTION 'DVA Stage 2 late link missing'; END IF;
    IF result_kind='late' THEN
      UPDATE public.virtual_account_transfers SET state='late',late_payment_id=late_id,
        applied_amount_kobo=0,applied_fee_kobo=0,decision_reason=reason
        WHERE id=v_transfer_id AND state='applied';
    ELSIF result_kind='internal_review' THEN
      UPDATE public.virtual_account_transfers SET state='review',late_payment_id=late_id,
        review_reason='stage2_refused',decision_reason='stage2_refused'
        WHERE id=v_transfer_id AND state='applied';
      INSERT INTO private.dva_w30_659(transfer_id,reason) VALUES(v_transfer_id,'stage2_refused') ON CONFLICT DO NOTHING;
    ELSE
      RAISE EXCEPTION 'DVA Stage 2 unexpected late kind';
    END IF;
    INSERT INTO private.dva_apply_events_659(transfer_id,reason,state,order_id,payment_id)
      SELECT t.id,CASE WHEN result_kind='late' THEN 'stage2_late' ELSE 'stage2_refused' END,t.state,t.matched_order_id,t.applied_payment_id
      FROM public.virtual_account_transfers t WHERE t.id=v_transfer_id ON CONFLICT DO NOTHING;
  END IF;
  RETURN outcome;
END;
$$;
ALTER FUNCTION public.svc_dva_record_stage2_late(uuid,uuid,text) OWNER TO postgres;
REVOKE ALL ON FUNCTION public.svc_dva_record_stage2_late(uuid,uuid,text) FROM PUBLIC,anon,authenticated,service_role;
GRANT EXECUTE ON FUNCTION public.svc_dva_record_stage2_late(uuid,uuid,text) TO service_role;

-- A failed M607 call is rolled back first. Record the durable review in a new
-- transaction only while this worker holds the exact claim and the funds remain applied.
CREATE FUNCTION public.svc_dva_review_stage2_failure(p_payment_id uuid,p_claim_token uuid)
RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path = '' AS $$
DECLARE admission jsonb; v_transfer_id uuid;
BEGIN
  admission := public.svc_dva_validate_finalization_claim(p_payment_id,p_claim_token);
  IF NOT COALESCE((admission->>'allowed')::boolean,false) THEN
    RETURN jsonb_build_object('status','not_admitted');
  END IF;
  v_transfer_id := (admission->'custody_evidence'->>'transfer_id')::uuid;
  UPDATE public.virtual_account_transfers SET state='review',review_reason='stage2_refused',decision_reason='stage2_refused'
    WHERE id=v_transfer_id AND state='applied';
  IF NOT FOUND THEN RETURN jsonb_build_object('status','not_admitted'); END IF;
  INSERT INTO private.dva_w30_659(transfer_id,reason) VALUES(v_transfer_id,'stage2_refused') ON CONFLICT DO NOTHING;
  INSERT INTO private.dva_apply_events_659(transfer_id,reason,state,order_id,payment_id)
    SELECT t.id,'stage2_refused',t.state,t.matched_order_id,t.applied_payment_id FROM public.virtual_account_transfers t
    WHERE t.id=v_transfer_id ON CONFLICT DO NOTHING;
  RETURN jsonb_build_object('status','review');
END;
$$;
ALTER FUNCTION public.svc_dva_review_stage2_failure(uuid,uuid) OWNER TO postgres;
REVOKE ALL ON FUNCTION public.svc_dva_review_stage2_failure(uuid,uuid) FROM PUBLIC,anon,authenticated,service_role;
GRANT EXECUTE ON FUNCTION public.svc_dva_review_stage2_failure(uuid,uuid) TO service_role;

-- Completion is fenced by the exact M362 claim and a durable application or
-- review disposition. Receipt insertion alone never acknowledges the provider.
CREATE FUNCTION public.svc_dva_complete_receipt_claim(p_transfer_id uuid,p_event_id text,p_claim_token uuid)
RETURNS boolean LANGUAGE plpgsql SECURITY DEFINER SET search_path = '' AS $$
DECLARE claim public.processed_webhook_events%ROWTYPE; t public.virtual_account_transfers%ROWTYPE;
BEGIN
  SELECT * INTO claim FROM public.processed_webhook_events WHERE event_id=p_event_id FOR UPDATE;
  IF NOT FOUND OR claim.gateway IS DISTINCT FROM 'paystack' OR claim.event_type IS DISTINCT FROM 'charge.success'
    OR claim.status IS DISTINCT FROM 'processing' OR claim.claim_token IS DISTINCT FROM p_claim_token OR p_claim_token IS NULL THEN RETURN false; END IF;
  SELECT * INTO t FROM public.virtual_account_transfers WHERE id=p_transfer_id FOR UPDATE;
  IF NOT FOUND OR t.webhook_event_id IS DISTINCT FROM p_event_id OR t.state='received' THEN RETURN false; END IF;
  IF t.state IN ('internal_review','review') AND NOT EXISTS(SELECT 1 FROM private.dva_w30_659 w WHERE w.transfer_id=t.id) THEN RETURN false; END IF;
  RETURN public.complete_webhook_event(p_event_id,p_claim_token);
END;
$$;
ALTER FUNCTION public.svc_dva_complete_receipt_claim(uuid,text,uuid) OWNER TO postgres;
REVOKE ALL ON FUNCTION public.svc_dva_complete_receipt_claim(uuid,text,uuid) FROM PUBLIC,anon,authenticated,service_role;
GRANT EXECUTE ON FUNCTION public.svc_dva_complete_receipt_claim(uuid,text,uuid) TO service_role;

-- Scoped recovery selectors expose opaque IDs and the event key only. Pending
-- jobs continue for the configured historical provider even when new entry is off.
CREATE FUNCTION public.svc_dva_list_recovery(p_domain text,p_integration_id bigint,p_limit integer DEFAULT 50)
RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path = '' AS $$
DECLARE receipts jsonb; payments jsonb; lim integer;
BEGIN
  IF p_domain IS NULL OR p_domain NOT IN ('test','live') OR p_integration_id IS NULL OR p_integration_id<=0
    OR p_limit IS NULL OR p_limit NOT BETWEEN 1 AND 100 THEN RAISE EXCEPTION 'invalid DVA recovery scope'; END IF;
  lim:=p_limit;
  SELECT COALESCE(jsonb_agg(x),'[]'::jsonb) INTO receipts FROM (
    SELECT t.id AS transfer_id,t.webhook_event_id AS event_id FROM public.virtual_account_transfers t
      JOIN public.processed_webhook_events e ON e.event_id=t.webhook_event_id
      WHERE t.provider_domain=p_domain AND t.provider_integration_id=p_integration_id AND e.gateway='paystack'
        AND e.event_type='charge.success' AND e.status<>'completed' AND t.received_at<=now()-interval '10 minutes'
      ORDER BY t.received_at,t.id LIMIT lim
  ) x;
  SELECT COALESCE(jsonb_agg(x),'[]'::jsonb) INTO payments FROM (
    SELECT p.id AS payment_id FROM public.virtual_account_transfers t JOIN public.payments p ON p.id=t.applied_payment_id
      WHERE t.provider_domain=p_domain AND t.provider_integration_id=p_integration_id AND t.state='applied'
        AND p.metadata->'dva'='true'::jsonb AND p.status='success'
        AND (p.finalization_completed_at IS NULL OR p.confirmation_sent_at IS NULL AND p.confirmation_terminal_reason IS NULL)
        AND (p.finalization_processing_at IS NULL OR p.finalization_processing_at<=now()-interval '5 minutes')
        AND NOT EXISTS(SELECT 1 FROM public.late_payments l WHERE l.payment_id=p.id)
      ORDER BY t.received_at,t.id LIMIT lim
  ) x;
  RETURN jsonb_build_object('receipts',receipts,'payments',payments);
END;
$$;
ALTER FUNCTION public.svc_dva_list_recovery(text,bigint,integer) OWNER TO postgres;
REVOKE ALL ON FUNCTION public.svc_dva_list_recovery(text,bigint,integer) FROM PUBLIC,anon,authenticated,service_role;
GRANT EXECUTE ON FUNCTION public.svc_dva_list_recovery(text,bigint,integer) TO service_role;

-- Customer-facing I've-paid recovery is strictly scoped to the actual order,
-- customer and shop. A finalized sale retains its existing confirmation path.
CREATE FUNCTION public.svc_dva_ive_paid(p_order_id uuid,p_business_id uuid,p_customer_id uuid)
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
ALTER FUNCTION public.svc_dva_ive_paid(uuid,uuid,uuid) OWNER TO postgres;
REVOKE ALL ON FUNCTION public.svc_dva_ive_paid(uuid,uuid,uuid) FROM PUBLIC,anon,authenticated,service_role;
GRANT EXECUTE ON FUNCTION public.svc_dva_ive_paid(uuid,uuid,uuid) TO service_role;

-- Drift and authority checks against the reviewed baseline definitions.
DO $claim_guards$
BEGIN
  IF md5(pg_get_functiondef('public.claim_payment_finalization(uuid)'::regprocedure)) IS DISTINCT FROM '6e64d658c5739dbb038a532e71fc922f'
    OR md5(pg_get_functiondef('public.claim_payment_finalization_with_verified_fee(uuid,text,text,numeric,text,boolean,numeric)'::regprocedure)) IS DISTINCT FROM '36756ca034faa9e6e5294bd2a266730f' THEN
    RAISE EXCEPTION 'M660 fee authority source drift';
  END IF;
END;
$claim_guards$;

CREATE OR REPLACE FUNCTION public.claim_payment_finalization(p_payment_id uuid)
 RETURNS jsonb
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public', 'extensions'
AS $function$
DECLARE
  v_payment public.payments%ROWTYPE;
  v_token uuid;
  dva_evidence jsonb;
BEGIN
  IF EXISTS (SELECT 1 FROM public.payments WHERE id=p_payment_id AND metadata->'dva'='true'::jsonb) THEN
    dva_evidence := private.dva_locked_finalization_660(p_payment_id);
    IF NOT COALESCE((dva_evidence->>'allowed')::boolean,false)
      OR dva_evidence->>'sealed_at' IS NULL
      OR (dva_evidence->>'verified_fee')::numeric IS DISTINCT FROM (dva_evidence->>'fee')::numeric
      OR (dva_evidence->>'fee_snapshot')::numeric IS DISTINCT FROM (dva_evidence->>'fee')::numeric
      OR (dva_evidence->>'gateway_fee')::numeric IS DISTINCT FROM (dva_evidence->>'fee')::numeric THEN
      RETURN jsonb_build_object('claimed',false,'reason','dva_managed');
    END IF;
  END IF;
  SELECT * INTO v_payment FROM public.payments WHERE id = p_payment_id FOR UPDATE;
  IF NOT FOUND THEN RETURN jsonb_build_object('claimed', false, 'reason', 'not_found'); END IF;
  IF v_payment.status != 'success' THEN RETURN jsonb_build_object('claimed', false, 'reason', 'not_successful'); END IF;
  IF v_payment.finalization_completed_at IS NOT NULL THEN
    RETURN jsonb_build_object('claimed', false, 'already_completed', true, 'reason', 'already_finalized');
  END IF;
  IF v_payment.finalization_processing_at IS NOT NULL
     AND v_payment.finalization_processing_at > now() - interval '5 minutes' THEN
    RETURN jsonb_build_object('claimed', false, 'reason', 'processing_in_progress');
  END IF;
  v_token := gen_random_uuid();
  UPDATE public.payments SET finalization_processing_at = now(), finalization_claim_token = v_token,
    gateway_fee_claim_snapshot = COALESCE(gateway_fee_claim_snapshot, gateway_fee),
    gateway_fee_claim_sealed_at = COALESCE(gateway_fee_claim_sealed_at, now())
  WHERE id = p_payment_id RETURNING * INTO v_payment;
  IF v_payment.gateway_fee_claim_snapshot IS DISTINCT FROM v_payment.gateway_fee
     OR v_payment.gateway_fee_claim_sealed_at IS NULL
     OR v_payment.finalization_claim_token IS DISTINCT FROM v_token THEN
    RAISE EXCEPTION 'fee claim postcondition failed';
  END IF;
  RETURN jsonb_build_object(
    'claimed', true, 'claim_token', v_token,
    'payment_id', v_payment.id, 'amount', v_payment.amount,
    'booking_id', v_payment.booking_id, 'invoice_id', v_payment.invoice_id,
    'campaign_id', v_payment.campaign_id, 'reservation_id', v_payment.reservation_id,
    'order_id', v_payment.order_id, 'gateway_fee', v_payment.gateway_fee
  );
END;
$function$;

CREATE OR REPLACE FUNCTION public.claim_payment_finalization_with_verified_fee(p_payment_id uuid, p_provider text, p_reference text, p_amount numeric, p_currency text, p_fee_supplied boolean, p_gateway_fee numeric)
 RETURNS jsonb
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public', 'extensions'
AS $function$
DECLARE
  v_payment public.payments%ROWTYPE;
  v_token uuid;
BEGIN
  IF p_fee_supplied IS NULL OR p_provider IS DISTINCT FROM 'paystack'
     OR (NOT p_fee_supplied AND p_gateway_fee IS NOT NULL)
     OR (p_fee_supplied AND (p_gateway_fee IS NULL OR p_gateway_fee::text IN ('NaN','Infinity','-Infinity')
         OR p_gateway_fee < 0 OR p_gateway_fee > 2147483647 OR round(p_gateway_fee, 2) <> p_gateway_fee)) THEN
    RETURN jsonb_build_object('claimed', false, 'reason', 'invalid_gateway_fee');
  END IF;
  SELECT * INTO v_payment FROM public.payments WHERE id = p_payment_id FOR UPDATE;
  IF NOT FOUND THEN RETURN jsonb_build_object('claimed', false, 'reason', 'not_found'); END IF;
  IF v_payment.metadata->'dva'='true'::jsonb THEN
    RETURN jsonb_build_object('claimed',false,'reason','dva_managed');
  END IF;
  IF v_payment.gateway IS DISTINCT FROM p_provider OR v_payment.gateway_reference IS DISTINCT FROM p_reference
     OR v_payment.amount IS DISTINCT FROM p_amount OR v_payment.currency IS DISTINCT FROM p_currency THEN
    RETURN jsonb_build_object('claimed', false, 'reason', 'payment_tuple_mismatch');
  END IF;
  IF v_payment.status != 'success' THEN RETURN jsonb_build_object('claimed', false, 'reason', 'not_successful'); END IF;

  -- Unknown historical provenance may recover without changing its numeric fee.
  -- Never convert an equal old scalar into a certified observation.
  IF v_payment.gateway_fee_contract_version IS NULL THEN
    IF p_fee_supplied AND p_gateway_fee IS DISTINCT FROM v_payment.gateway_fee::numeric THEN
      RETURN jsonb_build_object('claimed', false, 'reason', 'legacy_fee_reconciliation_required');
    END IF;
    RETURN public.claim_payment_finalization(p_payment_id);
  END IF;
  IF v_payment.gateway_fee_claim_sealed_at IS NOT NULL THEN
    IF p_fee_supplied AND v_payment.verified_gateway_fee IS NULL THEN
      RETURN jsonb_build_object('claimed', false, 'reason', 'fee_snapshot_sealed');
    END IF;
    IF p_fee_supplied AND p_gateway_fee IS DISTINCT FROM v_payment.verified_gateway_fee::numeric THEN
      RETURN jsonb_build_object('claimed', false, 'reason', 'fee_conflict');
    END IF;
    RETURN public.claim_payment_finalization(p_payment_id);
  END IF;
  -- Defensive handling of attempts predating the seal, without rewriting them.
  IF v_payment.finalization_processing_at IS NOT NULL OR v_payment.finalization_completed_at IS NOT NULL THEN
    IF p_fee_supplied AND p_gateway_fee IS DISTINCT FROM v_payment.gateway_fee::numeric THEN
      RETURN jsonb_build_object('claimed', false, 'reason', 'legacy_fee_reconciliation_required');
    END IF;
    RETURN public.claim_payment_finalization(p_payment_id);
  END IF;

  v_token := gen_random_uuid();
  UPDATE public.payments SET
    gateway_fee = CASE WHEN p_fee_supplied THEN p_gateway_fee::numeric ELSE gateway_fee END,
    verified_gateway_fee = CASE WHEN p_fee_supplied THEN p_gateway_fee::numeric ELSE NULL END,
    gateway_fee_claim_snapshot = CASE WHEN p_fee_supplied THEN p_gateway_fee::numeric ELSE gateway_fee END,
    gateway_fee_claim_sealed_at = now(),
    finalization_processing_at = now(), finalization_claim_token = v_token
  WHERE id = p_payment_id RETURNING * INTO v_payment;
  IF v_payment.gateway_fee_claim_sealed_at IS NULL
     OR v_payment.gateway_fee_claim_snapshot IS DISTINCT FROM v_payment.gateway_fee
     OR v_payment.verified_gateway_fee IS DISTINCT FROM (CASE WHEN p_fee_supplied THEN p_gateway_fee::numeric ELSE NULL END)
     OR v_payment.finalization_claim_token IS DISTINCT FROM v_token THEN
    RAISE EXCEPTION 'verified fee claim postcondition failed';
  END IF;
  RETURN jsonb_build_object(
    'claimed', true, 'claim_token', v_token,
    'payment_id', v_payment.id, 'amount', v_payment.amount,
    'booking_id', v_payment.booking_id, 'invoice_id', v_payment.invoice_id,
    'campaign_id', v_payment.campaign_id, 'reservation_id', v_payment.reservation_id,
    'order_id', v_payment.order_id, 'gateway_fee', v_payment.gateway_fee
  );
END;
$function$;

DO $claim_ACL$
DECLARE f regprocedure;
BEGIN
  FOREACH f IN ARRAY ARRAY['public.claim_payment_finalization(uuid)'::regprocedure,
    'public.claim_payment_finalization_with_verified_fee(uuid,text,text,numeric,text,boolean,numeric)'::regprocedure] LOOP
    IF has_function_privilege('anon',f,'EXECUTE') OR has_function_privilege('authenticated',f,'EXECUTE')
      OR NOT has_function_privilege('service_role',f,'EXECUTE') THEN
      RAISE EXCEPTION 'M660 generic fee claim ACL drift';
    END IF;
  END LOOP;
END;
$claim_ACL$;

COMMIT;
