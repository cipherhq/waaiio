-- ══════════════════════════════════════════════════════════
-- 573: Refund approval, withheld payouts, debt write-offs, email marks
--
-- Figures. private.payout_figures (M572) is restated in place: the
-- hold-back also counts refunds waiting for approval and approved refunds
-- not yet sent; money of a payout withheld at rejection is left out until it
-- is released; a new output, debt_view, counts each unfinished, waiting or
-- approved-unsent refund by what it will change when it finishes (its
-- settlement effect) instead of its full amount.
--
-- Refund approval. New public.claim_refund_dispatch(uuid, uuid, boolean),
-- an invoker wrapper over private.claim_refund_dispatch_gated. With the flag
-- on, a shop's first sending of a refund of a Waaiio-held sale waits for an
-- admin (status awaiting_approval, nothing sent, held back, open payouts
-- re-checked) when the shop would owe money afterwards, unless the refund is
-- a full refund of a sale never paid out and everything the shop would owe
-- is provider fees of such refunds made since money was last paid or
-- withheld for the shop. Admin-made refunds (read from the row) and approved
-- refunds are never held; otherwise the unchanged 2-argument claim runs.
-- The 2-argument form is not changed. Approve and decline consume their
-- step-up inside the function; decline is final.
--
-- Withheld payouts. A reject with a choice: pay later (as today) or
-- withhold until released. Release consumes its step-up inside the
-- function. The next payout after a release is created held; a withheld
-- rejection on its own does not mark the next payout.
--
-- Write-offs. New table debt_write_offs and payout_adjustments.write_off_id
-- (a fourth line source). An admin prepares a write-off up to the shop's
-- realized debt (unfinished refunds and withheld money left out); only
-- an admin on the new platform_owner_approvers list approves or declines
-- it; the preparer or an approver may cancel it. Approval re-checks the
-- realized debt and writes one line. Each step consumes its step-up
-- inside the function.
--
-- Email marks. New table payout_email_marks: one debt email per refund
-- (W13 or N32), one waiting email per refund (N24), one switch-on email per
-- shop and currency; claimed, then stamped sent; a claim older than an hour
-- is retried once.
--
-- Access follows M481 and M518: private SECURITY DEFINER bodies, EXECUTE for
-- service_role only where a public invoker wrapper calls them. New tables:
-- RLS on, no policies, SELECT only for service_role. New refund and payout
-- columns are written only by these functions. No data is changed.
-- Re-running the file changes nothing.
-- ══════════════════════════════════════════════════════════

-- ── 1. Refund approval columns (written only by the decision functions) ──
ALTER TABLE public.refunds ADD COLUMN IF NOT EXISTS approved_at timestamptz;
ALTER TABLE public.refunds ADD COLUMN IF NOT EXISTS approved_by uuid;
ALTER TABLE public.refunds ADD COLUMN IF NOT EXISTS decision_step_up_id uuid;
DO $m573_refund_constraints$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conrelid = 'public.refunds'::regclass
                   AND conname = 'refunds_decision_step_up_id_key') THEN
    ALTER TABLE public.refunds ADD CONSTRAINT refunds_decision_step_up_id_key UNIQUE (decision_step_up_id);
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conrelid = 'public.refunds'::regclass
                   AND conname = 'refund_approval_573') THEN
    ALTER TABLE public.refunds ADD CONSTRAINT refund_approval_573
      CHECK (num_nonnulls(approved_at, approved_by) IN (0, 2) AND (approved_at IS NULL OR decision_step_up_id IS NOT NULL));
  END IF;
END $m573_refund_constraints$;
-- service_role keeps INSERT and UPDATE on the earlier refund columns only.
DO $m573_refund_grants$
DECLARE v text;
BEGIN
  SELECT string_agg(quote_ident(attname), ', ' ORDER BY attnum) INTO v FROM pg_attribute
   WHERE attrelid = 'public.refunds'::regclass AND attnum > 0 AND NOT attisdropped
     AND attname NOT IN ('approved_at', 'approved_by', 'decision_step_up_id');
  REVOKE INSERT, UPDATE ON public.refunds FROM service_role;
  EXECUTE format('GRANT INSERT (%s), UPDATE (%s) ON public.refunds TO service_role', v, v);
END $m573_refund_grants$;

-- ── 2. Withheld payout columns ──
ALTER TABLE public.business_payouts ADD COLUMN IF NOT EXISTS withheld_at timestamptz;
ALTER TABLE public.business_payouts ADD COLUMN IF NOT EXISTS withheld_by uuid;
ALTER TABLE public.business_payouts ADD COLUMN IF NOT EXISTS released_at timestamptz;
ALTER TABLE public.business_payouts ADD COLUMN IF NOT EXISTS released_by uuid;
DO $m573_payout_constraints$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conrelid = 'public.business_payouts'::regclass
                   AND conname = 'payout_withheld_573') THEN
    ALTER TABLE public.business_payouts ADD CONSTRAINT payout_withheld_573
      CHECK (num_nonnulls(withheld_at, withheld_by) IN (0, 2) AND num_nonnulls(released_at, released_by) IN (0, 2)
             AND (withheld_at IS NULL OR status = 'rejected') AND (released_at IS NULL OR withheld_at IS NOT NULL));
  END IF;
END $m573_payout_constraints$;
-- New payout columns get no column grant: service_role keeps UPDATE on the
-- columns granted by M571 only (checked below).

-- ── 3. New tables ──
CREATE TABLE IF NOT EXISTS public.platform_owner_approvers (
  admin_user_id uuid PRIMARY KEY REFERENCES public.profiles(id),
  added_at timestamptz NOT NULL DEFAULT now(),
  added_by text NOT NULL CHECK (btrim(added_by) <> '')
);

CREATE TABLE IF NOT EXISTS public.debt_write_offs (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  business_id uuid NOT NULL REFERENCES public.businesses(id),
  currency text NOT NULL CHECK (currency ~ '^[A-Z]{3}$'),
  amount numeric NOT NULL CHECK (amount > 0 AND amount = round(amount, 2)),
  reason text NOT NULL CHECK (btrim(reason) <> '' AND length(reason) <= 1000),
  state text NOT NULL CHECK (state IN ('prepared', 'cancelled', 'approved', 'declined')),
  prepared_by uuid NOT NULL,
  prepared_at timestamptz NOT NULL DEFAULT now(),
  prepare_step_up_id uuid NOT NULL UNIQUE,
  decided_by uuid,
  decided_at timestamptz,
  decision_step_up_id uuid UNIQUE,
  decision_reason text,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT debt_write_off_decision CHECK ((state = 'prepared') = (num_nonnulls(decided_by, decided_at, decision_step_up_id) = 0)
                                           AND num_nonnulls(decided_by, decided_at, decision_step_up_id) IN (0, 3))
);

CREATE TABLE IF NOT EXISTS public.payout_email_marks (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  kind text NOT NULL CHECK (kind IN ('W13', 'N32', 'N24', 'switch_on')),
  refund_id uuid REFERENCES public.refunds(id),
  business_id uuid NOT NULL REFERENCES public.businesses(id),
  currency text NOT NULL CHECK (currency ~ '^[A-Z]{3}$'),
  claimed_at timestamptz NOT NULL DEFAULT now(),
  sent_at timestamptz,
  attempts smallint NOT NULL DEFAULT 1 CHECK (attempts BETWEEN 1 AND 2),
  created_at timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT payout_email_mark_target CHECK ((kind = 'switch_on') = (refund_id IS NULL))
);
-- W13 and N32 share one key per refund, so one refund never gets both.
CREATE UNIQUE INDEX IF NOT EXISTS payout_email_marks_debt_573 ON public.payout_email_marks (refund_id) WHERE kind IN ('W13', 'N32');
CREATE UNIQUE INDEX IF NOT EXISTS payout_email_marks_waiting_573 ON public.payout_email_marks (refund_id) WHERE kind = 'N24';
CREATE UNIQUE INDEX IF NOT EXISTS payout_email_marks_switch_on_573 ON public.payout_email_marks (business_id, currency) WHERE kind = 'switch_on';

ALTER TABLE public.platform_owner_approvers ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.debt_write_offs ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.payout_email_marks ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON public.platform_owner_approvers, public.debt_write_offs, public.payout_email_marks
  FROM PUBLIC, anon, authenticated, service_role;
GRANT SELECT ON public.platform_owner_approvers, public.debt_write_offs, public.payout_email_marks TO service_role;

