-- #1201 web shop bank transfer, first (inert) database authority.
-- No public admission RPC or application EXECUTE grant. Proof authority, verified
-- recovery, provider integration and merchant late-money resolution follow separately.
BEGIN;
SET LOCAL lock_timeout = '5s';
LOCK TABLE public.orders IN SHARE ROW EXCLUSIVE MODE;
DO $m640_before$
DECLARE v record; v_proc pg_catalog.pg_proc%ROWTYPE;
BEGIN
  FOR v IN SELECT * FROM (VALUES
    ('public.submit_transfer_proof(uuid,uuid,text,text,text,jsonb,boolean)',ARRAY['ed10d9c8f2482aab5895155686c1b672e9e586d94c51c3814032533bddfdad6b','f0d3317add93cc261cbc4a6bc1f9f470fe8a8ac6db7cc1c44aab72e1872c7ad2']::text[]),
    ('public.confirm_order_transfer_atomic(uuid,uuid,uuid,uuid,boolean)',ARRAY['362c3b0f3f18247b6e674838df8967ddbe2f09af6efd1aeb5f75ae24435bdb2c','cc980d76b4f913be0752cd6a631e2fcbfb2969d48035d26d000831acafb10824']::text[]),
    ('public.reject_order_transfer_atomic(uuid,uuid,uuid,text)',ARRAY['b2e7e3c478236326ecb6af24dd5ecda2b4f60c783405e6fc5b805b0d5ca01a09','d82aa381938fadce437d7b516c07af5ae3f521380f8cb14b6ebc9d0ebdaa7bef']::text[]),
    ('public.cancel_stale_order_atomic(uuid)',ARRAY['afe18b31e9e89175c76d44599e216d353c56017f1d44f1f01f5a9da63d8f3bd2','55263f3735a05e10e511aaf44f1d280a05aef1c376cf88f444dbd20aae324320']::text[]),
    ('public.cancel_order_immediate(uuid,text)',ARRAY['d0527bb3ef8bb2b087c691696901339cb0de19ff4dda38526d87acfe06feebb8','e59d0e14e087d753780954a2bc27436772b17ab32c960b7f3c24fd339b3fd5f5']::text[]),
    ('public.apply_order_stock_once(uuid,uuid,boolean)',ARRAY['d427d0e7482adb343d378cf34369e0e3aa0b18d0d03a8360cab65278220e5f98','53430561fc2bff8cf91d378c9ec651d8608e8f74e6b3ad84f6c7e57d42ba88e5']::text[])
  ) AS x(signature,hashes) LOOP
    SELECT * INTO STRICT v_proc FROM pg_catalog.pg_proc WHERE oid=v.signature::regprocedure;
    IF NOT (pg_catalog.encode(pg_catalog.sha256(pg_catalog.convert_to(v_proc.prosrc,'UTF8')),'hex')=ANY(v.hashes))
       OR NOT v_proc.prosecdef OR v_proc.proowner<>'postgres'::regrole
       OR v_proc.proconfig IS DISTINCT FROM ARRAY['search_path=public']::text[]
       OR v_proc.provolatile<>'v' OR v_proc.proparallel<>'u' OR v_proc.proisstrict OR v_proc.proleakproof
       OR pg_catalog.has_function_privilege('anon',v_proc.oid,'EXECUTE')
       OR pg_catalog.has_function_privilege('authenticated',v_proc.oid,'EXECUTE')
       OR NOT pg_catalog.has_function_privilege('service_role',v_proc.oid,'EXECUTE')
       OR EXISTS (SELECT 1 FROM pg_catalog.aclexplode(COALESCE(v_proc.proacl,pg_catalog.acldefault('f',v_proc.proowner))) a
                   WHERE a.grantee NOT IN (v_proc.proowner,'service_role'::regrole) OR a.is_grantable) THEN
      RAISE EXCEPTION 'M640 legacy authority drift: %',v.signature;
    END IF;
  END LOOP;
END $m640_before$;


CREATE TABLE IF NOT EXISTS public.web_order_tenders (
  order_id uuid PRIMARY KEY REFERENCES public.orders(id) ON DELETE RESTRICT,
  business_id uuid NOT NULL REFERENCES public.businesses(id) ON DELETE RESTRICT,
  original_token_id uuid NOT NULL UNIQUE REFERENCES public.web_checkout_tokens(id) ON DELETE RESTRICT,
  customer_user_id uuid NOT NULL,
  verified_phone text NOT NULL,
  name_first text NOT NULL,
  name_last text NOT NULL,
  verified_email text,
  consumed_at timestamptz NOT NULL,
  method text NOT NULL CHECK (method IN ('card', 'bank_transfer')),
  revision integer NOT NULL DEFAULT 1 CHECK (revision > 0),
  state text NOT NULL DEFAULT 'open' CHECK (state IN ('open', 'cancelled', 'expired', 'card_paid', 'bank_paid')),
  card_deadline timestamptz NOT NULL,
  bank_window_started_at timestamptz,
  bank_deadline timestamptz,
  winner_payment_id uuid UNIQUE REFERENCES public.payments(id) ON DELETE RESTRICT,
  CHECK ((bank_window_started_at IS NULL AND bank_deadline IS NULL)
      OR (bank_window_started_at IS NOT NULL AND bank_deadline = bank_window_started_at + interval '24 hours')),
  CHECK ((state IN ('card_paid', 'bank_paid')) = (winner_payment_id IS NOT NULL)),
  CHECK (state <> 'card_paid' OR method = 'card'),
  CHECK (state <> 'bank_paid' OR method = 'bank_transfer'),
  UNIQUE (business_id, order_id)
);
CREATE TABLE IF NOT EXISTS public.web_order_bank_offers (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  business_id uuid NOT NULL,
  order_id uuid NOT NULL,
  revision integer NOT NULL CHECK (revision > 0),
  transfer_id uuid NOT NULL UNIQUE REFERENCES public.pending_transfers(id) ON DELETE RESTRICT,
  reference_code text NOT NULL UNIQUE,
  expected_amount integer NOT NULL CHECK (expected_amount > 0 AND expected_amount % 100 = 0),
  currency text NOT NULL CHECK (currency = 'NGN'),
  bank_account_id uuid NOT NULL,
  bank_name text NOT NULL CHECK (btrim(bank_name) <> ''),
  account_number text NOT NULL CHECK (btrim(account_number) <> ''),
  account_name text NOT NULL CHECK (btrim(account_name) <> ''),
  created_at timestamptz NOT NULL,
  expires_at timestamptz NOT NULL CHECK (expires_at > created_at AND expires_at <= created_at + interval '24 hours'),
  state text NOT NULL DEFAULT 'open' CHECK (state IN ('open', 'switched', 'cancelled', 'expired', 'confirmed', 'rejected')),
  closed_at timestamptz,
  accepted_proof_id uuid,
  CONSTRAINT web_bank_offers_no_proof_640 CHECK (accepted_proof_id IS NULL),
  CHECK ((state = 'open') = (closed_at IS NULL)),
  FOREIGN KEY (business_id, order_id) REFERENCES public.web_order_tenders(business_id, order_id) ON DELETE RESTRICT,
  UNIQUE (order_id, revision),
  UNIQUE (business_id, order_id, id)
);
CREATE UNIQUE INDEX IF NOT EXISTS web_order_bank_offers_open_640
  ON public.web_order_bank_offers(order_id) WHERE state = 'open';

CREATE TABLE IF NOT EXISTS public.web_order_card_attempts (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  business_id uuid NOT NULL,
  order_id uuid NOT NULL,
  revision integer NOT NULL CHECK (revision > 0),
  gateway text NOT NULL CHECK (gateway IN ('stripe', 'paystack')),
  intent_reference text NOT NULL CHECK (btrim(intent_reference) <> ''),
  amount numeric(20,2) NOT NULL CHECK (amount > 0),
  currency text NOT NULL CHECK (currency ~ '^[A-Z]{3}$'),
  payment_id uuid UNIQUE REFERENCES public.payments(id) ON DELETE RESTRICT,
  state text NOT NULL DEFAULT 'pre_dispatch' CHECK (state IN ('pre_dispatch', 'dispatched', 'terminal', 'won')),
  created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  dispatched_at timestamptz,
  terminal_at timestamptz,
  terminal_reason text CHECK (terminal_reason IN ('not_dispatched', 'provider_terminal_failed', 'provider_terminal_abandoned', 'provider_terminal_expired')),
  CHECK (state NOT IN ('dispatched', 'won') OR (dispatched_at IS NOT NULL AND payment_id IS NOT NULL)),
  CHECK ((state IN ('terminal', 'won')) = (terminal_at IS NOT NULL)),
  CHECK ((state = 'terminal') = (terminal_reason IS NOT NULL)),
  CHECK (state <> 'pre_dispatch' OR dispatched_at IS NULL),
  FOREIGN KEY (business_id, order_id) REFERENCES public.web_order_tenders(business_id, order_id) ON DELETE RESTRICT,
  UNIQUE (gateway, intent_reference),
  UNIQUE (business_id, order_id, id)
);
CREATE UNIQUE INDEX IF NOT EXISTS web_order_card_attempt_active_640
  ON public.web_order_card_attempts(order_id) WHERE state IN ('pre_dispatch', 'dispatched');

CREATE TABLE IF NOT EXISTS public.web_order_tender_events (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  business_id uuid NOT NULL,
  order_id uuid NOT NULL,
  revision integer NOT NULL CHECK (revision > 0),
  event_type text NOT NULL CHECK (event_type IN ('placed', 'bank_offered', 'card_claimed', 'card_bound', 'card_dispatched',
      'card_terminal', 'card_won', 'customer_cancelled', 'expired', 'switched')),
  customer_user_id uuid,
  offer_id uuid,
  attempt_id uuid,
  no_funds_sent boolean,
  occurred_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  FOREIGN KEY (business_id, order_id) REFERENCES public.web_order_tenders(business_id, order_id) ON DELETE RESTRICT,
  FOREIGN KEY (business_id, order_id, offer_id) REFERENCES public.web_order_bank_offers(business_id, order_id, id) ON DELETE RESTRICT,
  FOREIGN KEY (business_id, order_id, attempt_id) REFERENCES public.web_order_card_attempts(business_id, order_id, id) ON DELETE RESTRICT,
  CHECK (no_funds_sent IS NULL OR no_funds_sent IS TRUE)
);
ALTER TABLE public.web_order_tenders ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.web_order_bank_offers ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.web_order_card_attempts ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.web_order_tender_events ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON TABLE public.web_order_tenders, public.web_order_bank_offers, public.web_order_card_attempts,
  public.web_order_tender_events FROM PUBLIC, anon, authenticated, service_role;
GRANT SELECT ON TABLE public.web_order_tenders, public.web_order_bank_offers, public.web_order_card_attempts,
  public.web_order_tender_events TO service_role;

-- The only way a managed legacy-table mutation can pass a guard is an explicit
-- internal transaction permission. Internal helpers remove the mark before return;
-- no service/browser role may write marks or invoke mutating helpers.
CREATE TABLE IF NOT EXISTS private.web_tender_write_marks_640 (
  txid bigint NOT NULL,
  order_id uuid NOT NULL,
  purpose text NOT NULL CHECK (purpose IN ('offer', 'close', 'card_payment', 'card_winner')),
  PRIMARY KEY (txid, order_id, purpose)
);
ALTER TABLE private.web_tender_write_marks_640 ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON private.web_tender_write_marks_640 FROM PUBLIC, anon, authenticated, service_role;

CREATE OR REPLACE FUNCTION private.web_tender_marked_640(p_order_id uuid, p_purposes text[])
RETURNS boolean LANGUAGE sql STABLE SECURITY DEFINER SET search_path = ''
AS $$
  SELECT EXISTS (SELECT 1 FROM private.web_tender_write_marks_640
    WHERE txid = pg_catalog.txid_current() AND order_id = p_order_id AND purpose = ANY(p_purposes));
$$;

CREATE OR REPLACE FUNCTION private.web_tender_require_rc_640()
RETURNS void LANGUAGE plpgsql SECURITY DEFINER SET search_path = ''
AS $$
BEGIN
  IF pg_catalog.current_setting('transaction_isolation') <> 'read committed' THEN
    RAISE EXCEPTION 'managed web tender requires READ COMMITTED' USING ERRCODE = '25001';
  END IF;
END;
$$;

-- The same merchant/country facts used by loadWebCheckoutBusiness and
-- resolveBusinessGateway. The country table alone selects gateway/currency;
-- provider credentials and both custody routes are handled by the existing adapter.
-- Use the current active category template for legacy zero public capability
-- rows. The admin-managed genuine_check row is not a public configuration;
-- disabled public rows still count, matching Verify PR5. App activation must
-- retain the public-capability fallback and category compatibility checks.
CREATE OR REPLACE FUNCTION private.web_tender_market_640(p_business_id uuid)
RETURNS public.countries LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path = ''
AS $$
DECLARE v_market public.countries%ROWTYPE;
BEGIN
  SELECT c.* INTO v_market
    FROM public.businesses b JOIN public.countries c ON c.code=b.country_code
    WHERE b.id=p_business_id AND b.status='active' AND NULLIF(btrim(b.bot_code),'') IS NOT NULL
      AND b.messaging_suspended IS NOT TRUE
      AND b.metadata->'web_shop_enabled' IS DISTINCT FROM 'false'::jsonb
      AND NOT COALESCE(b.metadata->'custom_order_mode' NOT IN ('null'::jsonb,'false'::jsonb,'0'::jsonb,'""'::jsonb),false)
      AND NOT COALESCE(b.metadata->'logistics_mode' NOT IN ('null'::jsonb,'false'::jsonb,'0'::jsonb,'""'::jsonb),false)
      AND c.is_active IS TRUE AND c.code<>'GH' AND c.payment_gateway IN ('stripe','paystack')
      AND c.currency_code ~ '^[A-Z]{3}$'
      AND CASE WHEN EXISTS(SELECT 1 FROM public.business_capabilities bc
        WHERE bc.business_id=b.id AND bc.capability<>'genuine_check')
        THEN EXISTS(SELECT 1 FROM public.business_capabilities bc WHERE bc.business_id=b.id AND bc.capability='ordering' AND bc.is_enabled)
        ELSE EXISTS(SELECT 1 FROM public.category_templates ct WHERE ct.key=b.category::text AND ct.is_active
          AND jsonb_typeof(ct.default_capabilities)='array' AND ct.default_capabilities ? 'ordering')
      END;
  RETURN v_market;
END;
$$;

CREATE OR REPLACE FUNCTION private.web_tender_lock_640(p_business_id uuid, p_order_id uuid, p_revision integer)
RETURNS public.web_order_tenders LANGUAGE plpgsql SECURITY DEFINER SET search_path = ''
AS $$
DECLARE
  v_tender public.web_order_tenders%ROWTYPE;
BEGIN
  PERFORM private.web_tender_require_rc_640();
  IF p_business_id IS NULL OR p_order_id IS NULL OR p_revision IS NULL THEN
    RETURN NULL;
  END IF;
  PERFORM accounting_private.accounting_business_lock(p_business_id);
  PERFORM id FROM public.orders
    WHERE id = p_order_id AND business_id = p_business_id AND channel = 'web' FOR UPDATE;
  IF NOT FOUND THEN RETURN NULL; END IF;
  SELECT * INTO v_tender FROM public.web_order_tenders
    WHERE order_id = p_order_id AND business_id = p_business_id AND revision = p_revision FOR UPDATE;
  RETURN v_tender;
END;
$$;

