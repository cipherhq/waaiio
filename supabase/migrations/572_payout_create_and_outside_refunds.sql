-- ══════════════════════════════════════════════════════════
-- 572: Payout creation, outside refunds, step-up actions
--
-- Figures. private.payout_figures (M571) is restated in place to hold back
-- refunds made outside Waaiio that are reported but not yet recorded or
-- closed (taxed ones included). Waaiio-held money is still decided by each
-- sale's own fee row.
--
-- Create. New private.create_payout(p jsonb): for finished weeks only, the
-- payout's net is what the shop may be paid for those dates (payable, under
-- the shop lock); a different net from the caller is refused. Sales and fees
-- of its own dates are stored. A week that already has a payout is not made
-- again, except where the only payout for those dates was stopped by a
-- refund or outside refund that has finished. A shop on split with held money
-- owed, the first payout under this sum for a shop and currency, and a payout
-- that carries money from a payout that did not go through are created held
-- (the last two with their hold reason).
--
-- Manual bank payouts. When confirm would refuse an approved bank payout
-- (more than is owed, or the figures are refused), an admin either records
-- that it was sent (reference and attestation; no money line; the shortfall
-- is audited) or cancels it as not sent (reason and attestation; it is
-- stopped and rebuilt).
--
-- Outside refunds. New table outside_refund_events. A verified provider
-- event of a Waaiio-held sale is stored once per (gateway, provider refund
-- id): matched when an in-app refund already carries that id, deferred while
-- an in-app refund on that payment is active, otherwise reported (held back,
-- and the shop's open payouts are re-checked). A trigger matches an event
-- when an in-app refund saves its provider refund id. An admin records an
-- untaxed event (it becomes a refunds row and is finalized) or closes it.
-- Taxed events are resolved only by private.resolve_taxed_outside_refund,
-- run as the database owner. Events of payments with no held fee row are not
-- stored.
--
-- Step-ups. The step-up action list gains eight actions (none passkey
-- waivable). Record sent, cancel unsent, record and close consume their
-- step-up inside the function (as M496): admin, session, action, target,
-- the hash of the function's own canonical parameters, verified within five
-- minutes, once.
--
-- Refunds. Two new statuses, awaiting_approval and declined (written from a
-- later migration); awaiting_approval counts as an active refund; one
-- provider refund id per gateway. The tax refund reservation counts declined
-- like failed.
--
-- Payout status changes stamp updated_at (a trigger), so a payout that did
-- not go through is dated whichever writer changed it.
--
-- Stops. stop_payout and stop_payouts_for_refund (M571) are restated to
-- share one stop pass that also serves outside events; a payout stopped by an
-- outside event carries stopped_by_outside_event_id.
--
-- Access follows M481 and M518: private SECURITY DEFINER bodies, EXECUTE for
-- service_role only where a public.svc_* invoker wrapper calls them; the
-- owner-run resolution has no EXECUTE for any app role. No data is changed.
-- Re-running the file changes nothing.
-- ══════════════════════════════════════════════════════════

-- ── 1. Refund statuses, active-refund index, provider refund id ──
ALTER TABLE public.refunds DROP CONSTRAINT IF EXISTS refunds_status_check;
ALTER TABLE public.refunds ADD CONSTRAINT refunds_status_check CHECK (status IN (
  'pending', 'provider_pending', 'provider_ambiguous', 'provider_success_unfinalized', 'success', 'failed',
  'merchant_obligation', 'merchant_settled', 'admin_resolved', 'awaiting_approval', 'declined'));

DROP INDEX IF EXISTS public.idx_refunds_active_execution;
CREATE UNIQUE INDEX idx_refunds_active_execution ON public.refunds (payment_id)
  WHERE status IN ('pending', 'provider_pending', 'provider_ambiguous', 'provider_success_unfinalized', 'awaiting_approval');

DO $m572_provider_ids$
DECLARE v_dupes bigint;
BEGIN
  SELECT count(*) INTO v_dupes FROM (SELECT 1 FROM public.refunds WHERE provider_refund_id IS NOT NULL
    GROUP BY gateway, provider_refund_id HAVING count(*) > 1) d;
  IF v_dupes > 0 THEN
    RAISE EXCEPTION 'M572 refused: % provider refund id(s) used by more than one refund', v_dupes;
  END IF;
END $m572_provider_ids$;
CREATE UNIQUE INDEX IF NOT EXISTS refunds_provider_refund_id_572 ON public.refunds (gateway, provider_refund_id)
  WHERE provider_refund_id IS NOT NULL;

-- ── 2. Step-up actions ──
ALTER TABLE public.admin_step_up_authorizations DROP CONSTRAINT IF EXISTS admin_step_up_authorizations_action_type_check;
ALTER TABLE public.admin_step_up_authorizations ADD CONSTRAINT admin_step_up_authorizations_action_type_check
  CHECK (action_type IN (
    'payout_approve','payout_reject','payout_generate',
    'payout_confirm_settlement','payout_force_settle',
    'provider_config','team_grant','team_revoke','impersonate','refund',
    'reseller_payout_approve','reseller_payout_reject',
    'reseller_payout_mark_paid','reseller_payout_generate',
    'commercial_config','messaging_config','messaging_suspension',
    'business_status','channel_change_execute',
    'passkey_approve','passkey_remove',
    'customer_suspension',
    'admin_broadcast',
    'subscription_admin_action',
    'signin_pause_clear','mfa_factor_remove','two_step_rollout',
    'payout_record_sent','payout_cancel_unsent','refund_record_outside','refund_outside_close',
    'refund_debt_approve','payout_release_withheld','debt_writeoff_prepare','debt_writeoff_approve'
  ));

-- ── 3. Outside refund events ──
CREATE TABLE IF NOT EXISTS public.outside_refund_events (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  gateway text NOT NULL CHECK (btrim(gateway) <> ''),
  provider_refund_id text NOT NULL CHECK (btrim(provider_refund_id) <> ''),
  payment_id uuid NOT NULL REFERENCES public.payments(id),
  business_id uuid NOT NULL REFERENCES public.businesses(id),
  currency text NOT NULL CHECK (currency ~ '^[A-Z]{3}$'),
  amount numeric NOT NULL CHECK (amount > 0),
  taxed boolean NOT NULL,
  state text NOT NULL CHECK (state IN ('deferred', 'reported', 'matched', 'recorded', 'closed')),
  matched_refund_id uuid REFERENCES public.refunds(id),
  recorded_refund_id uuid REFERENCES public.refunds(id),
  decided_by uuid,
  decision_step_up_id uuid UNIQUE,
  close_reason text,
  reported_at timestamptz,
  decided_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT outside_refund_events_provider_key UNIQUE (gateway, provider_refund_id)
);
ALTER TABLE public.outside_refund_events ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON public.outside_refund_events FROM PUBLIC, anon, authenticated, service_role;
GRANT SELECT ON public.outside_refund_events TO service_role;

-- ── 4. Payout columns ──
ALTER TABLE public.business_payouts ADD COLUMN IF NOT EXISTS stopped_by_outside_event_id uuid;
ALTER TABLE public.business_payouts ADD COLUMN IF NOT EXISTS one_sum boolean NOT NULL DEFAULT false;
ALTER TABLE public.business_payouts ADD COLUMN IF NOT EXISTS decision_step_up_id uuid;
DO $m572_payout_constraints$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conrelid = 'public.business_payouts'::regclass
                   AND conname = 'business_payouts_stopped_by_outside_event_id_fkey') THEN
    ALTER TABLE public.business_payouts ADD CONSTRAINT business_payouts_stopped_by_outside_event_id_fkey
      FOREIGN KEY (stopped_by_outside_event_id) REFERENCES public.outside_refund_events(id);
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conrelid = 'public.business_payouts'::regclass
                   AND conname = 'payout_stop_mark_572') THEN
    ALTER TABLE public.business_payouts ADD CONSTRAINT payout_stop_mark_572
      CHECK (num_nonnulls(stopped_by_refund_id, stopped_by_outside_event_id) <= 1
             AND (stopped_by_outside_event_id IS NULL OR status = 'rejected'));
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conrelid = 'public.business_payouts'::regclass
                   AND conname = 'business_payouts_decision_step_up_id_key') THEN
    ALTER TABLE public.business_payouts ADD CONSTRAINT business_payouts_decision_step_up_id_key UNIQUE (decision_step_up_id);
  END IF;
END $m572_payout_constraints$;
-- New payout columns get no column grant: service_role keeps UPDATE on the
-- columns granted by M571 only (checked below).

-- Every status change stamps updated_at, whoever writes it (the app routes,
-- the M571 transfer status functions, these functions), so "money from a
-- payout that did not go through" (F26) can be dated.
CREATE OR REPLACE FUNCTION private.touch_payout_status_change()
 RETURNS trigger
 LANGUAGE plpgsql
 SECURITY INVOKER
 SET search_path TO ''
AS $function$
-- M572: date every payout status change.
BEGIN
  NEW.updated_at := pg_catalog.now();
  RETURN NEW;
END
$function$;
REVOKE ALL ON FUNCTION private.touch_payout_status_change() FROM PUBLIC, anon, authenticated, service_role;
DROP TRIGGER IF EXISTS touch_payout_status_change_572 ON public.business_payouts;
CREATE TRIGGER touch_payout_status_change_572 BEFORE UPDATE ON public.business_payouts
  FOR EACH ROW WHEN (NEW.status IS DISTINCT FROM OLD.status) EXECUTE FUNCTION private.touch_payout_status_change();

-- ── 5. Restated functions: source pins ──
DO $m572_pin$
DECLARE v record;
BEGIN
  FOR v IN SELECT * FROM (VALUES
      ('private.payout_figures(uuid,text,uuid)', 'M572: payout figures',
       '976268611b57e1dc4f375e1183ac3bc7d9115f51b3fe48b3c734966f86e6b73c', 'af6396218607ba213892c9fe8340709a'),
      ('private.stop_payout(uuid,uuid,text,numeric)', 'M572: one stop',
       'c48799afe606a0b2a7dc6d6bd30cadd9f5f35133814afcd6cdd5dfebb654a3c0', '129a77e7310247d3c3f021dc2a5aef5d'),
      ('private.stop_payouts_for_refund(uuid)', 'M572: one stop',
       '096763688f23bb1694ed52e46fd624fcdba5063d9262511c7e4a8148f18bc986', '522a339e19d8a08d81447595584b6233'),
      ('public.reserve_merchant_tax_refund_980(uuid,uuid,numeric,jsonb,uuid,text,uuid,text)', 'M572: declined counts like failed',
       'add8b54f5e680ebb22f6a195655ab0b4a6ffd10cb113d99ee85b5f0ffb94ad80', 'd7e2b3295c545863e60ac672ee8205a8')
    ) AS t(sig, marker, body_sha, def_md5) LOOP
    IF to_regprocedure(v.sig) IS NULL THEN RAISE EXCEPTION 'M572: % is missing', v.sig; END IF;
    CONTINUE WHEN (SELECT prosrc LIKE '%' || v.marker || '%' FROM pg_proc WHERE oid = to_regprocedure(v.sig));
    IF (SELECT encode(sha256(convert_to(prosrc, 'UTF8')), 'hex') FROM pg_proc WHERE oid = to_regprocedure(v.sig)) IS DISTINCT FROM v.body_sha
       OR md5(pg_get_functiondef(to_regprocedure(v.sig))) IS DISTINCT FROM v.def_md5 THEN
      RAISE EXCEPTION 'M572: % source drift', v.sig;
    END IF;
  END LOOP;
