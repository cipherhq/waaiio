-- Revert consumers of dva_sale_visible before this rollback. Refuse if any DVA
-- administration, step-up or receipt history exists.
BEGIN;
SET LOCAL lock_timeout='5s';
LOCK TABLE private.dva_rollout_657,private.dva_test_authority_664 IN SHARE ROW EXCLUSIVE MODE;
LOCK TABLE public.virtual_account_transfers IN SHARE ROW EXCLUSIVE MODE;
DO $guard$
BEGIN
 IF EXISTS(SELECT 1 FROM private.dva_rollout_657 WHERE singleton AND enabled)
  OR EXISTS(SELECT 1 FROM private.dva_test_authority_664 WHERE singleton AND configured_at IS NOT NULL)
  OR EXISTS(SELECT 1 FROM public.virtual_account_transfers)
  OR EXISTS(SELECT 1 FROM public.payments WHERE metadata->'dva'='true'::jsonb)
  OR EXISTS(SELECT 1 FROM public.admin_step_up_authorizations WHERE action_type IN ('titan_dva_test_configure','titan_dva_shop_enrollment','titan_dva_test_rollout','titan_dva_refund_reserve'))
 THEN RAISE EXCEPTION 'M664 rollback requires inactive unused DVA administration'; END IF;
 IF md5((SELECT pg_get_constraintdef(oid) FROM pg_constraint WHERE conrelid='public.admin_step_up_authorizations'::regclass AND conname='admin_step_up_authorizations_action_type_check')) IS DISTINCT FROM '141257e3122e7d2b004f2981fe089602' THEN RAISE EXCEPTION 'M664 step-up constraint drift'; END IF;
END; $guard$;
DO $report_restore_before$
BEGIN
 IF md5(pg_get_functiondef('private.admin_platform_money(timestamp with time zone,timestamp with time zone,text,text,integer)'::regprocedure)) IS DISTINCT FROM '853e60f9d2ce236b2566a1e0d0d2b316' OR (SELECT proacl::text FROM pg_proc WHERE oid='private.admin_platform_money(timestamp with time zone,timestamp with time zone,text,text,integer)'::regprocedure) IS DISTINCT FROM '{postgres=X/postgres,service_role=X/postgres}' THEN RAISE EXCEPTION 'M664 report authority drift'; END IF;
 IF md5(pg_get_functiondef('private.admin_finance_money(timestamp with time zone,timestamp with time zone,text,uuid,text)'::regprocedure)) IS DISTINCT FROM '81e42ea031a9a522e8475384e155ed41' OR (SELECT proacl::text FROM pg_proc WHERE oid='private.admin_finance_money(timestamp with time zone,timestamp with time zone,text,uuid,text)'::regprocedure) IS DISTINCT FROM '{postgres=X/postgres,service_role=X/postgres}' THEN RAISE EXCEPTION 'M664 report authority drift'; END IF;
END; $report_restore_before$;
CREATE OR REPLACE FUNCTION private.admin_platform_money(p_from timestamp with time zone, p_to timestamp with time zone, p_tz text, p_bucket text DEFAULT NULL::text, p_top_shops integer DEFAULT 0)
 RETURNS jsonb
 LANGUAGE plpgsql
 STABLE SECURITY DEFINER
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
DO $report_restore_after$
BEGIN
 IF md5(pg_get_functiondef('private.admin_platform_money(timestamp with time zone,timestamp with time zone,text,text,integer)'::regprocedure)) IS DISTINCT FROM 'af553785ad8299a0fe72f3d0be9bec0d' OR (SELECT proacl::text FROM pg_proc WHERE oid='private.admin_platform_money(timestamp with time zone,timestamp with time zone,text,text,integer)'::regprocedure) IS DISTINCT FROM '{postgres=X/postgres,service_role=X/postgres}' THEN RAISE EXCEPTION 'M664 report authority drift'; END IF;
 IF md5(pg_get_functiondef('private.admin_finance_money(timestamp with time zone,timestamp with time zone,text,uuid,text)'::regprocedure)) IS DISTINCT FROM '1ab8996452367a747c309f0c198b0e7b' OR (SELECT proacl::text FROM pg_proc WHERE oid='private.admin_finance_money(timestamp with time zone,timestamp with time zone,text,uuid,text)'::regprocedure) IS DISTINCT FROM '{postgres=X/postgres,service_role=X/postgres}' THEN RAISE EXCEPTION 'M664 report authority drift'; END IF;
