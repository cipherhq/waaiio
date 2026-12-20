-- Claim one monthly Ace setup attempt before making a provider request.
-- The authenticated routes resolve ownership and the trusted plan limit.
BEGIN;

CREATE FUNCTION public.consume_ace_setup_request(p_business_id uuid, p_monthly_limit integer)
RETURNS integer
LANGUAGE plpgsql
SECURITY INVOKER
SET search_path = ''
AS $$
DECLARE
  v_month text := pg_catalog.to_char(pg_catalog.now() AT TIME ZONE 'UTC', 'YYYY-MM');
  v_count integer;
BEGIN
  IF p_business_id IS NULL OR p_monthly_limit IS NULL OR p_monthly_limit NOT IN (3, 20, -1) THEN
    RAISE EXCEPTION 'Invalid Ace setup admission parameters' USING ERRCODE = '22023';
  END IF;

  INSERT INTO public.ai_usage AS usage (business_id, month_key, ace_setup_count)
  VALUES (p_business_id, v_month, 1)
  ON CONFLICT (business_id, month_key)
  DO UPDATE SET ace_setup_count = COALESCE(usage.ace_setup_count, 0) + 1,
                updated_at = pg_catalog.now()
  WHERE p_monthly_limit = -1 OR COALESCE(usage.ace_setup_count, 0) < p_monthly_limit
  RETURNING ace_setup_count INTO v_count;

  -- A NULL result means the monthly cap was reached. No other counters change.
  RETURN v_count;
END;
$$;

REVOKE ALL ON FUNCTION public.consume_ace_setup_request(uuid, integer) FROM PUBLIC, anon, authenticated, service_role;
GRANT EXECUTE ON FUNCTION public.consume_ace_setup_request(uuid, integer) TO service_role;

DO $$
BEGIN
  IF has_function_privilege('anon', 'public.consume_ace_setup_request(uuid,integer)', 'EXECUTE')
     OR has_function_privilege('authenticated', 'public.consume_ace_setup_request(uuid,integer)', 'EXECUTE')
     OR NOT has_function_privilege('service_role', 'public.consume_ace_setup_request(uuid,integer)', 'EXECUTE') THEN
    RAISE EXCEPTION 'M669: unexpected Ace quota admission grants';
  END IF;
END;
$$;

COMMIT;