-- ── 4. Write-off lines: a fourth source ──
ALTER TABLE public.payout_adjustments ADD COLUMN IF NOT EXISTS write_off_id uuid;
DO $m573_line_checks$
DECLARE v_bad bigint;
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conrelid = 'public.payout_adjustments'::regclass
                   AND conname = 'payout_adjustments_write_off_id_key') THEN
    ALTER TABLE public.payout_adjustments ADD CONSTRAINT payout_adjustments_write_off_id_key UNIQUE (write_off_id);
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conrelid = 'public.payout_adjustments'::regclass
                   AND conname = 'payout_adjustments_write_off_id_fkey') THEN
    ALTER TABLE public.payout_adjustments ADD CONSTRAINT payout_adjustments_write_off_id_fkey
      FOREIGN KEY (write_off_id) REFERENCES public.debt_write_offs(id);
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conrelid = 'public.payout_adjustments'::regclass
                   AND conname = 'payout_adjustment_one_source_573') THEN
    ALTER TABLE public.payout_adjustments ADD CONSTRAINT payout_adjustment_one_source_573
      CHECK (num_nonnulls(payout_id, tax_refund_id, refund_id, write_off_id) = 1) NOT VALID;
  END IF;
  SELECT count(*) INTO v_bad FROM public.payout_adjustments
   WHERE num_nonnulls(payout_id, tax_refund_id, refund_id, write_off_id) <> 1;
  IF v_bad > 0 THEN
    RAISE EXCEPTION 'M573 refused: % line(s) without exactly one source', v_bad;
  END IF;
  ALTER TABLE public.payout_adjustments VALIDATE CONSTRAINT payout_adjustment_one_source_573;
  ALTER TABLE public.payout_adjustments DROP CONSTRAINT IF EXISTS payout_adjustment_one_source_570;
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conrelid = 'public.payout_adjustments'::regclass
                   AND conname = 'write_off_adjustment_unlinked_573') THEN
    ALTER TABLE public.payout_adjustments ADD CONSTRAINT write_off_adjustment_unlinked_573
      CHECK (write_off_id IS NULL OR applied_to_payout_id IS NULL);
  END IF;
END $m573_line_checks$;

-- A write-off line needs its approved write-off: same shop, currency and
-- amount, no payment, written once (unique), never changed.
CREATE OR REPLACE FUNCTION private.guard_write_off_line()
 RETURNS trigger
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO ''
AS $function$
-- M573: write-off lines.
BEGIN
  IF TG_OP = 'DELETE' THEN
    IF OLD.write_off_id IS NOT NULL THEN RAISE EXCEPTION 'write_off_line_append_only'; END IF;
    RETURN OLD;
  END IF;
  IF TG_OP = 'UPDATE' AND (OLD.write_off_id IS NOT NULL OR NEW.write_off_id IS NOT NULL) AND
    (NEW.write_off_id, NEW.business_id, NEW.payment_id, NEW.currency, NEW.amount, NEW.payout_id, NEW.tax_refund_id, NEW.refund_id)
      IS DISTINCT FROM
    (OLD.write_off_id, OLD.business_id, OLD.payment_id, OLD.currency, OLD.amount, OLD.payout_id, OLD.tax_refund_id, OLD.refund_id) THEN
    RAISE EXCEPTION 'write_off_line_identity_immutable';
  END IF;
  IF TG_OP = 'INSERT' AND NEW.write_off_id IS NOT NULL AND (NEW.payment_id IS NOT NULL OR NOT EXISTS (
    SELECT 1 FROM public.debt_write_offs w
     WHERE w.id = NEW.write_off_id AND w.state = 'approved' AND w.business_id = NEW.business_id
       AND w.currency = NEW.currency AND w.amount = NEW.amount)) THEN
    RAISE EXCEPTION 'write_off_line_mismatch';
  END IF;
  RETURN NEW;
END
$function$;
DROP TRIGGER IF EXISTS guard_write_off_line_573 ON public.payout_adjustments;
CREATE TRIGGER guard_write_off_line_573 BEFORE INSERT OR UPDATE OR DELETE ON public.payout_adjustments
  FOR EACH ROW EXECUTE FUNCTION private.guard_write_off_line();

-- ── 5. What a refund changes when it finishes (the settlement effect) ──
-- Same arithmetic as accounting_private.finalize_refund_accounting_modern
-- (M570): the change in what the shop is owed once the refund's line is
-- written and its fee row reduced or left out. A taxed refund without its
-- allocation counts its full amount.
CREATE OR REPLACE FUNCTION private.refund_owed_effect(p_refund_id uuid)
 RETURNS numeric
 LANGUAGE plpgsql
 STABLE
 SECURITY DEFINER
 SET search_path TO ''
AS $function$
-- M573: the settlement effect of one refund.
DECLARE
  r record; pay record; f record;
  v_prior numeric; v_new numeric; v_full boolean; v_taxed boolean;
  v_kept numeric; v_fee_delta numeric := 0; v_red numeric; v_target numeric; v_prior_lines numeric;
  v_basis jsonb; v_net numeric; v_gross numeric; v_pct numeric; v_flat numeric; v_prior_net numeric; v_prior_gross numeric;
BEGIN
  SELECT x.id, x.payment_id, x.business_id, x.amount, x.tax_allocation INTO r FROM public.refunds x WHERE x.id = p_refund_id;
  IF NOT FOUND THEN RETURN 0; END IF;
  SELECT x.id, x.amount, x.currency, x.refund_amount, x.tax_allocation, x.tax_fee_basis INTO pay
    FROM public.payments x WHERE x.id = r.payment_id;
  IF NOT FOUND THEN RETURN -r.amount; END IF;
  v_taxed := pay.tax_allocation IS NOT NULL;
  IF v_taxed AND (r.tax_allocation IS NULL OR pay.tax_fee_basis IS NULL) THEN RETURN -r.amount; END IF;
  v_prior := COALESCE(pay.refund_amount, 0);
  v_new := v_prior + r.amount;
  v_full := v_new >= pay.amount;

  SELECT COALESCE(sum(x.transaction_amount - CASE WHEN x.waived THEN 0 ELSE x.fee_total END - x.gateway_fee), 0) INTO v_kept
    FROM public.platform_fees x WHERE x.payment_id = pay.id AND x.business_id = r.business_id
     AND x.is_direct_transfer = false AND x.refunded_at IS NULL;

  IF v_full THEN
    v_fee_delta := -v_kept;
    SELECT -COALESCE(sum(x.gateway_fee), 0) INTO v_target FROM public.platform_fees x
     WHERE x.payment_id = pay.id AND x.business_id = r.business_id AND x.is_direct_transfer = false;
  ELSE
    IF v_taxed THEN
      v_basis := pay.tax_fee_basis;
      v_net := (v_basis->>'netAmount')::numeric; v_gross := (v_basis->>'grossAmount')::numeric;
      v_pct := (v_basis->>'percentageMinor')::numeric; v_flat := (v_basis->>'flatMinor')::numeric;
      SELECT COALESCE(sum((x.tax_allocation->>'netAmount')::numeric), 0), COALESCE(sum((x.tax_allocation->>'grossAmount')::numeric), 0)
        INTO v_prior_net, v_prior_gross FROM public.refunds x WHERE x.payment_id = pay.id AND x.status = 'success';
    END IF;
    FOR f IN SELECT x.fee_total, x.fee_percentage, x.fee_flat, x.transaction_amount, x.waived FROM public.platform_fees x
              WHERE x.payment_id = pay.id AND x.business_id = r.business_id AND x.is_direct_transfer = false
                AND x.refunded_at IS NULL LOOP
      CONTINUE WHEN f.transaction_amount <= 0;
      IF v_taxed THEN
        v_red := (CASE WHEN v_net = 0 THEN 0 ELSE
                    round((v_prior_net + (r.tax_allocation->>'netAmount')::numeric) * v_pct / v_net) - round(v_prior_net * v_pct / v_net) END
                  + round((v_prior_gross + (r.tax_allocation->>'grossAmount')::numeric) * v_flat / v_gross) - round(v_prior_gross * v_flat / v_gross)) / 100;
      ELSE
        v_red := round((f.fee_percentage / 100.0 * v_new) + (f.fee_flat::numeric * v_new / f.transaction_amount), 2)
               - round((f.fee_percentage / 100.0 * v_prior) + (f.fee_flat::numeric * v_prior / f.transaction_amount), 2);
      END IF;
      IF NOT f.waived THEN v_fee_delta := v_fee_delta + f.fee_total - greatest(0, f.fee_total - v_red); END IF;
    END LOOP;
    v_target := -v_new;
  END IF;

  IF NOT EXISTS (SELECT 1 FROM public.platform_fees x WHERE x.payment_id = pay.id AND x.business_id = r.business_id
                   AND x.is_direct_transfer = false) THEN
    RETURN v_fee_delta;
  END IF;
  SELECT COALESCE(sum(a.amount), 0) INTO v_prior_lines FROM public.payout_adjustments a
   WHERE a.payment_id = pay.id AND a.business_id = r.business_id AND a.currency = pay.currency
     AND CASE WHEN v_taxed THEN a.tax_refund_id IS NOT NULL ELSE a.tax_refund_id IS NULL END;
  RETURN v_fee_delta + v_target - v_prior_lines;
