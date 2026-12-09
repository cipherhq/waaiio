-- M603: Waaiio Delivery PR-1 — pickup locations, cities, tariffs, operational settings, shop terms, on-call admin,
-- geocode cache. Requirements waaiio-delivery r3.1 §10b PR-1 (WD-S1, S2, S6, S8; OL1–OL9), Owner answers Q3/Q4/Q15/Q18/Q19.
--
-- Everything is OFF: the operational setting `waaiio_delivery_enabled` ships false, Lagos ships inactive with no
-- service area, and no shop terms are published. Nothing here quotes a customer, takes money or sends a message;
-- the only price calculator is the admin test calculator (app side).
--
-- §1  delivery_cities (Lagos seeded inactive, no area), delivery_tariffs (append-only; Lagos v1 seeded:
--     ₦800 + ₦150/km, minimum ₦1,200, step ₦50, 25 km, rider 80 % with ₦800 minimum, amounts in kobo).
-- §2  business_pickup_locations (WD-S1): written only by definer functions called from server routes. The shop
--     reads its own rows; it can never write one. The profile address/coordinates on businesses are not read.
-- §3  delivery_operational_settings + delivery_operational_setting_changes (append-only): OL values; an admin may
--     tighten; loosening (and every change to an Owner-only value) needs a recorded Owner OK. Step-up on each change.
-- §4  delivery_shop_terms (append-only, published only with a recorded Owner OK; none at launch: the lawyer writes
--     the prohibited-items list before G-PILOT) and waaiio_delivery_shop_settings (shop switch + accepted terms).
-- §5  delivery_on_call_admins (OL2): one named on-call admin per city per day.
-- §6  maps_geocode_cache (WD-S8 (b)): Google's terms allow lat/lng from the Geocoding API to be cached for at most
--     30 consecutive days (Maps Service Specific Terms §6.3.1); rows expire after 30 days and are deleted on read.
--     No route-distance cache: the Routes API terms (§20.3) allow caching lat/lng only.
-- §7  step-up action types (the M598 list plus delivery_tariff_create, delivery_setting_change).
--
-- DB-002: every function is SECURITY DEFINER with search_path '' (helpers are INVOKER with no app-role EXECUTE);
-- svc_ wrappers are SECURITY INVOKER, EXECUTE for service_role only. DB-003: RLS on every new table; anon has nothing;
-- authenticated may only SELECT its own shop setting and the card's columns of its own pickup locations;
-- service_role may only SELECT tables.
-- DB-001/DB-006: no extension call. Money, payments, fees, payouts, refunds, orders and bot flows are not touched.
-- ROLLBACK: docs/ops/603-waaiio-delivery-settings-rollback.sql, as a reviewed migration. Revert the app first.
BEGIN;

-- ════════════════════════════════════════════════════════════════════════════
-- Helpers (INVOKER, no app-role EXECUTE)
-- ════════════════════════════════════════════════════════════════════════════
CREATE OR REPLACE FUNCTION private.wd_append_only() RETURNS trigger
LANGUAGE plpgsql SECURITY INVOKER SET search_path = '' AS $$
BEGIN
  RAISE EXCEPTION '% is append-only', TG_TABLE_NAME USING ERRCODE = '42501';
END;
$$;

-- Great-circle distance in metres (mean Earth radius 6,371,008.8 m).
CREATE OR REPLACE FUNCTION private.wd_distance_m(p_lat1 numeric, p_lng1 numeric, p_lat2 numeric, p_lng2 numeric)
RETURNS integer LANGUAGE sql IMMUTABLE SECURITY INVOKER SET search_path = '' AS $$
  SELECT CASE WHEN p_lat1 IS NULL OR p_lng1 IS NULL OR p_lat2 IS NULL OR p_lng2 IS NULL THEN NULL ELSE
    pg_catalog.round(2 * 6371008.8 * pg_catalog.asin(pg_catalog.sqrt(
      pg_catalog.power(pg_catalog.sin(pg_catalog.radians((p_lat2 - p_lat1)::float8) / 2), 2)
      + pg_catalog.cos(pg_catalog.radians(p_lat1::float8)) * pg_catalog.cos(pg_catalog.radians(p_lat2::float8))
        * pg_catalog.power(pg_catalog.sin(pg_catalog.radians((p_lng2 - p_lng1)::float8) / 2), 2))))::integer END
$$;

-- Rider pay for a fee (Q4): max(minimum, fee × share) rounded DOWN to a whole major unit (100 minor).
CREATE OR REPLACE FUNCTION private.wd_rider_pay(p_fee bigint, p_bps integer, p_min bigint)
RETURNS bigint LANGUAGE sql IMMUTABLE SECURITY INVOKER SET search_path = '' AS $$
  SELECT GREATEST(p_min, ((p_fee * p_bps / 10000) / 100) * 100)
$$;

-- The fee a tariff charges for a distance in tenths of a km (WD-F7). Same formula as lib/waaiio-delivery/tariff.ts.
CREATE OR REPLACE FUNCTION private.wd_tariff_fee(p_base bigint, p_per_km bigint, p_min bigint, p_max bigint,
  p_step bigint, p_tenths integer)
RETURNS bigint LANGUAGE sql IMMUTABLE SECURITY INVOKER SET search_path = '' AS $$
  SELECT LEAST(COALESCE(p_max, x.stepped), x.stepped) FROM (
    SELECT ((GREATEST(p_min, pg_catalog.ceil((p_base * 10 + p_per_km * p_tenths) / 10.0)::bigint) + p_step - 1)
            / p_step) * p_step AS stepped) x
$$;

-- AT-1c: NULL when the tariff is acceptable, else why not. Waaiio's per-job split must never be negative.
-- Fees only grow with distance, and fee − rider_pay grows with the fee when the share is ≤ 100 %, so checking the
-- lowest fee (the minimum, stepped) and, when set, the capped fee covers every distance.
CREATE OR REPLACE FUNCTION private.wd_tariff_problem(p_base bigint, p_per_km bigint, p_min bigint, p_max bigint,
  p_max_km numeric, p_step bigint, p_bps integer, p_min_rider bigint)
RETURNS text LANGUAGE plpgsql IMMUTABLE SECURITY INVOKER SET search_path = '' AS $$
DECLARE v_low bigint; v_high bigint;
BEGIN
  IF p_base IS NULL OR p_per_km IS NULL OR p_min IS NULL OR p_max_km IS NULL OR p_step IS NULL OR p_bps IS NULL
     OR p_min_rider IS NULL THEN RETURN 'missing_value'; END IF;
  IF p_base < 0 OR p_per_km < 0 OR p_min <= 0 OR p_min_rider < 0 THEN RETURN 'negative_value'; END IF;
  IF p_step < 1 OR p_step > 100000 THEN RETURN 'invalid_step'; END IF;
  IF p_max_km <= 0 OR p_max_km > 100 OR p_max_km * 10 <> pg_catalog.trunc(p_max_km * 10) THEN RETURN 'invalid_max_distance'; END IF;
  IF p_bps < 0 OR p_bps > 10000 THEN RETURN 'invalid_rider_share'; END IF;
  IF p_max IS NOT NULL AND p_max < p_min THEN RETURN 'maximum_below_minimum'; END IF;
  v_low := private.wd_tariff_fee(p_base, p_per_km, p_min, p_max, p_step, 0);
  v_high := private.wd_tariff_fee(p_base, p_per_km, p_min, p_max, p_step, (p_max_km * 10)::integer);
  IF v_low - private.wd_rider_pay(v_low, p_bps, p_min_rider) < 0
     OR v_high - private.wd_rider_pay(v_high, p_bps, p_min_rider) < 0 THEN
    RETURN 'waaiio_share_negative';
  END IF;
  RETURN NULL;
END;
$$;

CREATE OR REPLACE FUNCTION private.wd_reason_ok(p text) RETURNS boolean
LANGUAGE sql IMMUTABLE SECURITY INVOKER SET search_path = '' AS $$
  SELECT pg_catalog.length(pg_catalog.btrim(COALESCE(p, ''))) BETWEEN 10 AND 500
$$;

-- ════════════════════════════════════════════════════════════════════════════
-- §1. Cities and tariffs
-- ════════════════════════════════════════════════════════════════════════════
CREATE TABLE IF NOT EXISTS public.delivery_cities (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  slug text NOT NULL UNIQUE CHECK (slug ~ '^[a-z][a-z0-9_]{1,40}$'),
  name text NOT NULL CHECK (length(btrim(name)) BETWEEN 2 AND 80),
  country_code text NOT NULL CHECK (country_code ~ '^[A-Z]{2}$'),
  currency text NOT NULL CHECK (currency ~ '^[A-Z]{3}$'),
  timezone text NOT NULL,
  centre_lat numeric(10,7) CHECK (centre_lat BETWEEN -90 AND 90),
  centre_lng numeric(10,7) CHECK (centre_lng BETWEEN -180 AND 180),
  radius_km numeric(5,1) CHECK (radius_km > 0 AND radius_km <= 100),
  active boolean NOT NULL DEFAULT false,
  updated_by uuid,
  updated_at timestamptz NOT NULL DEFAULT now(),
  created_at timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT delivery_cities_area_complete CHECK (
    (centre_lat IS NULL AND centre_lng IS NULL AND radius_km IS NULL)
    OR (centre_lat IS NOT NULL AND centre_lng IS NOT NULL AND radius_km IS NOT NULL)),
  CONSTRAINT delivery_cities_active_needs_area CHECK (NOT active OR radius_km IS NOT NULL)
);
COMMENT ON TABLE public.delivery_cities IS
  'M603: Waaiio Delivery service areas (OL1: centre + radius). Changed only by private.wd_set_city_area (step-up; loosening needs a recorded Owner OK).';

CREATE TABLE IF NOT EXISTS public.delivery_tariffs (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  city_id uuid NOT NULL REFERENCES public.delivery_cities(id),
  version integer NOT NULL CHECK (version >= 1),
  base_fee_minor bigint NOT NULL,
  per_km_minor bigint NOT NULL,
  minimum_fee_minor bigint NOT NULL,
  maximum_fee_minor bigint,
  max_distance_km numeric(4,1) NOT NULL,
  rounding_step_minor bigint NOT NULL,
  rider_share_bps integer NOT NULL,
  min_rider_pay_minor bigint NOT NULL,
  active_from timestamptz NOT NULL DEFAULT now(),
  reason text NOT NULL,
  owner_ok_ref text CHECK (owner_ok_ref IS NULL OR length(owner_ok_ref) BETWEEN 10 AND 500),
  created_by uuid,
  step_up_id uuid UNIQUE,
  created_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (city_id, version),
  CONSTRAINT delivery_tariffs_valid CHECK (private.wd_tariff_problem(base_fee_minor, per_km_minor, minimum_fee_minor,
    maximum_fee_minor, max_distance_km, rounding_step_minor, rider_share_bps, min_rider_pay_minor) IS NULL)
);
COMMENT ON TABLE public.delivery_tariffs IS
  'M603: per-city delivery tariffs (WD-F7/F8), minor units. Append-only: a change is a new version (private.wd_create_tariff, step-up).';
