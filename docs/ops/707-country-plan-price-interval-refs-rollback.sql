-- ════════════════════════════════════════════════════════════════════════════
-- Rollback for M707 (per-plan-AND-interval provider plan refs).
--
-- Reverses M707's single change: it restores `private.country_plan_price_block_problem` to its M691
-- body, dropping support for the `provider_plan_refs_by_interval` tier-entry field (tier-entry keys go
-- back to ('price','provider_plan_refs') and the per-interval validation block is removed). Attribute-
-- preserving (namespace, SECURITY INVOKER, search_path, owner, ACL asserted unchanged), mirroring the
-- M705 rollback style. M707 touched no config-snapshot writer and the sibling
-- `country_plan_price_problem` wrapper, so there is nothing else to reverse.
--
-- Safe pre-activation: M707 is inert — nothing writes a `provider_plan_refs_by_interval` value until a
-- later slice and an authorized config save. A validator runs only on save, never against stored rows,
-- so restoring the narrower M691 body rejects nothing that already exists; at the point this rollback
-- runs on the pre-M707 catalog no stored `country_plan_price` carries the field. (Once a later slice has
-- written per-interval codes into a live config, rolling this back would make the next save of that
-- value fail until the codes are removed — revisit this note when the field goes live.)
-- ════════════════════════════════════════════════════════════════════════════
BEGIN;

CREATE OR REPLACE FUNCTION pg_temp.m707_rewrite(p_sig text, p_def text) RETURNS void
LANGUAGE plpgsql AS $$
DECLARE v_oid oid; v_before record; v_after record;
BEGIN
  v_oid := p_sig::regprocedure;
  SELECT pronamespace, prosecdef, proconfig, proowner, proacl::text AS acl INTO v_before FROM pg_proc WHERE oid = v_oid;
  EXECUTE p_def;
  SELECT pronamespace, prosecdef, proconfig, proowner, proacl::text AS acl INTO v_after FROM pg_proc WHERE oid = v_oid;
  IF (v_after.pronamespace, v_after.prosecdef, v_after.proconfig, v_after.proowner, v_after.acl)
     IS DISTINCT FROM (v_before.pronamespace, v_before.prosecdef, v_before.proconfig, v_before.proowner, v_before.acl) THEN
    RAISE EXCEPTION 'M707 rollback: % lost an attribute', p_sig;
  END IF;
END $$;

-- Restore the M691 body of country_plan_price_block_problem (price + flat provider_plan_refs only).
SELECT pg_temp.m707_rewrite(
  'private.country_plan_price_block_problem(jsonb)',
$def$
CREATE OR REPLACE FUNCTION private.country_plan_price_block_problem(block jsonb) RETURNS text
LANGUAGE plpgsql IMMUTABLE SECURITY INVOKER SET search_path = '' AS $$
DECLARE k text; v jsonb; kk text; pk text; pv jsonb; n numeric;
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
      IF kk NOT IN ('price', 'provider_plan_refs') THEN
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
  END LOOP;
  RETURN NULL;
END;
$$;
$def$);

REVOKE ALL ON FUNCTION private.country_plan_price_block_problem(jsonb) FROM PUBLIC, anon, authenticated, service_role;

COMMIT;
