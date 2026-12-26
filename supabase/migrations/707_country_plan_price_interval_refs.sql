-- ════════════════════════════════════════════════════════════════════════════
-- M707 — per-plan-AND-interval provider plan refs (Nigeria pricing build, F18/S12 slice 3)
--
-- One job, inert on merge: let the `country_plan_price` commercial-config value carry a provider plan
-- code per (tier, interval), so a quarterly/annual checkout can pick the plan code that charges the
-- right amount on the right cadence. Paystack (and Stripe) take the charge amount AND the cadence from
-- the plan code, not from an `amount` field, so a quarterly charge needs its own quarterly plan code.
--
-- M691 gave each tier entry an optional flat `provider_plan_refs` ({ paystack?, stripe?, flutterwave? }).
-- That flat map is the MONTHLY code set (only month is sold today). This migration adds, on the same
-- tier entry, an optional `provider_plan_refs_by_interval`:
--   { month?|quarter?|year?: { paystack?, stripe?, flutterwave? } }
-- so each tier can hold a code per interval. Resolution (TypeScript `resolveProviderPlanRef`): the
-- per-interval code if present, else for 'month' fall back to the flat `provider_plan_refs`, else null.
-- Null means "no configured code for this interval" — the caller refuses the charge (the gate + the
-- interval-aware payment paths land in slice 4).
--
-- WHY THIS IS A VALIDATOR-ONLY MIGRATION (no config-writer rewrite):
-- `country_plan_price` is already in every config-snapshot writer's allowlist (M691), and each writer
-- passes the key's value through unchanged — `_save_commercial_config_impl` stores `p_value` whole
-- (validated only by `private.country_plan_price_problem`), and the snapshot writers copy the stored
-- value verbatim via `jsonb_object_agg(key, value)`. None narrows the value's shape, so a new nested
-- field rides along untouched. The ONLY shape gate on the value is
-- `private.country_plan_price_block_problem`, which today whitelists tier-entry keys to
-- ('price','provider_plan_refs') and would reject the new field. This migration extends THAT one
-- validator additively to also accept and validate `provider_plan_refs_by_interval`. Existing M691
-- values (price + flat refs only) still pass. No writer is touched, so this slice does not share the
-- in-place writer-rewrite anchor with M691/M692/M703/M705 — it cannot collide with their merge order.
--
-- ACTIVATION GATE: this migration changes NOTHING on merge. No `provider_plan_refs_by_interval` value
-- is written, so `resolveProviderPlanRef` returns null for every non-month interval and the existing
-- month-only refusals in subscribe/verify/webhooks and activate_paid_subscription stay in force and
-- reject every non-month interval. Quarterly/annual cannot be charged until all of F18/S12's slices
-- (interval acceptance, provider plan codes, webhooks, monthly credit, cancel refund, UI) are merged
-- and an authorized config save sets both the enabled intervals (M705) and the per-interval codes.
-- ════════════════════════════════════════════════════════════════════════════
BEGIN;
SET LOCAL lock_timeout = '5s';

