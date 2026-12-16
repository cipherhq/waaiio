-- M604: Waaiio Delivery PR-2 — checkout quotes, the order's delivery record and the address lock.
-- Requirements waaiio-delivery r3.1 §10b PR-2 (WD-F10–F21, WD-S3, S4, S5, S9; AT-5, AT-6, AT-20e, AT-20h; OL-T3).
--
-- Everything stays OFF: a quote is made only when private.wd_quote_context (M603) reports no blocker, and the
-- platform switch `waaiio_delivery_enabled` ships false. Nothing here takes money: payment creation does not read a
-- quote until PR-3, which calls private.wdq_use_quote. No order, payment, fee, payout or refund row is changed except
-- orders.delivery_address, which private.wdq_attach_quote writes from the quote (WD-S5) and a trigger freezes once
-- the delivery record is locked.
--
-- §1  delivery_quotes (WD-S3): one row per price shown; valid 30 minutes; voided when the customer changes the
--     drop-off point (WD-F14); used by at most one payment (used_by_payment_id UNIQUE). Fee and rider pay are
--     computed HERE from the city tariff (private.wd_tariff_fee / wd_rider_pay, M603) and the road distance; the
--     app never sends a price. Caps (FR13): 5 quotes per bot session, 20 per phone per 24 hours.
-- §2  private.wdq_checkout_blockers: the WD-F19 / OL1–OL3 / OL7 conditions M603's quote context does not cover —
--     shop active and not messaging_suspended, Waaiio-held Paystack route (B1) only, NGN, a prep time whose
--     release + 30 min is inside desk hours, customer not blocked by the shop or suspended, goods ≤ the cap, and
--     for an order: no branch, no tax, no deposit, no logistics, no quote request.
-- §3  waaiio_delivery_orders (WD-S4): the snapshot of pickup and drop-off taken from the quote when the order is
--     made (private.wdq_attach_quote). orders.delivery_address is written from the quote, never from session text.
-- §4  The lock (WD-F15, WD-S5): private.wdq_lock_delivery_order (called at payment success from PR-3) sets
--     locked_at. After that a trigger refuses any change to the snapshot for every role, service_role included;
--     a second trigger freezes orders.delivery_address. The only way through is private.wdq_admin_correct_dropoff
--     (WD-F16 admin path), which writes an admin_audit_logs row.
--
-- DB-002: every function is SECURITY DEFINER with search_path '' (helpers INVOKER, no app-role EXECUTE);
-- svc_ wrappers SECURITY INVOKER, EXECUTE for service_role only. DB-003: RLS on both tables; anon has nothing;
-- authenticated reads only its own shop's delivery records and only the shop-facing columns (column grant);
-- service_role may only SELECT. DB-001/DB-006: no extension call.
-- ROLLBACK: docs/ops/604-waaiio-delivery-checkout-quotes-rollback.sql, as a reviewed migration. Revert the app first.
BEGIN;

-- ════════════════════════════════════════════════════════════════════════════
-- §1. Quotes (WD-S3)
-- ════════════════════════════════════════════════════════════════════════════
CREATE TABLE IF NOT EXISTS public.delivery_quotes (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  business_id uuid NOT NULL REFERENCES public.businesses(id) ON DELETE CASCADE,
  order_id uuid REFERENCES public.orders(id) ON DELETE SET NULL,
  session_id uuid,
  customer_phone text NOT NULL CHECK (customer_phone ~ '^[1-9][0-9]{6,14}$'),
  city_id uuid NOT NULL REFERENCES public.delivery_cities(id),
  pickup_location_id uuid NOT NULL REFERENCES public.business_pickup_locations(id),
  pickup_version integer NOT NULL,
  tariff_id uuid NOT NULL REFERENCES public.delivery_tariffs(id),
  tariff_version integer NOT NULL,
  dropoff_source text NOT NULL CHECK (dropoff_source IN ('pin', 'address')),
  dropoff_lat numeric(10,7) NOT NULL CHECK (dropoff_lat BETWEEN -90 AND 90),
  dropoff_lng numeric(10,7) NOT NULL CHECK (dropoff_lng BETWEEN -180 AND 180),
  dropoff_formatted text NOT NULL CHECK (length(btrim(dropoff_formatted)) BETWEEN 1 AND 500),
  dropoff_area text NOT NULL CHECK (length(btrim(dropoff_area)) BETWEEN 1 AND 120),
  dropoff_notes text CHECK (dropoff_notes IS NULL OR length(dropoff_notes) <= 200),
  road_tenths_km integer NOT NULL CHECK (road_tenths_km >= 0),
  goods_minor bigint NOT NULL CHECK (goods_minor >= 0),
  fee_minor bigint NOT NULL CHECK (fee_minor > 0),
  rider_pay_minor bigint NOT NULL CHECK (rider_pay_minor >= 0 AND rider_pay_minor <= fee_minor),
  currency text NOT NULL CHECK (currency ~ '^[A-Z]{3}$'),
  maps_provider text NOT NULL CHECK (maps_provider IN ('google')),
  created_at timestamptz NOT NULL DEFAULT now(),
  expires_at timestamptz NOT NULL,
  voided_at timestamptz,
  used_by_payment_id uuid UNIQUE REFERENCES public.payments(id),
  used_at timestamptz,
  erased_at timestamptz,
  CONSTRAINT delivery_quotes_30_minutes CHECK (expires_at = created_at + interval '30 minutes'),
  CONSTRAINT delivery_quotes_used_stamped CHECK ((used_by_payment_id IS NULL) = (used_at IS NULL)),
  CONSTRAINT delivery_quotes_used_needs_order CHECK (used_by_payment_id IS NULL OR order_id IS NOT NULL)
);
CREATE INDEX IF NOT EXISTS delivery_quotes_session ON public.delivery_quotes (session_id, created_at) WHERE session_id IS NOT NULL;
CREATE INDEX IF NOT EXISTS delivery_quotes_phone_day ON public.delivery_quotes (customer_phone, created_at);
CREATE INDEX IF NOT EXISTS delivery_quotes_order ON public.delivery_quotes (order_id) WHERE order_id IS NOT NULL;
COMMENT ON TABLE public.delivery_quotes IS
  'M604 WD-S3: Waaiio Delivery prices shown at checkout. Written only by private.wdq_create_quote / wdq_void_quotes / wdq_attach_quote / wdq_use_quote. Fee and rider pay come from the city tariff, never from the app.';

