-- M710: cancel-refund for prepaid quarter/year subscriptions (F18/S12 slice 6).
--
-- Requirements: #1602 r4 (Owner B/F approved 2026-12-26). Builds the refund path
-- INERT — nothing is enabled; quarter/year purchase is still refused server-side
-- until the Owner's switch-on, so no row can be produced in production yet.
--
-- Owner rule (master doc Q14, 2026-12-23): when a shop cancels a prepaid 3-month
-- or yearly plan mid-term, refund the UNUSED WHOLE calendar months from signup at
-- the discounted monthly rate paid; the current partial month is fully used (no
-- partial-month refund). The cash refund is NOT automatic: cancelling opens a
-- refund REQUEST (no money moves); an admin approves it with a step-up check and
-- the money returns through the ORIGINAL provider against the ORIGINAL charge
-- (both custody routes). If the original charge is older than the provider's
-- 180-day refund window, there is no cash refund (plan runs to its paid end date).
--
-- This file, in one transaction:
--   §0  Pins + content-enumeration drift guard on the step-up action CHECK
--       (its final state is M688; Option A, coordinator 2026-12-26 — assert every
--       M688 action is present AND the action-literal count equals M688's, so
--       neither a silent drop nor an unexpected addition can pass; this is the
--       M588/M688 precedent for this constraint and is environment-independent).
--   §1  Extend the step-up action CHECK with 'subscription_cancel_refund'
--       (M688 list verbatim + the one new action; reuses the existing admin
--       step-up mechanism — no new step-up table).
--   §2  public.subscription_refunds: the refund record (F8 audit trail). A
--       dedicated table (coordinator-approved Option B 2026-12-26) so that
--       subscription_payments.action is UNTOUCHED and the plan-revenue reports
--       (M592/M594 sum subscription_payments WHERE status='success' with no
--       action filter) keep their exact meaning. RLS default-deny; a shop owner
--       reads only its own business's rows; service_role reads; rows are written
--       only by the §3 SECURITY DEFINER functions.
--   §3  subscription_private.open_subscription_cancel_refund_request (merchant
--       cancel time — opens the pending request, moves no money) and
--       subscription_private.complete_subscription_cancel_refund (admin step-up
--       time — records the provider refund outcome and reverses agent commission
--       in the same txn; F7 is a documented NO-OP for subscriptions today because
--       a subscription payment carries no platform_fees.reseller_commission row —
--       when the NG agent-pay piece lands, its reversal hooks here). The provider
--       HTTP refund itself stays in TS (the admin route), as the refund executor does.
--
-- Changes no existing function, grant, policy or row. Forward-only; safe to re-run.

BEGIN;

-- ════════════════════════════════════════════════════════════════════════════
-- §0. Pins + content-enumeration drift guard on the step-up action CHECK (M688).
-- ════════════════════════════════════════════════════════════════════════════
DO $pins$
DECLARE
  v_def text;
  v_act text;
  v_count int;
  v_expected text[] := ARRAY[
    'payout_approve','payout_reject','payout_generate','payout_confirm_settlement','payout_force_settle',
    'provider_config','team_grant','team_revoke','impersonate','refund',
    'reseller_payout_approve','reseller_payout_reject','reseller_payout_mark_paid','reseller_payout_generate',
    'commercial_config','messaging_config','messaging_suspension','business_status','channel_change_execute',
    'passkey_approve','passkey_remove','customer_suspension','admin_broadcast','subscription_admin_action',
    'signin_pause_clear','mfa_factor_remove','two_step_rollout','payout_record_sent','payout_cancel_unsent','refund_record_outside','refund_outside_close',
    'refund_debt_approve','payout_release_withheld','debt_writeoff_prepare','debt_writeoff_approve','refund_request_decide',
    'reply_topup','reply_rate_set','reply_rate_remove','delivery_tariff_create','delivery_setting_change','delivery_rider_bank_approve',
    'delivery_rider_adjust','delivery_rider_approve','delivery_refund','delivery_desk_action','late_payment_hand_close','late_payment_reclassify','late_payment_custody_correct',
    'titan_dva_test_configure','titan_dva_shop_enrollment','titan_dva_test_rollout','titan_dva_refund_reserve','titan_dva_test_authorize_held_recovery','titan_dva_test_reconcile_held','titan_dva_test_repair_confirmation',
    'genuine_group_member_invite','genuine_group_close','delivery_stop_clear','delivery_report_settings'
  ];
