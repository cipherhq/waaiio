-- ════════════════════════════════════════════════════════════════════════════
-- M716: agent pay enablement gates (#1614, "Enablement gates for agent pay", items 1–6 and 8).
-- Agent pay stays INERT: no country is seeded or enabled here. Every gate must be closed before
-- any country gets an agent_commission_settings row.
--
--   1. Refund reversal re-checks payout_id / reversed on the newest row version (one UPDATE with
--      every condition), so a row a concurrent payout generation attached is never reversed.
--   2. Accrual is serialized with refund completion on the covering subscription_payments row:
--      refund completion takes FOR UPDATE, accrual FOR KEY SHARE and then re-reads the refund.
--   3. B2: accrual returns the number of rows actually inserted (GET DIAGNOSTICS), not attempts.
--   4. B3: subscription_refunds.reseller_reversal_minor is renamed agent_reversal_minor; it has only
--      ever carried the agent-commission reversed total (M710 wrote 0, M712 the agent total).
--   5. Owner decision 2026-12-29 ("yes, only months after the link"): an agent earns only for a
--      month that ended after the shop was linked to them (business_agents.assigned_at).
--   6. M712's public generate_agent_payout / mark_agent_payout_paid wrappers are DROPPED, so the
--      only payout paths are M715's step-up-gated admin_generate_agent_payout /
--      admin_mark_agent_payout_paid. The agent_private functions they call are unchanged.
--   8. admin_agent_detail returns the country's term_months (the admin screen's "N of <term>").
--   Owner decision 2026-12-29 ("shop cant change agent"): admin_set_business_agent refuses to link a
--      shop to a different agent once it has, or ever had, an agent ('agent_refused: shop_has_agent').
--   Owner decision 2026-12-29 ("Old agent earns May"): the agent who held the shop for a month earns it,
--      even if their link ended (agent removed) after the month ended but before it was accrued.
--   (Gate 7 is the admin screen only: admin/src/pages/Agents.tsx.)
--
-- IN-PLACE rewrites (each guarded on the exact live body; the rollback restores each body):
--   agent_private.accrue_agent_commission          (live owner M715 §5b)
--   subscription_private.complete_subscription_cancel_refund(uuid,uuid,uuid,text,text,boolean,timestamptz)  (live owner M712 §6)
--   agent_private.admin_agent_detail               (live owner M715 §6)
--   agent_private.admin_set_business_agent         (live owner M715 §3)
-- Rollback: docs/ops/716-agent-pay-enablement-gates-rollback.sql. It must run BEFORE M715's and
-- M712's rollbacks (in-place-rewrite order).
-- ════════════════════════════════════════════════════════════════════════════

BEGIN;
SET LOCAL lock_timeout = '5s';

