-- ════════════════════════════════════════════════════════════════════════════
-- Migration 712: agent pay (F14/F15/S5) — fixed-naira two-band commission,
--                24-month clock, service-only agent tables, monthly accrual,
--                admin payout (step-up), refund reversal.
--
-- Requirements: issue #1614 r2 (derived from Owner-approved master r26 F14/F15/S5,
-- Q7/Q8/Q13/Q14). INERT until the Owner activates agent pay per country
-- (agent_commission_settings has NO row seeded here → every shop resolves to "off").
--
-- Reuse (S7): mirrors the reseller payout pattern — M311 mark_reseller_payout_paid
-- (FOR UPDATE + status CAS + available-balance), M207 reseller_payouts (period range,
-- status lifecycle), M575 numeric(20,2) cents — but agent data lives in its OWN
-- service-only tables with stricter isolation (agents get no login/read; M524
-- resellers read own record — not copied here). Commission is FIXED NAIRA per paying
-- shop per paid month (a setting), not a percentage, so no computeResellerCommission.
--
-- Money/figures: band amounts are COUNTRY SETTINGS stored in agent_commission_settings;
-- NO Nigeria figure is written in this migration (cost-leak rule). Tests use synthetic
-- amounts asserting the formula.
--
-- §0 Drift guard on the LIVE step-up action CHECK (owner = M710, not M672).
-- §1 Step-up CHECK extension: M710 list verbatim + 'agent_payout_mark_paid'.
-- §2 agent_private schema.
-- §3 Service-only tables: agents, business_agents, agent_commission_settings,
--    agent_commission_ledger, agent_payouts (RLS default-deny, service_role-only).
-- §4 accrue_agent_commission(as_of) — monthly accrual, idempotent.
-- §5 mark_agent_payout_paid(...) — CAS + step-up + transfer reference + balance.
-- §6 In-place rewrite of M710 subscription_private.complete_subscription_cancel_refund
--    to reverse agent commission for the refunded months (same txn; was a no-op).
-- §7 Contract verification (DB-001/DB-002/DB-003/DB-006).
-- ════════════════════════════════════════════════════════════════════════════

BEGIN;
SET LOCAL lock_timeout = '5s';

-- ════════════════════════════════════════════════════════════════════════════
-- §0. Content-enumeration drift guard on the step-up action CHECK.
--     LIVE owner is M710 (M672→M682→M688→M710 re-dropped/re-added it). Extend the
--     M710 list (the 58 M688 actions + 'subscription_cancel_refund' = 59 literals),
--     never M672's original, or we would silently drop refund/delivery/titan_dva/etc.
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
    'genuine_group_member_invite','genuine_group_close','delivery_stop_clear','delivery_report_settings',
    'subscription_cancel_refund'
  ];
BEGIN
  SELECT pg_catalog.pg_get_constraintdef(oid) INTO v_def
    FROM pg_catalog.pg_constraint
   WHERE conrelid = 'public.admin_step_up_authorizations'::pg_catalog.regclass
     AND conname = 'admin_step_up_authorizations_action_type_check';
  IF v_def IS NULL THEN
    RAISE EXCEPTION 'M712 needs M710: admin_step_up_authorizations_action_type_check is missing';
  END IF;
  -- Every M710 action must still be present (no silent drop by my re-ADD).
  FOREACH v_act IN ARRAY v_expected LOOP
    IF pg_catalog.strpos(v_def, pg_catalog.quote_literal(v_act)) = 0 THEN
      RAISE EXCEPTION 'M712 drift: action % absent from the live step-up CHECK (expected the full M710 set)', v_act;
    END IF;
  END LOOP;
  -- And nothing unexpected has slipped in since M710 (literal count equals the M710 set = 59).
  SELECT pg_catalog.count(*) INTO v_count FROM pg_catalog.regexp_matches(v_def, '''[a-z_]+''', 'g');
  IF v_count <> pg_catalog.array_length(v_expected, 1) THEN
    RAISE EXCEPTION 'M712 drift: live step-up CHECK carries % action literals, expected % (the M710 set); reconcile before extending', v_count, pg_catalog.array_length(v_expected, 1);
  END IF;
END
$pins$;

-- ════════════════════════════════════════════════════════════════════════════
-- §1. Step-up action CHECK: the M710 list verbatim + 'agent_payout_mark_paid'.
--     (Only ONE new action. The F8 refund reversal rides the existing
--      'subscription_cancel_refund' step-up — no new action for it.)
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
    'subscription_cancel_refund',
    'agent_payout_mark_paid'));