BEGIN
  SELECT pg_get_constraintdef(oid) INTO v_def
    FROM pg_constraint
   WHERE conrelid = 'public.admin_step_up_authorizations'::regclass
     AND conname = 'admin_step_up_authorizations_action_type_check';
  IF v_def IS NULL THEN
    RAISE EXCEPTION 'M710 needs M688: admin_step_up_authorizations_action_type_check is missing';
  END IF;
  -- Every M688 action must still be present (no silent drop by my re-ADD).
  FOREACH v_act IN ARRAY v_expected LOOP
    IF position(quote_literal(v_act) IN v_def) = 0 THEN
      RAISE EXCEPTION 'M710 drift: action % absent from the live step-up CHECK (expected the full M688 set)', v_act;
    END IF;
  END LOOP;
  -- And nothing unexpected has slipped in since M688 (literal count equals the M688 set).
  SELECT count(*) INTO v_count FROM regexp_matches(v_def, '''[a-z_]+''', 'g');
  IF v_count <> array_length(v_expected, 1) THEN
    RAISE EXCEPTION 'M710 drift: live step-up CHECK carries % action literals, expected % (the M688 set); reconcile before extending', v_count, array_length(v_expected, 1);
  END IF;
END
$pins$;

-- ════════════════════════════════════════════════════════════════════════════
-- §1. Step-up action CHECK: the M688 list verbatim + 'subscription_cancel_refund'.
-- ════════════════════════════════════════════════════════════════════════════
ALTER TABLE public.admin_step_up_authorizations
  DROP CONSTRAINT IF EXISTS admin_step_up_authorizations_action_type_check;
ALTER TABLE public.admin_step_up_authorizations
  ADD CONSTRAINT admin_step_up_authorizations_action_type_check
  CHECK (action_type IN (
    'payout_approve','payout_reject','payout_generate','payout_confirm_settlement','payout_force_settle',
    'provider_config','team_grant','team_revoke','impersonate','refund',
    'reseller_payout_approve','reseller_payout_reject','reseller_payout_mark_paid','reseller_payout_generate',
    'commercial_config','messaging_config','messaging_suspension','business_status','channel_change_execute',
    'passkey_approve','passkey_remove','customer_suspension','admin_broadcast','subscription_admin_action',
    'signin_pause_clear','mfa_factor_remove','two_step_rollout','payout_record_sent','payout_cancel_unsent','refund_record_outside','refund_outside_close',
    'refund_debt_approve','payout_release_withheld','debt_writeoff_prepare','debt_writeoff_approve','refund_request_decide',
    'reply_topup','reply_rate_set','reply_rate_remove','delivery_tariff_create','delivery_setting_change','delivery_rider_bank_approve',
    'delivery_rider_adjust','delivery_rider_approve','delivery_refund','delivery_desk_action','late_payment_hand_close','late_payment_reclassify','late_payment_custody_correct',
    'titan_dva_test_configure','titan_dva_shop_enrollment','titan_dva_test_rollout','titan_dva_refund_reserve','titan_dva_test_authorize_held_recovery','titan_dva_test_reconcile_held','titan_dva_test_repair_confirmation',
    'genuine_group_member_invite','genuine_group_close','delivery_stop_clear','delivery_report_settings',
    'subscription_cancel_refund'));

DO $verify_stepup$
DECLARE v_count int; v_def text;
BEGIN
  SELECT count(*), max(pg_get_constraintdef(oid)) INTO v_count, v_def
    FROM pg_constraint
   WHERE conrelid = 'public.admin_step_up_authorizations'::regclass AND contype = 'c'
     AND pg_get_constraintdef(oid) LIKE '%action_type%';
  IF v_count <> 1 THEN
    RAISE EXCEPTION 'M710 verify: expected exactly 1 action_type CHECK, found %', v_count;
  END IF;
  IF position(quote_literal('subscription_cancel_refund') IN v_def) = 0
     OR position(quote_literal('refund_request_decide') IN v_def) = 0
     OR position(quote_literal('delivery_report_settings') IN v_def) = 0 THEN
    RAISE EXCEPTION 'M710 verify: new or prior step-up action missing from %', v_def;
  END IF;
END
$verify_stepup$;