END
$function$;

-- ── 6. Restated functions: source pins ──
DROP TABLE IF EXISTS pg_temp.m573_before;
CREATE TEMP TABLE m573_before AS
SELECT p.oid::regprocedure::text AS sig, p.prokind, p.prosecdef, p.proconfig, p.proowner, p.proacl::text AS acl, p.pronamespace
FROM pg_proc p WHERE p.oid IN ('private.payout_figures(uuid,text,uuid)'::regprocedure, 'private.create_payout(jsonb)'::regprocedure);

DO $m573_pin$
DECLARE v record;
BEGIN
  FOR v IN SELECT * FROM (VALUES
      ('private.payout_figures(uuid,text,uuid)', 'M573: payout figures',
       '834283241dfab3f47390da9bd42a8e023a42f0a4f94057cd29eb90ea7d08ffea', '3d606f55cba1e90859f407a24cbfc94f'),
      ('private.create_payout(jsonb)', 'M573: create a payout',
       'e739970e4925acfc62d4266bc51518ca0138eecb29893c89739ac58d1983f096', '2bd183289b6c7ae06a3e4ee8f0c94368')
    ) AS t(sig, marker, body_sha, def_md5) LOOP
    IF to_regprocedure(v.sig) IS NULL THEN RAISE EXCEPTION 'M573: % is missing', v.sig; END IF;
    CONTINUE WHEN (SELECT prosrc LIKE '%' || v.marker || '%' FROM pg_proc WHERE oid = to_regprocedure(v.sig));
    IF (SELECT encode(sha256(convert_to(prosrc, 'UTF8')), 'hex') FROM pg_proc WHERE oid = to_regprocedure(v.sig)) IS DISTINCT FROM v.body_sha
       OR md5(pg_get_functiondef(to_regprocedure(v.sig))) IS DISTINCT FROM v.def_md5 THEN
      RAISE EXCEPTION 'M573: % source drift', v.sig;
    END IF;
  END LOOP;
END $m573_pin$;

-- ── 7. Figures (S3c): waiting and approved refunds held back, withheld money left out, debt view ──
CREATE OR REPLACE FUNCTION private.payout_figures(p_business_id uuid, p_currency text, p_payout_id uuid DEFAULT NULL)
 RETURNS jsonb
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO ''
AS $function$
-- M573: payout figures (one sum; waiting and approved refunds held back, withheld money left out, debt view).
DECLARE
  v_sales numeric; v_fees numeric; v_gw numeric; v_lines numeric; v_hold numeric; v_events numeric; v_commit numeric; v_owed numeric;
  v_withheld numeric; v_effect numeric;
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
  -- Held back: refunds sent and not finished, waiting for approval, or
  -- approved and not yet sent (full amount); the debt view uses what each
  -- will change when it finishes.
  SELECT COALESCE(sum(r.amount), 0), COALESCE(sum(private.refund_owed_effect(r.id)), 0) INTO v_hold, v_effect
    FROM public.refunds r JOIN public.payments pay ON pay.id = r.payment_id
   WHERE r.business_id = p_business_id AND pay.business_id = p_business_id AND pay.currency = p_currency
     AND ((r.status = 'pending' AND (r.dispatched_at IS NOT NULL OR r.approved_at IS NOT NULL))
          OR r.status IN ('provider_pending', 'provider_ambiguous', 'provider_success_unfinalized', 'awaiting_approval'))
     AND EXISTS (SELECT 1 FROM public.platform_fees f WHERE f.payment_id = r.payment_id
                   AND f.business_id = p_business_id AND f.is_direct_transfer = false);
  SELECT COALESCE(sum(e.amount), 0) INTO v_events FROM public.outside_refund_events e
   WHERE e.business_id = p_business_id AND e.currency = p_currency AND e.state = 'reported'
     AND EXISTS (SELECT 1 FROM public.platform_fees f WHERE f.payment_id = e.payment_id
                   AND f.business_id = p_business_id AND f.is_direct_transfer = false);
  SELECT COALESCE(sum(b.net_amount), 0) INTO v_commit FROM public.business_payouts b
   WHERE b.business_id = p_business_id AND b.currency = p_currency
     AND b.status IN ('paid', 'processing', 'review_required', 'approved', 'pending', 'held');
  -- Withheld at rejection and not released.
  SELECT COALESCE(sum(b.net_amount), 0) INTO v_withheld FROM public.business_payouts b
   WHERE b.business_id = p_business_id AND b.currency = p_currency
     AND b.status = 'rejected' AND b.withheld_at IS NOT NULL AND b.released_at IS NULL;
  v_owed := v_sales - v_fees - v_gw + v_lines - v_hold - v_events - v_commit - v_withheld;
  v_result := jsonb_build_object('owed_now', v_owed, 'sales', v_sales, 'platform_fees', v_fees, 'gateway_fees', v_gw,
                                 'lines', v_lines, 'hold_back', v_hold + v_events, 'outside_refunds', v_events, 'payouts', v_commit,
                                 'withheld', v_withheld, 'debt_view', v_owed + v_hold + v_effect);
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
     AND ((r.status = 'pending' AND (r.dispatched_at IS NOT NULL OR r.approved_at IS NOT NULL))
          OR r.status IN ('provider_pending', 'provider_ambiguous', 'provider_success_unfinalized', 'awaiting_approval'))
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
  v_week_end := w_sales - w_fees - w_gw + w_lines - w_hold - w_commit - v_withheld;

  RETURN v_result || jsonb_build_object(
    'owed_at_week_end', v_week_end,
    'owed_now_without_payout', v_without,
    'payable', greatest(0, least(v_week_end, v_without + v_later)));
END
$function$;

-- ── 8. Create a payout: money released from withholding marks the next payout ──
CREATE OR REPLACE FUNCTION private.create_payout(p jsonb)
 RETURNS jsonb
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO ''
AS $function$
-- M573: create a payout for finished weeks from the one sum (withheld money marks the next payout only once released).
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
  -- money from a payout that did not go through (F26): rejected to pay later
  -- or failed since the last such payout, or released from withholding since.
  SELECT max(b.created_at) INTO v_last_one_sum FROM public.business_payouts b
   WHERE b.business_id = v_business AND b.currency = v_currency AND b.one_sum
     AND b.stopped_by_refund_id IS NULL AND b.stopped_by_outside_event_id IS NULL;
  IF v_last_one_sum IS NULL THEN
    v_status := 'held'; v_hold_reason := 'first_payout_new_sum';
  ELSIF EXISTS (SELECT 1 FROM public.business_payouts b
                 WHERE b.business_id = v_business AND b.currency = v_currency AND b.status IN ('rejected', 'failed')
                   AND b.stopped_by_refund_id IS NULL AND b.stopped_by_outside_event_id IS NULL
                   AND ((b.withheld_at IS NULL AND b.updated_at > v_last_one_sum) OR b.released_at > v_last_one_sum)) THEN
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

-- ── 9. The refund gate ──
-- A sale counts as paid out when its fee row is before the cut of a payout
-- whose money has left or is leaving: each payout pays what was owed up to
-- its cut, money carried forward from an earlier payout included.
CREATE OR REPLACE FUNCTION private.sale_paid_out(p_payment_id uuid)
 RETURNS boolean
 LANGUAGE sql
 STABLE
 SECURITY DEFINER
 SET search_path TO ''
AS $function$
-- M573: was this sale in a payout whose money has left or is leaving.
SELECT EXISTS (
  SELECT 1 FROM public.platform_fees f
    JOIN public.payments pay ON pay.id = f.payment_id
    JOIN public.business_payouts b ON b.business_id = f.business_id AND b.currency = pay.currency
   WHERE f.payment_id = p_payment_id AND f.is_direct_transfer = false
     AND (b.status IN ('paid', 'processing', 'review_required') OR (b.status = 'approved' AND b.transfer_method IS NOT NULL))
     AND f.created_at < COALESCE(b.covered_to, ((b.period_end + 1)::timestamp AT TIME ZONE 'UTC')))
$function$;

