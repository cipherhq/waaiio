-- 594: one read-only sum of money for the admin Finance page and the Accounts
-- shop totals (SF-1, SF-2; Owner 2026-12-07 "I accept the recommendation":
-- Q1 A one shared function, Q2 A country filter = shops in that country,
-- Q3 A waived fees are not Waaiio fees).
--
-- For a window [p_from, p_to) (either NULL = open), optionally one shop
-- (p_business_id) or the shops of one country (p_country), it returns every
-- figure per the money's own currency. Amounts are integer cents.
--
-- Rules:
--   fees, reseller share, plans, customer payments
--                     exactly as M592 (private.admin_platform_money): fees are
--                     platform_fees with waived = false AND refunded_at IS NULL,
--                     fee_total as stored now; plans are subscription_payments
--                     success (already minor units); customer payments are
--                     payments success, amount - refund_amount. A parity test
--                     proves the same totals as M592 for the same window.
--   fees_direct / fees_gateway
--                     the same fee rows split by is_direct_transfer.
--   provider_fees     gateway_fee of fee rows not refunded (waived or not: the
--                     provider kept its fee either way).
--   gross, payments   payments success or refunded: amount, and how many.
--   refunded_on_payments
--                     refund_amount of the same payments.
--   refunds           refunds with status 'success', in their payment's currency.
--   payouts           business_payouts net_amount, in the payout's own currency:
--                     paid = 'paid'; outstanding = pending, approved, processing.
--   breakdowns        payments by status (all), payouts by status (all),
--                     payments success/refunded by gateway, by shop category and
--                     by shop country; months on the p_tz clock.
--   currency          trimmed and upper-cased; anything that is not three letters,
--                     or a fee or refund with no payment, is NULL ("currency not
--                     recorded"). Never the shop's country, never a default, never
--                     summed across currencies.
--   window            each row's created_at.
--
-- Objects (both new; M592 is not changed):
--   private.admin_finance_money(timestamptz, timestamptz, text, uuid, text)
--       STABLE, SECURITY DEFINER, search_path '', schema-qualified names, reads
--       only; EXECUTE for service_role only.
--   public.svc_admin_finance_money(same)
--       SECURITY INVOKER wrapper, search_path public, pg_temp (M571 svc_ pattern);
--       EXECUTE for service_role only.
-- No table, column, policy, grant on a table, trigger or data is changed.
-- Applies twice with the same result.

CREATE OR REPLACE FUNCTION private.admin_finance_money(
  p_from timestamptz,
  p_to timestamptz,
  p_tz text,
  p_business_id uuid DEFAULT NULL,
  p_country text DEFAULT NULL
)
 RETURNS jsonb
 LANGUAGE plpgsql
 STABLE
 SECURITY DEFINER
 SET search_path TO ''
AS $function$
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
           0::bigint AS gross, 0::bigint AS payments, 0::bigint AS refunded_on_payments, 0::bigint AS refunds
      FROM fee f
    UNION ALL
    SELECT pl.currency, pl.at, 0, 0, pl.amount, 0, 0, 0, 0, 0, 0, 0, 0 FROM plan pl
    UNION ALL
    SELECT p.currency, p.at, 0, 0, 0,
           CASE WHEN p.status = 'success' THEN p.amount - p.refund_amount ELSE 0 END,
           0, 0, 0,
           CASE WHEN p.status IN ('success', 'refunded') THEN p.amount ELSE 0 END,
           CASE WHEN p.status IN ('success', 'refunded') THEN 1 ELSE 0 END,
           CASE WHEN p.status IN ('success', 'refunded') THEN p.refund_amount ELSE 0 END,
           0
      FROM pay p
    UNION ALL
    SELECT r.currency, r.at, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, r.amount FROM refund r
  ),
  totals AS (
    SELECT l.currency,
           sum(l.fees)::bigint AS fees, sum(l.reseller_share)::bigint AS reseller_share,
           sum(l.plans)::bigint AS plans, sum(l.customer_payments)::bigint AS customer_payments,
           sum(l.fees_direct)::bigint AS fees_direct, sum(l.fees_gateway)::bigint AS fees_gateway,
           sum(l.provider_fees)::bigint AS provider_fees, sum(l.gross)::bigint AS gross,
           sum(l.payments)::bigint AS payments, sum(l.refunded_on_payments)::bigint AS refunded_on_payments,
           sum(l.refunds)::bigint AS refunds
      FROM lines l GROUP BY l.currency
  ),
  months AS (
    SELECT (pg_catalog.date_trunc('month', l.at AT TIME ZONE p_tz))::date AS month, l.currency,
           sum(l.payments)::bigint AS transactions, sum(l.gross)::bigint AS gross,
           sum(l.refunds)::bigint AS refunds, sum(l.fees)::bigint AS fees
      FROM lines l GROUP BY 1, 2
    HAVING sum(l.payments) <> 0 OR sum(l.gross) <> 0 OR sum(l.refunds) <> 0 OR sum(l.fees) <> 0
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
               WHERE p.status IN ('success', 'refunded') GROUP BY 1, 2) x), '[]'::jsonb)
  ) INTO v_result;
  RETURN v_result;