-- ════════════════════════════════════════════════════════════════════════════
-- §2. public.subscription_refunds — the refund record (F8 audit trail).
-- ════════════════════════════════════════════════════════════════════════════
CREATE TABLE IF NOT EXISTS public.subscription_refunds (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  operation_id uuid NOT NULL UNIQUE,                 -- idempotency key for the open step
  original_payment_id uuid NOT NULL REFERENCES public.subscription_payments(id) ON DELETE RESTRICT,
  business_id uuid NOT NULL REFERENCES public.businesses(id) ON DELETE RESTRICT,
  subscription_id uuid REFERENCES public.subscriptions(id) ON DELETE SET NULL,
  billing_interval text NOT NULL CHECK (billing_interval IN ('quarter', 'year')),   -- monthly is out of scope (paid month fully used)
  months_refunded integer NOT NULL CHECK (months_refunded >= 0),
  monthly_rate numeric(20,2) NOT NULL CHECK (monthly_rate >= 0),                     -- discounted monthly rate paid (major units)
  amount numeric(20,2) NOT NULL CHECK (amount >= 0),                                 -- months_refunded * monthly_rate (major units)
  currency text NOT NULL CHECK (currency ~ '^[A-Z]{3}$'),
  gateway text NOT NULL CHECK (btrim(gateway) <> ''),
  period_start timestamptz NOT NULL,
  period_end timestamptz NOT NULL,
  status text NOT NULL DEFAULT 'pending'
    CHECK (status IN ('pending', 'provider_pending', 'success', 'failed')),
  provider_refund_reference text,                    -- the provider's refund id (set on decide)
  provider_status text,                              -- the provider's reported status (set on decide)
  requested_by uuid,                                 -- the shop owner who cancelled (opened the request)
  decided_by uuid,                                   -- the admin who approved/executed
  step_up_id uuid,                                   -- the single-use step-up authorization consumed
  reseller_reversal_minor bigint NOT NULL DEFAULT 0, -- F7: agent-commission reversed (0 for subscriptions today — documented no-op)
  created_at timestamptz NOT NULL DEFAULT now(),
  decided_at timestamptz,
  CONSTRAINT subscription_refunds_amount_matches CHECK (amount = round(monthly_rate * months_refunded, 2)),
  CONSTRAINT subscription_refunds_decided_fields CHECK (
    (status IN ('success', 'failed')) = (decided_by IS NOT NULL AND decided_at IS NOT NULL AND step_up_id IS NOT NULL)
  )
);
-- At most one open or successful refund per original charge (idempotent; no double refund).
CREATE UNIQUE INDEX IF NOT EXISTS subscription_refunds_one_live_per_charge
  ON public.subscription_refunds (original_payment_id)
  WHERE status IN ('pending', 'provider_pending', 'success');
CREATE INDEX IF NOT EXISTS subscription_refunds_business
  ON public.subscription_refunds (business_id, created_at DESC);

ALTER TABLE public.subscription_refunds ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON TABLE public.subscription_refunds FROM PUBLIC, anon, authenticated, service_role;
GRANT SELECT ON TABLE public.subscription_refunds TO service_role;
-- The shop reads only its own business's refund rows (business_id partition key).
GRANT SELECT (id, original_payment_id, business_id, subscription_id, billing_interval,
  months_refunded, amount, currency, status, period_start, period_end, created_at, decided_at)
  ON TABLE public.subscription_refunds TO authenticated;
DROP POLICY IF EXISTS subscription_refunds_owner_read_710 ON public.subscription_refunds;
CREATE POLICY subscription_refunds_owner_read_710 ON public.subscription_refunds
  FOR SELECT TO authenticated
  USING (business_id IN (SELECT b.id FROM public.businesses b WHERE b.owner_id = (SELECT auth.uid())));

-- ════════════════════════════════════════════════════════════════════════════
-- §3. subscription_private RPCs (M505 template: definer, search_path='', idempotent).
-- ════════════════════════════════════════════════════════════════════════════
CREATE SCHEMA IF NOT EXISTS subscription_private;
REVOKE ALL ON SCHEMA subscription_private FROM PUBLIC, anon, authenticated, service_role;
GRANT USAGE ON SCHEMA subscription_private TO service_role;