DO $verify_stepup$
DECLARE v_count int; v_def text;
BEGIN
  SELECT pg_catalog.count(*), pg_catalog.max(pg_catalog.pg_get_constraintdef(oid)) INTO v_count, v_def
    FROM pg_catalog.pg_constraint
   WHERE conrelid = 'public.admin_step_up_authorizations'::pg_catalog.regclass AND contype = 'c'
     AND pg_catalog.pg_get_constraintdef(oid) LIKE '%action_type%';
  IF v_count <> 1 THEN
    RAISE EXCEPTION 'M712 verify: expected exactly 1 action_type CHECK, found %', v_count;
  END IF;
  IF pg_catalog.strpos(v_def, pg_catalog.quote_literal('agent_payout_mark_paid')) = 0
     OR pg_catalog.strpos(v_def, pg_catalog.quote_literal('subscription_cancel_refund')) = 0
     OR pg_catalog.strpos(v_def, pg_catalog.quote_literal('refund_request_decide')) = 0 THEN
    RAISE EXCEPTION 'M712 verify: new or prior step-up action missing from %', v_def;
  END IF;
END
$verify_stepup$;

-- ════════════════════════════════════════════════════════════════════════════
-- §2. Private schema for the SECURITY DEFINER functions.
-- ════════════════════════════════════════════════════════════════════════════
CREATE SCHEMA IF NOT EXISTS agent_private;
REVOKE ALL ON SCHEMA agent_private FROM PUBLIC;
REVOKE USAGE ON SCHEMA agent_private FROM anon, authenticated;
-- service_role may USE (resolve) the schema to call its functions, but never CREATE in it.
GRANT USAGE ON SCHEMA agent_private TO service_role;
REVOKE CREATE ON SCHEMA agent_private FROM service_role;

-- ════════════════════════════════════════════════════════════════════════════
-- §3. Service-only tables (RLS default-deny; NO anon/authenticated access; agents
--     have no login so no row is ever owner-readable). service_role reads; writes
--     go only through the SECURITY DEFINER functions below.
-- ════════════════════════════════════════════════════════════════════════════

-- 3a. agents — the referral agents. No login, no portal.
CREATE TABLE IF NOT EXISTS public.agents (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  code text NOT NULL UNIQUE CHECK (btrim(code) <> ''),
  display_name text NOT NULL CHECK (btrim(display_name) <> ''),
  country_code text NOT NULL CHECK (country_code ~ '^[A-Z]{2}$'),
  active boolean NOT NULL DEFAULT true,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now()
);

-- 3b. business_agents — the shop↔agent link + the 24-month clock anchor.
--     One active link per business; history kept (old link active=false, keeps earnings).
CREATE TABLE IF NOT EXISTS public.business_agents (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  business_id uuid NOT NULL REFERENCES public.businesses(id) ON DELETE CASCADE,
  agent_id uuid NOT NULL REFERENCES public.agents(id) ON DELETE RESTRICT,
  active boolean NOT NULL DEFAULT true,
  -- The 24-month clock anchor: the business's first paid subscription. Set once; a
  -- later agent change does NOT reset it (F1). NULL until the first paid month.
  clock_anchor timestamptz,
  reason text NOT NULL CHECK (btrim(reason) <> ''),
  assigned_by uuid,
  assigned_at timestamptz NOT NULL DEFAULT now(),
  ended_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT now()
);
-- At most one active link per business.
CREATE UNIQUE INDEX IF NOT EXISTS business_agents_one_active
  ON public.business_agents (business_id) WHERE active;
CREATE INDEX IF NOT EXISTS business_agents_agent ON public.business_agents (agent_id) WHERE active;