-- What the shop would owe, by the debt view, with every open payout that a
-- refund's stop pass may stop left out (those are not money paid). Callers
-- hold the shop lock. NULL when the figures are refused.
CREATE OR REPLACE FUNCTION private.refund_gate_debt(p_business_id uuid, p_currency text)
 RETURNS numeric
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO ''
AS $function$
-- M573: debt view for the refund gate.
DECLARE f jsonb; v_open numeric;
BEGIN
  f := private.payout_figures(p_business_id, p_currency);
  IF f ? 'refused' THEN RETURN NULL; END IF;
  SELECT COALESCE(sum(b.net_amount), 0) INTO v_open FROM public.business_payouts b
   WHERE b.business_id = p_business_id AND b.currency = p_currency
     AND (b.status IN ('pending', 'held') OR (b.status = 'approved' AND b.transfer_method IS NULL));
  RETURN (f->>'debt_view')::numeric + v_open;
END
$function$;

-- Provider fees of full refunds of never-paid-out held sales whose
-- completing refund was made after the shop's debt may last have been
-- cleared (the boundary): money paid (or leaving) or withheld for the shop
-- and currency, a held sale still standing (not fully refunded and not being
-- refunded: new sales repay a debt), or a write-off line. p_refund_id is
-- counted when it completes its sale.
CREATE OR REPLACE FUNCTION private.fee_only_allowance(p_business_id uuid, p_currency text, p_refund_id uuid)
 RETURNS numeric
 LANGUAGE plpgsql
 STABLE
 SECURITY DEFINER
 SET search_path TO ''
AS $function$
-- M573: fee-only allowance since the shop's debt may last have been cleared.
DECLARE v_boundary timestamptz; v_total numeric;
BEGIN
  SELECT greatest(
    (SELECT max(b.created_at) FROM public.business_payouts b
      WHERE b.business_id = p_business_id AND b.currency = p_currency
        AND (b.status IN ('paid', 'processing', 'review_required') OR (b.status = 'approved' AND b.transfer_method IS NOT NULL)
             OR (b.status = 'rejected' AND b.withheld_at IS NOT NULL AND b.released_at IS NULL))),
    (SELECT max(f.created_at) FROM public.platform_fees f JOIN public.payments pay ON pay.id = f.payment_id
      WHERE f.business_id = p_business_id AND f.is_direct_transfer = false AND f.refunded_at IS NULL
        AND pay.business_id = p_business_id AND pay.currency = p_currency
        AND NOT EXISTS (SELECT 1 FROM public.refunds r WHERE r.payment_id = pay.id
          AND (r.id = p_refund_id
               OR (r.status = 'pending' AND (r.dispatched_at IS NOT NULL OR r.approved_at IS NOT NULL))
               OR r.status IN ('provider_pending', 'provider_ambiguous', 'provider_success_unfinalized', 'awaiting_approval')))),
    (SELECT max(a.created_at) FROM public.payout_adjustments a
      WHERE a.business_id = p_business_id AND a.currency = p_currency AND a.write_off_id IS NOT NULL))
    INTO v_boundary;
  SELECT COALESCE(sum(f.gateway_fee), 0) INTO v_total
    FROM public.payments pay JOIN public.platform_fees f ON f.payment_id = pay.id AND f.business_id = p_business_id AND f.is_direct_transfer = false
   WHERE pay.business_id = p_business_id AND pay.currency = p_currency
     AND NOT private.sale_paid_out(pay.id)
     AND EXISTS (
       SELECT 1 FROM public.refunds r
        WHERE r.payment_id = pay.id AND r.business_id = p_business_id
          AND r.created_at > COALESCE(v_boundary, '-infinity'::timestamptz)
          AND (
            -- Finished: the latest succeeded refund of a fully refunded sale.
            (r.status = 'success' AND COALESCE(pay.refund_amount, 0) >= pay.amount
             AND NOT EXISTS (SELECT 1 FROM public.refunds r2 WHERE r2.payment_id = pay.id AND r2.status = 'success'
                               AND (r2.created_at, r2.id) > (r.created_at, r.id)))
            -- Unfinished, waiting, approved, or this refund: it completes the sale.
            OR ((r.id = p_refund_id
                 OR (r.status = 'pending' AND (r.dispatched_at IS NOT NULL OR r.approved_at IS NOT NULL))
                 OR r.status IN ('provider_pending', 'provider_ambiguous', 'provider_success_unfinalized', 'awaiting_approval'))
                AND COALESCE(pay.refund_amount, 0) + r.amount >= pay.amount)));
  RETURN v_total;
END
$function$;

CREATE OR REPLACE FUNCTION private.claim_refund_dispatch_gated(p_refund_id uuid, p_recovery_token uuid, p_gate boolean)
 RETURNS TABLE(claimed boolean, refund_id uuid, payment_id uuid, amount numeric, gateway text, gateway_reference text, refund_type text, is_direct_split boolean, connect_account_id text, provider_connection_id text, awaiting_approval boolean)
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO ''
AS $function$
-- M573: the refund gate (first sending of a shop refund of a Waaiio-held sale).
DECLARE
  v record; v_currency text; v_debt numeric; v_after numeric; v_fee_only boolean;
BEGIN
  IF p_gate IS NULL THEN RAISE EXCEPTION 'refund_gate_flag_required'; END IF;
  SELECT x.business_id INTO v FROM public.refunds x WHERE x.id = p_refund_id;
  IF FOUND AND p_gate AND p_recovery_token IS NULL THEN
    PERFORM accounting_private.accounting_business_lock(v.business_id);
    SELECT x.id, x.business_id, x.payment_id, x.amount, x.gateway, x.refund_type, x.is_direct_split, x.connect_account_id,
           x.provider_connection_id, x.status, x.dispatched_at, x.recovery_token, x.approved_at, x.initiated_by_role
      INTO v FROM public.refunds x WHERE x.id = p_refund_id FOR UPDATE;
    IF v.status = 'pending' AND v.dispatched_at IS NULL AND v.recovery_token IS NULL AND v.approved_at IS NULL
       AND v.initiated_by_role IS DISTINCT FROM 'admin'
       AND EXISTS (SELECT 1 FROM public.platform_fees fr WHERE fr.payment_id = v.payment_id
                     AND fr.business_id = v.business_id AND fr.is_direct_transfer = false) THEN
      SELECT pay.currency INTO v_currency FROM public.payments pay WHERE pay.id = v.payment_id;
      v_debt := CASE WHEN v_currency ~ '^[A-Z]{3}$' THEN private.refund_gate_debt(v.business_id, v_currency) END;
      IF v_debt IS NULL THEN
        -- The figures cannot be worked out: the refund is not held (no payout
        -- is made while they are refused); the reason is recorded.
        INSERT INTO public.admin_audit_logs (actor_id, action, entity_type, entity_id, details)
        VALUES (NULL, 'refund_gate_skipped', 'refund', v.id,
                jsonb_build_object('reason', CASE WHEN v_currency ~ '^[A-Z]{3}$'
                                                  THEN private.payout_figures(v.business_id, v_currency)->>'refused'
                                                  ELSE 'currency_review' END));
      ELSE
        v_after := v_debt + private.refund_owed_effect(v.id);
        IF v_after < 0 THEN
          v_fee_only := COALESCE((SELECT COALESCE(pay.refund_amount, 0) + v.amount >= pay.amount FROM public.payments pay WHERE pay.id = v.payment_id)
                                 AND NOT private.sale_paid_out(v.payment_id)
                                 AND v_after + private.fee_only_allowance(v.business_id, v_currency, v.id) >= 0, false);
          IF NOT v_fee_only THEN
            UPDATE public.refunds SET status = 'awaiting_approval' WHERE id = v.id;
            -- Held back from now: open payouts are re-checked (a refund never fails because of a payout).
            BEGIN
              PERFORM private.stop_payouts_for_refund(v.id);
            EXCEPTION WHEN OTHERS THEN
              INSERT INTO public.admin_audit_logs (actor_id, action, entity_type, entity_id, details)
              VALUES (NULL, 'payout_stop_failed', 'refund', v.id, jsonb_build_object('sqlstate', SQLSTATE, 'message', SQLERRM));
            END;
            INSERT INTO public.admin_audit_logs (actor_id, action, entity_type, entity_id, details)
            VALUES (NULL, 'refund_waiting_for_approval', 'refund', v.id,
                    jsonb_build_object('business_id', v.business_id, 'currency', v_currency, 'amount', v.amount, 'owing_after', -v_after));
            RETURN QUERY SELECT false, v.id, v.payment_id, v.amount, v.gateway, NULL::text, v.refund_type, v.is_direct_split,
                                v.connect_account_id, v.provider_connection_id, true;
            RETURN;
          END IF;
        END IF;
      END IF;
    END IF;
  END IF;
  RETURN QUERY SELECT c.claimed, c.refund_id, c.payment_id, c.amount, c.gateway, c.gateway_reference, c.refund_type,
                      c.is_direct_split, c.connect_account_id, c.provider_connection_id, false
                 FROM public.claim_refund_dispatch(p_refund_id, p_recovery_token) c;
