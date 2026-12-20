-- M658: immutable first receipt for independently verified Stage 1 DVA credits.
-- Installation is inert. It does not create payments, apply funds, refund, or enable DVA.
BEGIN;
SET LOCAL lock_timeout = '5s';

DO $dependency$
BEGIN
  IF to_regclass('public.customer_virtual_accounts') IS NULL
    OR to_regclass('private.dva_rollout_657') IS NULL THEN
    RAISE EXCEPTION 'M658 requires M657';
  END IF;
  IF EXISTS (SELECT 1 FROM private.dva_rollout_657 WHERE singleton AND enabled) THEN
    RAISE EXCEPTION 'M658 requires inactive DVA rollout';
  END IF;
END
$dependency$;

-- Exact provider units, never amount coerced from a merchant/order or a float.
-- Unknown or mismatched numbers are held for platform review with no payment row.
CREATE TABLE public.virtual_account_transfers (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  account_id uuid REFERENCES public.customer_virtual_accounts(id) ON DELETE RESTRICT,
  business_id uuid REFERENCES public.businesses(id) ON DELETE RESTRICT,
  customer_id uuid REFERENCES public.profiles(id) ON DELETE RESTRICT,
  provider_domain text NOT NULL CHECK (provider_domain IN ('test','live')),
  provider_integration_id bigint NOT NULL CHECK (provider_integration_id > 0),
  paystack_transaction_id bigint NOT NULL CHECK (paystack_transaction_id > 0),
  provider_reference text NOT NULL CHECK (
    length(provider_reference) BETWEEN 1 AND 256 AND
    provider_reference = btrim(provider_reference) AND provider_reference !~ '[[:cntrl:]]'
  ),
  paystack_customer_code text NOT NULL CHECK (
    length(paystack_customer_code) BETWEEN 5 AND 80 AND paystack_customer_code ~ '^CUS_[a-zA-Z0-9]+$'
  ),
  receiver_fingerprint text NOT NULL CHECK (receiver_fingerprint ~ '^[a-f0-9]{64}$'),
  receiver_last4 text NOT NULL CHECK (receiver_last4 ~ '^[0-9]{4}$'),
  amount_kobo bigint NOT NULL CHECK (amount_kobo > 0 AND amount_kobo <= 9007199254740991),
  gateway_fee_kobo bigint NOT NULL CHECK (gateway_fee_kobo BETWEEN 0 AND amount_kobo),
  currency text NOT NULL DEFAULT 'NGN' CHECK (currency = 'NGN'),
  custody_route text NOT NULL DEFAULT 'platform' CHECK (custody_route = 'platform'),
  paid_at timestamptz NOT NULL CHECK (isfinite(paid_at)),
  received_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  webhook_event_id text NOT NULL UNIQUE,
  state text NOT NULL CHECK (state IN ('received','internal_review')),
  review_reason text CHECK (review_reason IN ('unknown_number','customer_mismatch','inactive_number','rollout_off','shop_ineligible')),
  UNIQUE (provider_domain, provider_integration_id, paystack_transaction_id),
  UNIQUE (provider_domain, provider_integration_id, provider_reference),
  CHECK ((account_id IS NULL) = (business_id IS NULL)),
  CHECK ((account_id IS NULL) = (customer_id IS NULL)),
  CHECK ((state = 'internal_review') = (review_reason IS NOT NULL)),
  CHECK (state <> 'received' OR account_id IS NOT NULL),
  CHECK ((review_reason IS NOT DISTINCT FROM 'unknown_number') = (account_id IS NULL))
);
CREATE INDEX dva_receipts_pending_658 ON public.virtual_account_transfers(received_at,id)
 WHERE state = 'received';
CREATE INDEX dva_receipts_business_658 ON public.virtual_account_transfers(business_id,received_at,id);
ALTER TABLE public.virtual_account_transfers OWNER TO postgres;
ALTER TABLE public.virtual_account_transfers ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON TABLE public.virtual_account_transfers FROM PUBLIC, anon, authenticated, service_role;