END
$function$;

CREATE OR REPLACE FUNCTION public.svc_admin_finance_money(
  p_from timestamptz,
  p_to timestamptz,
  p_tz text,
  p_business_id uuid DEFAULT NULL,
  p_country text DEFAULT NULL
)
 RETURNS jsonb LANGUAGE sql STABLE SECURITY INVOKER SET search_path TO 'public', 'pg_temp'
AS $function$ SELECT private.admin_finance_money(p_from, p_to, p_tz, p_business_id, p_country) $function$;

REVOKE ALL ON FUNCTION private.admin_finance_money(timestamptz, timestamptz, text, uuid, text) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION private.admin_finance_money(timestamptz, timestamptz, text, uuid, text) TO service_role;
REVOKE ALL ON FUNCTION public.svc_admin_finance_money(timestamptz, timestamptz, text, uuid, text) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.svc_admin_finance_money(timestamptz, timestamptz, text, uuid, text) TO service_role;

-- Verify the final state.
DO $m594_verify$
DECLARE
  v_body oid := 'private.admin_finance_money(timestamptz,timestamptz,text,uuid,text)'::regprocedure;
  v_svc oid := 'public.svc_admin_finance_money(timestamptz,timestamptz,text,uuid,text)'::regprocedure;
  v_bad text;
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_catalog.pg_proc p WHERE p.oid = v_body AND p.prosecdef AND p.provolatile = 's'
                  AND p.proconfig = ARRAY['search_path=""']) THEN
    RAISE EXCEPTION 'M594 verify: private.admin_finance_money must be STABLE, SECURITY DEFINER, search_path empty';
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_catalog.pg_proc p WHERE p.oid = v_svc AND NOT p.prosecdef AND p.provolatile = 's'
                  AND p.proconfig = ARRAY['search_path=public, pg_temp']) THEN
    RAISE EXCEPTION 'M594 verify: public.svc_admin_finance_money must be STABLE, SECURITY INVOKER, search_path public, pg_temp';
  END IF;
  -- Only service_role (besides the owner) may execute either function.
  SELECT string_agg(DISTINCT p.proname || ':' || coalesce(r.rolname, 'PUBLIC'), ' ') INTO v_bad
    FROM pg_catalog.pg_proc p
    CROSS JOIN LATERAL pg_catalog.aclexplode(coalesce(p.proacl, pg_catalog.acldefault('f', p.proowner))) a
    LEFT JOIN pg_catalog.pg_roles r ON r.oid = a.grantee
   WHERE p.oid IN (v_body, v_svc) AND a.privilege_type = 'EXECUTE' AND a.grantee <> p.proowner
     AND coalesce(r.rolname, 'PUBLIC') <> 'service_role';
  IF v_bad IS NOT NULL THEN
    RAISE EXCEPTION 'M594 verify: unexpected EXECUTE grants: %', v_bad;
  END IF;
  IF NOT pg_catalog.has_function_privilege('service_role', v_svc, 'EXECUTE')
     OR NOT pg_catalog.has_function_privilege('service_role', v_body, 'EXECUTE') THEN
    RAISE EXCEPTION 'M594 verify: service_role must execute both functions';
  END IF;
  RAISE NOTICE 'M594: admin finance money function in place';
END $m594_verify$;