-- 3c. agent_commission_settings — band amounts + switch + term, per country.
--     Default OFF: no row here means agent pay is inert for that country. The Owner
--     adds the NG row at activation (gated; NOT in this migration). No figure seeded.
CREATE TABLE IF NOT EXISTS public.agent_commission_settings (
  country_code text PRIMARY KEY CHECK (country_code ~ '^[A-Z]{2}$'),
  enabled boolean NOT NULL DEFAULT false,
  currency text NOT NULL CHECK (currency ~ '^[A-Z]{3}$'),
  term_months integer NOT NULL DEFAULT 24 CHECK (term_months > 0),
  band2_from_month integer NOT NULL DEFAULT 13 CHECK (band2_from_month > 1),
  band2_min_paying_shops integer NOT NULL DEFAULT 10 CHECK (band2_min_paying_shops >= 0),
  -- Fixed per-paid-shop-per-month amounts (minor units), by plan and band.
  pro_band1_minor bigint NOT NULL DEFAULT 0 CHECK (pro_band1_minor >= 0),
  pro_band2_minor bigint NOT NULL DEFAULT 0 CHECK (pro_band2_minor >= 0),
  premium_band1_minor bigint NOT NULL DEFAULT 0 CHECK (premium_band1_minor >= 0),
  premium_band2_minor bigint NOT NULL DEFAULT 0 CHECK (premium_band2_minor >= 0),
  updated_at timestamptz NOT NULL DEFAULT now()
);

-- 3d. agent_commission_ledger — one row per shop per paid month. Copies payment facts
--     (business_id, plan, amount) because subscription_payments is deleted with a
--     business (S5). Idempotent per (business_id, paid_month).
CREATE TABLE IF NOT EXISTS public.agent_commission_ledger (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  agent_id uuid NOT NULL REFERENCES public.agents(id) ON DELETE RESTRICT,
  business_id uuid NOT NULL,                       -- copied (no FK: survives business delete)
  subscription_payment_id uuid,                    -- copied provenance (no FK)
  plan text NOT NULL CHECK (plan IN ('growth', 'business')),   -- growth=Pro, business=Premium
  clock_month integer NOT NULL CHECK (clock_month BETWEEN 2 AND 1200),
  band smallint NOT NULL CHECK (band IN (1, 2)),
  paid_month date NOT NULL,                         -- first day of the accrued month (UTC)
  amount_minor bigint NOT NULL CHECK (amount_minor >= 0),
  currency text NOT NULL CHECK (currency ~ '^[A-Z]{3}$'),
  payout_id uuid,                                   -- set when gathered into a paid payout
  reversed boolean NOT NULL DEFAULT false,
  reversed_at timestamptz,
  reversal_refund_id uuid,                          -- the subscription_refunds row that reversed it
  accrued_at timestamptz NOT NULL DEFAULT now()
);
CREATE UNIQUE INDEX IF NOT EXISTS agent_commission_ledger_once
  ON public.agent_commission_ledger (business_id, paid_month);
CREATE INDEX IF NOT EXISTS agent_commission_ledger_agent
  ON public.agent_commission_ledger (agent_id, currency) WHERE NOT reversed AND payout_id IS NULL;
CREATE INDEX IF NOT EXISTS agent_commission_ledger_business
  ON public.agent_commission_ledger (business_id);

-- 3e. agent_payouts — admin payout batches, per agent per currency. Mirrors M207/M311.
CREATE TABLE IF NOT EXISTS public.agent_payouts (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  agent_id uuid NOT NULL REFERENCES public.agents(id) ON DELETE RESTRICT,
  currency text NOT NULL CHECK (currency ~ '^[A-Z]{3}$'),
  net_amount_minor bigint NOT NULL CHECK (net_amount_minor >= 0),
  status text NOT NULL DEFAULT 'approved' CHECK (status IN ('approved', 'paid', 'rejected')),
  transfer_reference text,                          -- required to mark paid (F9)
  step_up_id uuid,                                  -- the single-use step-up consumed
  decided_by uuid,
  created_at timestamptz NOT NULL DEFAULT now(),
  paid_at timestamptz,
  CONSTRAINT agent_payouts_paid_fields CHECK (
    (status = 'paid') = (transfer_reference IS NOT NULL AND btrim(transfer_reference) <> ''
                          AND step_up_id IS NOT NULL AND decided_by IS NOT NULL AND paid_at IS NOT NULL)
  )
);
CREATE INDEX IF NOT EXISTS agent_payouts_agent ON public.agent_payouts (agent_id, currency, status);

-- RLS: default-deny on every table; service_role SELECT only; writes via functions.
DO $rls$
DECLARE t text;
BEGIN
  FOREACH t IN ARRAY ARRAY['agents','business_agents','agent_commission_settings','agent_commission_ledger','agent_payouts'] LOOP
    EXECUTE pg_catalog.format('ALTER TABLE public.%I ENABLE ROW LEVEL SECURITY', t);
    EXECUTE pg_catalog.format('REVOKE ALL ON TABLE public.%I FROM PUBLIC, anon, authenticated, service_role', t);
    EXECUTE pg_catalog.format('GRANT SELECT ON TABLE public.%I TO service_role', t);
  END LOOP;
