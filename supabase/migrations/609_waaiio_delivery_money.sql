-- M609: Waaiio Delivery PR-3 — money: the delivery part of a payment, the goods-only fee base, the delivery ledger.
-- Requirements waaiio-delivery r3.1 §10b PR-3 (WD-M1, M3, M5, M6 with Q6 = A, M9, M10; NR1, NR2; AT-11, AT-11b,
-- AT-11c, AT-13, AT-13b, AT-16, AT-17).
--
-- Everything stays OFF: no Waaiio Delivery record (M604) exists unless the platform switch `waaiio_delivery_enabled`
-- is on, so no payment row can carry a delivery part and every new check below is a no-op for every live payment.
--
-- §1  payments.waaiio_delivery_amount (X1): the delivery part of the payment, in the unit of payments.amount
--     (naira), pinned at payment creation from the order's quote, never from the client. The same value is pinned in
--     fee_basis.waaiio_delivery_amount on fee-policy v1 rows (public.validate_fee_basis, M376, now allows that one
--     optional key). NULL on every other payment.
-- §2  The payment guard (BEFORE INSERT OR UPDATE on payments). A payment of an order that has a Waaiio Delivery
--     record must carry exactly the record's fee as its delivery part, pay goods + delivery exactly, run on
--     Waaiio's own Paystack in NGN with no split, own account or Connect (custody route B1, AT-11c), and the record
--     must not be paid yet (WD-M10). A delivery part on any other payment is refused. The pinned amount never
--     changes. Every insert path is covered: bot checkout, saved cards, pay links, any later caller.
-- §3  The quote binding (AFTER INSERT): the new payment uses the order's quote (M604 private.wdq_use_quote:
--     single use, not expired, not void, same shop and order, fee = the quote's fee). A second payment for the same
--     quote is refused at creation (WD-M10, AT-16).
-- §4  The delivery ledger (WD-M5): one row per paid Waaiio Delivery order, written at payment success by
--     private.wdm_record_collected, which also locks the delivery record (M604 WD-F15). Waaiio's money: never read
--     by any merchant balance, payout, fee invoice, reseller commission or Financials figure.
-- §5  The gateway fee split (WD-M6, Q6 = A, NR2): the provider's verified fee on the whole payment is split by
--     amounts, exactly: goods share = round(fee × goods / amount, 2), delivery share = fee − goods share. The goods
--     share is what the merchant's fee row records (platform_fees.gateway_fee); the delivery share is Waaiio's and
--     is kept in the ledger only.
--
-- DB-002: definer functions in private with search_path ''; helpers INVOKER; no app-role EXECUTE except
-- service_role through the public.svc_wdm_* wrappers (SECURITY INVOKER). DB-003: RLS on the new table, deny-all;
-- service_role SELECT only. DB-001/DB-006: no extension call.
-- ROLLBACK: docs/ops/609-waaiio-delivery-money-rollback.sql, as a reviewed migration. Revert the app first.
BEGIN;

-- Drift pins (review A-P3-1) for the two objects M609 replaces outside §6.1: the fee-basis check (M376) and the
-- step-up action list (M605). Each must be exactly the earlier text or already M609's, so a re-run changes nothing
-- and a changed install is refused, not overwritten.
DO $m609_pins$
DECLARE v_src text; v_def text;
BEGIN
  SELECT p.prosrc INTO v_src FROM pg_proc p WHERE p.oid = 'public.validate_fee_basis()'::regprocedure;
  IF v_src NOT LIKE '%M609 WD-M1%'
     AND (encode(sha256(convert_to(v_src, 'UTF8')), 'hex') IS DISTINCT FROM 'a4731840aba780942b86c251c855c7c8f90ac6e2c483cda4ea01d131d21df753'
          OR md5(pg_get_functiondef('public.validate_fee_basis()'::regprocedure)) IS DISTINCT FROM '971b9456236566d33e72489915170b27') THEN
    RAISE EXCEPTION 'M609: public.validate_fee_basis() source drift';
  END IF;
  SELECT md5(pg_get_constraintdef(c.oid)) INTO v_def FROM pg_constraint c
   WHERE c.conrelid = 'public.admin_step_up_authorizations'::regclass AND c.conname = 'admin_step_up_authorizations_action_type_check';
  IF v_def IS NULL OR v_def NOT IN ('d3bdc07157068440d6d0e066b025ef59', 'f14a4d46d105c51f58c327b8cf7e3258') THEN
    RAISE EXCEPTION 'M609: admin_step_up_authorizations_action_type_check drift (expected the M605 list or M609''s)';
  END IF;
END $m609_pins$;

-- ════════════════════════════════════════════════════════════════════════════
-- §1. The delivery part of a payment (X1)
-- ════════════════════════════════════════════════════════════════════════════
ALTER TABLE public.payments ADD COLUMN IF NOT EXISTS waaiio_delivery_amount numeric(12,2);
ALTER TABLE public.payments DROP CONSTRAINT IF EXISTS payments_waaiio_delivery_amount_check;
ALTER TABLE public.payments ADD CONSTRAINT payments_waaiio_delivery_amount_check
  CHECK (waaiio_delivery_amount IS NULL OR (waaiio_delivery_amount > 0 AND waaiio_delivery_amount < amount));
COMMENT ON COLUMN public.payments.waaiio_delivery_amount IS
  'M609 WD-M1: the Waaiio Delivery part of this payment (Waaiio''s money), same unit as amount. Pinned at creation from the order''s quote; never changes. Waaiio''s fee base is amount minus this (WD-M3).';

-- The fee-basis check (M376) accepts the delivery part as one more, optional, key (pinned with the fee basis).
CREATE OR REPLACE FUNCTION public.validate_fee_basis()
 RETURNS trigger
 LANGUAGE plpgsql
AS $function$
DECLARE
  v_key TEXT;
  v_allowed_keys TEXT[] := ARRAY[
    'payment_routing', 'tier', 'is_in_trial',
    'custom_fee_percentage', 'custom_fee_flat',
    -- M609 WD-M1: the Waaiio Delivery part of the payment, optional; the payment guard checks it against the order.
    'waaiio_delivery_amount'
  ];