DROP TRIGGER IF EXISTS delivery_tariffs_append_only ON public.delivery_tariffs;
CREATE TRIGGER delivery_tariffs_append_only BEFORE UPDATE OR DELETE ON public.delivery_tariffs
  FOR EACH ROW EXECUTE FUNCTION private.wd_append_only();

INSERT INTO public.delivery_cities (slug, name, country_code, currency, timezone, active)
VALUES ('lagos', 'Lagos', 'NG', 'NGN', 'Africa/Lagos', false)
ON CONFLICT (slug) DO NOTHING;

-- Lagos tariff v1 (Owner Q3/Q4, 2026-12-08).
INSERT INTO public.delivery_tariffs (city_id, version, base_fee_minor, per_km_minor, minimum_fee_minor, maximum_fee_minor,
  max_distance_km, rounding_step_minor, rider_share_bps, min_rider_pay_minor, reason)
SELECT c.id, 1, 80000, 15000, 120000, NULL, 25.0, 5000, 8000, 80000, 'Lagos tariff v1, Owner answers Q3 and Q4 (2026-12-08)'
  FROM public.delivery_cities c
 WHERE c.slug = 'lagos'
   AND NOT EXISTS (SELECT 1 FROM public.delivery_tariffs t WHERE t.city_id = c.id);

-- ════════════════════════════════════════════════════════════════════════════
-- §2. Pickup locations (WD-S1)
-- ════════════════════════════════════════════════════════════════════════════
CREATE TABLE IF NOT EXISTS public.business_pickup_locations (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  business_id uuid NOT NULL REFERENCES public.businesses(id) ON DELETE CASCADE,
  version integer NOT NULL CHECK (version >= 1),
  place_id text NOT NULL CHECK (length(place_id) BETWEEN 1 AND 300),
  formatted_address text NOT NULL CHECK (length(formatted_address) BETWEEN 1 AND 500),
  lat numeric(10,7) NOT NULL CHECK (lat BETWEEN -90 AND 90),
  lng numeric(10,7) NOT NULL CHECK (lng BETWEEN -180 AND 180),
  notes text CHECK (notes IS NULL OR length(notes) <= 200),
  pickup_phone text NOT NULL CHECK (length(pickup_phone) BETWEEN 5 AND 32),
  server_geocode_lat numeric(10,7) NOT NULL,
  server_geocode_lng numeric(10,7) NOT NULL,
  geocode_distance_m integer NOT NULL CHECK (geocode_distance_m >= 0),
  country_code text NOT NULL CHECK (country_code ~ '^[A-Z]{2}$'),
  city_id uuid NOT NULL REFERENCES public.delivery_cities(id),
  status text NOT NULL DEFAULT 'pending' CHECK (status IN ('pending', 'approved', 'rejected', 'replaced')),
  confirmed_by uuid NOT NULL,
  confirmed_at timestamptz NOT NULL DEFAULT now(),
  approved_by uuid,
  approved_at timestamptz,
  decided_by uuid,
  decided_at timestamptz,
  reason text,
  override_reason text,
  created_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (business_id, version),
  CONSTRAINT business_pickup_locations_far_needs_override CHECK (
    status <> 'approved' OR geocode_distance_m <= 150 OR override_reason IS NOT NULL),
  CONSTRAINT business_pickup_locations_approved_stamped CHECK (
    status NOT IN ('approved') OR (approved_by IS NOT NULL AND approved_at IS NOT NULL))
);
CREATE UNIQUE INDEX IF NOT EXISTS business_pickup_locations_one_approved
  ON public.business_pickup_locations (business_id) WHERE status = 'approved';
CREATE UNIQUE INDEX IF NOT EXISTS business_pickup_locations_one_pending
  ON public.business_pickup_locations (business_id) WHERE status = 'pending';
CREATE INDEX IF NOT EXISTS business_pickup_locations_pending_queue
  ON public.business_pickup_locations (created_at) WHERE status = 'pending';
COMMENT ON TABLE public.business_pickup_locations IS
  'M603 WD-S1: where riders collect Waaiio Delivery orders. Separate from businesses.address/latitude/longitude, which the shop edits from the browser. Written only by private.wd_submit_pickup / private.wd_decide_pickup.';

-- Rows never move between shops and their location fields never change after insert; only the decision fields do.
CREATE OR REPLACE FUNCTION private.wd_pickup_guard() RETURNS trigger
LANGUAGE plpgsql SECURITY INVOKER SET search_path = '' AS $$
BEGIN
  IF TG_OP = 'DELETE' THEN
    -- Only the ON DELETE CASCADE from a deleted business (e.g. a rejected onboarding) removes rows: by then the
    -- business row is gone. A direct delete while the business exists is refused.
    IF EXISTS (SELECT 1 FROM public.businesses b WHERE b.id = OLD.business_id) THEN
      RAISE EXCEPTION 'pickup locations are never deleted' USING ERRCODE = '42501';
    END IF;
    RETURN OLD;
  END IF;
  IF (NEW.id, NEW.business_id, NEW.version, NEW.place_id, NEW.formatted_address, NEW.lat, NEW.lng, NEW.notes,
      NEW.pickup_phone, NEW.server_geocode_lat, NEW.server_geocode_lng, NEW.geocode_distance_m, NEW.country_code,
      NEW.city_id, NEW.confirmed_by, NEW.confirmed_at, NEW.created_at)
     IS DISTINCT FROM
     (OLD.id, OLD.business_id, OLD.version, OLD.place_id, OLD.formatted_address, OLD.lat, OLD.lng, OLD.notes,
      OLD.pickup_phone, OLD.server_geocode_lat, OLD.server_geocode_lng, OLD.geocode_distance_m, OLD.country_code,
      OLD.city_id, OLD.confirmed_by, OLD.confirmed_at, OLD.created_at) THEN
    RAISE EXCEPTION 'a pickup location cannot be edited; submit a new one' USING ERRCODE = '42501';
  END IF;
  IF OLD.status IN ('rejected', 'replaced') THEN
    RAISE EXCEPTION 'a % pickup location is final', OLD.status USING ERRCODE = '42501';
  END IF;
  IF OLD.status = 'approved' AND NEW.status <> 'replaced' THEN
    RAISE EXCEPTION 'an approved pickup location can only be replaced' USING ERRCODE = '42501';
  END IF;
  RETURN NEW;
END;
$$;
DROP TRIGGER IF EXISTS business_pickup_locations_guard ON public.business_pickup_locations;
CREATE TRIGGER business_pickup_locations_guard BEFORE UPDATE OR DELETE ON public.business_pickup_locations
  FOR EACH ROW EXECUTE FUNCTION private.wd_pickup_guard();

-- ════════════════════════════════════════════════════════════════════════════
-- §3. Operational settings (OL1–OL9)
-- ════════════════════════════════════════════════════════════════════════════
CREATE TABLE IF NOT EXISTS public.delivery_operational_settings (
  key text PRIMARY KEY,
  value jsonb NOT NULL,
  rule text NOT NULL CHECK (rule IN ('true_is_looser', 'higher_is_looser', 'lower_is_looser', 'owner_only')),
  description text NOT NULL,
  updated_by uuid,
  updated_at timestamptz NOT NULL DEFAULT now()
);
COMMENT ON TABLE public.delivery_operational_settings IS
  'M603 §10a: Waaiio Delivery operational limits. Changed only by private.wd_set_setting: an admin may tighten; loosening, and any change to an owner_only value, needs a recorded Owner OK. Step-up and an audit row on every change.';

CREATE TABLE IF NOT EXISTS public.delivery_operational_setting_changes (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  setting_key text NOT NULL,
  target text NOT NULL,
  old_value jsonb,
  new_value jsonb NOT NULL,
  direction text NOT NULL CHECK (direction IN ('tighten', 'loosen', 'owner_only', 'unchanged')),
  owner_ok_ref text,
  reason text NOT NULL,
  admin_id uuid NOT NULL,
  step_up_id uuid NOT NULL UNIQUE,
  created_at timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT delivery_setting_changes_owner_ok CHECK (direction IN ('tighten', 'unchanged') OR owner_ok_ref IS NOT NULL)
);
DROP TRIGGER IF EXISTS delivery_operational_setting_changes_append_only ON public.delivery_operational_setting_changes;
CREATE TRIGGER delivery_operational_setting_changes_append_only BEFORE UPDATE OR DELETE
  ON public.delivery_operational_setting_changes FOR EACH ROW EXECUTE FUNCTION private.wd_append_only();

INSERT INTO public.delivery_operational_settings (key, value, rule, description) VALUES
  ('waaiio_delivery_enabled', 'false', 'true_is_looser', 'Platform switch (WD-B8). Off until gate G-PILOT.'),
  ('desk_open_minute', '480', 'lower_is_looser', 'OL2: desk opens, minutes after midnight city time (8am).'),
  ('desk_close_minute', '1200', 'higher_is_looser', 'OL2: desk closes, minutes after midnight city time (8pm).'),
  ('max_goods_value_minor', '10000000', 'higher_is_looser', 'OL3 (Q10): largest goods value per order, kobo (₦100,000).'),
  ('offer_radius_start_km', '5', 'higher_is_looser', 'OL5 (Q15): first offer radius, km.'),
  ('offer_radius_max_km', '8', 'higher_is_looser', 'OL5 (Q15): widest offer radius, km.'),
  ('offer_widen_after_minutes', '10', 'owner_only', 'OL5 (Q15): minutes before the radius widens.'),
  ('min_rider_age', '18', 'lower_is_looser', 'OL6 (Q12): youngest rider age.'),
  ('payout_first_jobs_checked', '3', 'owner_only', 'OL8: a new rider''s first jobs wait for a check.'),
  ('payout_daily_auto_cap_minor', '4000000', 'owner_only', 'OL8: automatic rider pay per Lagos day before a check, kobo (₦40,000).'),
  ('bank_change_hold_hours', '48', 'owner_only', 'OL8: hold after a rider bank change, hours.'),
  ('door_wait_minutes', '10', 'owner_only', 'OL9 (Q7): rider waits at the door, minutes.')
ON CONFLICT (key) DO NOTHING;