END
$rls$;
-- No RLS policy is created for anon/authenticated → default deny (no policy = no rows).

-- ════════════════════════════════════════════════════════════════════════════
-- §4. accrue_agent_commission(as_of) — run monthly (1st of month). Lays down one
--     idempotent ledger row per active-linked shop for the month JUST ENDED, when:
--       * the shop paid for that month (a success upgrade/renewal payment covering it),
--       * the shop is within [2, term_months] of its clock, and
--       * the country is enabled.
--     Band: months [2, band2_from_month-1] → band 1; [band2_from_month, term] → band 2
--     only if the agent has >= band2_min_paying_shops paying shops in the month just
--     ended, else band 1. Amount from agent_commission_settings by plan+band.
--     Prepaid (quarter/year) releases month by month: a payment's period covers several
--     months, each accrued as its own month arrives.
-- ════════════════════════════════════════════════════════════════════════════
CREATE OR REPLACE FUNCTION agent_private.accrue_agent_commission(p_as_of date DEFAULT (now() AT TIME ZONE 'UTC')::date)
RETURNS integer
LANGUAGE plpgsql SECURITY DEFINER SET search_path = ''
AS $$
DECLARE
  v_month_start date := (pg_catalog.date_trunc('month', p_as_of) - INTERVAL '1 month')::date;  -- the month just ended (independent of which day the job runs)
  v_month_end   date := (v_month_start + INTERVAL '1 month')::date;                           -- exclusive
  v_written int := 0;
  r record;
  v_set public.agent_commission_settings%ROWTYPE;
  v_anchor_month date;
  v_clock_month int;
  v_paying_count int;
  v_band smallint;
  v_amount bigint;
BEGIN
  FOR r IN
    SELECT ba.agent_id, ba.business_id, ba.clock_anchor, a.country_code, a.active AS agent_active,
           sp.id AS payment_id, sp.plan AS plan
      FROM public.business_agents ba
      JOIN public.agents a ON a.id = ba.agent_id
      -- the shop's own successful upgrade/renewal that COVERS the month just ended
      JOIN LATERAL (
        SELECT p.id, p.plan
          FROM public.subscription_payments p
         WHERE p.business_id = ba.business_id
           AND p.status = 'success'
           AND p.action IN ('upgrade', 'renewal')
           AND p.amount > 0
           AND COALESCE(p.period_start, p.created_at) < v_month_end
           AND COALESCE(p.period_end, p.created_at + INTERVAL '1 month') > v_month_start
         ORDER BY p.created_at DESC
         LIMIT 1
      ) sp ON true
     WHERE ba.active
       AND a.active
       AND ba.clock_anchor IS NOT NULL
       AND NOT EXISTS (
         SELECT 1 FROM public.agent_commission_ledger l
          WHERE l.business_id = ba.business_id AND l.paid_month = v_month_start
       )
       -- B2/F8: commission accrues only on money actually received — never accrue a
       -- month whose coverage was refunded. The refunded months are the last
       -- `months_refunded` months of the covering payment's coverage window.
       AND NOT EXISTS (
         SELECT 1 FROM public.subscription_refunds sr
          WHERE sr.original_payment_id = sp.id
            AND sr.status = 'success'
            AND v_month_start >= (pg_catalog.date_trunc('month', sr.period_end)
                                  - pg_catalog.make_interval(months => sr.months_refunded))::date
       )
  LOOP
    SELECT * INTO v_set FROM public.agent_commission_settings WHERE country_code = r.country_code;
    IF NOT FOUND OR NOT v_set.enabled THEN
      CONTINUE;  -- country not activated
    END IF;

    -- clock month number (first paid month = 1). Month 1 earns nothing (F15).
    v_anchor_month := pg_catalog.date_trunc('month', (r.clock_anchor AT TIME ZONE 'UTC'))::date;
    v_clock_month := (pg_catalog.date_part('year', v_month_start) - pg_catalog.date_part('year', v_anchor_month))::int * 12
                   + (pg_catalog.date_part('month', v_month_start) - pg_catalog.date_part('month', v_anchor_month))::int + 1;
    IF v_clock_month < 2 OR v_clock_month > v_set.term_months THEN
      CONTINUE;
    END IF;

    IF v_clock_month < v_set.band2_from_month THEN
      v_band := 1;
    ELSE
      -- band 2 only with >= band2_min_paying_shops paying shops this month.
      SELECT pg_catalog.count(DISTINCT ba2.business_id) INTO v_paying_count
        FROM public.business_agents ba2
        JOIN public.subscription_payments p2 ON p2.business_id = ba2.business_id
       WHERE ba2.agent_id = r.agent_id AND ba2.active
         AND p2.status = 'success' AND p2.action IN ('upgrade','renewal') AND p2.amount > 0
         AND COALESCE(p2.period_start, p2.created_at) < v_month_end
         AND COALESCE(p2.period_end, p2.created_at + INTERVAL '1 month') > v_month_start;
      v_band := CASE WHEN v_paying_count >= v_set.band2_min_paying_shops THEN 2 ELSE 1 END;
    END IF;

    v_amount := CASE
      WHEN r.plan = 'growth'   AND v_band = 1 THEN v_set.pro_band1_minor
      WHEN r.plan = 'growth'   AND v_band = 2 THEN v_set.pro_band2_minor
      WHEN r.plan = 'business' AND v_band = 1 THEN v_set.premium_band1_minor
      WHEN r.plan = 'business' AND v_band = 2 THEN v_set.premium_band2_minor
      ELSE 0 END;

    -- The commission is denominated in the setting's (country's) currency, not the
    -- payment's: v_amount comes from v_set, so the currency must too, or payout
    -- generation (which groups by currency) would mis-group a mismatched payment.
    INSERT INTO public.agent_commission_ledger
      (agent_id, business_id, subscription_payment_id, plan, clock_month, band, paid_month, amount_minor, currency)
    VALUES
      (r.agent_id, r.business_id, r.payment_id, r.plan, v_clock_month, v_band, v_month_start, v_amount, v_set.currency)
    ON CONFLICT (business_id, paid_month) DO NOTHING;
    v_written := v_written + 1;
  END LOOP;
  RETURN v_written;