-- 3a. Open the refund REQUEST at merchant-cancel time. Moves no money.
--     months_remaining = whole UNUSED calendar months from period_start (Q2: current
--     partial month fully used). refund amount = monthly_rate * months_remaining,
--     where monthly_rate is the discounted monthly rate the slice-5 pricing resolver
--     produced in TS (subscription_payments.amount is INTEGER major units, so it is
--     NOT derived by naive division here). 180-day provider window → no request (F6).
CREATE OR REPLACE FUNCTION subscription_private.open_subscription_cancel_refund_request(
  p_business_id uuid,
  p_actor_id uuid,
  p_operation_id uuid,
  p_original_payment_id uuid,
  p_monthly_rate numeric,
  p_now timestamptz DEFAULT clock_timestamp()
) RETURNS jsonb
LANGUAGE plpgsql SECURITY DEFINER SET search_path = ''
AS $$
DECLARE
  v_business public.businesses%ROWTYPE;
  v_charge public.subscription_payments%ROWTYPE;
  v_existing public.subscription_refunds%ROWTYPE;
  v_total_months int;
  v_elapsed_whole int;
  v_months_remaining int;
  v_amount numeric(20,2);
  v_id uuid;
BEGIN
  IF p_business_id IS NULL OR p_actor_id IS NULL OR p_operation_id IS NULL
     OR p_original_payment_id IS NULL OR p_monthly_rate IS NULL OR p_monthly_rate < 0 THEN
    RAISE EXCEPTION 'invalid_cancel_refund_request';
  END IF;

  -- Idempotent replay: same operation_id returns the existing outcome.
  SELECT * INTO v_existing FROM public.subscription_refunds WHERE operation_id = p_operation_id;
  IF FOUND THEN
    IF v_existing.business_id IS DISTINCT FROM p_business_id
       OR v_existing.original_payment_id IS DISTINCT FROM p_original_payment_id THEN
      RAISE EXCEPTION 'cancel_refund_operation_conflict';
    END IF;
    RETURN jsonb_build_object('opened', true, 'replayed', true, 'request_id', v_existing.id,
      'months_remaining', v_existing.months_refunded, 'amount', v_existing.amount, 'status', v_existing.status);
  END IF;

  -- Lock the business, then the original charge (subscription then business order mirrors M505).
  SELECT * INTO v_business FROM public.businesses WHERE id = p_business_id FOR UPDATE;
  IF NOT FOUND OR v_business.owner_id IS DISTINCT FROM p_actor_id THEN
    RAISE EXCEPTION 'cancel_refund_not_authorized';
  END IF;

  SELECT * INTO v_charge FROM public.subscription_payments WHERE id = p_original_payment_id FOR UPDATE;
  IF NOT FOUND
     OR v_charge.business_id IS DISTINCT FROM p_business_id
     OR v_charge.status IS DISTINCT FROM 'success'
     OR v_charge.action NOT IN ('upgrade', 'renewal')
     OR v_charge.billing_interval NOT IN ('quarter', 'year')
     OR v_charge.period_start IS NULL OR v_charge.period_end IS NULL THEN
    RAISE EXCEPTION 'cancel_refund_charge_ineligible';
  END IF;

  -- 180-day provider refund window on the original charge (F6): no cash refund past it.
  IF p_now > v_charge.created_at + interval '180 days' THEN
    RETURN jsonb_build_object('opened', false, 'no_cash_refund', true,
      'reason', 'provider_refund_window_closed', 'run_to_paid_end', true);
  END IF;

  -- Whole unused calendar months from signup (Q2). The current partial month is used.
  v_total_months := CASE v_charge.billing_interval WHEN 'year' THEN 12 WHEN 'quarter' THEN 3 ELSE 0 END;
  -- Complete month-anniversaries of period_start that p_now has passed.
  v_elapsed_whole := (extract(year from age(date_trunc('day', p_now), v_charge.period_start)) * 12
                      + extract(month from age(date_trunc('day', p_now), v_charge.period_start)))::int;
  -- used = elapsed whole months + the current partial month; remaining = total - used.
  v_months_remaining := greatest(v_total_months - (v_elapsed_whole + 1), 0);

  IF v_months_remaining <= 0 THEN
    RETURN jsonb_build_object('opened', false, 'no_cash_refund', true,
      'reason', 'no_whole_months_remaining', 'months_remaining', 0);
  END IF;

  v_amount := round(p_monthly_rate * v_months_remaining, 2);

  INSERT INTO public.subscription_refunds(
    operation_id, original_payment_id, business_id, subscription_id, billing_interval,
    months_refunded, monthly_rate, amount, currency, gateway, period_start, period_end,
    status, requested_by)
  VALUES(
    p_operation_id, v_charge.id, p_business_id, v_charge.subscription_id, v_charge.billing_interval,
    v_months_remaining, p_monthly_rate, v_amount, v_charge.currency, v_charge.gateway,
    v_charge.period_start, v_charge.period_end, 'pending', p_actor_id)
  RETURNING id INTO v_id;

  RETURN jsonb_build_object('opened', true, 'replayed', false, 'request_id', v_id,
    'months_remaining', v_months_remaining, 'amount', v_amount, 'status', 'pending');