END
$function$;

-- Approve or decline a waiting refund. One step-up per decision, consumed
-- here; the figure the admin saw is worked out again under the lock.
CREATE OR REPLACE FUNCTION private.decide_waiting_refund(p_refund_id uuid, p_admin_id uuid, p_session_id text, p_step_up_id uuid,
  p_decision text, p_reason text)
 RETURNS jsonb
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO ''
AS $function$
-- M573: approve or decline a refund waiting for approval.
DECLARE v record; v_currency text; v_debt numeric; v_reason text := btrim(COALESCE(p_reason, ''));
BEGIN
  IF p_decision IS NULL OR p_decision NOT IN ('approve', 'decline') THEN RAISE EXCEPTION 'refund_decision_refused: invalid_decision'; END IF;
  IF v_reason = '' OR length(v_reason) > 500 THEN RAISE EXCEPTION 'refund_decision_refused: reason_required'; END IF;
  SELECT x.business_id INTO v FROM public.refunds x WHERE x.id = p_refund_id;
  IF NOT FOUND THEN RAISE EXCEPTION 'refund_decision_refused: not_found'; END IF;
  PERFORM accounting_private.accounting_business_lock(v.business_id);
  SELECT x.id, x.business_id, x.payment_id, x.amount, x.status INTO v FROM public.refunds x WHERE x.id = p_refund_id FOR UPDATE;
  IF v.status <> 'awaiting_approval' THEN RAISE EXCEPTION 'refund_decision_refused: not_waiting'; END IF;
  PERFORM private.consume_admin_step_up(p_step_up_id, p_admin_id, p_session_id, 'refund_debt_approve', p_refund_id::text,
    CASE WHEN p_decision = 'approve'
         THEN '{"amount":' || to_json(to_char(v.amount, 'FM999999999999990.00'))::text || ',"decision":"approve","reason":' || to_json(v_reason)::text || '}'
         ELSE '{"decision":"decline","reason":' || to_json(v_reason)::text || '}' END);
  SELECT pay.currency INTO v_currency FROM public.payments pay WHERE pay.id = v.payment_id;
  v_debt := CASE WHEN v_currency ~ '^[A-Z]{3}$' THEN private.refund_gate_debt(v.business_id, v_currency) END;
  IF p_decision = 'approve' THEN
    UPDATE public.refunds SET status = 'pending', approved_at = now(), approved_by = p_admin_id, decision_step_up_id = p_step_up_id
     WHERE id = v.id;
  ELSE
    UPDATE public.refunds SET status = 'declined', decision_step_up_id = p_step_up_id WHERE id = v.id;
  END IF;
  INSERT INTO public.admin_audit_logs (actor_id, action, entity_type, entity_id, details)
  VALUES ((SELECT pr.id FROM public.profiles pr WHERE pr.id = p_admin_id),
          CASE WHEN p_decision = 'approve' THEN 'refund_debt_approved' ELSE 'refund_debt_declined' END, 'refund', v.id,
          jsonb_build_object('admin_id', p_admin_id, 'business_id', v.business_id, 'currency', v_currency, 'amount', v.amount,
                             'owing_now', CASE WHEN v_debt < 0 THEN -v_debt ELSE 0 END, 'reason', v_reason, 'step_up_id', p_step_up_id));
  RETURN jsonb_build_object('status', CASE WHEN p_decision = 'approve' THEN 'approved' ELSE 'declined' END,
                            'owing_now', CASE WHEN v_debt < 0 THEN -v_debt ELSE 0 END);
END
$function$;

-- ── 10. Withheld payouts ──
CREATE OR REPLACE FUNCTION private.reject_payout_choice(p_payout_id uuid, p_reason text, p_withhold boolean, p_admin_id uuid)
 RETURNS jsonb
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO ''
AS $function$
-- M573: reject to pay later, or withhold until released.
DECLARE v_business uuid; r record;
BEGIN
  IF p_withhold IS NULL THEN RAISE EXCEPTION 'reject_choice_required'; END IF;
  IF p_withhold AND p_admin_id IS NULL THEN RAISE EXCEPTION 'reject_admin_required'; END IF;
  SELECT b.business_id INTO v_business FROM public.business_payouts b WHERE b.id = p_payout_id;
  IF FOUND THEN PERFORM accounting_private.accounting_business_lock(v_business); END IF;
  SELECT x.rejected_id, x.adjustments_released INTO r FROM private.reject_payout(p_payout_id, p_reason) x;
  IF p_withhold THEN
    UPDATE public.business_payouts SET withheld_at = now(), withheld_by = p_admin_id WHERE id = p_payout_id;
    INSERT INTO public.admin_audit_logs (actor_id, action, entity_type, entity_id, details)
    VALUES ((SELECT pr.id FROM public.profiles pr WHERE pr.id = p_admin_id), 'payout_withheld', 'business_payout', p_payout_id,
            jsonb_build_object('admin_id', p_admin_id, 'business_id', v_business, 'reason', p_reason));
  END IF;
  RETURN jsonb_build_object('rejected_id', r.rejected_id, 'adjustments_released', r.adjustments_released, 'withheld', p_withhold);
END
$function$;

CREATE OR REPLACE FUNCTION private.release_withheld_payout(p_payout_id uuid, p_admin_id uuid, p_session_id text, p_step_up_id uuid)
 RETURNS jsonb
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO ''
AS $function$
-- M573: release withheld money into the next payout.
DECLARE v record;
BEGIN
  SELECT b.business_id INTO v FROM public.business_payouts b WHERE b.id = p_payout_id;
  IF NOT FOUND THEN RAISE EXCEPTION 'release_refused: not_found'; END IF;
  PERFORM accounting_private.accounting_business_lock(v.business_id);
  SELECT b.id, b.business_id, b.currency, b.status, b.net_amount, b.withheld_at, b.released_at INTO v
    FROM public.business_payouts b WHERE b.id = p_payout_id FOR UPDATE;
  IF v.status <> 'rejected' OR v.withheld_at IS NULL OR v.released_at IS NOT NULL THEN RAISE EXCEPTION 'release_refused: not_withheld'; END IF;
  PERFORM private.consume_admin_step_up(p_step_up_id, p_admin_id, p_session_id, 'payout_release_withheld', p_payout_id::text,
    '{"amount":' || to_json(to_char(v.net_amount, 'FM999999999999990.00'))::text || '}');
  UPDATE public.business_payouts SET released_at = now(), released_by = p_admin_id, updated_at = now() WHERE id = p_payout_id;
  INSERT INTO public.admin_audit_logs (actor_id, action, entity_type, entity_id, details)
  VALUES ((SELECT pr.id FROM public.profiles pr WHERE pr.id = p_admin_id), 'payout_withheld_released', 'business_payout', p_payout_id,
          jsonb_build_object('admin_id', p_admin_id, 'business_id', v.business_id, 'currency', v.currency, 'amount', v.net_amount,
                             'step_up_id', p_step_up_id));
  RETURN jsonb_build_object('status', 'released', 'amount', v.net_amount);
END
$function$;