END;
$$;
REVOKE ALL ON FUNCTION agent_private.accrue_agent_commission(date) FROM PUBLIC, anon, authenticated, service_role;
GRANT EXECUTE ON FUNCTION agent_private.accrue_agent_commission(date) TO service_role;

-- Public SECURITY INVOKER wrapper (service_role-only) so the monthly accrual job can call it via PostgREST.
CREATE OR REPLACE FUNCTION public.accrue_agent_commission(p_as_of date DEFAULT (now() AT TIME ZONE 'UTC')::date)
RETURNS integer LANGUAGE sql SECURITY INVOKER SET search_path = '' AS $$
  SELECT agent_private.accrue_agent_commission(p_as_of);
$$;
REVOKE ALL ON FUNCTION public.accrue_agent_commission(date) FROM PUBLIC, anon, authenticated, service_role;
GRANT EXECUTE ON FUNCTION public.accrue_agent_commission(date) TO service_role;

-- ════════════════════════════════════════════════════════════════════════════
-- §5a. generate_agent_payout — snapshot the agent's currently payable balance into a
--      new 'approved' payout: gather every unpaid, non-reversed ledger row for the
--      agent+currency, tie them to the payout (payout_id), net = their exact sum. So
--      the payout amount is ALWAYS exactly a set of ledger rows (no drift). Returns
--      null payout when nothing is payable. Reversal (F8) only ever touches rows with
--      payout_id IS NULL, so a row already in a payout is never reversed out from under it.
-- ════════════════════════════════════════════════════════════════════════════
CREATE OR REPLACE FUNCTION agent_private.generate_agent_payout(
  p_agent_id uuid,
  p_currency text
) RETURNS jsonb
LANGUAGE plpgsql SECURITY DEFINER SET search_path = ''
AS $$
DECLARE
  v_payout_id uuid;
  v_sum bigint;
  v_ids uuid[];
BEGIN
  IF p_agent_id IS NULL OR p_currency IS NULL OR p_currency !~ '^[A-Z]{3}$' THEN
    RAISE EXCEPTION 'invalid_agent_payout_generation';
  END IF;
  -- Lock and capture the exact candidate rows in one snapshot, so the payout sum and
  -- the rows it ties are the SAME fixed set: a row committed after this (concurrent
  -- accrual) is neither summed nor attached, so it stays payable in a later payout.
  WITH locked AS (
    SELECT id, amount_minor
      FROM public.agent_commission_ledger
     WHERE agent_id = p_agent_id AND currency = p_currency
       AND NOT reversed AND payout_id IS NULL
     FOR UPDATE
  )
  SELECT pg_catalog.array_agg(id), COALESCE(pg_catalog.sum(amount_minor), 0)
    INTO v_ids, v_sum
    FROM locked;
  IF v_ids IS NULL OR v_sum <= 0 THEN
    RETURN jsonb_build_object('created', false, 'reason', 'nothing_payable');
  END IF;

  INSERT INTO public.agent_payouts (agent_id, currency, net_amount_minor, status)
  VALUES (p_agent_id, p_currency, v_sum, 'approved')
  RETURNING id INTO v_payout_id;

  UPDATE public.agent_commission_ledger
     SET payout_id = v_payout_id
   WHERE id = ANY(v_ids);

  RETURN jsonb_build_object('created', true, 'payout_id', v_payout_id, 'net_amount_minor', v_sum);