-- ── Extend the per-tier block validator additively ───────────────────────────
-- Adds `provider_plan_refs_by_interval` to the allowed tier-entry keys and validates its shape:
-- an object keyed by interval ('month'|'quarter'|'year'), each value an object of provider → non-empty
-- string code (provider one of 'paystack'|'stripe'|'flutterwave'). Every pre-existing check is kept
-- verbatim, so values that passed under M691 still pass. The sibling `country_plan_price_problem`
-- (the { default?, by_country? } wrapper that delegates here) is unchanged.
CREATE OR REPLACE FUNCTION private.country_plan_price_block_problem(block jsonb) RETURNS text
LANGUAGE plpgsql IMMUTABLE SECURITY INVOKER SET search_path = '' AS $$
DECLARE k text; v jsonb; kk text; pk text; pv jsonb; n numeric; ik text; iv jsonb;
BEGIN
  IF jsonb_typeof(block) IS DISTINCT FROM 'object' THEN RETURN 'must be an object'; END IF;
  FOR k, v IN SELECT * FROM jsonb_each(block) LOOP
    IF k NOT IN ('free', 'growth', 'business') THEN
      RETURN format('tier "%s" must be one of free, growth, business', k);
    END IF;
    IF jsonb_typeof(v) IS DISTINCT FROM 'object' THEN
      RETURN format('tier "%s" must be an object with a price', k);
    END IF;
    FOR kk IN SELECT jsonb_object_keys(v) LOOP
      IF kk NOT IN ('price', 'provider_plan_refs', 'provider_plan_refs_by_interval') THEN
        RETURN format('tier "%s": unknown key "%s"', k, kk);
      END IF;
    END LOOP;
    IF jsonb_typeof(v -> 'price') IS DISTINCT FROM 'number' THEN
      RETURN format('tier "%s" price must be a number', k);
    END IF;
    n := (v ->> 'price')::numeric;
    IF n <= 0 THEN
      RETURN format('tier "%s" price must be greater than 0', k);
    END IF;
    IF v ? 'provider_plan_refs' THEN
      IF jsonb_typeof(v -> 'provider_plan_refs') IS DISTINCT FROM 'object' THEN
        RETURN format('tier "%s" provider_plan_refs must be an object', k);
      END IF;
      FOR pk, pv IN SELECT * FROM jsonb_each(v -> 'provider_plan_refs') LOOP
        IF pk NOT IN ('paystack', 'stripe', 'flutterwave') THEN
          RETURN format('tier "%s" provider_plan_refs: unknown provider "%s"', k, pk);
        END IF;
        IF jsonb_typeof(pv) IS DISTINCT FROM 'string' OR length(pv #>> '{}') = 0 THEN
          RETURN format('tier "%s" provider_plan_refs[%s] must be a non-empty string', k, pk);
        END IF;
      END LOOP;
    END IF;
    IF v ? 'provider_plan_refs_by_interval' THEN
      IF jsonb_typeof(v -> 'provider_plan_refs_by_interval') IS DISTINCT FROM 'object' THEN
        RETURN format('tier "%s" provider_plan_refs_by_interval must be an object', k);
      END IF;
      FOR ik, iv IN SELECT * FROM jsonb_each(v -> 'provider_plan_refs_by_interval') LOOP
        IF ik NOT IN ('month', 'quarter', 'year') THEN
          RETURN format('tier "%s" provider_plan_refs_by_interval: unknown interval "%s"', k, ik);
        END IF;
        IF jsonb_typeof(iv) IS DISTINCT FROM 'object' THEN
          RETURN format('tier "%s" provider_plan_refs_by_interval[%s] must be an object', k, ik);
        END IF;
        FOR pk, pv IN SELECT * FROM jsonb_each(iv) LOOP
          IF pk NOT IN ('paystack', 'stripe', 'flutterwave') THEN
            RETURN format('tier "%s" provider_plan_refs_by_interval[%s]: unknown provider "%s"', k, ik, pk);
          END IF;
          IF jsonb_typeof(pv) IS DISTINCT FROM 'string' OR length(pv #>> '{}') = 0 THEN
            RETURN format('tier "%s" provider_plan_refs_by_interval[%s][%s] must be a non-empty string', k, ik, pk);
          END IF;
        END LOOP;
      END LOOP;
    END IF;
  END LOOP;
  RETURN NULL;
END;
$$;

REVOKE ALL ON FUNCTION private.country_plan_price_block_problem(jsonb) FROM PUBLIC, anon, authenticated, service_role;

-- ── Guard: the rewrite kept the function's attributes and the new validation is additive ─────────────
DO $m707_guard$
DECLARE
  v_sec boolean;
  v_cfg text[];
  v_owner name;
BEGIN
  SELECT prosecdef, proconfig, pg_get_userbyid(proowner)
    INTO v_sec, v_cfg, v_owner
    FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace
   WHERE n.nspname = 'private' AND p.proname = 'country_plan_price_block_problem';

  IF v_sec IS DISTINCT FROM false THEN
    RAISE EXCEPTION 'M707: country_plan_price_block_problem must stay SECURITY INVOKER';
  END IF;
  IF v_cfg IS DISTINCT FROM ARRAY['search_path=""'] THEN
    RAISE EXCEPTION 'M707: country_plan_price_block_problem must keep search_path = '''' (got %)', v_cfg;
  END IF;
  IF v_owner IS DISTINCT FROM 'postgres' THEN
    RAISE EXCEPTION 'M707: country_plan_price_block_problem owner must stay postgres (got %)', v_owner;
  END IF;

  -- No untrusted role may execute the validator.
  IF has_function_privilege('anon', 'private.country_plan_price_block_problem(jsonb)', 'EXECUTE')
     OR has_function_privilege('authenticated', 'private.country_plan_price_block_problem(jsonb)', 'EXECUTE')
     OR has_function_privilege('service_role', 'private.country_plan_price_block_problem(jsonb)', 'EXECUTE') THEN
    RAISE EXCEPTION 'M707: country_plan_price_block_problem must not be executable by anon/authenticated/service_role';
  END IF;

  -- Additive: a legacy M691 value (price + flat refs only) still passes.
  IF private.country_plan_price_block_problem(
       '{"growth":{"price":18999,"provider_plan_refs":{"paystack":"PLN_month"}}}'::jsonb) IS NOT NULL THEN
    RAISE EXCEPTION 'M707: a legacy price + provider_plan_refs value must still pass';
  END IF;
  -- New: a per-interval value is accepted.
  IF private.country_plan_price_block_problem(
       '{"growth":{"price":18999,"provider_plan_refs_by_interval":{"quarter":{"paystack":"PLN_q"},"year":{"stripe":"price_y"}}}}'::jsonb) IS NOT NULL THEN
    RAISE EXCEPTION 'M707: a provider_plan_refs_by_interval value must be accepted';
  END IF;
  -- Rejections: unknown interval, and empty code.
  IF private.country_plan_price_block_problem(
       '{"growth":{"price":18999,"provider_plan_refs_by_interval":{"weekly":{"paystack":"PLN_w"}}}}'::jsonb) IS NULL THEN
    RAISE EXCEPTION 'M707: an unknown interval must be rejected';
  END IF;
  IF private.country_plan_price_block_problem(
       '{"growth":{"price":18999,"provider_plan_refs_by_interval":{"quarter":{"paystack":""}}}}'::jsonb) IS NULL THEN
    RAISE EXCEPTION 'M707: an empty per-interval code must be rejected';
  END IF;
END $m707_guard$;

COMMIT;