-- Rows never move between shops; the priced fields never change after insert. Only order_id (once, by
-- wdq_attach_quote), voided_at (once) and used_by_payment_id/used_at (once) may be set.
CREATE OR REPLACE FUNCTION private.wdq_quote_guard() RETURNS trigger
LANGUAGE plpgsql SECURITY INVOKER SET search_path = '' AS $$
BEGIN
  IF TG_OP = 'DELETE' THEN
    IF EXISTS (SELECT 1 FROM public.businesses b WHERE b.id = OLD.business_id) THEN
      RAISE EXCEPTION 'delivery quotes are never deleted' USING ERRCODE = '42501';
    END IF;
    RETURN OLD;
  END IF;
  -- Customer erasure (wdq_erase_customer): once, and only the drop-off text, notes and point change.
  IF NEW.erased_at IS DISTINCT FROM OLD.erased_at THEN
    IF NOT private.wdq_erasure_allowed(TG_RELID) OR OLD.erased_at IS NOT NULL OR NEW.erased_at IS NULL
       OR (pg_catalog.to_jsonb(NEW) - ARRAY['dropoff_formatted', 'dropoff_notes', 'dropoff_lat', 'dropoff_lng', 'erased_at'] - 'voided_at') IS DISTINCT FROM (pg_catalog.to_jsonb(OLD) - ARRAY['dropoff_formatted', 'dropoff_notes', 'dropoff_lat', 'dropoff_lng', 'erased_at'] - 'voided_at')
       OR (OLD.voided_at IS NOT NULL AND NEW.voided_at IS DISTINCT FROM OLD.voided_at) THEN
      RAISE EXCEPTION 'a delivery quote cannot be edited' USING ERRCODE = '42501';
    END IF;
    RETURN NEW;
  END IF;
  IF (NEW.id, NEW.business_id, NEW.session_id, NEW.customer_phone, NEW.city_id, NEW.pickup_location_id, NEW.pickup_version,
      NEW.tariff_id, NEW.tariff_version, NEW.dropoff_source, NEW.dropoff_lat, NEW.dropoff_lng, NEW.dropoff_formatted,
      NEW.dropoff_area, NEW.dropoff_notes, NEW.road_tenths_km, NEW.goods_minor, NEW.fee_minor, NEW.rider_pay_minor,
      NEW.currency, NEW.maps_provider, NEW.created_at, NEW.expires_at)
     IS DISTINCT FROM
     (OLD.id, OLD.business_id, OLD.session_id, OLD.customer_phone, OLD.city_id, OLD.pickup_location_id, OLD.pickup_version,
      OLD.tariff_id, OLD.tariff_version, OLD.dropoff_source, OLD.dropoff_lat, OLD.dropoff_lng, OLD.dropoff_formatted,
      OLD.dropoff_area, OLD.dropoff_notes, OLD.road_tenths_km, OLD.goods_minor, OLD.fee_minor, OLD.rider_pay_minor,
      OLD.currency, OLD.maps_provider, OLD.created_at, OLD.expires_at) THEN
    RAISE EXCEPTION 'a delivery quote cannot be edited' USING ERRCODE = '42501';
  END IF;
  -- order_id may go from NULL to an order once; ON DELETE SET NULL of an unused quote's order is allowed.
  IF OLD.order_id IS NOT NULL AND NEW.order_id IS DISTINCT FROM OLD.order_id
     AND NOT (NEW.order_id IS NULL AND OLD.used_by_payment_id IS NULL) THEN
    RAISE EXCEPTION 'a delivery quote belongs to one order' USING ERRCODE = '42501';
  END IF;
  IF OLD.voided_at IS NOT NULL AND NEW.voided_at IS DISTINCT FROM OLD.voided_at THEN
    RAISE EXCEPTION 'a voided delivery quote stays void' USING ERRCODE = '42501';
  END IF;
  IF OLD.used_by_payment_id IS NOT NULL
     AND (NEW.used_by_payment_id, NEW.used_at) IS DISTINCT FROM (OLD.used_by_payment_id, OLD.used_at) THEN
    RAISE EXCEPTION 'a delivery quote is used once' USING ERRCODE = '42501';
  END IF;
  RETURN NEW;
END;
$$;
DROP TRIGGER IF EXISTS delivery_quotes_guard ON public.delivery_quotes;
CREATE TRIGGER delivery_quotes_guard BEFORE UPDATE OR DELETE ON public.delivery_quotes
  FOR EACH ROW EXECUTE FUNCTION private.wdq_quote_guard();

-- ════════════════════════════════════════════════════════════════════════════
-- §3. The order's delivery record (WD-S4)
-- ════════════════════════════════════════════════════════════════════════════
CREATE TABLE IF NOT EXISTS public.waaiio_delivery_orders (
  order_id uuid PRIMARY KEY REFERENCES public.orders(id) ON DELETE CASCADE,
  business_id uuid NOT NULL REFERENCES public.businesses(id) ON DELETE CASCADE,
  quote_id uuid NOT NULL UNIQUE REFERENCES public.delivery_quotes(id),
  pickup_location_id uuid NOT NULL REFERENCES public.business_pickup_locations(id),
  pickup_address text NOT NULL,
  pickup_lat numeric(10,7) NOT NULL,
  pickup_lng numeric(10,7) NOT NULL,
  pickup_notes text,
  pickup_phone text NOT NULL,
  dropoff_formatted text NOT NULL,
  dropoff_area text NOT NULL,
  dropoff_lat numeric(10,7) NOT NULL,
  dropoff_lng numeric(10,7) NOT NULL,
  dropoff_notes text,
  road_tenths_km integer NOT NULL CHECK (road_tenths_km >= 0),
  fee_minor bigint NOT NULL CHECK (fee_minor > 0),
  rider_pay_minor bigint NOT NULL CHECK (rider_pay_minor >= 0 AND rider_pay_minor <= fee_minor),
  currency text NOT NULL,
  tariff_id uuid NOT NULL REFERENCES public.delivery_tariffs(id),
  tariff_version integer NOT NULL,
  status text NOT NULL DEFAULT 'awaiting_payment' CHECK (status IN ('awaiting_payment', 'paid')),
  locked_at timestamptz,
  locked_by_payment_id uuid REFERENCES public.payments(id),
  erased_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT waaiio_delivery_orders_lock_stamped CHECK (
    (status = 'paid') = (locked_at IS NOT NULL) AND (locked_at IS NULL) = (locked_by_payment_id IS NULL))
);
CREATE INDEX IF NOT EXISTS waaiio_delivery_orders_business ON public.waaiio_delivery_orders (business_id, created_at);
COMMENT ON TABLE public.waaiio_delivery_orders IS
  'M604 WD-S4: the Waaiio Delivery snapshot of an order (pickup and drop-off from the quote). Locked at payment success (private.wdq_lock_delivery_order); after that only private.wdq_admin_correct_dropoff can change it (WD-S5).';

-- §4 The lock. Any change to the snapshot of a locked record is refused for every role, unless it comes from
-- wdq_admin_correct_dropoff: that definer function runs as the table owner and sets a transaction-local flag; a
-- direct UPDATE by an app role is never the owner, so setting the flag by hand does not help it.
CREATE OR REPLACE FUNCTION private.wdq_correction_allowed(p_relid oid) RETURNS boolean
LANGUAGE sql STABLE SECURITY INVOKER SET search_path = '' AS $$
  SELECT COALESCE(pg_catalog.current_setting('waaiio.wd_dropoff_correction', true), '') = 'on'
     AND (SELECT c.relowner FROM pg_catalog.pg_class c WHERE c.oid = p_relid)
         = (SELECT r.oid FROM pg_catalog.pg_roles r WHERE r.rolname = current_user)
$$;

-- Customer erasure (Owner 2026-12-08b): the same owner-only, transaction-local pattern, for wdq_erase_customer.
CREATE OR REPLACE FUNCTION private.wdq_erasure_allowed(p_relid oid) RETURNS boolean
LANGUAGE sql STABLE SECURITY INVOKER SET search_path = '' AS $$
  SELECT COALESCE(pg_catalog.current_setting('waaiio.wd_customer_erasure', true), '') = 'on'
     AND (SELECT c.relowner FROM pg_catalog.pg_class c WHERE c.oid = p_relid)
         = (SELECT r.oid FROM pg_catalog.pg_roles r WHERE r.rolname = current_user)
$$;