END;
$$;
REVOKE ALL ON FUNCTION agent_private.generate_agent_payout(uuid,text) FROM PUBLIC, anon, authenticated, service_role;
GRANT EXECUTE ON FUNCTION agent_private.generate_agent_payout(uuid,text) TO service_role;

CREATE OR REPLACE FUNCTION public.generate_agent_payout(p_agent_id uuid, p_currency text)
RETURNS jsonb LANGUAGE sql SECURITY INVOKER SET search_path = '' AS $$
  SELECT agent_private.generate_agent_payout(p_agent_id, p_currency);
$$;
REVOKE ALL ON FUNCTION public.generate_agent_payout(uuid,text) FROM PUBLIC, anon, authenticated, service_role;
GRANT EXECUTE ON FUNCTION public.generate_agent_payout(uuid,text) TO service_role;

-- ════════════════════════════════════════════════════════════════════════════
-- §5b. mark_agent_payout_paid — CAS approved→paid with step-up + transfer reference
--      (F9: approval alone never means paid). Mirrors M311's status CAS. The ledger
--      rows were tied at generate, so there is no gather/balance drift here. Two
--      concurrent admins: the FOR UPDATE + status CAS lets exactly one win.
-- ════════════════════════════════════════════════════════════════════════════
CREATE OR REPLACE FUNCTION agent_private.mark_agent_payout_paid(
  p_payout_id uuid,
  p_actor_id uuid,
  p_step_up_id uuid,
  p_transfer_reference text,
  p_now timestamptz DEFAULT clock_timestamp()
) RETURNS jsonb
LANGUAGE plpgsql SECURITY DEFINER SET search_path = ''
AS $$
DECLARE
  v_payout public.agent_payouts%ROWTYPE;
BEGIN
  IF p_payout_id IS NULL OR p_actor_id IS NULL OR p_step_up_id IS NULL
     OR p_transfer_reference IS NULL OR pg_catalog.btrim(p_transfer_reference) = '' THEN
    RAISE EXCEPTION 'invalid_agent_payout_completion';
  END IF;

  SELECT * INTO v_payout FROM public.agent_payouts WHERE id = p_payout_id FOR UPDATE;
  IF NOT FOUND THEN
    RETURN jsonb_build_object('success', false, 'reason', 'not_found');
  END IF;
  IF v_payout.status = 'paid' THEN
    RETURN jsonb_build_object('success', true, 'replayed', true, 'payout_id', v_payout.id);
  END IF;
  IF v_payout.status <> 'approved' THEN
    RETURN jsonb_build_object('success', false, 'reason', 'not_approved', 'status', v_payout.status);
  END IF;

  UPDATE public.agent_payouts
     SET status = 'paid', transfer_reference = p_transfer_reference, step_up_id = p_step_up_id,
         decided_by = p_actor_id, paid_at = p_now
   WHERE id = p_payout_id AND status = 'approved';
  IF NOT FOUND THEN
    RETURN jsonb_build_object('success', false, 'reason', 'status_changed');
  END IF;

  RETURN jsonb_build_object('success', true, 'payout_id', p_payout_id);
END;
$$;
REVOKE ALL ON FUNCTION agent_private.mark_agent_payout_paid(uuid,uuid,uuid,text,timestamptz) FROM PUBLIC, anon, authenticated, service_role;
GRANT EXECUTE ON FUNCTION agent_private.mark_agent_payout_paid(uuid,uuid,uuid,text,timestamptz) TO service_role;

CREATE OR REPLACE FUNCTION public.mark_agent_payout_paid(
  p_payout_id uuid, p_actor_id uuid, p_step_up_id uuid, p_transfer_reference text,
  p_now timestamptz DEFAULT clock_timestamp()
) RETURNS jsonb LANGUAGE sql SECURITY INVOKER SET search_path = '' AS $$
  SELECT agent_private.mark_agent_payout_paid(p_payout_id, p_actor_id, p_step_up_id, p_transfer_reference, p_now);