END $m572_pin$;

DROP TABLE IF EXISTS pg_temp.m572_before;
CREATE TEMP TABLE m572_before AS
SELECT p.oid::regprocedure::text AS sig, p.prokind, p.prosecdef, p.proconfig, p.proowner, p.proacl::text AS acl, p.pronamespace
FROM pg_proc p WHERE p.oid IN ('private.payout_figures(uuid,text,uuid)'::regprocedure,
                               'private.stop_payout(uuid,uuid,text,numeric)'::regprocedure,
                               'private.stop_payouts_for_refund(uuid)'::regprocedure,
                               'public.reserve_merchant_tax_refund_980(uuid,uuid,numeric,jsonb,uuid,text,uuid,text)'::regprocedure);

-- ── 6. Figures (S3b): reported outside refunds held back ──
CREATE OR REPLACE FUNCTION private.payout_figures(p_business_id uuid, p_currency text, p_payout_id uuid DEFAULT NULL)
 RETURNS jsonb
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO ''
AS $function$
-- M572: payout figures (one sum, with reported outside refunds held back).
DECLARE
  v_sales numeric; v_fees numeric; v_gw numeric; v_lines numeric; v_hold numeric; v_events numeric; v_commit numeric; v_owed numeric;
  p record; v_without numeric; v_later numeric;
  w_sales numeric; w_fees numeric; w_gw numeric; w_lines numeric; w_hold numeric; w_events numeric; w_commit numeric; v_week_end numeric;
  v_result jsonb;
BEGIN
  IF p_business_id IS NULL THEN RAISE EXCEPTION 'payout_figures_business_required'; END IF;
  IF p_currency IS NULL OR p_currency !~ '^[A-Z]{3}$' THEN RAISE EXCEPTION 'payout_figures_currency_required'; END IF;
  PERFORM accounting_private.accounting_business_lock(p_business_id);

  -- Refuse and list, never guess. (Deferred refund exceptions are checked
  -- first: they exist only for enrolled payments, which also mean a hold.)
  IF EXISTS (SELECT 1 FROM public.refund_accounting_exceptions x WHERE x.business_id = p_business_id) THEN
    RETURN jsonb_build_object('refused', 'deferred_refunds');
  END IF;
  IF EXISTS (SELECT 1 FROM public.merchant_accounting_holds h WHERE h.business_id = p_business_id AND h.active)
     OR EXISTS (SELECT 1 FROM public.legacy_refund_accounting_membership m WHERE m.business_id = p_business_id) THEN
    RETURN jsonb_build_object('refused', 'accounting_hold');
  END IF;
  IF EXISTS (SELECT 1 FROM public.platform_fees f LEFT JOIN public.payments pay ON pay.id = f.payment_id
              WHERE f.business_id = p_business_id
                AND (f.is_direct_transfer IS NULL
                     OR (f.is_direct_transfer = false AND (pay.id IS NULL OR pay.business_id IS DISTINCT FROM p_business_id))))
     OR EXISTS (SELECT 1 FROM public.business_payouts b WHERE b.business_id = p_business_id
                  AND (b.currency IS NULL OR b.currency !~ '^[A-Z]{3}$'))
     OR EXISTS (SELECT 1 FROM public.payout_adjustments a WHERE a.business_id = p_business_id
                  AND (a.currency IS NULL OR a.currency !~ '^[A-Z]{3}$')) THEN
    RETURN jsonb_build_object('refused', 'old_records');
  END IF;
  IF EXISTS (SELECT 1 FROM public.platform_fees f JOIN public.payments pay ON pay.id = f.payment_id
              WHERE f.business_id = p_business_id AND f.is_direct_transfer = false
                AND (pay.currency IS NULL OR pay.currency !~ '^[A-Z]{3}$')) THEN
    RETURN jsonb_build_object('refused', 'currency_review');
  END IF;

  -- Owed now.
  SELECT COALESCE(sum(f.transaction_amount), 0), COALESCE(sum(CASE WHEN NOT f.waived THEN f.fee_total ELSE 0 END), 0),
         COALESCE(sum(f.gateway_fee), 0)
    INTO v_sales, v_fees, v_gw
    FROM public.platform_fees f JOIN public.payments pay ON pay.id = f.payment_id
   WHERE f.business_id = p_business_id AND pay.business_id = p_business_id AND pay.currency = p_currency
     AND f.is_direct_transfer = false AND f.refunded_at IS NULL;
  SELECT COALESCE(sum(a.amount), 0) INTO v_lines FROM public.payout_adjustments a
   WHERE a.business_id = p_business_id AND a.currency = p_currency;
  SELECT COALESCE(sum(r.amount), 0) INTO v_hold
    FROM public.refunds r JOIN public.payments pay ON pay.id = r.payment_id
   WHERE r.business_id = p_business_id AND pay.business_id = p_business_id AND pay.currency = p_currency
     AND ((r.status = 'pending' AND r.dispatched_at IS NOT NULL)
          OR r.status IN ('provider_pending', 'provider_ambiguous', 'provider_success_unfinalized'))
     AND EXISTS (SELECT 1 FROM public.platform_fees f WHERE f.payment_id = r.payment_id
                   AND f.business_id = p_business_id AND f.is_direct_transfer = false);
  SELECT COALESCE(sum(e.amount), 0) INTO v_events FROM public.outside_refund_events e
   WHERE e.business_id = p_business_id AND e.currency = p_currency AND e.state = 'reported'
     AND EXISTS (SELECT 1 FROM public.platform_fees f WHERE f.payment_id = e.payment_id
                   AND f.business_id = p_business_id AND f.is_direct_transfer = false);
  v_hold := v_hold + v_events;
  SELECT COALESCE(sum(b.net_amount), 0) INTO v_commit FROM public.business_payouts b
   WHERE b.business_id = p_business_id AND b.currency = p_currency
     AND b.status IN ('paid', 'processing', 'review_required', 'approved', 'pending', 'held');
  v_owed := v_sales - v_fees - v_gw + v_lines - v_hold - v_commit;
  v_result := jsonb_build_object('owed_now', v_owed, 'sales', v_sales, 'platform_fees', v_fees, 'gateway_fees', v_gw,
                                 'lines', v_lines, 'hold_back', v_hold, 'outside_refunds', v_events, 'payouts', v_commit);
  IF p_payout_id IS NULL THEN RETURN v_result; END IF;

  -- For payout P.
  SELECT b.id, b.status, b.net_amount, b.business_id, b.currency,
         COALESCE(b.covered_to, ((b.period_end + 1)::timestamp AT TIME ZONE 'UTC')) AS cut
    INTO p FROM public.business_payouts b WHERE b.id = p_payout_id;
  IF NOT FOUND OR p.business_id IS DISTINCT FROM p_business_id OR p.currency IS DISTINCT FROM p_currency THEN
    RAISE EXCEPTION 'payout_figures_payout_mismatch';
  END IF;
  v_without := v_owed + CASE WHEN p.status IN ('paid', 'processing', 'review_required', 'approved', 'pending', 'held')
                              THEN p.net_amount ELSE 0 END;
  SELECT COALESCE(sum(b.net_amount), 0) INTO v_later FROM public.business_payouts b
   WHERE b.business_id = p_business_id AND b.currency = p_currency AND b.id <> p.id
     AND b.status IN ('pending', 'held', 'approved')
     AND COALESCE(b.covered_to, ((b.period_end + 1)::timestamp AT TIME ZONE 'UTC')) > p.cut;

  SELECT COALESCE(sum(f.transaction_amount), 0), COALESCE(sum(CASE WHEN NOT f.waived THEN f.fee_total ELSE 0 END), 0),
         COALESCE(sum(f.gateway_fee), 0)
    INTO w_sales, w_fees, w_gw
    FROM public.platform_fees f JOIN public.payments pay ON pay.id = f.payment_id
   WHERE f.business_id = p_business_id AND pay.business_id = p_business_id AND pay.currency = p_currency
     AND f.is_direct_transfer = false AND f.refunded_at IS NULL AND f.created_at < p.cut;
  SELECT COALESCE(sum(a.amount), 0) INTO w_lines FROM public.payout_adjustments a
   WHERE a.business_id = p_business_id AND a.currency = p_currency AND a.created_at < p.cut;
  SELECT COALESCE(sum(r.amount), 0) INTO w_hold
    FROM public.refunds r JOIN public.payments pay ON pay.id = r.payment_id
   WHERE r.business_id = p_business_id AND pay.business_id = p_business_id AND pay.currency = p_currency
     AND r.created_at < p.cut
     AND ((r.status = 'pending' AND r.dispatched_at IS NOT NULL)
          OR r.status IN ('provider_pending', 'provider_ambiguous', 'provider_success_unfinalized'))
     AND EXISTS (SELECT 1 FROM public.platform_fees f WHERE f.payment_id = r.payment_id
                   AND f.business_id = p_business_id AND f.is_direct_transfer = false);
  SELECT COALESCE(sum(e.amount), 0) INTO w_events FROM public.outside_refund_events e
   WHERE e.business_id = p_business_id AND e.currency = p_currency AND e.state = 'reported' AND e.created_at < p.cut
     AND EXISTS (SELECT 1 FROM public.platform_fees f WHERE f.payment_id = e.payment_id
                   AND f.business_id = p_business_id AND f.is_direct_transfer = false);
  w_hold := w_hold + w_events;
  SELECT COALESCE(sum(b.net_amount), 0) INTO w_commit FROM public.business_payouts b
   WHERE b.business_id = p_business_id AND b.currency = p_currency AND b.id <> p.id
     AND (b.status IN ('paid', 'processing', 'review_required')
          OR (b.status IN ('pending', 'held', 'approved')
              AND COALESCE(b.covered_to, ((b.period_end + 1)::timestamp AT TIME ZONE 'UTC')) <= p.cut));
  v_week_end := w_sales - w_fees - w_gw + w_lines - w_hold - w_commit;

  RETURN v_result || jsonb_build_object(
    'owed_at_week_end', v_week_end,
    'owed_now_without_payout', v_without,
    'payable', greatest(0, least(v_week_end, v_without + v_later)));
END
$function$;