-- Guard direct legacy table writes, including the old merchant transfer UI.
-- No trigger takes a higher-level row/advisory lock: all sanctioned mutations
-- are under the ordered authority before arriving here.
CREATE OR REPLACE FUNCTION private.web_tender_transfer_guard_640()
RETURNS trigger LANGUAGE plpgsql SECURITY DEFINER SET search_path = ''
AS $$
DECLARE v_order uuid;
BEGIN
  IF TG_OP <> 'INSERT' THEN
    SELECT order_id INTO v_order FROM public.web_order_tenders WHERE order_id = OLD.order_id;
    IF FOUND THEN
      PERFORM private.web_tender_require_rc_640();
      IF NOT private.web_tender_marked_640(v_order, ARRAY['offer','close','card_winner']) THEN
        RAISE EXCEPTION 'managed_web_transfer_requires_authority' USING ERRCODE = '42501';
      END IF;
      IF TG_OP = 'DELETE' THEN RAISE EXCEPTION 'managed_web_transfer_history' USING ERRCODE = '42501'; END IF;
      IF NEW.order_id IS DISTINCT FROM OLD.order_id OR NEW.business_id IS DISTINCT FROM OLD.business_id
         OR NEW.reference_code IS DISTINCT FROM OLD.reference_code OR NEW.expected_amount IS DISTINCT FROM OLD.expected_amount
         OR NEW.currency IS DISTINCT FROM OLD.currency OR NEW.expires_at IS DISTINCT FROM OLD.expires_at THEN
        RAISE EXCEPTION 'managed_web_transfer_identity' USING ERRCODE = '42501';
      END IF;
      RETURN NEW;
    END IF;
  END IF;
  IF TG_OP <> 'DELETE' AND EXISTS (SELECT 1 FROM public.web_order_tenders WHERE order_id = NEW.order_id) THEN
    PERFORM private.web_tender_require_rc_640();
    IF TG_OP <> 'INSERT' OR NOT private.web_tender_marked_640(NEW.order_id, ARRAY['offer']) THEN
      RAISE EXCEPTION 'managed_web_transfer_requires_authority' USING ERRCODE = '42501';
    END IF;
  END IF;
  IF TG_OP = 'DELETE' THEN RETURN OLD; END IF;
  RETURN NEW;
END;
$$;

CREATE OR REPLACE FUNCTION private.web_tender_stock_guard_640()
RETURNS trigger LANGUAGE plpgsql SECURITY DEFINER SET search_path = ''
AS $$
DECLARE v_order uuid;
BEGIN
  IF TG_OP <> 'INSERT' THEN
    SELECT order_id INTO v_order FROM public.web_order_tenders WHERE order_id = OLD.order_id;
    IF FOUND THEN
      PERFORM private.web_tender_require_rc_640();
      IF NOT private.web_tender_marked_640(v_order, ARRAY['offer','close','card_winner']) THEN
        RAISE EXCEPTION 'managed_web_stock_requires_authority' USING ERRCODE = '42501';
      END IF;
      IF TG_OP = 'DELETE' THEN RETURN OLD; END IF;
      IF NEW.order_id IS DISTINCT FROM OLD.order_id THEN
        RAISE EXCEPTION 'managed_web_stock_identity' USING ERRCODE = '42501';
      END IF;
      RETURN NEW;
    END IF;
  END IF;
  IF TG_OP <> 'DELETE' AND EXISTS (SELECT 1 FROM public.web_order_tenders WHERE order_id = NEW.order_id) THEN
    PERFORM private.web_tender_require_rc_640();
    RAISE EXCEPTION 'managed_web_stock_requires_authority' USING ERRCODE = '42501';
  END IF;
  IF TG_OP = 'DELETE' THEN RETURN OLD; END IF;
  RETURN NEW;
END;
$$;

CREATE OR REPLACE FUNCTION private.web_tender_order_guard_640()
RETURNS trigger LANGUAGE plpgsql SECURITY DEFINER SET search_path = ''
AS $$
DECLARE v_tender public.web_order_tenders%ROWTYPE;
BEGIN
  SELECT * INTO v_tender FROM public.web_order_tenders WHERE order_id = OLD.id;
  IF NOT FOUND THEN RETURN NEW; END IF;
  IF NEW.id IS DISTINCT FROM OLD.id OR NEW.business_id IS DISTINCT FROM OLD.business_id
     OR NEW.channel IS DISTINCT FROM OLD.channel OR NEW.user_id IS DISTINCT FROM OLD.user_id
     OR NEW.delivery_phone IS DISTINCT FROM OLD.delivery_phone OR NEW.total_amount IS DISTINCT FROM OLD.total_amount
     OR NEW.tax_snapshot IS DISTINCT FROM OLD.tax_snapshot OR NEW.balance_amount IS DISTINCT FROM OLD.balance_amount THEN
    RAISE EXCEPTION 'managed_web_order_identity' USING ERRCODE = '42501';
  END IF;
  IF NEW.status IS DISTINCT FROM OLD.status AND
      (OLD.status = 'pending' OR NEW.status = 'pending') THEN
    PERFORM private.web_tender_require_rc_640();
    IF NOT private.web_tender_marked_640(OLD.id, ARRAY['close','card_winner']) THEN
      RAISE EXCEPTION 'managed_web_order_requires_authority' USING ERRCODE = '42501';
    END IF;
  END IF;
  IF NEW.payment_id IS DISTINCT FROM OLD.payment_id THEN
    PERFORM private.web_tender_require_rc_640();
    IF NEW.payment_id IS DISTINCT FROM v_tender.winner_payment_id OR NEW.payment_id IS NULL
       OR NOT private.web_tender_marked_640(OLD.id, ARRAY['card_winner']) THEN
      RAISE EXCEPTION 'managed_web_payment_link_requires_winner' USING ERRCODE = '42501';
    END IF;
  END IF;
  RETURN NEW;
END;
$$;

-- Resolve both the physical and historical metadata entity pointers, without
-- casting arbitrary legacy metadata strings or scanning every tender.
CREATE OR REPLACE FUNCTION private.web_tender_payment_order_640(p_order_id uuid, p_metadata jsonb)
RETURNS uuid LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path = ''
AS $$
DECLARE v_metadata_order uuid; v_order uuid;
BEGIN
  IF (p_metadata->>'order_id') ~* '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$' THEN
    v_metadata_order := (p_metadata->>'order_id')::uuid;
  END IF;
  SELECT order_id INTO v_order FROM public.web_order_tenders
     WHERE order_id = p_order_id OR order_id = v_metadata_order
     ORDER BY order_id LIMIT 1;
  IF v_order IS NOT NULL AND p_order_id IS DISTINCT FROM v_order THEN
    RAISE EXCEPTION 'managed_web_payment_requires_physical_order' USING ERRCODE = '42501';
  END IF;
  IF v_order IS NOT NULL AND v_metadata_order IS NOT NULL AND v_metadata_order <> v_order THEN
    RAISE EXCEPTION 'managed_web_payment_identity' USING ERRCODE = '42501';
  END IF;
  RETURN v_order;
END;
$$;

CREATE OR REPLACE FUNCTION private.web_tender_payment_guard_640()
RETURNS trigger LANGUAGE plpgsql SECURITY DEFINER SET search_path = ''
AS $$
DECLARE v_order uuid; v_old_order uuid; v_attempt public.web_order_card_attempts%ROWTYPE;
BEGIN
  IF TG_OP <> 'INSERT' THEN
    v_old_order := private.web_tender_payment_order_640(OLD.order_id, OLD.metadata);
  END IF;
  IF TG_OP <> 'DELETE' THEN
    v_order := private.web_tender_payment_order_640(NEW.order_id, NEW.metadata);
  END IF;
  IF v_order IS NULL AND v_old_order IS NULL THEN
    IF TG_OP = 'DELETE' THEN RETURN OLD; END IF;
    RETURN NEW;
  END IF;
  PERFORM private.web_tender_require_rc_640();
  IF TG_OP = 'DELETE' THEN RAISE EXCEPTION 'managed_web_payment_history' USING ERRCODE = '42501'; END IF;
  IF TG_OP = 'INSERT' THEN
    IF NEW.status <> 'pending' OR NEW.provider_init_state IS DISTINCT FROM 'pre_dispatch'
       OR NOT private.web_tender_marked_640(v_order, ARRAY['card_payment']) OR NOT EXISTS (
         SELECT 1 FROM public.web_order_card_attempts a JOIN public.web_order_tenders t ON t.order_id = a.order_id
         WHERE a.order_id = v_order AND a.business_id = NEW.business_id AND a.revision = t.revision
           AND t.method = 'card' AND t.state = 'open' AND a.state = 'pre_dispatch' AND a.payment_id IS NULL
           AND a.gateway = NEW.gateway AND a.intent_reference = NEW.gateway_reference
           AND a.amount = NEW.amount AND a.currency = NEW.currency
       ) THEN
      RAISE EXCEPTION 'managed_web_payment_requires_attempt' USING ERRCODE = '42501';
    END IF;
    RETURN NEW;
  END IF;
  IF v_order IS DISTINCT FROM v_old_order OR NEW.id IS DISTINCT FROM OLD.id
     OR NEW.business_id IS DISTINCT FROM OLD.business_id OR NEW.gateway IS DISTINCT FROM OLD.gateway
     OR NEW.currency IS DISTINCT FROM OLD.currency OR NEW.amount IS DISTINCT FROM OLD.amount THEN
    RAISE EXCEPTION 'managed_web_payment_identity' USING ERRCODE = '42501';
  END IF;
  SELECT * INTO v_attempt FROM public.web_order_card_attempts WHERE payment_id = OLD.id AND order_id = v_order;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'managed_web_payment_requires_attempt' USING ERRCODE = '42501';
  END IF;
  IF NEW.provider_init_state IS DISTINCT FROM OLD.provider_init_state
     AND NEW.provider_init_state = 'dispatched'
     AND NOT private.web_tender_marked_640(v_order, ARRAY['card_payment']) THEN
    RAISE EXCEPTION 'managed_web_payment_dispatch_requires_claim' USING ERRCODE = '42501';
  END IF;
  RETURN NEW;
END;
$$;

DROP TRIGGER IF EXISTS web_tender_transfer_guard_640 ON public.pending_transfers;
CREATE TRIGGER web_tender_transfer_guard_640 BEFORE INSERT OR UPDATE OR DELETE ON public.pending_transfers
  FOR EACH ROW EXECUTE FUNCTION private.web_tender_transfer_guard_640();
DROP TRIGGER IF EXISTS web_tender_stock_guard_640 ON public.order_stock_applications;
CREATE TRIGGER web_tender_stock_guard_640 BEFORE INSERT OR UPDATE OR DELETE ON public.order_stock_applications
  FOR EACH ROW EXECUTE FUNCTION private.web_tender_stock_guard_640();
DROP TRIGGER IF EXISTS web_tender_order_guard_640 ON public.orders;
CREATE TRIGGER web_tender_order_guard_640 BEFORE UPDATE OF id, business_id, channel, user_id, delivery_phone, total_amount,
  tax_snapshot, balance_amount, status, payment_id ON public.orders
  FOR EACH ROW EXECUTE FUNCTION private.web_tender_order_guard_640();
DROP TRIGGER IF EXISTS web_tender_payment_guard_640 ON public.payments;
CREATE TRIGGER web_tender_payment_guard_640 BEFORE INSERT OR UPDATE OR DELETE ON public.payments
  FOR EACH ROW EXECUTE FUNCTION private.web_tender_payment_guard_640();

-- Internal bank offer. An existing open offer is returned exactly once per
-- revision; expiry and external bank instructions never get refreshed by retries.
CREATE OR REPLACE FUNCTION private.web_tender_open_offer_640(p_business_id uuid, p_order_id uuid, p_revision integer)
RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, extensions
AS $$
DECLARE
  v_tender public.web_order_tenders%ROWTYPE; v_order public.orders%ROWTYPE;
  v_business public.businesses%ROWTYPE; v_bank public.business_bank_accounts%ROWTYPE;
  v_market public.countries%ROWTYPE;
  v_offer public.web_order_bank_offers%ROWTYPE; v_marker public.order_stock_applications%ROWTYPE;
  v_min jsonb; v_now timestamptz; v_reference text; v_transfer_id uuid;
  v_currency text; v_revision integer; v_bank_deadline timestamptz;
BEGIN
  v_tender := private.web_tender_lock_640(p_business_id, p_order_id, p_revision);
  v_market:=private.web_tender_market_640(p_business_id);
  IF v_market.code IS DISTINCT FROM 'NG' OR v_market.currency_code IS DISTINCT FROM 'NGN' THEN
    RETURN jsonb_build_object('error','bank_not_available');
  END IF;
  IF v_tender.order_id IS NULL AND p_revision BETWEEN 1 AND 2147483646 THEN
    -- Exact retry of the immediately preceding card -> bank transition only.
    -- A stale revision can read its still-open resulting offer, never open one.
    v_tender := private.web_tender_lock_640(p_business_id,p_order_id,p_revision+1);
    IF v_tender.order_id IS NOT NULL AND v_tender.state='open' AND v_tender.method='bank_transfer' THEN
      SELECT * INTO v_offer FROM public.web_order_bank_offers WHERE order_id=p_order_id
        AND revision=v_tender.revision AND state='open' AND expires_at>clock_timestamp() FOR UPDATE;
      IF FOUND THEN RETURN jsonb_build_object('offer_id',v_offer.id,'replay',true,'revision',v_offer.revision); END IF;
    END IF;
    RETURN jsonb_build_object('error','not_current_tender');
  END IF;
  IF v_tender.order_id IS NULL OR v_tender.state <> 'open' THEN
    RETURN jsonb_build_object('error', 'not_current_tender');
  END IF;
  SELECT * INTO v_order FROM public.orders WHERE id = p_order_id;
  IF v_order.status <> 'pending' OR v_order.payment_id IS NOT NULL THEN RETURN jsonb_build_object('error','order_not_pending'); END IF;
  SELECT * INTO v_offer FROM public.web_order_bank_offers WHERE order_id=p_order_id AND state='open' FOR UPDATE;
  IF FOUND THEN
    IF v_tender.method = 'bank_transfer' AND v_offer.revision = v_tender.revision AND v_offer.expires_at > clock_timestamp() THEN
      RETURN jsonb_build_object('offer_id',v_offer.id,'replay',true,'revision',v_offer.revision);
    END IF;
    RETURN jsonb_build_object('error','offer_not_current');
  END IF;
  IF v_tender.bank_deadline IS NOT NULL AND v_tender.bank_deadline <= clock_timestamp() THEN
    RETURN jsonb_build_object('error','bank_window_expired');
  END IF;
  PERFORM id FROM public.pending_transfers WHERE order_id=p_order_id FOR UPDATE;
  SELECT * INTO v_marker FROM public.order_stock_applications WHERE order_id=p_order_id FOR UPDATE;
  IF NOT FOUND OR v_marker.reservation_class <> 'instant' OR v_marker.payment_id IS NOT NULL
      OR v_marker.expires_at IS NULL OR v_marker.expires_at <= clock_timestamp() THEN
    RETURN jsonb_build_object('error','reservation_not_open');
  END IF;
  -- Terminal attempts are retained. Any dispatched, pending or successful/unknown
  -- card authority prevents instructions from being exposed.
  PERFORM id FROM public.payments WHERE order_id=p_order_id OR metadata->>'order_id'=p_order_id::text FOR UPDATE;
  IF EXISTS (SELECT 1 FROM public.web_order_card_attempts WHERE order_id=p_order_id AND state <> 'terminal')
     OR EXISTS (SELECT 1 FROM public.payments WHERE (order_id=p_order_id OR metadata->>'order_id'=p_order_id::text)
               AND (status <> 'failed' OR finalization_processing_at IS NOT NULL OR finalization_completed_at IS NOT NULL))
     OR EXISTS (SELECT 1 FROM public.pending_transfers WHERE order_id=p_order_id AND status='pending') THEN
    RETURN jsonb_build_object('error','competing_payment');
  END IF;
  SELECT * INTO v_business FROM public.businesses WHERE id=p_business_id;
  SELECT value->v_market.code INTO v_min FROM public.platform_settings WHERE key='minimum_bank_transfer';
  IF v_business.status IS DISTINCT FROM 'active' OR v_business.country_code IS DISTINCT FROM v_market.code
      OR COALESCE(v_business.subscription_tier::text,'') NOT IN ('growth','business')
      OR v_business.metadata->'bank_transfer_enabled' IS DISTINCT FROM 'true'::jsonb
      OR jsonb_typeof(v_min) IS DISTINCT FROM 'number'
      OR v_order.total_amount IS NULL OR v_order.total_amount <= 0
      OR v_order.total_amount <> trunc(v_order.total_amount)
      OR v_order.total_amount * 100 > 2147483647 THEN
    RETURN jsonb_build_object('error','bank_not_available');
  END IF;
  IF (v_min::text)::numeric < 0 OR v_order.total_amount < (v_min::text)::numeric THEN RETURN jsonb_build_object('error','bank_not_available'); END IF;
  SELECT * INTO v_bank FROM public.business_bank_accounts WHERE business_id=p_business_id
     AND is_default IS TRUE AND is_active IS TRUE FOR SHARE;
  IF NOT FOUND OR btrim(v_bank.bank_name)='' OR btrim(v_bank.account_number)='' OR btrim(v_bank.account_name)='' THEN
    RETURN jsonb_build_object('error','bank_not_available');
  END IF;
  v_now := clock_timestamp();
  IF v_marker.expires_at <= v_now THEN RETURN jsonb_build_object('error','reservation_not_open'); END IF;
  v_bank_deadline := COALESCE(v_tender.bank_deadline,v_now+interval '24 hours');
  IF v_bank_deadline <= v_now THEN RETURN jsonb_build_object('error','bank_window_expired'); END IF;
  v_revision := v_tender.revision + CASE WHEN v_tender.method='card' THEN 1 ELSE 0 END;
  v_currency := v_market.currency_code;
  v_reference := 'WB-' || upper(substr(replace(pg_catalog.gen_random_uuid()::text,'-',''),1,16));
  INSERT INTO private.web_tender_write_marks_640 VALUES (txid_current(),p_order_id,'offer');
  INSERT INTO public.pending_transfers (business_id,order_id,customer_phone,customer_name,
      expected_amount,currency,reference_code,status,expires_at,created_at,metadata)
    VALUES (p_business_id,p_order_id,v_tender.verified_phone,
      btrim(v_tender.name_first||' '||v_tender.name_last),(v_order.total_amount*100)::integer,
      v_currency,v_reference,'pending',v_bank_deadline,v_now,
      jsonb_build_object('_confirmation_origin','web','source','web_shop'))
    RETURNING id INTO v_transfer_id;
  INSERT INTO public.web_order_bank_offers (business_id,order_id,revision,transfer_id,reference_code,
      expected_amount,currency,bank_account_id,bank_name,account_number,account_name,created_at,expires_at)
    VALUES (p_business_id,p_order_id,v_revision,v_transfer_id,v_reference,(v_order.total_amount*100)::integer,
      v_currency,v_bank.id,v_bank.bank_name,v_bank.account_number,v_bank.account_name,v_now,v_bank_deadline)
    RETURNING * INTO v_offer;
  UPDATE public.order_stock_applications SET reservation_class='bank_transfer',expires_at=v_offer.expires_at
    WHERE order_id=p_order_id;
  UPDATE public.web_order_tenders SET method='bank_transfer',revision=v_revision,
    bank_window_started_at=COALESCE(bank_window_started_at,v_now),bank_deadline=v_offer.expires_at WHERE order_id=p_order_id;
  INSERT INTO public.web_order_tender_events (business_id,order_id,revision,event_type,customer_user_id,offer_id)
    VALUES(p_business_id,p_order_id,v_revision,'bank_offered',v_tender.customer_user_id,v_offer.id);
  DELETE FROM private.web_tender_write_marks_640 WHERE txid=txid_current() AND order_id=p_order_id AND purpose='offer';
  RETURN jsonb_build_object('offer_id',v_offer.id,'revision',v_revision);
