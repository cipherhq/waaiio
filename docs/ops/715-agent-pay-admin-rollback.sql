-- Rollback for migration 715 (agent pay admin screen + monthly caller, F14/F15/S5).
--
-- Reverses M715 to the exact M712 state. M715 added functions and two step-up actions, created no table,
-- column or index, and rewrote ONE M712 function in place (accrue_agent_commission, band-2 refund
-- exclusion), which step 0 restores to M712's exact body. Rows written through M715's functions
-- (agents, shop links, clock anchors, ledger rows, payouts, audit rows) live in M712's own tables, are valid
-- M712 data and stay. Apply on a database whose newest migration is 715, and before M712's own rollback.
--
-- Preflight: refuses while any step-up row uses an action this rollback removes ('agent_manage',
-- 'agent_payout_generate'): the restored CHECK could not be added over those rows. Those rows are the
-- record of an admin confirmation, so they are not deleted here; resolve them deliberately first.
-- 'agent_payout_mark_paid' belongs to M712 and stays.

BEGIN;
SET LOCAL lock_timeout = '5s';

DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM public.admin_step_up_authorizations
              WHERE action_type IN ('agent_manage', 'agent_payout_generate')) THEN
    RAISE EXCEPTION 'M715 rollback: agent_manage / agent_payout_generate step-up rows exist';
  END IF;
END $$;

-- 0. Restore agent_private.accrue_agent_commission to M712's EXACT body (M715 §5b rewrote it in
--    place to skip refunded months in the band-2 count). CREATE OR REPLACE keeps its grants and
--    M712's public wrapper. This rollback must run BEFORE M712's own rollback (in-place-rewrite order).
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

-- 1. Public SECURITY INVOKER wrappers (they call the agent_private functions dropped next).
DROP FUNCTION IF EXISTS public.admin_create_agent(uuid,text,uuid,text,text,text);
DROP FUNCTION IF EXISTS public.admin_update_agent(uuid,text,uuid,uuid,text,boolean,text);
DROP FUNCTION IF EXISTS public.admin_set_business_agent(uuid,text,uuid,uuid,uuid,text);
DROP FUNCTION IF EXISTS public.admin_generate_agent_payout(uuid,text,uuid,uuid,text);
DROP FUNCTION IF EXISTS public.admin_mark_agent_payout_paid(uuid,text,uuid,uuid,text);
DROP FUNCTION IF EXISTS public.run_agent_commission_month(date);
DROP FUNCTION IF EXISTS public.admin_agent_overview();
DROP FUNCTION IF EXISTS public.admin_agent_detail(uuid);

-- 2. M715's agent_private functions. The schema and M712's three functions stay.
DROP FUNCTION IF EXISTS agent_private.admin_create_agent(uuid,text,uuid,text,text,text);
DROP FUNCTION IF EXISTS agent_private.admin_update_agent(uuid,text,uuid,uuid,text,boolean,text);
DROP FUNCTION IF EXISTS agent_private.admin_set_business_agent(uuid,text,uuid,uuid,uuid,text);
DROP FUNCTION IF EXISTS agent_private.admin_generate_agent_payout(uuid,text,uuid,uuid,text);
DROP FUNCTION IF EXISTS agent_private.admin_mark_agent_payout_paid(uuid,text,uuid,uuid,text);
DROP FUNCTION IF EXISTS agent_private.run_agent_commission_month(date);
DROP FUNCTION IF EXISTS agent_private.admin_agent_overview();
DROP FUNCTION IF EXISTS agent_private.admin_agent_detail(uuid);
DROP FUNCTION IF EXISTS agent_private.shop_clock_anchor(uuid);
DROP FUNCTION IF EXISTS agent_private.first_paid_at(uuid);

-- 3. Restore the admin step-up action CHECK to its M712 definition (62 literals: without
--    'agent_manage' and 'agent_payout_generate').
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

COMMIT;