-- Range check per key; NULL when the value is acceptable.
CREATE OR REPLACE FUNCTION private.wd_setting_problem(p_key text, p_value jsonb) RETURNS text
LANGUAGE plpgsql IMMUTABLE SECURITY INVOKER SET search_path = '' AS $$
DECLARE v numeric;
BEGIN
  IF p_key = 'waaiio_delivery_enabled' THEN
    RETURN CASE WHEN jsonb_typeof(p_value) = 'boolean' THEN NULL ELSE 'not_boolean' END;
  END IF;
  IF jsonb_typeof(p_value) <> 'number' THEN RETURN 'not_number'; END IF;
  v := (p_value #>> '{}')::numeric;
  RETURN CASE p_key
    WHEN 'desk_open_minute' THEN CASE WHEN v = trunc(v) AND v BETWEEN 0 AND 1439 THEN NULL ELSE 'out_of_range' END
    WHEN 'desk_close_minute' THEN CASE WHEN v = trunc(v) AND v BETWEEN 1 AND 1440 THEN NULL ELSE 'out_of_range' END
    WHEN 'max_goods_value_minor' THEN CASE WHEN v = trunc(v) AND v BETWEEN 100 AND 100000000 THEN NULL ELSE 'out_of_range' END
    WHEN 'offer_radius_start_km' THEN CASE WHEN v * 10 = trunc(v * 10) AND v > 0 AND v <= 50 THEN NULL ELSE 'out_of_range' END
    WHEN 'offer_radius_max_km' THEN CASE WHEN v * 10 = trunc(v * 10) AND v > 0 AND v <= 50 THEN NULL ELSE 'out_of_range' END
    WHEN 'offer_widen_after_minutes' THEN CASE WHEN v = trunc(v) AND v BETWEEN 1 AND 60 THEN NULL ELSE 'out_of_range' END
    WHEN 'min_rider_age' THEN CASE WHEN v = trunc(v) AND v BETWEEN 18 AND 70 THEN NULL ELSE 'out_of_range' END
    WHEN 'payout_first_jobs_checked' THEN CASE WHEN v = trunc(v) AND v BETWEEN 0 AND 50 THEN NULL ELSE 'out_of_range' END
    WHEN 'payout_daily_auto_cap_minor' THEN CASE WHEN v = trunc(v) AND v BETWEEN 0 AND 100000000 THEN NULL ELSE 'out_of_range' END
    WHEN 'bank_change_hold_hours' THEN CASE WHEN v = trunc(v) AND v BETWEEN 0 AND 720 THEN NULL ELSE 'out_of_range' END
    WHEN 'door_wait_minutes' THEN CASE WHEN v = trunc(v) AND v BETWEEN 1 AND 60 THEN NULL ELSE 'out_of_range' END
    ELSE 'unknown_key' END;
END;
$$;

-- 'tighten' | 'loosen' | 'owner_only' | 'unchanged'
CREATE OR REPLACE FUNCTION private.wd_setting_direction(p_rule text, p_old jsonb, p_new jsonb) RETURNS text
LANGUAGE sql IMMUTABLE SECURITY INVOKER SET search_path = '' AS $$
  SELECT CASE
    WHEN p_old = p_new THEN 'unchanged'
    WHEN p_rule = 'owner_only' THEN 'owner_only'
    WHEN p_rule = 'true_is_looser' THEN CASE WHEN p_new = 'true'::jsonb THEN 'loosen' ELSE 'tighten' END
    WHEN p_rule = 'higher_is_looser' THEN
      CASE WHEN (p_new #>> '{}')::numeric > (p_old #>> '{}')::numeric THEN 'loosen' ELSE 'tighten' END
    WHEN p_rule = 'lower_is_looser' THEN
      CASE WHEN (p_new #>> '{}')::numeric < (p_old #>> '{}')::numeric THEN 'loosen' ELSE 'tighten' END
  END
$$;

CREATE OR REPLACE FUNCTION private.wd_setting(p_key text) RETURNS jsonb
LANGUAGE sql STABLE SECURITY INVOKER SET search_path = '' AS $$
  SELECT value FROM public.delivery_operational_settings WHERE key = p_key
$$;

-- ════════════════════════════════════════════════════════════════════════════
-- §4. Shop terms and the shop switch
-- ════════════════════════════════════════════════════════════════════════════
CREATE TABLE IF NOT EXISTS public.delivery_shop_terms (
  version integer PRIMARY KEY CHECK (version >= 1),
  body text NOT NULL CHECK (length(btrim(body)) BETWEEN 50 AND 20000),
  prohibited_items text[] NOT NULL CHECK (cardinality(prohibited_items) BETWEEN 1 AND 100),
  owner_ok_ref text NOT NULL CHECK (length(btrim(owner_ok_ref)) BETWEEN 10 AND 500),
  published_by uuid NOT NULL,
  step_up_id uuid NOT NULL UNIQUE,
  published_at timestamptz NOT NULL DEFAULT now()
);
COMMENT ON TABLE public.delivery_shop_terms IS
  'M603 OL4: Waaiio Delivery shop terms incl. the prohibited-items list. Append-only; published with a recorded Owner OK. None at launch (the lawyer writes them before G-PILOT).';
DROP TRIGGER IF EXISTS delivery_shop_terms_append_only ON public.delivery_shop_terms;
CREATE TRIGGER delivery_shop_terms_append_only BEFORE UPDATE OR DELETE ON public.delivery_shop_terms
  FOR EACH ROW EXECUTE FUNCTION private.wd_append_only();

CREATE TABLE IF NOT EXISTS public.waaiio_delivery_shop_settings (
  business_id uuid PRIMARY KEY REFERENCES public.businesses(id) ON DELETE CASCADE,
  enabled boolean NOT NULL DEFAULT false,
  terms_version integer REFERENCES public.delivery_shop_terms(version),
  terms_accepted_by uuid,
  terms_accepted_at timestamptz,
  updated_by uuid,
  updated_at timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT waaiio_delivery_shop_settings_terms CHECK (
    NOT enabled OR (terms_version IS NOT NULL AND terms_accepted_by IS NOT NULL AND terms_accepted_at IS NOT NULL))
);
COMMENT ON TABLE public.waaiio_delivery_shop_settings IS
  'M603 WD-S15/OL4: the shop''s Waaiio Delivery switch. On only with the current shop terms accepted and a pickup location (private.wd_set_shop).';

-- ════════════════════════════════════════════════════════════════════════════
-- §5. On-call admin (OL2)
-- ════════════════════════════════════════════════════════════════════════════
CREATE TABLE IF NOT EXISTS public.delivery_on_call_admins (
  city_id uuid NOT NULL REFERENCES public.delivery_cities(id),
  day date NOT NULL,
  admin_user_id uuid NOT NULL,
  set_by uuid NOT NULL,
  set_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (city_id, day)
);
COMMENT ON TABLE public.delivery_on_call_admins IS
  'M603 OL2: the named on-call admin per city and city-local day. Without one, no quote is offered that day.';

-- ════════════════════════════════════════════════════════════════════════════
-- §6. Geocode cache (WD-S8 (b); Google terms §6.3.1: lat/lng at most 30 days)
-- ════════════════════════════════════════════════════════════════════════════
CREATE TABLE IF NOT EXISTS public.maps_geocode_cache (
  key_hash text PRIMARY KEY CHECK (key_hash ~ '^[0-9a-f]{64}$'),
  lat numeric(10,7) NOT NULL,
  lng numeric(10,7) NOT NULL,
  formatted_address text NOT NULL CHECK (length(formatted_address) <= 500),
  country_code text CHECK (country_code IS NULL OR country_code ~ '^[A-Z]{2}$'),
  place_id text CHECK (place_id IS NULL OR length(place_id) <= 300),
  provider text NOT NULL CHECK (provider IN ('google')),
  created_at timestamptz NOT NULL DEFAULT now(),
  expires_at timestamptz NOT NULL,
  CONSTRAINT maps_geocode_cache_30_days CHECK (expires_at <= created_at + interval '30 days')
);
COMMENT ON TABLE public.maps_geocode_cache IS
  'M603 WD-S8: geocode results keyed by sha256(normalised text|country|city); no customer identity. Expires within 30 days (Google Maps Service Specific Terms §6.3.1).';

-- ════════════════════════════════════════════════════════════════════════════
-- RLS and grants (DB-003)
-- ════════════════════════════════════════════════════════════════════════════
ALTER TABLE public.delivery_cities ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.delivery_tariffs ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.business_pickup_locations ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.delivery_operational_settings ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.delivery_operational_setting_changes ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.delivery_shop_terms ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.waaiio_delivery_shop_settings ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.delivery_on_call_admins ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.maps_geocode_cache ENABLE ROW LEVEL SECURITY;

REVOKE ALL ON public.delivery_cities, public.delivery_tariffs, public.business_pickup_locations,
  public.delivery_operational_settings, public.delivery_operational_setting_changes, public.delivery_shop_terms,
  public.waaiio_delivery_shop_settings, public.delivery_on_call_admins, public.maps_geocode_cache
  FROM PUBLIC, anon, authenticated, service_role;
GRANT SELECT ON public.delivery_cities, public.delivery_tariffs, public.business_pickup_locations,
  public.delivery_operational_settings, public.delivery_operational_setting_changes, public.delivery_shop_terms,
  public.waaiio_delivery_shop_settings, public.delivery_on_call_admins, public.maps_geocode_cache
  TO service_role;
GRANT SELECT ON public.waaiio_delivery_shop_settings TO authenticated;
-- The shop reads only what its card shows; admin ids, decision reasons, the override reason and the server
-- geocode evidence stay server-side (column grant; the owner policy below still limits rows to its own shops).
GRANT SELECT (id, business_id, version, place_id, formatted_address, lat, lng, notes, pickup_phone, country_code, status, created_at)
  ON public.business_pickup_locations TO authenticated;

DROP POLICY IF EXISTS business_pickup_locations_owner_read ON public.business_pickup_locations;
CREATE POLICY business_pickup_locations_owner_read ON public.business_pickup_locations
  FOR SELECT TO authenticated
  USING (EXISTS (SELECT 1 FROM public.businesses b WHERE b.id = business_id AND b.owner_id = (SELECT auth.uid())));
DROP POLICY IF EXISTS waaiio_delivery_shop_settings_owner_read ON public.waaiio_delivery_shop_settings;
CREATE POLICY waaiio_delivery_shop_settings_owner_read ON public.waaiio_delivery_shop_settings
  FOR SELECT TO authenticated
  USING (EXISTS (SELECT 1 FROM public.businesses b WHERE b.id = business_id AND b.owner_id = (SELECT auth.uid())));

-- ════════════════════════════════════════════════════════════════════════════
-- §7. Step-up action types (the M598 list plus two)
-- ════════════════════════════════════════════════════════════════════════════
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
    'refund_request_decide',
    'reply_topup','reply_rate_set','reply_rate_remove',
    'delivery_tariff_create','delivery_setting_change'
  ));

-- ════════════════════════════════════════════════════════════════════════════
-- Definer functions
-- ════════════════════════════════════════════════════════════════════════════

-- The active city whose service area holds a point (NULL = none).
CREATE OR REPLACE FUNCTION private.wd_city_for_point(p_lat numeric, p_lng numeric, p_country text) RETURNS uuid
LANGUAGE sql STABLE SECURITY INVOKER SET search_path = '' AS $$
  SELECT c.id FROM public.delivery_cities c
   WHERE c.active AND c.country_code = p_country AND c.radius_km IS NOT NULL
     AND private.wd_distance_m(c.centre_lat, c.centre_lng, p_lat, p_lng) <= c.radius_km * 1000
   ORDER BY private.wd_distance_m(c.centre_lat, c.centre_lng, p_lat, p_lng) LIMIT 1
$$;

CREATE OR REPLACE FUNCTION private.wd_latest_terms() RETURNS integer
LANGUAGE sql STABLE SECURITY INVOKER SET search_path = '' AS $$
  SELECT max(version) FROM public.delivery_shop_terms
$$;

-- Owner-only shop check: the shop exists and p_user_id owns it.
CREATE OR REPLACE FUNCTION private.wd_owner_ok(p_business_id uuid, p_user_id uuid) RETURNS boolean
LANGUAGE sql STABLE SECURITY INVOKER SET search_path = '' AS $$
  SELECT p_user_id IS NOT NULL AND EXISTS (SELECT 1 FROM public.businesses b WHERE b.id = p_business_id AND b.owner_id = p_user_id)
$$;

-- What the shop's Delivery card shows (WD-F1). Owner only.
CREATE OR REPLACE FUNCTION private.wd_shop_state(p_business_id uuid, p_user_id uuid) RETURNS jsonb
LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path = '' AS $$
DECLARE
  b record; v_city uuid; v_terms integer; v_approved record; v_pending record; s record; t record;
BEGIN
  IF NOT private.wd_owner_ok(p_business_id, p_user_id) THEN RETURN jsonb_build_object('refused', 'not_owner'); END IF;
  SELECT * INTO b FROM public.businesses WHERE id = p_business_id;
  v_city := private.wd_city_for_point(b.latitude, b.longitude, b.country_code::text);
  v_terms := private.wd_latest_terms();
  SELECT * INTO v_approved FROM public.business_pickup_locations WHERE business_id = p_business_id AND status = 'approved';
  SELECT * INTO v_pending FROM public.business_pickup_locations WHERE business_id = p_business_id AND status = 'pending';
  SELECT * INTO s FROM public.waaiio_delivery_shop_settings WHERE business_id = p_business_id;
  SELECT * INTO t FROM public.delivery_shop_terms WHERE version = v_terms;
  RETURN jsonb_build_object(
    'platform_enabled', COALESCE(private.wd_setting('waaiio_delivery_enabled') = 'true'::jsonb, false),
    'plan_ok', private.dispatch_plan_ok(p_business_id),
    'area_open', v_city IS NOT NULL OR v_approved.id IS NOT NULL OR v_pending.id IS NOT NULL
      OR EXISTS (SELECT 1 FROM public.delivery_cities c WHERE c.active AND c.radius_km IS NOT NULL
                  AND c.country_code = b.country_code::text),
    'enabled', COALESCE(s.enabled, false),
    'accepted_terms_version', s.terms_version,
    'terms', CASE WHEN t.version IS NULL THEN NULL ELSE
      jsonb_build_object('version', t.version, 'body', t.body, 'prohibited_items', to_jsonb(t.prohibited_items)) END,
    'profile_lat', b.latitude, 'profile_lng', b.longitude, 'business_phone', b.phone,
    'approved', CASE WHEN v_approved.id IS NULL THEN NULL ELSE jsonb_build_object(
      'id', v_approved.id, 'version', v_approved.version, 'formatted_address', v_approved.formatted_address,
      'lat', v_approved.lat, 'lng', v_approved.lng, 'notes', v_approved.notes, 'pickup_phone', v_approved.pickup_phone) END,
    'pending', CASE WHEN v_pending.id IS NULL THEN NULL ELSE jsonb_build_object(
      'id', v_pending.id, 'version', v_pending.version, 'formatted_address', v_pending.formatted_address,
      'lat', v_pending.lat, 'lng', v_pending.lng, 'notes', v_pending.notes, 'pickup_phone', v_pending.pickup_phone,
      'needs_review', v_pending.geocode_distance_m > 150) END,
    'last_rejected_reason', (SELECT r.reason FROM public.business_pickup_locations r
       WHERE r.business_id = p_business_id AND r.status = 'rejected'
         AND r.decided_at > COALESCE(GREATEST(v_approved.approved_at, v_pending.created_at), '-infinity'::timestamptz)
       ORDER BY r.decided_at DESC LIMIT 1));
END;
$$;

-- WD-F3: a shop submits a pickup location. The route has geocoded the chosen place on the server (p_geo_*).
-- Refusals are returned as {"refused": code}; nothing is written then.
CREATE OR REPLACE FUNCTION private.wd_submit_pickup(
  p_business_id uuid, p_user_id uuid, p_place_id text, p_formatted text, p_lat numeric, p_lng numeric,
  p_notes text, p_phone text, p_geo_lat numeric, p_geo_lng numeric, p_geo_country text, p_request_review boolean
) RETURNS jsonb
LANGUAGE plpgsql SECURITY DEFINER SET search_path = '' AS $$
DECLARE
  b record; v_city uuid; v_distance integer; v_version integer; v_id uuid;
  v_notes text := NULLIF(btrim(COALESCE(p_notes, '')), '');
  v_phone text;
BEGIN
  IF NOT private.wd_owner_ok(p_business_id, p_user_id) THEN RETURN jsonb_build_object('refused', 'not_owner'); END IF;
  SELECT * INTO b FROM public.businesses WHERE id = p_business_id FOR UPDATE;
  IF COALESCE(private.wd_setting('waaiio_delivery_enabled') = 'true'::jsonb, false) IS NOT TRUE THEN
    RETURN jsonb_build_object('refused', 'platform_off');
  END IF;
  IF NOT private.dispatch_plan_ok(p_business_id) THEN RETURN jsonb_build_object('refused', 'plan'); END IF;
  IF p_place_id IS NULL OR length(p_place_id) NOT BETWEEN 1 AND 300 OR p_formatted IS NULL
     OR length(btrim(p_formatted)) NOT BETWEEN 1 AND 500
     OR p_lat IS NULL OR p_lng IS NULL OR p_lat NOT BETWEEN -90 AND 90 OR p_lng NOT BETWEEN -180 AND 180
     OR p_geo_lat IS NULL OR p_geo_lng IS NULL THEN
    RETURN jsonb_build_object('refused', 'invalid_location');
  END IF;
  IF v_notes IS NOT NULL AND length(v_notes) > 200 THEN RETURN jsonb_build_object('refused', 'notes_too_long'); END IF;
  v_phone := NULLIF(btrim(COALESCE(p_phone, '')), '');
  IF v_phone IS NULL THEN v_phone := NULLIF(btrim(COALESCE(b.phone, '')), ''); END IF;
  IF v_phone IS NULL OR length(v_phone) NOT BETWEEN 5 AND 32 OR v_phone !~ '^\+?[0-9 ()-]+$' THEN
    RETURN jsonb_build_object('refused', 'invalid_phone');
  END IF;
  -- WD-F3 (d), AT-20h: the geocoded country must be the shop's country.
  IF p_geo_country IS NULL OR upper(p_geo_country) IS DISTINCT FROM upper(b.country_code::text) THEN
    RETURN jsonb_build_object('refused', 'country_mismatch');
  END IF;
  -- WD-F3 (c): the pin must be within 150 m of the server geocode, unless the shop asks Waaiio to check it.
  v_distance := private.wd_distance_m(p_geo_lat, p_geo_lng, p_lat, p_lng);
  IF v_distance > 150 AND p_request_review IS NOT TRUE THEN
    RETURN jsonb_build_object('refused', 'pin_too_far', 'distance_m', v_distance);
  END IF;
  v_city := private.wd_city_for_point(p_lat, p_lng, b.country_code::text);
  IF v_city IS NULL THEN RETURN jsonb_build_object('refused', 'outside_service_area'); END IF;

  UPDATE public.business_pickup_locations
     SET status = 'replaced', decided_at = now(), reason = 'replaced by a newer submission'
   WHERE business_id = p_business_id AND status = 'pending';
  SELECT COALESCE(max(version), 0) + 1 INTO v_version FROM public.business_pickup_locations WHERE business_id = p_business_id;
  INSERT INTO public.business_pickup_locations (business_id, version, place_id, formatted_address, lat, lng, notes,
    pickup_phone, server_geocode_lat, server_geocode_lng, geocode_distance_m, country_code, city_id, confirmed_by)
  VALUES (p_business_id, v_version, p_place_id, btrim(p_formatted), round(p_lat, 7), round(p_lng, 7), v_notes,
    v_phone, round(p_geo_lat, 7), round(p_geo_lng, 7), v_distance, upper(b.country_code::text), v_city, p_user_id)
  RETURNING id INTO v_id;
  RETURN jsonb_build_object('id', v_id, 'version', v_version, 'status', 'pending', 'distance_m', v_distance,
    'needs_review', v_distance > 150);
END;
$$;

-- WD-F4/F45: an admin approves or rejects a pending pickup location. A pin more than 150 m from the geocode needs
-- an override reason. Approving replaces the shop's previous approved location.
CREATE OR REPLACE FUNCTION private.wd_decide_pickup(p_admin_id uuid, p_location_id uuid, p_decision text,
  p_reason text, p_override_reason text) RETURNS jsonb
LANGUAGE plpgsql SECURITY DEFINER SET search_path = '' AS $$
DECLARE r record; v_reason text := NULLIF(btrim(COALESCE(p_reason, '')), '');
  v_override text := NULLIF(btrim(COALESCE(p_override_reason, '')), '');
BEGIN
  IF p_admin_id IS NULL OR p_decision NOT IN ('approve', 'reject') THEN RAISE EXCEPTION 'pickup_decide_refused: invalid_request'; END IF;
  SELECT * INTO r FROM public.business_pickup_locations WHERE id = p_location_id FOR UPDATE;
  IF NOT FOUND THEN RAISE EXCEPTION 'pickup_decide_refused: not_found'; END IF;
  IF r.status <> 'pending' THEN RAISE EXCEPTION 'pickup_decide_refused: not_pending'; END IF;
  IF p_decision = 'reject' THEN
    IF NOT private.wd_reason_ok(v_reason) THEN RAISE EXCEPTION 'pickup_decide_refused: reason_required'; END IF;
    UPDATE public.business_pickup_locations SET status = 'rejected', decided_by = p_admin_id, decided_at = now(), reason = v_reason
     WHERE id = r.id;
  ELSE
    IF r.geocode_distance_m > 150 AND NOT private.wd_reason_ok(v_override) THEN
      RAISE EXCEPTION 'pickup_decide_refused: override_reason_required';
    END IF;
    UPDATE public.business_pickup_locations SET status = 'replaced', decided_by = p_admin_id, decided_at = now(),
           reason = 'replaced by version ' || r.version
     WHERE business_id = r.business_id AND status = 'approved';
    UPDATE public.business_pickup_locations
       SET status = 'approved', approved_by = p_admin_id, approved_at = now(), decided_by = p_admin_id, decided_at = now(),
           reason = v_reason, override_reason = CASE WHEN r.geocode_distance_m > 150 THEN v_override END
     WHERE id = r.id;
  END IF;
  INSERT INTO public.admin_audit_logs (actor_id, action, entity_type, entity_id, details)
  VALUES ((SELECT pr.id FROM public.profiles pr WHERE pr.id = p_admin_id), 'waaiio_delivery_pickup_' || p_decision,
          'business', r.business_id,
          jsonb_build_object('admin_id', p_admin_id, 'location_id', r.id, 'version', r.version,
                             'geocode_distance_m', r.geocode_distance_m, 'reason', v_reason, 'override_reason', v_override));
  RETURN jsonb_build_object('id', r.id, 'status', CASE WHEN p_decision = 'approve' THEN 'approved' ELSE 'rejected' END);
END;
$$;

-- OL4/WD-F2: the shop turns its switch on (current terms accepted, a pickup location submitted) or off.
CREATE OR REPLACE FUNCTION private.wd_set_shop(p_business_id uuid, p_user_id uuid, p_enabled boolean,
  p_terms_version integer) RETURNS jsonb
LANGUAGE plpgsql SECURITY DEFINER SET search_path = '' AS $$
DECLARE v_terms integer;
BEGIN
  IF NOT private.wd_owner_ok(p_business_id, p_user_id) THEN RETURN jsonb_build_object('refused', 'not_owner'); END IF;
  PERFORM 1 FROM public.businesses WHERE id = p_business_id FOR UPDATE;
  IF p_enabled IS NOT TRUE THEN
    INSERT INTO public.waaiio_delivery_shop_settings (business_id, enabled, updated_by) VALUES (p_business_id, false, p_user_id)
    ON CONFLICT (business_id) DO UPDATE SET enabled = false, updated_by = p_user_id, updated_at = now();
    RETURN jsonb_build_object('enabled', false);
  END IF;
  IF COALESCE(private.wd_setting('waaiio_delivery_enabled') = 'true'::jsonb, false) IS NOT TRUE THEN
    RETURN jsonb_build_object('refused', 'platform_off');
  END IF;
  IF NOT private.dispatch_plan_ok(p_business_id) THEN RETURN jsonb_build_object('refused', 'plan'); END IF;
  v_terms := private.wd_latest_terms();
  IF v_terms IS NULL THEN RETURN jsonb_build_object('refused', 'no_terms'); END IF;
  IF p_terms_version IS DISTINCT FROM v_terms THEN RETURN jsonb_build_object('refused', 'terms_not_accepted'); END IF;
  IF NOT EXISTS (SELECT 1 FROM public.business_pickup_locations
                  WHERE business_id = p_business_id AND status IN ('approved', 'pending')) THEN
    RETURN jsonb_build_object('refused', 'pickup_required');
  END IF;
  INSERT INTO public.waaiio_delivery_shop_settings (business_id, enabled, terms_version, terms_accepted_by, terms_accepted_at, updated_by)
  VALUES (p_business_id, true, v_terms, p_user_id, now(), p_user_id)
  ON CONFLICT (business_id) DO UPDATE SET enabled = true, terms_version = v_terms, terms_accepted_by = p_user_id,
    terms_accepted_at = now(), updated_by = p_user_id, updated_at = now();
  RETURN jsonb_build_object('enabled', true, 'terms_version', v_terms);
END;
$$;

-- WD-F8: a new tariff version for a city, with step-up (bound to every field) and an audit row.
CREATE OR REPLACE FUNCTION private.wd_create_tariff(p_admin_id uuid, p_session_id text, p_city_id uuid, p jsonb,
  p_reason text, p_step_up_id uuid) RETURNS jsonb
LANGUAGE plpgsql SECURITY DEFINER SET search_path = '' AS $$
DECLARE
  v_reason text := btrim(COALESCE(p_reason, ''));
  v_base bigint; v_per_km bigint; v_min bigint; v_max bigint; v_max_km numeric; v_step bigint; v_bps integer;
  v_min_rider bigint; v_problem text; v_version integer; v_id uuid; v_ok text; v_prev_km numeric;
BEGIN
  IF NOT EXISTS (SELECT 1 FROM public.delivery_cities WHERE id = p_city_id) THEN RAISE EXCEPTION 'tariff_refused: city_not_found'; END IF;
  IF NOT private.wd_reason_ok(v_reason) THEN RAISE EXCEPTION 'tariff_refused: reason_required'; END IF;
  IF jsonb_typeof(p) <> 'object' THEN RAISE EXCEPTION 'tariff_refused: missing_value'; END IF;
  BEGIN
    v_base := (p ->> 'base_fee_minor')::bigint; v_per_km := (p ->> 'per_km_minor')::bigint;
    v_min := (p ->> 'minimum_fee_minor')::bigint; v_max := (p ->> 'maximum_fee_minor')::bigint;
    v_max_km := (p ->> 'max_distance_km')::numeric; v_step := (p ->> 'rounding_step_minor')::bigint;
    v_bps := (p ->> 'rider_share_bps')::integer; v_min_rider := (p ->> 'min_rider_pay_minor')::bigint;
  EXCEPTION WHEN others THEN RAISE EXCEPTION 'tariff_refused: missing_value';
  END;
  IF p ? 'owner_ok_ref' AND jsonb_typeof(p -> 'owner_ok_ref') NOT IN ('string', 'null') THEN
    RAISE EXCEPTION 'tariff_refused: missing_value';
  END IF;
  v_ok := NULLIF(btrim(COALESCE(p ->> 'owner_ok_ref', '')), '');
  v_problem := private.wd_tariff_problem(v_base, v_per_km, v_min, v_max, v_max_km, v_step, v_bps, v_min_rider);
  IF v_problem IS NOT NULL THEN RAISE EXCEPTION 'tariff_refused: %', v_problem; END IF;
  PERFORM 1 FROM public.delivery_cities WHERE id = p_city_id FOR UPDATE;
  -- OL5 (§10a): a longer maximum distance than the current version (or a city's first tariff) is a loosening and
  -- needs the Owner's recorded OK; a shorter or equal one is a tightening any tariff admin may make.
  SELECT t.max_distance_km INTO v_prev_km FROM public.delivery_tariffs t WHERE t.city_id = p_city_id
   ORDER BY t.version DESC LIMIT 1;
  IF (v_prev_km IS NULL OR v_max_km > v_prev_km) AND NOT private.wd_reason_ok(v_ok) THEN
    RAISE EXCEPTION 'tariff_refused: owner_ok_required';
  END IF;
  PERFORM private.consume_admin_step_up(p_step_up_id, p_admin_id, p_session_id, 'delivery_tariff_create', p_city_id::text,
    '{"base_fee_minor":' || v_base || ',"max_distance_km":' || to_json(v_max_km::text)::text
    || ',"maximum_fee_minor":' || COALESCE(v_max::text, 'null') || ',"min_rider_pay_minor":' || v_min_rider
    || ',"minimum_fee_minor":' || v_min || ',"owner_ok_ref":' || COALESCE(to_json(v_ok)::text, 'null')
    || ',"per_km_minor":' || v_per_km || ',"reason":' || to_json(v_reason)::text
    || ',"rider_share_bps":' || v_bps || ',"rounding_step_minor":' || v_step || '}');
  SELECT COALESCE(max(version), 0) + 1 INTO v_version FROM public.delivery_tariffs WHERE city_id = p_city_id;
  INSERT INTO public.delivery_tariffs (city_id, version, base_fee_minor, per_km_minor, minimum_fee_minor, maximum_fee_minor,
    max_distance_km, rounding_step_minor, rider_share_bps, min_rider_pay_minor, reason, owner_ok_ref, created_by, step_up_id)
  VALUES (p_city_id, v_version, v_base, v_per_km, v_min, v_max, v_max_km, v_step, v_bps, v_min_rider, v_reason,
    v_ok, p_admin_id, p_step_up_id)
  RETURNING id INTO v_id;
  INSERT INTO public.admin_audit_logs (actor_id, action, entity_type, entity_id, details)
  VALUES ((SELECT pr.id FROM public.profiles pr WHERE pr.id = p_admin_id), 'waaiio_delivery_tariff_create', 'delivery_city', p_city_id,
          jsonb_build_object('admin_id', p_admin_id, 'tariff_id', v_id, 'version', v_version,
                             'values', p - 'reason' - 'owner_ok_ref', 'owner_ok_ref', v_ok,
                             'reason', v_reason, 'step_up_id', p_step_up_id));
  RETURN jsonb_build_object('id', v_id, 'version', v_version);
END;
$$;

-- §10a: change one operational setting. Tighten = any admin with step-up; loosen / owner_only = also a recorded Owner OK.
CREATE OR REPLACE FUNCTION private.wd_set_setting(p_admin_id uuid, p_session_id text, p_key text, p_value jsonb,
  p_reason text, p_owner_ok_ref text, p_step_up_id uuid) RETURNS jsonb
LANGUAGE plpgsql SECURITY DEFINER SET search_path = '' AS $$
DECLARE
  s record; v_dir text; v_problem text;
  v_reason text := btrim(COALESCE(p_reason, '')); v_ok text := NULLIF(btrim(COALESCE(p_owner_ok_ref, '')), '');
  v_open numeric; v_close numeric; v_start numeric; v_max numeric;
BEGIN
  -- Lock every row (fixed order): the cross-field rules below read other keys.
  PERFORM 1 FROM public.delivery_operational_settings ORDER BY key FOR UPDATE;
  SELECT * INTO s FROM public.delivery_operational_settings WHERE key = p_key;
  IF NOT FOUND THEN RAISE EXCEPTION 'setting_refused: unknown_key'; END IF;
  v_problem := private.wd_setting_problem(p_key, p_value);
  IF v_problem IS NOT NULL THEN RAISE EXCEPTION 'setting_refused: %', v_problem; END IF;
  IF NOT private.wd_reason_ok(v_reason) THEN RAISE EXCEPTION 'setting_refused: reason_required'; END IF;
  v_dir := private.wd_setting_direction(s.rule, s.value, p_value);
  IF v_dir = 'unchanged' THEN RAISE EXCEPTION 'setting_refused: unchanged'; END IF;
  IF v_dir IN ('loosen', 'owner_only') AND NOT private.wd_reason_ok(v_ok) THEN
    RAISE EXCEPTION 'setting_refused: owner_ok_required';
  END IF;
  -- Cross-field rules.
  v_open := CASE WHEN p_key = 'desk_open_minute' THEN (p_value #>> '{}')::numeric ELSE (private.wd_setting('desk_open_minute') #>> '{}')::numeric END;
  v_close := CASE WHEN p_key = 'desk_close_minute' THEN (p_value #>> '{}')::numeric ELSE (private.wd_setting('desk_close_minute') #>> '{}')::numeric END;
  IF v_open >= v_close THEN RAISE EXCEPTION 'setting_refused: desk_hours_order'; END IF;
  v_start := CASE WHEN p_key = 'offer_radius_start_km' THEN (p_value #>> '{}')::numeric ELSE (private.wd_setting('offer_radius_start_km') #>> '{}')::numeric END;
  v_max := CASE WHEN p_key = 'offer_radius_max_km' THEN (p_value #>> '{}')::numeric ELSE (private.wd_setting('offer_radius_max_km') #>> '{}')::numeric END;
  IF v_start > v_max THEN RAISE EXCEPTION 'setting_refused: radius_order'; END IF;

  PERFORM private.consume_admin_step_up(p_step_up_id, p_admin_id, p_session_id, 'delivery_setting_change', p_key,
    '{"owner_ok_ref":' || COALESCE(to_json(v_ok)::text, 'null') || ',"reason":' || to_json(v_reason)::text
    || ',"value":' || (p_value)::text || '}');
  UPDATE public.delivery_operational_settings SET value = p_value, updated_by = p_admin_id, updated_at = now() WHERE key = p_key;
  INSERT INTO public.delivery_operational_setting_changes (setting_key, target, old_value, new_value, direction,
    owner_ok_ref, reason, admin_id, step_up_id)
  VALUES (p_key, 'setting', s.value, p_value, v_dir, v_ok, v_reason, p_admin_id, p_step_up_id);
  INSERT INTO public.admin_audit_logs (actor_id, action, entity_type, entity_id, details)
  VALUES ((SELECT pr.id FROM public.profiles pr WHERE pr.id = p_admin_id), 'waaiio_delivery_setting_change', 'delivery_setting', NULL,
          jsonb_build_object('admin_id', p_admin_id, 'key', p_key, 'old_value', s.value, 'new_value', p_value,
                             'direction', v_dir, 'owner_ok_ref', v_ok, 'reason', v_reason, 'step_up_id', p_step_up_id));
  RETURN jsonb_build_object('key', p_key, 'value', p_value, 'direction', v_dir);
END;
$$;

-- OL1: a city's service area and active flag. Any wider area, moved centre or new active city = loosen (Owner OK).
CREATE OR REPLACE FUNCTION private.wd_set_city_area(p_admin_id uuid, p_session_id text, p_city_id uuid,
  p_centre_lat numeric, p_centre_lng numeric, p_radius_km numeric, p_active boolean, p_reason text,
  p_owner_ok_ref text, p_step_up_id uuid) RETURNS jsonb
LANGUAGE plpgsql SECURITY DEFINER SET search_path = '' AS $$
DECLARE
  c record; v_dir text;
  v_reason text := btrim(COALESCE(p_reason, '')); v_ok text := NULLIF(btrim(COALESCE(p_owner_ok_ref, '')), '');
  v_lat numeric := round(p_centre_lat, 7); v_lng numeric := round(p_centre_lng, 7); v_radius numeric := p_radius_km;
  v_old jsonb; v_new jsonb;
BEGIN
  SELECT * INTO c FROM public.delivery_cities WHERE id = p_city_id FOR UPDATE;
  IF NOT FOUND THEN RAISE EXCEPTION 'city_refused: not_found'; END IF;
  IF p_active IS NULL OR v_lat IS NULL OR v_lng IS NULL OR v_radius IS NULL OR v_lat NOT BETWEEN -90 AND 90
     OR v_lng NOT BETWEEN -180 AND 180 OR v_radius <= 0 OR v_radius > 100 OR v_radius * 10 <> trunc(v_radius * 10) THEN
    RAISE EXCEPTION 'city_refused: invalid_area';
  END IF;
  IF NOT private.wd_reason_ok(v_reason) THEN RAISE EXCEPTION 'city_refused: reason_required'; END IF;
  v_old := jsonb_build_object('centre_lat', c.centre_lat, 'centre_lng', c.centre_lng, 'radius_km', c.radius_km, 'active', c.active);
  v_new := jsonb_build_object('centre_lat', v_lat, 'centre_lng', v_lng, 'radius_km', v_radius, 'active', p_active);
  v_dir := CASE
    WHEN v_old = v_new THEN 'unchanged'
    WHEN (p_active AND NOT c.active) OR c.radius_km IS NULL OR v_radius > c.radius_km
         OR v_lat IS DISTINCT FROM c.centre_lat OR v_lng IS DISTINCT FROM c.centre_lng THEN 'loosen'
    ELSE 'tighten' END;
  IF v_dir = 'unchanged' THEN RAISE EXCEPTION 'city_refused: unchanged'; END IF;
  IF v_dir = 'loosen' AND NOT private.wd_reason_ok(v_ok) THEN RAISE EXCEPTION 'city_refused: owner_ok_required'; END IF;
  PERFORM private.consume_admin_step_up(p_step_up_id, p_admin_id, p_session_id, 'delivery_setting_change', p_city_id::text,
    '{"active":' || p_active::text || ',"centre_lat":' || to_json(v_lat::text)::text || ',"centre_lng":' || to_json(v_lng::text)::text
    || ',"owner_ok_ref":' || COALESCE(to_json(v_ok)::text, 'null') || ',"radius_km":' || to_json(v_radius::text)::text
    || ',"reason":' || to_json(v_reason)::text || '}');
  UPDATE public.delivery_cities SET centre_lat = v_lat, centre_lng = v_lng, radius_km = v_radius, active = p_active,
         updated_by = p_admin_id, updated_at = now()
   WHERE id = p_city_id;
  INSERT INTO public.delivery_operational_setting_changes (setting_key, target, old_value, new_value, direction,
    owner_ok_ref, reason, admin_id, step_up_id)
  VALUES ('city_area', p_city_id::text, v_old, v_new, v_dir, v_ok, v_reason, p_admin_id, p_step_up_id);
  INSERT INTO public.admin_audit_logs (actor_id, action, entity_type, entity_id, details)
  VALUES ((SELECT pr.id FROM public.profiles pr WHERE pr.id = p_admin_id), 'waaiio_delivery_city_area', 'delivery_city', p_city_id,
          jsonb_build_object('admin_id', p_admin_id, 'old', v_old, 'new', v_new, 'direction', v_dir,
                             'owner_ok_ref', v_ok, 'reason', v_reason, 'step_up_id', p_step_up_id));
  RETURN jsonb_build_object('city_id', p_city_id, 'direction', v_dir);
END;
$$;

-- OL4: publish a new version of the shop terms (always with a recorded Owner OK).
CREATE OR REPLACE FUNCTION private.wd_publish_terms(p_admin_id uuid, p_session_id text, p_body text, p_items text[],
  p_owner_ok_ref text, p_step_up_id uuid) RETURNS jsonb
LANGUAGE plpgsql SECURITY DEFINER SET search_path = '' AS $$
DECLARE v_body text := btrim(COALESCE(p_body, '')); v_ok text := btrim(COALESCE(p_owner_ok_ref, ''));
  v_items text[]; v_version integer;
BEGIN
  SELECT array_agg(btrim(i) ORDER BY ord) INTO v_items FROM unnest(p_items) WITH ORDINALITY AS u(i, ord)
   WHERE btrim(COALESCE(i, '')) <> '';
  IF length(v_body) NOT BETWEEN 50 AND 20000 THEN RAISE EXCEPTION 'terms_refused: body_length'; END IF;
  IF v_items IS NULL OR cardinality(v_items) > 100 OR EXISTS (SELECT 1 FROM unnest(v_items) i WHERE length(i) > 200) THEN
    RAISE EXCEPTION 'terms_refused: prohibited_items_required';
  END IF;
  IF NOT private.wd_reason_ok(v_ok) THEN RAISE EXCEPTION 'terms_refused: owner_ok_required'; END IF;
  PERFORM private.consume_admin_step_up(p_step_up_id, p_admin_id, p_session_id, 'delivery_setting_change', 'shop_terms',
    '{"body":' || to_json(v_body)::text
    || ',"owner_ok_ref":' || to_json(v_ok)::text || ',"prohibited_items":' || to_json(v_items)::text || '}');
  LOCK TABLE public.delivery_shop_terms IN SHARE ROW EXCLUSIVE MODE;
  v_version := COALESCE(private.wd_latest_terms(), 0) + 1;
  INSERT INTO public.delivery_shop_terms (version, body, prohibited_items, owner_ok_ref, published_by, step_up_id)
  VALUES (v_version, v_body, v_items, v_ok, p_admin_id, p_step_up_id);
  INSERT INTO public.admin_audit_logs (actor_id, action, entity_type, entity_id, details)
  VALUES ((SELECT pr.id FROM public.profiles pr WHERE pr.id = p_admin_id), 'waaiio_delivery_terms_publish', 'delivery_terms', NULL,
          jsonb_build_object('admin_id', p_admin_id, 'version', v_version, 'prohibited_items', to_jsonb(v_items),
                             'owner_ok_ref', v_ok, 'step_up_id', p_step_up_id));
  RETURN jsonb_build_object('version', v_version);
END;
$$;

-- OL2: name (or clear) the on-call admin for a city and city-local day. The named person must be a platform admin.
CREATE OR REPLACE FUNCTION private.wd_set_on_call(p_admin_id uuid, p_city_id uuid, p_day date, p_on_call uuid)
RETURNS jsonb
LANGUAGE plpgsql SECURITY DEFINER SET search_path = '' AS $$
DECLARE v_tz text; v_today date;
BEGIN
  SELECT timezone INTO v_tz FROM public.delivery_cities WHERE id = p_city_id;
  IF NOT FOUND OR p_admin_id IS NULL OR p_day IS NULL THEN RAISE EXCEPTION 'on_call_refused: invalid_request'; END IF;
  v_today := (now() AT TIME ZONE v_tz)::date;
  IF p_day < v_today OR p_day > v_today + 60 THEN RAISE EXCEPTION 'on_call_refused: day_out_of_range'; END IF;
  IF p_on_call IS NULL THEN
    DELETE FROM public.delivery_on_call_admins WHERE city_id = p_city_id AND day = p_day;
  ELSE
    IF NOT EXISTS (SELECT 1 FROM auth.users u WHERE u.id = p_on_call
                     AND u.raw_app_meta_data ->> 'role' IN ('admin', 'operations', 'support', 'finance')) THEN
      RAISE EXCEPTION 'on_call_refused: not_an_admin';
    END IF;
    INSERT INTO public.delivery_on_call_admins (city_id, day, admin_user_id, set_by)
    VALUES (p_city_id, p_day, p_on_call, p_admin_id)
    ON CONFLICT (city_id, day) DO UPDATE SET admin_user_id = EXCLUDED.admin_user_id, set_by = EXCLUDED.set_by, set_at = now();
  END IF;
  INSERT INTO public.admin_audit_logs (actor_id, action, entity_type, entity_id, details)
  VALUES ((SELECT pr.id FROM public.profiles pr WHERE pr.id = p_admin_id), 'waaiio_delivery_on_call', 'delivery_city', p_city_id,
          jsonb_build_object('admin_id', p_admin_id, 'day', p_day, 'on_call_admin_id', p_on_call));
  RETURN jsonb_build_object('city_id', p_city_id, 'day', p_day, 'on_call_admin_id', p_on_call);
END;
$$;

-- Everything a quote needs for one shop at one moment (admin calculator now; checkout from PR-2).
-- Reads ONLY the approved pickup location, never businesses.latitude/longitude (AT-4).
CREATE OR REPLACE FUNCTION private.wd_quote_context(p_business_id uuid, p_at timestamptz) RETURNS jsonb
LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path = '' AS $$
DECLARE l record; c record; t record; v_local timestamp; v_minute integer; v_blockers text[] := '{}';
BEGIN
  SELECT * INTO l FROM public.business_pickup_locations WHERE business_id = p_business_id AND status = 'approved';
  IF NOT FOUND THEN RETURN jsonb_build_object('refused', 'no_approved_pickup'); END IF;
  SELECT * INTO c FROM public.delivery_cities WHERE id = l.city_id;
  SELECT * INTO t FROM public.delivery_tariffs WHERE city_id = c.id AND active_from <= p_at ORDER BY version DESC LIMIT 1;
  IF t.id IS NULL THEN RETURN jsonb_build_object('refused', 'no_tariff'); END IF;
  IF COALESCE(private.wd_setting('waaiio_delivery_enabled') = 'true'::jsonb, false) IS NOT TRUE THEN v_blockers := pg_catalog.array_append(v_blockers, 'platform_off'); END IF;
  IF NOT c.active THEN v_blockers := pg_catalog.array_append(v_blockers, 'city_inactive'); END IF;
  IF NOT private.dispatch_plan_ok(p_business_id) THEN v_blockers := pg_catalog.array_append(v_blockers, 'plan'); END IF;
  IF NOT COALESCE((SELECT s.enabled FROM public.waaiio_delivery_shop_settings s WHERE s.business_id = p_business_id), false) THEN
    v_blockers := pg_catalog.array_append(v_blockers, 'shop_off');
  END IF;
  IF (SELECT s.terms_version FROM public.waaiio_delivery_shop_settings s WHERE s.business_id = p_business_id)
     IS DISTINCT FROM private.wd_latest_terms() THEN
    v_blockers := pg_catalog.array_append(v_blockers, 'terms_outdated');
  END IF;
  IF c.radius_km IS NULL
     OR private.wd_distance_m(c.centre_lat, c.centre_lng, l.lat, l.lng) > c.radius_km * 1000 THEN
    v_blockers := pg_catalog.array_append(v_blockers, 'pickup_outside_area');
  END IF;
  v_local := p_at AT TIME ZONE c.timezone;
  v_minute := extract(hour FROM v_local)::integer * 60 + extract(minute FROM v_local)::integer;
  IF v_minute < (private.wd_setting('desk_open_minute') #>> '{}')::integer
     OR v_minute >= (private.wd_setting('desk_close_minute') #>> '{}')::integer THEN
    v_blockers := pg_catalog.array_append(v_blockers, 'outside_desk_hours');
  END IF;
  IF NOT EXISTS (SELECT 1 FROM public.delivery_on_call_admins o WHERE o.city_id = c.id AND o.day = v_local::date) THEN
    v_blockers := pg_catalog.array_append(v_blockers, 'no_on_call_admin');
  END IF;
  RETURN jsonb_build_object(
    'pickup', jsonb_build_object('id', l.id, 'version', l.version, 'lat', l.lat, 'lng', l.lng,
                                 'formatted_address', l.formatted_address),
    'city', jsonb_build_object('id', c.id, 'name', c.name, 'country_code', c.country_code, 'currency', c.currency,
                               'centre_lat', c.centre_lat, 'centre_lng', c.centre_lng, 'radius_km', c.radius_km),
    'tariff', jsonb_build_object('id', t.id, 'version', t.version, 'base_fee_minor', t.base_fee_minor,
      'per_km_minor', t.per_km_minor, 'minimum_fee_minor', t.minimum_fee_minor, 'maximum_fee_minor', t.maximum_fee_minor,
      'max_distance_km', t.max_distance_km, 'rounding_step_minor', t.rounding_step_minor,
      'rider_share_bps', t.rider_share_bps, 'min_rider_pay_minor', t.min_rider_pay_minor),
    'max_goods_value_minor', private.wd_setting('max_goods_value_minor'),
    'blockers', to_jsonb(v_blockers));
END;
$$;

-- WD-S8 (b) geocode cache: read deletes an expired row; write keeps at most 30 days.
CREATE OR REPLACE FUNCTION private.wd_geocode_cache_get(p_key_hash text) RETURNS jsonb
LANGUAGE plpgsql SECURITY DEFINER SET search_path = '' AS $$
DECLARE r record;
BEGIN
  DELETE FROM public.maps_geocode_cache WHERE key_hash = p_key_hash AND expires_at <= now();
  SELECT * INTO r FROM public.maps_geocode_cache WHERE key_hash = p_key_hash;
  IF NOT FOUND THEN RETURN NULL; END IF;
  RETURN jsonb_build_object('lat', r.lat, 'lng', r.lng, 'formatted_address', r.formatted_address,
                            'country_code', r.country_code, 'place_id', r.place_id);
END;
$$;

CREATE OR REPLACE FUNCTION private.wd_geocode_cache_put(p_key_hash text, p_lat numeric, p_lng numeric,
  p_formatted text, p_country text, p_place_id text) RETURNS void
LANGUAGE plpgsql SECURITY DEFINER SET search_path = '' AS $$
BEGIN
  INSERT INTO public.maps_geocode_cache (key_hash, lat, lng, formatted_address, country_code, place_id, provider, expires_at)
  VALUES (p_key_hash, round(p_lat, 7), round(p_lng, 7), left(p_formatted, 500), upper(p_country), p_place_id, 'google',
          now() + interval '30 days')
  ON CONFLICT (key_hash) DO UPDATE SET lat = EXCLUDED.lat, lng = EXCLUDED.lng, formatted_address = EXCLUDED.formatted_address,
    country_code = EXCLUDED.country_code, place_id = EXCLUDED.place_id, created_at = now(), expires_at = EXCLUDED.expires_at;
  -- Housekeeping: drop a bounded batch of expired rows.
  DELETE FROM public.maps_geocode_cache WHERE key_hash IN (
    SELECT key_hash FROM public.maps_geocode_cache WHERE expires_at <= now() LIMIT 200);
END;
$$;

-- ════════════════════════════════════════════════════════════════════════════
-- ACL for functions, and the svc_ wrappers (service_role only)
-- ════════════════════════════════════════════════════════════════════════════
REVOKE ALL ON FUNCTION private.wd_append_only(), private.wd_distance_m(numeric, numeric, numeric, numeric),
  private.wd_rider_pay(bigint, integer, bigint), private.wd_tariff_fee(bigint, bigint, bigint, bigint, bigint, integer),
  private.wd_tariff_problem(bigint, bigint, bigint, bigint, numeric, bigint, integer, bigint), private.wd_reason_ok(text),
  private.wd_pickup_guard(), private.wd_setting_problem(text, jsonb), private.wd_setting_direction(text, jsonb, jsonb),
  private.wd_setting(text), private.wd_city_for_point(numeric, numeric, text), private.wd_latest_terms(),
  private.wd_owner_ok(uuid, uuid)
  FROM PUBLIC, anon, authenticated, service_role;

REVOKE ALL ON FUNCTION private.wd_shop_state(uuid, uuid),
  private.wd_submit_pickup(uuid, uuid, text, text, numeric, numeric, text, text, numeric, numeric, text, boolean),
  private.wd_decide_pickup(uuid, uuid, text, text, text), private.wd_set_shop(uuid, uuid, boolean, integer),
  private.wd_create_tariff(uuid, text, uuid, jsonb, text, uuid),
  private.wd_set_setting(uuid, text, text, jsonb, text, text, uuid),
  private.wd_set_city_area(uuid, text, uuid, numeric, numeric, numeric, boolean, text, text, uuid),
  private.wd_publish_terms(uuid, text, text, text[], text, uuid), private.wd_set_on_call(uuid, uuid, date, uuid),
  private.wd_quote_context(uuid, timestamptz), private.wd_geocode_cache_get(text),
  private.wd_geocode_cache_put(text, numeric, numeric, text, text, text)
  FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION private.wd_shop_state(uuid, uuid),
  private.wd_submit_pickup(uuid, uuid, text, text, numeric, numeric, text, text, numeric, numeric, text, boolean),
  private.wd_decide_pickup(uuid, uuid, text, text, text), private.wd_set_shop(uuid, uuid, boolean, integer),
  private.wd_create_tariff(uuid, text, uuid, jsonb, text, uuid),
  private.wd_set_setting(uuid, text, text, jsonb, text, text, uuid),
  private.wd_set_city_area(uuid, text, uuid, numeric, numeric, numeric, boolean, text, text, uuid),
  private.wd_publish_terms(uuid, text, text, text[], text, uuid), private.wd_set_on_call(uuid, uuid, date, uuid),
  private.wd_quote_context(uuid, timestamptz), private.wd_geocode_cache_get(text),
  private.wd_geocode_cache_put(text, numeric, numeric, text, text, text)
  TO service_role;

CREATE OR REPLACE FUNCTION public.svc_wd_shop_state(p_business_id uuid, p_user_id uuid)
 RETURNS jsonb LANGUAGE sql SECURITY INVOKER SET search_path TO 'public', 'pg_temp'
AS $function$ SELECT private.wd_shop_state(p_business_id, p_user_id) $function$;
CREATE OR REPLACE FUNCTION public.svc_wd_submit_pickup(p_business_id uuid, p_user_id uuid, p_place_id text,
  p_formatted text, p_lat numeric, p_lng numeric, p_notes text, p_phone text, p_geo_lat numeric, p_geo_lng numeric,
  p_geo_country text, p_request_review boolean)
 RETURNS jsonb LANGUAGE sql SECURITY INVOKER SET search_path TO 'public', 'pg_temp'
AS $function$ SELECT private.wd_submit_pickup(p_business_id, p_user_id, p_place_id, p_formatted, p_lat, p_lng, p_notes, p_phone, p_geo_lat, p_geo_lng, p_geo_country, p_request_review) $function$;
CREATE OR REPLACE FUNCTION public.svc_wd_decide_pickup(p_admin_id uuid, p_location_id uuid, p_decision text,
  p_reason text, p_override_reason text)
 RETURNS jsonb LANGUAGE sql SECURITY INVOKER SET search_path TO 'public', 'pg_temp'
AS $function$ SELECT private.wd_decide_pickup(p_admin_id, p_location_id, p_decision, p_reason, p_override_reason) $function$;
CREATE OR REPLACE FUNCTION public.svc_wd_set_shop(p_business_id uuid, p_user_id uuid, p_enabled boolean, p_terms_version integer)
 RETURNS jsonb LANGUAGE sql SECURITY INVOKER SET search_path TO 'public', 'pg_temp'
AS $function$ SELECT private.wd_set_shop(p_business_id, p_user_id, p_enabled, p_terms_version) $function$;
CREATE OR REPLACE FUNCTION public.svc_wd_create_tariff(p_admin_id uuid, p_session_id text, p_city_id uuid, p_values jsonb,
  p_reason text, p_step_up_id uuid)
 RETURNS jsonb LANGUAGE sql SECURITY INVOKER SET search_path TO 'public', 'pg_temp'
AS $function$ SELECT private.wd_create_tariff(p_admin_id, p_session_id, p_city_id, p_values, p_reason, p_step_up_id) $function$;
CREATE OR REPLACE FUNCTION public.svc_wd_set_setting(p_admin_id uuid, p_session_id text, p_key text, p_value jsonb,
  p_reason text, p_owner_ok_ref text, p_step_up_id uuid)
 RETURNS jsonb LANGUAGE sql SECURITY INVOKER SET search_path TO 'public', 'pg_temp'
AS $function$ SELECT private.wd_set_setting(p_admin_id, p_session_id, p_key, p_value, p_reason, p_owner_ok_ref, p_step_up_id) $function$;
CREATE OR REPLACE FUNCTION public.svc_wd_set_city_area(p_admin_id uuid, p_session_id text, p_city_id uuid,
  p_centre_lat numeric, p_centre_lng numeric, p_radius_km numeric, p_active boolean, p_reason text,
  p_owner_ok_ref text, p_step_up_id uuid)
 RETURNS jsonb LANGUAGE sql SECURITY INVOKER SET search_path TO 'public', 'pg_temp'
AS $function$ SELECT private.wd_set_city_area(p_admin_id, p_session_id, p_city_id, p_centre_lat, p_centre_lng, p_radius_km, p_active, p_reason, p_owner_ok_ref, p_step_up_id) $function$;
CREATE OR REPLACE FUNCTION public.svc_wd_publish_terms(p_admin_id uuid, p_session_id text, p_body text, p_items text[],
  p_owner_ok_ref text, p_step_up_id uuid)
 RETURNS jsonb LANGUAGE sql SECURITY INVOKER SET search_path TO 'public', 'pg_temp'
AS $function$ SELECT private.wd_publish_terms(p_admin_id, p_session_id, p_body, p_items, p_owner_ok_ref, p_step_up_id) $function$;
CREATE OR REPLACE FUNCTION public.svc_wd_set_on_call(p_admin_id uuid, p_city_id uuid, p_day date, p_on_call uuid)
 RETURNS jsonb LANGUAGE sql SECURITY INVOKER SET search_path TO 'public', 'pg_temp'
AS $function$ SELECT private.wd_set_on_call(p_admin_id, p_city_id, p_day, p_on_call) $function$;
CREATE OR REPLACE FUNCTION public.svc_wd_quote_context(p_business_id uuid, p_at timestamptz)
 RETURNS jsonb LANGUAGE sql SECURITY INVOKER SET search_path TO 'public', 'pg_temp'
AS $function$ SELECT private.wd_quote_context(p_business_id, p_at) $function$;
CREATE OR REPLACE FUNCTION public.svc_wd_geocode_cache_get(p_key_hash text)
 RETURNS jsonb LANGUAGE sql SECURITY INVOKER SET search_path TO 'public', 'pg_temp'
AS $function$ SELECT private.wd_geocode_cache_get(p_key_hash) $function$;
CREATE OR REPLACE FUNCTION public.svc_wd_geocode_cache_put(p_key_hash text, p_lat numeric, p_lng numeric,
  p_formatted text, p_country text, p_place_id text)
 RETURNS void LANGUAGE sql SECURITY INVOKER SET search_path TO 'public', 'pg_temp'
AS $function$ SELECT private.wd_geocode_cache_put(p_key_hash, p_lat, p_lng, p_formatted, p_country, p_place_id) $function$;

REVOKE ALL ON FUNCTION public.svc_wd_shop_state(uuid, uuid),
  public.svc_wd_submit_pickup(uuid, uuid, text, text, numeric, numeric, text, text, numeric, numeric, text, boolean),
  public.svc_wd_decide_pickup(uuid, uuid, text, text, text), public.svc_wd_set_shop(uuid, uuid, boolean, integer),
  public.svc_wd_create_tariff(uuid, text, uuid, jsonb, text, uuid),
  public.svc_wd_set_setting(uuid, text, text, jsonb, text, text, uuid),
  public.svc_wd_set_city_area(uuid, text, uuid, numeric, numeric, numeric, boolean, text, text, uuid),
  public.svc_wd_publish_terms(uuid, text, text, text[], text, uuid), public.svc_wd_set_on_call(uuid, uuid, date, uuid),
  public.svc_wd_quote_context(uuid, timestamptz), public.svc_wd_geocode_cache_get(text),
  public.svc_wd_geocode_cache_put(text, numeric, numeric, text, text, text)
  FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.svc_wd_shop_state(uuid, uuid),
  public.svc_wd_submit_pickup(uuid, uuid, text, text, numeric, numeric, text, text, numeric, numeric, text, boolean),
  public.svc_wd_decide_pickup(uuid, uuid, text, text, text), public.svc_wd_set_shop(uuid, uuid, boolean, integer),
  public.svc_wd_create_tariff(uuid, text, uuid, jsonb, text, uuid),
  public.svc_wd_set_setting(uuid, text, text, jsonb, text, text, uuid),
  public.svc_wd_set_city_area(uuid, text, uuid, numeric, numeric, numeric, boolean, text, text, uuid),
  public.svc_wd_publish_terms(uuid, text, text, text[], text, uuid), public.svc_wd_set_on_call(uuid, uuid, date, uuid),
  public.svc_wd_quote_context(uuid, timestamptz), public.svc_wd_geocode_cache_get(text),
  public.svc_wd_geocode_cache_put(text, numeric, numeric, text, text, text)
  TO service_role;

-- ════════════════════════════════════════════════════════════════════════════
-- Verification
-- ════════════════════════════════════════════════════════════════════════════
DO $m603_verify$
DECLARE r record; t text;
BEGIN
  FOR r IN SELECT p.oid::regprocedure AS sig, p.prosecdef, p.proconfig FROM pg_proc p
            WHERE p.pronamespace = 'private'::regnamespace
              AND p.proname IN ('wd_shop_state', 'wd_submit_pickup', 'wd_decide_pickup', 'wd_set_shop', 'wd_create_tariff',
                                'wd_set_setting', 'wd_set_city_area', 'wd_publish_terms', 'wd_set_on_call',
                                'wd_quote_context', 'wd_geocode_cache_get', 'wd_geocode_cache_put') LOOP
    IF NOT r.prosecdef OR r.proconfig IS DISTINCT FROM ARRAY['search_path=""'] THEN
      RAISE EXCEPTION 'M603: % must be SECURITY DEFINER with search_path ''''', r.sig;
    END IF;
    IF has_function_privilege('anon', r.sig, 'EXECUTE') OR has_function_privilege('authenticated', r.sig, 'EXECUTE')
       OR NOT has_function_privilege('service_role', r.sig, 'EXECUTE') THEN
      RAISE EXCEPTION 'M603: wrong EXECUTE grants on %', r.sig;
    END IF;
  END LOOP;
  FOR r IN SELECT p.oid::regprocedure AS sig, p.prosecdef FROM pg_proc p
            WHERE p.pronamespace = 'private'::regnamespace
              AND p.proname IN ('wd_append_only', 'wd_distance_m', 'wd_rider_pay', 'wd_tariff_fee', 'wd_tariff_problem',
                                'wd_reason_ok', 'wd_pickup_guard', 'wd_setting_problem', 'wd_setting_direction',
                                'wd_setting', 'wd_city_for_point', 'wd_latest_terms', 'wd_owner_ok') LOOP
    IF r.prosecdef OR has_function_privilege('anon', r.sig, 'EXECUTE') OR has_function_privilege('authenticated', r.sig, 'EXECUTE')
       OR has_function_privilege('service_role', r.sig, 'EXECUTE') THEN
      RAISE EXCEPTION 'M603: helper % must be INVOKER with no app-role EXECUTE', r.sig;
    END IF;
  END LOOP;
  FOREACH t IN ARRAY ARRAY['delivery_cities', 'delivery_tariffs', 'business_pickup_locations', 'delivery_operational_settings',
                           'delivery_operational_setting_changes', 'delivery_shop_terms', 'waaiio_delivery_shop_settings',
                           'delivery_on_call_admins', 'maps_geocode_cache'] LOOP
    IF NOT (SELECT relrowsecurity FROM pg_class WHERE oid = ('public.' || t)::regclass) THEN RAISE EXCEPTION 'M603: RLS off on %', t; END IF;
    IF has_table_privilege('anon', 'public.' || t, 'SELECT,INSERT,UPDATE,DELETE,TRUNCATE')
       OR has_table_privilege('authenticated', 'public.' || t, 'INSERT,UPDATE,DELETE,TRUNCATE')
       OR has_table_privilege('service_role', 'public.' || t, 'INSERT,UPDATE,DELETE,TRUNCATE') THEN
      RAISE EXCEPTION 'M603: an app role can write %', t;
    END IF;
  END LOOP;
  IF has_table_privilege('authenticated', 'public.business_pickup_locations', 'SELECT') THEN
    RAISE EXCEPTION 'M603: authenticated must read business_pickup_locations by column only';
  END IF;
  FOREACH t IN ARRAY ARRAY['approved_by', 'decided_by', 'reason', 'override_reason', 'server_geocode_lat', 'server_geocode_lng',
                           'geocode_distance_m', 'confirmed_by', 'city_id'] LOOP
    IF has_column_privilege('authenticated', 'public.business_pickup_locations', t, 'SELECT') THEN
      RAISE EXCEPTION 'M603: authenticated can read business_pickup_locations.%', t;
    END IF;
  END LOOP;
  IF (SELECT value FROM public.delivery_operational_settings WHERE key = 'waaiio_delivery_enabled') IS DISTINCT FROM 'false'::jsonb
     AND NOT EXISTS (SELECT 1 FROM public.delivery_operational_setting_changes WHERE setting_key = 'waaiio_delivery_enabled') THEN
    RAISE EXCEPTION 'M603: waaiio_delivery_enabled must ship false';
  END IF;
END $m603_verify$;

COMMIT;