END;
$$;
REVOKE ALL ON FUNCTION subscription_private.open_subscription_cancel_refund_request(uuid,uuid,uuid,uuid,numeric,timestamptz) FROM PUBLIC, anon, authenticated, service_role;
GRANT EXECUTE ON FUNCTION subscription_private.open_subscription_cancel_refund_request(uuid,uuid,uuid,uuid,numeric,timestamptz) TO service_role;

CREATE OR REPLACE FUNCTION public.open_subscription_cancel_refund_request(
  p_business_id uuid, p_actor_id uuid, p_operation_id uuid, p_original_payment_id uuid,
  p_monthly_rate numeric, p_now timestamptz DEFAULT clock_timestamp()
) RETURNS jsonb LANGUAGE sql SECURITY INVOKER SET search_path = '' AS $$
  SELECT subscription_private.open_subscription_cancel_refund_request(
    p_business_id, p_actor_id, p_operation_id, p_original_payment_id, p_monthly_rate, p_now);
$$;
REVOKE ALL ON FUNCTION public.open_subscription_cancel_refund_request(uuid,uuid,uuid,uuid,numeric,timestamptz) FROM PUBLIC, anon, authenticated, service_role;
GRANT EXECUTE ON FUNCTION public.open_subscription_cancel_refund_request(uuid,uuid,uuid,uuid,numeric,timestamptz) TO service_role;

-- 3b. Complete the refund at admin step-up time. The provider HTTP refund has
--     already run in TS; this records the outcome and reverses agent commission
--     in the same txn. F7: subscriptions carry no platform_fees.reseller_commission
--     today, so the reversal is a documented NO-OP (reseller_reversal_minor = 0).
--     When the NG agent-pay piece (releases monthly, master F18/F15) lands, its
--     reversal hooks in exactly here, inside this same transaction.
CREATE OR REPLACE FUNCTION subscription_private.complete_subscription_cancel_refund(
  p_request_id uuid,
  p_actor_id uuid,
  p_step_up_id uuid,
  p_provider_refund_reference text,
  p_provider_status text,
  p_succeeded boolean,
  p_now timestamptz DEFAULT clock_timestamp()
) RETURNS jsonb
LANGUAGE plpgsql SECURITY DEFINER SET search_path = ''
AS $$
DECLARE
  v_req public.subscription_refunds%ROWTYPE;
  v_new_status text;
BEGIN
  IF p_request_id IS NULL OR p_actor_id IS NULL OR p_step_up_id IS NULL OR p_succeeded IS NULL THEN
    RAISE EXCEPTION 'invalid_cancel_refund_completion';
  END IF;

  SELECT * INTO v_req FROM public.subscription_refunds WHERE id = p_request_id FOR UPDATE;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'cancel_refund_request_not_found';
  END IF;

  -- Idempotent replay: a terminal request returns its recorded outcome unchanged.
  IF v_req.status IN ('success', 'failed') THEN
    RETURN jsonb_build_object('completed', true, 'replayed', true,
      'request_id', v_req.id, 'status', v_req.status);
  END IF;

  v_new_status := CASE WHEN p_succeeded THEN 'success' ELSE 'failed' END;

  UPDATE public.subscription_refunds
     SET status = v_new_status,
         provider_refund_reference = p_provider_refund_reference,
         provider_status = p_provider_status,
         decided_by = p_actor_id,
         step_up_id = p_step_up_id,
         decided_at = p_now,
         -- F7 (documented no-op for subscriptions; see header): nothing to reverse today.
         reseller_reversal_minor = 0
   WHERE id = p_request_id
     AND status IN ('pending', 'provider_pending');

  RETURN jsonb_build_object('completed', true, 'replayed', false,
    'request_id', p_request_id, 'status', v_new_status);