END;
$$;

-- M636 owns checkout validation, token lock, cap, order/tax, stock and promo.
-- The managed association replaces its legacy token.order_id before COMMIT.
CREATE OR REPLACE FUNCTION private.web_tender_place_640(p_token_id uuid,p_business_id uuid,p_user_id uuid,p_order jsonb,p_method text)
RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path = ''
AS $$
DECLARE
  v_token public.web_checkout_tokens%ROWTYPE; v_tender public.web_order_tenders%ROWTYPE;
  v_placed jsonb; v_offer jsonb; v_order_id uuid; v_deadline timestamptz; v_reference text;
BEGIN
  PERFORM private.web_tender_require_rc_640();
  IF p_method IS NULL OR p_method NOT IN ('card','bank_transfer') OR p_user_id IS NULL THEN
    RETURN jsonb_build_object('error','invalid_method');
  END IF;
  SELECT * INTO v_token FROM public.web_checkout_tokens WHERE id=p_token_id FOR UPDATE;
  IF NOT FOUND OR v_token.business_id IS DISTINCT FROM p_business_id THEN RETURN jsonb_build_object('error','token_not_found'); END IF;
  IF (private.web_tender_market_640(p_business_id)).code IS NULL THEN
    RETURN jsonb_build_object('error','web_checkout_not_available');
  END IF;
  IF v_token.used_at IS NOT NULL THEN
    SELECT * INTO v_tender FROM public.web_order_tenders WHERE original_token_id=p_token_id
      AND business_id=p_business_id AND customer_user_id=p_user_id;
    IF NOT FOUND THEN RETURN jsonb_build_object('error','token_already_used'); END IF;
    SELECT reference_code INTO v_reference FROM public.orders WHERE id=v_tender.order_id;
    v_placed:=jsonb_build_object('replay',true,'order_id',v_tender.order_id,'reference_code',v_reference,
      'revision',v_tender.revision,'method',v_tender.method);
    SELECT jsonb_build_object('offer_id',id) INTO v_offer FROM public.web_order_bank_offers
      WHERE order_id=v_tender.order_id AND revision=v_tender.revision AND state='open'
        AND expires_at>clock_timestamp();
    RETURN v_placed || COALESCE(v_offer,'{}'::jsonb);
  END IF;
  IF v_token.phone_verified IS NOT TRUE THEN RETURN jsonb_build_object('error','not_verified'); END IF;
  IF v_token.expires_at <= clock_timestamp() THEN RETURN jsonb_build_object('error','token_expired'); END IF;
  -- WS-I9: verified checkout email has precedence; otherwise the verified
  -- E164 phone. Match the auth user's own confirmed identity, never a mutable
  -- public profile or an arbitrary supplied user ID. The caller resolves or
  -- creates the auth guest before this private placement, as in resolveWebGuestUser.
  IF NOT EXISTS(SELECT 1 FROM auth.users u WHERE u.id=p_user_id AND
      CASE WHEN v_token.email_verified IS TRUE AND NULLIF(v_token.email,'') IS NOT NULL
        THEN u.email_confirmed_at IS NOT NULL AND lower(u.email)=v_token.email
        ELSE u.phone_confirmed_at IS NOT NULL
          AND NULLIF(regexp_replace(COALESCE(v_token.phone_e164,''),'[^0-9]','','g'),'') IS NOT NULL
          AND regexp_replace(COALESCE(u.phone,''),'[^0-9]','','g')=regexp_replace(v_token.phone_e164,'[^0-9]','','g')
      END) THEN
    RETURN jsonb_build_object('error','identity_mismatch');
  END IF;
  -- Acquire accounting before any order row exists; later state mutations use
  -- accounting -> order -> tender -> transfer -> marker -> payment.
  PERFORM accounting_private.accounting_business_lock(p_business_id);
  v_placed:=private.web_checkout_place_order(p_token_id,p_business_id,p_user_id,p_order);
  IF v_placed ? 'error' THEN RETURN v_placed; END IF;
  IF (v_placed->>'created')::boolean IS DISTINCT FROM TRUE OR v_token.expires_at <= clock_timestamp() THEN
    RAISE EXCEPTION 'managed_web_placement_not_fresh';
  END IF;
  v_order_id:=(v_placed->>'order_id')::uuid;
  SELECT expires_at INTO STRICT v_deadline FROM public.order_stock_applications WHERE order_id=v_order_id;
  INSERT INTO public.web_order_tenders (order_id,business_id,original_token_id,customer_user_id,verified_phone,
    name_first,name_last,verified_email,consumed_at,method,card_deadline)
    SELECT v_order_id,p_business_id,p_token_id,p_user_id,v_token.phone_e164,v_token.name_first,v_token.name_last,
      CASE WHEN v_token.email_verified THEN v_token.email END,used_at,p_method,v_deadline
    FROM public.web_checkout_tokens WHERE id=p_token_id AND order_id=v_order_id AND used_at IS NOT NULL;
  IF NOT FOUND THEN RAISE EXCEPTION 'managed_web_token_binding_missing'; END IF;
  UPDATE public.web_checkout_tokens SET order_id=NULL WHERE id=p_token_id AND order_id=v_order_id AND used_at IS NOT NULL;
  IF NOT FOUND THEN RAISE EXCEPTION 'managed_web_token_isolation_failed'; END IF;
  INSERT INTO public.web_order_tender_events (business_id,order_id,revision,event_type,customer_user_id)
    VALUES(p_business_id,v_order_id,1,'placed',p_user_id);
  IF p_method='bank_transfer' THEN
    v_offer:=private.web_tender_open_offer_640(p_business_id,v_order_id,1);
    IF v_offer ? 'error' THEN RAISE EXCEPTION 'managed_web_bank_offer_refused:%',v_offer->>'error'; END IF;
    v_placed:=v_placed || v_offer;
  END IF;
  RETURN v_placed || jsonb_build_object('revision',1,'method',p_method);
END;
$$;

-- Create durable intent before any provider I/O. This is owner-only until
-- the compatible app and proof migration are accepted.
CREATE OR REPLACE FUNCTION private.web_tender_claim_card_640(p_business_id uuid,p_order_id uuid,p_revision integer,
  p_gateway text,p_intent_reference text,p_currency text)
RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path = ''
AS $$
DECLARE v_tender public.web_order_tenders%ROWTYPE; v_order public.orders%ROWTYPE;
  v_marker public.order_stock_applications%ROWTYPE; v_attempt public.web_order_card_attempts%ROWTYPE;
  v_market public.countries%ROWTYPE;
BEGIN
  v_tender:=private.web_tender_lock_640(p_business_id,p_order_id,p_revision);
  IF v_tender.order_id IS NULL OR v_tender.state<>'open' OR v_tender.method<>'card'
     OR v_tender.card_deadline<=clock_timestamp() THEN RETURN jsonb_build_object('error','not_current_card'); END IF;
  SELECT * INTO v_order FROM public.orders WHERE id=p_order_id;
  v_market:=private.web_tender_market_640(p_business_id);
  IF v_order.status<>'pending' OR v_order.payment_id IS NOT NULL OR v_market.code IS NULL
     OR p_currency IS DISTINCT FROM v_market.currency_code OR p_gateway IS DISTINCT FROM v_market.payment_gateway
     OR NULLIF(btrim(p_intent_reference),'') IS NULL OR length(p_intent_reference)>100 THEN
    RETURN jsonb_build_object('error','card_not_available');
  END IF;
  PERFORM id FROM public.pending_transfers WHERE order_id=p_order_id FOR UPDATE;
  SELECT * INTO v_marker FROM public.order_stock_applications WHERE order_id=p_order_id FOR UPDATE;
  IF NOT FOUND OR v_marker.reservation_class<>'instant' OR v_marker.expires_at IS DISTINCT FROM v_tender.card_deadline
     OR v_marker.payment_id IS NOT NULL OR v_marker.expires_at<=clock_timestamp() THEN RETURN jsonb_build_object('error','reservation_not_open'); END IF;
  PERFORM id FROM public.payments WHERE order_id=p_order_id OR metadata->>'order_id'=p_order_id::text FOR UPDATE;
  SELECT * INTO v_attempt FROM public.web_order_card_attempts WHERE order_id=p_order_id AND state IN ('pre_dispatch','dispatched') FOR UPDATE;
  IF FOUND THEN
    IF v_attempt.revision=p_revision AND v_attempt.gateway=p_gateway AND v_attempt.intent_reference=p_intent_reference
        AND v_attempt.currency=p_currency THEN
      RETURN jsonb_build_object('attempt_id',v_attempt.id,'replay',true,'state',v_attempt.state);
    END IF;
    RETURN jsonb_build_object('error','card_attempt_unresolved');
  END IF;
  IF EXISTS(SELECT 1 FROM public.pending_transfers WHERE order_id=p_order_id AND status='pending')
      OR EXISTS(SELECT 1 FROM public.payments WHERE (order_id=p_order_id OR metadata->>'order_id'=p_order_id::text)
                AND (status<>'failed' OR finalization_processing_at IS NOT NULL OR finalization_completed_at IS NOT NULL)) THEN
    RETURN jsonb_build_object('error','competing_payment');
  END IF;
  INSERT INTO public.web_order_card_attempts (business_id,order_id,revision,gateway,intent_reference,amount,currency)
    VALUES(p_business_id,p_order_id,p_revision,p_gateway,p_intent_reference,v_order.total_amount,p_currency)
    RETURNING * INTO v_attempt;
  INSERT INTO public.web_order_tender_events(business_id,order_id,revision,event_type,customer_user_id,attempt_id)
    VALUES(p_business_id,p_order_id,p_revision,'card_claimed',v_tender.customer_user_id,v_attempt.id);
  RETURN jsonb_build_object('attempt_id',v_attempt.id,'state',v_attempt.state);
END;
$$;

-- Future private adapter wrapper uses this after taking the tender lock and
-- before invoking existing pre-provider payment-row authority. Its matching
-- attempt must be bound and mark removed in that SAME transaction. M640 provides
-- no exposed wrapper and no payment-row creation or fee/custody logic.
CREATE OR REPLACE FUNCTION private.web_tender_permit_card_row_640(p_business_id uuid,p_order_id uuid,p_revision integer,p_attempt_id uuid)
RETURNS boolean LANGUAGE plpgsql SECURITY DEFINER SET search_path = ''
AS $$
DECLARE v_tender public.web_order_tenders%ROWTYPE; v_market public.countries%ROWTYPE;
BEGIN
  v_tender:=private.web_tender_lock_640(p_business_id,p_order_id,p_revision);
  IF v_tender.order_id IS NULL OR v_tender.state<>'open' OR v_tender.method<>'card'
     OR v_tender.card_deadline<=clock_timestamp() THEN RETURN false; END IF;
  v_market:=private.web_tender_market_640(p_business_id);
  IF v_market.code IS NULL THEN RETURN false; END IF;
  PERFORM id FROM public.pending_transfers WHERE order_id=p_order_id FOR UPDATE;
  PERFORM id FROM public.order_stock_applications WHERE order_id=p_order_id AND reservation_class='instant'
      AND payment_id IS NULL AND expires_at=v_tender.card_deadline AND expires_at>clock_timestamp() FOR UPDATE;
  IF NOT FOUND OR NOT EXISTS (SELECT 1 FROM public.web_order_card_attempts WHERE id=p_attempt_id AND order_id=p_order_id
      AND revision=p_revision AND state='pre_dispatch' AND payment_id IS NULL
      AND gateway=v_market.payment_gateway AND currency=v_market.currency_code) THEN RETURN false; END IF;
  INSERT INTO private.web_tender_write_marks_640 VALUES(txid_current(),p_order_id,'card_payment');
  RETURN true;
END;
$$;

CREATE OR REPLACE FUNCTION private.web_tender_bind_card_640(p_business_id uuid,p_order_id uuid,p_revision integer,
  p_attempt_id uuid,p_payment_id uuid)
RETURNS boolean LANGUAGE plpgsql SECURITY DEFINER SET search_path = ''
AS $$
DECLARE v_tender public.web_order_tenders%ROWTYPE; v_attempt public.web_order_card_attempts%ROWTYPE;
  v_payment public.payments%ROWTYPE; v_marker public.order_stock_applications%ROWTYPE;
  v_market public.countries%ROWTYPE;