BEGIN
  IF NEW.fee_policy_version >= 1 THEN
    -- v1 payments must begin at pre_dispatch (exact initial state)
    IF NEW.provider_init_state <> 'pre_dispatch' THEN
      RAISE EXCEPTION 'v1 payments must be created with provider_init_state = pre_dispatch, got %', NEW.provider_init_state;
    END IF;

    -- fee_basis must be a JSON object
    IF NEW.fee_basis IS NULL OR jsonb_typeof(NEW.fee_basis) <> 'object' THEN
      RAISE EXCEPTION 'fee_basis must be a non-null JSON object for fee_policy_version >= 1';
    END IF;

    -- All five keys must be present (null values allowed, missing keys not)
    IF NOT (NEW.fee_basis ? 'payment_routing'
        AND NEW.fee_basis ? 'tier'
        AND NEW.fee_basis ? 'is_in_trial'
        AND NEW.fee_basis ? 'custom_fee_percentage'
        AND NEW.fee_basis ? 'custom_fee_flat') THEN
      RAISE EXCEPTION 'fee_basis must contain all five required keys: payment_routing, tier, is_in_trial, custom_fee_percentage, custom_fee_flat';
    END IF;

    -- Reject unknown keys
    FOR v_key IN SELECT key FROM jsonb_object_keys(NEW.fee_basis) AS key
    LOOP
      IF NOT (v_key = ANY(v_allowed_keys)) THEN
        RAISE EXCEPTION 'fee_basis contains unknown key: %', v_key;
      END IF;
    END LOOP;

    -- payment_routing: required, closed enum
    IF NEW.fee_basis ->> 'payment_routing' IS NULL
       OR NEW.fee_basis ->> 'payment_routing' NOT IN ('platform', 'byo', 'connect') THEN
      RAISE EXCEPTION 'fee_basis.payment_routing must be platform, byo, or connect';
    END IF;

    -- tier: required, closed enum
    IF NEW.fee_basis ->> 'tier' IS NULL
       OR NEW.fee_basis ->> 'tier' NOT IN ('free', 'growth', 'business') THEN
      RAISE EXCEPTION 'fee_basis.tier must be free, growth, or business';
    END IF;

    -- is_in_trial: required boolean
    IF (NEW.fee_basis -> 'is_in_trial') IS NULL
       OR jsonb_typeof(NEW.fee_basis -> 'is_in_trial') <> 'boolean' THEN
      RAISE EXCEPTION 'fee_basis.is_in_trial must be a boolean';
    END IF;

    -- custom_fee_percentage: must be present (null or valid number 0-100)
    IF jsonb_typeof(NEW.fee_basis -> 'custom_fee_percentage') = 'number' THEN
      IF (NEW.fee_basis ->> 'custom_fee_percentage')::NUMERIC < 0
         OR (NEW.fee_basis ->> 'custom_fee_percentage')::NUMERIC > 100 THEN
        RAISE EXCEPTION 'fee_basis.custom_fee_percentage must be 0-100';
      END IF;
    ELSIF jsonb_typeof(NEW.fee_basis -> 'custom_fee_percentage') <> 'null' THEN
      RAISE EXCEPTION 'fee_basis.custom_fee_percentage must be null or a number 0-100';
    END IF;

    -- custom_fee_flat: must be present (null or valid non-negative number)
    IF jsonb_typeof(NEW.fee_basis -> 'custom_fee_flat') = 'number' THEN
      IF (NEW.fee_basis ->> 'custom_fee_flat')::NUMERIC < 0 THEN
        RAISE EXCEPTION 'fee_basis.custom_fee_flat must be non-negative';
      END IF;
    ELSIF jsonb_typeof(NEW.fee_basis -> 'custom_fee_flat') <> 'null' THEN
      RAISE EXCEPTION 'fee_basis.custom_fee_flat must be null or a non-negative number';
    END IF;

    -- M609: waaiio_delivery_amount, when present, is a positive number (the guard checks it equals the payment's part).
    IF NEW.fee_basis ? 'waaiio_delivery_amount' AND (jsonb_typeof(NEW.fee_basis -> 'waaiio_delivery_amount') <> 'number'
       OR (NEW.fee_basis ->> 'waaiio_delivery_amount')::numeric <= 0) THEN
      RAISE EXCEPTION 'fee_basis.waaiio_delivery_amount must be a positive number';
    END IF;

    -- Validate fee_basis currency matches payment currency
    -- (currency is NOT in fee_basis — payments.currency is the sole authority)
  END IF;

  RETURN NEW;
END;
$function$;

-- §5 The exact split of one gateway fee between the goods part and the delivery part (Q6 = A, NR2).
CREATE OR REPLACE FUNCTION private.wdm_split_gateway_fee(p_amount numeric, p_delivery numeric, p_fee numeric)
RETURNS TABLE (goods_share numeric, delivery_share numeric)
LANGUAGE sql IMMUTABLE SECURITY INVOKER SET search_path = '' AS $$
  SELECT g, p_fee - g
    FROM (SELECT pg_catalog.round(p_fee * (p_amount - p_delivery) / p_amount, 2) AS g) x
   WHERE p_amount > 0 AND p_delivery >= 0 AND p_delivery < p_amount AND p_fee IS NOT NULL
$$;

-- ════════════════════════════════════════════════════════════════════════════
-- §2. The payment guard (WD-M1, WD-M3, WD-M10, AT-11c)
-- ════════════════════════════════════════════════════════════════════════════
CREATE OR REPLACE FUNCTION private.wdm_payment_guard() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path = '' AS $$
DECLARE w record; v_found boolean := false; v_goods numeric; v_key text; v_off_route boolean;
BEGIN
  v_key := NEW.fee_basis ->> 'waaiio_delivery_amount';
  -- Custody route B1 only (OL7): Waaiio's own Paystack, NGN, no merchant subaccount split, own account or Connect.
  v_off_route := NEW.gateway IS DISTINCT FROM 'paystack' OR NEW.currency IS DISTINCT FROM 'NGN'
     OR COALESCE(NEW.metadata ->> 'provider_split', '') <> ''
     OR COALESCE(NEW.metadata ->> 'byo', 'false') <> 'false'
     OR COALESCE(NEW.metadata ->> 'connect', 'false') <> 'false'
     OR COALESCE(NEW.metadata ->> 'payment_origin', 'platform') <> 'platform'
     OR COALESCE(NEW.fee_basis ->> 'payment_routing', 'platform') <> 'platform'
     OR COALESCE(NEW.metadata ->> '_direct_transfer', 'false') <> 'false';
  IF TG_OP = 'UPDATE' THEN
    -- The pinned amount and its fee-basis copy never change, and a delivery payment stays with its order and shop.
    IF NEW.waaiio_delivery_amount IS DISTINCT FROM OLD.waaiio_delivery_amount
       OR v_key IS DISTINCT FROM (OLD.fee_basis ->> 'waaiio_delivery_amount') THEN
      RAISE EXCEPTION 'wdm_payment_refused: delivery_amount_pinned' USING ERRCODE = '42501';
    END IF;
    IF OLD.waaiio_delivery_amount IS NOT NULL
       AND (NEW.order_id, NEW.business_id, NEW.amount, NEW.currency, NEW.gateway)
           IS DISTINCT FROM (OLD.order_id, OLD.business_id, OLD.amount, OLD.currency, OLD.gateway) THEN
      RAISE EXCEPTION 'wdm_payment_refused: delivery_payment_identity' USING ERRCODE = '42501';
    END IF;
    -- A delivery payment never moves off route B1 after creation either (its route keys are checked again).
    IF OLD.waaiio_delivery_amount IS NOT NULL AND v_off_route THEN
      RAISE EXCEPTION 'wdm_payment_refused: route_not_supported' USING ERRCODE = '42501';
    END IF;
    RETURN NEW;
  END IF;

  IF NEW.order_id IS NOT NULL THEN
    SELECT d.order_id, d.business_id, d.fee_minor, d.currency, d.status INTO w
      FROM public.waaiio_delivery_orders d WHERE d.order_id = NEW.order_id;
    v_found := FOUND;
  END IF;

  IF NOT v_found THEN
    -- No Waaiio Delivery on this order: no delivery part may be claimed (fee-basis copy included).
    IF NEW.waaiio_delivery_amount IS NOT NULL OR v_key IS NOT NULL THEN
      RAISE EXCEPTION 'wdm_payment_refused: no_delivery_record' USING ERRCODE = '42501';
    END IF;
    RETURN NEW;
  END IF;

  -- A Waaiio Delivery order: fail closed on anything that is not exactly the quoted delivery on route B1.
  IF NEW.waaiio_delivery_amount IS NULL THEN
    RAISE EXCEPTION 'wdm_payment_refused: delivery_amount_missing' USING ERRCODE = '42501';
  END IF;
  IF NEW.waaiio_delivery_amount * 100 IS DISTINCT FROM w.fee_minor::numeric THEN
    RAISE EXCEPTION 'wdm_payment_refused: delivery_amount_not_quote' USING ERRCODE = '42501';
  END IF;
  IF NEW.fee_basis IS NOT NULL AND (v_key IS NULL OR v_key::numeric IS DISTINCT FROM NEW.waaiio_delivery_amount) THEN
    RAISE EXCEPTION 'wdm_payment_refused: fee_basis_delivery_mismatch' USING ERRCODE = '42501';
  END IF;
  IF NEW.business_id IS DISTINCT FROM w.business_id THEN
    RAISE EXCEPTION 'wdm_payment_refused: other_business' USING ERRCODE = '42501';
  END IF;
  IF w.status IS DISTINCT FROM 'awaiting_payment' THEN
    RAISE EXCEPTION 'wdm_payment_refused: delivery_already_paid' USING ERRCODE = '42501';
  END IF;
  -- No new delivery payment while the platform switch is off (WD-B8).
  IF COALESCE(private.wd_setting('waaiio_delivery_enabled') = 'true'::jsonb, false) IS NOT TRUE THEN
    RAISE EXCEPTION 'wdm_payment_refused: platform_off' USING ERRCODE = '42501';
  END IF;
  IF v_off_route OR NEW.currency IS DISTINCT FROM w.currency THEN
    RAISE EXCEPTION 'wdm_payment_refused: route_not_supported' USING ERRCODE = '42501';
  END IF;
  -- One payment for goods and delivery: exactly the order's goods total plus the delivery part (WD-M1).
  SELECT o.total_amount INTO v_goods FROM public.orders o WHERE o.id = NEW.order_id;
  IF v_goods IS NULL OR NEW.amount IS DISTINCT FROM v_goods + NEW.waaiio_delivery_amount THEN
    RAISE EXCEPTION 'wdm_payment_refused: amount_not_goods_plus_delivery' USING ERRCODE = '42501';
  END IF;
  RETURN NEW;
END;
$$;
DROP TRIGGER IF EXISTS payments_waaiio_delivery_guard ON public.payments;
CREATE TRIGGER payments_waaiio_delivery_guard BEFORE INSERT OR UPDATE ON public.payments
  FOR EACH ROW EXECUTE FUNCTION private.wdm_payment_guard();

-- ════════════════════════════════════════════════════════════════════════════
-- §3. The quote binding (WD-S3, WD-M10, AT-5, AT-16)
-- ════════════════════════════════════════════════════════════════════════════
CREATE OR REPLACE FUNCTION private.wdm_payment_bind_quote() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path = '' AS $$
DECLARE w record;
BEGIN
  SELECT d.quote_id, d.fee_minor INTO w FROM public.waaiio_delivery_orders d WHERE d.order_id = NEW.order_id;
  PERFORM private.wdq_use_quote(w.quote_id, NEW.business_id, NEW.order_id, NEW.id, w.fee_minor);
  RETURN NULL;
END;
$$;
DROP TRIGGER IF EXISTS payments_waaiio_delivery_quote ON public.payments;
CREATE TRIGGER payments_waaiio_delivery_quote AFTER INSERT ON public.payments
  FOR EACH ROW WHEN (NEW.waaiio_delivery_amount IS NOT NULL)
  EXECUTE FUNCTION private.wdm_payment_bind_quote();

-- ════════════════════════════════════════════════════════════════════════════
-- §4. The delivery ledger (WD-M5)
-- ════════════════════════════════════════════════════════════════════════════
CREATE TABLE IF NOT EXISTS public.waaiio_delivery_ledger (
  order_id uuid PRIMARY KEY REFERENCES public.waaiio_delivery_orders(order_id) ON DELETE RESTRICT,
  payment_id uuid NOT NULL UNIQUE REFERENCES public.payments(id) ON DELETE RESTRICT,
  business_id uuid NOT NULL REFERENCES public.businesses(id) ON DELETE RESTRICT,
  currency text NOT NULL CHECK (currency ~ '^[A-Z]{3}$'),
  fee_minor bigint NOT NULL CHECK (fee_minor > 0),
  rider_pay_minor bigint NOT NULL CHECK (rider_pay_minor >= 0 AND rider_pay_minor <= fee_minor),
  waaiio_share_minor bigint GENERATED ALWAYS AS (fee_minor - rider_pay_minor) STORED,
  -- The delivery part's share of the provider's verified fee (Q6 = A); NULL when the provider gave no fee.
  gateway_fee_share_minor bigint CHECK (gateway_fee_share_minor IS NULL OR gateway_fee_share_minor >= 0),
  refunded_minor bigint NOT NULL DEFAULT 0 CHECK (refunded_minor >= 0 AND refunded_minor <= fee_minor),
  status text NOT NULL DEFAULT 'collected'
    CHECK (status IN ('collected', 'partially_refunded', 'refunded', 'written_off')),
  collected_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT waaiio_delivery_ledger_refund_status CHECK (
    status = 'written_off'
    OR (status = 'collected' AND refunded_minor = 0)
    OR (status = 'partially_refunded' AND refunded_minor > 0 AND refunded_minor < fee_minor)
    OR (status = 'refunded' AND refunded_minor = fee_minor))
);
CREATE INDEX IF NOT EXISTS waaiio_delivery_ledger_business ON public.waaiio_delivery_ledger (business_id, collected_at);
COMMENT ON TABLE public.waaiio_delivery_ledger IS
  'M609 WD-M5: Waaiio''s own books for Waaiio Delivery, one row per paid order. Written only by private.wdm_* functions. Never part of any merchant balance, payout, fee, reseller commission or Financials figure.';

-- The money facts of a row never change; only the refund fields may move forward (a later refund kind).
CREATE OR REPLACE FUNCTION private.wdm_ledger_guard() RETURNS trigger
LANGUAGE plpgsql SECURITY INVOKER SET search_path = '' AS $$
BEGIN
  IF TG_OP = 'DELETE' THEN
    RAISE EXCEPTION 'Waaiio Delivery ledger rows are never deleted' USING ERRCODE = '42501';
  END IF;
  IF (NEW.order_id, NEW.payment_id, NEW.business_id, NEW.currency, NEW.fee_minor, NEW.rider_pay_minor,
      NEW.gateway_fee_share_minor, NEW.collected_at)
     IS DISTINCT FROM
     (OLD.order_id, OLD.payment_id, OLD.business_id, OLD.currency, OLD.fee_minor, OLD.rider_pay_minor,
      OLD.gateway_fee_share_minor, OLD.collected_at)
     OR NEW.refunded_minor < OLD.refunded_minor THEN
    RAISE EXCEPTION 'a Waaiio Delivery ledger row is not edited' USING ERRCODE = '42501';
  END IF;
  RETURN NEW;
END;
$$;
DROP TRIGGER IF EXISTS waaiio_delivery_ledger_guard ON public.waaiio_delivery_ledger;
CREATE TRIGGER waaiio_delivery_ledger_guard BEFORE UPDATE OR DELETE ON public.waaiio_delivery_ledger
  FOR EACH ROW EXECUTE FUNCTION private.wdm_ledger_guard();

ALTER TABLE public.waaiio_delivery_ledger ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON public.waaiio_delivery_ledger FROM PUBLIC, anon, authenticated, service_role;
GRANT SELECT ON public.waaiio_delivery_ledger TO service_role;

-- Payment success (called from the order branch of Stage 2, after the stock step applied this payment): lock the
-- delivery record (M604) and write the ledger row once. Returns the gateway fee split so the merchant's fee row
-- records only the goods share. A replay returns the same row; another payment for the same order is refused.
CREATE OR REPLACE FUNCTION private.wdm_record_collected(p_payment_id uuid) RETURNS jsonb
LANGUAGE plpgsql SECURITY DEFINER SET search_path = '' AS $$
DECLARE p record; w record; l record; v_fee numeric; s record; v_share_minor bigint;
BEGIN
  SELECT py.id, py.order_id, py.business_id, py.amount, py.currency, py.status, py.waaiio_delivery_amount,
         CASE WHEN py.gateway_fee_contract_version IS NULL THEN py.gateway_fee ELSE py.verified_gateway_fee END AS fee
    INTO p FROM public.payments py WHERE py.id = p_payment_id;
  IF NOT FOUND THEN RAISE EXCEPTION 'wdm_collect_refused: payment_not_found'; END IF;
  IF p.waaiio_delivery_amount IS NULL THEN RAISE EXCEPTION 'wdm_collect_refused: not_a_delivery_payment'; END IF;
  IF p.status IS DISTINCT FROM 'success' THEN RAISE EXCEPTION 'wdm_collect_refused: payment_not_successful'; END IF;
  SELECT * INTO w FROM public.waaiio_delivery_orders d WHERE d.order_id = p.order_id;
  IF NOT FOUND OR w.business_id IS DISTINCT FROM p.business_id THEN RAISE EXCEPTION 'wdm_collect_refused: no_delivery_record'; END IF;

  SELECT * INTO l FROM public.waaiio_delivery_ledger x WHERE x.order_id = p.order_id FOR UPDATE;
  IF FOUND THEN
    IF l.payment_id IS DISTINCT FROM p.id THEN RAISE EXCEPTION 'wdm_collect_refused: other_payment'; END IF;
  ELSE
    PERFORM private.wdq_lock_delivery_order(p.order_id, p.id);
    IF p.fee IS NOT NULL THEN
      SELECT * INTO s FROM private.wdm_split_gateway_fee(p.amount, p.waaiio_delivery_amount, p.fee);
      v_share_minor := (s.delivery_share * 100)::bigint;
    END IF;
    INSERT INTO public.waaiio_delivery_ledger (order_id, payment_id, business_id, currency, fee_minor, rider_pay_minor,
      gateway_fee_share_minor)
    VALUES (p.order_id, p.id, p.business_id, w.currency, w.fee_minor, w.rider_pay_minor, v_share_minor);
    SELECT * INTO l FROM public.waaiio_delivery_ledger x WHERE x.order_id = p.order_id;
  END IF;

  v_fee := p.fee;
  RETURN jsonb_build_object(
    'order_id', p.order_id, 'payment_id', p.id, 'fee_minor', l.fee_minor,
    'goods_amount', p.amount - p.waaiio_delivery_amount,
    'payment_gateway_fee', v_fee,
    'goods_gateway_fee', CASE WHEN l.gateway_fee_share_minor IS NULL THEN NULL
                              ELSE v_fee - (l.gateway_fee_share_minor::numeric / 100) END,
    'delivery_gateway_fee', CASE WHEN l.gateway_fee_share_minor IS NULL THEN NULL
                                 ELSE l.gateway_fee_share_minor::numeric / 100 END);
END;
$$;

REVOKE ALL ON FUNCTION private.wdm_split_gateway_fee(numeric, numeric, numeric), private.wdm_payment_guard(),
  private.wdm_payment_bind_quote(), private.wdm_ledger_guard(), private.wdm_record_collected(uuid)
  FROM PUBLIC, anon, authenticated, service_role;
GRANT EXECUTE ON FUNCTION private.wdm_record_collected(uuid) TO service_role;

CREATE OR REPLACE FUNCTION public.svc_wdm_record_collected(p_payment_id uuid)
 RETURNS jsonb LANGUAGE sql SECURITY INVOKER SET search_path TO 'public', 'pg_temp'
AS $function$ SELECT private.wdm_record_collected(p_payment_id) $function$;
REVOKE ALL ON FUNCTION public.svc_wdm_record_collected(uuid) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.svc_wdm_record_collected(uuid) TO service_role;

-- ════════════════════════════════════════════════════════════════════════════
-- §6. Delivery refunds (X8 = B, CTO 2026-12-09; WD-M5, WD-M16, NR4; AT-14)
-- ════════════════════════════════════════════════════════════════════════════
-- A refund of the delivery part is Waaiio's own refund of Waaiio's own money: a provider partial refund on a
-- Waaiio-held Paystack NGN payment (route B1) only. It lives in its own table, never in public.refunds, so it
-- never writes a merchant debt, a payout line, a fee return or tax, and never moves payments.refund_amount.
-- Every refund on a payment, goods or delivery, takes the same payment-row lock: delivery refunds + goods refunds
-- + provider refunds not yet recorded never exceed payments.amount, and goods refunds never exceed the goods part
-- (payments.amount - waaiio_delivery_amount). A goods-only full refund counts as "full" (NR4): the restated
-- functions below judge "full" against the goods part.

-- 6.1 Source pins: every restated function must still be the body this migration was written against (or this
-- migration's own body, on a re-run). Owner, ACL, SECURITY DEFINER and search_path are checked after (6.9).
DO $m609_pin$
DECLARE v record;
BEGIN
  FOR v IN SELECT * FROM (VALUES
      ('private.wdq_attach_quote(uuid,uuid,uuid)', '43d9da7963dba73c5744eff733775df1c291be64815349c15ff7a46fa6fb7d8b', '72ba803d43553153469e04f22ca90196'),
      ('accounting_private.finalize_refund_accounting_modern(uuid)', 'e11066316875d195031aa143900ca06909bb9fba166b3f4ff46867072965183c', 'd966fa9cf156f33fc130900084e9c700'),
      ('public.finalize_refund_execution(uuid)', '3981a0a7fea422f9498218bcd1e7a569bcfc38d01c8512820e0d021e18786660', 'b516f6b27b8a5e42f2e5cfc6a09490e8'),
      ('private.record_outside_refund(uuid,uuid,text,uuid,text,text,numeric)', '2c52350d6b4ec35478306ef8162e0f5c386e96880f8614420feea31dfadb6226', '35a745f179095d7ac9f37f4cc8bd8645'),
      ('private.claim_refund_dispatch_gated(uuid,uuid,boolean)', 'c0137fd8910279286bc5a750af29c99c3cf5262e3fe48f8b1790cce7bdae55c6', 'df87902665335c4de009eeec02d0b51e'),
      ('private.refund_owed_effect(uuid)', 'c46beda41841dd1528977a350bc56f14d30ac602233b761861fe7776eecf8116', 'eb14e5049698004b548d4513c7d58786'),
      ('private.refund_done_effect(uuid)', '8c04743a55d16bdfb576f53d878edbc083880200484c00653f9a97772307cdb3', '7b69e8458d20de729bc3ce6f9fa00c73'),
      ('private.fee_only_sales(uuid,text,uuid)', '7eb31eab1dd927f641873b31fad8735592e2e627c0d464f280c2e4d3a42fe0c2', 'd4e129e271a3badebeefd771a5812a51'),
      ('private.refund_debt_email(uuid)', 'd906c4bec258a8247724c55d8758b62c6391826fafcf16f9ba396ee78bd81822', '56fe9a48f5f597ee518d4a7db199a6b8'),
      ('private.refund_preview(uuid,uuid,numeric)', '6e2eab9edd773ed5529716669d22ceaa3eb2a81a75d8be1303bd75dc65fb424b', '372edb5b1e26574357264f090320814a'),
      ('private.payment_has_active_refund(uuid)', '33c916920a177e11abcf065d4760378329e032a960f508ff15c1a5e888392db7', '10de609acfa6c5f635fecfa3f170f208'),
      ('private.report_outside_refund(text,text,uuid,numeric)', '320d47b0c97e3dff3dc2346ad871f50a607f867684ec77003022d27e1a34170d', 'ca3acb8ddde920c0174a02ffa9bce75f'),
      ('private.rematch_outside_events(uuid)', '1f6f2604002c283336175bb57ce79da77532790ba62d81f003e4c2a79cb16c45', 'fc122ecbac40ccf26dfcd4c237132d88'),
      ('private.admin_finance_money(timestamptz,timestamptz,text,uuid,text)', '6cb3a0f1034d48fac73124ee4f55fe80d0f8ed6cf7f37082b04088458e13b27b', '9ec08ab95f6bfe5386f56893d70d95ba')
    ) AS t(sig, body_sha, def_md5) LOOP
    IF to_regprocedure(v.sig) IS NULL THEN RAISE EXCEPTION 'M609: % is missing', v.sig; END IF;
    CONTINUE WHEN (SELECT prosrc LIKE '%-- M609: %' FROM pg_proc WHERE oid = to_regprocedure(v.sig));
    IF (SELECT encode(sha256(convert_to(prosrc, 'UTF8')), 'hex') FROM pg_proc WHERE oid = to_regprocedure(v.sig)) IS DISTINCT FROM v.body_sha
       OR md5(pg_get_functiondef(to_regprocedure(v.sig))) IS DISTINCT FROM v.def_md5 THEN
      RAISE EXCEPTION 'M609: % source drift', v.sig;
    END IF;
  END LOOP;
END $m609_pin$;

DROP TABLE IF EXISTS pg_temp.m609_before;
CREATE TEMP TABLE m609_before AS
SELECT p.oid::regprocedure::text AS sig, p.prokind, p.prosecdef, p.proconfig, p.proowner, p.proacl::text AS acl, p.pronamespace,
       p.provolatile, p.prorettype, p.proretset
  FROM pg_proc p WHERE p.oid IN ('public.finalize_refund_execution(uuid)'::regprocedure,
  'accounting_private.finalize_refund_accounting_modern(uuid)'::regprocedure,
  'private.wdq_attach_quote(uuid,uuid,uuid)'::regprocedure,
  'private.record_outside_refund(uuid,uuid,text,uuid,text,text,numeric)'::regprocedure,
  'private.claim_refund_dispatch_gated(uuid,uuid,boolean)'::regprocedure, 'private.refund_owed_effect(uuid)'::regprocedure,
  'private.refund_done_effect(uuid)'::regprocedure, 'private.fee_only_sales(uuid,text,uuid)'::regprocedure,
  'private.refund_debt_email(uuid)'::regprocedure, 'private.refund_preview(uuid,uuid,numeric)'::regprocedure,
  'private.payment_has_active_refund(uuid)'::regprocedure, 'private.report_outside_refund(text,text,uuid,numeric)'::regprocedure,
  'private.rematch_outside_events(uuid)'::regprocedure,
  'private.admin_finance_money(timestamptz,timestamptz,text,uuid,text)'::regprocedure);

-- 6.2 The table. One row per delivery refund. RLS on, no policy; service_role reads; writes only through the
-- private.wdm_* definers below (single writer per step: request, claim, finish, notice).
CREATE TABLE IF NOT EXISTS public.waaiio_delivery_refunds (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  -- AT-14 (d): a double click or a second path with the same key gives the same refund.
  request_key uuid NOT NULL UNIQUE,
  payment_id uuid NOT NULL REFERENCES public.payments(id) ON DELETE RESTRICT,
  order_id uuid NOT NULL REFERENCES public.waaiio_delivery_ledger(order_id) ON DELETE RESTRICT,
  business_id uuid NOT NULL REFERENCES public.businesses(id) ON DELETE RESTRICT,
  currency text NOT NULL CHECK (currency = 'NGN'),
  gateway text NOT NULL CHECK (gateway = 'paystack'),
  amount numeric(12,2) NOT NULL CHECK (amount > 0),
  reason text NOT NULL CHECK (length(btrim(reason)) BETWEEN 3 AND 500),
  status text NOT NULL DEFAULT 'pending'
    CHECK (status IN ('pending', 'dispatched', 'provider_pending', 'provider_ambiguous', 'success', 'failed')),
  provider_refund_id text CHECK (provider_refund_id IS NULL OR btrim(provider_refund_id) <> ''),
  provider_status text,
  initiated_by uuid NOT NULL,
  step_up_id uuid NOT NULL UNIQUE,
  created_at timestamptz NOT NULL DEFAULT now(),
  dispatched_at timestamptz,
  finalized_at timestamptz,
  -- W-D30 and the copy to Waaiio: claimed once, after success.
  notice_claimed_at timestamptz,
  updated_at timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT waaiio_delivery_refunds_finished CHECK ((status IN ('success', 'failed')) = (finalized_at IS NOT NULL)),
  CONSTRAINT waaiio_delivery_refunds_sent CHECK (status = 'pending' OR dispatched_at IS NOT NULL OR status = 'failed'),
  CONSTRAINT waaiio_delivery_refunds_notice CHECK (notice_claimed_at IS NULL OR status = 'success')
);
CREATE UNIQUE INDEX IF NOT EXISTS waaiio_delivery_refunds_provider ON public.waaiio_delivery_refunds (gateway, provider_refund_id)
  WHERE provider_refund_id IS NOT NULL;
-- One delivery refund in flight per payment.
CREATE UNIQUE INDEX IF NOT EXISTS waaiio_delivery_refunds_active ON public.waaiio_delivery_refunds (payment_id)
  WHERE status IN ('pending', 'dispatched', 'provider_pending', 'provider_ambiguous');
CREATE INDEX IF NOT EXISTS waaiio_delivery_refunds_payment ON public.waaiio_delivery_refunds (payment_id);
COMMENT ON TABLE public.waaiio_delivery_refunds IS
  'M609 X8 = B: refunds of the Waaiio Delivery part (Waaiio''s own money, route B1 only). Never part of public.refunds, payments.refund_amount, payout lines, fee returns or tax. Written only by private.wdm_* functions.';

-- Facts never change; status only moves forward; the provider id is set once; never deleted.
CREATE OR REPLACE FUNCTION private.wdm_delivery_refund_guard() RETURNS trigger
LANGUAGE plpgsql SECURITY INVOKER SET search_path = '' AS $$
BEGIN
  IF TG_OP = 'DELETE' THEN
    RAISE EXCEPTION 'Waaiio Delivery refunds are never deleted' USING ERRCODE = '42501';
  END IF;
  IF (NEW.id, NEW.request_key, NEW.payment_id, NEW.order_id, NEW.business_id, NEW.currency, NEW.gateway, NEW.amount,
      NEW.reason, NEW.initiated_by, NEW.step_up_id, NEW.created_at)
     IS DISTINCT FROM
     (OLD.id, OLD.request_key, OLD.payment_id, OLD.order_id, OLD.business_id, OLD.currency, OLD.gateway, OLD.amount,
      OLD.reason, OLD.initiated_by, OLD.step_up_id, OLD.created_at)
     OR (OLD.provider_refund_id IS NOT NULL AND NEW.provider_refund_id IS DISTINCT FROM OLD.provider_refund_id)
     OR (OLD.dispatched_at IS NOT NULL AND NEW.dispatched_at IS DISTINCT FROM OLD.dispatched_at)
     OR (OLD.notice_claimed_at IS NOT NULL AND NEW.notice_claimed_at IS DISTINCT FROM OLD.notice_claimed_at)
     OR (OLD.status IN ('success', 'failed') AND NEW.status IS DISTINCT FROM OLD.status) THEN
    RAISE EXCEPTION 'a Waaiio Delivery refund is not edited' USING ERRCODE = '42501';
  END IF;
  IF NEW.status IS DISTINCT FROM OLD.status AND NOT (
       (OLD.status = 'pending' AND NEW.status IN ('dispatched', 'failed'))
    OR (OLD.status = 'dispatched' AND NEW.status IN ('provider_pending', 'provider_ambiguous', 'success', 'failed'))
    OR (OLD.status = 'provider_pending' AND NEW.status IN ('provider_ambiguous', 'success', 'failed'))
    OR (OLD.status = 'provider_ambiguous' AND NEW.status IN ('provider_pending', 'success', 'failed'))) THEN
    RAISE EXCEPTION 'Waaiio Delivery refund status % cannot become %', OLD.status, NEW.status USING ERRCODE = '42501';
  END IF;
  NEW.updated_at := now();
  RETURN NEW;
END;
$$;
DROP TRIGGER IF EXISTS waaiio_delivery_refunds_guard ON public.waaiio_delivery_refunds;
CREATE TRIGGER waaiio_delivery_refunds_guard BEFORE UPDATE OR DELETE ON public.waaiio_delivery_refunds
  FOR EACH ROW EXECUTE FUNCTION private.wdm_delivery_refund_guard();

ALTER TABLE public.waaiio_delivery_refunds ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON public.waaiio_delivery_refunds FROM PUBLIC, anon, authenticated, service_role;
GRANT SELECT ON public.waaiio_delivery_refunds TO service_role;

-- 6.3 The goods cap on every merchant refund path (engine, refund-handler.ts, the outside-refund record, the tax
-- reservation, M607 stage 2 and anything later): a refund row of a payment with a delivery part takes the payment-row
-- lock, then goods refunds (every row not failed or declined) never exceed the goods part, and no goods refund starts
-- while a delivery refund is in flight. Payments without a delivery part: one primary-key read, nothing else.
CREATE OR REPLACE FUNCTION private.wdm_refund_goods_guard() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path = '' AS $$
-- M609: goods cap on public.refunds.
DECLARE p record; v_other numeric; v_delivery numeric; v_outside numeric;
BEGIN
  SELECT py.amount, py.waaiio_delivery_amount INTO p FROM public.payments py WHERE py.id = NEW.payment_id;
  IF NOT FOUND OR p.waaiio_delivery_amount IS NULL THEN RETURN NEW; END IF;
  IF NEW.status IN ('failed', 'declined') THEN RETURN NEW; END IF;
  PERFORM 1 FROM public.payments py WHERE py.id = NEW.payment_id FOR UPDATE;
  SELECT COALESCE(sum(r.amount), 0) INTO v_other FROM public.refunds r
   WHERE r.payment_id = NEW.payment_id AND r.id IS DISTINCT FROM NEW.id AND r.status NOT IN ('failed', 'declined');
  IF v_other + NEW.amount > p.amount - p.waaiio_delivery_amount THEN
    RAISE EXCEPTION 'wdm_refund_refused: goods_cap' USING ERRCODE = '23514';
  END IF;
  -- The rest only when this row adds exposure: it starts, grows, moves to this payment or comes back from
  -- failed/declined. Its ordinary status steps are not re-judged (a provider event already deferred for this very
  -- refund would otherwise be counted twice).
  IF NOT (TG_OP = 'INSERT' OR NEW.amount > OLD.amount OR NEW.payment_id IS DISTINCT FROM OLD.payment_id
          OR OLD.status IN ('failed', 'declined')) THEN
    RETURN NEW;
  END IF;
  -- Combined cap (X8 condition 1): goods + delivery refunds not failed + provider refunds seen but not yet recorded
  -- as either kind never pass the payment.
  SELECT COALESCE(sum(d.amount), 0) INTO v_delivery FROM public.waaiio_delivery_refunds d
   WHERE d.payment_id = NEW.payment_id AND d.status <> 'failed';
  SELECT COALESCE(sum(e.amount), 0) INTO v_outside FROM public.outside_refund_events e
   WHERE e.payment_id = NEW.payment_id AND e.state IN ('deferred', 'reported');
  IF v_other + NEW.amount + v_delivery + v_outside > p.amount THEN
    RAISE EXCEPTION 'wdm_refund_refused: over_payment' USING ERRCODE = '23514';
  END IF;
  -- A goods refund may not start, grow, move or revive while a delivery refund is in flight.
  IF EXISTS (SELECT 1 FROM public.waaiio_delivery_refunds d WHERE d.payment_id = NEW.payment_id
       AND d.status IN ('pending', 'dispatched', 'provider_pending', 'provider_ambiguous')) THEN
    RAISE EXCEPTION 'wdm_refund_refused: delivery_refund_in_flight' USING ERRCODE = '23514';
  END IF;
  RETURN NEW;
END;
$$;
DROP TRIGGER IF EXISTS refunds_waaiio_delivery_goods_cap ON public.refunds;
CREATE TRIGGER refunds_waaiio_delivery_goods_cap BEFORE INSERT OR UPDATE OF amount, payment_id, status ON public.refunds
  FOR EACH ROW EXECUTE FUNCTION private.wdm_refund_goods_guard();

-- 6.4 Step-up action type: the M605 list plus 'delivery_refund'.
ALTER TABLE public.admin_step_up_authorizations
  DROP CONSTRAINT IF EXISTS admin_step_up_authorizations_action_type_check;
ALTER TABLE public.admin_step_up_authorizations
  ADD CONSTRAINT admin_step_up_authorizations_action_type_check
  CHECK (action_type IN (
    'payout_approve','payout_reject','payout_generate',
    'payout_confirm_settlement','payout_force_settle',
    'provider_config','team_grant','team_revoke','impersonate','refund',
    'reseller_payout_approve','reseller_payout_reject',
    'reseller_payout_mark_paid','reseller_payout_generate',
    'commercial_config','messaging_config','messaging_suspension',
    'business_status','channel_change_execute',
    'passkey_approve','passkey_remove',
    'customer_suspension',
    'admin_broadcast',
    'subscription_admin_action',
    'signin_pause_clear','mfa_factor_remove','two_step_rollout',
    'payout_record_sent','payout_cancel_unsent','refund_record_outside','refund_outside_close',
    'refund_debt_approve','payout_release_withheld','debt_writeoff_prepare','debt_writeoff_approve',
    'refund_request_decide','reply_topup','reply_rate_set','reply_rate_remove',
    'delivery_tariff_create','delivery_setting_change',
    'delivery_rider_bank_approve','delivery_rider_adjust','delivery_rider_approve',
    'delivery_refund'));

-- 6.5 Request (the desk, step-up, audit). Payment-row lock, then the combined cap. Returns the row; a replay of
-- the same request key returns the same row and consumes nothing.
CREATE OR REPLACE FUNCTION private.wdm_request_delivery_refund(p_request_key uuid, p_payment_id uuid, p_amount numeric,
  p_reason text, p_admin_id uuid, p_session_id text, p_step_up_id uuid) RETURNS jsonb
LANGUAGE plpgsql SECURITY DEFINER SET search_path = '' AS $$
DECLARE d record; p record; l record; v_goods numeric; v_delivery numeric; v_outside numeric; v_id uuid;
BEGIN
  IF p_request_key IS NULL OR p_payment_id IS NULL OR p_admin_id IS NULL OR p_step_up_id IS NULL
     OR p_amount IS NULL OR p_amount::text IN ('NaN', 'Infinity', '-Infinity') OR p_amount <= 0 OR round(p_amount, 2) <> p_amount
     OR p_reason IS NULL OR length(btrim(p_reason, ' ')) NOT BETWEEN 3 AND 500 THEN
    RAISE EXCEPTION 'wdm_refund_refused: invalid';
  END IF;
  SELECT * INTO d FROM public.waaiio_delivery_refunds x WHERE x.request_key = p_request_key;
  IF FOUND THEN
    IF d.payment_id IS DISTINCT FROM p_payment_id OR d.amount IS DISTINCT FROM p_amount THEN
      RAISE EXCEPTION 'wdm_refund_refused: request_key_reused';
    END IF;
    RETURN jsonb_build_object('refund_id', d.id, 'status', d.status, 'amount', d.amount, 'replay', true);
  END IF;
  -- The one payment-row lock every refund of this payment takes.
  SELECT py.id, py.business_id, py.order_id, py.amount, py.waaiio_delivery_amount, py.currency, py.gateway,
         py.gateway_reference, py.status::text AS status, py.metadata
    INTO p FROM public.payments py WHERE py.id = p_payment_id FOR UPDATE;
  IF NOT FOUND THEN RAISE EXCEPTION 'wdm_refund_refused: payment_not_found'; END IF;
  -- AT-14 (d): a second click that waited on the lock returns the first click's refund.
  SELECT * INTO d FROM public.waaiio_delivery_refunds x WHERE x.request_key = p_request_key;
  IF FOUND THEN
    IF d.payment_id IS DISTINCT FROM p_payment_id OR d.amount IS DISTINCT FROM p_amount THEN
      RAISE EXCEPTION 'wdm_refund_refused: request_key_reused';
    END IF;
    RETURN jsonb_build_object('refund_id', d.id, 'status', d.status, 'amount', d.amount, 'replay', true);
  END IF;
  IF p.waaiio_delivery_amount IS NULL THEN RAISE EXCEPTION 'wdm_refund_refused: not_a_delivery_payment'; END IF;
  -- Custody: Waaiio-held B1 only (the payment guard admitted nothing else; checked again here).
  IF p.gateway IS DISTINCT FROM 'paystack' OR p.currency IS DISTINCT FROM 'NGN'
     OR p.metadata ? 'provider_split' OR COALESCE((p.metadata->>'byo')::boolean, false)
     OR COALESCE((p.metadata->>'connect')::boolean, false) OR COALESCE(p.metadata->>'payment_origin', 'platform') <> 'platform'
     OR p.gateway_reference IS NULL THEN
    RAISE EXCEPTION 'wdm_refund_refused: route_not_supported';
  END IF;
  IF p.status NOT IN ('success', 'refunded') THEN RAISE EXCEPTION 'wdm_refund_refused: payment_not_successful'; END IF;
  SELECT * INTO l FROM public.waaiio_delivery_ledger x WHERE x.payment_id = p.id;
  IF NOT FOUND THEN RAISE EXCEPTION 'wdm_refund_refused: not_collected'; END IF;
  IF EXISTS (SELECT 1 FROM public.waaiio_delivery_refunds x WHERE x.payment_id = p.id
               AND x.status IN ('pending', 'dispatched', 'provider_pending', 'provider_ambiguous')) THEN
    RAISE EXCEPTION 'wdm_refund_refused: delivery_refund_in_flight';
  END IF;
  -- No second provider refund while a goods refund is in flight (one send at a time on one transaction).
  IF EXISTS (SELECT 1 FROM public.refunds r WHERE r.payment_id = p.id
               AND r.status IN ('pending', 'provider_pending', 'provider_ambiguous', 'provider_success_unfinalized', 'awaiting_approval')) THEN
    RAISE EXCEPTION 'wdm_refund_refused: goods_refund_in_flight';
  END IF;
  SELECT COALESCE(sum(r.amount), 0) INTO v_goods FROM public.refunds r WHERE r.payment_id = p.id AND r.status NOT IN ('failed', 'declined');
  SELECT COALESCE(sum(x.amount), 0) INTO v_delivery FROM public.waaiio_delivery_refunds x WHERE x.payment_id = p.id AND x.status <> 'failed';
  -- Provider refunds seen but not yet recorded as either kind.
  SELECT COALESCE(sum(e.amount), 0) INTO v_outside FROM public.outside_refund_events e
   WHERE e.payment_id = p.id AND e.state IN ('deferred', 'reported');
  IF v_delivery + p_amount > p.waaiio_delivery_amount THEN RAISE EXCEPTION 'wdm_refund_refused: over_delivery_part'; END IF;
  IF v_goods + v_delivery + v_outside + p_amount > p.amount THEN RAISE EXCEPTION 'wdm_refund_refused: over_payment'; END IF;
  -- Bound to lib/waaiio-delivery/refund-step-up.ts deliveryRefundStepUpParams (sha256 of the stable JSON text).
  PERFORM private.consume_admin_step_up(p_step_up_id, p_admin_id, p_session_id, 'delivery_refund', p.id::text,
    '{"amount_minor":' || round(p_amount * 100)::bigint::text || ',"reason":' || to_json(btrim(p_reason, ' '))::text
    || ',"request_key":' || to_json(p_request_key::text)::text || '}');
  -- The id comes from the column default (no extension call in this body).
  INSERT INTO public.waaiio_delivery_refunds (request_key, payment_id, order_id, business_id, currency, gateway, amount,
    reason, initiated_by, step_up_id)
  VALUES (p_request_key, p.id, l.order_id, p.business_id, 'NGN', 'paystack', p_amount, btrim(p_reason, ' '), p_admin_id, p_step_up_id)
  RETURNING id INTO v_id;
  INSERT INTO public.admin_audit_logs (actor_id, action, entity_type, entity_id, details)
  VALUES ((SELECT pr.id FROM public.profiles pr WHERE pr.id = p_admin_id), 'waaiio_delivery_refund_requested',
          'waaiio_delivery_refund', v_id,
          jsonb_build_object('payment_id', p.id, 'order_id', l.order_id, 'business_id', p.business_id, 'amount', p_amount,
                             'reason', btrim(p_reason, ' '), 'step_up_id', p_step_up_id));
  RETURN jsonb_build_object('refund_id', v_id, 'status', 'pending', 'amount', p_amount, 'replay', false);
END;
$$;

-- 6.6 Claim for sending: once (pending → dispatched). Returns what the provider call needs.
CREATE OR REPLACE FUNCTION private.wdm_claim_delivery_refund(p_refund_id uuid) RETURNS jsonb
LANGUAGE plpgsql SECURITY DEFINER SET search_path = '' AS $$
DECLARE d record; v_ref text;
BEGIN
  SELECT * INTO d FROM public.waaiio_delivery_refunds x WHERE x.id = p_refund_id FOR UPDATE;
  IF NOT FOUND THEN RETURN jsonb_build_object('claimed', false, 'reason', 'not_found'); END IF;
  IF d.status <> 'pending' THEN RETURN jsonb_build_object('claimed', false, 'reason', 'not_pending', 'status', d.status); END IF;
  SELECT py.gateway_reference INTO v_ref FROM public.payments py WHERE py.id = d.payment_id;
  UPDATE public.waaiio_delivery_refunds SET status = 'dispatched', dispatched_at = now() WHERE id = d.id;
  RETURN jsonb_build_object('claimed', true, 'refund_id', d.id, 'gateway', d.gateway, 'gateway_reference', v_ref,
                            'amount', d.amount, 'currency', d.currency);
END;
$$;

-- 6.7 Finish from the provider's answer. On success the delivery ledger records the refund (WD-M5, WD-M16) and a
-- provider refund event stored before the id was saved is closed as Waaiio's own (never the shop's).
-- Lock order as public.finalize_refund_execution: the refund row, then the payment row.
CREATE OR REPLACE FUNCTION private.wdm_finish_delivery_refund(p_refund_id uuid, p_outcome text, p_provider_refund_id text,
  p_provider_status text) RETURNS jsonb
LANGUAGE plpgsql SECURITY DEFINER SET search_path = '' AS $$
DECLARE d record; l record; v_minor bigint; v_total bigint;
BEGIN
  IF p_outcome IS NULL OR p_outcome NOT IN ('success', 'failed', 'provider_pending', 'provider_ambiguous') THEN
    RAISE EXCEPTION 'wdm_refund_refused: invalid_outcome';
  END IF;
  SELECT * INTO d FROM public.waaiio_delivery_refunds x WHERE x.id = p_refund_id FOR UPDATE;
  IF NOT FOUND THEN RAISE EXCEPTION 'wdm_refund_refused: not_found'; END IF;
  PERFORM 1 FROM public.payments py WHERE py.id = d.payment_id FOR UPDATE;
  IF d.status IN ('success', 'failed') THEN
    IF d.status = p_outcome THEN RETURN jsonb_build_object('status', d.status, 'replay', true); END IF;
    RAISE EXCEPTION 'wdm_refund_refused: already_%', d.status;
  END IF;
  IF d.status = 'pending' THEN RAISE EXCEPTION 'wdm_refund_refused: not_dispatched'; END IF;
  IF d.provider_refund_id IS NOT NULL AND p_provider_refund_id IS NOT NULL AND p_provider_refund_id IS DISTINCT FROM d.provider_refund_id THEN
    RAISE EXCEPTION 'wdm_refund_refused: provider_id_mismatch';
  END IF;
  IF p_outcome = d.status THEN
    UPDATE public.waaiio_delivery_refunds
       SET provider_refund_id = COALESCE(d.provider_refund_id, p_provider_refund_id), provider_status = COALESCE(p_provider_status, provider_status)
     WHERE id = d.id;
    RETURN jsonb_build_object('status', d.status, 'replay', true);
  END IF;
  UPDATE public.waaiio_delivery_refunds
     SET status = p_outcome, provider_refund_id = COALESCE(d.provider_refund_id, p_provider_refund_id),
         provider_status = COALESCE(p_provider_status, provider_status),
         finalized_at = CASE WHEN p_outcome IN ('success', 'failed') THEN now() END
   WHERE id = d.id;
  IF p_outcome = 'success' THEN
    v_minor := round(d.amount * 100)::bigint;
    SELECT * INTO l FROM public.waaiio_delivery_ledger x WHERE x.order_id = d.order_id FOR UPDATE;
    v_total := l.refunded_minor + v_minor;
    IF v_total > l.fee_minor THEN RAISE EXCEPTION 'wdm_refund_refused: over_ledger_fee'; END IF;
    UPDATE public.waaiio_delivery_ledger
       SET refunded_minor = v_total,
           status = CASE WHEN l.status = 'written_off' THEN l.status WHEN v_total = l.fee_minor THEN 'refunded' ELSE 'partially_refunded' END,
           updated_at = now()
     WHERE order_id = d.order_id;
    UPDATE public.outside_refund_events
       SET state = 'closed', close_reason = 'waaiio_delivery_refund', decided_at = now(), updated_at = now()
     WHERE gateway = d.gateway AND provider_refund_id = COALESCE(d.provider_refund_id, p_provider_refund_id)
       AND state IN ('deferred', 'reported');
  END IF;
  INSERT INTO public.admin_audit_logs (actor_id, action, entity_type, entity_id, details)
  VALUES (NULL, 'waaiio_delivery_refund_' || p_outcome, 'waaiio_delivery_refund', d.id,
          jsonb_build_object('payment_id', d.payment_id, 'amount', d.amount, 'provider_refund_id',
                             COALESCE(d.provider_refund_id, p_provider_refund_id), 'provider_status', p_provider_status));
  RETURN jsonb_build_object('status', p_outcome, 'replay', false);
END;
$$;

-- 6.8 The customer notice (W-D30) and the copy to Waaiio: claimed once, after success.
CREATE OR REPLACE FUNCTION private.wdm_claim_delivery_refund_notice(p_refund_id uuid) RETURNS jsonb
LANGUAGE plpgsql SECURITY DEFINER SET search_path = '' AS $$
DECLARE d record; o record;
BEGIN
  SELECT * INTO d FROM public.waaiio_delivery_refunds x WHERE x.id = p_refund_id FOR UPDATE;
  IF NOT FOUND OR d.status <> 'success' OR d.notice_claimed_at IS NOT NULL THEN
    RETURN jsonb_build_object('claimed', false);
  END IF;
  UPDATE public.waaiio_delivery_refunds SET notice_claimed_at = now() WHERE id = d.id;
  SELECT x.reference_code, x.business_id, x.delivery_phone INTO o FROM public.orders x WHERE x.id = d.order_id;
  RETURN jsonb_build_object('claimed', true, 'refund_id', d.id, 'amount', d.amount, 'order_id', d.order_id,
    'reference_code', o.reference_code, 'business_id', d.business_id, 'customer_phone', o.delivery_phone,
    'payment_id', d.payment_id, 'reason', d.reason);
END;
$$;

REVOKE ALL ON FUNCTION private.wdm_delivery_refund_guard(), private.wdm_refund_goods_guard(),
  private.wdm_request_delivery_refund(uuid, uuid, numeric, text, uuid, text, uuid), private.wdm_claim_delivery_refund(uuid),
  private.wdm_finish_delivery_refund(uuid, text, text, text), private.wdm_claim_delivery_refund_notice(uuid)
  FROM PUBLIC, anon, authenticated, service_role;

CREATE OR REPLACE FUNCTION public.svc_wdm_request_delivery_refund(p_request_key uuid, p_payment_id uuid, p_amount numeric,
  p_reason text, p_admin_id uuid, p_session_id text, p_step_up_id uuid) RETURNS jsonb
LANGUAGE sql SECURITY INVOKER SET search_path = '' AS $$
  SELECT private.wdm_request_delivery_refund(p_request_key, p_payment_id, p_amount, p_reason, p_admin_id, p_session_id, p_step_up_id);
$$;
CREATE OR REPLACE FUNCTION public.svc_wdm_claim_delivery_refund(p_refund_id uuid) RETURNS jsonb
LANGUAGE sql SECURITY INVOKER SET search_path = '' AS $$ SELECT private.wdm_claim_delivery_refund(p_refund_id); $$;
CREATE OR REPLACE FUNCTION public.svc_wdm_finish_delivery_refund(p_refund_id uuid, p_outcome text, p_provider_refund_id text,
  p_provider_status text) RETURNS jsonb
LANGUAGE sql SECURITY INVOKER SET search_path = '' AS $$
  SELECT private.wdm_finish_delivery_refund(p_refund_id, p_outcome, p_provider_refund_id, p_provider_status);
$$;
CREATE OR REPLACE FUNCTION public.svc_wdm_claim_delivery_refund_notice(p_refund_id uuid) RETURNS jsonb
LANGUAGE sql SECURITY INVOKER SET search_path = '' AS $$ SELECT private.wdm_claim_delivery_refund_notice(p_refund_id); $$;
REVOKE ALL ON FUNCTION public.svc_wdm_request_delivery_refund(uuid, uuid, numeric, text, uuid, text, uuid),
  public.svc_wdm_claim_delivery_refund(uuid), public.svc_wdm_finish_delivery_refund(uuid, text, text, text),
  public.svc_wdm_claim_delivery_refund_notice(uuid) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.svc_wdm_request_delivery_refund(uuid, uuid, numeric, text, uuid, text, uuid),
  public.svc_wdm_claim_delivery_refund(uuid), public.svc_wdm_finish_delivery_refund(uuid, text, text, text),
  public.svc_wdm_claim_delivery_refund_notice(uuid) TO service_role;
-- The wrappers are INVOKER: service_role needs EXECUTE on the definers they call (as M604's svc_wdq_*).
GRANT EXECUTE ON FUNCTION private.wdm_request_delivery_refund(uuid, uuid, numeric, text, uuid, text, uuid),
  private.wdm_claim_delivery_refund(uuid), private.wdm_finish_delivery_refund(uuid, text, text, text),
  private.wdm_claim_delivery_refund_notice(uuid) TO service_role;

-- 6.9 The goods cap in every function that judged refunds against payments.amount (restated; bodies pinned in 6.1).

CREATE OR REPLACE FUNCTION public.finalize_refund_execution(p_refund_id uuid)
 RETURNS jsonb
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO ''
AS $function$
-- M609: goods cap (the Waaiio Delivery part of a payment is never a merchant refund).
DECLARE r record; p record; m record; business uuid; h record; total numeric; full_refund boolean;
BEGIN
 SELECT business_id INTO business FROM public.refunds WHERE id=p_refund_id;
 IF NOT FOUND THEN RETURN jsonb_build_object('finalized',false,'reason','refund_not_found'); END IF;
 PERFORM accounting_private.accounting_business_lock(business);
 SELECT * INTO r FROM public.refunds WHERE id=p_refund_id FOR UPDATE;
 IF r.business_id IS DISTINCT FROM business THEN RAISE EXCEPTION 'refund_business_mismatch'; END IF;
 IF r.status='success' THEN RETURN jsonb_build_object('finalized',true,'reason','already_finalized'); END IF;
 IF r.status<>'provider_success_unfinalized' THEN RETURN jsonb_build_object('finalized',false,'reason','invalid_state','current_status',r.status); END IF;
 SELECT * INTO p FROM public.payments WHERE id=r.payment_id FOR UPDATE;
 IF NOT FOUND THEN RETURN jsonb_build_object('finalized',false,'reason','payment_not_found'); END IF;
 IF p.business_id IS DISTINCT FROM business THEN RAISE EXCEPTION 'refund_business_mismatch'; END IF;
 SELECT * INTO m FROM public.legacy_refund_accounting_membership WHERE payment_id=p.id;
 IF NOT FOUND THEN RETURN accounting_private.finalize_refund_accounting_modern(p_refund_id); END IF;
 IF m.business_id IS DISTINCT FROM business OR p.currency IS DISTINCT FROM m.payment_currency OR p.amount IS DISTINCT FROM m.payment_amount OR p.gateway IS DISTINCT FROM m.gateway OR p.gateway_reference IS DISTINCT FROM m.gateway_reference OR p.metadata->>'provider_connection_id' IS DISTINCT FROM m.provider_connection_id OR p.metadata->>'connect_account_id' IS DISTINCT FROM m.connect_account_id
 OR p.booking_id IS DISTINCT FROM m.booking_id OR p.invoice_id IS DISTINCT FROM m.invoice_id OR p.order_id IS DISTINCT FROM m.order_id
 OR p.reservation_id IS DISTINCT FROM m.reservation_id THEN RAISE EXCEPTION 'enrolled_payment_identity_mismatch'; END IF;
 SELECT * INTO h FROM public.merchant_accounting_holds WHERE business_id=business FOR UPDATE;
 IF NOT FOUND THEN RAISE EXCEPTION 'enrolled_payment_hold_missing'; END IF;
 IF r.amount IS NULL OR r.amount<=0 OR COALESCE(p.refund_amount,0)+r.amount>p.amount-COALESCE(p.waaiio_delivery_amount,0) THEN RAISE EXCEPTION 'refund_amount_invalid'; END IF;
 IF NOT h.active THEN
  UPDATE public.merchant_accounting_holds SET active=true,epoch=epoch+1,activated_at=clock_timestamp() WHERE business_id=business RETURNING * INTO h;
 END IF;
 total:=COALESCE(p.refund_amount,0)+r.amount;full_refund:=total>=p.amount-COALESCE(p.waaiio_delivery_amount,0);
 INSERT INTO public.refund_accounting_exceptions(refund_id,payment_id,business_id,amount,currency,provider_evidence,membership_evidence_sha256,hold_epoch)
 VALUES(r.id,p.id,business,r.amount,p.currency,jsonb_build_object('gateway',to_jsonb(r)->'gateway','provider_refund_id',to_jsonb(r)->'provider_refund_id','provider_connection_id',to_jsonb(r)->'provider_connection_id','connect_account_id',to_jsonb(r)->'connect_account_id','durable_status',r.status),m.evidence_sha256,h.epoch);
 UPDATE public.payments SET refund_amount=total,refund_reason=r.reason,refunded_at=now(),refunded_by=r.initiated_by,
 status=CASE WHEN full_refund THEN 'refunded'::public.payment_status ELSE status END WHERE id=p.id;
 IF full_refund AND p.booking_id IS NOT NULL THEN UPDATE public.bookings SET deposit_status='refunded' WHERE id=p.booking_id; END IF;
 IF full_refund AND p.reservation_id IS NOT NULL THEN UPDATE public.reservations SET deposit_status='refunded' WHERE id=p.reservation_id; END IF;
 UPDATE public.refunds SET status='success',finalized_at=now() WHERE id=r.id;
 INSERT INTO public.admin_audit_logs(actor_id,action,entity_type,entity_id,details)
 VALUES(r.initiated_by,'refund_accounting_deferred','refund',r.id,jsonb_build_object('business_id',business,'payment_id',p.id,'amount',r.amount,'currency',p.currency,'hold_epoch',h.epoch));
 RETURN jsonb_build_object('finalized',true,'fully_refunded',full_refund,'accounting_status','deferred');
END $function$;

CREATE OR REPLACE FUNCTION private.record_outside_refund(p_event_id uuid, p_admin_id uuid, p_session_id text, p_step_up_id uuid, p_provider_refund_id text, p_provider_status text, p_provider_amount numeric)
 RETURNS jsonb
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO ''
AS $function$
-- M609: goods cap (the Waaiio Delivery part of a payment is never a merchant refund).
-- M572: "Record this refund" for an untaxed reported event, from the provider's own read.
DECLARE v_business uuid; e record; pay record; v_done numeric; v_refund uuid := gen_random_uuid(); fin jsonb;
BEGIN
  SELECT x.business_id INTO v_business FROM public.outside_refund_events x WHERE x.id = p_event_id;
  IF NOT FOUND THEN RAISE EXCEPTION 'outside_refund_not_found'; END IF;
  PERFORM accounting_private.accounting_business_lock(v_business);
  SELECT * INTO e FROM public.outside_refund_events x WHERE x.id = p_event_id FOR UPDATE;
  IF e.state <> 'reported' THEN RETURN jsonb_build_object('status', 'refused', 'reason', 'not_reported', 'state', e.state); END IF;
  IF e.taxed THEN RETURN jsonb_build_object('status', 'refused', 'reason', 'taxed'); END IF;
  IF p_provider_refund_id IS DISTINCT FROM e.provider_refund_id THEN RETURN jsonb_build_object('status', 'refused', 'reason', 'provider_id_mismatch'); END IF;
  IF p_provider_status IS DISTINCT FROM 'succeeded' THEN RETURN jsonb_build_object('status', 'refused', 'reason', 'provider_not_succeeded'); END IF;
  IF p_provider_amount IS DISTINCT FROM e.amount THEN RETURN jsonb_build_object('status', 'refused', 'reason', 'amount_mismatch'); END IF;
  IF private.payment_has_active_refund(e.payment_id) THEN RETURN jsonb_build_object('status', 'refused', 'reason', 'in_app_refund_active'); END IF;
  SELECT x.id, x.amount, x.waaiio_delivery_amount, x.gateway, x.gateway_reference INTO pay FROM public.payments x WHERE x.id = e.payment_id FOR UPDATE;
  SELECT COALESCE(sum(r.amount), 0) INTO v_done FROM public.refunds r
   WHERE r.payment_id = e.payment_id AND r.status IN ('success', 'merchant_obligation', 'merchant_settled', 'admin_resolved');
  IF v_done + e.amount > pay.amount - COALESCE(pay.waaiio_delivery_amount, 0) THEN RETURN jsonb_build_object('status', 'refused', 'reason', 'over_remaining'); END IF;
  PERFORM private.consume_admin_step_up(p_step_up_id, p_admin_id, p_session_id, 'refund_record_outside', p_event_id::text,
    '{"amount":' || to_json(to_char(e.amount, 'FM999999999999990.00'))::text || '}');
  -- Recorded first, so the match trigger leaves this event alone when the refund row carries its id.
  UPDATE public.outside_refund_events
     SET state = 'recorded', recorded_refund_id = NULL, decided_by = p_admin_id, decided_at = now(),
         decision_step_up_id = p_step_up_id, updated_at = now()
   WHERE id = p_event_id;
  INSERT INTO public.refunds (id, payment_id, business_id, amount, reason, status, gateway, gateway_refund_reference,
    refund_type, initiated_by, initiated_by_role, dispatched_at, provider_refund_id, provider_status)
  VALUES (v_refund, e.payment_id, e.business_id, e.amount, 'Refund made outside Waaiio, recorded by an admin',
    'provider_success_unfinalized', e.gateway, e.provider_refund_id,
    CASE WHEN v_done + e.amount >= pay.amount - COALESCE(pay.waaiio_delivery_amount, 0) THEN 'full' ELSE 'partial' END, p_admin_id, 'admin', now(),
    e.provider_refund_id, 'succeeded');
  UPDATE public.outside_refund_events SET recorded_refund_id = v_refund WHERE id = p_event_id;
  fin := public.finalize_refund_execution(v_refund);
  IF (fin->>'finalized') IS DISTINCT FROM 'true' THEN RAISE EXCEPTION 'outside_refund_not_finalized: %', fin->>'reason'; END IF;
  INSERT INTO public.admin_audit_logs (actor_id, action, entity_type, entity_id, details)
  VALUES ((SELECT pr.id FROM public.profiles pr WHERE pr.id = p_admin_id), 'outside_refund_recorded', 'outside_refund_event', p_event_id,
          jsonb_build_object('refund_id', v_refund, 'business_id', e.business_id, 'amount', e.amount, 'step_up_id', p_step_up_id));
  RETURN jsonb_build_object('status', 'recorded', 'refund_id', v_refund);
END
$function$;

CREATE OR REPLACE FUNCTION private.claim_refund_dispatch_gated(p_refund_id uuid, p_recovery_token uuid, p_gate boolean)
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
                 FROM public.claim_refund_dispatch(p_refund_id, p_recovery_token) c;
END
$function$;

CREATE OR REPLACE FUNCTION private.refund_owed_effect(p_refund_id uuid)
 RETURNS numeric
 LANGUAGE plpgsql
 STABLE SECURITY DEFINER
 SET search_path TO ''
AS $function$
-- M609: goods cap (the Waaiio Delivery part of a payment is never a merchant refund).
-- M573: the settlement effect of one refund.
DECLARE
  r record; pay record; f record;
  v_prior numeric; v_new numeric; v_full boolean; v_taxed boolean;
  v_kept numeric; v_fee_delta numeric := 0; v_red numeric; v_target numeric; v_prior_lines numeric;
  v_basis jsonb; v_net numeric; v_gross numeric; v_pct numeric; v_flat numeric; v_prior_net numeric; v_prior_gross numeric;
BEGIN
  SELECT x.id, x.payment_id, x.business_id, x.amount, x.tax_allocation INTO r FROM public.refunds x WHERE x.id = p_refund_id;
  IF NOT FOUND THEN RETURN 0; END IF;
  SELECT x.id, x.amount, x.waaiio_delivery_amount, x.currency, x.refund_amount, x.tax_allocation, x.tax_fee_basis INTO pay
    FROM public.payments x WHERE x.id = r.payment_id;
  IF NOT FOUND THEN RETURN -r.amount; END IF;
  v_taxed := pay.tax_allocation IS NOT NULL;
  IF v_taxed AND (r.tax_allocation IS NULL OR pay.tax_fee_basis IS NULL) THEN RETURN -r.amount; END IF;
  v_prior := COALESCE(pay.refund_amount, 0);
  v_new := v_prior + r.amount;
  v_full := v_new >= pay.amount - COALESCE(pay.waaiio_delivery_amount, 0);

  SELECT COALESCE(sum(x.transaction_amount - CASE WHEN x.waived THEN 0 ELSE x.fee_total END - x.gateway_fee), 0) INTO v_kept
    FROM public.platform_fees x WHERE x.payment_id = pay.id AND x.business_id = r.business_id
     AND x.is_direct_transfer = false AND x.refunded_at IS NULL;

  IF v_full THEN
    v_fee_delta := -v_kept;
    SELECT -COALESCE(sum(x.gateway_fee), 0) INTO v_target FROM public.platform_fees x
     WHERE x.payment_id = pay.id AND x.business_id = r.business_id AND x.is_direct_transfer = false;
  ELSE
    IF v_taxed THEN
      v_basis := pay.tax_fee_basis;
      v_net := (v_basis->>'netAmount')::numeric; v_gross := (v_basis->>'grossAmount')::numeric;
      v_pct := (v_basis->>'percentageMinor')::numeric; v_flat := (v_basis->>'flatMinor')::numeric;
      SELECT COALESCE(sum((x.tax_allocation->>'netAmount')::numeric), 0), COALESCE(sum((x.tax_allocation->>'grossAmount')::numeric), 0)
        INTO v_prior_net, v_prior_gross FROM public.refunds x WHERE x.payment_id = pay.id AND x.status = 'success';
    END IF;
    FOR f IN SELECT x.fee_total, x.fee_percentage, x.fee_flat, x.transaction_amount, x.waived FROM public.platform_fees x
              WHERE x.payment_id = pay.id AND x.business_id = r.business_id AND x.is_direct_transfer = false
                AND x.refunded_at IS NULL LOOP
      CONTINUE WHEN f.transaction_amount <= 0;
      IF v_taxed THEN
        v_red := (CASE WHEN v_net = 0 THEN 0 ELSE
                    round((v_prior_net + (r.tax_allocation->>'netAmount')::numeric) * v_pct / v_net) - round(v_prior_net * v_pct / v_net) END
                  + round((v_prior_gross + (r.tax_allocation->>'grossAmount')::numeric) * v_flat / v_gross) - round(v_prior_gross * v_flat / v_gross)) / 100;
      ELSE
        v_red := round((f.fee_percentage / 100.0 * v_new) + (f.fee_flat::numeric * v_new / f.transaction_amount), 2)
               - round((f.fee_percentage / 100.0 * v_prior) + (f.fee_flat::numeric * v_prior / f.transaction_amount), 2);
      END IF;
      IF NOT f.waived THEN v_fee_delta := v_fee_delta + f.fee_total - greatest(0, f.fee_total - v_red); END IF;
    END LOOP;
    v_target := -v_new;
  END IF;

  IF NOT EXISTS (SELECT 1 FROM public.platform_fees x WHERE x.payment_id = pay.id AND x.business_id = r.business_id
                   AND x.is_direct_transfer = false) THEN
    RETURN v_fee_delta;
  END IF;
  SELECT COALESCE(sum(a.amount), 0) INTO v_prior_lines FROM public.payout_adjustments a
   WHERE a.payment_id = pay.id AND a.business_id = r.business_id AND a.currency = pay.currency
     AND CASE WHEN v_taxed THEN a.tax_refund_id IS NOT NULL ELSE a.tax_refund_id IS NULL END;
  RETURN v_fee_delta + v_target - v_prior_lines;
END
$function$;

CREATE OR REPLACE FUNCTION private.refund_done_effect(p_refund_id uuid)
 RETURNS numeric
 LANGUAGE plpgsql
 STABLE SECURITY DEFINER
 SET search_path TO ''
AS $function$
-- M609: goods cap (the Waaiio Delivery part of a payment is never a merchant refund).
-- M580: what a finished refund did to owed now.
DECLARE r record; pay record; v_lines numeric; v_kept numeric := 0;
BEGIN
  SELECT x.id, x.payment_id, x.business_id, x.created_at INTO r FROM public.refunds x WHERE x.id = p_refund_id;
  IF NOT FOUND THEN RETURN 0; END IF;
  SELECT x.id, x.amount, x.waaiio_delivery_amount, x.refund_amount INTO pay FROM public.payments x WHERE x.id = r.payment_id;
  IF NOT FOUND THEN RETURN 0; END IF;
  SELECT COALESCE(sum(a.amount), 0) INTO v_lines FROM public.payout_adjustments a WHERE a.refund_id = r.id OR a.tax_refund_id = r.id;
  IF COALESCE(pay.refund_amount, 0) >= pay.amount - COALESCE(pay.waaiio_delivery_amount, 0)
     AND NOT EXISTS (SELECT 1 FROM public.refunds r2 WHERE r2.payment_id = pay.id AND r2.status = 'success'
                       AND (r2.created_at, r2.id) > (r.created_at, r.id)) THEN
    SELECT COALESCE(sum(f.transaction_amount - CASE WHEN f.waived THEN 0 ELSE f.fee_total END - f.gateway_fee), 0) INTO v_kept
      FROM public.platform_fees f WHERE f.payment_id = pay.id AND f.business_id = r.business_id AND f.is_direct_transfer = false;
  END IF;
  RETURN v_lines - v_kept;
END
$function$;

CREATE OR REPLACE FUNCTION private.fee_only_sales(p_business_id uuid, p_currency text, p_refund_id uuid)
 RETURNS TABLE(payment_id uuid, refund_id uuid, refund_amount numeric, gateway_fee numeric)
 LANGUAGE plpgsql
 STABLE SECURITY DEFINER
 SET search_path TO ''
AS $function$
-- M609: goods cap (the Waaiio Delivery part of a payment is never a merchant refund).
-- M580: the sales behind a fee-only debt, one row each.
#variable_conflict use_column
DECLARE v_boundary timestamptz;
BEGIN
  SELECT greatest(
    (SELECT max(b.created_at) FROM public.business_payouts b
      WHERE b.business_id = p_business_id AND b.currency = p_currency
        AND (b.status IN ('paid', 'processing', 'review_required') OR (b.status = 'approved' AND b.transfer_method IS NOT NULL)
             OR (b.status = 'rejected' AND b.withheld_at IS NOT NULL AND b.released_at IS NULL))),
    (SELECT max(f.created_at) FROM public.platform_fees f JOIN public.payments pay ON pay.id = f.payment_id
      WHERE f.business_id = p_business_id AND f.is_direct_transfer = false AND f.refunded_at IS NULL
        AND pay.business_id = p_business_id AND pay.currency = p_currency
        AND NOT EXISTS (SELECT 1 FROM public.refunds r WHERE r.payment_id = pay.id
          AND (r.id = p_refund_id
               OR (r.status = 'pending' AND (r.dispatched_at IS NOT NULL OR r.approved_at IS NOT NULL))
               OR r.status IN ('provider_pending', 'provider_ambiguous', 'provider_success_unfinalized', 'awaiting_approval')))),
    (SELECT max(a.created_at) FROM public.payout_adjustments a
      WHERE a.business_id = p_business_id AND a.currency = p_currency AND a.write_off_id IS NOT NULL))
    INTO v_boundary;
  RETURN QUERY
  SELECT pay.id, c.id, c.amount, COALESCE(sum(f.gateway_fee), 0)
    FROM public.payments pay
    JOIN public.platform_fees f ON f.payment_id = pay.id AND f.business_id = p_business_id AND f.is_direct_transfer = false
    CROSS JOIN LATERAL (
      SELECT r.id, r.amount FROM public.refunds r
       WHERE r.payment_id = pay.id AND r.business_id = p_business_id
         AND r.created_at > COALESCE(v_boundary, '-infinity'::timestamptz)
         AND (
           -- Finished: the latest succeeded refund of a fully refunded sale.
           (r.status = 'success' AND COALESCE(pay.refund_amount, 0) >= pay.amount - COALESCE(pay.waaiio_delivery_amount, 0)
            AND NOT EXISTS (SELECT 1 FROM public.refunds r2 WHERE r2.payment_id = pay.id AND r2.status = 'success'
                              AND (r2.created_at, r2.id) > (r.created_at, r.id)))
           -- Unfinished, waiting, approved, or this refund: it completes the sale.
           OR ((r.id = p_refund_id
                OR (r.status = 'pending' AND (r.dispatched_at IS NOT NULL OR r.approved_at IS NOT NULL))
                OR r.status IN ('provider_pending', 'provider_ambiguous', 'provider_success_unfinalized', 'awaiting_approval'))
               AND COALESCE(pay.refund_amount, 0) + r.amount >= pay.amount - COALESCE(pay.waaiio_delivery_amount, 0)))
       ORDER BY r.created_at DESC, r.id DESC
       LIMIT 1) c
   WHERE pay.business_id = p_business_id AND pay.currency = p_currency
     AND NOT private.sale_paid_out(pay.id)
   GROUP BY pay.id, c.id, c.amount;
END
$function$;

CREATE OR REPLACE FUNCTION private.refund_debt_email(p_refund_id uuid)
 RETURNS jsonb
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO ''
AS $function$
-- M609: goods cap (the Waaiio Delivery part of a payment is never a merchant refund).
-- M581: W13 or N32 for one refund.
DECLARE r record; pay record; f jsonb; v_debt numeric; v_effect numeric; v_full boolean; v_fee numeric; v_rows integer; v_base jsonb; v_bank numeric;
  v_on timestamptz; v_held jsonb;
BEGIN
  SELECT x.id, x.payment_id, x.business_id, x.amount, x.status,
         COALESCE(x.accepted_at, x.finalized_at, x.dispatched_at, x.created_at) AS accepted_at INTO r FROM public.refunds x WHERE x.id = p_refund_id;
  IF NOT FOUND OR r.status NOT IN ('success', 'provider_pending', 'provider_success_unfinalized') THEN
    RETURN jsonb_build_object('kind', NULL);
  END IF;
  SELECT x.id, x.amount, x.waaiio_delivery_amount, x.currency, x.refund_amount INTO pay FROM public.payments x WHERE x.id = r.payment_id;
  IF NOT FOUND OR pay.currency IS NULL OR pay.currency !~ '^[A-Z]{3}$' THEN RETURN jsonb_build_object('kind', NULL); END IF;
  SELECT COALESCE(sum(fe.gateway_fee), 0), count(*) INTO v_fee, v_rows
    FROM public.platform_fees fe WHERE fe.payment_id = pay.id AND fe.business_id = r.business_id AND fe.is_direct_transfer = false;
  -- Not a Waaiio-held sale: never a debt email (the app records it as checked).
  IF v_rows = 0 THEN
    RETURN jsonb_build_object('kind', NULL, 'reason', 'not_held', 'refund_id', r.id, 'business_id', r.business_id, 'currency', pay.currency);
  END IF;
  v_base := jsonb_build_object('refund_id', r.id, 'business_id', r.business_id, 'currency', pay.currency, 'refund_amount', r.amount, 'fee', v_fee);
  -- Accepted by the provider before payouts were switched on: the switch-on email covers it.
  v_on := (SELECT m.claimed_at FROM public.payout_email_marks m WHERE m.kind = 'payouts_on');
  IF v_on IS NULL OR r.accepted_at < v_on THEN RETURN v_base || jsonb_build_object('kind', NULL, 'reason', 'before_payouts_on'); END IF;
  f := private.payout_figures(r.business_id, pay.currency);
  IF f ? 'refused' THEN RETURN v_base || jsonb_build_object('kind', NULL, 'refused', f->>'refused'); END IF;
  v_debt := (f->>'debt_view')::numeric;
  IF r.status = 'success' THEN
    v_effect := private.refund_done_effect(r.id);
    v_full := COALESCE(pay.refund_amount, 0) >= pay.amount - COALESCE(pay.waaiio_delivery_amount, 0);
  ELSE
    v_effect := private.refund_owed_effect(r.id);
    v_full := COALESCE(pay.refund_amount, 0) + r.amount >= pay.amount - COALESCE(pay.waaiio_delivery_amount, 0);
  END IF;
  IF v_debt >= 0 OR v_effect >= 0 THEN RETURN v_base || jsonb_build_object('kind', NULL); END IF;
  SELECT COALESCE(sum(b.net_amount), 0), COALESCE(jsonb_agg(b.id ORDER BY b.id), '[]'::jsonb) INTO v_bank, v_held FROM public.business_payouts b
   WHERE b.business_id = r.business_id AND b.currency = pay.currency AND b.status = 'approved' AND b.transfer_method = 'manual_bank';
  IF v_debt + v_bank >= 0 THEN
    RETURN v_base || jsonb_build_object('kind', NULL, 'reason', 'bank_payout_unanswered', 'held_by', v_held);
  END IF;
  v_base := v_base || jsonb_build_object('debt', -v_debt);
  IF private.sale_paid_out(pay.id) THEN RETURN v_base || jsonb_build_object('kind', 'W13'); END IF;
  IF v_full AND v_debt + private.fee_only_allowance(r.business_id, pay.currency, r.id) >= 0 THEN
    RETURN v_base || jsonb_build_object('kind', 'N32');
  END IF;
  RETURN v_base || jsonb_build_object('kind', NULL);
END
$function$;

CREATE OR REPLACE FUNCTION private.refund_preview(p_payment_id uuid, p_business_id uuid, p_amount numeric)
 RETURNS jsonb
 LANGUAGE plpgsql
 STABLE SECURITY DEFINER
 SET search_path TO ''
AS $function$
-- M609: goods cap (the Waaiio Delivery part of a payment is never a merchant refund).
-- M580: refund preview for one payment and amount.
DECLARE pay record; v_prior numeric; v_held boolean; v_provider numeric; v_fee numeric; v_waived boolean; v_lines numeric;
BEGIN
  IF p_payment_id IS NULL OR p_business_id IS NULL OR p_amount IS NULL OR p_amount <= 0 THEN RAISE EXCEPTION 'refund_preview_invalid'; END IF;
  SELECT x.id, x.amount, x.waaiio_delivery_amount, x.currency, x.refund_amount, x.tax_allocation INTO pay
    FROM public.payments x WHERE x.id = p_payment_id AND x.business_id = p_business_id;
  IF NOT FOUND THEN RAISE EXCEPTION 'refund_preview_invalid'; END IF;
  v_prior := COALESCE(pay.refund_amount, 0);
  SELECT count(*) > 0, COALESCE(sum(f.gateway_fee), 0), COALESCE(sum(CASE WHEN f.waived THEN 0 ELSE f.fee_total END), 0),
         COALESCE(bool_and(f.waived), false)
    INTO v_held, v_provider, v_fee, v_waived
    FROM public.platform_fees f WHERE f.payment_id = pay.id AND f.business_id = p_business_id AND f.is_direct_transfer = false;
  IF NOT v_held THEN RETURN jsonb_build_object('held', false, 'currency', pay.currency); END IF;
  SELECT COALESCE(sum(a.amount), 0) INTO v_lines FROM public.payout_adjustments a
   WHERE a.payment_id = pay.id AND a.business_id = p_business_id AND a.currency = pay.currency AND a.write_off_id IS NULL
     AND CASE WHEN pay.tax_allocation IS NOT NULL THEN a.tax_refund_id IS NOT NULL ELSE a.tax_refund_id IS NULL END;
  RETURN jsonb_build_object(
    'held', true, 'currency', pay.currency,
    'full', v_prior + p_amount >= pay.amount - COALESCE(pay.waaiio_delivery_amount, 0),
    'partly_refunded_before', v_prior > 0,
    'provider_fee', v_provider,
    'fee_recorded', v_provider > 0,
    'waived', v_waived,
    'waaiio_fee_returned', CASE WHEN v_waived THEN 0 ELSE greatest(0, v_fee - greatest(0, v_lines + v_prior)) END);
END
$function$;

CREATE OR REPLACE FUNCTION private.payment_has_active_refund(p_payment_id uuid)
 RETURNS boolean
 LANGUAGE sql
 STABLE SECURITY DEFINER
 SET search_path TO ''
AS $function$
-- M609: goods cap (the Waaiio Delivery part of a payment is never a merchant refund).
  -- M572: an in-app refund still in progress on this payment.
  SELECT EXISTS (SELECT 1 FROM public.refunds r WHERE r.payment_id = p_payment_id
                   AND r.status IN ('pending', 'provider_pending', 'provider_ambiguous', 'provider_success_unfinalized', 'awaiting_approval'))
  -- M609: a Waaiio Delivery refund still in progress also counts, so a provider refund event that arrives before it
  -- saves its provider id is deferred (never reported as the shop's outside refund) and no second send starts.
  OR EXISTS (SELECT 1 FROM public.waaiio_delivery_refunds d WHERE d.payment_id = p_payment_id
               AND d.status IN ('pending', 'dispatched', 'provider_pending', 'provider_ambiguous'));
$function$;

CREATE OR REPLACE FUNCTION private.report_outside_refund(p_gateway text, p_provider_refund_id text, p_payment_id uuid, p_amount numeric)
 RETURNS jsonb
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO ''
AS $function$
-- M609: goods cap (the Waaiio Delivery part of a payment is never a merchant refund).
-- M572: store a verified provider refund event of a Waaiio-held sale, once.
DECLARE pay record; e record; v_refund uuid; v_state text; v_id uuid;
BEGIN
  IF p_gateway IS NULL OR btrim(p_gateway) = '' OR p_provider_refund_id IS NULL OR btrim(p_provider_refund_id) = ''
     OR p_payment_id IS NULL OR p_amount IS NULL OR p_amount <= 0 THEN
    RAISE EXCEPTION 'outside_refund_invalid';
  END IF;
  SELECT x.id, x.business_id, x.currency, x.tax_allocation IS NOT NULL AS taxed INTO pay FROM public.payments x WHERE x.id = p_payment_id;
  IF NOT FOUND THEN RAISE EXCEPTION 'outside_refund_payment_not_found'; END IF;
  -- Waaiio-held is decided by the sale's own fee row; others keep today's handling.
  IF NOT EXISTS (SELECT 1 FROM public.platform_fees fr WHERE fr.payment_id = pay.id
                   AND fr.business_id = pay.business_id AND fr.is_direct_transfer = false) THEN
    RETURN jsonb_build_object('state', 'not_held');
  END IF;
  IF pay.currency IS NULL OR pay.currency !~ '^[A-Z]{3}$' THEN RAISE EXCEPTION 'outside_refund_currency_review'; END IF;
  PERFORM accounting_private.accounting_business_lock(pay.business_id);
  SELECT x.id, x.state INTO e FROM public.outside_refund_events x
   WHERE x.gateway = p_gateway AND x.provider_refund_id = p_provider_refund_id FOR UPDATE;
  IF FOUND THEN RETURN jsonb_build_object('state', e.state, 'event_id', e.id, 'replay', true); END IF;

  -- M609: a Waaiio Delivery refund is Waaiio's own refund, never the shop's outside refund: no event is stored.
  IF EXISTS (SELECT 1 FROM public.waaiio_delivery_refunds d WHERE d.gateway = p_gateway AND d.provider_refund_id = p_provider_refund_id) THEN
    RETURN jsonb_build_object('state', 'waaiio_delivery', 'replay', false);
  END IF;
  SELECT r.id INTO v_refund FROM public.refunds r WHERE r.gateway = p_gateway AND r.provider_refund_id = p_provider_refund_id;
  v_state := CASE WHEN v_refund IS NOT NULL THEN 'matched'
                  WHEN private.payment_has_active_refund(pay.id) THEN 'deferred'
                  ELSE 'reported' END;
  INSERT INTO public.outside_refund_events (gateway, provider_refund_id, payment_id, business_id, currency, amount, taxed,
    state, matched_refund_id, reported_at)
  VALUES (p_gateway, p_provider_refund_id, pay.id, pay.business_id, pay.currency, p_amount, pay.taxed,
    v_state, v_refund, CASE WHEN v_state = 'reported' THEN now() END)
  RETURNING id INTO v_id;
  IF v_state = 'reported' THEN PERFORM private.stop_payouts_for_event(v_id); END IF;
  RETURN jsonb_build_object('state', v_state, 'event_id', v_id, 'replay', false);
END
$function$;

CREATE OR REPLACE FUNCTION private.rematch_outside_events(p_payment_id uuid)
 RETURNS integer
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO ''
AS $function$
-- M609: goods cap (the Waaiio Delivery part of a payment is never a merchant refund).
-- M572: re-match deferred outside refund events.
DECLARE v_business uuid; e record; v_refund uuid; n integer := 0;
BEGIN
  SELECT x.business_id INTO v_business FROM public.payments x WHERE x.id = p_payment_id;
  IF NOT FOUND THEN RETURN 0; END IF;
  PERFORM accounting_private.accounting_business_lock(v_business);
  FOR e IN SELECT x.id, x.gateway, x.provider_refund_id FROM public.outside_refund_events x
            WHERE x.payment_id = p_payment_id AND x.state = 'deferred' ORDER BY x.created_at, x.id FOR UPDATE LOOP
    SELECT r.id INTO v_refund FROM public.refunds r WHERE r.gateway = e.gateway AND r.provider_refund_id = e.provider_refund_id;
    -- M609: the event is a Waaiio Delivery refund (Waaiio's own): closed, never reported against the shop.
    IF v_refund IS NULL AND EXISTS (SELECT 1 FROM public.waaiio_delivery_refunds d
                                     WHERE d.gateway = e.gateway AND d.provider_refund_id = e.provider_refund_id) THEN
      UPDATE public.outside_refund_events SET state = 'closed', close_reason = 'waaiio_delivery_refund', decided_at = now(), updated_at = now()
       WHERE id = e.id;
      n := n + 1;
    ELSIF v_refund IS NOT NULL THEN
      UPDATE public.outside_refund_events SET state = 'matched', matched_refund_id = v_refund, updated_at = now() WHERE id = e.id;
      n := n + 1;
    ELSIF NOT private.payment_has_active_refund(p_payment_id) THEN
      UPDATE public.outside_refund_events SET state = 'reported', reported_at = now(), updated_at = now() WHERE id = e.id;
      PERFORM private.stop_payouts_for_event(e.id);
      n := n + 1;
    END IF;
  END LOOP;
  RETURN n;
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
     WHERE f.refunded_at IS NULL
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

-- The modern refund accounting (every payment not enrolled in the legacy hold, so every Waaiio Delivery payment):
-- a refund of all the goods is full, as in finalize_refund_execution's legacy branch above (r3.1 §5.7, NR4, AT-14 (b)).
CREATE OR REPLACE FUNCTION accounting_private.finalize_refund_accounting_modern(p_refund_id uuid)
 RETURNS jsonb
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO ''
AS $function$
-- M609: goods cap (the Waaiio Delivery part of a payment is never a merchant refund).
DECLARE
  v_refund RECORD; v_payment RECORD;
  v_new_refund_amount NUMERIC; v_prior_refund_amount NUMERIC; v_is_fully_refunded BOOLEAN;
  v_fee_entity_col TEXT; v_fee_entity_val UUID;
  v_fee RECORD; v_fee_reduction NUMERIC;
  v_payment_currency VARCHAR(3);
  v_legacy_fee_id UUID;
  v_legacy_fee_count INTEGER;
  v_entity_payment_count INTEGER;
  v_linked_only BOOLEAN := false;
  v_linked_count integer;
  v_tax_prior_net numeric; v_tax_prior_gross numeric;
  v_tax_net numeric; v_tax_gross numeric; v_tax_basis jsonb;
  v_tax_percentage numeric; v_tax_flat numeric;
  v_tax_adjustment_target numeric; v_tax_adjustment_prior numeric;
  v_line_target numeric; v_line_prior numeric;
BEGIN
  SELECT r.* INTO v_refund FROM public.refunds r WHERE r.id = p_refund_id FOR UPDATE;
  IF NOT FOUND THEN RETURN jsonb_build_object('finalized', false, 'reason', 'refund_not_found'); END IF;
  IF v_refund.status = 'success' THEN RETURN jsonb_build_object('finalized', true, 'reason', 'already_finalized'); END IF;
  IF v_refund.status != 'provider_success_unfinalized' THEN
    RETURN jsonb_build_object('finalized', false, 'reason', 'invalid_state', 'current_status', v_refund.status);
  END IF;

  SELECT p.* INTO v_payment FROM public.payments p WHERE p.id = v_refund.payment_id FOR UPDATE;
  IF NOT FOUND THEN RETURN jsonb_build_object('finalized', false, 'reason', 'payment_not_found'); END IF;

  IF v_payment.business_id IS DISTINCT FROM v_refund.business_id THEN
    RAISE EXCEPTION 'refund_business_mismatch' USING ERRCODE='P0001';
  END IF;
  v_payment_currency := v_payment.currency;
  IF v_payment_currency IS NULL OR v_payment_currency !~ '^[A-Z]{3}$' THEN
    RAISE EXCEPTION 'refund_currency_unclassified' USING ERRCODE='P0001';
  END IF;
  -- Advisory lock: serializes against confirm_manual_settlement for this business.
  PERFORM pg_advisory_xact_lock(hashtext('payout_settle:' || v_refund.business_id::text));

  IF v_payment.tax_allocation IS NOT NULL THEN
    IF v_refund.tax_allocation IS NULL OR v_payment.tax_fee_basis IS NULL THEN
      RAISE EXCEPTION 'tax_refund_fee_basis_required';
    END IF;
    v_tax_basis:=v_payment.tax_fee_basis;
    v_tax_net:=(v_tax_basis->>'netAmount')::numeric;
    v_tax_gross:=(v_tax_basis->>'grossAmount')::numeric;
    v_tax_percentage:=(v_tax_basis->>'percentageMinor')::numeric;
    v_tax_flat:=(v_tax_basis->>'flatMinor')::numeric;
    SELECT COALESCE(sum((tax_allocation->>'netAmount')::numeric),0),
      COALESCE(sum((tax_allocation->>'grossAmount')::numeric),0)
      INTO v_tax_prior_net,v_tax_prior_gross FROM public.refunds
      WHERE payment_id=v_payment.id AND status='success';
  END IF;

  v_prior_refund_amount := COALESCE(v_payment.refund_amount, 0);
  v_new_refund_amount := v_prior_refund_amount + v_refund.amount;
  -- M609: a refund of all the goods is a full refund (the Waaiio Delivery part is Waaiio's money, refunded
  -- apart): the payment is refunded, the fee row refunded and the line is minus the goods' provider fee.
  v_is_fully_refunded := v_new_refund_amount >= v_payment.amount - COALESCE(v_payment.waaiio_delivery_amount, 0);

  UPDATE public.payments
  SET refund_amount = v_new_refund_amount, refund_reason = v_refund.reason,
      refunded_at = now(), refunded_by = v_refund.initiated_by,
      status = CASE WHEN v_is_fully_refunded THEN 'refunded'::public.payment_status ELSE status END
  WHERE id = v_refund.payment_id;

  IF v_is_fully_refunded AND v_payment.booking_id IS NOT NULL THEN
    UPDATE public.bookings SET deposit_status = 'refunded' WHERE id = v_payment.booking_id;
  END IF;
  IF v_is_fully_refunded AND v_payment.reservation_id IS NOT NULL THEN
    UPDATE public.reservations SET deposit_status = 'refunded' WHERE id = v_payment.reservation_id;
  END IF;

  -- Scope fee reversal to the original payment. Legacy fees with a NULL
  -- payment_id may be used only when there is exactly one fee and one payment
  -- for the same business and whitelisted entity. Do not backfill payment_id.
  IF v_payment.booking_id IS NOT NULL THEN
    v_fee_entity_col := 'booking_id'; v_fee_entity_val := v_payment.booking_id;
  ELSIF v_payment.invoice_id IS NOT NULL THEN
    v_fee_entity_col := 'invoice_id'; v_fee_entity_val := v_payment.invoice_id;
  ELSIF v_payment.order_id IS NOT NULL THEN
    v_fee_entity_col := 'order_id'; v_fee_entity_val := v_payment.order_id;
  END IF;

  IF EXISTS(SELECT 1 FROM public.merchant_accounting_holds WHERE business_id=v_refund.business_id AND active)
  AND EXISTS(SELECT 1 FROM public.platform_fees WHERE payment_id=v_payment.id AND is_direct_transfer=false) THEN
    SELECT count(*) INTO v_linked_count FROM public.platform_fees WHERE payment_id=v_payment.id;
    IF v_linked_count<>1 OR EXISTS(SELECT 1 FROM public.platform_fees WHERE payment_id=v_payment.id
      AND (business_id IS DISTINCT FROM v_refund.business_id OR is_direct_transfer IS DISTINCT FROM false)) THEN
      RAISE EXCEPTION 'refund_strict_linked_proof_required';
    END IF;
    IF v_fee_entity_col IS NOT NULL THEN
      EXECUTE format('SELECT count(*) FROM public.platform_fees WHERE %I=$1 AND (business_id IS DISTINCT FROM $2 OR is_direct_transfer IS DISTINCT FROM false)',v_fee_entity_col)
      INTO v_linked_count USING v_fee_entity_val,v_refund.business_id;
      IF v_linked_count<>0 THEN RAISE EXCEPTION 'refund_strict_linked_proof_required'; END IF;
    END IF;
    v_linked_only:=true;
  END IF;
  IF v_fee_entity_col IS NOT NULL AND NOT v_linked_only THEN
    EXECUTE format('SELECT COUNT(*) FROM public.payments WHERE business_id=$1 AND %I=$2',v_fee_entity_col)
      INTO v_entity_payment_count USING v_refund.business_id,v_fee_entity_val;
    EXECUTE format('SELECT COUNT(*),MIN(id::text)::uuid FROM public.platform_fees WHERE business_id=$1 AND %I=$2 AND payment_id IS NULL',v_fee_entity_col)
      INTO v_legacy_fee_count,v_legacy_fee_id USING v_refund.business_id,v_fee_entity_val;
    IF v_legacy_fee_count > 0 AND
       (v_legacy_fee_count <> 1 OR v_entity_payment_count <> 1) THEN
      RAISE EXCEPTION 'refund_fee_payment_provenance_required' USING ERRCODE='P0001';
    END IF;
  END IF;

  IF v_is_fully_refunded THEN
    UPDATE public.platform_fees SET fee_total=0,refunded_at=now()
    WHERE business_id=v_refund.business_id
      AND (payment_id=v_payment.id OR id=v_legacy_fee_id)
      AND refunded_at IS NULL;
  ELSE
    FOR v_fee IN SELECT id,fee_total,fee_percentage,fee_flat,transaction_amount
      FROM public.platform_fees
      WHERE business_id=v_refund.business_id
        AND (payment_id=v_payment.id OR id=v_legacy_fee_id)
        AND refunded_at IS NULL
    LOOP
      IF v_fee.transaction_amount > 0 THEN
        IF v_payment.tax_allocation IS NOT NULL THEN
          -- Allocate original charged components, not a fresh rate. Percentage
          -- follows refunded net; the existing proportional flat policy follows
          -- gross. Cumulative rounding reconciles exactly on the final refund.
          v_fee_reduction := (
            CASE WHEN v_tax_net=0 THEN 0 ELSE
              round((v_tax_prior_net+(v_refund.tax_allocation->>'netAmount')::numeric)*v_tax_percentage/v_tax_net)
                -round(v_tax_prior_net*v_tax_percentage/v_tax_net) END
            +round((v_tax_prior_gross+(v_refund.tax_allocation->>'grossAmount')::numeric)*v_tax_flat/v_tax_gross)
                -round(v_tax_prior_gross*v_tax_flat/v_tax_gross)
          )/100;
        ELSE
          -- M570: one refund line. The reduction is worked out from the total
          -- refunded so far and rounded once to the cent, so several part
          -- refunds take off exactly what one refund of their sum would.
          -- (M550: cent rounding is kept; this marker lets M550 re-run as a no-op.)
          v_fee_reduction := ROUND(
              (v_fee.fee_percentage / 100.0 * v_new_refund_amount)
              + (v_fee.fee_flat::NUMERIC * v_new_refund_amount / v_fee.transaction_amount), 2)
            - ROUND(
              (v_fee.fee_percentage / 100.0 * v_prior_refund_amount)
              + (v_fee.fee_flat::NUMERIC * v_prior_refund_amount / v_fee.transaction_amount), 2);
        END IF;
        UPDATE public.platform_fees
        SET fee_total=GREATEST(0,fee_total-v_fee_reduction)
        WHERE id=v_fee.id;
      END IF;
    END LOOP;
  END IF;

  IF EXISTS (SELECT 1 FROM public.platform_fees f WHERE
    (f.payment_id=v_payment.id OR f.id=v_legacy_fee_id)
    AND f.business_id=v_refund.business_id AND f.is_direct_transfer=false) THEN
    IF v_payment.tax_allocation IS NOT NULL THEN
      -- Partial refunds retain the fee row, so remove refunded gross once.
      -- Full refunds exclude that row entirely; only the retained gateway cost
      -- remains a liability. Reconcile by append-only delta, including reversals
      -- of earlier partial-refund adjustments when the final refund completes.
      IF v_is_fully_refunded THEN
        SELECT -COALESCE(sum(f.gateway_fee),0) INTO v_tax_adjustment_target
        FROM public.platform_fees f WHERE f.payment_id=v_payment.id
          AND f.business_id=v_refund.business_id AND f.is_direct_transfer=false;
      ELSE v_tax_adjustment_target := -v_new_refund_amount;
      END IF;
      SELECT COALESCE(sum(a.amount),0) INTO v_tax_adjustment_prior
      FROM public.payout_adjustments a WHERE a.payment_id=v_payment.id
        AND a.business_id=v_refund.business_id AND a.currency=v_payment_currency
        AND a.tax_refund_id IS NOT NULL;
      INSERT INTO public.payout_adjustments(business_id,payment_id,amount,reason,currency,tax_refund_id)
      VALUES(v_refund.business_id,v_payment.id,v_tax_adjustment_target-v_tax_adjustment_prior,
        'Tax refund settlement reconciliation',v_payment_currency,v_refund.id);
    ELSE
      -- Same settlement without merchant tax, whatever the payout state. A part
      -- refund keeps the fee row (with its reduced Waaiio fee), so the sale's
      -- lines add up to -(total refunded). A full refund excludes the fee row,
      -- so the sale's lines add up to -(recorded provider fee). The new line is
      -- that target minus every earlier non-tax line of the sale, including an
      -- older period-matched line.
      IF v_is_fully_refunded THEN
        SELECT -COALESCE(sum(f.gateway_fee),0) INTO v_line_target
        FROM public.platform_fees f WHERE (f.payment_id=v_payment.id OR f.id=v_legacy_fee_id)
          AND f.business_id=v_refund.business_id AND f.is_direct_transfer=false;
      ELSE v_line_target := -v_new_refund_amount;
      END IF;
      SELECT COALESCE(sum(a.amount),0) INTO v_line_prior
      FROM public.payout_adjustments a WHERE a.payment_id=v_payment.id
        AND a.business_id=v_refund.business_id AND a.currency=v_payment_currency
        AND a.tax_refund_id IS NULL;
      INSERT INTO public.payout_adjustments(business_id,payment_id,amount,reason,currency,refund_id)
      VALUES(v_refund.business_id,v_payment.id,v_line_target-v_line_prior,
        'Refund settlement',v_payment_currency,v_refund.id);
    END IF;
  END IF;
  UPDATE public.refunds SET status = 'success', finalized_at = now() WHERE id = p_refund_id;
  RETURN jsonb_build_object('finalized', true, 'fully_refunded', v_is_fully_refunded);
END;
$function$;

-- M604's quote binding: no quote is bound to an order while the platform switch is off (WD-B8; the payment guard
-- above refuses a delivery payment then too).
CREATE OR REPLACE FUNCTION private.wdq_attach_quote(p_quote_id uuid, p_order_id uuid, p_business_id uuid)
 RETURNS jsonb
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO ''
AS $function$
-- M609: platform switch (no quote is bound to an order while Waaiio Delivery is off).
DECLARE q record; l record; o record; v_blockers text[];
BEGIN
  IF COALESCE(private.wd_setting('waaiio_delivery_enabled') = 'true'::jsonb, false) IS NOT TRUE THEN
    RAISE EXCEPTION 'wd_attach_refused: platform_off';
  END IF;
  SELECT * INTO q FROM public.delivery_quotes WHERE id = p_quote_id FOR UPDATE;
  IF NOT FOUND OR q.business_id IS DISTINCT FROM p_business_id THEN RAISE EXCEPTION 'wd_attach_refused: quote_not_found'; END IF;
  IF q.voided_at IS NOT NULL THEN RAISE EXCEPTION 'wd_attach_refused: quote_voided'; END IF;
  IF q.used_by_payment_id IS NOT NULL THEN RAISE EXCEPTION 'wd_attach_refused: quote_used'; END IF;
  IF q.expires_at <= now() THEN RAISE EXCEPTION 'wd_attach_refused: quote_expired'; END IF;
  IF q.order_id IS NOT NULL THEN RAISE EXCEPTION 'wd_attach_refused: quote_has_order'; END IF;
  SELECT od.id, od.business_id, od.total_amount, od.delivery_phone INTO o FROM public.orders od WHERE od.id = p_order_id FOR UPDATE;
  IF NOT FOUND OR o.business_id IS DISTINCT FROM p_business_id THEN RAISE EXCEPTION 'wd_attach_refused: order_not_found'; END IF;
  IF EXISTS (SELECT 1 FROM public.waaiio_delivery_orders w WHERE w.order_id = p_order_id) THEN
    RAISE EXCEPTION 'wd_attach_refused: order_has_delivery';
  END IF;
  -- The quote was made for this order's customer.
  IF pg_catalog.regexp_replace(COALESCE(o.delivery_phone, ''), '[^0-9]', '', 'g') IS DISTINCT FROM q.customer_phone THEN
    RAISE EXCEPTION 'wd_attach_refused: other_customer';
  END IF;
  -- The goods value of the order (naira, the unit of orders.total_amount) must equal what the quote was made for.
  IF pg_catalog.round(o.total_amount * 100) IS DISTINCT FROM q.goods_minor THEN
    RAISE EXCEPTION 'wd_attach_refused: goods_changed';
  END IF;
  v_blockers := private.wdq_checkout_blockers(p_business_id, q.customer_phone, q.goods_minor, p_order_id, now());
  IF cardinality(v_blockers) > 0 THEN
    RAISE EXCEPTION 'wd_attach_refused: %', array_to_string(v_blockers, ',');
  END IF;
  SELECT * INTO l FROM public.business_pickup_locations WHERE id = q.pickup_location_id;
  IF l.status IS DISTINCT FROM 'approved' THEN RAISE EXCEPTION 'wd_attach_refused: pickup_changed'; END IF;
  UPDATE public.delivery_quotes SET order_id = p_order_id WHERE id = q.id;
  INSERT INTO public.waaiio_delivery_orders (order_id, business_id, quote_id, pickup_location_id, pickup_address, pickup_lat,
    pickup_lng, pickup_notes, pickup_phone, dropoff_formatted, dropoff_area, dropoff_lat, dropoff_lng, dropoff_notes,
    road_tenths_km, fee_minor, rider_pay_minor, currency, tariff_id, tariff_version)
  VALUES (p_order_id, p_business_id, q.id, l.id, l.formatted_address, l.lat, l.lng, l.notes, l.pickup_phone,
    q.dropoff_formatted, q.dropoff_area, q.dropoff_lat, q.dropoff_lng, q.dropoff_notes, q.road_tenths_km, q.fee_minor,
    q.rider_pay_minor, q.currency, q.tariff_id, q.tariff_version);
  UPDATE public.orders SET delivery_address = q.dropoff_formatted WHERE id = p_order_id;
  RETURN jsonb_build_object('order_id', p_order_id, 'quote_id', q.id, 'fee_minor', q.fee_minor,
    'delivery_address', q.dropoff_formatted);
END;
$function$;

-- 6.10 The restated functions keep their owner, ACL, SECURITY DEFINER, search_path, volatility and result type.
DO $m609_post$
DECLARE b record; a record;
BEGIN
  FOR b IN SELECT * FROM pg_temp.m609_before LOOP
    SELECT p.prokind, p.prosecdef, p.proconfig, p.proowner, p.proacl::text AS acl, p.pronamespace, p.provolatile, p.prorettype,
           p.proretset, p.prosrc
      INTO a FROM pg_proc p WHERE p.oid = b.sig::regprocedure;
    IF (a.prokind, a.prosecdef, a.proconfig, a.proowner, a.acl, a.pronamespace, a.provolatile, a.prorettype, a.proretset)
       IS DISTINCT FROM (b.prokind, b.prosecdef, b.proconfig, b.proowner, b.acl, b.pronamespace, b.provolatile, b.prorettype, b.proretset)
       OR a.prosrc NOT LIKE '%-- M609: %' THEN
      RAISE EXCEPTION 'M609: % changed more than its body', b.sig;
    END IF;
  END LOOP;
END $m609_post$;
DROP TABLE pg_temp.m609_before;

COMMIT;