-- ── 7. One stop for refunds and outside refunds ──
-- Stops one payout: rejected, marked with the refund or the outside event,
-- linked older-style lines released, one audit row. Callers hold the shop lock.
CREATE OR REPLACE FUNCTION private.stop_payout_any(p_payout_id uuid, p_refund_id uuid, p_event_id uuid, p_cause text, p_figure numeric)
 RETURNS boolean
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO ''
AS $function$
-- M572: stop a payout for a refund or an outside refund event.
DECLARE v record; v_actor uuid;
BEGIN
  IF num_nonnulls(p_refund_id, p_event_id) <> 1 THEN RAISE EXCEPTION 'stop_payout_cause_required'; END IF;
  SELECT b.id, b.business_id, b.currency, b.status, b.net_amount INTO v
    FROM public.business_payouts b WHERE b.id = p_payout_id FOR UPDATE;
  IF NOT FOUND OR v.status NOT IN ('pending', 'held', 'approved') THEN RETURN false; END IF;
  UPDATE public.business_payouts
     SET status = 'rejected', stopped_by_refund_id = p_refund_id, stopped_by_outside_event_id = p_event_id,
         rejected_reason = 'stopped_by_refund', updated_at = now()
   WHERE id = p_payout_id;
  UPDATE public.payout_adjustments SET applied_to_payout_id = NULL WHERE applied_to_payout_id = p_payout_id;
  IF p_refund_id IS NOT NULL THEN
    SELECT pr.id INTO v_actor FROM public.refunds r JOIN public.profiles pr ON pr.id = r.initiated_by WHERE r.id = p_refund_id;
  END IF;
  INSERT INTO public.admin_audit_logs (actor_id, action, entity_type, entity_id, details)
  VALUES (v_actor, CASE WHEN p_refund_id IS NOT NULL THEN 'payout_stopped_by_refund' ELSE 'payout_stopped_by_outside_refund' END,
          'business_payout', p_payout_id,
          jsonb_build_object('refund_id', p_refund_id, 'outside_event_id', p_event_id, 'business_id', v.business_id,
                             'currency', v.currency, 'old_status', v.status, 'old_amount', v.net_amount,
                             'cause', p_cause, 'figure', p_figure));
  RETURN true;
END
$function$;

CREATE OR REPLACE FUNCTION private.stop_payout(p_payout_id uuid, p_refund_id uuid, p_cause text, p_figure numeric)
 RETURNS boolean
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO ''
AS $function$
-- M572: one stop for refunds and outside refunds (private.stop_payout_any).
BEGIN
  RETURN private.stop_payout_any(p_payout_id, p_refund_id, NULL, p_cause, p_figure);
END
$function$;

-- The stop test of the plan (§2.2) for one shop and currency, caused by a
-- refund or by an outside refund event.
CREATE OR REPLACE FUNCTION private.stop_pass(p_business_id uuid, p_currency text, p_refund_id uuid, p_event_id uuid)
 RETURNS integer
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO ''
AS $function$
-- M572: the stop pass.
DECLARE f jsonb; q record; n integer := 0;
BEGIN
  PERFORM accounting_private.accounting_business_lock(p_business_id);
  IF p_currency IS NULL OR p_currency !~ '^[A-Z]{3}$' THEN
    f := jsonb_build_object('refused', 'currency_review');
  ELSE
    f := private.payout_figures(p_business_id, p_currency);
  END IF;
  IF f ? 'refused' THEN
    -- The figures cannot be trusted: stop what may still be stopped under any
    -- hold (pending and held), in this currency or, if it is not known, in
    -- every currency.
    FOR q IN SELECT b.id FROM public.business_payouts b
              WHERE b.business_id = p_business_id AND b.status IN ('pending', 'held')
                AND (p_currency IS NULL OR p_currency !~ '^[A-Z]{3}$' OR b.currency = p_currency)
              ORDER BY b.created_at, b.id LOOP
      IF private.stop_payout_any(q.id, p_refund_id, p_event_id, 'figures_refused:' || (f->>'refused'), NULL) THEN n := n + 1; END IF;
    END LOOP;
    RETURN n;
  END IF;

  -- Oldest first: each open payout within its own payable.
  FOR q IN SELECT b.id FROM public.business_payouts b
            WHERE b.business_id = p_business_id AND b.currency = p_currency
              AND (b.status IN ('pending', 'held') OR (b.status = 'approved' AND b.transfer_method IS NULL))
            ORDER BY COALESCE(b.covered_to, ((b.period_end + 1)::timestamp AT TIME ZONE 'UTC')), b.created_at, b.id LOOP
    f := private.payout_figures(p_business_id, p_currency, q.id);
    IF (SELECT b.net_amount FROM public.business_payouts b WHERE b.id = q.id) > (f->>'payable')::numeric THEN
      IF private.stop_payout_any(q.id, p_refund_id, p_event_id, 'over_payable', (f->>'payable')::numeric) THEN n := n + 1; END IF;
    END IF;
  END LOOP;

  -- Then all together within owed now: stop the newest first.
  LOOP
    f := private.payout_figures(p_business_id, p_currency);
    EXIT WHEN (f->>'owed_now')::numeric >= 0;
    SELECT b.id INTO q FROM public.business_payouts b
     WHERE b.business_id = p_business_id AND b.currency = p_currency
       AND (b.status IN ('pending', 'held') OR (b.status = 'approved' AND b.transfer_method IS NULL))
     ORDER BY COALESCE(b.covered_to, ((b.period_end + 1)::timestamp AT TIME ZONE 'UTC')) DESC, b.created_at DESC, b.id DESC
     LIMIT 1;
    EXIT WHEN NOT FOUND;
    IF private.stop_payout_any(q.id, p_refund_id, p_event_id, 'over_owed_now', (f->>'owed_now')::numeric) THEN n := n + 1; ELSE EXIT; END IF;
  END LOOP;
  RETURN n;
END
$function$;

CREATE OR REPLACE FUNCTION private.stop_payouts_for_refund(p_refund_id uuid)
 RETURNS integer
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO ''
AS $function$
-- M572: one stop for refunds and outside refunds (private.stop_pass).
DECLARE r record; v_currency text;
BEGIN
  SELECT x.id, x.business_id, x.payment_id INTO r FROM public.refunds x WHERE x.id = p_refund_id;
  IF NOT FOUND THEN RETURN 0; END IF;
  -- Waaiio-held is decided by the sale's own fee row.
  IF NOT EXISTS (SELECT 1 FROM public.platform_fees fr WHERE fr.payment_id = r.payment_id
                   AND fr.business_id = r.business_id AND fr.is_direct_transfer = false) THEN
    RETURN 0;
  END IF;
  SELECT pay.currency INTO v_currency FROM public.payments pay WHERE pay.id = r.payment_id;
  RETURN private.stop_pass(r.business_id, v_currency, r.id, NULL);
END
$function$;

CREATE OR REPLACE FUNCTION private.stop_payouts_for_event(p_event_id uuid)
 RETURNS integer
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO ''
AS $function$
-- M572: stop for a reported outside refund event.
DECLARE e record;
BEGIN
  SELECT x.id, x.business_id, x.payment_id, x.currency INTO e FROM public.outside_refund_events x WHERE x.id = p_event_id;
  IF NOT FOUND THEN RETURN 0; END IF;
  IF NOT EXISTS (SELECT 1 FROM public.platform_fees fr WHERE fr.payment_id = e.payment_id
                   AND fr.business_id = e.business_id AND fr.is_direct_transfer = false) THEN
    RETURN 0;
  END IF;
  RETURN private.stop_pass(e.business_id, e.currency, NULL, e.id);
END
$function$;

-- ── 8. Tax refund reservation: declined counts like failed ──
CREATE OR REPLACE FUNCTION public.reserve_merchant_tax_refund_980(p_payment_id uuid, p_business_id uuid, p_amount numeric, p_selection jsonb, p_request_id uuid, p_reason text, p_initiated_by uuid, p_initiated_by_role text)
 RETURNS jsonb
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'pg_catalog', 'extensions'
AS $function$
-- M572: declined counts like failed; awaiting_approval is in flight.
DECLARE p public.payments%ROWTYPE; source jsonb; snapshot jsonb; remaining numeric; selection jsonb;
  original jsonb; paid_line jsonb; chosen jsonb; line_id text; quantity numeric; previous_quantity numeric;
  refund_gross numeric; refund_tax numeric; prior_gross numeric; prior_tax numeric;
  lines jsonb:='[]'; quantities jsonb:='{}'; allocation jsonb; total_gross numeric:=0; total_tax numeric:=0;
  existing record; refund_id uuid; ledger_id uuid; mode text; direct_split boolean; original_payment public.payments%ROWTYPE;