-- Only the webhook service, after independent provider verification, may call
-- this function with the current M362 claim token. The database fixes custody and
-- tenant from the durable number, not webhook metadata or current merchant settings.
CREATE FUNCTION public.svc_dva_record_verified_transfer(
  p_event_id text,
  p_claim_token uuid,
  p_provider_domain text,
  p_provider_integration_id bigint,
  p_transaction_id bigint,
  p_reference text,
  p_customer_code text,
  p_receiver_number text,
  p_amount_kobo bigint,
  p_fee_kobo bigint,
  p_paid_at timestamptz
) RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path = public, extensions AS $$
DECLARE
  claim public.processed_webhook_events%ROWTYPE;
  rollout private.dva_rollout_657%ROWTYPE;
  account public.customer_virtual_accounts%ROWTYPE;
  existing public.virtual_account_transfers%ROWTYPE;
  fingerprint text;
  next_state text := 'received';
  reason text;
  receipt_id uuid;
BEGIN
  IF p_provider_domain IS NULL OR p_provider_domain NOT IN ('test','live')
    OR p_provider_integration_id IS NULL OR p_provider_integration_id <= 0
    OR p_transaction_id IS NULL OR p_transaction_id <= 0
    OR p_event_id IS DISTINCT FROM format('paystack-dva-charge-%s-%s-%s',
        p_provider_domain,p_provider_integration_id,p_transaction_id)
    OR p_claim_token IS NULL
    OR p_reference IS NULL OR length(p_reference) NOT BETWEEN 1 AND 256
    OR p_reference <> btrim(p_reference) OR p_reference ~ '[[:cntrl:]]'
    OR p_customer_code IS NULL OR length(p_customer_code) NOT BETWEEN 5 AND 80
    OR p_customer_code !~ '^CUS_[a-zA-Z0-9]+$'
    OR p_receiver_number IS NULL OR p_receiver_number !~ '^[0-9]{10}$'
    OR p_amount_kobo IS NULL OR p_amount_kobo NOT BETWEEN 1 AND 9007199254740991
    OR p_fee_kobo IS NULL OR p_fee_kobo NOT BETWEEN 0 AND p_amount_kobo
    OR p_paid_at IS NULL OR NOT isfinite(p_paid_at) THEN
    RETURN jsonb_build_object('status','invalid_evidence');
  END IF;

  SELECT * INTO claim FROM public.processed_webhook_events
    WHERE event_id = p_event_id FOR UPDATE;
  IF NOT FOUND OR claim.gateway IS DISTINCT FROM 'paystack'
    OR claim.event_type IS DISTINCT FROM 'charge.success'
    OR claim.status IS DISTINCT FROM 'processing'
    OR claim.claim_token IS DISTINCT FROM p_claim_token THEN
    RETURN jsonb_build_object('status','claim_lost');
  END IF;

  -- Serializes intake with changes to the single Stage 1 provider authority.
  SELECT * INTO rollout FROM private.dva_rollout_657 WHERE singleton FOR UPDATE;
  IF NOT FOUND THEN RETURN jsonb_build_object('status','provider_unbound'); END IF;

  fingerprint := encode(extensions.digest(p_receiver_number,'sha256'),'hex');
  SELECT * INTO existing FROM public.virtual_account_transfers
    WHERE provider_domain = p_provider_domain AND provider_integration_id = p_provider_integration_id
      AND (paystack_transaction_id = p_transaction_id OR provider_reference = p_reference)
    ORDER BY id LIMIT 1 FOR UPDATE;
  IF FOUND THEN
    IF existing.paystack_transaction_id <> p_transaction_id
      OR existing.provider_reference <> p_reference
      OR existing.paystack_customer_code <> p_customer_code
      OR existing.receiver_fingerprint <> fingerprint
      OR existing.amount_kobo <> p_amount_kobo
      OR existing.gateway_fee_kobo <> p_fee_kobo
      OR existing.paid_at <> p_paid_at THEN
      RETURN jsonb_build_object('status','conflicting_evidence');
    END IF;
    RETURN jsonb_build_object('status','already_recorded','transfer_id',existing.id,'state',existing.state);
  END IF;
  -- Ordinary Paystack reference matches stay with existing payment processing.
  -- Recheck in the database to close the gap between API classification and receipt.
  IF EXISTS (SELECT 1 FROM public.payments
    WHERE gateway_reference = p_reference AND gateway = 'paystack') THEN
    RETURN jsonb_build_object('status','ordinary_reference');
  END IF;

  SELECT * INTO account FROM public.customer_virtual_accounts
    WHERE provider_domain = p_provider_domain AND provider_integration_id = p_provider_integration_id
      AND account_number = p_receiver_number FOR UPDATE;
  IF NOT FOUND THEN
    IF rollout.provider_domain IS DISTINCT FROM p_provider_domain
      OR rollout.provider_integration_id IS DISTINCT FROM p_provider_integration_id
      OR NOT rollout.provider_certified THEN
      RETURN jsonb_build_object('status','provider_unbound');
    END IF;
    next_state := 'internal_review'; reason := 'unknown_number';
  ELSIF account.paystack_customer_code IS DISTINCT FROM p_customer_code THEN
    next_state := 'internal_review'; reason := 'customer_mismatch';
  ELSIF account.status <> 'active' THEN
    next_state := 'internal_review'; reason := 'inactive_number';
  ELSIF NOT rollout.enabled OR NOT rollout.provider_certified
     OR rollout.provider_domain IS DISTINCT FROM p_provider_domain
     OR rollout.provider_integration_id IS DISTINCT FROM p_provider_integration_id THEN
    next_state := 'internal_review'; reason := 'rollout_off';
  ELSIF NOT COALESCE(private.dva_eligible_657(account.business_id,account.customer_id),false) THEN
    next_state := 'internal_review'; reason := 'shop_ineligible';
  END IF;

  INSERT INTO public.virtual_account_transfers(
    account_id,business_id,customer_id,provider_domain,provider_integration_id,
    paystack_transaction_id,provider_reference,paystack_customer_code,receiver_fingerprint,
    receiver_last4,amount_kobo,gateway_fee_kobo,paid_at,webhook_event_id,state,review_reason
  ) VALUES (
    account.id,account.business_id,account.customer_id,p_provider_domain,p_provider_integration_id,
    p_transaction_id,p_reference,p_customer_code,fingerprint,right(p_receiver_number,4),
    p_amount_kobo,p_fee_kobo,p_paid_at,p_event_id,next_state,reason
  ) RETURNING id INTO receipt_id;
  -- Commit this receipt separately; the subsequent locked apply/review worker
  -- must complete the claim only after it has persisted its own outcome.
  RETURN jsonb_build_object('status','recorded','transfer_id',receipt_id,'state',next_state);
END;
$$;
ALTER FUNCTION public.svc_dva_record_verified_transfer(text,uuid,text,bigint,bigint,text,text,text,bigint,bigint,timestamptz) OWNER TO postgres;
REVOKE ALL ON FUNCTION public.svc_dva_record_verified_transfer(text,uuid,text,bigint,bigint,text,text,text,bigint,bigint,timestamptz)
 FROM PUBLIC, anon, authenticated, service_role;
GRANT EXECUTE ON FUNCTION public.svc_dva_record_verified_transfer(text,uuid,text,bigint,bigint,text,text,text,bigint,bigint,timestamptz) TO service_role;

-- DB-001: the fingerprint uses pgcrypto; retain the required exact search path.
DO $receipt_config_verify$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_catalog.pg_proc
    WHERE oid = 'public.svc_dva_record_verified_transfer(text,uuid,text,bigint,bigint,text,text,text,bigint,bigint,timestamptz)'::regprocedure
      AND prosecdef AND proconfig = ARRAY['search_path=public, extensions']) THEN
    RAISE EXCEPTION 'M659 verified receipt search_path drift';
  END IF;
END $receipt_config_verify$;

COMMIT;