CREATE OR REPLACE FUNCTION private.wdq_delivery_order_guard() RETURNS trigger
LANGUAGE plpgsql SECURITY INVOKER SET search_path = '' AS $$
BEGIN
  IF TG_OP = 'DELETE' THEN
    IF OLD.locked_at IS NOT NULL AND EXISTS (SELECT 1 FROM public.orders o WHERE o.id = OLD.order_id) THEN
      RAISE EXCEPTION 'a locked Waaiio Delivery record is never deleted' USING ERRCODE = '42501';
    END IF;
    RETURN OLD;
  END IF;
  IF (NEW.order_id, NEW.business_id, NEW.quote_id, NEW.created_at) IS DISTINCT FROM
     (OLD.order_id, OLD.business_id, OLD.quote_id, OLD.created_at) THEN
    RAISE EXCEPTION 'a Waaiio Delivery record stays with its order and quote' USING ERRCODE = '42501';
  END IF;
  -- Customer erasure (wdq_erase_customer): once, and only the drop-off text, notes and point change.
  IF NEW.erased_at IS DISTINCT FROM OLD.erased_at THEN
    IF NOT private.wdq_erasure_allowed(TG_RELID) OR OLD.erased_at IS NOT NULL OR NEW.erased_at IS NULL
       OR (pg_catalog.to_jsonb(NEW) - ARRAY['dropoff_formatted', 'dropoff_notes', 'dropoff_lat', 'dropoff_lng', 'erased_at']) IS DISTINCT FROM (pg_catalog.to_jsonb(OLD) - ARRAY['dropoff_formatted', 'dropoff_notes', 'dropoff_lat', 'dropoff_lng', 'erased_at']) THEN
      RAISE EXCEPTION 'a Waaiio Delivery record is made from its quote and not edited' USING ERRCODE = '42501';
    END IF;
    RETURN NEW;
  END IF;
  IF OLD.locked_at IS NOT NULL THEN
    IF (NEW.locked_at, NEW.locked_by_payment_id, NEW.status) IS DISTINCT FROM (OLD.locked_at, OLD.locked_by_payment_id, OLD.status) THEN
      RAISE EXCEPTION 'a locked Waaiio Delivery record stays locked' USING ERRCODE = '42501';
    END IF;
    IF (NEW.pickup_location_id, NEW.pickup_address, NEW.pickup_lat, NEW.pickup_lng, NEW.pickup_notes, NEW.pickup_phone,
        NEW.dropoff_formatted, NEW.dropoff_area, NEW.dropoff_lat, NEW.dropoff_lng, NEW.dropoff_notes, NEW.road_tenths_km,
        NEW.fee_minor, NEW.rider_pay_minor, NEW.currency, NEW.tariff_id, NEW.tariff_version)
       IS DISTINCT FROM
       (OLD.pickup_location_id, OLD.pickup_address, OLD.pickup_lat, OLD.pickup_lng, OLD.pickup_notes, OLD.pickup_phone,
        OLD.dropoff_formatted, OLD.dropoff_area, OLD.dropoff_lat, OLD.dropoff_lng, OLD.dropoff_notes, OLD.road_tenths_km,
        OLD.fee_minor, OLD.rider_pay_minor, OLD.currency, OLD.tariff_id, OLD.tariff_version) THEN
      -- The admin correction may change the drop-off text, notes and point only; never the price or the pickup.
      IF NOT private.wdq_correction_allowed(TG_RELID)
         OR (NEW.pickup_location_id, NEW.pickup_address, NEW.pickup_lat, NEW.pickup_lng, NEW.pickup_notes, NEW.pickup_phone,
             NEW.road_tenths_km, NEW.fee_minor, NEW.rider_pay_minor, NEW.currency, NEW.tariff_id, NEW.tariff_version)
            IS DISTINCT FROM
            (OLD.pickup_location_id, OLD.pickup_address, OLD.pickup_lat, OLD.pickup_lng, OLD.pickup_notes, OLD.pickup_phone,
             OLD.road_tenths_km, OLD.fee_minor, OLD.rider_pay_minor, OLD.currency, OLD.tariff_id, OLD.tariff_version) THEN
        RAISE EXCEPTION 'the Waaiio Delivery address is locked after payment' USING ERRCODE = '42501';
      END IF;
    END IF;
  ELSIF NEW.locked_at IS NULL AND
        (NEW.pickup_location_id, NEW.pickup_address, NEW.pickup_lat, NEW.pickup_lng, NEW.pickup_notes, NEW.pickup_phone,
         NEW.dropoff_formatted, NEW.dropoff_area, NEW.dropoff_lat, NEW.dropoff_lng, NEW.dropoff_notes, NEW.road_tenths_km,
         NEW.fee_minor, NEW.rider_pay_minor, NEW.currency, NEW.tariff_id, NEW.tariff_version)
        IS DISTINCT FROM
        (OLD.pickup_location_id, OLD.pickup_address, OLD.pickup_lat, OLD.pickup_lng, OLD.pickup_notes, OLD.pickup_phone,
         OLD.dropoff_formatted, OLD.dropoff_area, OLD.dropoff_lat, OLD.dropoff_lng, OLD.dropoff_notes, OLD.road_tenths_km,
         OLD.fee_minor, OLD.rider_pay_minor, OLD.currency, OLD.tariff_id, OLD.tariff_version) THEN
    -- Before payment the record is only ever made from a quote; a new drop-off point means a new quote and order.
    RAISE EXCEPTION 'a Waaiio Delivery record is made from its quote and not edited' USING ERRCODE = '42501';
  END IF;
  RETURN NEW;
END;
$$;
DROP TRIGGER IF EXISTS waaiio_delivery_orders_guard ON public.waaiio_delivery_orders;
CREATE TRIGGER waaiio_delivery_orders_guard BEFORE UPDATE OR DELETE ON public.waaiio_delivery_orders
  FOR EACH ROW EXECUTE FUNCTION private.wdq_delivery_order_guard();