-- §0. Drift guards: every object this migration rewrites, renames or drops is exactly as left by
--     its live owner. Fail closed on any difference.
DO $guard$
BEGIN
  IF (SELECT pg_catalog.md5(prosrc) FROM pg_catalog.pg_proc
       WHERE oid = 'agent_private.accrue_agent_commission(date)'::pg_catalog.regprocedure)
     IS DISTINCT FROM 'f0ef62b61bf04588a443a64472abedc2' THEN
    RAISE EXCEPTION 'M716 drift: agent_private.accrue_agent_commission is not M715''s body';
  END IF;
  IF (SELECT pg_catalog.md5(prosrc) FROM pg_catalog.pg_proc
       WHERE oid = 'subscription_private.complete_subscription_cancel_refund(uuid,uuid,uuid,text,text,boolean,timestamptz)'::pg_catalog.regprocedure)
     IS DISTINCT FROM 'fd20a9528c4bb59eecaeac5bd102ef48' THEN
    RAISE EXCEPTION 'M716 drift: complete_subscription_cancel_refund is not M712''s body';
  END IF;
  IF (SELECT pg_catalog.md5(prosrc) FROM pg_catalog.pg_proc
       WHERE oid = 'agent_private.admin_agent_detail(uuid)'::pg_catalog.regprocedure)
     IS DISTINCT FROM '1c329aa245fcbc2fa515dca601e1d243' THEN
    RAISE EXCEPTION 'M716 drift: agent_private.admin_agent_detail is not M715''s body';
  END IF;
  IF (SELECT pg_catalog.md5(prosrc) FROM pg_catalog.pg_proc
       WHERE oid = 'agent_private.admin_set_business_agent(uuid,text,uuid,uuid,uuid,text)'::pg_catalog.regprocedure)
     IS DISTINCT FROM '8c0af77b5d14e3112c2aaa70cff0cb3f' THEN
    RAISE EXCEPTION 'M716 drift: agent_private.admin_set_business_agent is not M715''s body';
  END IF;
  IF pg_catalog.to_regprocedure('public.generate_agent_payout(uuid,text)') IS NULL
     OR pg_catalog.to_regprocedure('public.mark_agent_payout_paid(uuid,uuid,uuid,text,timestamptz)') IS NULL THEN
    RAISE EXCEPTION 'M716 drift: M712''s public payout wrappers are not present';
  END IF;
  IF NOT EXISTS (SELECT 1 FROM information_schema.columns
                  WHERE table_schema = 'public' AND table_name = 'subscription_refunds'
                    AND column_name = 'reseller_reversal_minor')
     OR EXISTS (SELECT 1 FROM information_schema.columns
                  WHERE table_schema = 'public' AND table_name = 'subscription_refunds'
                    AND column_name = 'agent_reversal_minor') THEN
    RAISE EXCEPTION 'M716 drift: subscription_refunds reversal column is not as M710 left it';
  END IF;
END
$guard$;

-- §1. Gate 4 (B3): name the column for what it holds. Values are kept as they are.
ALTER TABLE public.subscription_refunds RENAME COLUMN reseller_reversal_minor TO agent_reversal_minor;
COMMENT ON COLUMN public.subscription_refunds.agent_reversal_minor IS
  'Agent commission reversed by this refund, minor units (M712 F8; renamed from reseller_reversal_minor in M716).';

-- §2. Gate 6: drop M712's ungated public payout wrappers.
DROP FUNCTION public.generate_agent_payout(uuid,text);
DROP FUNCTION public.mark_agent_payout_paid(uuid,uuid,uuid,text,timestamptz);