$$;
REVOKE ALL ON FUNCTION public.mark_agent_payout_paid(uuid,uuid,uuid,text,timestamptz) FROM PUBLIC, anon, authenticated, service_role;
GRANT EXECUTE ON FUNCTION public.mark_agent_payout_paid(uuid,uuid,uuid,text,timestamptz) TO service_role;

-- ════════════════════════════════════════════════════════════════════════════
-- §6. F8: reverse agent commission for the refunded months, INSIDE M710's refund-
--     completion transaction. In-place rewrite of subscription_private.
--     complete_subscription_cancel_refund — identical to M710 except the
--     reseller_reversal_minor value is now the real reversed total (was 0).
--     Rollback restores M710's exact body (712 rollback runs BEFORE M710's).
-- ════════════════════════════════════════════════════════════════════════════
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
  v_reversed_minor bigint := 0;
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

  -- F8: on a successful refund, reverse the agent commission for the REFUNDED MONTHS of
  -- the refunded payment, in this same transaction. The refunded months are the last
  -- `months_refunded` months of that payment's coverage window (period_end minus that many
  -- months); scoping to original_payment_id keeps it to this shop and this charge, never an
  -- earlier charge or already-used months (B2/F8/cross-business safety). Rows already in a
  -- payout are left alone. On failure, nothing is reversed.
  IF p_succeeded AND v_req.months_refunded > 0 THEN
    WITH to_reverse AS (
      SELECT l.id, l.amount_minor
        FROM public.agent_commission_ledger l
       WHERE l.subscription_payment_id = v_req.original_payment_id
         AND NOT l.reversed
         AND l.payout_id IS NULL
         AND l.paid_month >= (pg_catalog.date_trunc('month', v_req.period_end)
                              - pg_catalog.make_interval(months => v_req.months_refunded))::date
    ), reversed AS (
      UPDATE public.agent_commission_ledger l
         SET reversed = true, reversed_at = p_now, reversal_refund_id = v_req.id
        FROM to_reverse tr
       WHERE l.id = tr.id
      RETURNING l.amount_minor
    )
    SELECT COALESCE(pg_catalog.sum(amount_minor), 0) INTO v_reversed_minor FROM reversed;
  END IF;

  UPDATE public.subscription_refunds
     SET status = v_new_status,
         provider_refund_reference = p_provider_refund_reference,
         provider_status = p_provider_status,
         decided_by = p_actor_id,
         step_up_id = p_step_up_id,
         decided_at = p_now,
         -- F8 (M712): the real agent-commission reversed total (0 when nothing to reverse).
         reseller_reversal_minor = v_reversed_minor
   WHERE id = p_request_id
     AND status IN ('pending', 'provider_pending');

  RETURN jsonb_build_object('completed', true, 'replayed', false,
    'request_id', p_request_id, 'status', v_new_status, 'agent_reversed_minor', v_reversed_minor);
END;
$$;
REVOKE ALL ON FUNCTION subscription_private.complete_subscription_cancel_refund(uuid,uuid,uuid,text,text,boolean,timestamptz) FROM PUBLIC, anon, authenticated, service_role;
GRANT EXECUTE ON FUNCTION subscription_private.complete_subscription_cancel_refund(uuid,uuid,uuid,text,text,boolean,timestamptz) TO service_role;