BEGIN
  v_tender:=private.web_tender_lock_640(p_business_id,p_order_id,p_revision);
  IF v_tender.order_id IS NULL OR v_tender.state<>'open' OR v_tender.method<>'card'
      OR NOT private.web_tender_marked_640(p_order_id,ARRAY['card_payment']) THEN RETURN false; END IF;
  SELECT * INTO v_attempt FROM public.web_order_card_attempts WHERE id=p_attempt_id AND order_id=p_order_id
    AND revision=p_revision AND state='pre_dispatch' AND payment_id IS NULL FOR UPDATE;
  IF NOT FOUND THEN RETURN false; END IF;
  v_market:=private.web_tender_market_640(p_business_id);
  IF v_market.code IS NULL OR v_attempt.gateway IS DISTINCT FROM v_market.payment_gateway
      OR v_attempt.currency IS DISTINCT FROM v_market.currency_code THEN RETURN false; END IF;
  PERFORM id FROM public.pending_transfers WHERE order_id=p_order_id FOR UPDATE;
  SELECT * INTO v_marker FROM public.order_stock_applications WHERE order_id=p_order_id FOR UPDATE;
  IF NOT FOUND OR v_marker.reservation_class<>'instant' OR v_marker.expires_at IS DISTINCT FROM v_tender.card_deadline THEN RETURN false; END IF;
  SELECT * INTO v_payment FROM public.payments WHERE id=p_payment_id FOR UPDATE;
  IF NOT FOUND OR v_payment.business_id IS DISTINCT FROM p_business_id OR v_payment.order_id IS DISTINCT FROM p_order_id
     OR v_payment.gateway IS DISTINCT FROM v_attempt.gateway OR v_payment.gateway_reference IS DISTINCT FROM v_attempt.intent_reference
     OR v_payment.currency IS DISTINCT FROM v_attempt.currency OR v_payment.amount IS DISTINCT FROM v_attempt.amount
     OR v_payment.status<>'pending' OR v_payment.provider_init_state IS DISTINCT FROM 'pre_dispatch'
     OR v_payment.finalization_processing_at IS NOT NULL OR v_payment.finalization_completed_at IS NOT NULL THEN
    RETURN false;
  END IF;
  UPDATE public.web_order_card_attempts SET payment_id=p_payment_id WHERE id=p_attempt_id;
  INSERT INTO public.web_order_tender_events(business_id,order_id,revision,event_type,attempt_id)
    VALUES(p_business_id,p_order_id,p_revision,'card_bound',p_attempt_id);
  DELETE FROM private.web_tender_write_marks_640 WHERE txid=txid_current() AND order_id=p_order_id AND purpose='card_payment';
  RETURN true;
END;
$$;

-- No provider calls in SQL. A successful one-time CAS is the only permission for
-- the compatible future adapter to dispatch, after transaction COMMIT.
CREATE OR REPLACE FUNCTION private.web_tender_dispatch_card_640(p_business_id uuid,p_order_id uuid,p_revision integer,p_attempt_id uuid)
RETURNS boolean LANGUAGE plpgsql SECURITY DEFINER SET search_path = ''
AS $$
DECLARE v_tender public.web_order_tenders%ROWTYPE; v_attempt public.web_order_card_attempts%ROWTYPE;
  v_marker public.order_stock_applications%ROWTYPE; v_market public.countries%ROWTYPE;
BEGIN
  v_tender:=private.web_tender_lock_640(p_business_id,p_order_id,p_revision);
  IF v_tender.order_id IS NULL OR v_tender.state<>'open' OR v_tender.method<>'card'
      OR v_tender.card_deadline<=clock_timestamp() THEN RETURN false; END IF;
  SELECT * INTO v_attempt FROM public.web_order_card_attempts WHERE id=p_attempt_id AND order_id=p_order_id
     AND revision=p_revision AND state='pre_dispatch' AND payment_id IS NOT NULL FOR UPDATE;
  IF NOT FOUND THEN RETURN false; END IF;
  v_market:=private.web_tender_market_640(p_business_id);
  IF v_market.code IS NULL OR v_attempt.gateway IS DISTINCT FROM v_market.payment_gateway
      OR v_attempt.currency IS DISTINCT FROM v_market.currency_code THEN RETURN false; END IF;
  PERFORM id FROM public.pending_transfers WHERE order_id=p_order_id FOR UPDATE;
  SELECT * INTO v_marker FROM public.order_stock_applications WHERE order_id=p_order_id FOR UPDATE;
  IF NOT FOUND OR v_marker.reservation_class<>'instant' OR v_marker.expires_at IS DISTINCT FROM v_tender.card_deadline
      OR v_marker.expires_at<=clock_timestamp() THEN RETURN false; END IF;
  INSERT INTO private.web_tender_write_marks_640 VALUES(txid_current(),p_order_id,'card_payment');
  UPDATE public.payments SET provider_init_state='dispatched' WHERE id=v_attempt.payment_id
    AND business_id=p_business_id AND order_id=p_order_id AND status='pending' AND provider_init_state='pre_dispatch'
    AND finalization_processing_at IS NULL AND finalization_completed_at IS NULL;
  IF NOT FOUND THEN
    DELETE FROM private.web_tender_write_marks_640 WHERE txid=txid_current() AND order_id=p_order_id AND purpose='card_payment';
    RETURN false;
  END IF;
  UPDATE public.web_order_card_attempts SET state='dispatched',dispatched_at=clock_timestamp() WHERE id=p_attempt_id;
  INSERT INTO public.web_order_tender_events(business_id,order_id,revision,event_type,attempt_id)
    VALUES(p_business_id,p_order_id,p_revision,'card_dispatched',p_attempt_id);
  DELETE FROM private.web_tender_write_marks_640 WHERE txid=txid_current() AND order_id=p_order_id AND purpose='card_payment';
  RETURN true;
END;
$$;

-- No timeout, missing row or raw gateway label is terminal evidence after
-- dispatch. M640 recognizes only the existing canonical taxable release record.
-- Dispatched untaxed attempts stay fenced until the later immutable verified
-- provider observation authority is installed. Before CAS a claim can release.
CREATE OR REPLACE FUNCTION private.web_tender_terminal_card_640(p_business_id uuid,p_order_id uuid,p_revision integer,p_attempt_id uuid)
RETURNS boolean LANGUAGE plpgsql SECURITY DEFINER SET search_path = ''
AS $$
DECLARE v_tender public.web_order_tenders%ROWTYPE; v_attempt public.web_order_card_attempts%ROWTYPE;
  v_payment public.payments%ROWTYPE; v_reason text;
BEGIN
  v_tender:=private.web_tender_lock_640(p_business_id,p_order_id,p_revision);
  IF v_tender.order_id IS NULL OR v_tender.state<>'open' OR v_tender.method<>'card' THEN RETURN false; END IF;
  SELECT * INTO v_attempt FROM public.web_order_card_attempts WHERE id=p_attempt_id AND order_id=p_order_id
      AND revision=p_revision FOR UPDATE;
  IF NOT FOUND OR v_attempt.state='won' THEN RETURN false; END IF;
  IF v_attempt.state='terminal' THEN RETURN true; END IF;
  PERFORM id FROM public.pending_transfers WHERE order_id=p_order_id FOR UPDATE;
  PERFORM id FROM public.order_stock_applications WHERE order_id=p_order_id FOR UPDATE;
  IF v_attempt.payment_id IS NOT NULL THEN
    SELECT * INTO v_payment FROM public.payments WHERE id=v_attempt.payment_id FOR UPDATE;
    IF NOT FOUND OR v_payment.status IN ('success','refunded') OR v_payment.finalization_processing_at IS NOT NULL
        OR v_payment.finalization_completed_at IS NOT NULL THEN RETURN false; END IF;
  END IF;
  IF v_attempt.state='pre_dispatch' THEN
    IF v_attempt.payment_id IS NOT NULL THEN
      IF v_payment.provider_init_state IS DISTINCT FROM 'pre_dispatch' THEN RETURN false; END IF;
      IF v_payment.tax_allocation IS NOT NULL THEN
        IF NOT public.release_merchant_tax_payment_980(v_payment.id,'not_dispatched',NULL) THEN RETURN false; END IF;
      ELSE
        UPDATE public.payments SET status='failed',gateway_status='not_dispatched' WHERE id=v_payment.id;
        IF NOT FOUND THEN RAISE EXCEPTION 'managed_web_payment_release_failed'; END IF;
      END IF;
    END IF;
    v_reason:='not_dispatched';
  ELSE
    IF v_attempt.payment_id IS NULL OR v_payment.tax_allocation IS NULL OR v_payment.status<>'failed'
       OR v_payment.gateway_status NOT IN ('provider_terminal_failed','provider_terminal_abandoned','provider_terminal_expired')
       OR NOT EXISTS (SELECT 1 FROM public.merchant_tax_payment_ledger
           WHERE payment_id=v_payment.id AND business_id=p_business_id AND entity_kind='order' AND entity_id=p_order_id
             AND intent_reference=v_attempt.intent_reference AND released_at IS NOT NULL AND release_reason='provider_declined') THEN
      RETURN false;
    END IF;
    v_reason:=v_payment.gateway_status;
  END IF;
  UPDATE public.web_order_card_attempts SET state='terminal',terminal_at=clock_timestamp(),terminal_reason=v_reason WHERE id=p_attempt_id;
  INSERT INTO public.web_order_tender_events(business_id,order_id,revision,event_type,attempt_id)
    VALUES(p_business_id,p_order_id,p_revision,'card_terminal',p_attempt_id);
  RETURN true;
END;
$$;

-- Called only from the guarded existing canonical stock winner, under the
-- accounting lock and locked order. Initial reservation must still exist.
CREATE OR REPLACE FUNCTION private.web_tender_card_winner_640(p_order_id uuid,p_payment_id uuid)
RETURNS boolean LANGUAGE plpgsql SECURITY DEFINER SET search_path = ''
AS $$
DECLARE v_tender public.web_order_tenders%ROWTYPE; v_attempt public.web_order_card_attempts%ROWTYPE;
  v_payment public.payments%ROWTYPE; v_marker public.order_stock_applications%ROWTYPE;
BEGIN
  SELECT * INTO v_tender FROM public.web_order_tenders WHERE order_id=p_order_id FOR UPDATE;
  IF NOT FOUND OR v_tender.method<>'card' OR p_payment_id IS NULL THEN RETURN false; END IF;
  PERFORM private.web_tender_require_rc_640();
  IF v_tender.state='card_paid' THEN
    IF v_tender.winner_payment_id IS DISTINCT FROM p_payment_id THEN RETURN false; END IF;
    INSERT INTO private.web_tender_write_marks_640 VALUES(txid_current(),p_order_id,'card_winner');
    RETURN true;
  END IF;
  IF v_tender.state<>'open' THEN RETURN false; END IF;
  SELECT * INTO v_attempt FROM public.web_order_card_attempts WHERE order_id=p_order_id AND revision=v_tender.revision
    AND payment_id=p_payment_id AND state='dispatched' FOR UPDATE;
  IF NOT FOUND THEN RETURN false; END IF;
  PERFORM id FROM public.pending_transfers WHERE order_id=p_order_id FOR UPDATE;
  IF EXISTS(SELECT 1 FROM public.pending_transfers WHERE order_id=p_order_id AND status='pending') THEN RETURN false; END IF;
  SELECT * INTO v_marker FROM public.order_stock_applications WHERE order_id=p_order_id FOR UPDATE;
  IF NOT FOUND OR v_marker.reservation_class<>'instant' OR v_marker.payment_id IS NOT NULL THEN RETURN false; END IF;
  SELECT * INTO v_payment FROM public.payments WHERE id=p_payment_id FOR UPDATE;
  IF NOT FOUND OR v_payment.order_id IS DISTINCT FROM p_order_id OR v_payment.business_id IS DISTINCT FROM v_tender.business_id
     OR v_payment.gateway IS DISTINCT FROM v_attempt.gateway OR v_payment.amount IS DISTINCT FROM v_attempt.amount
     OR v_payment.currency IS DISTINCT FROM v_attempt.currency OR v_payment.status<>'success' THEN RETURN false; END IF;
  INSERT INTO private.web_tender_write_marks_640 VALUES(txid_current(),p_order_id,'card_winner');
  UPDATE public.web_order_tenders SET state='card_paid',winner_payment_id=p_payment_id WHERE order_id=p_order_id;
  UPDATE public.web_order_card_attempts SET state='won',terminal_at=clock_timestamp() WHERE id=v_attempt.id;
  INSERT INTO public.web_order_tender_events(business_id,order_id,revision,event_type,attempt_id)
    VALUES(v_tender.business_id,p_order_id,v_tender.revision,'card_won',v_attempt.id);
  RETURN true;
END;
$$;


-- Explicit pre-proof customer cancel/switch requires the current offer and a
-- no-funds-sent declaration. Expiration has no customer declaration and never
-- applies to an accepted proof. The first bank hard deadline never moves.
CREATE OR REPLACE FUNCTION private.web_tender_close_640(p_business_id uuid,p_order_id uuid,p_revision integer,
  p_offer_id uuid,p_customer_user_id uuid,p_action text,p_no_funds_sent boolean)
RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path = ''
AS $$
DECLARE v_tender public.web_order_tenders%ROWTYPE; v_offer public.web_order_bank_offers%ROWTYPE;
  v_order public.orders%ROWTYPE; v_transfer public.pending_transfers%ROWTYPE;
  v_marker public.order_stock_applications%ROWTYPE; v_now timestamptz; v_result jsonb; v_deadline timestamptz;
