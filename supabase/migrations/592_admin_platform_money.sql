-- 592: one read-only sum of Waaiio's money for the admin Dashboard
-- (admin Dashboard requirements r5, C1 (a), S6, S7, S17, S21; PR-2a-1).
--
-- For a window [p_from, p_to) it returns, per currency, Waaiio's fees, the
-- reseller share recorded on those fees, plan payments and customer payments;
-- optionally the same per bucket (day, week starting Monday, or month on the
-- p_tz clock), and the top shops per currency. Amounts are integer cents.
--
-- Rules (r5):
--   fees              platform_fees with waived = false AND refunded_at IS NULL,
--                     created_at in the window, fee_total as stored now (a part
--                     refund has already lowered it, M570). Every payment route.
--   reseller share    reseller_commission of the same fee rows, as recorded
--                     (refunds never lower it; basis "recorded before refunds").
--                     Shown for information; never subtracted.
--   plans             subscription_payments with status 'success', created_at in
--                     the window. amount is stored in the smallest unit (M171 and
--                     every writer), so it is already cents.
--   customer payments payments with status 'success', created_at in the window,
--                     amount - refund_amount.
--   currency          the payment's (or plan payment's) own currency, trimmed and
--                     upper-cased; anything that is not three letters, or a fee
--                     with no payment, is NULL ("currency not recorded"). Never
--                     the shop's country, never a default.
-- No role parameter and no donation filter: the money parts are for admin and
-- finance only, who see donations. Donation filtering for other roles stays in
-- the app (lib/admin-giving-scope.ts).
--
-- Objects (both new):
--   private.admin_platform_money(timestamptz, timestamptz, text, text, integer)
--       STABLE, SECURITY DEFINER, search_path '', schema-qualified names, reads
--       only; EXECUTE for service_role only.
--   public.svc_admin_platform_money(same)
--       SECURITY INVOKER wrapper, search_path public, pg_temp (M571 svc_ pattern);
--       EXECUTE for service_role only.
-- No table, column, policy, grant on a table, trigger or data is changed.
-- Applies twice with the same result.

CREATE OR REPLACE FUNCTION private.admin_platform_money(
  p_from timestamptz,
  p_to timestamptz,
  p_tz text,
  p_bucket text DEFAULT NULL,
  p_top_shops integer DEFAULT 0
)
 RETURNS jsonb
 LANGUAGE plpgsql
 STABLE
 SECURITY DEFINER
 SET search_path TO ''
AS $function$
-- M592: Dashboard money (read only). p_from NULL = from the start.
DECLARE
  v_result jsonb;
BEGIN
  IF p_to IS NULL OR (p_from IS NOT NULL AND p_from >= p_to) THEN
    RAISE EXCEPTION 'admin_platform_money: invalid window' USING ERRCODE = '22023';
  END IF;
  IF p_bucket IS NOT NULL AND p_bucket NOT IN ('day', 'week', 'month') THEN
    RAISE EXCEPTION 'admin_platform_money: invalid bucket' USING ERRCODE = '22023';
  END IF;
  IF p_top_shops IS NULL OR p_top_shops < 0 OR p_top_shops > 50 THEN
    RAISE EXCEPTION 'admin_platform_money: invalid top shops' USING ERRCODE = '22023';
  END IF;
  IF p_tz IS NULL OR NOT EXISTS (SELECT 1 FROM pg_catalog.pg_timezone_names z WHERE z.name = p_tz) THEN
    RAISE EXCEPTION 'admin_platform_money: invalid time zone' USING ERRCODE = '22023';
  END IF;

  WITH lines AS (
    SELECT f.business_id, f.created_at AS at,
           CASE WHEN pg_catalog.upper(pg_catalog.btrim(p.currency)) ~ '^[A-Z]{3}$'
                THEN pg_catalog.upper(pg_catalog.btrim(p.currency)) END AS currency,
           pg_catalog.round(f.fee_total * 100)::bigint AS fees,
           pg_catalog.round(COALESCE(f.reseller_commission, 0) * 100)::bigint AS reseller_share,
           0::bigint AS plans,
           0::bigint AS customer_payments
      FROM public.platform_fees f
      LEFT JOIN public.payments p ON p.id = f.payment_id
     WHERE f.waived = false AND f.refunded_at IS NULL
       AND (p_from IS NULL OR f.created_at >= p_from) AND f.created_at < p_to
    UNION ALL
    SELECT s.business_id, s.created_at,
           CASE WHEN pg_catalog.upper(pg_catalog.btrim(s.currency)) ~ '^[A-Z]{3}$'
                THEN pg_catalog.upper(pg_catalog.btrim(s.currency)) END,
           0, 0, s.amount::bigint, 0
      FROM public.subscription_payments s
     WHERE s.status = 'success'
       AND (p_from IS NULL OR s.created_at >= p_from) AND s.created_at < p_to
    UNION ALL
    SELECT p.business_id, p.created_at,
           CASE WHEN pg_catalog.upper(pg_catalog.btrim(p.currency)) ~ '^[A-Z]{3}$'
                THEN pg_catalog.upper(pg_catalog.btrim(p.currency)) END,
           0, 0, 0, pg_catalog.round((p.amount - COALESCE(p.refund_amount, 0)) * 100)::bigint
      FROM public.payments p
     WHERE p.status = 'success'
       AND (p_from IS NULL OR p.created_at >= p_from) AND p.created_at < p_to
  ),
  totals AS (
    SELECT l.currency, sum(l.fees)::bigint AS fees, sum(l.reseller_share)::bigint AS reseller_share,
           sum(l.plans)::bigint AS plans, sum(l.customer_payments)::bigint AS customer_payments
      FROM lines l GROUP BY l.currency
  ),
  buckets AS (
    SELECT (pg_catalog.date_trunc(p_bucket, l.at AT TIME ZONE p_tz))::date AS bucket, l.currency,
           sum(l.fees)::bigint AS fees, sum(l.reseller_share)::bigint AS reseller_share,
           sum(l.plans)::bigint AS plans, sum(l.customer_payments)::bigint AS customer_payments
      FROM lines l WHERE p_bucket IS NOT NULL GROUP BY 1, 2
  ),
  shops AS (
    SELECT l.business_id, l.currency,
           sum(l.fees)::bigint AS fees, sum(l.plans)::bigint AS plans,
           sum(l.customer_payments)::bigint AS customer_payments
      FROM lines l WHERE p_top_shops > 0 AND l.business_id IS NOT NULL GROUP BY 1, 2
  ),
  ranked AS (
    SELECT s.*, pg_catalog.row_number() OVER (PARTITION BY s.currency ORDER BY s.fees + s.plans DESC, s.business_id) AS rank
      FROM shops s WHERE s.fees + s.plans > 0
  )
  SELECT pg_catalog.jsonb_build_object(
    'currencies', COALESCE((SELECT pg_catalog.jsonb_agg(pg_catalog.jsonb_build_object(
        'currency', t.currency, 'fees', t.fees, 'reseller_share', t.reseller_share,
        'plans', t.plans, 'customer_payments', t.customer_payments) ORDER BY t.currency NULLS LAST) FROM totals t), '[]'::jsonb),
    'buckets', COALESCE((SELECT pg_catalog.jsonb_agg(pg_catalog.jsonb_build_object(
        'bucket', b.bucket, 'currency', b.currency, 'fees', b.fees, 'reseller_share', b.reseller_share,
        'plans', b.plans, 'customer_payments', b.customer_payments) ORDER BY b.bucket, b.currency NULLS LAST) FROM buckets b), '[]'::jsonb),
    'shops', COALESCE((SELECT pg_catalog.jsonb_agg(pg_catalog.jsonb_build_object(
        'business_id', r.business_id, 'name', biz.name, 'currency', r.currency, 'fees', r.fees,
        'plans', r.plans, 'customer_payments', r.customer_payments) ORDER BY r.currency NULLS LAST, r.rank)
        FROM ranked r LEFT JOIN public.businesses biz ON biz.id = r.business_id
       WHERE r.rank <= p_top_shops), '[]'::jsonb)
  ) INTO v_result;
  RETURN v_result;