BEGIN
  IF p_business_id IS NULL OR p_initiated_by IS NULL OR p_initiated_by_role IS NULL OR p_initiated_by_role NOT IN ('business','admin')
    OR p_amount IS NULL OR p_amount::text IN ('NaN','Infinity','-Infinity') OR p_amount<0 OR p_amount*100>9007199254740991 OR p_amount*100<>trunc(p_amount*100) THEN RAISE EXCEPTION 'invalid_tax_refund'; END IF;
  PERFORM accounting_private.accounting_business_lock(p_business_id);
  SELECT * INTO original_payment FROM public.payments WHERE id=p_payment_id;
  IF NOT FOUND OR original_payment.business_id IS DISTINCT FROM p_business_id THEN RAISE EXCEPTION 'tax_refund_business_mismatch'; END IF;
  source:=private.tax_980_source(to_jsonb(original_payment),true);
  SELECT * INTO p FROM public.payments WHERE id=p_payment_id FOR UPDATE;
  IF source IS NULL OR p.tax_allocation IS NULL THEN RETURN jsonb_build_object('taxable',false); END IF;
  IF p.status NOT IN ('success','refunded') THEN RAISE EXCEPTION 'tax_payment_not_refundable'; END IF;
  snapshot:=source->'snapshot';
  selection:=COALESCE(p_selection,jsonb_build_object('mode','full'));
  mode:=selection->>'mode';
  IF jsonb_typeof(selection)<>'object' OR mode IS NULL OR mode NOT IN ('full','items','lines') THEN RAISE EXCEPTION 'invalid_tax_refund_selection'; END IF;
  IF mode='full' THEN selection:=jsonb_build_object('mode','full');
  ELSE
    IF p_request_id IS NULL THEN RAISE EXCEPTION 'tax_refund_request_id_required'; END IF;
    IF jsonb_typeof(selection->mode)<>'array' OR jsonb_array_length(selection->mode) NOT BETWEEN 1 AND 200 THEN RAISE EXCEPTION 'invalid_tax_refund_selection'; END IF;
    IF (SELECT count(*) FROM jsonb_array_elements(selection->mode)) <>
      (SELECT count(DISTINCT x->>'id') FROM jsonb_array_elements(selection->mode) x) THEN RAISE EXCEPTION 'duplicate_tax_refund_line'; END IF;
    IF EXISTS (SELECT 1 FROM jsonb_array_elements(selection->mode) x WHERE NOT EXISTS
      (SELECT 1 FROM jsonb_array_elements(snapshot->'lines') l WHERE l->>'id'=x->>'id')) THEN RAISE EXCEPTION 'unknown_tax_refund_line'; END IF;
    SELECT jsonb_build_object('mode',mode,mode,jsonb_agg(x ORDER BY x->>'id')) INTO selection FROM jsonb_array_elements(selection->mode) x;
  END IF;
  IF p_request_id IS NOT NULL THEN
    SELECT l.*,r.status refund_status INTO existing FROM public.merchant_tax_refund_ledger l LEFT JOIN public.refunds r ON r.id=l.refund_id
      WHERE l.business_id=p_business_id AND l.request_id=p_request_id;
    IF FOUND THEN
      IF existing.payment_id IS DISTINCT FROM p_payment_id OR existing.selection IS DISTINCT FROM selection
        OR (existing.allocation->>'grossAmount')::numeric IS DISTINCT FROM p_amount*100 THEN RAISE EXCEPTION 'tax_refund_request_mismatch'; END IF;
      RETURN jsonb_build_object('taxable',true,'reused',true,'refund_id',existing.refund_id,'return_id',existing.id,'zero_value',existing.zero_value,'status',COALESCE(existing.refund_status,'success'));
    END IF;
  END IF;
  SELECT r.id,r.amount,l.selection INTO existing FROM public.refunds r JOIN public.merchant_tax_refund_ledger l ON l.refund_id=r.id
    WHERE r.payment_id=p_payment_id AND r.status NOT IN ('failed','declined','success') LIMIT 1;
  IF FOUND THEN
    IF existing.amount=p_amount AND existing.selection=selection THEN
      RETURN jsonb_build_object('taxable',true,'reused',true,'refund_id',existing.id,'zero_value',false);
    END IF;
    RAISE EXCEPTION 'tax_refund_unresolved';
  END IF;
  FOR paid_line IN SELECT x FROM jsonb_array_elements(p.tax_allocation->'lines') x LOOP
    line_id:=paid_line->>'id';
    SELECT COALESCE(sum((x->>'grossAmount')::numeric),0),COALESCE(sum((x->>'taxAmount')::numeric),0) INTO prior_gross,prior_tax
      FROM public.merchant_tax_refund_ledger l LEFT JOIN public.refunds r ON r.id=l.refund_id,
        LATERAL jsonb_array_elements(l.allocation->'lines') x
      WHERE l.payment_id=p.id AND (l.zero_value OR r.status NOT IN ('failed','declined')) AND x->>'id'=line_id;
    remaining:=(paid_line->>'grossAmount')::numeric-prior_gross;
    IF mode='full' THEN refund_gross:=remaining;
    ELSE
      SELECT x INTO chosen FROM jsonb_array_elements(selection->mode) x WHERE x->>'id'=line_id;
      IF chosen IS NULL THEN CONTINUE; END IF;
      IF mode='lines' THEN
        IF jsonb_typeof(chosen->'grossAmount') IS DISTINCT FROM 'number' THEN RAISE EXCEPTION 'invalid_tax_refund_amount'; END IF;
        refund_gross:=(chosen->>'grossAmount')::numeric;
        IF refund_gross<=0 OR refund_gross<>trunc(refund_gross) THEN RAISE EXCEPTION 'invalid_tax_refund_amount'; END IF;
      ELSE
        IF jsonb_typeof(chosen->'quantity') IS DISTINCT FROM 'number' THEN RAISE EXCEPTION 'invalid_tax_refund_quantity'; END IF;
        quantity:=(chosen->>'quantity')::numeric;
        IF quantity<=0 OR quantity<>trunc(quantity) THEN RAISE EXCEPTION 'invalid_tax_refund_quantity'; END IF;
        SELECT x INTO original FROM jsonb_array_elements(snapshot->'lines') x WHERE x->>'id'=line_id;
        SELECT COALESCE(sum((l.quantities->>line_id)::numeric),0) INTO previous_quantity
          FROM public.merchant_tax_refund_ledger l LEFT JOIN public.refunds r ON r.id=l.refund_id
          WHERE l.business_id=p_business_id AND l.entity_kind=source->>'kind' AND l.entity_id=(source->>'id')::uuid
            AND (l.zero_value OR r.status NOT IN ('failed','declined'));
        IF previous_quantity+quantity>(original->>'quantity')::numeric THEN RAISE EXCEPTION 'tax_return_quantity_exceeded'; END IF;
        refund_gross:=round((original->>'grossAmount')::numeric*(previous_quantity+quantity)/(original->>'quantity')::numeric)
          -round((original->>'grossAmount')::numeric*previous_quantity/(original->>'quantity')::numeric);
        quantities:=quantities||jsonb_build_object(line_id,quantity);
      END IF;
    END IF;
    IF refund_gross<0 OR refund_gross>remaining THEN RAISE EXCEPTION 'tax_refund_exceeds_paid_line'; END IF;
    IF (paid_line->>'grossAmount')::numeric=0 THEN refund_tax:=0;
    ELSE refund_tax:=round((prior_gross+refund_gross)*(paid_line->>'taxAmount')::numeric/(paid_line->>'grossAmount')::numeric)-prior_tax; END IF;
    IF refund_tax<0 OR refund_tax>refund_gross OR refund_tax>(paid_line->>'taxAmount')::numeric-prior_tax THEN RAISE EXCEPTION 'tax_refund_allocation_invalid'; END IF;
    lines:=lines||jsonb_build_array(jsonb_build_object('id',line_id,'grossAmount',refund_gross,'taxAmount',refund_tax,'netAmount',refund_gross-refund_tax));
    total_gross:=total_gross+refund_gross; total_tax:=total_tax+refund_tax;
  END LOOP;
  IF total_gross IS DISTINCT FROM p_amount*100 THEN RAISE EXCEPTION 'tax_refund_amount_changed'; END IF;
  IF total_gross=0 AND (mode<>'items' OR quantities='{}') THEN RAISE EXCEPTION 'tax_refund_empty'; END IF;
  allocation:=jsonb_build_object('version',1,'currency',p.currency,'lines',lines,'grossAmount',total_gross,'taxAmount',total_tax,'netAmount',total_gross-total_tax);
  IF total_gross>0 THEN refund_id:=gen_random_uuid(); END IF;
  INSERT INTO public.merchant_tax_refund_ledger(refund_id,payment_id,business_id,entity_kind,entity_id,selection,request_id,quantities,allocation,zero_value)
    VALUES(refund_id,p.id,p_business_id,source->>'kind',(source->>'id')::uuid,selection,p_request_id,quantities,allocation,total_gross=0)
    RETURNING id INTO ledger_id;
  IF total_gross=0 THEN RETURN jsonb_build_object('taxable',true,'zero_value',true,'return_id',ledger_id,'status','success'); END IF;
  SELECT payout_mode='direct_split' INTO direct_split FROM public.businesses WHERE id=p_business_id;
  INSERT INTO public.refunds(id,payment_id,business_id,amount,reason,status,gateway,refund_type,is_direct_split,
    initiated_by,initiated_by_role,connect_account_id,provider_connection_id,tax_allocation)
  VALUES(refund_id,p.id,p_business_id,total_gross/100,p_reason,'pending',p.gateway,CASE WHEN mode='full' THEN 'full' ELSE 'partial' END,
    COALESCE(direct_split,false),p_initiated_by,p_initiated_by_role,p.metadata->>'connect_account_id',p.metadata->>'provider_connection_id',allocation);
  RETURN jsonb_build_object('taxable',true,'zero_value',false,'reused',false,'refund_id',refund_id,'allocation',allocation);
END $function$;

-- ── 9. Step-up consumed inside the function (M496 pattern) ──
CREATE OR REPLACE FUNCTION private.consume_admin_step_up(p_step_up_id uuid, p_admin_id uuid, p_session_id text, p_action text, p_target text, p_canonical text)
 RETURNS void
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO ''
AS $function$
-- M572: one step-up, consumed once, bound to admin, session, action, target and parameters.
DECLARE v public.admin_step_up_authorizations%ROWTYPE;
BEGIN
  IF p_step_up_id IS NULL OR p_admin_id IS NULL OR p_session_id IS NULL OR btrim(p_session_id) = '' OR p_canonical IS NULL THEN
    RAISE EXCEPTION 'step_up_invalid';
  END IF;
  SELECT * INTO v FROM public.admin_step_up_authorizations WHERE id = p_step_up_id FOR UPDATE;
  IF NOT FOUND
     OR v.admin_user_id IS DISTINCT FROM p_admin_id OR v.session_id IS DISTINCT FROM p_session_id
     OR v.action_type IS DISTINCT FROM p_action OR v.target_id IS DISTINCT FROM p_target
     OR v.params_hash IS DISTINCT FROM encode(pg_catalog.sha256(convert_to(p_canonical, 'UTF8')), 'hex') THEN
    RAISE EXCEPTION 'step_up_invalid';
  END IF;
  IF v.consumed_at IS NOT NULL THEN RAISE EXCEPTION 'step_up_consumed'; END IF;
  IF v.verified_at IS NULL OR v.verified_at < now() - interval '5 minutes' OR v.expires_at <= now() THEN
    RAISE EXCEPTION 'step_up_stale';
  END IF;
  UPDATE public.admin_step_up_authorizations SET consumed_at = now() WHERE id = p_step_up_id AND consumed_at IS NULL;
END
$function$;

-- ── 10. Create a payout (S4) ──
CREATE OR REPLACE FUNCTION private.create_payout(p jsonb)
 RETURNS jsonb
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO ''
AS $function$
-- M572: create a payout for finished weeks from the one sum.
DECLARE
  v_business uuid := (p->>'business_id')::uuid; v_currency text := p->>'currency';
  v_from timestamptz := (p->>'covered_from')::timestamptz; v_to timestamptz := (p->>'covered_to')::timestamptz;
  v_mode text; v_status text := p->>'status'; v_hold_reason text; v_last_one_sum timestamptz;
  v_id uuid; f jsonb; v_payable numeric; v_gross numeric; v_fees numeric; v_gw numeric;