BEGIN
  v_tender:=private.web_tender_lock_640(p_business_id,p_order_id,p_revision);
  IF v_tender.order_id IS NULL AND p_action='switch_to_card' AND p_revision BETWEEN 1 AND 2147483646 THEN
    -- A lost response may replay only its exact completed transition, with the
    -- stored card deadline. An intervening tender revision prevents replay.
    v_tender:=private.web_tender_lock_640(p_business_id,p_order_id,p_revision+1);
    IF v_tender.order_id IS NOT NULL AND v_tender.state='open' AND v_tender.method='card'
       AND p_customer_user_id=v_tender.customer_user_id AND p_no_funds_sent IS TRUE
       AND EXISTS(SELECT 1 FROM public.web_order_bank_offers WHERE id=p_offer_id AND order_id=p_order_id
          AND revision=p_revision AND state='switched')
       AND EXISTS(SELECT 1 FROM public.web_order_tender_events WHERE order_id=p_order_id AND revision=p_revision
          AND offer_id=p_offer_id AND event_type='switched' AND customer_user_id=p_customer_user_id AND no_funds_sent) THEN
      RETURN jsonb_build_object('switched',true,'replay',true,'revision',v_tender.revision,'card_deadline',v_tender.card_deadline);
    END IF;
    RETURN jsonb_build_object('error','not_current_tender');
  END IF;
  IF v_tender.order_id IS NULL OR v_tender.state<>'open' OR p_action IS NULL
     OR p_action NOT IN ('cancel','expire','switch_to_card') THEN RETURN jsonb_build_object('error','not_current_tender'); END IF;
  IF p_action='expire' THEN
    IF p_customer_user_id IS NOT NULL OR p_no_funds_sent IS NOT NULL THEN RETURN jsonb_build_object('error','invalid_expiry_actor'); END IF;
  ELSIF p_customer_user_id IS DISTINCT FROM v_tender.customer_user_id THEN
    RETURN jsonb_build_object('error','wrong_customer');
  END IF;
  SELECT * INTO v_order FROM public.orders WHERE id=p_order_id;
  IF v_order.status<>'pending' OR v_order.payment_id IS NOT NULL THEN RETURN jsonb_build_object('error','order_not_pending'); END IF;
  IF v_tender.method='bank_transfer' THEN
    SELECT * INTO v_offer FROM public.web_order_bank_offers WHERE order_id=p_order_id
       AND id=p_offer_id AND revision=p_revision AND state='open' FOR UPDATE;
    IF NOT FOUND THEN RETURN jsonb_build_object('error','not_current_offer'); END IF;
    IF v_offer.accepted_proof_id IS NOT NULL THEN RETURN jsonb_build_object('error','merchant_resolution_required'); END IF;
    IF p_action<>'expire' AND p_no_funds_sent IS DISTINCT FROM TRUE THEN
      RETURN jsonb_build_object('error','no_funds_sent_confirmation_required');
    END IF;
    SELECT * INTO v_transfer FROM public.pending_transfers WHERE id=v_offer.transfer_id AND order_id=p_order_id
       AND business_id=p_business_id FOR UPDATE;
    IF NOT FOUND OR v_transfer.status<>'pending' OR v_transfer.expires_at IS DISTINCT FROM v_offer.expires_at
       OR v_transfer.proof_submitted_at IS NOT NULL OR v_transfer.proof_protected IS TRUE
       OR v_transfer.proof_image_url IS NOT NULL OR v_transfer.proof_text IS NOT NULL THEN
      RETURN jsonb_build_object('error','merchant_resolution_required');
    END IF;
  ELSIF p_offer_id IS NOT NULL OR p_action='switch_to_card' OR p_no_funds_sent IS NOT NULL THEN
    RETURN jsonb_build_object('error','not_current_offer');
  END IF;
  PERFORM id FROM public.pending_transfers WHERE order_id=p_order_id FOR UPDATE;
  SELECT * INTO v_marker FROM public.order_stock_applications WHERE order_id=p_order_id FOR UPDATE;
  IF NOT FOUND OR v_marker.payment_id IS NOT NULL OR
    (v_tender.method='card' AND (v_marker.reservation_class<>'instant' OR v_marker.expires_at IS DISTINCT FROM v_tender.card_deadline))
    OR (v_tender.method='bank_transfer' AND (v_marker.reservation_class<>'bank_transfer' OR v_marker.expires_at IS DISTINCT FROM v_offer.expires_at)) THEN
    RETURN jsonb_build_object('error','reservation_not_current');
  END IF;
  PERFORM id FROM public.payments WHERE order_id=p_order_id OR metadata->>'order_id'=p_order_id::text FOR UPDATE;
  IF EXISTS (SELECT 1 FROM public.web_order_card_attempts WHERE order_id=p_order_id AND state<>'terminal')
     OR EXISTS (SELECT 1 FROM public.payments WHERE (order_id=p_order_id OR metadata->>'order_id'=p_order_id::text)
       AND (status<>'failed' OR finalization_processing_at IS NOT NULL OR finalization_completed_at IS NOT NULL)) THEN
    RETURN jsonb_build_object('error','competing_payment');
  END IF;
  v_now:=clock_timestamp();
  IF p_action='expire' AND v_marker.expires_at>v_now THEN RETURN jsonb_build_object('error','within_hold'); END IF;
  IF p_action='switch_to_card' AND (v_offer.expires_at<=v_now OR v_tender.bank_deadline<=v_now) THEN
    RETURN jsonb_build_object('error','bank_window_expired');
  END IF;
  INSERT INTO private.web_tender_write_marks_640 VALUES(txid_current(),p_order_id,'close');
  IF v_offer.id IS NOT NULL THEN
    UPDATE public.web_order_bank_offers SET state=CASE p_action WHEN 'switch_to_card' THEN 'switched'
       WHEN 'expire' THEN 'expired' ELSE 'cancelled' END,closed_at=v_now WHERE id=v_offer.id;
    UPDATE public.pending_transfers SET status=CASE WHEN p_action='expire' THEN 'expired' ELSE 'cancelled' END
      WHERE id=v_offer.transfer_id AND status='pending';
    IF NOT FOUND THEN RAISE EXCEPTION 'managed_web_close_transfer_failed'; END IF;
  END IF;
  IF p_action='switch_to_card' THEN
    v_deadline:=least(v_now+interval '30 minutes',v_tender.bank_deadline);
    UPDATE public.order_stock_applications SET reservation_class='instant',expires_at=v_deadline WHERE order_id=p_order_id;
    UPDATE public.web_order_tenders SET method='card',revision=revision+1,card_deadline=v_deadline WHERE order_id=p_order_id;
    INSERT INTO public.web_order_tender_events (business_id,order_id,revision,event_type,customer_user_id,offer_id,no_funds_sent)
      VALUES(p_business_id,p_order_id,p_revision,'switched',p_customer_user_id,v_offer.id,true);
    v_result:=jsonb_build_object('switched',true,'revision',p_revision+1,'card_deadline',v_deadline);
  ELSE
    UPDATE public.web_order_tenders SET state=CASE p_action WHEN 'expire' THEN 'expired' ELSE 'cancelled' END WHERE order_id=p_order_id;
    v_result:=public.cancel_order_immediate(p_order_id,CASE p_action WHEN 'expire' THEN 'managed_web_expired' ELSE 'customer_cancel' END);
    IF (v_result->>'cancelled')::boolean IS DISTINCT FROM TRUE THEN
      RAISE EXCEPTION 'managed_web_canonical_close_refused:%',v_result->>'reason';
    END IF;
    INSERT INTO public.web_order_tender_events (business_id,order_id,revision,event_type,customer_user_id,offer_id,no_funds_sent)
      VALUES(p_business_id,p_order_id,p_revision,CASE p_action WHEN 'expire' THEN 'expired' ELSE 'customer_cancelled' END,
        p_customer_user_id,v_offer.id,p_no_funds_sent);
  END IF;
  DELETE FROM private.web_tender_write_marks_640 WHERE txid=txid_current() AND order_id=p_order_id AND purpose='close';
  RETURN v_result;
END;
$$;

-- A private adapter cannot accidentally COMMIT an unbound card row or an
-- outstanding temporary mark. This checks at transaction end, after binding.
CREATE OR REPLACE FUNCTION private.web_tender_mark_cleanup_640()
RETURNS trigger LANGUAGE plpgsql SECURITY DEFINER SET search_path = ''
AS $$
BEGIN
  IF EXISTS(SELECT 1 FROM private.web_tender_write_marks_640 WHERE txid=NEW.txid AND order_id=NEW.order_id AND purpose=NEW.purpose) THEN
    RAISE EXCEPTION 'managed_web_unclosed_transaction_mark';
  END IF;
  RETURN NULL;
END;
$$;
DROP TRIGGER IF EXISTS web_tender_mark_cleanup_640 ON private.web_tender_write_marks_640;
CREATE CONSTRAINT TRIGGER web_tender_mark_cleanup_640 AFTER INSERT ON private.web_tender_write_marks_640
  DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION private.web_tender_mark_cleanup_640();

CREATE OR REPLACE FUNCTION private.web_tender_bound_payment_640()
RETURNS trigger LANGUAGE plpgsql SECURITY DEFINER SET search_path = ''
AS $$
DECLARE v_order uuid;
BEGIN
  v_order:=private.web_tender_payment_order_640(NEW.order_id,NEW.metadata);
  IF v_order IS NOT NULL AND NOT EXISTS(SELECT 1 FROM public.web_order_card_attempts WHERE order_id=v_order AND payment_id=NEW.id) THEN
    RAISE EXCEPTION 'managed_web_unbound_card_payment';
  END IF;
  RETURN NULL;
END;
$$;
DROP TRIGGER IF EXISTS web_tender_bound_payment_640 ON public.payments;
CREATE CONSTRAINT TRIGGER web_tender_bound_payment_640 AFTER INSERT ON public.payments
  DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION private.web_tender_bound_payment_640();


-- Legacy bodies are identical except for managed-only gates and the exact card winner.
CREATE OR REPLACE FUNCTION public.submit_transfer_proof(
  p_transfer_id UUID,
  p_business_id UUID,
  p_proof_type TEXT,
  p_proof_image_url TEXT,
  p_proof_text TEXT,
  p_ocr_result JSONB,
  p_verified_by_ocr BOOLEAN DEFAULT FALSE
) RETURNS JSONB
LANGUAGE plpgsql SECURITY DEFINER SET search_path = public
AS $$
DECLARE
  v_transfer RECORD;
  v_order RECORD;
  v_order_id UUID;
  v_marker RECORD;
  v_now TIMESTAMPTZ := NOW();
  v_rows INTEGER;
BEGIN
  -- Discover only; never take a transfer lock before its associated order.
  SELECT order_id INTO v_order_id
  FROM pending_transfers WHERE id = p_transfer_id;
  IF NOT FOUND THEN
    RETURN '{"submitted":false,"reason":"not_found"}'::jsonb;
  END IF;

  -- 1. Lock the discovered order first, matching confirmation and cleanup.
  IF v_order_id IS NOT NULL THEN
    SELECT id, business_id, status INTO v_order
    FROM orders WHERE id = v_order_id FOR UPDATE;
    IF NOT FOUND THEN
      RETURN '{"submitted":false,"reason":"order_not_found"}'::jsonb;
    END IF;
  END IF;

  IF EXISTS (SELECT 1 FROM public.web_order_tenders WHERE order_id=v_order_id) THEN
    RETURN '{"submitted":false,"reason":"managed_web_authority_required"}'::jsonb;
  END IF;

  -- 2. Lock and re-read the transfer; discovery was not authoritative.
  SELECT id, business_id, status, order_id, expires_at, proof_submitted_at
  INTO v_transfer
  FROM pending_transfers WHERE id = p_transfer_id FOR UPDATE;
  IF NOT FOUND THEN
    RETURN '{"submitted":false,"reason":"not_found"}'::jsonb;
  END IF;
  IF v_transfer.order_id IS DISTINCT FROM v_order_id THEN
    RETURN '{"submitted":false,"reason":"transfer_order_changed"}'::jsonb;
  END IF;
  IF v_transfer.business_id IS DISTINCT FROM p_business_id THEN
    RETURN '{"submitted":false,"reason":"business_mismatch"}'::jsonb;
  END IF;
  IF v_transfer.status != 'pending' THEN
    RETURN jsonb_build_object('submitted', false, 'reason', 'status_' || v_transfer.status);
  END IF;

  -- Deadline and first-proof timestamp retain the existing DB-time semantics.
  IF v_transfer.expires_at <= v_now THEN
    RETURN '{"submitted":false,"reason":"transfer_expired"}'::jsonb;
  END IF;

  -- 3. Validate the locked order and then lock its stock marker.
  IF v_order_id IS NOT NULL THEN
    IF v_order.business_id IS DISTINCT FROM p_business_id THEN
      RETURN '{"submitted":false,"reason":"business_mismatch"}'::jsonb;
    END IF;
    IF v_order.status != 'pending' THEN
      RETURN jsonb_build_object('submitted', false, 'reason', 'order_' || v_order.status);
    END IF;
    SELECT reservation_class INTO v_marker
    FROM order_stock_applications WHERE order_id = v_order_id FOR UPDATE;
    IF FOUND AND v_marker.reservation_class = 'committed' THEN
      RETURN '{"submitted":false,"reason":"online_payment_won"}'::jsonb;
    END IF;
  END IF;

  -- 4. Write proof with DB-authoritative timestamp (immutable first submission)
  UPDATE pending_transfers SET
    proof_type = p_proof_type,
    proof_image_url = COALESCE(p_proof_image_url, proof_image_url),
    proof_text = COALESCE(p_proof_text, proof_text),
    proof_submitted_at = COALESCE(proof_submitted_at, v_now),
    verified_by_ocr = p_verified_by_ocr,
    ocr_result = p_ocr_result,
    updated_at = v_now
  WHERE id = p_transfer_id AND status = 'pending';

  GET DIAGNOSTICS v_rows = ROW_COUNT;
  IF v_rows < 1 THEN
    RETURN '{"submitted":false,"reason":"update_failed"}'::jsonb;
  END IF;

  RETURN jsonb_build_object('submitted', true, 'transfer_id', p_transfer_id,
    'proof_submitted_at', COALESCE(v_transfer.proof_submitted_at, v_now));
END; $$;

CREATE OR REPLACE FUNCTION public.confirm_order_transfer_atomic(p_transfer_id uuid, p_order_id uuid, p_business_id uuid, p_confirmed_by uuid, p_approve_fulfillment boolean)
 RETURNS jsonb
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public'
AS $function$
DECLARE
  v_order RECORD;
  v_transfer RECORD;
  v_marker RECORD;
  v_has_payment BOOLEAN;
  v_new_payment_id UUID;
  v_now TIMESTAMPTZ := NOW();
  v_tax_source jsonb;