END
$function$;

CREATE OR REPLACE FUNCTION public.svc_admin_platform_money(
  p_from timestamptz,
  p_to timestamptz,
  p_tz text,
  p_bucket text DEFAULT NULL,
  p_top_shops integer DEFAULT 0
)
 RETURNS jsonb LANGUAGE sql STABLE SECURITY INVOKER SET search_path TO 'public', 'pg_temp'
AS $function$ SELECT private.admin_platform_money(p_from, p_to, p_tz, p_bucket, p_top_shops) $function$;

REVOKE ALL ON FUNCTION private.admin_platform_money(timestamptz, timestamptz, text, text, integer) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION private.admin_platform_money(timestamptz, timestamptz, text, text, integer) TO service_role;
REVOKE ALL ON FUNCTION public.svc_admin_platform_money(timestamptz, timestamptz, text, text, integer) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.svc_admin_platform_money(timestamptz, timestamptz, text, text, integer) TO service_role;

-- Verify the final state.
DO $m592_verify$
DECLARE
  v_body oid := 'private.admin_platform_money(timestamptz,timestamptz,text,text,integer)'::regprocedure;
  v_svc oid := 'public.svc_admin_platform_money(timestamptz,timestamptz,text,text,integer)'::regprocedure;
  v_bad text;
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_catalog.pg_proc p WHERE p.oid = v_body AND p.prosecdef AND p.provolatile = 's'
                  AND p.proconfig = ARRAY['search_path=""']) THEN
    RAISE EXCEPTION 'M592 verify: private.admin_platform_money must be STABLE, SECURITY DEFINER, search_path empty';
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_catalog.pg_proc p WHERE p.oid = v_svc AND NOT p.prosecdef AND p.provolatile = 's'
                  AND p.proconfig = ARRAY['search_path=public, pg_temp']) THEN
    RAISE EXCEPTION 'M592 verify: public.svc_admin_platform_money must be STABLE, SECURITY INVOKER, search_path public, pg_temp';
  END IF;
  -- Only service_role (besides the owner) may execute either function.
  SELECT string_agg(DISTINCT p.proname || ':' || coalesce(r.rolname, 'PUBLIC'), ' ') INTO v_bad
    FROM pg_catalog.pg_proc p
    CROSS JOIN LATERAL pg_catalog.aclexplode(coalesce(p.proacl, pg_catalog.acldefault('f', p.proowner))) a
    LEFT JOIN pg_catalog.pg_roles r ON r.oid = a.grantee
   WHERE p.oid IN (v_body, v_svc) AND a.privilege_type = 'EXECUTE' AND a.grantee <> p.proowner
     AND coalesce(r.rolname, 'PUBLIC') <> 'service_role';
  IF v_bad IS NOT NULL THEN
    RAISE EXCEPTION 'M592 verify: unexpected EXECUTE grants: %', v_bad;
  END IF;
  IF NOT pg_catalog.has_function_privilege('service_role', v_svc, 'EXECUTE')
     OR NOT pg_catalog.has_function_privilege('service_role', v_body, 'EXECUTE') THEN
    RAISE EXCEPTION 'M592 verify: service_role must execute both functions';
  END IF;
  RAISE NOTICE 'M592: admin platform money function in place';
END $m592_verify$;