-- ── 11. Write-offs ──
CREATE OR REPLACE FUNCTION private.prepare_debt_write_off(p_business_id uuid, p_currency text, p_amount numeric, p_reason text,
  p_admin_id uuid, p_session_id text, p_step_up_id uuid)
 RETURNS jsonb
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO ''
AS $function$
-- M573: prepare a debt write-off (up to the shop's realized debt).
DECLARE f jsonb; v_debt numeric; v_id uuid; v_reason text := btrim(COALESCE(p_reason, ''));
BEGIN
  IF p_business_id IS NULL OR p_currency IS NULL OR p_currency !~ '^[A-Z]{3}$' THEN RAISE EXCEPTION 'write_off_refused: invalid_request'; END IF;
  IF p_amount IS NULL OR p_amount <= 0 OR p_amount <> round(p_amount, 2) THEN RAISE EXCEPTION 'write_off_refused: invalid_amount'; END IF;
  IF v_reason = '' OR length(v_reason) > 1000 THEN RAISE EXCEPTION 'write_off_refused: reason_required'; END IF;
  PERFORM accounting_private.accounting_business_lock(p_business_id);
  f := private.payout_figures(p_business_id, p_currency);
  IF f ? 'refused' THEN RAISE EXCEPTION 'write_off_refused: %', f->>'refused'; END IF;
  -- An open payout may hold money a failed stop left committed: decide once it is settled or stopped.
  IF EXISTS (SELECT 1 FROM public.business_payouts b WHERE b.business_id = p_business_id AND b.currency = p_currency
               AND (b.status IN ('pending', 'held') OR (b.status = 'approved' AND b.transfer_method IS NULL))) THEN
    RAISE EXCEPTION 'write_off_refused: open_payout';
  END IF;
  -- Only debt already realized: unfinished, waiting and reported refunds and
  -- withheld money may still go away, so they are left out.
  v_debt := greatest(0, -((f->>'owed_now')::numeric + (f->>'hold_back')::numeric + (f->>'withheld')::numeric));
  IF p_amount > v_debt THEN RAISE EXCEPTION 'write_off_refused: more_than_debt'; END IF;
  PERFORM private.consume_admin_step_up(p_step_up_id, p_admin_id, p_session_id, 'debt_writeoff_prepare', p_business_id::text,
    '{"amount":' || to_json(to_char(p_amount, 'FM999999999999990.00'))::text || ',"currency":' || to_json(p_currency)::text
    || ',"decision":"prepare","reason":' || to_json(v_reason)::text || '}');
  INSERT INTO public.debt_write_offs (business_id, currency, amount, reason, state, prepared_by, prepare_step_up_id)
  VALUES (p_business_id, p_currency, p_amount, v_reason, 'prepared', p_admin_id, p_step_up_id) RETURNING id INTO v_id;
  INSERT INTO public.admin_audit_logs (actor_id, action, entity_type, entity_id, details)
  VALUES ((SELECT pr.id FROM public.profiles pr WHERE pr.id = p_admin_id), 'debt_write_off_prepared', 'debt_write_off', v_id,
          jsonb_build_object('admin_id', p_admin_id, 'business_id', p_business_id, 'currency', p_currency, 'amount', p_amount,
                             'debt', v_debt, 'reason', v_reason, 'step_up_id', p_step_up_id));
  RETURN jsonb_build_object('write_off_id', v_id, 'state', 'prepared', 'debt', v_debt);
END
$function$;

-- Cancel (the preparer or an approver), approve or decline (an approver only).
CREATE OR REPLACE FUNCTION private.decide_debt_write_off(p_write_off_id uuid, p_decision text, p_admin_id uuid, p_session_id text,
  p_step_up_id uuid, p_reason text)
 RETURNS jsonb
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO ''
AS $function$
-- M573: cancel, approve or decline a debt write-off.
DECLARE w record; f jsonb; v_debt numeric; v_approver boolean; v_reason text := NULLIF(btrim(COALESCE(p_reason, '')), '');
BEGIN
  IF p_decision IS NULL OR p_decision NOT IN ('cancel', 'approve', 'decline') THEN RAISE EXCEPTION 'write_off_refused: invalid_decision'; END IF;
  IF p_decision = 'decline' AND (v_reason IS NULL OR length(v_reason) > 1000) THEN RAISE EXCEPTION 'write_off_refused: reason_required'; END IF;
  SELECT x.business_id INTO w FROM public.debt_write_offs x WHERE x.id = p_write_off_id;
  IF NOT FOUND THEN RAISE EXCEPTION 'write_off_refused: not_found'; END IF;
  PERFORM accounting_private.accounting_business_lock(w.business_id);
  SELECT x.* INTO w FROM public.debt_write_offs x WHERE x.id = p_write_off_id FOR UPDATE;
  IF w.state <> 'prepared' THEN RAISE EXCEPTION 'write_off_refused: already_decided'; END IF;
  v_approver := EXISTS (SELECT 1 FROM public.platform_owner_approvers a WHERE a.admin_user_id = p_admin_id);
  IF p_decision IN ('approve', 'decline') AND NOT v_approver THEN RAISE EXCEPTION 'write_off_refused: not_an_approver'; END IF;
  IF p_decision = 'cancel' AND NOT v_approver AND p_admin_id IS DISTINCT FROM w.prepared_by THEN
    RAISE EXCEPTION 'write_off_refused: not_preparer';
  END IF;
  PERFORM private.consume_admin_step_up(p_step_up_id, p_admin_id, p_session_id,
    CASE WHEN p_decision = 'cancel' THEN 'debt_writeoff_prepare' ELSE 'debt_writeoff_approve' END, p_write_off_id::text,
    CASE p_decision
      WHEN 'cancel' THEN '{"decision":"cancel"}'
      WHEN 'approve' THEN '{"amount":' || to_json(to_char(w.amount, 'FM999999999999990.00'))::text || ',"decision":"approve"}'
      ELSE '{"decision":"decline","reason":' || to_json(v_reason)::text || '}' END);
  IF p_decision = 'approve' THEN
    f := private.payout_figures(w.business_id, w.currency);
    IF f ? 'refused' THEN RAISE EXCEPTION 'write_off_refused: %', f->>'refused'; END IF;
    -- An open payout may hold money a failed stop left committed: decide once it is settled or stopped.
    IF EXISTS (SELECT 1 FROM public.business_payouts b WHERE b.business_id = w.business_id AND b.currency = w.currency
                 AND (b.status IN ('pending', 'held') OR (b.status = 'approved' AND b.transfer_method IS NULL))) THEN
      RAISE EXCEPTION 'write_off_refused: open_payout';
    END IF;
    v_debt := greatest(0, -((f->>'owed_now')::numeric + (f->>'hold_back')::numeric + (f->>'withheld')::numeric));
    IF v_debt < w.amount THEN RAISE EXCEPTION 'write_off_refused: debt_smaller'; END IF;
  END IF;
  UPDATE public.debt_write_offs
     SET state = CASE p_decision WHEN 'cancel' THEN 'cancelled' WHEN 'approve' THEN 'approved' ELSE 'declined' END,
         decided_by = p_admin_id, decided_at = now(), decision_step_up_id = p_step_up_id,
         decision_reason = CASE WHEN p_decision = 'decline' THEN v_reason END, updated_at = now()
   WHERE id = w.id;
  IF p_decision = 'approve' THEN
    INSERT INTO public.payout_adjustments (business_id, amount, reason, currency, write_off_id)
    VALUES (w.business_id, w.amount, 'Debt write-off', w.currency, w.id);
  END IF;
  INSERT INTO public.admin_audit_logs (actor_id, action, entity_type, entity_id, details)
  VALUES ((SELECT pr.id FROM public.profiles pr WHERE pr.id = p_admin_id),
          CASE p_decision WHEN 'cancel' THEN 'debt_write_off_cancelled' WHEN 'approve' THEN 'debt_write_off_approved' ELSE 'debt_write_off_declined' END,
          'debt_write_off', w.id,
          jsonb_build_object('admin_id', p_admin_id, 'prepared_by', w.prepared_by, 'business_id', w.business_id, 'currency', w.currency,
                             'amount', w.amount, 'debt', v_debt, 'reason', v_reason, 'step_up_id', p_step_up_id));
  RETURN jsonb_build_object('write_off_id', w.id,
                            'state', CASE p_decision WHEN 'cancel' THEN 'cancelled' WHEN 'approve' THEN 'approved' ELSE 'declined' END);
END
$function$;

-- ── 12. Email marks: claim, then stamp ──
CREATE OR REPLACE FUNCTION private.claim_email_mark(p_kind text, p_refund_id uuid, p_business_id uuid, p_currency text)
 RETURNS jsonb
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO ''
AS $function$
-- M573: claim an email mark (once per refund or per shop and currency).
DECLARE m record; v_id uuid;
BEGIN
  IF p_kind IS NULL OR p_kind NOT IN ('W13', 'N32', 'N24', 'switch_on') OR p_business_id IS NULL
     OR p_currency IS NULL OR p_currency !~ '^[A-Z]{3}$' OR ((p_kind = 'switch_on') <> (p_refund_id IS NULL)) THEN
    RAISE EXCEPTION 'email_mark_invalid';
  END IF;
  IF p_refund_id IS NOT NULL AND NOT EXISTS (SELECT 1 FROM public.refunds r JOIN public.payments pay ON pay.id = r.payment_id
       WHERE r.id = p_refund_id AND r.business_id = p_business_id AND pay.currency = p_currency) THEN
    RAISE EXCEPTION 'email_mark_invalid';
  END IF;
  INSERT INTO public.payout_email_marks (kind, refund_id, business_id, currency)
  VALUES (p_kind, p_refund_id, p_business_id, p_currency)
  ON CONFLICT DO NOTHING RETURNING id INTO v_id;
  IF v_id IS NOT NULL THEN RETURN jsonb_build_object('status', 'claimed', 'mark_id', v_id, 'kind', p_kind); END IF;
  SELECT x.* INTO m FROM public.payout_email_marks x
   WHERE CASE WHEN p_kind = 'switch_on' THEN x.kind = 'switch_on' AND x.business_id = p_business_id AND x.currency = p_currency
              WHEN p_kind = 'N24' THEN x.kind = 'N24' AND x.refund_id = p_refund_id
              ELSE x.kind IN ('W13', 'N32') AND x.refund_id = p_refund_id END
   FOR UPDATE;
  IF m.sent_at IS NOT NULL THEN RETURN jsonb_build_object('status', 'already_sent', 'mark_id', m.id, 'kind', m.kind); END IF;
  IF m.kind = p_kind AND m.attempts < 2 AND m.claimed_at < now() - interval '1 hour' THEN
    UPDATE public.payout_email_marks SET claimed_at = now(), attempts = attempts + 1 WHERE id = m.id;
    RETURN jsonb_build_object('status', 'claimed', 'mark_id', m.id, 'kind', m.kind, 'retry', true);
  END IF;
  RETURN jsonb_build_object('status', 'in_progress', 'mark_id', m.id, 'kind', m.kind);
END
$function$;

CREATE OR REPLACE FUNCTION private.stamp_email_mark(p_mark_id uuid)
 RETURNS boolean
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO ''
AS $function$
-- M573: stamp an email mark sent.
BEGIN
  UPDATE public.payout_email_marks SET sent_at = now() WHERE id = p_mark_id AND sent_at IS NULL;
  RETURN FOUND;
END
$function$;

-- ── 13. Wrappers for the app (M518 pattern) ──
CREATE OR REPLACE FUNCTION public.claim_refund_dispatch(p_refund_id uuid, p_recovery_token uuid, p_gate boolean)
 RETURNS TABLE(claimed boolean, refund_id uuid, payment_id uuid, amount numeric, gateway text, gateway_reference text, refund_type text, is_direct_split boolean, connect_account_id text, provider_connection_id text, awaiting_approval boolean)
 LANGUAGE sql SECURITY INVOKER SET search_path TO 'public', 'pg_temp'
AS $function$ SELECT * FROM private.claim_refund_dispatch_gated(p_refund_id, p_recovery_token, p_gate) $function$;
CREATE OR REPLACE FUNCTION public.svc_decide_waiting_refund(p_refund_id uuid, p_admin_id uuid, p_session_id text, p_step_up_id uuid,
  p_decision text, p_reason text)
 RETURNS jsonb LANGUAGE sql SECURITY INVOKER SET search_path TO 'public', 'pg_temp'
AS $function$ SELECT private.decide_waiting_refund(p_refund_id, p_admin_id, p_session_id, p_step_up_id, p_decision, p_reason) $function$;
CREATE OR REPLACE FUNCTION public.svc_reject_payout_choice(p_payout_id uuid, p_reason text, p_withhold boolean, p_admin_id uuid)
 RETURNS jsonb LANGUAGE sql SECURITY INVOKER SET search_path TO 'public', 'pg_temp'
AS $function$ SELECT private.reject_payout_choice(p_payout_id, p_reason, p_withhold, p_admin_id) $function$;
CREATE OR REPLACE FUNCTION public.svc_release_withheld_payout(p_payout_id uuid, p_admin_id uuid, p_session_id text, p_step_up_id uuid)
 RETURNS jsonb LANGUAGE sql SECURITY INVOKER SET search_path TO 'public', 'pg_temp'
AS $function$ SELECT private.release_withheld_payout(p_payout_id, p_admin_id, p_session_id, p_step_up_id) $function$;
CREATE OR REPLACE FUNCTION public.svc_prepare_debt_write_off(p_business_id uuid, p_currency text, p_amount numeric, p_reason text,
  p_admin_id uuid, p_session_id text, p_step_up_id uuid)
 RETURNS jsonb LANGUAGE sql SECURITY INVOKER SET search_path TO 'public', 'pg_temp'
AS $function$ SELECT private.prepare_debt_write_off(p_business_id, p_currency, p_amount, p_reason, p_admin_id, p_session_id, p_step_up_id) $function$;
CREATE OR REPLACE FUNCTION public.svc_decide_debt_write_off(p_write_off_id uuid, p_decision text, p_admin_id uuid, p_session_id text,
  p_step_up_id uuid, p_reason text)
 RETURNS jsonb LANGUAGE sql SECURITY INVOKER SET search_path TO 'public', 'pg_temp'
AS $function$ SELECT private.decide_debt_write_off(p_write_off_id, p_decision, p_admin_id, p_session_id, p_step_up_id, p_reason) $function$;
CREATE OR REPLACE FUNCTION public.svc_claim_email_mark(p_kind text, p_refund_id uuid, p_business_id uuid, p_currency text)
 RETURNS jsonb LANGUAGE sql SECURITY INVOKER SET search_path TO 'public', 'pg_temp'
AS $function$ SELECT private.claim_email_mark(p_kind, p_refund_id, p_business_id, p_currency) $function$;
CREATE OR REPLACE FUNCTION public.svc_stamp_email_mark(p_mark_id uuid)
 RETURNS boolean LANGUAGE sql SECURITY INVOKER SET search_path TO 'public', 'pg_temp'
AS $function$ SELECT private.stamp_email_mark(p_mark_id) $function$;

-- ── 14. Grants ──
-- Internal helpers and the trigger function: no EXECUTE for any app role.
REVOKE ALL ON FUNCTION private.guard_write_off_line(), private.refund_owed_effect(uuid), private.sale_paid_out(uuid),
  private.refund_gate_debt(uuid,text), private.fee_only_allowance(uuid,text,uuid)
  FROM PUBLIC, anon, authenticated, service_role;
-- Bodies reached through the wrappers: service_role only.
REVOKE ALL ON FUNCTION private.claim_refund_dispatch_gated(uuid,uuid,boolean), private.decide_waiting_refund(uuid,uuid,text,uuid,text,text),
  private.reject_payout_choice(uuid,text,boolean,uuid), private.release_withheld_payout(uuid,uuid,text,uuid),
  private.prepare_debt_write_off(uuid,text,numeric,text,uuid,text,uuid), private.decide_debt_write_off(uuid,text,uuid,text,uuid,text),
  private.claim_email_mark(text,uuid,uuid,text), private.stamp_email_mark(uuid) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION private.claim_refund_dispatch_gated(uuid,uuid,boolean), private.decide_waiting_refund(uuid,uuid,text,uuid,text,text),
  private.reject_payout_choice(uuid,text,boolean,uuid), private.release_withheld_payout(uuid,uuid,text,uuid),
  private.prepare_debt_write_off(uuid,text,numeric,text,uuid,text,uuid), private.decide_debt_write_off(uuid,text,uuid,text,uuid,text),
  private.claim_email_mark(text,uuid,uuid,text), private.stamp_email_mark(uuid) TO service_role;
REVOKE ALL ON FUNCTION public.claim_refund_dispatch(uuid,uuid,boolean), public.svc_decide_waiting_refund(uuid,uuid,text,uuid,text,text),
  public.svc_reject_payout_choice(uuid,text,boolean,uuid), public.svc_release_withheld_payout(uuid,uuid,text,uuid),
  public.svc_prepare_debt_write_off(uuid,text,numeric,text,uuid,text,uuid), public.svc_decide_debt_write_off(uuid,text,uuid,text,uuid,text),
  public.svc_claim_email_mark(text,uuid,uuid,text), public.svc_stamp_email_mark(uuid) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.claim_refund_dispatch(uuid,uuid,boolean), public.svc_decide_waiting_refund(uuid,uuid,text,uuid,text,text),
  public.svc_reject_payout_choice(uuid,text,boolean,uuid), public.svc_release_withheld_payout(uuid,uuid,text,uuid),
  public.svc_prepare_debt_write_off(uuid,text,numeric,text,uuid,text,uuid), public.svc_decide_debt_write_off(uuid,text,uuid,text,uuid,text),
  public.svc_claim_email_mark(text,uuid,uuid,text), public.svc_stamp_email_mark(uuid) TO service_role;

-- ── 15. Attributes of the restated functions (DB-002) ──
DO $m573_attributes$
DECLARE b record; a record;
BEGIN
  FOR b IN SELECT * FROM m573_before LOOP
    SELECT p.prokind, p.prosecdef, p.proconfig, p.proowner, p.proacl::text AS acl, p.pronamespace INTO a
      FROM pg_proc p WHERE p.oid = b.sig::regprocedure;
    IF (a.prokind, a.prosecdef, a.proconfig, a.proowner, a.acl, a.pronamespace)
       IS DISTINCT FROM (b.prokind, b.prosecdef, b.proconfig, b.proowner, b.acl, b.pronamespace) THEN
      RAISE EXCEPTION 'M573: % lost an attribute', b.sig;
    END IF;
  END LOOP;
END $m573_attributes$;
DROP TABLE pg_temp.m573_before;

-- ── 16. Verification ──
DO $m573_verify$
DECLARE v_sig text; v_role text; v_col text; v_tab text;
BEGIN
  FOREACH v_sig IN ARRAY ARRAY['private.guard_write_off_line()', 'private.refund_owed_effect(uuid)', 'private.sale_paid_out(uuid)',
      'private.refund_gate_debt(uuid,text)', 'private.fee_only_allowance(uuid,text,uuid)',
      'private.claim_refund_dispatch_gated(uuid,uuid,boolean)', 'private.decide_waiting_refund(uuid,uuid,text,uuid,text,text)',
      'private.reject_payout_choice(uuid,text,boolean,uuid)', 'private.release_withheld_payout(uuid,uuid,text,uuid)',
      'private.prepare_debt_write_off(uuid,text,numeric,text,uuid,text,uuid)', 'private.decide_debt_write_off(uuid,text,uuid,text,uuid,text)',
      'private.claim_email_mark(text,uuid,uuid,text)', 'private.stamp_email_mark(uuid)',
      'private.payout_figures(uuid,text,uuid)', 'private.create_payout(jsonb)'] LOOP
    IF NOT EXISTS (SELECT 1 FROM pg_proc WHERE oid = v_sig::regprocedure AND prosecdef AND proconfig = ARRAY['search_path=""']) THEN
      RAISE EXCEPTION 'M573 verify: % must be SECURITY DEFINER with an empty search_path', v_sig;
    END IF;
    IF has_function_privilege('anon', v_sig, 'EXECUTE') OR has_function_privilege('authenticated', v_sig, 'EXECUTE') THEN
      RAISE EXCEPTION 'M573 verify: % exposed', v_sig;
    END IF;
  END LOOP;
  FOREACH v_sig IN ARRAY ARRAY['private.guard_write_off_line()', 'private.refund_owed_effect(uuid)', 'private.sale_paid_out(uuid)',
      'private.refund_gate_debt(uuid,text)', 'private.fee_only_allowance(uuid,text,uuid)'] LOOP
    IF has_function_privilege('service_role', v_sig, 'EXECUTE') THEN RAISE EXCEPTION 'M573 verify: % executable by service_role', v_sig; END IF;
  END LOOP;
  FOREACH v_sig IN ARRAY ARRAY['public.claim_refund_dispatch(uuid,uuid,boolean)', 'public.svc_decide_waiting_refund(uuid,uuid,text,uuid,text,text)',
      'public.svc_reject_payout_choice(uuid,text,boolean,uuid)', 'public.svc_release_withheld_payout(uuid,uuid,text,uuid)',
      'public.svc_prepare_debt_write_off(uuid,text,numeric,text,uuid,text,uuid)', 'public.svc_decide_debt_write_off(uuid,text,uuid,text,uuid,text)',
      'public.svc_claim_email_mark(text,uuid,uuid,text)', 'public.svc_stamp_email_mark(uuid)'] LOOP
    IF NOT EXISTS (SELECT 1 FROM pg_proc WHERE oid = v_sig::regprocedure AND NOT prosecdef
                     AND proconfig = ARRAY['search_path=public, pg_temp']) THEN
      RAISE EXCEPTION 'M573 verify: % must be an invoker wrapper', v_sig;
    END IF;
    IF NOT has_function_privilege('service_role', v_sig, 'EXECUTE')
       OR has_function_privilege('anon', v_sig, 'EXECUTE') OR has_function_privilege('authenticated', v_sig, 'EXECUTE') THEN
      RAISE EXCEPTION 'M573 verify: % grants', v_sig;
    END IF;
  END LOOP;
  -- The 3-argument claim has no default, so 2-argument calls reach the unchanged claim.
  IF (SELECT pronargdefaults FROM pg_proc WHERE oid = 'public.claim_refund_dispatch(uuid,uuid,boolean)'::regprocedure) <> 0
     OR NOT (SELECT prosrc LIKE '%M571: shop lock first%' FROM pg_proc WHERE oid = 'public.claim_refund_dispatch(uuid,uuid)'::regprocedure) THEN
    RAISE EXCEPTION 'M573 verify: claim_refund_dispatch overloads';
  END IF;
  -- New refund and line columns: service_role cannot write them. Browser
  -- roles hold table-wide grants on refunds and payout_adjustments in some
  -- environments; their writes are refused by RLS (no write policy for them).
  FOREACH v_col IN ARRAY ARRAY['approved_at', 'approved_by', 'decision_step_up_id'] LOOP
    IF has_column_privilege('service_role', 'public.refunds', v_col, 'UPDATE') OR has_column_privilege('service_role', 'public.refunds', v_col, 'INSERT') THEN
      RAISE EXCEPTION 'M573 verify: service_role can write refunds.%', v_col;
    END IF;
  END LOOP;
  IF has_column_privilege('service_role', 'public.payout_adjustments', 'write_off_id', 'UPDATE')
     OR has_column_privilege('service_role', 'public.payout_adjustments', 'write_off_id', 'INSERT') THEN
    RAISE EXCEPTION 'M573 verify: service_role can write payout_adjustments.write_off_id';
  END IF;
  IF (SELECT count(*) FROM pg_class WHERE oid IN ('public.refunds'::regclass, 'public.payout_adjustments'::regclass) AND relrowsecurity) <> 2 THEN
    RAISE EXCEPTION 'M573 verify: refunds and payout_adjustments RLS';
  END IF;
  -- New payout columns and new tables: no app role writes them.
  FOREACH v_role IN ARRAY ARRAY['service_role', 'authenticated', 'anon'] LOOP
    FOREACH v_col IN ARRAY ARRAY['withheld_at', 'withheld_by', 'released_at', 'released_by'] LOOP
      IF has_column_privilege(v_role, 'public.business_payouts', v_col, 'UPDATE')
         OR has_column_privilege(v_role, 'public.business_payouts', v_col, 'INSERT') THEN
        RAISE EXCEPTION 'M573 verify: % can write business_payouts.%', v_role, v_col;
      END IF;
    END LOOP;
    FOREACH v_tab IN ARRAY ARRAY['public.platform_owner_approvers', 'public.debt_write_offs', 'public.payout_email_marks'] LOOP
      IF has_table_privilege(v_role, v_tab, 'INSERT') OR has_table_privilege(v_role, v_tab, 'UPDATE')
         OR has_table_privilege(v_role, v_tab, 'DELETE') OR has_table_privilege(v_role, v_tab, 'TRUNCATE')
         OR (v_role <> 'service_role' AND has_table_privilege(v_role, v_tab, 'SELECT')) THEN
        RAISE EXCEPTION 'M573 verify: % exposed to %', v_tab, v_role;
      END IF;
    END LOOP;
  END LOOP;
  IF (SELECT count(*) FROM pg_class WHERE oid IN ('public.platform_owner_approvers'::regclass, 'public.debt_write_offs'::regclass,
        'public.payout_email_marks'::regclass) AND relrowsecurity) <> 3
     OR EXISTS (SELECT 1 FROM pg_policy WHERE polrelid IN ('public.platform_owner_approvers'::regclass, 'public.debt_write_offs'::regclass,
        'public.payout_email_marks'::regclass)) THEN
    RAISE EXCEPTION 'M573 verify: new tables RLS';
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_trigger WHERE tgrelid = 'public.payout_adjustments'::regclass AND tgname = 'guard_write_off_line_573'
                   AND tgfoid = 'private.guard_write_off_line()'::regprocedure AND tgenabled = 'O') THEN
    RAISE EXCEPTION 'M573 verify: write-off line guard';
  END IF;
  IF (SELECT count(*) FROM pg_constraint WHERE convalidated AND conname IN ('payout_adjustment_one_source_573', 'write_off_adjustment_unlinked_573',
        'payout_adjustments_write_off_id_key', 'payout_adjustments_write_off_id_fkey', 'payout_withheld_573',
        'refunds_decision_step_up_id_key', 'refund_approval_573')) <> 7
     OR EXISTS (SELECT 1 FROM pg_constraint WHERE conrelid = 'public.payout_adjustments'::regclass AND conname = 'payout_adjustment_one_source_570') THEN
    RAISE EXCEPTION 'M573 verify: constraints';
  END IF;
  IF NOT (SELECT prosrc LIKE '%M573: payout figures%' FROM pg_proc WHERE oid = 'private.payout_figures(uuid,text,uuid)'::regprocedure)
     OR NOT (SELECT prosrc LIKE '%M573: create a payout%' FROM pg_proc WHERE oid = 'private.create_payout(jsonb)'::regprocedure) THEN
    RAISE EXCEPTION 'M573 verify: figures or create not restated';
  END IF;
END $m573_verify$;