-- WD-S5: orders.delivery_address of a Waaiio Delivery order always equals the record's drop-off address. Before
-- payment only wdq_attach_quote writes it (to the quote's text); after the lock only the admin correction does.
-- After customer erasure (wdq_erase_customer) it may only be cleared.
CREATE OR REPLACE FUNCTION private.wdq_orders_address_guard() RETURNS trigger
LANGUAGE plpgsql SECURITY INVOKER SET search_path = '' AS $$
DECLARE v_formatted text; v_erased timestamptz;
BEGIN
  SELECT w.dropoff_formatted, w.erased_at INTO v_formatted, v_erased FROM public.waaiio_delivery_orders w WHERE w.order_id = NEW.id;
  -- After the customer is erased (wdq_erase_customer), the customer delete route may clear the address.
  IF FOUND AND NEW.delivery_address IS DISTINCT FROM v_formatted
     AND NOT (v_erased IS NOT NULL AND NEW.delivery_address IS NULL) THEN
    RAISE EXCEPTION 'the Waaiio Delivery address of this order can''t be changed' USING ERRCODE = '42501';
  END IF;
  RETURN NEW;
END;
$$;
DROP TRIGGER IF EXISTS orders_waaiio_delivery_address_guard ON public.orders;
CREATE TRIGGER orders_waaiio_delivery_address_guard BEFORE UPDATE OF delivery_address ON public.orders
  FOR EACH ROW WHEN (OLD.delivery_address IS DISTINCT FROM NEW.delivery_address)
  EXECUTE FUNCTION private.wdq_orders_address_guard();

-- ════════════════════════════════════════════════════════════════════════════
-- RLS and grants (DB-003)
-- ════════════════════════════════════════════════════════════════════════════
ALTER TABLE public.delivery_quotes ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.waaiio_delivery_orders ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON public.delivery_quotes, public.waaiio_delivery_orders FROM PUBLIC, anon, authenticated, service_role;
GRANT SELECT ON public.delivery_quotes, public.waaiio_delivery_orders TO service_role;
-- The shop's order view (W-D46) reads its own records, without the rider pay, coordinates or quote/tariff ids.
GRANT SELECT (order_id, business_id, pickup_address, dropoff_formatted, dropoff_area, dropoff_notes, road_tenths_km,
  fee_minor, currency, status, locked_at, created_at)
  ON public.waaiio_delivery_orders TO authenticated;
DROP POLICY IF EXISTS waaiio_delivery_orders_owner_read ON public.waaiio_delivery_orders;
CREATE POLICY waaiio_delivery_orders_owner_read ON public.waaiio_delivery_orders
  FOR SELECT TO authenticated
  USING (EXISTS (SELECT 1 FROM public.businesses b WHERE b.id = business_id AND b.owner_id = (SELECT auth.uid())));

-- ════════════════════════════════════════════════════════════════════════════
-- §2. Checkout blockers (WD-F19, OL1–OL3, OL7) beyond M603's quote context
-- ════════════════════════════════════════════════════════════════════════════
-- p_order_id NULL = the cart before the order exists (bot checkout); the order checks then run in wdq_attach_quote.
CREATE OR REPLACE FUNCTION private.wdq_checkout_blockers(p_business_id uuid, p_phone text, p_goods_minor bigint,
  p_order_id uuid, p_at timestamptz) RETURNS text[]
LANGUAGE plpgsql STABLE SECURITY INVOKER SET search_path = '' AS $$
DECLARE b record; c record; s record; o record; v text[] := '{}'; v_local timestamp; v_release_minute integer;
BEGIN
  SELECT bz.status, bz.messaging_suspended, bz.payout_mode, bz.payment_gateway, bz.country_code
    INTO b FROM public.businesses bz WHERE bz.id = p_business_id;
  IF NOT FOUND THEN RETURN ARRAY['no_business']; END IF;
  IF b.status IS DISTINCT FROM 'active' THEN v := pg_catalog.array_append(v, 'shop_not_active'); END IF;
  IF COALESCE(b.messaging_suspended, false) THEN v := pg_catalog.array_append(v, 'messaging_suspended'); END IF;
  -- OL7: Waaiio-held Paystack only (custody route B1): no verified own credential (subaccount, BYO, Connect),
  -- no direct split, Paystack in Nigeria.
  IF EXISTS (SELECT 1 FROM public.business_payment_credentials pc
              WHERE pc.business_id = p_business_id AND pc.is_active AND pc.verified_at IS NOT NULL)
     OR COALESCE(b.payout_mode, '') = 'direct_split'
     OR COALESCE(b.payment_gateway, 'paystack') <> 'paystack'
     OR b.country_code IS DISTINCT FROM 'NG' THEN
    v := pg_catalog.array_append(v, 'route_not_supported');
  END IF;
  SELECT ci.currency, ci.timezone INTO c FROM public.business_pickup_locations l
    JOIN public.delivery_cities ci ON ci.id = l.city_id
   WHERE l.business_id = p_business_id AND l.status = 'approved';
  IF FOUND AND c.currency IS DISTINCT FROM 'NGN' THEN v := pg_catalog.array_append(v, 'currency_not_supported'); END IF;
  -- WD-F19 / WD-F25a: a prep time is set and the expected release + 30 minutes falls inside desk hours.
  SELECT ds.prep_minutes INTO s FROM public.delivery_settings ds WHERE ds.business_id = p_business_id;
  IF s.prep_minutes IS NULL THEN
    v := pg_catalog.array_append(v, 'no_prep_time');
  ELSIF c.timezone IS NOT NULL THEN
    v_local := (p_at + pg_catalog.make_interval(mins => s.prep_minutes + 30)) AT TIME ZONE c.timezone;
    v_release_minute := extract(hour FROM v_local)::integer * 60 + extract(minute FROM v_local)::integer;
    IF v_local::date <> (p_at AT TIME ZONE c.timezone)::date
       OR v_release_minute >= (private.wd_setting('desk_close_minute') #>> '{}')::integer THEN
      v := pg_catalog.array_append(v, 'release_after_desk_close');
    END IF;
  END IF;
  -- OL3 / Q10: goods value cap.
  IF p_goods_minor IS NULL OR p_goods_minor < 0
     OR p_goods_minor > (private.wd_setting('max_goods_value_minor') #>> '{}')::bigint THEN
    v := pg_catalog.array_append(v, 'goods_over_cap');
  END IF;
  -- Customer blocked by this shop, or suspended by Waaiio.
  IF p_phone IS NULL OR p_phone !~ '^[1-9][0-9]{6,14}$' THEN
    v := pg_catalog.array_append(v, 'customer_unknown');
  ELSIF EXISTS (SELECT 1 FROM public.blocked_phones bp WHERE bp.business_id = p_business_id
                   AND pg_catalog.regexp_replace(bp.phone, '[^0-9]', '', 'g') = p_phone)
     OR EXISTS (SELECT 1 FROM public.customer_suspensions cs WHERE cs.phone = p_phone) THEN
    v := pg_catalog.array_append(v, 'customer_blocked');
  END IF;
  IF p_order_id IS NOT NULL THEN
    SELECT od.business_id, od.status, od.location_id, od.tax_snapshot, od.deposit_amount, od.pickup_address,
           od.dropoff_address, od.quote_request_id
      INTO o FROM public.orders od WHERE od.id = p_order_id;
    IF NOT FOUND OR o.business_id IS DISTINCT FROM p_business_id THEN RETURN pg_catalog.array_append(v, 'order_not_found'); END IF;
    IF o.status NOT IN ('draft', 'pending') THEN v := pg_catalog.array_append(v, 'order_not_open'); END IF;
    IF o.location_id IS NOT NULL THEN v := pg_catalog.array_append(v, 'branch_order'); END IF;
    IF o.tax_snapshot IS NOT NULL THEN v := pg_catalog.array_append(v, 'taxed_order'); END IF;
    IF COALESCE(o.deposit_amount, 0) > 0 THEN v := pg_catalog.array_append(v, 'part_paid_order'); END IF;
    IF o.pickup_address IS NOT NULL OR o.dropoff_address IS NOT NULL THEN v := pg_catalog.array_append(v, 'logistics_order'); END IF;
    IF o.quote_request_id IS NOT NULL THEN v := pg_catalog.array_append(v, 'quote_request_order'); END IF;
  END IF;
  RETURN v;
END;
$$;

-- Everything the bot needs to decide whether to ask for a drop-off point at all (before any maps call).
CREATE OR REPLACE FUNCTION private.wdq_checkout_check(p_business_id uuid, p_phone text, p_goods_minor bigint,
  p_order_id uuid, p_at timestamptz) RETURNS jsonb
LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path = '' AS $$
DECLARE ctx jsonb; v_blockers text[];
BEGIN
  ctx := private.wd_quote_context(p_business_id, p_at);
  IF ctx ? 'refused' THEN RETURN jsonb_build_object('eligible', false, 'blockers', jsonb_build_array(ctx->>'refused')); END IF;
  SELECT COALESCE(array_agg(x), '{}') INTO v_blockers FROM jsonb_array_elements_text(ctx->'blockers') x;
  v_blockers := v_blockers || private.wdq_checkout_blockers(p_business_id, p_phone, p_goods_minor, p_order_id, p_at);
  RETURN jsonb_build_object('eligible', cardinality(v_blockers) = 0, 'blockers', to_jsonb(v_blockers),
    'city', jsonb_build_object('name', ctx->'city'->>'name', 'country_code', ctx->'city'->>'country_code',
                               'centre_lat', ctx->'city'->'centre_lat', 'centre_lng', ctx->'city'->'centre_lng',
                               'radius_km', ctx->'city'->'radius_km'),
    'pickup', jsonb_build_object('lat', ctx->'pickup'->'lat', 'lng', ctx->'pickup'->'lng'));
END;
$$;

-- ════════════════════════════════════════════════════════════════════════════
-- Quote functions
-- ════════════════════════════════════════════════════════════════════════════
-- The app passes the drop-off point (pin, or a geocode the customer confirmed) and the road distance from the
-- maps service; the price is computed here. Refusals return {refused: <code>}; nothing is written then.
CREATE OR REPLACE FUNCTION private.wdq_create_quote(p_business_id uuid, p_session_id uuid, p_phone text,
  p_source text, p_lat numeric, p_lng numeric, p_formatted text, p_area text, p_notes text,
  p_road_metres integer, p_goods_minor bigint) RETURNS jsonb
LANGUAGE plpgsql SECURITY DEFINER SET search_path = '' AS $$
DECLARE ctx jsonb; v_blockers text[]; v_tenths integer; v_fee bigint; v_rider bigint; v_id uuid; v_now timestamptz := now();
  t jsonb; ci jsonb; v_notes text := NULLIF(btrim(COALESCE(p_notes, '')), '');
BEGIN
  IF p_business_id IS NULL OR p_source NOT IN ('pin', 'address') OR p_lat IS NULL OR p_lng IS NULL
     OR p_lat NOT BETWEEN -90 AND 90 OR p_lng NOT BETWEEN -180 AND 180
     OR NULLIF(btrim(COALESCE(p_formatted, '')), '') IS NULL OR NULLIF(btrim(COALESCE(p_area, '')), '') IS NULL
     OR p_road_metres IS NULL OR p_road_metres < 0 THEN
    RETURN jsonb_build_object('refused', 'invalid_request');
  END IF;
  -- One quote at a time per session and per phone, so the caps cannot be raced.
  PERFORM pg_catalog.pg_advisory_xact_lock(pg_catalog.hashtextextended('wd_quote:' || COALESCE(p_phone, ''), 604));
  ctx := private.wd_quote_context(p_business_id, v_now);
  IF ctx ? 'refused' THEN RETURN jsonb_build_object('refused', ctx->>'refused'); END IF;
  SELECT COALESCE(array_agg(x), '{}') INTO v_blockers FROM jsonb_array_elements_text(ctx->'blockers') x;
  v_blockers := v_blockers || private.wdq_checkout_blockers(p_business_id, p_phone, p_goods_minor, NULL, v_now);
  IF cardinality(v_blockers) > 0 THEN
    RETURN jsonb_build_object('refused', 'not_eligible', 'blockers', to_jsonb(v_blockers));
  END IF;
  -- FR13: at most 5 quotes per bot session, 20 per phone in 24 hours.
  IF (p_session_id IS NOT NULL AND (SELECT count(*) FROM public.delivery_quotes q WHERE q.session_id = p_session_id) >= 5)
     OR (SELECT count(*) FROM public.delivery_quotes q WHERE q.customer_phone = p_phone
          AND q.created_at > v_now - interval '24 hours') >= 20 THEN
    RETURN jsonb_build_object('refused', 'quote_limit');
  END IF;
  -- WD-F9: the drop-off point inside the city's service area.
  ci := ctx->'city';
  IF private.wd_distance_m((ci->>'centre_lat')::numeric, (ci->>'centre_lng')::numeric, p_lat, p_lng)
     > (ci->>'radius_km')::numeric * 1000 THEN
    RETURN jsonb_build_object('refused', 'outside_service_area');
  END IF;
  t := ctx->'tariff';
  v_tenths := ((p_road_metres + 99) / 100);
  IF v_tenths > ((t->>'max_distance_km')::numeric * 10)::integer THEN
    RETURN jsonb_build_object('refused', 'beyond_max_distance');
  END IF;
  v_fee := private.wd_tariff_fee((t->>'base_fee_minor')::bigint, (t->>'per_km_minor')::bigint,
    (t->>'minimum_fee_minor')::bigint, (t->>'maximum_fee_minor')::bigint, (t->>'rounding_step_minor')::bigint, v_tenths);
  v_rider := private.wd_rider_pay(v_fee, (t->>'rider_share_bps')::integer, (t->>'min_rider_pay_minor')::bigint);
  -- WD-F14: a new quote voids the session's earlier open ones.
  IF p_session_id IS NOT NULL THEN
    UPDATE public.delivery_quotes SET voided_at = v_now
     WHERE session_id = p_session_id AND voided_at IS NULL AND used_by_payment_id IS NULL AND order_id IS NULL;
  END IF;
  INSERT INTO public.delivery_quotes (business_id, session_id, customer_phone, city_id, pickup_location_id, pickup_version,
    tariff_id, tariff_version, dropoff_source, dropoff_lat, dropoff_lng, dropoff_formatted, dropoff_area, dropoff_notes,
    road_tenths_km, goods_minor, fee_minor, rider_pay_minor, currency, maps_provider, created_at, expires_at)
  VALUES (p_business_id, p_session_id, p_phone, (ci->>'id')::uuid, (ctx->'pickup'->>'id')::uuid,
    (ctx->'pickup'->>'version')::integer, (t->>'id')::uuid, (t->>'version')::integer, p_source, round(p_lat, 7),
    round(p_lng, 7), left(btrim(p_formatted), 500), left(btrim(p_area), 120), left(v_notes, 200), v_tenths,
    p_goods_minor, v_fee, v_rider, ci->>'currency', 'google', v_now, v_now + interval '30 minutes')
  RETURNING id INTO v_id;
  RETURN jsonb_build_object('quote_id', v_id, 'fee_minor', v_fee, 'road_tenths_km', v_tenths, 'currency', ci->>'currency',
    'area', left(btrim(p_area), 120), 'formatted', left(btrim(p_formatted), 500), 'expires_at', v_now + interval '30 minutes');
END;
$$;

-- WD-F14: the customer changed the drop-off point; every open quote of the session is void.
CREATE OR REPLACE FUNCTION private.wdq_void_quotes(p_business_id uuid, p_session_id uuid) RETURNS integer
LANGUAGE plpgsql SECURITY DEFINER SET search_path = '' AS $$
DECLARE v integer;
BEGIN
  UPDATE public.delivery_quotes SET voided_at = now()
   WHERE business_id = p_business_id AND session_id = p_session_id AND voided_at IS NULL
     AND used_by_payment_id IS NULL AND order_id IS NULL;
  GET DIAGNOSTICS v = ROW_COUNT;
  RETURN v;
END;
$$;

-- A quote that is still usable for this shop (and, when given, this session): not void, not expired, not used,
-- not yet tied to an order. Used by the bot before the summary (WD-F11).
CREATE OR REPLACE FUNCTION private.wdq_quote_state(p_quote_id uuid, p_business_id uuid, p_session_id uuid) RETURNS jsonb
LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path = '' AS $$
DECLARE q record;
BEGIN
  SELECT * INTO q FROM public.delivery_quotes WHERE id = p_quote_id;
  IF NOT FOUND OR q.business_id IS DISTINCT FROM p_business_id
     OR (p_session_id IS NOT NULL AND q.session_id IS DISTINCT FROM p_session_id) THEN
    RETURN jsonb_build_object('usable', false, 'reason', 'not_found');
  END IF;
  IF q.voided_at IS NOT NULL THEN RETURN jsonb_build_object('usable', false, 'reason', 'voided'); END IF;
  IF q.used_by_payment_id IS NOT NULL THEN RETURN jsonb_build_object('usable', false, 'reason', 'used'); END IF;
  IF q.order_id IS NOT NULL THEN RETURN jsonb_build_object('usable', false, 'reason', 'has_order'); END IF;
  IF q.expires_at <= now() THEN RETURN jsonb_build_object('usable', false, 'reason', 'expired'); END IF;
  RETURN jsonb_build_object('usable', true, 'fee_minor', q.fee_minor, 'road_tenths_km', q.road_tenths_km,
    'area', q.dropoff_area, 'formatted', q.dropoff_formatted, 'expires_at', q.expires_at);
END;
$$;

-- WD-F11 / W-D9: price the same drop-off point again with the current tariff, for this session only (the
-- coordinates stay in the database; the bot never holds them). Same refusals and caps as wdq_create_quote.
CREATE OR REPLACE FUNCTION private.wdq_requote(p_quote_id uuid, p_business_id uuid, p_session_id uuid,
  p_goods_minor bigint) RETURNS jsonb
LANGUAGE plpgsql SECURITY DEFINER SET search_path = '' AS $$
DECLARE q record;
BEGIN
  SELECT * INTO q FROM public.delivery_quotes WHERE id = p_quote_id;
  IF NOT FOUND OR q.business_id IS DISTINCT FROM p_business_id OR p_session_id IS NULL
     OR q.session_id IS DISTINCT FROM p_session_id THEN
    RETURN jsonb_build_object('refused', 'not_found');
  END IF;
  IF q.used_by_payment_id IS NOT NULL OR q.order_id IS NOT NULL THEN RETURN jsonb_build_object('refused', 'used'); END IF;
  RETURN private.wdq_create_quote(p_business_id, p_session_id, q.customer_phone, q.dropoff_source, q.dropoff_lat,
    q.dropoff_lng, q.dropoff_formatted, q.dropoff_area, q.dropoff_notes, q.road_tenths_km * 100, p_goods_minor);
END;
$$;

-- WD-S5 / AT-20e: tie a usable quote to a new order of the same shop and take the snapshot. The order's
-- delivery_address is written from the quote. Order-level eligibility (branch, tax, deposit, logistics, quote
-- request, goods cap) is re-checked on the order itself.
CREATE OR REPLACE FUNCTION private.wdq_attach_quote(p_quote_id uuid, p_order_id uuid, p_business_id uuid) RETURNS jsonb
LANGUAGE plpgsql SECURITY DEFINER SET search_path = '' AS $$
DECLARE q record; l record; o record; v_blockers text[];
BEGIN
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
$$;

-- AT-5: the payment authority (PR-3) binds a payment to its quote. Refused: a quote of another shop or order, an
-- expired, void or used quote, a payment of another shop or order, and any fee that is not the quote's fee (a
-- client amount). A payment started with a valid quote and confirmed later is honoured (WD-F36i): the expiry is
-- checked here, at payment creation, not at payment success.
CREATE OR REPLACE FUNCTION private.wdq_use_quote(p_quote_id uuid, p_business_id uuid, p_order_id uuid,
  p_payment_id uuid, p_fee_minor bigint) RETURNS jsonb
LANGUAGE plpgsql SECURITY DEFINER SET search_path = '' AS $$
DECLARE q record; p record;
BEGIN
  IF p_quote_id IS NULL THEN RAISE EXCEPTION 'wd_quote_refused: no_quote'; END IF;
  SELECT * INTO q FROM public.delivery_quotes WHERE id = p_quote_id FOR UPDATE;
  IF NOT FOUND OR q.business_id IS DISTINCT FROM p_business_id THEN RAISE EXCEPTION 'wd_quote_refused: other_business'; END IF;
  IF q.order_id IS DISTINCT FROM p_order_id OR p_order_id IS NULL THEN RAISE EXCEPTION 'wd_quote_refused: other_order'; END IF;
  IF q.voided_at IS NOT NULL THEN RAISE EXCEPTION 'wd_quote_refused: voided'; END IF;
  IF q.used_by_payment_id IS NOT NULL THEN RAISE EXCEPTION 'wd_quote_refused: used'; END IF;
  IF q.expires_at <= now() THEN RAISE EXCEPTION 'wd_quote_refused: expired'; END IF;
  IF p_fee_minor IS DISTINCT FROM q.fee_minor THEN RAISE EXCEPTION 'wd_quote_refused: amount'; END IF;
  SELECT py.business_id, py.order_id INTO p FROM public.payments py WHERE py.id = p_payment_id;
  IF NOT FOUND OR p.business_id IS DISTINCT FROM p_business_id OR p.order_id IS DISTINCT FROM p_order_id THEN
    RAISE EXCEPTION 'wd_quote_refused: payment_mismatch';
  END IF;
  UPDATE public.delivery_quotes SET used_by_payment_id = p_payment_id, used_at = now() WHERE id = q.id;
  RETURN jsonb_build_object('quote_id', q.id, 'fee_minor', q.fee_minor, 'currency', q.currency);
END;
$$;

-- WD-F15: payment success locks the record (called from PR-3/PR-5). Only the payment that used the quote can.
CREATE OR REPLACE FUNCTION private.wdq_lock_delivery_order(p_order_id uuid, p_payment_id uuid) RETURNS jsonb
LANGUAGE plpgsql SECURITY DEFINER SET search_path = '' AS $$
DECLARE w record;
BEGIN
  SELECT * INTO w FROM public.waaiio_delivery_orders WHERE order_id = p_order_id FOR UPDATE;
  IF NOT FOUND THEN RAISE EXCEPTION 'wd_lock_refused: not_found'; END IF;
  IF w.locked_at IS NOT NULL THEN
    IF w.locked_by_payment_id = p_payment_id THEN RETURN jsonb_build_object('order_id', p_order_id, 'already', true); END IF;
    RAISE EXCEPTION 'wd_lock_refused: locked_by_other_payment';
  END IF;
  IF NOT EXISTS (SELECT 1 FROM public.delivery_quotes q WHERE q.id = w.quote_id AND q.used_by_payment_id = p_payment_id) THEN
    RAISE EXCEPTION 'wd_lock_refused: payment_not_bound';
  END IF;
  UPDATE public.waaiio_delivery_orders SET status = 'paid', locked_at = now(), locked_by_payment_id = p_payment_id
   WHERE order_id = p_order_id;
  RETURN jsonb_build_object('order_id', p_order_id, 'already', false);
END;
$$;

-- WD-F16 admin path: after payment only an admin can correct the drop-off text/notes/point (same area, no price
-- change), with a reason; audited. The flag lets the two guard triggers through for this transaction only.
CREATE OR REPLACE FUNCTION private.wdq_admin_correct_dropoff(p_admin_id uuid, p_order_id uuid, p_formatted text,
  p_notes text, p_lat numeric, p_lng numeric, p_reason text) RETURNS jsonb
LANGUAGE plpgsql SECURITY DEFINER SET search_path = '' AS $$
DECLARE w record; v_formatted text := NULLIF(btrim(COALESCE(p_formatted, '')), '');
  v_notes text := NULLIF(btrim(COALESCE(p_notes, '')), ''); v_reason text := NULLIF(btrim(COALESCE(p_reason, '')), '');
BEGIN
  IF p_admin_id IS NULL OR NOT EXISTS (SELECT 1 FROM auth.users u WHERE u.id = p_admin_id
                     AND u.raw_app_meta_data ->> 'role' IN ('admin', 'operations', 'support')) THEN
    RAISE EXCEPTION 'wd_correct_refused: not_admin';
  END IF;
  IF NOT private.wd_reason_ok(v_reason) THEN RAISE EXCEPTION 'wd_correct_refused: reason_required'; END IF;
  IF v_formatted IS NULL OR length(v_formatted) > 500 OR (v_notes IS NOT NULL AND length(v_notes) > 200)
     OR p_lat IS NULL OR p_lng IS NULL OR p_lat NOT BETWEEN -90 AND 90 OR p_lng NOT BETWEEN -180 AND 180 THEN
    RAISE EXCEPTION 'wd_correct_refused: invalid_request';
  END IF;
  SELECT * INTO w FROM public.waaiio_delivery_orders WHERE order_id = p_order_id FOR UPDATE;
  IF NOT FOUND THEN RAISE EXCEPTION 'wd_correct_refused: not_found'; END IF;
  IF w.locked_at IS NULL THEN RAISE EXCEPTION 'wd_correct_refused: not_locked'; END IF;
  PERFORM pg_catalog.set_config('waaiio.wd_dropoff_correction', 'on', true);
  UPDATE public.waaiio_delivery_orders SET dropoff_formatted = v_formatted, dropoff_notes = v_notes,
         dropoff_lat = round(p_lat, 7), dropoff_lng = round(p_lng, 7)
   WHERE order_id = p_order_id;
  UPDATE public.orders SET delivery_address = v_formatted WHERE id = p_order_id;
  PERFORM pg_catalog.set_config('waaiio.wd_dropoff_correction', '', true);
  INSERT INTO public.admin_audit_logs (actor_id, action, entity_type, entity_id, details)
  VALUES ((SELECT pr.id FROM public.profiles pr WHERE pr.id = p_admin_id), 'waaiio_delivery_dropoff_correct', 'order',
          p_order_id, jsonb_build_object('admin_id', p_admin_id, 'business_id', w.business_id, 'reason', v_reason,
                                         'moved_m', private.wd_distance_m(w.dropoff_lat, w.dropoff_lng, p_lat, p_lng)));
  RETURN jsonb_build_object('order_id', p_order_id, 'corrected', true);
END;
$$;

-- Customer delete (Owner 2026-12-08b "customer delete clears order contacts"): erase this customer's drop-off
-- text, notes and point at this shop, on the delivery records of final orders (delivered / cancelled) and on quotes
-- not tied to an open order; a quote still open is voided. Price, area and lock fields stay. Called by
-- /api/customers/delete before it clears the order fields; orders.delivery_address may then be set to NULL.
CREATE OR REPLACE FUNCTION private.wdq_erase_customer(p_business_id uuid, p_phone text) RETURNS jsonb
LANGUAGE plpgsql SECURITY DEFINER SET search_path = '' AS $$
DECLARE v_phone text := pg_catalog.regexp_replace(COALESCE(p_phone, ''), '[^0-9]', '', 'g'); v_records integer; v_quotes integer;
BEGIN
  IF p_business_id IS NULL OR v_phone !~ '^[1-9][0-9]{6,14}$' THEN RAISE EXCEPTION 'wd_erase_refused: invalid_request'; END IF;
  PERFORM pg_catalog.set_config('waaiio.wd_customer_erasure', 'on', true);
  UPDATE public.waaiio_delivery_orders w
     SET dropoff_formatted = 'Deleted', dropoff_notes = NULL, dropoff_lat = 0, dropoff_lng = 0, erased_at = now()
    FROM public.orders o
   WHERE o.id = w.order_id AND w.business_id = p_business_id AND w.erased_at IS NULL
     AND o.status IN ('delivered', 'cancelled')
     AND pg_catalog.regexp_replace(COALESCE(o.delivery_phone, ''), '[^0-9]', '', 'g') = v_phone;
  GET DIAGNOSTICS v_records = ROW_COUNT;
  UPDATE public.delivery_quotes q
     SET dropoff_formatted = 'Deleted', dropoff_notes = NULL, dropoff_lat = 0, dropoff_lng = 0, erased_at = now(),
         voided_at = CASE WHEN q.voided_at IS NULL AND q.used_by_payment_id IS NULL AND q.order_id IS NULL THEN now()
                          ELSE q.voided_at END
   WHERE q.business_id = p_business_id AND q.customer_phone = v_phone AND q.erased_at IS NULL
     AND (q.order_id IS NULL OR EXISTS (SELECT 1 FROM public.orders o WHERE o.id = q.order_id
                                          AND o.status IN ('delivered', 'cancelled')));
  GET DIAGNOSTICS v_quotes = ROW_COUNT;
  PERFORM pg_catalog.set_config('waaiio.wd_customer_erasure', '', true);
  RETURN jsonb_build_object('records', v_records, 'quotes', v_quotes);
END;
$$;

-- ════════════════════════════════════════════════════════════════════════════
-- ACL for functions, and the svc_ wrappers (service_role only)
-- ════════════════════════════════════════════════════════════════════════════
REVOKE ALL ON FUNCTION private.wdq_quote_guard(), private.wdq_correction_allowed(oid), private.wdq_erasure_allowed(oid),
  private.wdq_delivery_order_guard(),
  private.wdq_orders_address_guard(), private.wdq_checkout_blockers(uuid, text, bigint, uuid, timestamptz)
  FROM PUBLIC, anon, authenticated, service_role;
REVOKE ALL ON FUNCTION private.wdq_checkout_check(uuid, text, bigint, uuid, timestamptz),
  private.wdq_create_quote(uuid, uuid, text, text, numeric, numeric, text, text, text, integer, bigint),
  private.wdq_void_quotes(uuid, uuid), private.wdq_quote_state(uuid, uuid, uuid), private.wdq_requote(uuid, uuid, uuid, bigint),
  private.wdq_attach_quote(uuid, uuid, uuid),
  private.wdq_use_quote(uuid, uuid, uuid, uuid, bigint), private.wdq_lock_delivery_order(uuid, uuid),
  private.wdq_admin_correct_dropoff(uuid, uuid, text, text, numeric, numeric, text), private.wdq_erase_customer(uuid, text)
  FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION private.wdq_checkout_check(uuid, text, bigint, uuid, timestamptz),
  private.wdq_create_quote(uuid, uuid, text, text, numeric, numeric, text, text, text, integer, bigint),
  private.wdq_void_quotes(uuid, uuid), private.wdq_quote_state(uuid, uuid, uuid), private.wdq_requote(uuid, uuid, uuid, bigint),
  private.wdq_attach_quote(uuid, uuid, uuid),
  private.wdq_use_quote(uuid, uuid, uuid, uuid, bigint), private.wdq_lock_delivery_order(uuid, uuid),
  private.wdq_admin_correct_dropoff(uuid, uuid, text, text, numeric, numeric, text), private.wdq_erase_customer(uuid, text)
  TO service_role;

CREATE OR REPLACE FUNCTION public.svc_wdq_checkout_check(p_business_id uuid, p_phone text, p_goods_minor bigint,
  p_order_id uuid, p_at timestamptz)
 RETURNS jsonb LANGUAGE sql SECURITY INVOKER SET search_path TO 'public', 'pg_temp'
AS $function$ SELECT private.wdq_checkout_check(p_business_id, p_phone, p_goods_minor, p_order_id, p_at) $function$;
CREATE OR REPLACE FUNCTION public.svc_wdq_create_quote(p_business_id uuid, p_session_id uuid, p_phone text, p_source text,
  p_lat numeric, p_lng numeric, p_formatted text, p_area text, p_notes text, p_road_metres integer, p_goods_minor bigint)
 RETURNS jsonb LANGUAGE sql SECURITY INVOKER SET search_path TO 'public', 'pg_temp'
AS $function$ SELECT private.wdq_create_quote(p_business_id, p_session_id, p_phone, p_source, p_lat, p_lng, p_formatted, p_area, p_notes, p_road_metres, p_goods_minor) $function$;
CREATE OR REPLACE FUNCTION public.svc_wdq_void_quotes(p_business_id uuid, p_session_id uuid)
 RETURNS integer LANGUAGE sql SECURITY INVOKER SET search_path TO 'public', 'pg_temp'
AS $function$ SELECT private.wdq_void_quotes(p_business_id, p_session_id) $function$;
CREATE OR REPLACE FUNCTION public.svc_wdq_quote_state(p_quote_id uuid, p_business_id uuid, p_session_id uuid)
 RETURNS jsonb LANGUAGE sql SECURITY INVOKER SET search_path TO 'public', 'pg_temp'
AS $function$ SELECT private.wdq_quote_state(p_quote_id, p_business_id, p_session_id) $function$;
CREATE OR REPLACE FUNCTION public.svc_wdq_requote(p_quote_id uuid, p_business_id uuid, p_session_id uuid, p_goods_minor bigint)
 RETURNS jsonb LANGUAGE sql SECURITY INVOKER SET search_path TO 'public', 'pg_temp'
AS $function$ SELECT private.wdq_requote(p_quote_id, p_business_id, p_session_id, p_goods_minor) $function$;
CREATE OR REPLACE FUNCTION public.svc_wdq_attach_quote(p_quote_id uuid, p_order_id uuid, p_business_id uuid)
 RETURNS jsonb LANGUAGE sql SECURITY INVOKER SET search_path TO 'public', 'pg_temp'
AS $function$ SELECT private.wdq_attach_quote(p_quote_id, p_order_id, p_business_id) $function$;
CREATE OR REPLACE FUNCTION public.svc_wdq_use_quote(p_quote_id uuid, p_business_id uuid, p_order_id uuid,
  p_payment_id uuid, p_fee_minor bigint)
 RETURNS jsonb LANGUAGE sql SECURITY INVOKER SET search_path TO 'public', 'pg_temp'
AS $function$ SELECT private.wdq_use_quote(p_quote_id, p_business_id, p_order_id, p_payment_id, p_fee_minor) $function$;
CREATE OR REPLACE FUNCTION public.svc_wdq_lock_delivery_order(p_order_id uuid, p_payment_id uuid)
 RETURNS jsonb LANGUAGE sql SECURITY INVOKER SET search_path TO 'public', 'pg_temp'
AS $function$ SELECT private.wdq_lock_delivery_order(p_order_id, p_payment_id) $function$;
CREATE OR REPLACE FUNCTION public.svc_wdq_admin_correct_dropoff(p_admin_id uuid, p_order_id uuid, p_formatted text,
  p_notes text, p_lat numeric, p_lng numeric, p_reason text)
 RETURNS jsonb LANGUAGE sql SECURITY INVOKER SET search_path TO 'public', 'pg_temp'
AS $function$ SELECT private.wdq_admin_correct_dropoff(p_admin_id, p_order_id, p_formatted, p_notes, p_lat, p_lng, p_reason) $function$;
CREATE OR REPLACE FUNCTION public.svc_wdq_erase_customer(p_business_id uuid, p_phone text)
 RETURNS jsonb LANGUAGE sql SECURITY INVOKER SET search_path TO 'public', 'pg_temp'
AS $function$ SELECT private.wdq_erase_customer(p_business_id, p_phone) $function$;

REVOKE ALL ON FUNCTION public.svc_wdq_checkout_check(uuid, text, bigint, uuid, timestamptz),
  public.svc_wdq_create_quote(uuid, uuid, text, text, numeric, numeric, text, text, text, integer, bigint),
  public.svc_wdq_void_quotes(uuid, uuid), public.svc_wdq_quote_state(uuid, uuid, uuid), public.svc_wdq_requote(uuid, uuid, uuid, bigint),
  public.svc_wdq_attach_quote(uuid, uuid, uuid),
  public.svc_wdq_use_quote(uuid, uuid, uuid, uuid, bigint), public.svc_wdq_lock_delivery_order(uuid, uuid),
  public.svc_wdq_admin_correct_dropoff(uuid, uuid, text, text, numeric, numeric, text), public.svc_wdq_erase_customer(uuid, text)
  FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.svc_wdq_checkout_check(uuid, text, bigint, uuid, timestamptz),
  public.svc_wdq_create_quote(uuid, uuid, text, text, numeric, numeric, text, text, text, integer, bigint),
  public.svc_wdq_void_quotes(uuid, uuid), public.svc_wdq_quote_state(uuid, uuid, uuid), public.svc_wdq_requote(uuid, uuid, uuid, bigint),
  public.svc_wdq_attach_quote(uuid, uuid, uuid),
  public.svc_wdq_use_quote(uuid, uuid, uuid, uuid, bigint), public.svc_wdq_lock_delivery_order(uuid, uuid),
  public.svc_wdq_admin_correct_dropoff(uuid, uuid, text, text, numeric, numeric, text), public.svc_wdq_erase_customer(uuid, text)
  TO service_role;

-- ════════════════════════════════════════════════════════════════════════════
-- Verification
-- ════════════════════════════════════════════════════════════════════════════
DO $m604_verify$
DECLARE r record; t text;
BEGIN
  FOR r IN SELECT p.oid::regprocedure AS sig, p.prosecdef, p.proconfig FROM pg_proc p
            WHERE p.pronamespace = 'private'::regnamespace
              AND p.proname IN ('wdq_checkout_check', 'wdq_create_quote', 'wdq_void_quotes', 'wdq_quote_state', 'wdq_requote', 'wdq_attach_quote',
                                'wdq_use_quote', 'wdq_lock_delivery_order', 'wdq_admin_correct_dropoff', 'wdq_erase_customer') LOOP
    IF NOT r.prosecdef OR r.proconfig IS DISTINCT FROM ARRAY['search_path=""'] THEN
      RAISE EXCEPTION 'M604: % must be SECURITY DEFINER with search_path ''''', r.sig;
    END IF;
    IF has_function_privilege('anon', r.sig, 'EXECUTE') OR has_function_privilege('authenticated', r.sig, 'EXECUTE')
       OR NOT has_function_privilege('service_role', r.sig, 'EXECUTE') THEN
      RAISE EXCEPTION 'M604: wrong EXECUTE grants on %', r.sig;
    END IF;
  END LOOP;
  FOR r IN SELECT p.oid::regprocedure AS sig, p.prosecdef FROM pg_proc p
            WHERE p.pronamespace = 'private'::regnamespace
              AND p.proname IN ('wdq_quote_guard', 'wdq_correction_allowed', 'wdq_erasure_allowed', 'wdq_delivery_order_guard',
                                'wdq_orders_address_guard', 'wdq_checkout_blockers') LOOP
    IF r.prosecdef OR has_function_privilege('anon', r.sig, 'EXECUTE') OR has_function_privilege('authenticated', r.sig, 'EXECUTE')
       OR has_function_privilege('service_role', r.sig, 'EXECUTE') THEN
      RAISE EXCEPTION 'M604: helper % must be INVOKER with no app-role EXECUTE', r.sig;
    END IF;
  END LOOP;
  FOREACH t IN ARRAY ARRAY['delivery_quotes', 'waaiio_delivery_orders'] LOOP
    IF NOT (SELECT relrowsecurity FROM pg_class WHERE oid = ('public.' || t)::regclass) THEN RAISE EXCEPTION 'M604: RLS off on %', t; END IF;
    IF has_table_privilege('anon', 'public.' || t, 'SELECT,INSERT,UPDATE,DELETE,TRUNCATE')
       OR has_table_privilege('authenticated', 'public.' || t, 'SELECT,INSERT,UPDATE,DELETE,TRUNCATE')
       OR has_table_privilege('service_role', 'public.' || t, 'INSERT,UPDATE,DELETE,TRUNCATE') THEN
      RAISE EXCEPTION 'M604: an app role can write or read all of %', t;
    END IF;
  END LOOP;
  IF has_any_column_privilege('authenticated', 'public.delivery_quotes', 'SELECT') THEN
    RAISE EXCEPTION 'M604: authenticated must not read delivery_quotes';
  END IF;
  FOREACH t IN ARRAY ARRAY['quote_id', 'pickup_location_id', 'pickup_lat', 'pickup_lng', 'pickup_notes', 'pickup_phone',
                           'dropoff_lat', 'dropoff_lng', 'rider_pay_minor', 'tariff_id', 'tariff_version', 'locked_by_payment_id'] LOOP
    IF has_column_privilege('authenticated', 'public.waaiio_delivery_orders', t, 'SELECT') THEN
      RAISE EXCEPTION 'M604: authenticated can read waaiio_delivery_orders.%', t;
    END IF;
  END LOOP;
END $m604_verify$;

COMMIT;
