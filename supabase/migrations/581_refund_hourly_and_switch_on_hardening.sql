-- ══════════════════════════════════════════════════════════
-- 581: The hourly refund job's database steps and switch-on hardening
--
-- Email marks (payout_email_marks, M573/M580):
--   N14          once per refund: "your refund was approved and sent", whoever sent it
--   payouts_on   one platform row: the moment payouts were first seen switched on;
--                its claimed_at is the one switch-on time (event emails go only for
--                refunds after it, the switch-on email only for refunds before it)
--   debt_held    a refund whose debt email waits for one approved bank payout's W16
--                answer (refund and payout), so the answer acts on exactly those
--   payload      the subject and text of an email, saved at claim so a retry sends
--                the same email (no recipient address is stored)
-- private.claim_email_mark (M580 body pinned) is restated for the new kinds; a new
-- private.set_email_mark_payload saves the payload of an unsent mark.
-- private.refund_debt_email and private.switch_on_email (M580 bodies pinned) are
-- restated: the switch-on time is payouts_on's claimed_at; a refund before it is
-- left to the switch-on email; the bank-payout hold names its payouts; the
-- switch-on email names every refund it covers (so the app marks them).
-- private.reconcile_ambiguous_refund finishes a refund whose outcome was unknown
-- once the provider's own read says it succeeded or failed (read only; nothing is
-- sent). refunds.accepted_at is stamped (trigger) the first time a refund reaches
-- an accepted status; "before or after switch-on" is decided by when the provider
-- accepted the refund (older rows: finalized_at, dispatched_at, created_at).
-- refunds.checked_at and outside_refund_events.checked_at record when the hourly
-- job last looked at an unfinished item, so it rotates through all of them.
-- All app-reachable bodies are private SECURITY DEFINER with search_path ''
-- behind public.svc_* invoker wrappers, EXECUTE for service_role only. The only data
-- written: where M580's switch-on run already started, payouts_on takes its start time.
-- Re-running the file changes nothing.
-- ══════════════════════════════════════════════════════════

-- ── 1. Source pins (the M580 bodies) ──
DO $m581_pin$
DECLARE v record;
BEGIN
  FOR v IN SELECT * FROM (VALUES
      ('private.claim_email_mark(text,uuid,uuid,text,uuid)', 'M581: claim an email mark',
       '3e914db50f88ea00655131a0d8657ca75bc8127bc0a60bfdcbb8a2e433a80cb4', '629e914a583a65b130b050614d226719'),
      ('private.refund_debt_email(uuid)', 'M581: W13 or N32 for one refund',
       '0c52234e9c46e88287e4109e43bbd92689a5db0a73666e1461e89141bd868b71', 'ba66655c2d021051cd61f6d5a5957ba1'),
      ('private.switch_on_email(uuid,text)', 'M581: the switch-on email',
       '7e4d00ce1907036ee258b6cea798771c22f4c6d3c966c866ada8d239faebcbf7', 'b1dcd7737c0fff1737903eae42cbc45e')
    ) AS t(sig, marker, body_sha, def_md5) LOOP
    IF to_regprocedure(v.sig) IS NULL THEN RAISE EXCEPTION 'M581: % is missing', v.sig; END IF;
    CONTINUE WHEN (SELECT prosrc LIKE '%' || v.marker || '%' FROM pg_proc WHERE oid = to_regprocedure(v.sig));
    IF (SELECT encode(sha256(convert_to(prosrc, 'UTF8')), 'hex') FROM pg_proc WHERE oid = to_regprocedure(v.sig)) IS DISTINCT FROM v.body_sha
       OR md5(pg_get_functiondef(to_regprocedure(v.sig))) IS DISTINCT FROM v.def_md5 THEN
      RAISE EXCEPTION 'M581: % source drift', v.sig;
    END IF;
  END LOOP;
END $m581_pin$;

DROP TABLE IF EXISTS pg_temp.m581_before;
CREATE TEMP TABLE m581_before AS
SELECT p.oid::regprocedure::text AS sig, p.prokind, p.prosecdef, p.proconfig, p.proowner, p.proacl::text AS acl, p.pronamespace, p.provolatile
FROM pg_proc p WHERE p.oid IN ('private.claim_email_mark(text,uuid,uuid,text,uuid)'::regprocedure,
  'private.refund_debt_email(uuid)'::regprocedure, 'private.switch_on_email(uuid,text)'::regprocedure);

-- ── 2. Email marks: N14, payouts_on, debt_held, payload ──
ALTER TABLE public.payout_email_marks ADD COLUMN IF NOT EXISTS payload jsonb;
ALTER TABLE public.payout_email_marks DROP CONSTRAINT IF EXISTS payout_email_marks_payload_check;
ALTER TABLE public.payout_email_marks ADD CONSTRAINT payout_email_marks_payload_check CHECK (payload IS NULL OR (
  jsonb_typeof(payload) = 'object' AND payload ?& ARRAY['subject', 'text'] AND (payload - 'subject' - 'text') = '{}'::jsonb
  AND jsonb_typeof(payload->'subject') = 'string' AND jsonb_typeof(payload->'text') = 'string'));