-- ════════════════════════════════════════════════════════════════════════════
-- §7. Contract verification (DB-001/DB-002/DB-003/DB-006).
-- ════════════════════════════════════════════════════════════════════════════
DO $contract$
DECLARE f oid; t text;
BEGIN
  -- SECURITY DEFINER functions: definer, search_path='' (stored as {search_path=""}),
  -- jsonb/integer return, service_role-only EXECUTE, no PUBLIC/anon/authenticated.
  FOR f IN
    SELECT 'agent_private.accrue_agent_commission(date)'::pg_catalog.regprocedure::oid
    UNION ALL SELECT 'agent_private.generate_agent_payout(uuid,text)'::pg_catalog.regprocedure::oid
    UNION ALL SELECT 'agent_private.mark_agent_payout_paid(uuid,uuid,uuid,text,timestamptz)'::pg_catalog.regprocedure::oid
    UNION ALL SELECT 'subscription_private.complete_subscription_cancel_refund(uuid,uuid,uuid,text,text,boolean,timestamptz)'::pg_catalog.regprocedure::oid
  LOOP
    IF NOT (SELECT prosecdef AND proconfig = ARRAY['search_path=""'] AND prokind = 'f'
              FROM pg_catalog.pg_proc WHERE oid = f) THEN
      RAISE EXCEPTION 'M712 function % is not SECURITY DEFINER with search_path=''''', f;
    END IF;
    IF pg_catalog.has_function_privilege('anon', f, 'EXECUTE')
       OR pg_catalog.has_function_privilege('authenticated', f, 'EXECUTE')
       OR NOT pg_catalog.has_function_privilege('service_role', f, 'EXECUTE')
       OR pg_catalog.has_function_privilege('service_role', f, 'EXECUTE WITH GRANT OPTION')
       OR EXISTS (SELECT 1 FROM pg_catalog.pg_proc p, LATERAL pg_catalog.aclexplode(p.proacl) acl
                   WHERE p.oid = f AND acl.grantee = 0 AND acl.privilege_type = 'EXECUTE') THEN
      RAISE EXCEPTION 'M712 function grant contract failed for oid %', f;
    END IF;
  END LOOP;

  -- Public wrappers: SECURITY INVOKER, search_path='', service_role-only, no PUBLIC/anon/authenticated.
  FOR f IN
    SELECT 'public.accrue_agent_commission(date)'::pg_catalog.regprocedure::oid
    UNION ALL SELECT 'public.generate_agent_payout(uuid,text)'::pg_catalog.regprocedure::oid
    UNION ALL SELECT 'public.mark_agent_payout_paid(uuid,uuid,uuid,text,timestamptz)'::pg_catalog.regprocedure::oid
  LOOP
    IF (SELECT prosecdef OR proconfig <> ARRAY['search_path=""'] FROM pg_catalog.pg_proc WHERE oid = f) THEN
      RAISE EXCEPTION 'M712 public wrapper % must be SECURITY INVOKER with search_path=''''', f;
    END IF;
    IF pg_catalog.has_function_privilege('anon', f, 'EXECUTE')
       OR pg_catalog.has_function_privilege('authenticated', f, 'EXECUTE')
       OR NOT pg_catalog.has_function_privilege('service_role', f, 'EXECUTE')
       OR EXISTS (SELECT 1 FROM pg_catalog.pg_proc p, LATERAL pg_catalog.aclexplode(p.proacl) acl
                   WHERE p.oid = f AND acl.grantee = 0 AND acl.privilege_type = 'EXECUTE') THEN
      RAISE EXCEPTION 'M712 public wrapper grant contract failed for oid %', f;
    END IF;
  END LOOP;

  -- private schema: no anon/authenticated USAGE, no service_role CREATE.
  IF pg_catalog.has_schema_privilege('anon', 'agent_private', 'USAGE')
     OR pg_catalog.has_schema_privilege('authenticated', 'agent_private', 'USAGE')
     OR pg_catalog.has_schema_privilege('service_role', 'agent_private', 'CREATE') THEN
    RAISE EXCEPTION 'M712 private schema contract failed';
  END IF;

  -- Tables: RLS on; no anon/authenticated/service_role write; no anon read.
  FOREACH t IN ARRAY ARRAY['agents','business_agents','agent_commission_settings','agent_commission_ledger','agent_payouts'] LOOP
    IF NOT (SELECT relrowsecurity FROM pg_catalog.pg_class WHERE oid = ('public.' || t)::pg_catalog.regclass) THEN
      RAISE EXCEPTION 'M712: RLS not enabled on %', t;
    END IF;
    IF pg_catalog.has_table_privilege('anon', 'public.' || t, 'SELECT')
       OR pg_catalog.has_table_privilege('authenticated', 'public.' || t, 'SELECT')
       OR pg_catalog.has_table_privilege('anon', 'public.' || t, 'INSERT')
       OR pg_catalog.has_table_privilege('authenticated', 'public.' || t, 'INSERT')
       OR pg_catalog.has_table_privilege('service_role', 'public.' || t, 'INSERT')
       OR pg_catalog.has_table_privilege('service_role', 'public.' || t, 'UPDATE')
       OR pg_catalog.has_table_privilege('service_role', 'public.' || t, 'DELETE') THEN
      RAISE EXCEPTION 'M712: grant contract failed on %', t;
    END IF;
  END LOOP;
END
$contract$;

COMMIT;