END; $report_restore_after$;

DROP FUNCTION public.svc_dva_checkout_hint(uuid,uuid,uuid,text);
DROP FUNCTION public.svc_dva_lookup_standard_refund(uuid);
DROP FUNCTION public.svc_dva_reserve_admin_refund(uuid,text,uuid,uuid,uuid,uuid,bigint,text,jsonb);
DROP FUNCTION public.svc_dva_reserve_owner_refund(uuid,uuid,uuid,bigint,uuid,text,jsonb);
DROP FUNCTION public.svc_dva_admin_set_rollout(uuid,text,uuid,boolean,bigint,text,text);
DROP FUNCTION public.svc_dva_admin_set_shop(uuid,text,uuid,uuid,boolean,text);
DROP FUNCTION public.svc_dva_admin_configure_test(uuid,text,uuid,uuid,bigint,text,text);
DROP FUNCTION public.svc_dva_admin_w30_list(uuid,text,uuid,bigint,integer);
DROP FUNCTION public.svc_dva_admin_status(uuid,text);
DROP FUNCTION private.dva_test_refund_admitted_664(uuid,uuid);
DROP FUNCTION private.dva_admin_audit_664(uuid,uuid,text,uuid,text,jsonb);
DROP FUNCTION private.dva_step_664(uuid,text,uuid,text,text,jsonb);
DROP FUNCTION private.dva_shop_eligible_664(uuid);
DROP FUNCTION private.dva_admin_session_664(uuid,text);
DROP FUNCTION private.dva_canonical_json_664(jsonb);
DROP TABLE private.dva_test_authority_664;
DROP TRIGGER dva_sale_visibility_664 ON public.payments;
DROP FUNCTION private.dva_sale_visibility_664();
ALTER TABLE public.payments DROP COLUMN dva_sale_visible;
ALTER TABLE public.admin_step_up_authorizations DROP CONSTRAINT admin_step_up_authorizations_action_type_check;
ALTER TABLE public.admin_step_up_authorizations ADD CONSTRAINT admin_step_up_authorizations_action_type_check CHECK ((action_type = ANY (ARRAY['payout_approve'::text, 'payout_reject'::text, 'payout_generate'::text, 'payout_confirm_settlement'::text, 'payout_force_settle'::text, 'provider_config'::text, 'team_grant'::text, 'team_revoke'::text, 'impersonate'::text, 'refund'::text, 'reseller_payout_approve'::text, 'reseller_payout_reject'::text, 'reseller_payout_mark_paid'::text, 'reseller_payout_generate'::text, 'commercial_config'::text, 'messaging_config'::text, 'messaging_suspension'::text, 'business_status'::text, 'channel_change_execute'::text, 'passkey_approve'::text, 'passkey_remove'::text, 'customer_suspension'::text, 'admin_broadcast'::text, 'subscription_admin_action'::text, 'signin_pause_clear'::text, 'mfa_factor_remove'::text, 'two_step_rollout'::text, 'payout_record_sent'::text, 'payout_cancel_unsent'::text, 'refund_record_outside'::text, 'refund_outside_close'::text, 'refund_debt_approve'::text, 'payout_release_withheld'::text, 'debt_writeoff_prepare'::text, 'debt_writeoff_approve'::text, 'refund_request_decide'::text, 'reply_topup'::text, 'reply_rate_set'::text, 'reply_rate_remove'::text, 'delivery_tariff_create'::text, 'delivery_setting_change'::text, 'delivery_rider_bank_approve'::text, 'delivery_rider_adjust'::text, 'delivery_rider_approve'::text, 'delivery_refund'::text, 'delivery_desk_action'::text, 'late_payment_hand_close'::text, 'late_payment_reclassify'::text, 'late_payment_custody_correct'::text])));
DO $restore$
BEGIN
 IF md5((SELECT pg_get_constraintdef(oid) FROM pg_constraint WHERE conrelid='public.admin_step_up_authorizations'::regclass AND conname='admin_step_up_authorizations_action_type_check')) IS DISTINCT FROM '224152030d0d674a054a648480ee02a8' THEN RAISE EXCEPTION 'M664 predecessor step-up constraint not restored'; END IF;
END; $restore$;
COMMIT;