ALTER TABLE public.payout_email_marks DROP CONSTRAINT IF EXISTS payout_email_marks_kind_check;
ALTER TABLE public.payout_email_marks ADD CONSTRAINT payout_email_marks_kind_check
  CHECK (kind IN ('W13', 'N32', 'N24', 'switch_on', 'W10', 'debt_checked', 'switch_on_run', 'N14', 'payouts_on', 'debt_held'));
ALTER TABLE public.payout_email_marks DROP CONSTRAINT IF EXISTS payout_email_mark_target;
ALTER TABLE public.payout_email_marks ADD CONSTRAINT payout_email_mark_target CHECK (CASE kind
  WHEN 'switch_on_run' THEN refund_id IS NULL AND payout_id IS NULL AND business_id IS NULL AND currency IS NULL
  WHEN 'payouts_on' THEN refund_id IS NULL AND payout_id IS NULL AND business_id IS NULL AND currency IS NULL
  WHEN 'switch_on' THEN refund_id IS NULL AND payout_id IS NULL AND business_id IS NOT NULL AND currency IS NOT NULL
  WHEN 'W10' THEN refund_id IS NULL AND payout_id IS NOT NULL AND business_id IS NOT NULL AND currency IS NOT NULL
  WHEN 'debt_held' THEN refund_id IS NOT NULL AND payout_id IS NOT NULL AND business_id IS NOT NULL AND currency IS NOT NULL
  ELSE refund_id IS NOT NULL AND payout_id IS NULL AND business_id IS NOT NULL AND currency IS NOT NULL END);
CREATE UNIQUE INDEX IF NOT EXISTS payout_email_marks_n14_581 ON public.payout_email_marks (refund_id) WHERE kind = 'N14';
CREATE UNIQUE INDEX IF NOT EXISTS payout_email_marks_payouts_on_581 ON public.payout_email_marks ((true)) WHERE kind = 'payouts_on';
CREATE UNIQUE INDEX IF NOT EXISTS payout_email_marks_debt_held_581 ON public.payout_email_marks (refund_id, payout_id) WHERE kind = 'debt_held';
-- An install where M580's switch-on run already started: that start is the switch-on time
-- (payouts were on then), so refunds accepted since keep their own emails. One row at most;
-- nothing when there is no run or payouts_on already exists.
INSERT INTO public.payout_email_marks (kind, claimed_at, sent_at)
SELECT 'payouts_on', m.claimed_at, m.claimed_at FROM public.payout_email_marks m
 WHERE m.kind = 'switch_on_run' AND NOT EXISTS (SELECT 1 FROM public.payout_email_marks x WHERE x.kind = 'payouts_on')
ON CONFLICT DO NOTHING;

-- ── 2b. When a refund was accepted; when the hourly job last looked at an item ──
ALTER TABLE public.refunds ADD COLUMN IF NOT EXISTS accepted_at timestamptz;
ALTER TABLE public.refunds ADD COLUMN IF NOT EXISTS checked_at timestamptz;
-- The debt-email recheck's own stamp: separate from checked_at, so rechecking a refund's
-- emails never delays the provider read of the same refund.
ALTER TABLE public.refunds ADD COLUMN IF NOT EXISTS debt_rechecked_at timestamptz;
ALTER TABLE public.outside_refund_events ADD COLUMN IF NOT EXISTS checked_at timestamptz;

-- BEFORE triggers on refunds fire in name order: guard_merchant_tax_refund_980 first
-- (identity checks on taxed refunds), then this one; match_outside_refund_event_572 is
-- AFTER and only on provider_refund_id. This one only ever sets NEW.accepted_at (when it
-- is still NULL and the new status is accepted) and always returns NEW: it never blocks
-- or changes anything else.
CREATE OR REPLACE FUNCTION private.refund_accepted_at_581()
 RETURNS trigger
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO ''
AS $function$
-- M581: the first time a refund reaches an accepted status, stamp when.
BEGIN
  IF NEW.accepted_at IS NULL AND NEW.status IN ('success', 'provider_pending', 'provider_success_unfinalized') THEN
    IF TG_OP = 'UPDATE' AND OLD.status IN ('success', 'provider_pending', 'provider_success_unfinalized') THEN
      -- Accepted before M581 (no stamp yet): the time it was accepted then, never the time of this update.
      NEW.accepted_at := COALESCE(OLD.finalized_at, OLD.dispatched_at, OLD.created_at);
    ELSE
      NEW.accepted_at := clock_timestamp();
    END IF;
  END IF;
  RETURN NEW;
END
$function$;
REVOKE ALL ON FUNCTION private.refund_accepted_at_581() FROM PUBLIC, anon, authenticated, service_role;
DROP TRIGGER IF EXISTS refund_accepted_at_581 ON public.refunds;
CREATE TRIGGER refund_accepted_at_581 BEFORE INSERT OR UPDATE OF status ON public.refunds
  FOR EACH ROW EXECUTE FUNCTION private.refund_accepted_at_581();