BEGIN
  PERFORM accounting_private.accounting_business_lock(p_business_id);
  -- 1. Lock order (consistent: order → transfer → marker)
  SELECT id, status, business_id, total_amount, promo_code_id
  INTO v_order FROM orders WHERE id = p_order_id FOR UPDATE;

  IF NOT FOUND THEN RETURN '{"confirmed":false,"reason":"order_not_found"}'::jsonb; END IF;
  IF v_order.status = 'confirmed' THEN RETURN '{"confirmed":false,"reason":"already_confirmed"}'::jsonb; END IF;
  IF v_order.status != 'pending' THEN RETURN jsonb_build_object('confirmed', false, 'reason', v_order.status); END IF;
  IF v_order.business_id != p_business_id THEN RETURN '{"confirmed":false,"reason":"business_mismatch"}'::jsonb; END IF;

  -- M640 is intentionally inert: only the later accepted-proof authority can
  -- confirm a managed web transfer, regardless of legacy own-number holds.
  IF EXISTS (SELECT 1 FROM public.web_order_tenders WHERE order_id=p_order_id) THEN
    RETURN '{"confirmed":false,"reason":"managed_web_authority_required"}'::jsonb;
  END IF;

  -- 2. Lock transfer
  SELECT id, order_id, business_id, expected_amount, currency, reference_code,
         status, expires_at, metadata, customer_phone, customer_name,
         proof_submitted_at, proof_protected
  INTO v_transfer FROM pending_transfers WHERE id = p_transfer_id FOR UPDATE;

  IF NOT FOUND THEN RETURN '{"confirmed":false,"reason":"transfer_not_found"}'::jsonb; END IF;
  IF v_transfer.status = 'confirmed' THEN RETURN '{"confirmed":false,"reason":"transfer_already_confirmed"}'::jsonb; END IF;
  IF v_transfer.status != 'pending' THEN RETURN jsonb_build_object('confirmed', false, 'reason', 'transfer_' || v_transfer.status); END IF;
  IF v_transfer.order_id != p_order_id THEN RETURN '{"confirmed":false,"reason":"transfer_order_mismatch"}'::jsonb; END IF;
  IF v_transfer.business_id != p_business_id THEN RETURN '{"confirmed":false,"reason":"transfer_business_mismatch"}'::jsonb; END IF;

  -- 3. Lock marker
  SELECT id, reservation_class, expires_at, payment_id
  INTO v_marker FROM order_stock_applications WHERE order_id = p_order_id FOR UPDATE;

  IF NOT FOUND THEN RETURN '{"confirmed":false,"reason":"no_stock_marker"}'::jsonb; END IF;
  IF v_marker.reservation_class != 'bank_transfer' THEN
    RETURN jsonb_build_object('confirmed', false, 'reason', 'marker_class_' || v_marker.reservation_class);
  END IF;

  -- Expiry gate: allow if (a) not expired, OR (b) proof-protected with timely proof
  IF v_transfer.proof_protected
     AND v_transfer.proof_submitted_at IS NOT NULL
     AND v_transfer.proof_submitted_at <= v_transfer.expires_at THEN
    -- Proof was submitted before original deadline (DB timestamps).
    -- Original deadlines are preserved — NOT nullified or extended.
    -- Marker and transfer expires_at remain at their original values.
    -- Merchant can confirm because timely proof was submitted.
    -- Additional validation: marker and transfer deadlines must still match.
    IF v_marker.expires_at IS NULL OR v_transfer.expires_at IS NULL
       OR v_marker.expires_at != v_transfer.expires_at THEN
      RETURN '{"confirmed":false,"reason":"deadline_mismatch"}'::jsonb;
    END IF;
    -- Skip the expires_at <= NOW() check (proof-protected)
  ELSE
    -- Standard M394 expiry checks (unchanged)
    IF v_marker.expires_at IS NULL OR v_transfer.expires_at IS NULL
       OR v_marker.expires_at != v_transfer.expires_at THEN
      RETURN '{"confirmed":false,"reason":"deadline_mismatch"}'::jsonb;
    END IF;
    -- M595: a transfer held by the own-number 7-day hold (read from the server-side hold record, never from
    -- the caller) passes this gate until the hold ends (Owner Card A, #736 §5.4).
    IF v_marker.expires_at <= v_now
       AND NOT COALESCE((SELECT h.until > v_now AND h.until > v_transfer.expires_at
                           FROM (SELECT private.own_number_transfer_hold_until(pt.business_id, pt.created_at) AS until
                                   FROM pending_transfers pt WHERE pt.id = v_transfer.id) h), false) THEN
      RETURN '{"confirmed":false,"reason":"reservation_expired"}'::jsonb;
    END IF;
  END IF;

  IF v_marker.payment_id IS NOT NULL THEN
    RETURN '{"confirmed":false,"reason":"marker_has_payment"}'::jsonb;
  END IF;

  -- 4. Payment conflict fence (unchanged from M394)
  PERFORM id FROM payments
  WHERE (order_id = p_order_id OR metadata->>'order_id' = p_order_id::text)
  FOR UPDATE;

  SELECT EXISTS (
    SELECT 1 FROM payments
    WHERE (order_id = p_order_id OR metadata->>'order_id' = p_order_id::text)
      AND (status = 'success'
        OR (finalization_processing_at IS NOT NULL
            AND finalization_processing_at > v_now - INTERVAL '5 minutes'))
  ) INTO v_has_payment;

  IF v_has_payment THEN
    RETURN '{"confirmed":false,"reason":"online_payment_won"}'::jsonb;
  END IF;

  -- 5. Amount validation (unchanged from M394)
  IF v_transfer.expected_amount != ROUND(v_order.total_amount * 100) THEN
    RETURN '{"confirmed":false,"reason":"amount_mismatch"}'::jsonb;
  END IF;

  -- 6. Fail-closed: reject non-representable fractional amounts
  v_tax_source:=private.tax_980_source(jsonb_build_object('order_id',p_order_id,'business_id',p_business_id),true);
  IF v_tax_source IS NULL AND v_transfer.expected_amount % 100 != 0 THEN
    RETURN '{"confirmed":false,"reason":"fractional_amount_unsupported"}'::jsonb;
  END IF;

  -- ── Winner mutations (atomic, unchanged from M394) ──

  -- 7. Void pending online payments
  UPDATE payments SET status = 'failed', gateway_status = 'bank_transfer_won'
  WHERE (order_id = p_order_id OR metadata->>'order_id' = p_order_id::text)
    AND status = 'pending';

  -- 8. Insert direct payment (major units, matching M394)
  IF v_tax_source IS NOT NULL THEN
    v_new_payment_id:=private.record_direct_tax_payment_980(jsonb_build_object(
      'business_id',p_business_id,'order_id',p_order_id,'amount',v_order.total_amount,'currency',v_transfer.currency,
      'gateway','direct','payment_method','bank_transfer','gateway_reference','transfer:'||v_transfer.reference_code,
      'metadata',jsonb_build_object('pending_transfer_id',p_transfer_id,'confirmed_by',p_confirmed_by,
        'customer_phone',v_transfer.customer_phone,'customer_name',v_transfer.customer_name,
        'transfer_reference',v_transfer.reference_code,'_direct_transfer',true)));
  ELSE
  INSERT INTO payments (
    business_id, amount, currency, status, payment_method, gateway,
    gateway_reference, gateway_status, order_id, paid_at,
    payment_authority_version, gateway_fee, fee_policy_version,
    metadata
  ) VALUES (
    p_business_id, v_order.total_amount, v_transfer.currency,
    'success', 'bank_transfer', 'direct',
    'transfer:' || v_transfer.reference_code, 'merchant_confirmed',
    p_order_id, v_now, 1, 0, 0,
    jsonb_build_object(
      'pending_transfer_id', p_transfer_id,
      'confirmed_by', p_confirmed_by,
      'customer_phone', v_transfer.customer_phone,
      'customer_name', v_transfer.customer_name,
      'transfer_reference', v_transfer.reference_code,
      '_direct_transfer', true
    )
  ) RETURNING id INTO v_new_payment_id;
  END IF;

  -- 9. Commit marker
  UPDATE order_stock_applications
  SET reservation_class = 'committed', expires_at = NULL, payment_id = v_new_payment_id
  WHERE order_id = p_order_id;

  -- 10. Confirm transfer
  UPDATE pending_transfers SET status = 'confirmed', confirmed_by = p_confirmed_by, confirmed_at = v_now
  WHERE id = p_transfer_id;

  -- 11. Order status: conditional on approval
  IF p_approve_fulfillment THEN
    UPDATE orders SET status = 'confirmed', updated_at = v_now
    WHERE id = p_order_id;
  ELSE
    UPDATE orders SET status = 'paid_pending_approval', updated_at = v_now
    WHERE id = p_order_id;
  END IF;

  -- 12. Finalize promo (payment-time effect regardless of approval)
  IF v_order.promo_code_id IS NOT NULL THEN
    UPDATE promo_reservations SET state = 'finalized'
    WHERE order_id = p_order_id AND state = 'reserved';
    IF FOUND THEN
      UPDATE promo_codes SET current_uses = current_uses + 1
      WHERE id = v_order.promo_code_id;
    END IF;
  END IF;

  RETURN jsonb_build_object(
    'confirmed', true,
    'order_total', v_order.total_amount,
    'payment_id', v_new_payment_id,
    'currency', v_transfer.currency,
    'reference_code', v_transfer.reference_code,
    'approved', p_approve_fulfillment
  );
END; $function$;

CREATE OR REPLACE FUNCTION public.reject_order_transfer_atomic(
  p_transfer_id UUID,
  p_order_id UUID,
  p_business_id UUID,
  p_reason TEXT DEFAULT 'merchant_rejected'
) RETURNS JSONB
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_order RECORD;
  v_transfer RECORD;
  v_marker RECORD;
  v_has_payment BOOLEAN := false;
  v_item RECORD;
  v_count INTEGER := 0;
BEGIN
  -- 1. Lock order FOR UPDATE
  SELECT id, status, business_id, promo_code_id, quote_request_id
  INTO v_order FROM orders WHERE id = p_order_id FOR UPDATE;

  IF NOT FOUND THEN
    RETURN jsonb_build_object('rejected', false, 'reason', 'order_not_found');
  END IF;
  IF v_order.status != 'pending' THEN
    RETURN jsonb_build_object('rejected', false, 'reason', v_order.status);
  END IF;
  IF v_order.business_id != p_business_id THEN
    RETURN jsonb_build_object('rejected', false, 'reason', 'business_mismatch');
  END IF;

  IF EXISTS (SELECT 1 FROM public.web_order_tenders WHERE order_id=p_order_id) THEN
    RETURN '{"rejected":false,"reason":"managed_web_authority_required"}'::jsonb;
  END IF;

  -- 2. Lock transfer
  SELECT id, order_id, business_id, status, expires_at
  INTO v_transfer
  FROM pending_transfers
  WHERE id = p_transfer_id
  FOR UPDATE;

  IF NOT FOUND THEN
    RETURN jsonb_build_object('rejected', false, 'reason', 'transfer_not_found');
  END IF;
  IF v_transfer.status != 'pending' THEN
    RETURN jsonb_build_object('rejected', false, 'reason', 'transfer_' || v_transfer.status);
  END IF;
  IF v_transfer.order_id != p_order_id THEN
    RETURN jsonb_build_object('rejected', false, 'reason', 'transfer_order_mismatch');
  END IF;
  -- R28/B8: Exact business binding
  IF v_transfer.business_id != p_business_id THEN
    RETURN jsonb_build_object('rejected', false, 'reason', 'transfer_business_mismatch');
  END IF;

  -- 3. Lock marker
  SELECT id, reservation_class, expires_at, payment_id
  INTO v_marker
  FROM order_stock_applications
  WHERE order_id = p_order_id
  FOR UPDATE;

  -- Marker validation for bank_transfer class
  IF FOUND THEN
    IF v_marker.reservation_class = 'committed' THEN
      RETURN jsonb_build_object('rejected', false, 'reason', 'committed_not_rejectable');
    END IF;
    IF v_marker.reservation_class = 'instant' THEN
      RETURN jsonb_build_object('rejected', false, 'reason', 'instant_not_rejectable');
    END IF;
    IF v_marker.reservation_class = 'prepayment' THEN
      RETURN jsonb_build_object('rejected', false, 'reason', 'prepayment_not_rejectable');
    END IF;
    -- bank_transfer: verify deadline matches transfer
    IF v_marker.reservation_class = 'bank_transfer' THEN
      IF v_marker.expires_at IS NULL OR v_transfer.expires_at IS NULL
         OR v_marker.expires_at != v_transfer.expires_at THEN
        RETURN jsonb_build_object('rejected', false, 'reason', 'deadline_mismatch');
      END IF;
    END IF;
  END IF;
  -- If no marker found (legacy): proceed with cancel, no stock restore

  -- 4. Lock ALL linked payment rows + payment fence
  PERFORM id FROM payments
  WHERE (order_id = p_order_id OR metadata->>'order_id' = p_order_id::text)
  FOR UPDATE;

  SELECT EXISTS (
    SELECT 1 FROM payments
    WHERE (order_id = p_order_id OR metadata->>'order_id' = p_order_id::text)
      AND (
        status = 'success'
        OR (finalization_processing_at IS NOT NULL
            AND finalization_processing_at > NOW() - INTERVAL '5 minutes')
      )
  ) INTO v_has_payment;

  IF v_has_payment THEN
    RETURN jsonb_build_object('rejected', false, 'reason', 'has_successful_payment');
  END IF;

  -- ── Rejection mutations ──

  -- 5. Reject the target transfer
  UPDATE pending_transfers
  SET status = 'rejected', rejected_reason = p_reason
  WHERE id = p_transfer_id;

  -- 6. Cancel other pending order transfers
  UPDATE pending_transfers SET status = 'cancelled'
  WHERE order_id = p_order_id AND status = 'pending' AND id != p_transfer_id;

  -- 7. Void pending online payment attempts
  UPDATE payments
  SET status = 'failed', gateway_status = 'transfer_rejected'
  WHERE (order_id = p_order_id OR metadata->>'order_id' = p_order_id::text)
    AND status = 'pending';

  -- 8. Restore stock if marker exists (exact M392 pattern)
  -- Re-read marker presence (FOUND may have been clobbered by payment UPDATE above)
  PERFORM id FROM order_stock_applications WHERE order_id = p_order_id;
  IF FOUND THEN
    FOR v_item IN
      SELECT oi.product_id, oi.variant_id, oi.quantity
      FROM order_items oi
      WHERE oi.order_id = p_order_id
      ORDER BY oi.product_id, oi.variant_id NULLS FIRST
    LOOP
      IF v_item.variant_id IS NOT NULL THEN
        UPDATE product_variants
        SET stock_quantity = COALESCE(stock_quantity, 0) + v_item.quantity
        WHERE id = v_item.variant_id AND stock_quantity IS NOT NULL;
      ELSIF v_item.product_id IS NOT NULL THEN
        UPDATE products
        SET stock_quantity = COALESCE(stock_quantity, 0) + v_item.quantity
        WHERE id = v_item.product_id
          AND track_inventory = true
          AND stock_quantity IS NOT NULL;
      END IF;
      v_count := v_count + 1;
    END LOOP;

    DELETE FROM order_stock_applications WHERE order_id = p_order_id;
  END IF;

  -- 9. Release promo (canonical reserved+finalized semantics)
  IF v_order.promo_code_id IS NOT NULL THEN
    DELETE FROM promo_reservations
    WHERE order_id = p_order_id AND state = 'reserved';

    IF EXISTS (SELECT 1 FROM promo_reservations WHERE order_id = p_order_id AND state = 'finalized') THEN
      UPDATE promo_codes SET current_uses = GREATEST(current_uses - 1, 0)
      WHERE id = v_order.promo_code_id;
      DELETE FROM promo_reservations WHERE order_id = p_order_id AND state = 'finalized';
    END IF;
  END IF;

  -- 10. Cancel order
  UPDATE orders SET status = 'cancelled', updated_at = NOW() WHERE id = p_order_id;

  -- 11. Quote reversion if applicable
  IF v_order.quote_request_id IS NOT NULL THEN
    UPDATE quote_requests
    SET status = 'quoted', order_id = NULL, responded_at = NULL
    WHERE id = v_order.quote_request_id
      AND status = 'accepted';
  END IF;

  RETURN jsonb_build_object(
    'rejected', true,
    'reason', p_reason,
    'stock_restored', v_count > 0,
    'items_restored', v_count
  );
END;
$$;

CREATE OR REPLACE FUNCTION public.cancel_stale_order_atomic(
  p_order_id UUID
) RETURNS JSONB
LANGUAGE plpgsql SECURITY DEFINER SET search_path = public
AS $$
DECLARE
  v_order RECORD;
  v_item RECORD;
  v_count INTEGER := 0;
  v_had_marker BOOLEAN := false;
  v_has_payment BOOLEAN := false;
  v_marker RECORD;
  v_proof_transfer RECORD;
  v_hold_until TIMESTAMPTZ;
BEGIN
  -- 1. Lock order row
  SELECT id, status, created_at, promo_code_id, payment_due
  INTO v_order FROM orders WHERE id = p_order_id FOR UPDATE;

  IF NOT FOUND THEN
    RETURN jsonb_build_object('cancelled', false, 'reason', 'not_found');
  END IF;

  IF EXISTS (SELECT 1 FROM public.web_order_tenders WHERE order_id=p_order_id) THEN
    RETURN jsonb_build_object('cancelled',false,'reason','managed_web_authority_required');
  END IF;

  -- 2. Status gate: only pending orders (skip confirmed, paid_pending_approval, etc.)
  IF v_order.status != 'pending' THEN
    RETURN jsonb_build_object('cancelled', false, 'reason', v_order.status);
  END IF;

  -- M606 (pay on delivery, PS4): no timer ends a pay-on-delivery order (48 h cleanup, stock-hold
  -- expiry, expired transfers, ordering re-entry). Unaccepted ones are declined by the accept sweep.
  IF v_order.payment_due IS NOT NULL THEN
    RETURN jsonb_build_object('cancelled', false, 'reason', 'pay_on_delivery');
  END IF;

  -- 2b. M475: Lock linked pending transfer FOR UPDATE (order → transfer → marker)
  -- This serializes with submit_transfer_proof and confirm_order_transfer_atomic.
  SELECT id, proof_submitted_at, proof_protected, proof_image_url, proof_text, expires_at
  INTO v_proof_transfer
  FROM pending_transfers
  WHERE order_id = p_order_id AND status = 'pending'
  ORDER BY created_at DESC LIMIT 1
  FOR UPDATE;

  -- 3. M393: Marker-aware expiry logic
  SELECT reservation_class, expires_at
  INTO v_marker
  FROM order_stock_applications
  WHERE order_id = p_order_id
  FOR UPDATE;

  IF FOUND THEN
    -- Committed markers are never cancellable by stale cleanup
    IF v_marker.reservation_class = 'committed' THEN
      RETURN jsonb_build_object('cancelled', false, 'reason', 'committed_not_cancellable');
    END IF;

    -- Instant/bank_transfer: check expiry
    IF v_marker.reservation_class IN ('instant', 'bank_transfer') THEN
      IF v_marker.expires_at IS NOT NULL AND v_marker.expires_at > NOW() THEN
        RETURN jsonb_build_object('cancelled', false, 'reason',
          v_marker.reservation_class || '_not_expired');
      END IF;
      -- Expired: eligible for cancellation — but check proof first (below)
    END IF;

    -- Prepayment: use legacy 48h staleness
    IF v_marker.reservation_class = 'prepayment' THEN
      IF v_order.created_at >= NOW() - INTERVAL '48 hours' THEN
        RETURN jsonb_build_object('cancelled', false, 'reason', 'prepayment_not_stale');
      END IF;
    END IF;
  ELSE
    -- No marker: legacy 48h staleness
    IF v_order.created_at >= NOW() - INTERVAL '48 hours' THEN
      RETURN jsonb_build_object('cancelled', false, 'reason', 'legacy_no_marker_not_stale');
    END IF;
  END IF;

  -- ── M475: Proof protection check (after expiry determined, before cancellation) ──
  -- If a timely proof was submitted via submit_transfer_proof, protect the order.
  -- Also protect legacy proofs (image/text exists without proof_submitted_at)
  -- for manual reconciliation during deployment transition.
  IF v_proof_transfer.id IS NOT NULL THEN
    -- Already protected: skip cancellation idempotently
    IF v_proof_transfer.proof_protected THEN
      RETURN jsonb_build_object('cancelled', false, 'reason', 'proof_protected');
    END IF;

    -- Timely proof via RPC: proof_submitted_at set by DB, before original expires_at
    IF v_proof_transfer.proof_submitted_at IS NOT NULL
       AND v_proof_transfer.proof_submitted_at <= v_proof_transfer.expires_at THEN
      -- Mark as protected (one-time, idempotent on re-run via check above)
      UPDATE pending_transfers SET proof_protected = TRUE
      WHERE id = v_proof_transfer.id;
      RETURN jsonb_build_object('cancelled', false, 'reason', 'proof_protected');
    END IF;

    -- Legacy proof: image/text exists but no DB timestamp (old bot instance)
    -- Conservatively hold for manual reconciliation rather than auto-cancel.
    IF (v_proof_transfer.proof_image_url IS NOT NULL OR v_proof_transfer.proof_text IS NOT NULL)
       AND v_proof_transfer.proof_submitted_at IS NULL THEN
      UPDATE pending_transfers SET proof_protected = TRUE
      WHERE id = v_proof_transfer.id;
      RETURN jsonb_build_object('cancelled', false, 'reason', 'legacy_proof_held');
    END IF;
  END IF;

  -- ── Standard cancellation (unchanged from M393) ──

  -- 4. Payment gate: lock payment rows + check for success/finalization
  PERFORM id FROM payments
  WHERE (order_id = p_order_id OR metadata->>'order_id' = p_order_id::text)
  FOR UPDATE;

  SELECT EXISTS (
    SELECT 1 FROM payments
    WHERE (order_id = p_order_id OR metadata->>'order_id' = p_order_id::text)
      AND (
        status = 'success'
        OR (finalization_processing_at IS NOT NULL
            AND finalization_processing_at > NOW() - INTERVAL '5 minutes')
      )
  ) INTO v_has_payment;

  IF v_has_payment THEN
    RETURN jsonb_build_object('cancelled', false, 'reason', 'has_successful_payment');
  END IF;

  -- ── M595: own-number hold (Owner Card A, #736 §5.4) ──
  -- A transfer made before its shop's own-number connect or retirement is not ended by any timer until 7 days
  -- after the first such event. Checked after proof protection and the successful-payment gate (both win) and
  -- before anything is voided, under the order, transfer and payment locks taken above. Staff may still
  -- confirm or reject it.
  IF v_proof_transfer.id IS NOT NULL THEN
    SELECT private.own_number_transfer_hold_until(pt.business_id, pt.created_at)
    INTO v_hold_until
    FROM pending_transfers pt WHERE pt.id = v_proof_transfer.id;
    IF v_hold_until IS NOT NULL AND v_hold_until > NOW() AND v_hold_until > v_proof_transfer.expires_at THEN
      PERFORM private.own_number_note_transfer_held(v_proof_transfer.id, p_order_id, v_hold_until);
      RETURN jsonb_build_object('cancelled', false, 'reason', 'own_number_hold', 'held_until', v_hold_until);
    END IF;
  END IF;

  -- 4b. Void pending payments
  UPDATE payments
  SET status = 'failed', gateway_status = 'stale_order_cancelled'
  WHERE (order_id = p_order_id OR metadata->>'order_id' = p_order_id::text)
    AND status = 'pending';

  -- 5. Check canonical stock marker and restore
  PERFORM id FROM order_stock_applications WHERE order_id = p_order_id;
  IF FOUND THEN
    v_had_marker := true;

    FOR v_item IN
      SELECT oi.product_id, oi.variant_id, oi.quantity
      FROM order_items oi
      WHERE oi.order_id = p_order_id
      ORDER BY oi.product_id, oi.variant_id NULLS FIRST
    LOOP
      IF v_item.variant_id IS NOT NULL THEN
        UPDATE product_variants
        SET stock_quantity = COALESCE(stock_quantity, 0) + v_item.quantity
        WHERE id = v_item.variant_id AND stock_quantity IS NOT NULL;
      ELSIF v_item.product_id IS NOT NULL THEN
        UPDATE products
        SET stock_quantity = COALESCE(stock_quantity, 0) + v_item.quantity
        WHERE id = v_item.product_id
          AND track_inventory = true
          AND stock_quantity IS NOT NULL;
      END IF;
      v_count := v_count + 1;
    END LOOP;

    DELETE FROM order_stock_applications WHERE order_id = p_order_id;
  END IF;

  -- 6. Release promo reservation
  IF v_order.promo_code_id IS NOT NULL THEN
    PERFORM release_promo_reservation(p_order_id);
  END IF;

  -- 7. Cancel order
  UPDATE orders SET status = 'cancelled', updated_at = NOW() WHERE id = p_order_id;

  -- 8. M393: Cancel linked pending transfers
  UPDATE pending_transfers SET status = 'expired'
  WHERE order_id = p_order_id AND status = 'pending';

  RETURN jsonb_build_object(
    'cancelled', true,
    'stock_restored', v_had_marker,
    'items_restored', v_count
  );
END; $$;

CREATE OR REPLACE FUNCTION public.cancel_order_immediate(
  p_order_id UUID,
  p_reason TEXT DEFAULT 'customer_cancel'
) RETURNS JSONB
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_order RECORD;
  v_item RECORD;
  v_count INTEGER := 0;
  v_had_marker BOOLEAN := false;
  v_has_payment BOOLEAN := false;
  v_quote_id UUID;
BEGIN
  -- 1. Lock order row
  SELECT id, status, promo_code_id, quote_request_id, payment_due, shop_accepted_at
  INTO v_order FROM orders WHERE id = p_order_id FOR UPDATE;

  IF NOT FOUND THEN
    RETURN jsonb_build_object('cancelled', false, 'reason', 'not_found');
  END IF;

  IF EXISTS (SELECT 1 FROM public.web_order_tenders WHERE order_id=p_order_id)
      AND NOT private.web_tender_marked_640(p_order_id,ARRAY['close']) THEN
    RETURN jsonb_build_object('cancelled',false,'reason','managed_web_authority_required');
  END IF;

  -- 2. Status gate: only pending orders
  IF v_order.status != 'pending' THEN
    RETURN jsonb_build_object('cancelled', false, 'reason', v_order.status);
  END IF;

  -- M606 (pay on delivery, PS4): a pay-on-delivery order is cancelled only by the customer's
  -- [Cancel order] button, the shop's decline, or the accept time-out (only while not accepted),
  -- and only before the rider picks it up. Navigation words and every other reason are refused.
  IF v_order.payment_due IS NOT NULL THEN
    IF p_reason IS NULL
       OR p_reason NOT IN ('customer_pod_cancel', 'shop_pod_decline', 'pod_accept_timeout')
       OR (p_reason = 'pod_accept_timeout' AND v_order.shop_accepted_at IS NOT NULL)
       OR EXISTS (SELECT 1 FROM public.delivery_jobs j
                   WHERE j.order_id = p_order_id AND j.picked_up_at IS NOT NULL) THEN
      RETURN jsonb_build_object('cancelled', false, 'reason', 'pay_on_delivery');
    END IF;
  END IF;

  -- 3. Payment authority fence: lock payment rows FOR UPDATE, check for success/active finalization
  PERFORM id FROM payments
  WHERE (order_id = p_order_id OR metadata->>'order_id' = p_order_id::text)
  FOR UPDATE;

  SELECT EXISTS (
    SELECT 1 FROM payments
    WHERE (order_id = p_order_id OR metadata->>'order_id' = p_order_id::text)
      AND (
        status = 'success'
        OR (finalization_processing_at IS NOT NULL
            AND finalization_processing_at > NOW() - INTERVAL '5 minutes')
      )
  ) INTO v_has_payment;

  IF v_has_payment THEN
    RETURN jsonb_build_object('cancelled', false, 'reason', 'has_successful_payment');
  END IF;

  -- 4. Void pending payments
  UPDATE payments
  SET status = 'failed',
      gateway_status = p_reason
  WHERE (order_id = p_order_id OR metadata->>'order_id' = p_order_id::text)
    AND status = 'pending';

  -- 5. Check canonical stock marker and restore if present
  PERFORM id FROM order_stock_applications WHERE order_id = p_order_id;

  IF FOUND THEN
    v_had_marker := true;

    -- Deterministically lock and restore inventory
    FOR v_item IN
      SELECT oi.product_id, oi.variant_id, oi.quantity
      FROM order_items oi
      WHERE oi.order_id = p_order_id
      ORDER BY oi.product_id, oi.variant_id NULLS FIRST
    LOOP
      IF v_item.variant_id IS NOT NULL THEN
        UPDATE product_variants
        SET stock_quantity = COALESCE(stock_quantity, 0) + v_item.quantity
        WHERE id = v_item.variant_id AND stock_quantity IS NOT NULL;
      ELSIF v_item.product_id IS NOT NULL THEN
        -- FIX: Added AND stock_quantity IS NOT NULL to prevent NULL→finite corruption
        UPDATE products
        SET stock_quantity = COALESCE(stock_quantity, 0) + v_item.quantity
        WHERE id = v_item.product_id
          AND track_inventory = true
          AND stock_quantity IS NOT NULL;
      END IF;
      v_count := v_count + 1;
    END LOOP;

    -- Delete marker
    DELETE FROM order_stock_applications WHERE order_id = p_order_id;
  END IF;

  -- 6. Release promo reservation (PRESERVED from canonical M383)
  IF v_order.promo_code_id IS NOT NULL THEN
    -- Delete reservation (unreserve)
    DELETE FROM promo_reservations
    WHERE order_id = p_order_id AND state = 'reserved';

    -- If finalized, also decrement current_uses
    IF EXISTS (SELECT 1 FROM promo_reservations WHERE order_id = p_order_id AND state = 'finalized') THEN
      UPDATE promo_codes SET current_uses = GREATEST(current_uses - 1, 0)
      WHERE id = v_order.promo_code_id;
      DELETE FROM promo_reservations WHERE order_id = p_order_id AND state = 'finalized';
    END IF;
  END IF;

  -- 7. Cancel order
  IF v_order.payment_due IS NOT NULL THEN
    PERFORM private.pod_allow_status_change_606(p_order_id);
  END IF;
  UPDATE orders SET status = 'cancelled', updated_at = NOW() WHERE id = p_order_id;

  -- 8. Revert quote status if quote-origin (PRESERVED from canonical M383)
  IF v_order.quote_request_id IS NOT NULL THEN
    UPDATE quote_requests
    SET status = 'quoted', order_id = NULL, responded_at = NULL
    WHERE id = v_order.quote_request_id
      AND status = 'accepted';
  END IF;

  -- 9. M393: Cancel linked pending transfers (explicit cancel → status 'cancelled')
  UPDATE pending_transfers SET status = 'cancelled'
  WHERE order_id = p_order_id AND status = 'pending';

  RETURN jsonb_build_object(
    'cancelled', true,
    'reason', p_reason,
    'stock_restored', v_had_marker,
    'items_restored', v_count
  );
END;
$$;

CREATE OR REPLACE FUNCTION public.apply_order_stock_once(
  p_order_id UUID,
  p_payment_id UUID DEFAULT NULL,
  p_validate_sufficient BOOLEAN DEFAULT false
) RETURNS JSONB
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_order RECORD;
  v_existing RECORD;
  v_item RECORD;
  v_product RECORD;
  v_variant RECORD;
  v_count INTEGER := 0;
  v_out_of_stock TEXT[] := '{}';
  v_managed_business uuid;
  v_managed boolean := false;
BEGIN
  SELECT business_id INTO v_managed_business FROM public.web_order_tenders WHERE order_id=p_order_id;
  IF FOUND THEN
    PERFORM private.web_tender_require_rc_640();
    PERFORM accounting_private.accounting_business_lock(v_managed_business);
    v_managed:=true;
  END IF;
  -- 1. Lock order row (serializes all stock operations for this order)
  SELECT id, status, payment_id, payment_due
  INTO v_order FROM orders WHERE id = p_order_id FOR UPDATE;

  IF NOT FOUND THEN
    RETURN jsonb_build_object('applied', false, 'reason', 'order_not_found');
  END IF;

  -- 2. Reject cancelled orders (cleanup already restored stock)
  IF v_order.status = 'cancelled' THEN
    RETURN jsonb_build_object('applied', false, 'reason', 'order_cancelled');
  END IF;

  -- M400: fail closed on an established canonical payment BEFORE any stock,
  -- marker, transfer, or order-state mutation. Returning JSON does not roll
  -- back prior statements, so this check must be early.
  IF p_payment_id IS NOT NULL
     AND v_order.payment_id IS NOT NULL
     AND v_order.payment_id != p_payment_id THEN
    RETURN jsonb_build_object('applied', false, 'reason', 'payment_link_conflict');
  END IF;

  -- 3. Validate payment->order relationship AND payment success when payment_id is supplied.
  IF p_payment_id IS NOT NULL THEN
    PERFORM id FROM payments
    WHERE id = p_payment_id
      AND (order_id = p_order_id OR metadata->>'order_id' = p_order_id::text);
    IF NOT FOUND THEN
      RETURN jsonb_build_object('applied', false, 'reason', 'payment_order_mismatch');
    END IF;
    PERFORM id FROM payments
    WHERE id = p_payment_id AND status = 'success';
    IF NOT FOUND THEN
      RETURN jsonb_build_object('applied', false, 'reason', 'payment_not_successful');
    END IF;
  END IF;

  -- M606 (pay on delivery, PS4): an unpaid pay-on-delivery order may leave 'pending' only with a
  -- successful payment of this order (checked just above). Without one, the status guard refuses.
  IF p_payment_id IS NOT NULL AND v_order.payment_due IS NOT NULL AND v_order.status = 'pending' THEN
    PERFORM private.pod_allow_status_change_606(p_order_id);
  END IF;

  IF v_managed AND NOT private.web_tender_card_winner_640(p_order_id,p_payment_id) THEN
    RETURN jsonb_build_object('applied',false,'reason','managed_web_authority_required');
  END IF;

  -- 4. Check order-level marker
  SELECT id, reservation_class, expires_at, payment_id
  INTO v_existing
  FROM order_stock_applications
  WHERE order_id = p_order_id
  FOR UPDATE;

  IF FOUND THEN
    IF v_existing.reservation_class = 'committed' THEN
      IF p_payment_id IS NOT NULL AND v_existing.payment_id = p_payment_id THEN
        -- Idempotent replay: same payment committed again
        -- M400: Payment-link convergence — repair NULL orders.payment_id
        IF p_payment_id IS NOT NULL THEN
          UPDATE orders SET payment_id = p_payment_id, updated_at = NOW()
          WHERE id = p_order_id AND (payment_id IS NULL OR payment_id = p_payment_id);
          -- Verify convergence: if a DIFFERENT payment already won, fail closed
          PERFORM id FROM orders WHERE id = p_order_id
            AND payment_id IS NOT NULL AND payment_id != p_payment_id;
          IF FOUND THEN
            RETURN jsonb_build_object('applied', false, 'reason', 'payment_link_conflict');
          END IF;
        END IF;
        IF v_managed THEN
          DELETE FROM private.web_tender_write_marks_640 WHERE txid=txid_current() AND order_id=p_order_id AND purpose='card_winner';
        END IF;
        RETURN jsonb_build_object('applied', true, 'already_applied', true,
          'order_confirmed', true);
      ELSIF p_payment_id IS NOT NULL AND v_existing.payment_id IS NOT NULL
            AND v_existing.payment_id != p_payment_id THEN
        RETURN jsonb_build_object('applied', false, 'reason', 'payment_conflict');
      ELSIF p_payment_id IS NULL THEN
        RETURN jsonb_build_object('applied', false, 'reason', 'committed_no_winner');
      ELSE
        RETURN jsonb_build_object('applied', false, 'reason', 'committed_no_winner');
      END IF;
    ELSE
      -- Non-committed marker (instant, bank_transfer, prepayment)
      IF p_payment_id IS NOT NULL THEN
        IF v_existing.payment_id IS NOT NULL AND v_existing.payment_id != p_payment_id THEN
          RETURN jsonb_build_object('applied', false, 'reason', 'payment_conflict');
        END IF;

        UPDATE order_stock_applications
        SET reservation_class = 'committed', expires_at = NULL, payment_id = p_payment_id
        WHERE order_id = p_order_id;

        UPDATE pending_transfers SET status = 'cancelled'
        WHERE order_id = p_order_id AND status = 'pending';

        IF v_order.status = 'pending' THEN
          UPDATE orders SET status = 'confirmed', updated_at = NOW()
          WHERE id = p_order_id AND status = 'pending';
        END IF;

        -- M400: Payment-link convergence — set orders.payment_id
        IF p_payment_id IS NOT NULL THEN
          UPDATE orders SET payment_id = p_payment_id, updated_at = NOW()
          WHERE id = p_order_id AND (payment_id IS NULL OR payment_id = p_payment_id);
          -- Verify convergence: if a DIFFERENT payment already won, fail closed
          PERFORM id FROM orders WHERE id = p_order_id
            AND payment_id IS NOT NULL AND payment_id != p_payment_id;
          IF FOUND THEN
            RETURN jsonb_build_object('applied', false, 'reason', 'payment_link_conflict');
          END IF;
        END IF;

        IF v_managed THEN
          DELETE FROM private.web_tender_write_marks_640 WHERE txid=txid_current() AND order_id=p_order_id AND purpose='card_winner';
        END IF;
        RETURN jsonb_build_object('applied', true, 'already_applied', true,
          'order_confirmed', true);
      ELSE
        IF v_order.status = 'pending' THEN
          UPDATE orders SET status = 'confirmed', updated_at = NOW()
          WHERE id = p_order_id AND status = 'pending';
          RETURN jsonb_build_object('applied', true, 'already_applied', true,
            'order_confirmed', true);
        END IF;
        RETURN jsonb_build_object('applied', true, 'already_applied', true,
          'order_confirmed', false);
      END IF;
    END IF;
  END IF;

  -- 5. Lock inventory deterministically + validate + decrement
  FOR v_item IN
    SELECT oi.product_id, oi.variant_id, oi.quantity
    FROM order_items oi
    WHERE oi.order_id = p_order_id
    ORDER BY oi.product_id, oi.variant_id NULLS FIRST
  LOOP
    IF v_item.variant_id IS NOT NULL THEN
      SELECT pv.id, pv.stock_quantity
      INTO v_variant
      FROM product_variants pv
      WHERE pv.id = v_item.variant_id
      FOR UPDATE;

      IF FOUND AND v_variant.stock_quantity IS NOT NULL THEN
        IF p_validate_sufficient AND v_variant.stock_quantity < v_item.quantity THEN
          v_out_of_stock := array_append(v_out_of_stock,
            COALESCE((SELECT name FROM products WHERE id = v_item.product_id), 'Unknown'));
        ELSE
          UPDATE product_variants
          SET stock_quantity = GREATEST(0, stock_quantity - v_item.quantity)
          WHERE id = v_item.variant_id;
        END IF;
      END IF;
    ELSIF v_item.product_id IS NOT NULL THEN
      SELECT p.id, p.stock_quantity, p.track_inventory, p.name
      INTO v_product
      FROM products p
      WHERE p.id = v_item.product_id
      FOR UPDATE;

      IF FOUND AND v_product.track_inventory AND v_product.stock_quantity IS NOT NULL THEN
        IF p_validate_sufficient AND v_product.stock_quantity < v_item.quantity THEN
          v_out_of_stock := array_append(v_out_of_stock, COALESCE(v_product.name, 'Unknown'));
        ELSE
          UPDATE products
          SET stock_quantity = GREATEST(0, stock_quantity - v_item.quantity)
          WHERE id = v_item.product_id;
        END IF;
      END IF;
    END IF;

    v_count := v_count + 1;
  END LOOP;

  -- 6. If stock validation was requested and items are out of stock, roll back
  IF p_validate_sufficient AND array_length(v_out_of_stock, 1) > 0 THEN
    RAISE EXCEPTION 'insufficient_stock:%', array_to_string(v_out_of_stock, ',');
  END IF;

  -- 7. Insert order-level marker
  IF p_payment_id IS NOT NULL THEN
    INSERT INTO order_stock_applications (order_id, payment_id, item_count, reservation_class, expires_at)
    VALUES (p_order_id, p_payment_id, v_count, 'committed', NULL);

    UPDATE pending_transfers SET status = 'cancelled'
    WHERE order_id = p_order_id AND status = 'pending';
  ELSE
    INSERT INTO order_stock_applications (order_id, payment_id, item_count)
    VALUES (p_order_id, p_payment_id, v_count);
  END IF;

  -- 8. Confirm order + set payment_id when payment-confirmed
  IF p_payment_id IS NOT NULL AND v_order.status = 'pending' THEN
    UPDATE orders SET status = 'confirmed', updated_at = NOW()
    WHERE id = p_order_id AND status = 'pending';
  END IF;

  -- M400: Payment-link convergence — set orders.payment_id for fresh winner
  IF p_payment_id IS NOT NULL THEN
    UPDATE orders SET payment_id = p_payment_id, updated_at = NOW()
    WHERE id = p_order_id AND (payment_id IS NULL OR payment_id = p_payment_id);
    -- Verify convergence: if a DIFFERENT payment already won, fail closed
    PERFORM id FROM orders WHERE id = p_order_id
      AND payment_id IS NOT NULL AND payment_id != p_payment_id;
    IF FOUND THEN
      RETURN jsonb_build_object('applied', false, 'reason', 'payment_link_conflict');
    END IF;
  END IF;

  RETURN jsonb_build_object('applied', true, 'already_applied', false, 'items', v_count,
    'order_confirmed', (p_payment_id IS NOT NULL AND v_order.status = 'pending'));
END;
$$;

-- All new entry points are private and owner-only. No managed admission at M640.
ALTER FUNCTION private.web_tender_marked_640(uuid,text[]) OWNER TO postgres;
REVOKE ALL ON FUNCTION private.web_tender_marked_640(uuid,text[]) FROM PUBLIC,anon,authenticated,service_role;
ALTER FUNCTION private.web_tender_require_rc_640() OWNER TO postgres;
REVOKE ALL ON FUNCTION private.web_tender_require_rc_640() FROM PUBLIC,anon,authenticated,service_role;
ALTER FUNCTION private.web_tender_market_640(uuid) OWNER TO postgres;
REVOKE ALL ON FUNCTION private.web_tender_market_640(uuid) FROM PUBLIC,anon,authenticated,service_role;
ALTER FUNCTION private.web_tender_lock_640(uuid,uuid,integer) OWNER TO postgres;
REVOKE ALL ON FUNCTION private.web_tender_lock_640(uuid,uuid,integer) FROM PUBLIC,anon,authenticated,service_role;
ALTER FUNCTION private.web_tender_transfer_guard_640() OWNER TO postgres;
REVOKE ALL ON FUNCTION private.web_tender_transfer_guard_640() FROM PUBLIC,anon,authenticated,service_role;
ALTER FUNCTION private.web_tender_stock_guard_640() OWNER TO postgres;
REVOKE ALL ON FUNCTION private.web_tender_stock_guard_640() FROM PUBLIC,anon,authenticated,service_role;
ALTER FUNCTION private.web_tender_order_guard_640() OWNER TO postgres;
REVOKE ALL ON FUNCTION private.web_tender_order_guard_640() FROM PUBLIC,anon,authenticated,service_role;
ALTER FUNCTION private.web_tender_payment_order_640(uuid,jsonb) OWNER TO postgres;
REVOKE ALL ON FUNCTION private.web_tender_payment_order_640(uuid,jsonb) FROM PUBLIC,anon,authenticated,service_role;
ALTER FUNCTION private.web_tender_payment_guard_640() OWNER TO postgres;
REVOKE ALL ON FUNCTION private.web_tender_payment_guard_640() FROM PUBLIC,anon,authenticated,service_role;
ALTER FUNCTION private.web_tender_open_offer_640(uuid,uuid,integer) OWNER TO postgres;
REVOKE ALL ON FUNCTION private.web_tender_open_offer_640(uuid,uuid,integer) FROM PUBLIC,anon,authenticated,service_role;
ALTER FUNCTION private.web_tender_place_640(uuid,uuid,uuid,jsonb,text) OWNER TO postgres;
REVOKE ALL ON FUNCTION private.web_tender_place_640(uuid,uuid,uuid,jsonb,text) FROM PUBLIC,anon,authenticated,service_role;
ALTER FUNCTION private.web_tender_claim_card_640(uuid,uuid,integer,text,text,text) OWNER TO postgres;
REVOKE ALL ON FUNCTION private.web_tender_claim_card_640(uuid,uuid,integer,text,text,text) FROM PUBLIC,anon,authenticated,service_role;
ALTER FUNCTION private.web_tender_permit_card_row_640(uuid,uuid,integer,uuid) OWNER TO postgres;
REVOKE ALL ON FUNCTION private.web_tender_permit_card_row_640(uuid,uuid,integer,uuid) FROM PUBLIC,anon,authenticated,service_role;
ALTER FUNCTION private.web_tender_bind_card_640(uuid,uuid,integer,uuid,uuid) OWNER TO postgres;
REVOKE ALL ON FUNCTION private.web_tender_bind_card_640(uuid,uuid,integer,uuid,uuid) FROM PUBLIC,anon,authenticated,service_role;
ALTER FUNCTION private.web_tender_dispatch_card_640(uuid,uuid,integer,uuid) OWNER TO postgres;
REVOKE ALL ON FUNCTION private.web_tender_dispatch_card_640(uuid,uuid,integer,uuid) FROM PUBLIC,anon,authenticated,service_role;
ALTER FUNCTION private.web_tender_terminal_card_640(uuid,uuid,integer,uuid) OWNER TO postgres;
REVOKE ALL ON FUNCTION private.web_tender_terminal_card_640(uuid,uuid,integer,uuid) FROM PUBLIC,anon,authenticated,service_role;
ALTER FUNCTION private.web_tender_card_winner_640(uuid,uuid) OWNER TO postgres;
REVOKE ALL ON FUNCTION private.web_tender_card_winner_640(uuid,uuid) FROM PUBLIC,anon,authenticated,service_role;
ALTER FUNCTION private.web_tender_close_640(uuid,uuid,integer,uuid,uuid,text,boolean) OWNER TO postgres;
REVOKE ALL ON FUNCTION private.web_tender_close_640(uuid,uuid,integer,uuid,uuid,text,boolean) FROM PUBLIC,anon,authenticated,service_role;
ALTER FUNCTION private.web_tender_mark_cleanup_640() OWNER TO postgres;
REVOKE ALL ON FUNCTION private.web_tender_mark_cleanup_640() FROM PUBLIC,anon,authenticated,service_role;
ALTER FUNCTION private.web_tender_bound_payment_640() OWNER TO postgres;
REVOKE ALL ON FUNCTION private.web_tender_bound_payment_640() FROM PUBLIC,anon,authenticated,service_role;

DO $m640_inert$
DECLARE v_proc record; v_expected_path text[];
BEGIN
  -- The bank-reference helper uses the canonical PostgreSQL UUID function.
  -- Its fixed release-lint extension path contains no schema app roles may write.
  IF pg_catalog.has_schema_privilege('anon','extensions','CREATE')
     OR pg_catalog.has_schema_privilege('authenticated','extensions','CREATE')
     OR pg_catalog.has_schema_privilege('service_role','extensions','CREATE')
     OR EXISTS(SELECT 1 FROM pg_catalog.pg_namespace n,
       LATERAL pg_catalog.aclexplode(COALESCE(n.nspacl,pg_catalog.acldefault('n',n.nspowner))) a
       WHERE n.nspname='extensions' AND a.grantee=0 AND a.privilege_type='CREATE') THEN
    RAISE EXCEPTION 'M640 extensions schema must not be app-writable';
  END IF;
  FOR v_proc IN SELECT p.oid,p.proname,p.proconfig,p.prosecdef,p.proowner
      FROM pg_catalog.pg_proc p JOIN pg_catalog.pg_namespace n ON n.oid=p.pronamespace
      WHERE n.nspname='private' AND p.proname LIKE 'web_tender_%_640' LOOP
    v_expected_path:=CASE WHEN v_proc.proname='web_tender_open_offer_640'
      THEN ARRAY['search_path=pg_catalog, extensions']::text[] ELSE ARRAY['search_path=""']::text[] END;
    IF NOT v_proc.prosecdef OR v_proc.proowner<>'postgres'::regrole
       OR v_proc.proconfig IS DISTINCT FROM v_expected_path
       OR pg_catalog.has_function_privilege('anon',v_proc.oid,'EXECUTE')
       OR pg_catalog.has_function_privilege('authenticated',v_proc.oid,'EXECUTE')
       OR pg_catalog.has_function_privilege('service_role',v_proc.oid,'EXECUTE') THEN
      RAISE EXCEPTION 'M640 unexpected managed authority attributes or admission grant: %',v_proc.proname;
    END IF;
  END LOOP;
END $m640_inert$;
DO $m640_after$
DECLARE v record; v_proc pg_catalog.pg_proc%ROWTYPE;
BEGIN
  FOR v IN SELECT * FROM (VALUES
    ('public.submit_transfer_proof(uuid,uuid,text,text,text,jsonb,boolean)',ARRAY['f0d3317add93cc261cbc4a6bc1f9f470fe8a8ac6db7cc1c44aab72e1872c7ad2']::text[]),
    ('public.confirm_order_transfer_atomic(uuid,uuid,uuid,uuid,boolean)',ARRAY['cc980d76b4f913be0752cd6a631e2fcbfb2969d48035d26d000831acafb10824']::text[]),
    ('public.reject_order_transfer_atomic(uuid,uuid,uuid,text)',ARRAY['d82aa381938fadce437d7b516c07af5ae3f521380f8cb14b6ebc9d0ebdaa7bef']::text[]),
    ('public.cancel_stale_order_atomic(uuid)',ARRAY['55263f3735a05e10e511aaf44f1d280a05aef1c376cf88f444dbd20aae324320']::text[]),
    ('public.cancel_order_immediate(uuid,text)',ARRAY['e59d0e14e087d753780954a2bc27436772b17ab32c960b7f3c24fd339b3fd5f5']::text[]),
    ('public.apply_order_stock_once(uuid,uuid,boolean)',ARRAY['53430561fc2bff8cf91d378c9ec651d8608e8f74e6b3ad84f6c7e57d42ba88e5']::text[])
  ) AS x(signature,hashes) LOOP
    SELECT * INTO STRICT v_proc FROM pg_catalog.pg_proc WHERE oid=v.signature::regprocedure;
    IF NOT (pg_catalog.encode(pg_catalog.sha256(pg_catalog.convert_to(v_proc.prosrc,'UTF8')),'hex')=ANY(v.hashes))
       OR NOT v_proc.prosecdef OR v_proc.proowner<>'postgres'::regrole
       OR v_proc.proconfig IS DISTINCT FROM ARRAY['search_path=public']::text[]
       OR v_proc.provolatile<>'v' OR v_proc.proparallel<>'u' OR v_proc.proisstrict OR v_proc.proleakproof
       OR pg_catalog.has_function_privilege('anon',v_proc.oid,'EXECUTE')
       OR pg_catalog.has_function_privilege('authenticated',v_proc.oid,'EXECUTE')
       OR NOT pg_catalog.has_function_privilege('service_role',v_proc.oid,'EXECUTE')
       OR EXISTS (SELECT 1 FROM pg_catalog.aclexplode(COALESCE(v_proc.proacl,pg_catalog.acldefault('f',v_proc.proowner))) a
                   WHERE a.grantee NOT IN (v_proc.proowner,'service_role'::regrole) OR a.is_grantable) THEN
      RAISE EXCEPTION 'M640 legacy authority drift: %',v.signature;
    END IF;
  END LOOP;
END $m640_after$;

COMMIT;