-- §3. Gates 2, 3, 5: accrual (in-place rewrite of M715 §5b's body).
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
  v_rows int;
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
     -- M716 (Owner decisions 2026-12-29): the agent who HELD the shop for the month earns it.
     --   gate 5, "yes, only months after the link": a month that ended before assigned_at is never
     --   credited to that link (the month the link happened in is).
     --   "Old agent earns May": a link that ended after the month ended still earns that month,
     --   even when the month is accrued after the link ended. A link that ended during the month
     --   does not; ended_at of an ended link equals assigned_at of any link that replaced it, so
     --   exactly one link holds each month.
     WHERE (ba.active OR ba.ended_at >= v_month_end)
       AND a.active
       AND ba.clock_anchor IS NOT NULL
       AND ba.assigned_at < v_month_end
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
    -- M716 gate 2: serialize with refund completion on the covering payment. Refund completion
    -- holds FOR UPDATE on this row while it reverses; this waits for it, then re-reads the refund
    -- with a fresh snapshot so a refund that committed after the cursor opened is not accrued. If
    -- the accrual wins the lock instead, the refund waits and then reverses the row written here.
    PERFORM 1 FROM public.subscription_payments p WHERE p.id = r.payment_id FOR KEY SHARE;
    IF EXISTS (
      SELECT 1 FROM public.subscription_refunds sr
       WHERE sr.original_payment_id = r.payment_id
         AND sr.status = 'success'
         AND v_month_start >= (pg_catalog.date_trunc('month', sr.period_end)
                               - pg_catalog.make_interval(months => sr.months_refunded))::date
    ) THEN
      CONTINUE;
    END IF;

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
       WHERE ba2.agent_id = r.agent_id
         -- M716: count the agent's shops that HELD this month, the same rule the accrual above uses:
         -- linked before the month ended, and still linked or unlinked only after it ended.
         AND (ba2.active OR ba2.ended_at >= v_month_end)
         AND ba2.assigned_at < v_month_end
         AND p2.status = 'success' AND p2.action IN ('upgrade','renewal') AND p2.amount > 0
         AND COALESCE(p2.period_start, p2.created_at) < v_month_end
         AND COALESCE(p2.period_end, p2.created_at + INTERVAL '1 month') > v_month_start
         -- M715 (Owner decision 2026-12-29, option A): a month whose coverage was refunded does
         -- not count toward the band-2 paying-shop threshold — the same rule the accrual above
         -- uses for the payout (the last `months_refunded` months of the refunded payment).
         AND NOT EXISTS (
           SELECT 1 FROM public.subscription_refunds sr2
            WHERE sr2.original_payment_id = p2.id
              AND sr2.status = 'success'
              AND v_month_start >= (pg_catalog.date_trunc('month', sr2.period_end)
                                    - pg_catalog.make_interval(months => sr2.months_refunded))::date
         );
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
    -- M716 gate 3 (B2): count only rows actually inserted (a concurrent run's row is a conflict, not a write).
    GET DIAGNOSTICS v_rows = ROW_COUNT;
    v_written := v_written + v_rows;
  END LOOP;
  RETURN v_written;
END;
$$;
REVOKE ALL ON FUNCTION agent_private.accrue_agent_commission(date) FROM PUBLIC, anon, authenticated, service_role;
GRANT EXECUTE ON FUNCTION agent_private.accrue_agent_commission(date) TO service_role;

-- §4. Gates 1, 2, 4: refund completion (in-place rewrite of M712 §6's body).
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
    -- M716 gate 2: lock the refunded payment so a concurrent accrual either finishes first (and its
    -- row is reversed below) or waits and then sees this refund and skips the month.
    PERFORM 1 FROM public.subscription_payments p WHERE p.id = v_req.original_payment_id FOR UPDATE;
    -- M716 gate 1: one UPDATE carries every eligibility condition, so a row that a concurrent payout
    -- generation attached (payout_id set) or that was already reversed is re-checked on its newest
    -- version after the row lock is granted, and left untouched.
    WITH reversed AS (
      UPDATE public.agent_commission_ledger l
         SET reversed = true, reversed_at = p_now, reversal_refund_id = v_req.id
       WHERE l.subscription_payment_id = v_req.original_payment_id
         AND NOT l.reversed
         AND l.payout_id IS NULL
         AND l.paid_month >= (pg_catalog.date_trunc('month', v_req.period_end)
                              - pg_catalog.make_interval(months => v_req.months_refunded))::date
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
         -- F8 (M712) + M716 gate 4 (B3): the agent-commission reversed total, in its own correctly
         -- named column (renamed from reseller_reversal_minor; 0 when nothing to reverse).
         agent_reversal_minor = v_reversed_minor
   WHERE id = p_request_id
     AND status IN ('pending', 'provider_pending');

  RETURN jsonb_build_object('completed', true, 'replayed', false,
    'request_id', p_request_id, 'status', v_new_status, 'agent_reversed_minor', v_reversed_minor);
END;
$$;
REVOKE ALL ON FUNCTION subscription_private.complete_subscription_cancel_refund(uuid,uuid,uuid,text,text,boolean,timestamptz) FROM PUBLIC, anon, authenticated, service_role;
GRANT EXECUTE ON FUNCTION subscription_private.complete_subscription_cancel_refund(uuid,uuid,uuid,text,text,boolean,timestamptz) TO service_role;

-- §5. Gate 8: admin_agent_detail returns term_months (in-place rewrite of M715 §6's body).
CREATE OR REPLACE FUNCTION agent_private.admin_agent_detail(p_agent_id uuid)
RETURNS jsonb
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = ''
AS $$
  WITH month AS (
    SELECT pg_catalog.date_trunc('month', pg_catalog.now() AT TIME ZONE 'UTC')::date AS ms
  )
  SELECT pg_catalog.jsonb_build_object(
    'agent', (SELECT pg_catalog.to_jsonb(a) FROM public.agents a WHERE a.id = p_agent_id),
    'country_setting', (SELECT pg_catalog.jsonb_build_object('enabled', s.enabled, 'currency', s.currency, 'term_months', s.term_months)
                          FROM public.agent_commission_settings s, public.agents a
                         WHERE a.id = p_agent_id AND s.country_code = a.country_code),
    'shops', COALESCE((SELECT pg_catalog.jsonb_agg(pg_catalog.jsonb_build_object(
        'link_id', ba.id, 'business_id', ba.business_id, 'name', b.name, 'slug', b.slug,
        'plan', b.subscription_tier::text, 'active', ba.active, 'assigned_at', ba.assigned_at,
        'ended_at', ba.ended_at, 'reason', ba.reason, 'clock_anchor', ba.clock_anchor,
        'commission_month', CASE WHEN ba.clock_anchor IS NULL THEN NULL ELSE
            ((pg_catalog.date_part('year', month.ms) - pg_catalog.date_part('year', ba.clock_anchor AT TIME ZONE 'UTC'))::int * 12
           + (pg_catalog.date_part('month', month.ms) - pg_catalog.date_part('month', ba.clock_anchor AT TIME ZONE 'UTC'))::int + 1) END,
        'paid_to_waaiio', COALESCE((SELECT pg_catalog.jsonb_agg(pg_catalog.jsonb_build_object('currency', x.currency, 'amount_minor', x.total) ORDER BY x.currency)
            FROM (SELECT p.currency, pg_catalog.sum(p.amount)::bigint AS total FROM public.subscription_payments p
                   WHERE p.business_id = ba.business_id AND p.status = 'success' AND p.amount > 0
                   GROUP BY p.currency) x), '[]'::jsonb),
        'sales_30d', COALESCE((SELECT pg_catalog.jsonb_agg(pg_catalog.jsonb_build_object('currency', y.currency, 'count', y.n, 'amount', y.total) ORDER BY y.currency)
            FROM (SELECT py.currency, pg_catalog.count(*) AS n, pg_catalog.sum(py.amount) AS total FROM public.payments py
                   WHERE py.business_id = ba.business_id AND py.status = 'success'
                     AND py.created_at >= pg_catalog.now() - INTERVAL '30 days'
                   GROUP BY py.currency) y), '[]'::jsonb),
        'earned', COALESCE((SELECT pg_catalog.jsonb_agg(pg_catalog.jsonb_build_object('currency', z.currency, 'amount_minor', z.total) ORDER BY z.currency)
            FROM (SELECT l.currency, pg_catalog.sum(l.amount_minor)::bigint AS total FROM public.agent_commission_ledger l
                   WHERE l.agent_id = p_agent_id AND l.business_id = ba.business_id AND NOT l.reversed
                   GROUP BY l.currency) z), '[]'::jsonb)
      ) ORDER BY ba.active DESC, ba.assigned_at DESC)
      FROM public.business_agents ba
      JOIN public.businesses b ON b.id = ba.business_id
      CROSS JOIN month
     WHERE ba.agent_id = p_agent_id), '[]'::jsonb),
    'ledger', COALESCE((SELECT pg_catalog.jsonb_agg(pg_catalog.jsonb_build_object(
        'id', l.id, 'business_id', l.business_id, 'plan', l.plan, 'clock_month', l.clock_month, 'band', l.band,
        'paid_month', l.paid_month, 'amount_minor', l.amount_minor, 'currency', l.currency,
        'payout_id', l.payout_id, 'reversed', l.reversed, 'reversed_at', l.reversed_at, 'accrued_at', l.accrued_at
      ) ORDER BY l.paid_month DESC, l.accrued_at DESC)
      FROM (SELECT * FROM public.agent_commission_ledger WHERE agent_id = p_agent_id
             ORDER BY paid_month DESC, accrued_at DESC LIMIT 500) l), '[]'::jsonb),
    'payouts', COALESCE((SELECT pg_catalog.jsonb_agg(pg_catalog.jsonb_build_object(
        'id', po.id, 'currency', po.currency, 'net_amount_minor', po.net_amount_minor, 'status', po.status,
        'transfer_reference', po.transfer_reference, 'paid_by', po.decided_by, 'paid_at', po.paid_at, 'created_at', po.created_at
      ) ORDER BY po.created_at DESC)
      FROM public.agent_payouts po WHERE po.agent_id = p_agent_id), '[]'::jsonb)
  );
$$;
REVOKE ALL ON FUNCTION agent_private.admin_agent_detail(uuid) FROM PUBLIC, anon, authenticated, service_role;
GRANT EXECUTE ON FUNCTION agent_private.admin_agent_detail(uuid) TO service_role;

-- §5b. Owner decision 2026-12-29 ("shop cant change agent"): in-place rewrite of M715 §3's link body.
CREATE OR REPLACE FUNCTION agent_private.admin_set_business_agent(
  p_admin_id uuid, p_session_id text, p_step_up_id uuid,
  p_business_id uuid, p_agent_id uuid, p_reason text
) RETURNS jsonb
LANGUAGE plpgsql SECURITY DEFINER SET search_path = ''
AS $$
DECLARE
  v_reason text := pg_catalog.btrim(COALESCE(p_reason, ''));
  v_biz_country text;
  v_agent public.agents%ROWTYPE;
  v_current public.business_agents%ROWTYPE;
  v_anchor timestamptz;
  v_link uuid;
BEGIN
  IF p_business_id IS NULL THEN RAISE EXCEPTION 'agent_refused: invalid'; END IF;
  IF pg_catalog.length(v_reason) < 3 OR pg_catalog.length(v_reason) > 500 THEN RAISE EXCEPTION 'agent_refused: reason_required'; END IF;
  -- One writer per shop at a time (two admins linking the same shop at once).
  PERFORM pg_catalog.pg_advisory_xact_lock(pg_catalog.hashtextextended('agent_link:' || p_business_id::text, 0));

  SELECT b.country_code::text INTO v_biz_country FROM public.businesses b WHERE b.id = p_business_id;
  IF NOT FOUND THEN RAISE EXCEPTION 'agent_refused: shop_not_found'; END IF;

  IF p_agent_id IS NOT NULL THEN
    SELECT * INTO v_agent FROM public.agents WHERE id = p_agent_id FOR SHARE;
    IF NOT FOUND THEN RAISE EXCEPTION 'agent_refused: not_found'; END IF;
    IF NOT v_agent.active THEN RAISE EXCEPTION 'agent_refused: agent_inactive'; END IF;
    IF v_biz_country IS DISTINCT FROM v_agent.country_code THEN RAISE EXCEPTION 'agent_refused: country_mismatch'; END IF;
  END IF;

  SELECT * INTO v_current FROM public.business_agents WHERE business_id = p_business_id AND active FOR UPDATE;
  IF p_agent_id IS NULL AND v_current.id IS NULL THEN RAISE EXCEPTION 'agent_refused: no_agent'; END IF;
  IF p_agent_id IS NOT NULL AND v_current.agent_id = p_agent_id THEN RAISE EXCEPTION 'agent_refused: unchanged'; END IF;
  -- M716 (Owner decision 2026-12-29, "shop cant change agent"): once a shop has been linked to an agent it
  -- can never be linked to a DIFFERENT agent, whether that link is still active or has ended. Refused before
  -- the step-up is used. Re-linking the same agent, and removing the agent, are unchanged.
  IF p_agent_id IS NOT NULL AND EXISTS (
    SELECT 1 FROM public.business_agents ba WHERE ba.business_id = p_business_id AND ba.agent_id <> p_agent_id
  ) THEN
    RAISE EXCEPTION 'agent_refused: shop_has_agent';
  END IF;

  PERFORM private.consume_admin_step_up(p_step_up_id, p_admin_id, p_session_id, 'agent_manage', p_business_id::text,
    '{"action":"link","agent_id":' || COALESCE(pg_catalog.to_json(p_agent_id::text)::text, 'null')
    || ',"reason":' || pg_catalog.to_json(p_reason)::text || '}');

  -- Read BEFORE ending the current link so its anchor is part of the minimum.
  v_anchor := agent_private.shop_clock_anchor(p_business_id);

  IF v_current.id IS NOT NULL THEN
    UPDATE public.business_agents
       SET active = false, ended_at = pg_catalog.now(),
           clock_anchor = COALESCE(clock_anchor, v_anchor)
     WHERE id = v_current.id;
  END IF;

  IF p_agent_id IS NOT NULL THEN
    INSERT INTO public.business_agents (business_id, agent_id, active, clock_anchor, reason, assigned_by)
    VALUES (p_business_id, p_agent_id, true, v_anchor, v_reason, p_admin_id)
    RETURNING id INTO v_link;
  END IF;

  INSERT INTO public.admin_audit_logs (actor_id, action, entity_type, entity_id, details)
  VALUES ((SELECT pr.id FROM public.profiles pr WHERE pr.id = p_admin_id),
          CASE WHEN p_agent_id IS NULL THEN 'agent_link_remove' ELSE 'agent_link_set' END, 'business', p_business_id,
          pg_catalog.jsonb_build_object('from_agent_id', v_current.agent_id, 'to_agent_id', p_agent_id,
                                        'clock_anchor', v_anchor, 'reason', v_reason, 'step_up_id', p_step_up_id));

  RETURN pg_catalog.jsonb_build_object('changed', true, 'link_id', v_link, 'from_agent_id', v_current.agent_id,
                                       'to_agent_id', p_agent_id, 'clock_anchor', v_anchor);
END;
$$;
REVOKE ALL ON FUNCTION agent_private.admin_set_business_agent(uuid,text,uuid,uuid,uuid,text) FROM PUBLIC, anon, authenticated, service_role;
GRANT EXECUTE ON FUNCTION agent_private.admin_set_business_agent(uuid,text,uuid,uuid,uuid,text) TO service_role;

-- §6. Contract verification (DB-001/DB-002/DB-006).
DO $contract$
DECLARE f oid;
BEGIN
  IF pg_catalog.to_regprocedure('public.generate_agent_payout(uuid,text)') IS NOT NULL
     OR pg_catalog.to_regprocedure('public.mark_agent_payout_paid(uuid,uuid,uuid,text,timestamptz)') IS NOT NULL THEN
    RAISE EXCEPTION 'M716 gate 6: an ungated public payout wrapper still exists';
  END IF;
  FOR f IN
    SELECT p.oid FROM pg_catalog.pg_proc p WHERE p.pronamespace = 'agent_private'::pg_catalog.regnamespace
    UNION ALL SELECT 'subscription_private.complete_subscription_cancel_refund(uuid,uuid,uuid,text,text,boolean,timestamptz)'::pg_catalog.regprocedure::oid
  LOOP
    IF NOT (SELECT prosecdef AND proconfig = ARRAY['search_path=""'] FROM pg_catalog.pg_proc WHERE oid = f) THEN
      RAISE EXCEPTION 'M716: % is not SECURITY DEFINER with search_path=''''', f::pg_catalog.regprocedure;
    END IF;
    IF pg_catalog.has_function_privilege('anon', f, 'EXECUTE')
       OR pg_catalog.has_function_privilege('authenticated', f, 'EXECUTE')
       OR EXISTS (SELECT 1 FROM pg_catalog.pg_proc p, LATERAL pg_catalog.aclexplode(p.proacl) acl
                   WHERE p.oid = f AND acl.grantee = 0 AND acl.privilege_type = 'EXECUTE') THEN
      RAISE EXCEPTION 'M716: % is executable by PUBLIC/anon/authenticated', f::pg_catalog.regprocedure;
    END IF;
  END LOOP;
  -- No public function may expose the ungated agent_private payout writes any more.
  IF EXISTS (SELECT 1 FROM pg_catalog.pg_proc p
              WHERE p.pronamespace = 'public'::pg_catalog.regnamespace
                AND p.prosrc ~ 'agent_private\.(generate_agent_payout|mark_agent_payout_paid)\(') THEN
    RAISE EXCEPTION 'M716 gate 6: a public function still calls an ungated agent_private payout write';
  END IF;
END
$contract$;

COMMIT;