BEGIN
  IF v_business IS NULL OR v_currency IS NULL OR v_currency !~ '^[A-Z]{3}$' THEN RAISE EXCEPTION 'payout_create_refused: invalid_request'; END IF;
  IF p->>'period_start' IS NULL OR p->>'period_end' IS NULL OR (p->>'period_start')::date > (p->>'period_end')::date
     OR v_from IS NULL OR v_to IS NULL OR v_from >= v_to THEN
    RAISE EXCEPTION 'payout_create_refused: period_required';
  END IF;
  IF v_to > now() THEN RAISE EXCEPTION 'payout_create_refused: week_not_finished'; END IF;
  IF v_status IS NULL OR v_status NOT IN ('pending', 'held') OR jsonb_typeof(COALESCE(p->'flags', '[]'::jsonb)) <> 'array' THEN
    RAISE EXCEPTION 'payout_create_refused: invalid_state';
  END IF;
  PERFORM accounting_private.accounting_business_lock(v_business);
  SELECT b.payout_mode INTO v_mode FROM public.businesses b WHERE b.id = v_business AND b.status = 'active';
  IF NOT FOUND THEN RAISE EXCEPTION 'payout_create_refused: shop_not_active'; END IF;
  IF p->>'payout_account_id' IS NOT NULL AND NOT EXISTS (SELECT 1 FROM public.payout_accounts a
       WHERE a.id = (p->>'payout_account_id')::uuid AND a.business_id = v_business AND a.is_active) THEN
    RAISE EXCEPTION 'payout_create_refused: account_mismatch';
  END IF;
  f := private.payout_figures(v_business, v_currency);
  IF f ? 'refused' THEN RAISE EXCEPTION 'payout_create_refused: %', f->>'refused'; END IF;

  -- A week is made once; a stopped payout does not count, unless what stopped it is unfinished.
  IF EXISTS (SELECT 1 FROM public.business_payouts b
              WHERE b.business_id = v_business AND b.currency = v_currency
                AND b.stopped_by_refund_id IS NULL AND b.stopped_by_outside_event_id IS NULL
                AND COALESCE(b.covered_from, (b.period_start::timestamp AT TIME ZONE 'UTC')) < v_to
                AND COALESCE(b.covered_to, ((b.period_end + 1)::timestamp AT TIME ZONE 'UTC')) > v_from) THEN
    RAISE EXCEPTION 'payout_create_refused: week_exists';
  END IF;
  IF EXISTS (SELECT 1 FROM public.business_payouts b
              LEFT JOIN public.refunds r ON r.id = b.stopped_by_refund_id
              LEFT JOIN public.outside_refund_events e ON e.id = b.stopped_by_outside_event_id
              WHERE b.business_id = v_business AND b.currency = v_currency
                AND COALESCE(b.covered_from, (b.period_start::timestamp AT TIME ZONE 'UTC')) < v_to
                AND COALESCE(b.covered_to, ((b.period_end + 1)::timestamp AT TIME ZONE 'UTC')) > v_from
                AND (r.status IN ('pending', 'provider_pending', 'provider_ambiguous', 'provider_success_unfinalized', 'awaiting_approval')
                     OR e.state IN ('deferred', 'reported'))) THEN
    RAISE EXCEPTION 'payout_create_refused: refund_unfinished';
  END IF;

  -- Held: a shop now on split (B22); the first payout under this sum (F31);
  -- money from a payout that did not go through (F26).
  SELECT max(b.created_at) INTO v_last_one_sum FROM public.business_payouts b
   WHERE b.business_id = v_business AND b.currency = v_currency AND b.one_sum
     AND b.stopped_by_refund_id IS NULL AND b.stopped_by_outside_event_id IS NULL;
  IF v_last_one_sum IS NULL THEN
    v_status := 'held'; v_hold_reason := 'first_payout_new_sum';
  ELSIF EXISTS (SELECT 1 FROM public.business_payouts b
                 WHERE b.business_id = v_business AND b.currency = v_currency AND b.status IN ('rejected', 'failed')
                   AND b.stopped_by_refund_id IS NULL AND b.stopped_by_outside_event_id IS NULL
                   AND b.updated_at > v_last_one_sum) THEN
    v_status := 'held'; v_hold_reason := 'payout_did_not_go_through';
  END IF;
  IF v_mode IS DISTINCT FROM 'platform_managed' THEN v_status := 'held'; END IF;

  -- Sales and fees of its own dates.
  SELECT COALESCE(sum(fr.transaction_amount), 0), COALESCE(sum(CASE WHEN NOT fr.waived THEN fr.fee_total ELSE 0 END), 0),
         COALESCE(sum(fr.gateway_fee), 0)
    INTO v_gross, v_fees, v_gw
    FROM public.platform_fees fr JOIN public.payments pay ON pay.id = fr.payment_id
   WHERE fr.business_id = v_business AND pay.business_id = v_business AND pay.currency = v_currency
     AND fr.is_direct_transfer = false AND fr.refunded_at IS NULL AND fr.created_at >= v_from AND fr.created_at < v_to;

  INSERT INTO public.business_payouts (business_id, payout_account_id, period_start, period_end, covered_from, covered_to,
    gross_amount, platform_fee, gateway_fee, net_amount, currency, status, flags, auto_generated, one_sum, hold_reason)
  VALUES (v_business, (p->>'payout_account_id')::uuid, (p->>'period_start')::date, (p->>'period_end')::date, v_from, v_to,
    v_gross, v_fees, v_gw, 0, v_currency, v_status, COALESCE(p->'flags', '[]'::jsonb), COALESCE((p->>'auto_generated')::boolean, false),
    true, v_hold_reason)
  RETURNING id INTO v_id;
  v_payable := (private.payout_figures(v_business, v_currency, v_id)->>'payable')::numeric;
  IF v_payable <= 0 THEN RAISE EXCEPTION 'payout_create_refused: nothing_to_pay'; END IF;
  IF p ? 'net_amount' AND (p->>'net_amount')::numeric IS DISTINCT FROM v_payable THEN
    RAISE EXCEPTION 'payout_create_refused: figure_changed';
  END IF;
  UPDATE public.business_payouts SET net_amount = v_payable WHERE id = v_id;
  RETURN jsonb_build_object('payout_id', v_id, 'status', v_status, 'hold_reason', v_hold_reason, 'net_amount', v_payable,
                            'gross_amount', v_gross, 'platform_fee', v_fees, 'gateway_fee', v_gw);
END
$function$;

-- ── 11. Record sent / cancel unsent (S7) ──
-- An approved bank payout that confirm would refuse: more than owed now
-- without it, or figures refused. Returns the shortfall (or NULL when refused).
CREATE OR REPLACE FUNCTION private.unconfirmable_shortfall(p_payout_id uuid)
 RETURNS numeric
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO ''
AS $function$
-- M572: whether confirm would refuse this approved bank payout.
DECLARE b record; f jsonb;
BEGIN
  SELECT x.business_id, x.currency, x.net_amount, x.status, x.transfer_method INTO b
    FROM public.business_payouts x WHERE x.id = p_payout_id;
  IF NOT FOUND OR b.status <> 'approved' OR b.transfer_method IS DISTINCT FROM 'manual_bank' THEN
    RAISE EXCEPTION 'payout_not_approved_bank';
  END IF;
  IF b.currency IS NULL OR b.currency !~ '^[A-Z]{3}$' THEN RETURN b.net_amount; END IF;
  f := private.payout_figures(b.business_id, b.currency, p_payout_id);
  IF f ? 'refused' THEN
    IF f->>'refused' = 'accounting_hold' THEN RAISE EXCEPTION 'merchant_accounting_held'; END IF;
    RETURN b.net_amount;
  END IF;
  IF b.net_amount <= (f->>'owed_now_without_payout')::numeric THEN RAISE EXCEPTION 'payout_confirm_would_pass'; END IF;
  RETURN b.net_amount - (f->>'owed_now_without_payout')::numeric;
END
$function$;

CREATE OR REPLACE FUNCTION private.record_payout_sent(p_payout_id uuid, p_admin_id uuid, p_session_id text, p_step_up_id uuid, p_reference text, p_attestation boolean)
 RETURNS jsonb
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO ''
AS $function$
-- M572: "I already sent it" for an approved bank payout that confirm refuses.
DECLARE v_business uuid; v_ref text := btrim(p_reference); v_shortfall numeric;
BEGIN
  IF p_attestation IS NOT TRUE THEN RAISE EXCEPTION 'attestation_required'; END IF;
  IF v_ref IS NULL OR char_length(v_ref) NOT BETWEEN 1 AND 100 THEN RAISE EXCEPTION 'transfer_reference_required'; END IF;
  SELECT b.business_id INTO v_business FROM public.business_payouts b WHERE b.id = p_payout_id;
  IF NOT FOUND THEN RAISE EXCEPTION 'payout_not_found'; END IF;
  PERFORM accounting_private.accounting_business_lock(v_business);
  PERFORM 1 FROM public.business_payouts b WHERE b.id = p_payout_id FOR UPDATE;
  v_shortfall := private.unconfirmable_shortfall(p_payout_id);
  PERFORM private.consume_admin_step_up(p_step_up_id, p_admin_id, p_session_id, 'payout_record_sent', p_payout_id::text,
    '{"attestation":true,"reference":' || to_json(v_ref)::text || '}');
  UPDATE public.business_payouts
     SET status = 'paid', transfer_reference = v_ref, paid_at = now(), updated_at = now(), decision_step_up_id = p_step_up_id
   WHERE id = p_payout_id;
  INSERT INTO public.admin_audit_logs (actor_id, action, entity_type, entity_id, details)
  VALUES ((SELECT pr.id FROM public.profiles pr WHERE pr.id = p_admin_id), 'payout_recorded_sent', 'business_payout', p_payout_id,
          jsonb_build_object('business_id', v_business, 'transfer_reference', v_ref, 'shortfall', v_shortfall,
                             'step_up_id', p_step_up_id, 'attestation', 'Admin attested that the bank transfer was already sent'));
  RETURN jsonb_build_object('status', 'paid', 'shortfall', v_shortfall);
END
$function$;

CREATE OR REPLACE FUNCTION private.cancel_unsent_payout(p_payout_id uuid, p_admin_id uuid, p_session_id text, p_step_up_id uuid, p_reason text, p_attestation boolean)
 RETURNS jsonb
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO ''
AS $function$
-- M572: "I have not sent it" for an approved bank payout that confirm refuses: stop and rebuild.
DECLARE v_business uuid; v_currency text; v_reason text := btrim(p_reason); v_shortfall numeric; v_refund uuid; v_event uuid; v_stopped boolean;
BEGIN
  IF p_attestation IS NOT TRUE THEN RAISE EXCEPTION 'attestation_required'; END IF;
  IF v_reason IS NULL OR char_length(v_reason) NOT BETWEEN 1 AND 500 THEN RAISE EXCEPTION 'reason_required'; END IF;
  SELECT b.business_id, b.currency INTO v_business, v_currency FROM public.business_payouts b WHERE b.id = p_payout_id;
  IF NOT FOUND THEN RAISE EXCEPTION 'payout_not_found'; END IF;
  PERFORM accounting_private.accounting_business_lock(v_business);
  PERFORM 1 FROM public.business_payouts b WHERE b.id = p_payout_id FOR UPDATE;
  v_shortfall := private.unconfirmable_shortfall(p_payout_id);
  PERFORM private.consume_admin_step_up(p_step_up_id, p_admin_id, p_session_id, 'payout_cancel_unsent', p_payout_id::text,
    '{"attestation":true,"reason":' || to_json(v_reason)::text || '}');
  SELECT r.id INTO v_refund FROM public.refunds r JOIN public.payments pay ON pay.id = r.payment_id
   WHERE r.business_id = v_business AND pay.currency = v_currency
     AND EXISTS (SELECT 1 FROM public.platform_fees fr WHERE fr.payment_id = r.payment_id
                   AND fr.business_id = v_business AND fr.is_direct_transfer = false)
   ORDER BY r.created_at DESC, r.id DESC LIMIT 1;
  -- With no refund, an outside refund event of a held sale is the cause, so
  -- the payout is still marked as stopped and its week can be rebuilt.
  IF v_refund IS NULL THEN
    SELECT e.id INTO v_event FROM public.outside_refund_events e
     WHERE e.business_id = v_business AND e.currency = v_currency
       AND EXISTS (SELECT 1 FROM public.platform_fees fr WHERE fr.payment_id = e.payment_id
                     AND fr.business_id = v_business AND fr.is_direct_transfer = false)
     ORDER BY e.created_at DESC, e.id DESC LIMIT 1;
  END IF;
  IF v_refund IS NOT NULL OR v_event IS NOT NULL THEN
    v_stopped := private.stop_payout_any(p_payout_id, v_refund, v_event, 'cancel_unsent', v_shortfall);
  ELSE
    UPDATE public.business_payouts SET status = 'rejected', rejected_reason = 'not_sent', updated_at = now() WHERE id = p_payout_id;
    UPDATE public.payout_adjustments SET applied_to_payout_id = NULL WHERE applied_to_payout_id = p_payout_id;
    v_stopped := false;
  END IF;
  UPDATE public.business_payouts SET decision_step_up_id = p_step_up_id WHERE id = p_payout_id;
  INSERT INTO public.admin_audit_logs (actor_id, action, entity_type, entity_id, details)
  VALUES ((SELECT pr.id FROM public.profiles pr WHERE pr.id = p_admin_id), 'payout_cancelled_unsent', 'business_payout', p_payout_id,
          jsonb_build_object('business_id', v_business, 'reason', v_reason, 'shortfall', v_shortfall, 'stopped', v_stopped,
                             'step_up_id', p_step_up_id, 'attestation', 'Admin attested that the bank transfer was not sent'));
  RETURN jsonb_build_object('status', 'rejected', 'stopped', v_stopped);