END;
$$;
REVOKE ALL ON FUNCTION subscription_private.complete_subscription_cancel_refund(uuid,uuid,uuid,text,text,boolean,timestamptz) FROM PUBLIC, anon, authenticated, service_role;
GRANT EXECUTE ON FUNCTION subscription_private.complete_subscription_cancel_refund(uuid,uuid,uuid,text,text,boolean,timestamptz) TO service_role;

CREATE OR REPLACE FUNCTION public.complete_subscription_cancel_refund(
  p_request_id uuid, p_actor_id uuid, p_step_up_id uuid,
  p_provider_refund_reference text, p_provider_status text, p_succeeded boolean,
  p_now timestamptz DEFAULT clock_timestamp()
) RETURNS jsonb LANGUAGE sql SECURITY INVOKER SET search_path = '' AS $$
  SELECT subscription_private.complete_subscription_cancel_refund(
    p_request_id, p_actor_id, p_step_up_id, p_provider_refund_reference, p_provider_status, p_succeeded, p_now);
$$;
REVOKE ALL ON FUNCTION public.complete_subscription_cancel_refund(uuid,uuid,uuid,text,text,boolean,timestamptz) FROM PUBLIC, anon, authenticated, service_role;
GRANT EXECUTE ON FUNCTION public.complete_subscription_cancel_refund(uuid,uuid,uuid,text,text,boolean,timestamptz) TO service_role;

-- ── Function + schema contract verification (DB-001/DB-002, M505 precedent) ──
DO $contract$
DECLARE f oid; expected_definer boolean;
BEGIN
  FOR f, expected_definer IN
    SELECT 'public.open_subscription_cancel_refund_request(uuid,uuid,uuid,uuid,numeric,timestamptz)'::regprocedure::oid, false
    UNION ALL SELECT 'subscription_private.open_subscription_cancel_refund_request(uuid,uuid,uuid,uuid,numeric,timestamptz)'::regprocedure::oid, true
    UNION ALL SELECT 'public.complete_subscription_cancel_refund(uuid,uuid,uuid,text,text,boolean,timestamptz)'::regprocedure::oid, false
    UNION ALL SELECT 'subscription_private.complete_subscription_cancel_refund(uuid,uuid,uuid,text,text,boolean,timestamptz)'::regprocedure::oid, true
  LOOP
    IF NOT (SELECT prosecdef = expected_definer AND proconfig = ARRAY['search_path=""'] AND prorettype = 'jsonb'::regtype AND prokind = 'f' FROM pg_proc WHERE oid = f)
       OR has_function_privilege('anon', f, 'EXECUTE') OR has_function_privilege('authenticated', f, 'EXECUTE')
       OR NOT has_function_privilege('service_role', f, 'EXECUTE')
       OR has_function_privilege('service_role', f, 'EXECUTE WITH GRANT OPTION')
       OR EXISTS (SELECT 1 FROM pg_proc p, LATERAL aclexplode(p.proacl) acl WHERE p.oid = f AND acl.grantee = 0 AND acl.privilege_type = 'EXECUTE') THEN
      RAISE EXCEPTION 'M710 function contract failed for oid %', f;
    END IF;
  END LOOP;
  IF has_schema_privilege('anon', 'subscription_private', 'USAGE')
     OR has_schema_privilege('authenticated', 'subscription_private', 'USAGE')
     OR has_schema_privilege('service_role', 'subscription_private', 'CREATE') THEN
    RAISE EXCEPTION 'M710 private schema contract failed';
  END IF;
  -- subscription_refunds: RLS on, no anon/authenticated/service_role write, service_role read only.
  IF NOT (SELECT relrowsecurity FROM pg_class WHERE oid = 'public.subscription_refunds'::regclass) THEN
    RAISE EXCEPTION 'M710: RLS not enabled on subscription_refunds';
  END IF;
  IF has_table_privilege('anon', 'public.subscription_refunds', 'INSERT')
     OR has_table_privilege('authenticated', 'public.subscription_refunds', 'INSERT')
     OR has_table_privilege('service_role', 'public.subscription_refunds', 'INSERT')
     OR has_table_privilege('service_role', 'public.subscription_refunds', 'UPDATE')
     OR has_table_privilege('service_role', 'public.subscription_refunds', 'DELETE')
     OR has_table_privilege('anon', 'public.subscription_refunds', 'SELECT') THEN
    RAISE EXCEPTION 'M710: subscription_refunds grant contract failed';
  END IF;
END
$contract$;

COMMIT;