-- Only the trigger writes accepted_at and only mark_hourly_checked writes checked_at:
-- no app role may write them (as M573's approval columns; verified below).
REVOKE INSERT (accepted_at, checked_at, debt_rechecked_at), UPDATE (accepted_at, checked_at, debt_rechecked_at) ON public.refunds FROM service_role, anon, authenticated;
REVOKE INSERT (checked_at), UPDATE (checked_at) ON public.outside_refund_events FROM service_role, anon, authenticated;

-- The hourly job stamps each unfinished refund and deferred event it looked at, so
-- the oldest unresolved items can never hold back the rest (it orders by this stamp).
CREATE OR REPLACE FUNCTION private.mark_hourly_checked(p_refund_ids uuid[], p_event_ids uuid[])
 RETURNS integer
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO ''
AS $function$
-- M581: the hourly job looked at these unfinished refunds and deferred events.
DECLARE n integer := 0; m integer := 0;
BEGIN
  IF cardinality(COALESCE(p_refund_ids, '{}')) + cardinality(COALESCE(p_event_ids, '{}')) > 500 THEN RAISE EXCEPTION 'mark_hourly_checked_too_many'; END IF;
  UPDATE public.refunds SET checked_at = now()
   WHERE id = ANY (COALESCE(p_refund_ids, '{}'))
     AND status IN ('pending', 'provider_pending', 'provider_ambiguous', 'provider_success_unfinalized');
  GET DIAGNOSTICS n = ROW_COUNT;
  UPDATE public.outside_refund_events SET checked_at = now() WHERE id = ANY (COALESCE(p_event_ids, '{}')) AND state = 'deferred';
  GET DIAGNOSTICS m = ROW_COUNT;
  RETURN n + m;
END
$function$;


-- The hourly job's debt-email recheck stamps each accepted refund it checked again.
CREATE OR REPLACE FUNCTION private.mark_debt_rechecked(p_refund_ids uuid[])
 RETURNS integer
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO ''
AS $function$
-- M581: the hourly job checked these accepted refunds' debt emails again.
DECLARE n integer := 0;
BEGIN
  IF cardinality(COALESCE(p_refund_ids, '{}')) > 500 THEN RAISE EXCEPTION 'mark_debt_rechecked_too_many'; END IF;
  UPDATE public.refunds SET debt_rechecked_at = now()
   WHERE id = ANY (COALESCE(p_refund_ids, '{}')) AND status IN ('success', 'provider_pending', 'provider_success_unfinalized');
  GET DIAGNOSTICS n = ROW_COUNT;
  RETURN n;
END
$function$;
-- ── 3. Claim a mark (restated for the new kinds) ──
CREATE OR REPLACE FUNCTION private.claim_email_mark(p_kind text, p_refund_id uuid, p_business_id uuid, p_currency text,
  p_payout_id uuid DEFAULT NULL)
 RETURNS jsonb
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO ''
AS $function$
-- M581: claim an email mark (once per refund, per stopped payout, per refund and held payout, per shop and currency, or once ever for a platform row).
DECLARE m record; v_id uuid;
BEGIN
  IF p_kind IN ('switch_on_run', 'payouts_on') THEN
    IF p_refund_id IS NOT NULL OR p_business_id IS NOT NULL OR p_currency IS NOT NULL OR p_payout_id IS NOT NULL THEN
      RAISE EXCEPTION 'email_mark_invalid';
    END IF;
  ELSIF p_kind IS NULL OR p_kind NOT IN ('W13', 'N32', 'N24', 'switch_on', 'W10', 'debt_checked', 'N14', 'debt_held') OR p_business_id IS NULL
     OR p_currency IS NULL OR p_currency !~ '^[A-Z]{3}$'
     OR (p_kind = 'switch_on' AND (p_refund_id IS NOT NULL OR p_payout_id IS NOT NULL))
     OR (p_kind = 'W10' AND (p_payout_id IS NULL OR p_refund_id IS NOT NULL))
     OR (p_kind = 'debt_held' AND (p_payout_id IS NULL OR p_refund_id IS NULL))
     OR (p_kind IN ('W13', 'N32', 'N24', 'debt_checked', 'N14') AND (p_refund_id IS NULL OR p_payout_id IS NOT NULL)) THEN
    RAISE EXCEPTION 'email_mark_invalid';
  END IF;
  IF p_refund_id IS NOT NULL AND NOT EXISTS (SELECT 1 FROM public.refunds r JOIN public.payments pay ON pay.id = r.payment_id
       WHERE r.id = p_refund_id AND r.business_id = p_business_id AND pay.currency = p_currency) THEN
    RAISE EXCEPTION 'email_mark_invalid';
  END IF;
  IF p_payout_id IS NOT NULL AND NOT EXISTS (SELECT 1 FROM public.business_payouts b
       WHERE b.id = p_payout_id AND b.business_id = p_business_id AND b.currency = p_currency) THEN
    RAISE EXCEPTION 'email_mark_invalid';
  END IF;
  INSERT INTO public.payout_email_marks (kind, refund_id, business_id, currency, payout_id)
  VALUES (p_kind, p_refund_id, p_business_id, p_currency, p_payout_id)
  ON CONFLICT DO NOTHING RETURNING id INTO v_id;
  IF v_id IS NOT NULL THEN RETURN jsonb_build_object('status', 'claimed', 'mark_id', v_id, 'kind', p_kind); END IF;
  SELECT x.* INTO m FROM public.payout_email_marks x
   WHERE CASE WHEN p_kind = 'switch_on_run' THEN x.kind = 'switch_on_run'
              WHEN p_kind = 'payouts_on' THEN x.kind = 'payouts_on'
              WHEN p_kind = 'switch_on' THEN x.kind = 'switch_on' AND x.business_id = p_business_id AND x.currency = p_currency
              WHEN p_kind = 'W10' THEN x.kind = 'W10' AND x.payout_id = p_payout_id
              WHEN p_kind = 'debt_checked' THEN x.kind = 'debt_checked' AND x.refund_id = p_refund_id
              WHEN p_kind = 'debt_held' THEN x.kind = 'debt_held' AND x.refund_id = p_refund_id AND x.payout_id = p_payout_id
              WHEN p_kind = 'N24' THEN x.kind = 'N24' AND x.refund_id = p_refund_id
              WHEN p_kind = 'N14' THEN x.kind = 'N14' AND x.refund_id = p_refund_id
              ELSE x.kind IN ('W13', 'N32') AND x.refund_id = p_refund_id END
   FOR UPDATE;
  IF m.sent_at IS NOT NULL THEN RETURN jsonb_build_object('status', 'already_sent', 'mark_id', m.id, 'kind', m.kind, 'claimed_at', m.claimed_at); END IF;
  -- Platform rows are never retried: once claimed they stand (the run itself resumes until stamped).
  IF m.kind = p_kind AND p_kind NOT IN ('switch_on_run', 'payouts_on') AND m.attempts < 2 AND m.claimed_at < now() - interval '1 hour' THEN
    UPDATE public.payout_email_marks SET claimed_at = now(), attempts = attempts + 1 WHERE id = m.id;
    RETURN jsonb_build_object('status', 'claimed', 'mark_id', m.id, 'kind', m.kind, 'retry', true, 'payload', m.payload);
  END IF;
  RETURN jsonb_build_object('status', 'in_progress', 'mark_id', m.id, 'kind', m.kind, 'claimed_at', m.claimed_at, 'attempts', m.attempts);
END
$function$;

-- ── 4. Save an email's payload on its unsent mark (subject and text only) ──
CREATE OR REPLACE FUNCTION private.set_email_mark_payload(p_mark_id uuid, p_subject text, p_text text)
 RETURNS boolean
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO ''
AS $function$
-- M581: save an email's subject and text on its unsent mark.
BEGIN
  IF p_mark_id IS NULL OR p_subject IS NULL OR p_text IS NULL OR length(p_subject) > 300 OR length(p_text) > 5000 THEN
    RAISE EXCEPTION 'email_mark_payload_invalid';
  END IF;
  UPDATE public.payout_email_marks SET payload = jsonb_build_object('subject', p_subject, 'text', p_text)
   WHERE id = p_mark_id AND sent_at IS NULL AND kind IN ('W13', 'N32', 'N24', 'switch_on', 'W10', 'N14');
  RETURN FOUND;
END
$function$;

-- ── 5. W13 or N32 for one refund (restated) ──
CREATE OR REPLACE FUNCTION private.refund_debt_email(p_refund_id uuid)
 RETURNS jsonb
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO ''
AS $function$
-- M581: W13 or N32 for one refund.
DECLARE r record; pay record; f jsonb; v_debt numeric; v_effect numeric; v_full boolean; v_fee numeric; v_rows integer; v_base jsonb; v_bank numeric;
  v_on timestamptz; v_held jsonb;
BEGIN
  SELECT x.id, x.payment_id, x.business_id, x.amount, x.status,
         COALESCE(x.accepted_at, x.finalized_at, x.dispatched_at, x.created_at) AS accepted_at INTO r FROM public.refunds x WHERE x.id = p_refund_id;
  IF NOT FOUND OR r.status NOT IN ('success', 'provider_pending', 'provider_success_unfinalized') THEN
    RETURN jsonb_build_object('kind', NULL);
  END IF;
  SELECT x.id, x.amount, x.currency, x.refund_amount INTO pay FROM public.payments x WHERE x.id = r.payment_id;
  IF NOT FOUND OR pay.currency IS NULL OR pay.currency !~ '^[A-Z]{3}$' THEN RETURN jsonb_build_object('kind', NULL); END IF;
  SELECT COALESCE(sum(fe.gateway_fee), 0), count(*) INTO v_fee, v_rows
    FROM public.platform_fees fe WHERE fe.payment_id = pay.id AND fe.business_id = r.business_id AND fe.is_direct_transfer = false;
  -- Not a Waaiio-held sale: never a debt email (the app records it as checked).
  IF v_rows = 0 THEN
    RETURN jsonb_build_object('kind', NULL, 'reason', 'not_held', 'refund_id', r.id, 'business_id', r.business_id, 'currency', pay.currency);
  END IF;
  v_base := jsonb_build_object('refund_id', r.id, 'business_id', r.business_id, 'currency', pay.currency, 'refund_amount', r.amount, 'fee', v_fee);
  -- Accepted by the provider before payouts were switched on: the switch-on email covers it.
  v_on := (SELECT m.claimed_at FROM public.payout_email_marks m WHERE m.kind = 'payouts_on');
  IF v_on IS NULL OR r.accepted_at < v_on THEN RETURN v_base || jsonb_build_object('kind', NULL, 'reason', 'before_payouts_on'); END IF;
  f := private.payout_figures(r.business_id, pay.currency);
  IF f ? 'refused' THEN RETURN v_base || jsonb_build_object('kind', NULL, 'refused', f->>'refused'); END IF;
  v_debt := (f->>'debt_view')::numeric;
  IF r.status = 'success' THEN
    v_effect := private.refund_done_effect(r.id);
    v_full := COALESCE(pay.refund_amount, 0) >= pay.amount;
  ELSE
    v_effect := private.refund_owed_effect(r.id);
    v_full := COALESCE(pay.refund_amount, 0) + r.amount >= pay.amount;
  END IF;
  IF v_debt >= 0 OR v_effect >= 0 THEN RETURN v_base || jsonb_build_object('kind', NULL); END IF;
  SELECT COALESCE(sum(b.net_amount), 0), COALESCE(jsonb_agg(b.id ORDER BY b.id), '[]'::jsonb) INTO v_bank, v_held FROM public.business_payouts b
   WHERE b.business_id = r.business_id AND b.currency = pay.currency AND b.status = 'approved' AND b.transfer_method = 'manual_bank';
  IF v_debt + v_bank >= 0 THEN
    RETURN v_base || jsonb_build_object('kind', NULL, 'reason', 'bank_payout_unanswered', 'held_by', v_held);
  END IF;
  v_base := v_base || jsonb_build_object('debt', -v_debt);
  IF private.sale_paid_out(pay.id) THEN RETURN v_base || jsonb_build_object('kind', 'W13'); END IF;
  IF v_full AND v_debt + private.fee_only_allowance(r.business_id, pay.currency, r.id) >= 0 THEN
    RETURN v_base || jsonb_build_object('kind', 'N32');
  END IF;
  RETURN v_base || jsonb_build_object('kind', NULL);
END
$function$;

-- ── 6. The switch-on email for a shop and currency (restated) ──
CREATE OR REPLACE FUNCTION private.switch_on_email(p_business_id uuid, p_currency text)
 RETURNS jsonb
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO ''
AS $function$
-- M581: the switch-on email for a shop and currency.
DECLARE f jsonb; v_debt numeric; r record; v_effect numeric; v_count integer; v_total numeric; s record; v_bank numeric; v_switched_on timestamptz;
  v_ids jsonb; v_pending integer;
BEGIN
  IF p_business_id IS NULL OR p_currency IS NULL OR p_currency !~ '^[A-Z]{3}$' THEN RAISE EXCEPTION 'switch_on_email_invalid'; END IF;
  -- The switch-on time: when payouts were first seen switched on (now, if asked before it).
  -- It covers the refunds the provider accepted before that time.
  v_switched_on := COALESCE((SELECT m.claimed_at FROM public.payout_email_marks m WHERE m.kind = 'payouts_on'), now());
  -- The refunds this email could still be about: accepted before the switch-on, of a sale Waaiio
  -- holds, not yet emailed or checked. When the answer cannot be decided now (figures refused, or a
  -- bank payout waiting for its W16 answer), only a shop with such refunds keeps the run open.
  SELECT count(*)::integer INTO v_pending FROM public.refunds x JOIN public.payments pay ON pay.id = x.payment_id
   WHERE x.business_id = p_business_id AND pay.currency = p_currency
     AND x.status IN ('success', 'provider_pending', 'provider_success_unfinalized')
     AND COALESCE(x.accepted_at, x.finalized_at, x.dispatched_at, x.created_at) < v_switched_on
     AND EXISTS (SELECT 1 FROM public.platform_fees fe WHERE fe.payment_id = pay.id AND fe.business_id = p_business_id AND fe.is_direct_transfer = false)
     AND NOT EXISTS (SELECT 1 FROM public.payout_email_marks m WHERE m.refund_id = x.id AND m.kind IN ('W13', 'N32', 'debt_checked'));
  f := private.payout_figures(p_business_id, p_currency);
  IF f ? 'refused' THEN RETURN jsonb_build_object('kind', NULL, 'refused', f->>'refused', 'pending_refunds', v_pending); END IF;
  v_debt := (f->>'debt_view')::numeric;
  IF v_debt >= 0 THEN RETURN jsonb_build_object('kind', NULL); END IF;
  SELECT COALESCE(sum(b.net_amount), 0) INTO v_bank FROM public.business_payouts b
   WHERE b.business_id = p_business_id AND b.currency = p_currency AND b.status = 'approved' AND b.transfer_method = 'manual_bank';
  IF v_debt + v_bank >= 0 THEN RETURN jsonb_build_object('kind', NULL, 'reason', 'bank_payout_unanswered', 'pending_refunds', v_pending); END IF;

  FOR r IN SELECT x.id, x.amount, x.status FROM public.refunds x JOIN public.payments pay ON pay.id = x.payment_id
            WHERE x.business_id = p_business_id AND pay.currency = p_currency
              AND COALESCE(x.accepted_at, x.finalized_at, x.dispatched_at, x.created_at) < v_switched_on
              AND x.status IN ('success', 'provider_pending', 'provider_success_unfinalized')
              AND EXISTS (SELECT 1 FROM public.platform_fees fe WHERE fe.payment_id = pay.id AND fe.business_id = p_business_id
                            AND fe.is_direct_transfer = false)
              AND private.sale_paid_out(pay.id)
              AND NOT EXISTS (SELECT 1 FROM public.payout_email_marks m WHERE m.refund_id = x.id AND m.kind IN ('W13', 'N32', 'debt_checked'))
            ORDER BY x.created_at DESC, x.id DESC LOOP
    IF r.status = 'success' THEN
      v_effect := private.refund_done_effect(r.id);
    ELSE
      v_effect := private.refund_owed_effect(r.id);
    END IF;
    IF v_effect < 0 THEN
      RETURN jsonb_build_object('kind', 'W13', 'refund_id', r.id, 'refund_ids', jsonb_build_array(r.id), 'refund_amount', r.amount, 'debt', -v_debt);
    END IF;
  END LOOP;

  -- Refund-money debt with no W13 to send: no email.
  IF v_debt + private.fee_only_allowance(p_business_id, p_currency, NULL) < 0 THEN RETURN jsonb_build_object('kind', NULL); END IF;
  SELECT count(*), COALESCE(sum(x.gateway_fee), 0), COALESCE(jsonb_agg(x.refund_id ORDER BY x.refund_id), '[]'::jsonb) INTO v_count, v_total, v_ids
    FROM private.fee_only_sales(p_business_id, p_currency, NULL) x
   WHERE NOT EXISTS (SELECT 1 FROM public.payout_email_marks m WHERE m.refund_id = x.refund_id AND m.kind IN ('W13', 'N32', 'debt_checked'))
     AND (SELECT COALESCE(rr.accepted_at, rr.finalized_at, rr.dispatched_at, rr.created_at) FROM public.refunds rr WHERE rr.id = x.refund_id) < v_switched_on;
  IF v_count = 0 THEN RETURN jsonb_build_object('kind', NULL); END IF;
  IF v_count = 1 THEN
    SELECT x.refund_id, x.refund_amount, x.gateway_fee INTO s FROM private.fee_only_sales(p_business_id, p_currency, NULL) x
     WHERE NOT EXISTS (SELECT 1 FROM public.payout_email_marks m WHERE m.refund_id = x.refund_id AND m.kind IN ('W13', 'N32', 'debt_checked'))
       AND (SELECT COALESCE(rr.accepted_at, rr.finalized_at, rr.dispatched_at, rr.created_at) FROM public.refunds rr WHERE rr.id = x.refund_id) < v_switched_on;
    RETURN jsonb_build_object('kind', 'N32', 'refund_id', s.refund_id, 'refund_ids', v_ids, 'refund_amount', s.refund_amount, 'fee', s.gateway_fee, 'debt', -v_debt);
  END IF;
  RETURN jsonb_build_object('kind', 'N36', 'count', v_count, 'total_fee', v_total, 'refund_ids', v_ids, 'debt', -v_debt);
END
$function$;

-- ── 6b. The shops a switch-on email could still go to ──
-- The pairs (shop, currency) with a refund the provider accepted before the switch-on time,
-- of a sale Waaiio holds, not yet emailed or checked (no W13, N32 or debt_checked mark).
-- Only these can be named by a switch-on email, so the run reads these instead of every
-- shop; the set shrinks as shops are emailed. Split shops never get one (F66).
CREATE OR REPLACE FUNCTION private.switch_on_candidates()
 RETURNS TABLE (business_id uuid, currency text)
 LANGUAGE sql
 STABLE
 SECURITY DEFINER
 SET search_path TO ''
AS $function$
-- M581: the shops and currencies a switch-on email could still be sent to.
SELECT DISTINCT x.business_id, pay.currency
  FROM public.refunds x
  JOIN public.payments pay ON pay.id = x.payment_id
  JOIN public.businesses b ON b.id = x.business_id
 WHERE b.payout_mode IS DISTINCT FROM 'direct_split'
   AND pay.currency ~ '^[A-Z]{3}$'
   AND x.status IN ('success', 'provider_pending', 'provider_success_unfinalized')
   AND COALESCE(x.accepted_at, x.finalized_at, x.dispatched_at, x.created_at)
       < COALESCE((SELECT m.claimed_at FROM public.payout_email_marks m WHERE m.kind = 'payouts_on'), now())
   AND EXISTS (SELECT 1 FROM public.platform_fees fe WHERE fe.payment_id = pay.id AND fe.business_id = x.business_id AND fe.is_direct_transfer = false)
   AND NOT EXISTS (SELECT 1 FROM public.payout_email_marks m WHERE m.refund_id = x.id AND m.kind IN ('W13', 'N32', 'debt_checked'))
 ORDER BY 1, 2
$function$;

-- ── 7. Finish a refund whose outcome was unknown, from the provider's own read ──
-- Mirrors public.reconcile_pending_refund (M355), from provider_ambiguous. Only a
-- refund with a provider refund id (the one the provider was asked about) moves;
-- nothing is sent. Success goes to provider_success_unfinalized (the app then
-- finalizes, line and hold-back in one transaction); failure to failed.
CREATE OR REPLACE FUNCTION private.reconcile_ambiguous_refund(p_refund_id uuid, p_provider_status text, p_terminal_outcome text)
 RETURNS jsonb
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO ''
AS $function$
-- M581: finish an unknown-result refund from the provider's read.
DECLARE v record;
BEGIN
  SELECT r.id, r.status, r.provider_refund_id INTO v FROM public.refunds r WHERE r.id = p_refund_id FOR UPDATE;
  IF NOT FOUND THEN RETURN jsonb_build_object('reconciled', false, 'reason', 'refund_not_found'); END IF;
  IF v.status <> 'provider_ambiguous' THEN RETURN jsonb_build_object('reconciled', false, 'reason', 'not_ambiguous', 'current_status', v.status); END IF;
  IF v.provider_refund_id IS NULL THEN RETURN jsonb_build_object('reconciled', false, 'reason', 'no_provider_refund_id'); END IF;
  IF p_terminal_outcome IS NULL OR p_terminal_outcome NOT IN ('terminal_success', 'terminal_failure') THEN
    RETURN jsonb_build_object('reconciled', false, 'reason', 'invalid_outcome');
  END IF;
  IF p_terminal_outcome = 'terminal_success' THEN
    UPDATE public.refunds SET provider_status = p_provider_status, status = 'provider_success_unfinalized' WHERE id = p_refund_id;
    RETURN jsonb_build_object('reconciled', true, 'next_action', 'finalize');
  END IF;
  UPDATE public.refunds SET provider_status = p_provider_status, status = 'failed' WHERE id = p_refund_id;
  RETURN jsonb_build_object('reconciled', true, 'next_action', 'none');
END
$function$;

-- ── 8. Wrappers for the app (M518 pattern) ──
CREATE OR REPLACE FUNCTION public.svc_set_email_mark_payload(p_mark_id uuid, p_subject text, p_text text)
 RETURNS boolean LANGUAGE sql SECURITY INVOKER SET search_path TO 'public', 'pg_temp'
AS $function$ SELECT private.set_email_mark_payload(p_mark_id, p_subject, p_text) $function$;
CREATE OR REPLACE FUNCTION public.svc_reconcile_ambiguous_refund(p_refund_id uuid, p_provider_status text, p_terminal_outcome text)
 RETURNS jsonb LANGUAGE sql SECURITY INVOKER SET search_path TO 'public', 'pg_temp'
AS $function$ SELECT private.reconcile_ambiguous_refund(p_refund_id, p_provider_status, p_terminal_outcome) $function$;
CREATE OR REPLACE FUNCTION public.svc_mark_hourly_checked(p_refund_ids uuid[], p_event_ids uuid[])
 RETURNS integer LANGUAGE sql SECURITY INVOKER SET search_path TO 'public', 'pg_temp'
AS $function$ SELECT private.mark_hourly_checked(p_refund_ids, p_event_ids) $function$;
CREATE OR REPLACE FUNCTION public.svc_switch_on_candidates()
 RETURNS TABLE (business_id uuid, currency text) LANGUAGE sql STABLE SECURITY INVOKER SET search_path TO 'public', 'pg_temp'
AS $function$ SELECT c.business_id, c.currency FROM private.switch_on_candidates() c $function$;
CREATE OR REPLACE FUNCTION public.svc_mark_debt_rechecked(p_refund_ids uuid[])
 RETURNS integer LANGUAGE sql SECURITY INVOKER SET search_path TO 'public', 'pg_temp'
AS $function$ SELECT private.mark_debt_rechecked(p_refund_ids) $function$;

-- ── 9. Grants ──
REVOKE ALL ON FUNCTION private.set_email_mark_payload(uuid, text, text), private.reconcile_ambiguous_refund(uuid, text, text),
  private.mark_hourly_checked(uuid[], uuid[]), private.mark_debt_rechecked(uuid[]), private.switch_on_candidates() FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION private.set_email_mark_payload(uuid, text, text), private.reconcile_ambiguous_refund(uuid, text, text),
  private.mark_hourly_checked(uuid[], uuid[]), private.mark_debt_rechecked(uuid[]), private.switch_on_candidates() TO service_role;
REVOKE ALL ON FUNCTION public.svc_set_email_mark_payload(uuid, text, text), public.svc_reconcile_ambiguous_refund(uuid, text, text),
  public.svc_mark_hourly_checked(uuid[], uuid[]), public.svc_mark_debt_rechecked(uuid[]), public.svc_switch_on_candidates() FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.svc_set_email_mark_payload(uuid, text, text), public.svc_reconcile_ambiguous_refund(uuid, text, text),
  public.svc_mark_hourly_checked(uuid[], uuid[]), public.svc_mark_debt_rechecked(uuid[]), public.svc_switch_on_candidates() TO service_role;

-- ── 10. The restated functions kept their attributes (DB-002) ──
DO $m581_attributes$
DECLARE b record;
BEGIN
  FOR b IN SELECT * FROM pg_temp.m581_before LOOP
    IF (SELECT (p.prokind, p.prosecdef, p.proconfig, p.proowner, p.proacl::text, p.pronamespace, p.provolatile) FROM pg_proc p WHERE p.oid = b.sig::regprocedure)
       IS DISTINCT FROM (b.prokind, b.prosecdef, b.proconfig, b.proowner, b.acl, b.pronamespace, b.provolatile) THEN
      RAISE EXCEPTION 'M581: % lost an attribute', b.sig;
    END IF;
  END LOOP;
END $m581_attributes$;
DROP TABLE pg_temp.m581_before;

-- ── 11. Verification ──
DO $m581_verify$
DECLARE v_sig text;
BEGIN
  FOREACH v_sig IN ARRAY ARRAY['private.claim_email_mark(text,uuid,uuid,text,uuid)', 'private.set_email_mark_payload(uuid,text,text)',
      'private.refund_debt_email(uuid)', 'private.switch_on_email(uuid,text)', 'private.reconcile_ambiguous_refund(uuid,text,text)',
      'private.mark_hourly_checked(uuid[],uuid[])', 'private.mark_debt_rechecked(uuid[])', 'private.switch_on_candidates()'] LOOP
    IF NOT EXISTS (SELECT 1 FROM pg_proc WHERE oid = v_sig::regprocedure AND prosecdef AND proconfig = ARRAY['search_path=""']
                     AND prosrc LIKE '%M581: %') THEN
      RAISE EXCEPTION 'M581 verify: % attributes', v_sig;
    END IF;
    IF NOT has_function_privilege('service_role', v_sig, 'EXECUTE')
       OR has_function_privilege('anon', v_sig, 'EXECUTE') OR has_function_privilege('authenticated', v_sig, 'EXECUTE') THEN
      RAISE EXCEPTION 'M581 verify: % grants', v_sig;
    END IF;
  END LOOP;
  FOREACH v_sig IN ARRAY ARRAY['public.svc_set_email_mark_payload(uuid,text,text)', 'public.svc_reconcile_ambiguous_refund(uuid,text,text)',
      'public.svc_claim_email_mark(text,uuid,uuid,text,uuid)', 'public.svc_mark_hourly_checked(uuid[],uuid[])', 'public.svc_mark_debt_rechecked(uuid[])', 'public.svc_switch_on_candidates()'] LOOP
    IF NOT EXISTS (SELECT 1 FROM pg_proc WHERE oid = v_sig::regprocedure AND NOT prosecdef) THEN
      RAISE EXCEPTION 'M581 verify: % is not an invoker wrapper', v_sig;
    END IF;
    IF NOT has_function_privilege('service_role', v_sig, 'EXECUTE')
       OR has_function_privilege('anon', v_sig, 'EXECUTE') OR has_function_privilege('authenticated', v_sig, 'EXECUTE') THEN
      RAISE EXCEPTION 'M581 verify: % grants', v_sig;
    END IF;
  END LOOP;
  IF (SELECT count(*) FROM pg_indexes WHERE schemaname = 'public' AND tablename = 'payout_email_marks'
        AND indexname IN ('payout_email_marks_debt_573', 'payout_email_marks_waiting_573', 'payout_email_marks_switch_on_573',
                          'payout_email_marks_w10_580', 'payout_email_marks_checked_580', 'payout_email_marks_switch_on_run_580',
                          'payout_email_marks_n14_581', 'payout_email_marks_payouts_on_581', 'payout_email_marks_debt_held_581')) <> 9 THEN
    RAISE EXCEPTION 'M581 verify: email mark indexes';
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_trigger WHERE tgrelid = 'public.refunds'::regclass AND tgname = 'refund_accepted_at_581' AND NOT tgisinternal)
     OR has_function_privilege('service_role', 'private.refund_accepted_at_581()', 'EXECUTE')
     OR has_function_privilege('authenticated', 'private.refund_accepted_at_581()', 'EXECUTE') THEN
    RAISE EXCEPTION 'M581 verify: accepted_at trigger';
  END IF;
  IF has_column_privilege('service_role', 'public.refunds', 'accepted_at', 'UPDATE') OR has_column_privilege('service_role', 'public.refunds', 'accepted_at', 'INSERT')
     OR has_column_privilege('service_role', 'public.refunds', 'checked_at', 'UPDATE') OR has_column_privilege('service_role', 'public.refunds', 'checked_at', 'INSERT')
     OR has_column_privilege('service_role', 'public.refunds', 'debt_rechecked_at', 'UPDATE') OR has_column_privilege('service_role', 'public.refunds', 'debt_rechecked_at', 'INSERT')
     OR has_column_privilege('service_role', 'public.outside_refund_events', 'checked_at', 'UPDATE')
     OR has_column_privilege('service_role', 'public.outside_refund_events', 'checked_at', 'INSERT') THEN
    RAISE EXCEPTION 'M581 verify: service_role can write accepted_at, checked_at or debt_rechecked_at';
  END IF;
  IF NOT (SELECT prosecdef AND proconfig = ARRAY['search_path=""'] FROM pg_proc WHERE oid = 'private.refund_accepted_at_581()'::regprocedure) THEN
    RAISE EXCEPTION 'M581 verify: refund_accepted_at_581 attributes';
  END IF;
  IF (SELECT count(*) FROM information_schema.columns WHERE table_schema = 'public'
        AND ((table_name = 'refunds' AND column_name IN ('accepted_at', 'checked_at', 'debt_rechecked_at')) OR (table_name = 'outside_refund_events' AND column_name = 'checked_at'))) <> 4 THEN
    RAISE EXCEPTION 'M581 verify: accepted_at / checked_at columns';
  END IF;
  IF NOT (SELECT relrowsecurity FROM pg_class WHERE oid = 'public.payout_email_marks'::regclass) THEN
    RAISE EXCEPTION 'M581 verify: payout_email_marks RLS';
  END IF;
END $m581_verify$;