END
$function$;

-- ── 12. Outside refunds (S10) ──
-- Active in-app refund on a payment.
CREATE OR REPLACE FUNCTION private.payment_has_active_refund(p_payment_id uuid)
 RETURNS boolean
 LANGUAGE sql
 STABLE
 SECURITY DEFINER
 SET search_path TO ''
AS $function$
  -- M572: an in-app refund still in progress on this payment.
  SELECT EXISTS (SELECT 1 FROM public.refunds r WHERE r.payment_id = p_payment_id
                   AND r.status IN ('pending', 'provider_pending', 'provider_ambiguous', 'provider_success_unfinalized', 'awaiting_approval'));
$function$;

CREATE OR REPLACE FUNCTION private.report_outside_refund(p_gateway text, p_provider_refund_id text, p_payment_id uuid, p_amount numeric)
 RETURNS jsonb
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO ''
AS $function$
-- M572: store a verified provider refund event of a Waaiio-held sale, once.
DECLARE pay record; e record; v_refund uuid; v_state text; v_id uuid;
BEGIN
  IF p_gateway IS NULL OR btrim(p_gateway) = '' OR p_provider_refund_id IS NULL OR btrim(p_provider_refund_id) = ''
     OR p_payment_id IS NULL OR p_amount IS NULL OR p_amount <= 0 THEN
    RAISE EXCEPTION 'outside_refund_invalid';
  END IF;
  SELECT x.id, x.business_id, x.currency, x.tax_allocation IS NOT NULL AS taxed INTO pay FROM public.payments x WHERE x.id = p_payment_id;
  IF NOT FOUND THEN RAISE EXCEPTION 'outside_refund_payment_not_found'; END IF;
  -- Waaiio-held is decided by the sale's own fee row; others keep today's handling.
  IF NOT EXISTS (SELECT 1 FROM public.platform_fees fr WHERE fr.payment_id = pay.id
                   AND fr.business_id = pay.business_id AND fr.is_direct_transfer = false) THEN
    RETURN jsonb_build_object('state', 'not_held');
  END IF;
  IF pay.currency IS NULL OR pay.currency !~ '^[A-Z]{3}$' THEN RAISE EXCEPTION 'outside_refund_currency_review'; END IF;
  PERFORM accounting_private.accounting_business_lock(pay.business_id);
  SELECT x.id, x.state INTO e FROM public.outside_refund_events x
   WHERE x.gateway = p_gateway AND x.provider_refund_id = p_provider_refund_id FOR UPDATE;
  IF FOUND THEN RETURN jsonb_build_object('state', e.state, 'event_id', e.id, 'replay', true); END IF;

  SELECT r.id INTO v_refund FROM public.refunds r WHERE r.gateway = p_gateway AND r.provider_refund_id = p_provider_refund_id;
  v_state := CASE WHEN v_refund IS NOT NULL THEN 'matched'
                  WHEN private.payment_has_active_refund(pay.id) THEN 'deferred'
                  ELSE 'reported' END;
  INSERT INTO public.outside_refund_events (gateway, provider_refund_id, payment_id, business_id, currency, amount, taxed,
    state, matched_refund_id, reported_at)
  VALUES (p_gateway, p_provider_refund_id, pay.id, pay.business_id, pay.currency, p_amount, pay.taxed,
    v_state, v_refund, CASE WHEN v_state = 'reported' THEN now() END)
  RETURNING id INTO v_id;
  IF v_state = 'reported' THEN PERFORM private.stop_payouts_for_event(v_id); END IF;
  RETURN jsonb_build_object('state', v_state, 'event_id', v_id, 'replay', false);
END
$function$;

-- Deferred events of a payment: matched if an in-app refund now carries the
-- id, otherwise reported once no in-app refund on that payment is active.
CREATE OR REPLACE FUNCTION private.rematch_outside_events(p_payment_id uuid)
 RETURNS integer
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO ''
AS $function$
-- M572: re-match deferred outside refund events.
DECLARE v_business uuid; e record; v_refund uuid; n integer := 0;
BEGIN
  SELECT x.business_id INTO v_business FROM public.payments x WHERE x.id = p_payment_id;
  IF NOT FOUND THEN RETURN 0; END IF;
  PERFORM accounting_private.accounting_business_lock(v_business);
  FOR e IN SELECT x.id, x.gateway, x.provider_refund_id FROM public.outside_refund_events x
            WHERE x.payment_id = p_payment_id AND x.state = 'deferred' ORDER BY x.created_at, x.id FOR UPDATE LOOP
    SELECT r.id INTO v_refund FROM public.refunds r WHERE r.gateway = e.gateway AND r.provider_refund_id = e.provider_refund_id;
    IF v_refund IS NOT NULL THEN
      UPDATE public.outside_refund_events SET state = 'matched', matched_refund_id = v_refund, updated_at = now() WHERE id = e.id;
      n := n + 1;
    ELSIF NOT private.payment_has_active_refund(p_payment_id) THEN
      UPDATE public.outside_refund_events SET state = 'reported', reported_at = now(), updated_at = now() WHERE id = e.id;
      PERFORM private.stop_payouts_for_event(e.id);
      n := n + 1;
    END IF;
  END LOOP;
  RETURN n;
END
$function$;

-- Match trigger: when an in-app refund saves its provider refund id, the
-- event with the same id is matched. Runs inside the app's refund-row update:
-- no shop lock, only the event row.
CREATE OR REPLACE FUNCTION private.match_outside_refund_event()
 RETURNS trigger
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO ''
AS $function$
-- M572: match an outside refund event to the in-app refund that saved its id.
BEGIN
  IF NEW.provider_refund_id IS NOT NULL
     AND (TG_OP = 'INSERT' OR OLD.provider_refund_id IS DISTINCT FROM NEW.provider_refund_id) THEN
    UPDATE public.outside_refund_events
       SET state = 'matched', matched_refund_id = NEW.id, updated_at = now()
     WHERE gateway = NEW.gateway AND provider_refund_id = NEW.provider_refund_id AND state IN ('deferred', 'reported');
  END IF;
  RETURN NULL;
END
$function$;
DROP TRIGGER IF EXISTS match_outside_refund_event_572 ON public.refunds;
CREATE TRIGGER match_outside_refund_event_572 AFTER INSERT OR UPDATE OF provider_refund_id ON public.refunds
  FOR EACH ROW EXECUTE FUNCTION private.match_outside_refund_event();

CREATE OR REPLACE FUNCTION private.record_outside_refund(p_event_id uuid, p_admin_id uuid, p_session_id text, p_step_up_id uuid,
  p_provider_refund_id text, p_provider_status text, p_provider_amount numeric)
 RETURNS jsonb
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO ''
AS $function$
-- M572: "Record this refund" for an untaxed reported event, from the provider's own read.
DECLARE v_business uuid; e record; pay record; v_done numeric; v_refund uuid := gen_random_uuid(); fin jsonb;
BEGIN
  SELECT x.business_id INTO v_business FROM public.outside_refund_events x WHERE x.id = p_event_id;
  IF NOT FOUND THEN RAISE EXCEPTION 'outside_refund_not_found'; END IF;
  PERFORM accounting_private.accounting_business_lock(v_business);
  SELECT * INTO e FROM public.outside_refund_events x WHERE x.id = p_event_id FOR UPDATE;
  IF e.state <> 'reported' THEN RETURN jsonb_build_object('status', 'refused', 'reason', 'not_reported', 'state', e.state); END IF;
  IF e.taxed THEN RETURN jsonb_build_object('status', 'refused', 'reason', 'taxed'); END IF;
  IF p_provider_refund_id IS DISTINCT FROM e.provider_refund_id THEN RETURN jsonb_build_object('status', 'refused', 'reason', 'provider_id_mismatch'); END IF;
  IF p_provider_status IS DISTINCT FROM 'succeeded' THEN RETURN jsonb_build_object('status', 'refused', 'reason', 'provider_not_succeeded'); END IF;
  IF p_provider_amount IS DISTINCT FROM e.amount THEN RETURN jsonb_build_object('status', 'refused', 'reason', 'amount_mismatch'); END IF;
  IF private.payment_has_active_refund(e.payment_id) THEN RETURN jsonb_build_object('status', 'refused', 'reason', 'in_app_refund_active'); END IF;
  SELECT x.id, x.amount, x.gateway, x.gateway_reference INTO pay FROM public.payments x WHERE x.id = e.payment_id FOR UPDATE;
  SELECT COALESCE(sum(r.amount), 0) INTO v_done FROM public.refunds r
   WHERE r.payment_id = e.payment_id AND r.status IN ('success', 'merchant_obligation', 'merchant_settled', 'admin_resolved');
  IF v_done + e.amount > pay.amount THEN RETURN jsonb_build_object('status', 'refused', 'reason', 'over_remaining'); END IF;
  PERFORM private.consume_admin_step_up(p_step_up_id, p_admin_id, p_session_id, 'refund_record_outside', p_event_id::text,
    '{"amount":' || to_json(to_char(e.amount, 'FM999999999999990.00'))::text || '}');
  -- Recorded first, so the match trigger leaves this event alone when the refund row carries its id.
  UPDATE public.outside_refund_events
     SET state = 'recorded', recorded_refund_id = NULL, decided_by = p_admin_id, decided_at = now(),
         decision_step_up_id = p_step_up_id, updated_at = now()
   WHERE id = p_event_id;
  INSERT INTO public.refunds (id, payment_id, business_id, amount, reason, status, gateway, gateway_refund_reference,
    refund_type, initiated_by, initiated_by_role, dispatched_at, provider_refund_id, provider_status)
  VALUES (v_refund, e.payment_id, e.business_id, e.amount, 'Refund made outside Waaiio, recorded by an admin',
    'provider_success_unfinalized', e.gateway, e.provider_refund_id,
    CASE WHEN v_done + e.amount >= pay.amount THEN 'full' ELSE 'partial' END, p_admin_id, 'admin', now(),
    e.provider_refund_id, 'succeeded');
  UPDATE public.outside_refund_events SET recorded_refund_id = v_refund WHERE id = p_event_id;
  fin := public.finalize_refund_execution(v_refund);
  IF (fin->>'finalized') IS DISTINCT FROM 'true' THEN RAISE EXCEPTION 'outside_refund_not_finalized: %', fin->>'reason'; END IF;
  INSERT INTO public.admin_audit_logs (actor_id, action, entity_type, entity_id, details)
  VALUES ((SELECT pr.id FROM public.profiles pr WHERE pr.id = p_admin_id), 'outside_refund_recorded', 'outside_refund_event', p_event_id,
          jsonb_build_object('refund_id', v_refund, 'business_id', e.business_id, 'amount', e.amount, 'step_up_id', p_step_up_id));
  RETURN jsonb_build_object('status', 'recorded', 'refund_id', v_refund);
END
$function$;

CREATE OR REPLACE FUNCTION private.close_outside_refund(p_event_id uuid, p_admin_id uuid, p_session_id text, p_step_up_id uuid, p_reason text)
 RETURNS jsonb
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO ''
AS $function$
-- M572: close an event that is not an outside refund; its hold-back ends.
DECLARE v_business uuid; e record; v_reason text := btrim(p_reason);
BEGIN
  IF v_reason IS NULL OR char_length(v_reason) NOT BETWEEN 1 AND 500 THEN RAISE EXCEPTION 'reason_required'; END IF;
  SELECT x.business_id INTO v_business FROM public.outside_refund_events x WHERE x.id = p_event_id;
  IF NOT FOUND THEN RAISE EXCEPTION 'outside_refund_not_found'; END IF;
  PERFORM accounting_private.accounting_business_lock(v_business);
  SELECT * INTO e FROM public.outside_refund_events x WHERE x.id = p_event_id FOR UPDATE;
  IF e.state <> 'reported' THEN RETURN jsonb_build_object('status', 'refused', 'reason', 'not_open', 'state', e.state); END IF;
  PERFORM private.consume_admin_step_up(p_step_up_id, p_admin_id, p_session_id, 'refund_outside_close', p_event_id::text,
    '{"reason":' || to_json(v_reason)::text || '}');
  UPDATE public.outside_refund_events
     SET state = 'closed', close_reason = v_reason, decided_by = p_admin_id, decided_at = now(),
         decision_step_up_id = p_step_up_id, updated_at = now()
   WHERE id = p_event_id;
  INSERT INTO public.admin_audit_logs (actor_id, action, entity_type, entity_id, details)
  VALUES ((SELECT pr.id FROM public.profiles pr WHERE pr.id = p_admin_id), 'outside_refund_closed', 'outside_refund_event', p_event_id,
          jsonb_build_object('business_id', e.business_id, 'amount', e.amount, 'taxed', e.taxed, 'reason', v_reason, 'step_up_id', p_step_up_id));
  RETURN jsonb_build_object('status', 'closed');
END
$function$;

-- ── 13. Taxed outside refund, owner-run (S19) ──
CREATE OR REPLACE FUNCTION private.resolve_taxed_outside_refund(p_event_id uuid, p_selection jsonb, p_evidence jsonb, p_operator uuid)
 RETURNS jsonb
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO ''
AS $function$
-- M572: resolve a taxed outside refund with the Owner's OK (database owner only).
DECLARE v_business uuid; e record; res jsonb; v_refund uuid; fin jsonb; v_amount numeric;
BEGIN
  IF p_operator IS NULL OR p_evidence IS NULL OR jsonb_typeof(p_evidence) <> 'object' THEN RAISE EXCEPTION 'taxed_outside_evidence_required'; END IF;
  SELECT x.business_id INTO v_business FROM public.outside_refund_events x WHERE x.id = p_event_id;
  IF NOT FOUND THEN RAISE EXCEPTION 'outside_refund_not_found'; END IF;
  PERFORM accounting_private.accounting_business_lock(v_business);
  SELECT * INTO e FROM public.outside_refund_events x WHERE x.id = p_event_id FOR UPDATE;
  IF e.state <> 'reported' OR NOT e.taxed THEN RAISE EXCEPTION 'taxed_outside_not_reported'; END IF;
  IF p_evidence->>'provider_refund_id' IS DISTINCT FROM e.provider_refund_id THEN RAISE EXCEPTION 'taxed_outside_evidence_mismatch: provider_refund_id'; END IF;
  IF p_evidence->>'status' IS DISTINCT FROM 'succeeded' THEN RAISE EXCEPTION 'taxed_outside_evidence_mismatch: status'; END IF;
  v_amount := (p_evidence->>'amount')::numeric;
  IF v_amount IS DISTINCT FROM e.amount THEN RAISE EXCEPTION 'taxed_outside_evidence_mismatch: event_amount'; END IF;
  -- Resolved first, so the match trigger leaves this event alone.
  UPDATE public.outside_refund_events SET state = 'recorded', decided_by = p_operator, decided_at = now(), updated_at = now()
   WHERE id = p_event_id;
  res := public.reserve_merchant_tax_refund_980(e.payment_id, e.business_id, v_amount, p_selection, gen_random_uuid(),
    'Refund made outside Waaiio, resolved by the owner', p_operator, 'admin');
  IF res->>'taxable' IS DISTINCT FROM 'true' OR res->>'zero_value' = 'true' OR res->>'reused' = 'true' THEN
    RAISE EXCEPTION 'taxed_outside_reservation_invalid';
  END IF;
  IF (res->'allocation'->>'grossAmount')::numeric IS DISTINCT FROM v_amount * 100 THEN
    RAISE EXCEPTION 'taxed_outside_evidence_mismatch: items_amount';
  END IF;
  v_refund := (res->>'refund_id')::uuid;
  UPDATE public.refunds
     SET status = 'provider_success_unfinalized', dispatched_at = now(), provider_refund_id = e.provider_refund_id,
         gateway_refund_reference = e.provider_refund_id, provider_status = 'succeeded'
   WHERE id = v_refund;
  UPDATE public.outside_refund_events SET recorded_refund_id = v_refund WHERE id = p_event_id;
  fin := public.finalize_refund_execution(v_refund);
  IF (fin->>'finalized') IS DISTINCT FROM 'true' THEN RAISE EXCEPTION 'taxed_outside_not_finalized: %', fin->>'reason'; END IF;
  INSERT INTO public.admin_audit_logs (actor_id, action, entity_type, entity_id, details)
  VALUES ((SELECT pr.id FROM public.profiles pr WHERE pr.id = p_operator), 'taxed_outside_refund_resolved', 'outside_refund_event', p_event_id,
          jsonb_build_object('refund_id', v_refund, 'business_id', e.business_id, 'amount', v_amount, 'operator', p_operator,
                             'evidence_sha256', encode(pg_catalog.sha256(convert_to(p_evidence::text, 'UTF8')), 'hex')));
  RETURN jsonb_build_object('status', 'recorded', 'refund_id', v_refund);
END
$function$;

-- ── 14. Wrappers for the app (M518 pattern) ──
CREATE OR REPLACE FUNCTION public.svc_create_payout(p jsonb)
 RETURNS jsonb LANGUAGE sql SECURITY INVOKER SET search_path TO 'public', 'pg_temp'
AS $function$ SELECT private.create_payout(p) $function$;
CREATE OR REPLACE FUNCTION public.svc_record_payout_sent(p_payout_id uuid, p_admin_id uuid, p_session_id text, p_step_up_id uuid, p_reference text, p_attestation boolean)
 RETURNS jsonb LANGUAGE sql SECURITY INVOKER SET search_path TO 'public', 'pg_temp'
AS $function$ SELECT private.record_payout_sent(p_payout_id, p_admin_id, p_session_id, p_step_up_id, p_reference, p_attestation) $function$;
CREATE OR REPLACE FUNCTION public.svc_cancel_unsent_payout(p_payout_id uuid, p_admin_id uuid, p_session_id text, p_step_up_id uuid, p_reason text, p_attestation boolean)
 RETURNS jsonb LANGUAGE sql SECURITY INVOKER SET search_path TO 'public', 'pg_temp'
AS $function$ SELECT private.cancel_unsent_payout(p_payout_id, p_admin_id, p_session_id, p_step_up_id, p_reason, p_attestation) $function$;
CREATE OR REPLACE FUNCTION public.svc_report_outside_refund(p_gateway text, p_provider_refund_id text, p_payment_id uuid, p_amount numeric)
 RETURNS jsonb LANGUAGE sql SECURITY INVOKER SET search_path TO 'public', 'pg_temp'
AS $function$ SELECT private.report_outside_refund(p_gateway, p_provider_refund_id, p_payment_id, p_amount) $function$;
CREATE OR REPLACE FUNCTION public.svc_rematch_outside_events(p_payment_id uuid)
 RETURNS integer LANGUAGE sql SECURITY INVOKER SET search_path TO 'public', 'pg_temp'
AS $function$ SELECT private.rematch_outside_events(p_payment_id) $function$;
CREATE OR REPLACE FUNCTION public.svc_record_outside_refund(p_event_id uuid, p_admin_id uuid, p_session_id text, p_step_up_id uuid,
  p_provider_refund_id text, p_provider_status text, p_provider_amount numeric)
 RETURNS jsonb LANGUAGE sql SECURITY INVOKER SET search_path TO 'public', 'pg_temp'
AS $function$ SELECT private.record_outside_refund(p_event_id, p_admin_id, p_session_id, p_step_up_id, p_provider_refund_id, p_provider_status, p_provider_amount) $function$;
CREATE OR REPLACE FUNCTION public.svc_close_outside_refund(p_event_id uuid, p_admin_id uuid, p_session_id text, p_step_up_id uuid, p_reason text)
 RETURNS jsonb LANGUAGE sql SECURITY INVOKER SET search_path TO 'public', 'pg_temp'
AS $function$ SELECT private.close_outside_refund(p_event_id, p_admin_id, p_session_id, p_step_up_id, p_reason) $function$;

-- ── 15. Grants ──
-- Internal helpers, the trigger function and the owner-run resolution: no EXECUTE for any app role.
REVOKE ALL ON FUNCTION private.stop_payout_any(uuid,uuid,uuid,text,numeric), private.stop_pass(uuid,text,uuid,uuid),
  private.stop_payouts_for_event(uuid), private.consume_admin_step_up(uuid,uuid,text,text,text,text),
  private.unconfirmable_shortfall(uuid), private.payment_has_active_refund(uuid), private.match_outside_refund_event(),
  private.resolve_taxed_outside_refund(uuid,jsonb,jsonb,uuid)
  FROM PUBLIC, anon, authenticated, service_role;
-- Bodies reached through the wrappers: service_role only.
REVOKE ALL ON FUNCTION private.create_payout(jsonb), private.record_payout_sent(uuid,uuid,text,uuid,text,boolean),
  private.cancel_unsent_payout(uuid,uuid,text,uuid,text,boolean), private.report_outside_refund(text,text,uuid,numeric),
  private.rematch_outside_events(uuid), private.record_outside_refund(uuid,uuid,text,uuid,text,text,numeric),
  private.close_outside_refund(uuid,uuid,text,uuid,text) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION private.create_payout(jsonb), private.record_payout_sent(uuid,uuid,text,uuid,text,boolean),
  private.cancel_unsent_payout(uuid,uuid,text,uuid,text,boolean), private.report_outside_refund(text,text,uuid,numeric),
  private.rematch_outside_events(uuid), private.record_outside_refund(uuid,uuid,text,uuid,text,text,numeric),
  private.close_outside_refund(uuid,uuid,text,uuid,text) TO service_role;
REVOKE ALL ON FUNCTION public.svc_create_payout(jsonb), public.svc_record_payout_sent(uuid,uuid,text,uuid,text,boolean),
  public.svc_cancel_unsent_payout(uuid,uuid,text,uuid,text,boolean), public.svc_report_outside_refund(text,text,uuid,numeric),
  public.svc_rematch_outside_events(uuid), public.svc_record_outside_refund(uuid,uuid,text,uuid,text,text,numeric),
  public.svc_close_outside_refund(uuid,uuid,text,uuid,text) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.svc_create_payout(jsonb), public.svc_record_payout_sent(uuid,uuid,text,uuid,text,boolean),
  public.svc_cancel_unsent_payout(uuid,uuid,text,uuid,text,boolean), public.svc_report_outside_refund(text,text,uuid,numeric),
  public.svc_rematch_outside_events(uuid), public.svc_record_outside_refund(uuid,uuid,text,uuid,text,text,numeric),
  public.svc_close_outside_refund(uuid,uuid,text,uuid,text) TO service_role;

-- ── 16. Attributes of the restated functions (DB-002) ──
DO $m572_attributes$
DECLARE b record; a record;
BEGIN
  FOR b IN SELECT * FROM m572_before LOOP
    SELECT p.prokind, p.prosecdef, p.proconfig, p.proowner, p.proacl::text AS acl, p.pronamespace INTO a
      FROM pg_proc p WHERE p.oid = b.sig::regprocedure;
    IF (a.prokind, a.prosecdef, a.proconfig, a.proowner, a.acl, a.pronamespace)
       IS DISTINCT FROM (b.prokind, b.prosecdef, b.proconfig, b.proowner, b.acl, b.pronamespace) THEN
      RAISE EXCEPTION 'M572: % lost an attribute', b.sig;
    END IF;
  END LOOP;
END $m572_attributes$;
DROP TABLE pg_temp.m572_before;

-- ── 17. Verification ──
DO $m572_verify$
DECLARE v_sig text; v_role text; v_col text;
BEGIN
  FOREACH v_sig IN ARRAY ARRAY['private.stop_payout_any(uuid,uuid,uuid,text,numeric)', 'private.stop_pass(uuid,text,uuid,uuid)',
      'private.stop_payouts_for_event(uuid)', 'private.consume_admin_step_up(uuid,uuid,text,text,text,text)',
      'private.unconfirmable_shortfall(uuid)', 'private.payment_has_active_refund(uuid)', 'private.match_outside_refund_event()',
      'private.resolve_taxed_outside_refund(uuid,jsonb,jsonb,uuid)', 'private.create_payout(jsonb)',
      'private.record_payout_sent(uuid,uuid,text,uuid,text,boolean)', 'private.cancel_unsent_payout(uuid,uuid,text,uuid,text,boolean)',
      'private.report_outside_refund(text,text,uuid,numeric)', 'private.rematch_outside_events(uuid)',
      'private.record_outside_refund(uuid,uuid,text,uuid,text,text,numeric)', 'private.close_outside_refund(uuid,uuid,text,uuid,text)',
      'private.payout_figures(uuid,text,uuid)', 'private.stop_payout(uuid,uuid,text,numeric)', 'private.stop_payouts_for_refund(uuid)'] LOOP
    IF NOT EXISTS (SELECT 1 FROM pg_proc WHERE oid = v_sig::regprocedure AND prosecdef AND proconfig = ARRAY['search_path=""']) THEN
      RAISE EXCEPTION 'M572 verify: % must be SECURITY DEFINER with an empty search_path', v_sig;
    END IF;
    IF has_function_privilege('anon', v_sig, 'EXECUTE') OR has_function_privilege('authenticated', v_sig, 'EXECUTE') THEN
      RAISE EXCEPTION 'M572 verify: % exposed', v_sig;
    END IF;
  END LOOP;
  FOREACH v_sig IN ARRAY ARRAY['private.stop_payout_any(uuid,uuid,uuid,text,numeric)', 'private.stop_pass(uuid,text,uuid,uuid)',
      'private.stop_payouts_for_event(uuid)', 'private.consume_admin_step_up(uuid,uuid,text,text,text,text)',
      'private.unconfirmable_shortfall(uuid)', 'private.payment_has_active_refund(uuid)', 'private.match_outside_refund_event()',
      'private.resolve_taxed_outside_refund(uuid,jsonb,jsonb,uuid)'] LOOP
    IF has_function_privilege('service_role', v_sig, 'EXECUTE') THEN RAISE EXCEPTION 'M572 verify: % executable by service_role', v_sig; END IF;
  END LOOP;
  FOREACH v_sig IN ARRAY ARRAY['public.svc_create_payout(jsonb)', 'public.svc_record_payout_sent(uuid,uuid,text,uuid,text,boolean)',
      'public.svc_cancel_unsent_payout(uuid,uuid,text,uuid,text,boolean)', 'public.svc_report_outside_refund(text,text,uuid,numeric)',
      'public.svc_rematch_outside_events(uuid)', 'public.svc_record_outside_refund(uuid,uuid,text,uuid,text,text,numeric)',
      'public.svc_close_outside_refund(uuid,uuid,text,uuid,text)'] LOOP
    IF NOT EXISTS (SELECT 1 FROM pg_proc WHERE oid = v_sig::regprocedure AND NOT prosecdef
                     AND proconfig = ARRAY['search_path=public, pg_temp']) THEN
      RAISE EXCEPTION 'M572 verify: % must be an invoker wrapper', v_sig;
    END IF;
    IF NOT has_function_privilege('service_role', v_sig, 'EXECUTE')
       OR has_function_privilege('anon', v_sig, 'EXECUTE') OR has_function_privilege('authenticated', v_sig, 'EXECUTE') THEN
      RAISE EXCEPTION 'M572 verify: % grants', v_sig;
    END IF;
  END LOOP;
  IF NOT (SELECT prosrc LIKE '%M572: declined counts like failed%' FROM pg_proc
          WHERE oid = 'public.reserve_merchant_tax_refund_980(uuid,uuid,numeric,jsonb,uuid,text,uuid,text)'::regprocedure) THEN
    RAISE EXCEPTION 'M572 verify: tax refund reservation not restated';
  END IF;
  -- The marks, one_sum and the decision step-up are written only by these functions.
  FOREACH v_role IN ARRAY ARRAY['service_role', 'authenticated', 'anon'] LOOP
    FOREACH v_col IN ARRAY ARRAY['stopped_by_refund_id', 'stopped_by_outside_event_id', 'hold_reason', 'one_sum', 'decision_step_up_id'] LOOP
      IF has_column_privilege(v_role, 'public.business_payouts', v_col, 'UPDATE')
         OR has_column_privilege(v_role, 'public.business_payouts', v_col, 'INSERT') THEN
        RAISE EXCEPTION 'M572 verify: % can write business_payouts.%', v_role, v_col;
      END IF;
    END LOOP;
    IF has_table_privilege(v_role, 'public.outside_refund_events', 'INSERT') OR has_table_privilege(v_role, 'public.outside_refund_events', 'UPDATE')
       OR has_table_privilege(v_role, 'public.outside_refund_events', 'DELETE')
       OR (v_role <> 'service_role' AND has_table_privilege(v_role, 'public.outside_refund_events', 'SELECT')) THEN
      RAISE EXCEPTION 'M572 verify: outside_refund_events exposed to %', v_role;
    END IF;
  END LOOP;
  IF NOT (SELECT relrowsecurity FROM pg_class WHERE oid = 'public.outside_refund_events'::regclass) THEN
    RAISE EXCEPTION 'M572 verify: outside_refund_events RLS';
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_trigger WHERE tgrelid = 'public.business_payouts'::regclass AND tgname = 'touch_payout_status_change_572'
                   AND tgfoid = 'private.touch_payout_status_change()'::regprocedure AND tgenabled = 'O')
     OR NOT EXISTS (SELECT 1 FROM pg_proc WHERE oid = 'private.touch_payout_status_change()'::regprocedure AND NOT prosecdef
                      AND proconfig = ARRAY['search_path=""'])
     OR has_function_privilege('service_role', 'private.touch_payout_status_change()', 'EXECUTE')
     OR has_function_privilege('authenticated', 'private.touch_payout_status_change()', 'EXECUTE')
     OR has_function_privilege('anon', 'private.touch_payout_status_change()', 'EXECUTE') THEN
    RAISE EXCEPTION 'M572 verify: payout status-change trigger';
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_trigger WHERE tgrelid = 'public.refunds'::regclass AND tgname = 'match_outside_refund_event_572'
                   AND tgfoid = 'private.match_outside_refund_event()'::regprocedure AND tgenabled = 'O') THEN
    RAISE EXCEPTION 'M572 verify: match trigger';
  END IF;
  IF (SELECT count(*) FROM pg_constraint WHERE conrelid = 'public.business_payouts'::regclass AND convalidated
        AND conname IN ('business_payouts_stopped_by_outside_event_id_fkey', 'payout_stop_mark_572', 'business_payouts_decision_step_up_id_key')) <> 3 THEN
    RAISE EXCEPTION 'M572 verify: payout constraints';
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_indexes WHERE schemaname = 'public' AND indexname = 'refunds_provider_refund_id_572')
     OR NOT EXISTS (SELECT 1 FROM pg_indexes WHERE schemaname = 'public' AND indexname = 'idx_refunds_active_execution'
                      AND indexdef LIKE '%awaiting_approval%') THEN
    RAISE EXCEPTION 'M572 verify: refund indexes';
  END IF;
END $m572_verify$;
