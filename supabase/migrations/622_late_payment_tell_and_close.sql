-- M622: late payment part 4 (L4): tell and close.
--
-- Requirements: late payment requirements r6.1 (approved 2026-12-03; L4 words,
-- Q8b = A and Q13 = A approved by the Owner 2026-12-13; "Start L4 now"
-- 2026-12-14), part L4: F16, F16a (customer notice claim), F23 / S25 (reopen
-- guard), F32 (hand-close), F36 (custody correction), F38 (acknowledge),
-- "review -> late" (S6a), R6 (step-up actions). CTO-16: every writer of the late
-- tables is a private SECURITY DEFINER function with search_path '' behind a
-- public.svc_* SECURITY INVOKER wrapper, EXECUTE for service_role only;
-- service_role keeps SELECT only on the late tables. CTO-15: numbered 622, above
-- every merged and reserved number on the build day (616 to 620 reserved).
--
-- 1. late_payment_events.evidence_date: the date of the shop's refund recorded
--    with a hand-close (F32), next to its reference.
-- 2. S25 reopen guard: a BEFORE UPDATE OF status trigger on public.orders
--    refuses moving a cancelled order to any other status while it has an
--    unresolved late or payment_review record (SQLSTATE WA622). Internal review
--    never blocks. It refuses every caller, service_role and owner included.
-- 3. Acknowledge (F38): shop or admin marks a case seen; an audited event; the
--    case stays open.
-- 4. Hand-close (F32): admin with a fresh step-up consumed inside the function.
--    Locks shop (accounting_business_lock) -> payment -> record (S8). own/split:
--    money_returned with the shop's refund reference and date, or no_action.
--    Waaiio-held: no_action only in L4 (L7 adds the linked outside refund).
--    unknown custody: refused until corrected (F36). Internal review: no_action
--    only. money_returned is refused while the payment is success or has any
--    refund row that is not failed or declined. Moves no customer money.
-- 5. Review -> late (S6a): payment_review -> late, or a P2 internal_review ->
--    payment_review / late, with step-up. Refused while the payment is success
--    (a sale; CTO card raised 2026-12-14, conservative default).
-- 6. Custody correction (F36): unknown -> known once, with provider evidence,
--    step-up.
-- 7. Customer notice claim / stamp (F16, S11): claim once, reclaim an unstamped
--    claim once after an hour (retry once; late_payments.customer_notice_attempts
--    counts claims), never for a case older than 24 hours (S11: old notices are
--    not sent later), never for internal review or a closed case.
-- 8. Step-up action CHECK restated (R6): M617's list plus three late-payment
--    actions. Pinned: the constraint must be M609's, M617's or this file's.
--
-- Changes no existing function body or grant; M601's record guard already allows
-- every state, kind and custody move made here. Forward-only; safe to re-run.
-- ROLLBACK: docs/ops/622-late-payment-tell-and-close-rollback.sql.
BEGIN;

-- ── 0. Drift pin on the step-up action list (CTO-15) ──
DO $m622_pins$
DECLARE v_def text;
BEGIN
  SELECT md5(pg_get_constraintdef(c.oid)) INTO v_def FROM pg_constraint c
   WHERE c.conrelid = 'public.admin_step_up_authorizations'::regclass AND c.conname = 'admin_step_up_authorizations_action_type_check';
  IF v_def IS NULL OR v_def NOT IN ('f14a4d46d105c51f58c327b8cf7e3258', '4a22167fdc9253ddc992485788daed08', '224152030d0d674a054a648480ee02a8') THEN
    RAISE EXCEPTION 'M622: admin_step_up_authorizations_action_type_check drift (expected the M609 list, M617''s or M622''s)';
  END IF;
END $m622_pins$;

-- ── 1. Evidence date on the history ──
ALTER TABLE public.late_payment_events ADD COLUMN IF NOT EXISTS evidence_date date;
-- The customer notice is retried once (r6.1 ledger F16): claims counted here.
ALTER TABLE public.late_payments ADD COLUMN IF NOT EXISTS customer_notice_attempts smallint NOT NULL DEFAULT 0;

-- ── 2. S25 reopen guard ──
CREATE OR REPLACE FUNCTION private.orders_late_payment_reopen_guard_622()
 RETURNS trigger
 LANGUAGE plpgsql
 VOLATILE
 SECURITY DEFINER
 SET search_path TO ''
AS $function$
-- M622 (S25): a cancelled order with an unresolved late or payment_review record
-- stays cancelled. The record writers lock the order row first, so a record
-- committed while this update waited is seen here (VOLATILE: fresh snapshot).
DECLARE v_kind text;
BEGIN
  IF OLD.status::text = 'cancelled' AND NEW.status IS DISTINCT FROM OLD.status THEN
    SELECT r.kind INTO v_kind FROM public.late_payments r
     WHERE r.order_id = OLD.id AND r.kind IN ('late', 'payment_review') AND r.state IN ('open', 'refund_started')
     ORDER BY (r.kind = 'late') DESC LIMIT 1;
    IF v_kind IS NOT NULL THEN
      RAISE EXCEPTION 'late_payment_reopen_blocked: %', v_kind USING ERRCODE = 'WA622';
    END IF;
  END IF;
  RETURN NEW;
END
$function$;
REVOKE ALL ON FUNCTION private.orders_late_payment_reopen_guard_622() FROM PUBLIC, anon, authenticated, service_role;
DROP TRIGGER IF EXISTS orders_late_payment_reopen_guard_622 ON public.orders;
CREATE TRIGGER orders_late_payment_reopen_guard_622 BEFORE UPDATE OF status ON public.orders
  FOR EACH ROW EXECUTE FUNCTION private.orders_late_payment_reopen_guard_622();

-- ── 3. Acknowledge (F38) ──
CREATE OR REPLACE FUNCTION private.late_payment_acknowledge(p_record_id uuid, p_actor uuid, p_role text, p_business_id uuid)
 RETURNS jsonb
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO ''
AS $function$
-- M622 (F38): mark a case seen. A shop sees only its own late and payment_review
-- cases (the route proves ownership of p_business_id); an admin any case. Once per
-- role; the case stays as it is.
DECLARE rec record;
BEGIN
  IF p_record_id IS NULL OR p_actor IS NULL OR p_role IS NULL OR p_role NOT IN ('shop', 'admin') THEN
    RAISE EXCEPTION 'late_ack_refused: invalid' USING ERRCODE = '22023';
  END IF;
  SELECT r.id, r.business_id, r.kind, r.state INTO rec FROM public.late_payments r WHERE r.id = p_record_id FOR UPDATE;
  IF NOT FOUND OR (p_role = 'shop' AND (rec.business_id IS DISTINCT FROM p_business_id OR rec.kind NOT IN ('late', 'payment_review'))) THEN
    RAISE EXCEPTION 'late_ack_refused: not_found' USING ERRCODE = 'P0002';
  END IF;
  IF rec.state NOT IN ('open', 'refund_started') THEN
    RETURN jsonb_build_object('status', 'closed');
  END IF;
  IF EXISTS (SELECT 1 FROM public.late_payment_events e
              WHERE e.late_payment_id = rec.id AND e.role = p_role AND e.reason = 'acknowledged') THEN
    RETURN jsonb_build_object('status', 'already');
  END IF;
  INSERT INTO public.late_payment_events (late_payment_id, actor, role, from_state, to_state, reason)
  VALUES (rec.id, p_actor, p_role, rec.state, rec.state, 'acknowledged');
  RETURN jsonb_build_object('status', 'acknowledged');
END
$function$;

-- ── 4. Hand-close (F32) ──
CREATE OR REPLACE FUNCTION private.late_payment_hand_close(
  p_record_id uuid, p_result text, p_reference text, p_refund_date date, p_reason text,
  p_admin_id uuid, p_session_id text, p_step_up_id uuid)
 RETURNS jsonb
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO ''
AS $function$
-- M622 (F32): close a case by hand. Shop lock -> payment -> record (S8). The
-- step-up is consumed here, bound to the record and the exact values (R6).
DECLARE
  v_reason text := btrim(COALESCE(p_reason, ''), E' \t\n\r\f\013');
  v_ref text := NULLIF(btrim(COALESCE(p_reference, ''), E' \t\n\r\f\013'), '');
  v_pay uuid; v_biz uuid; pay record; rec record;
BEGIN
  IF p_record_id IS NULL OR p_admin_id IS NULL OR p_step_up_id IS NULL
     OR p_result IS NULL OR p_result NOT IN ('money_returned', 'no_action')
     OR length(v_reason) NOT BETWEEN 3 AND 500 THEN
    RAISE EXCEPTION 'late_hand_close_refused: invalid' USING ERRCODE = '22023';
  END IF;
  IF p_result = 'money_returned' AND (v_ref IS NULL OR length(v_ref) > 200 OR p_refund_date IS NULL OR p_refund_date > current_date) THEN
    RAISE EXCEPTION 'late_hand_close_refused: evidence_required' USING ERRCODE = '22023';
  END IF;
  IF p_result = 'no_action' AND (v_ref IS NOT NULL OR p_refund_date IS NOT NULL) THEN
    RAISE EXCEPTION 'late_hand_close_refused: invalid' USING ERRCODE = '22023';
  END IF;

  SELECT r.payment_id INTO v_pay FROM public.late_payments r WHERE r.id = p_record_id;
  IF NOT FOUND THEN RAISE EXCEPTION 'late_hand_close_refused: not_found' USING ERRCODE = 'P0002'; END IF;
  SELECT x.business_id INTO v_biz FROM public.payments x WHERE x.id = v_pay;
  PERFORM accounting_private.accounting_business_lock(v_biz);
  SELECT x.id, x.status::text AS status INTO pay FROM public.payments x WHERE x.id = v_pay FOR UPDATE;
  SELECT r.* INTO rec FROM public.late_payments r WHERE r.id = p_record_id FOR UPDATE;

  IF rec.state <> 'open' THEN RAISE EXCEPTION 'late_hand_close_refused: not_open' USING ERRCODE = 'P0001'; END IF;
  IF rec.kind = 'internal_review' THEN
    IF p_result <> 'no_action' THEN RAISE EXCEPTION 'late_hand_close_refused: no_action_only' USING ERRCODE = 'P0001'; END IF;
  ELSE
    IF rec.custody = 'unknown' THEN RAISE EXCEPTION 'late_hand_close_refused: custody_unknown' USING ERRCODE = 'P0001'; END IF;
    -- L4: a Waaiio-held case closes "no action" only (L7 adds the linked outside refund).
    IF rec.custody = 'waaiio_held' AND p_result <> 'no_action' THEN
      RAISE EXCEPTION 'late_hand_close_refused: no_action_only' USING ERRCODE = 'P0001';
    END IF;
  END IF;
  IF p_result = 'money_returned' AND (pay.status = 'success'
      OR EXISTS (SELECT 1 FROM public.refunds f WHERE f.payment_id = pay.id AND f.status NOT IN ('failed', 'declined'))) THEN
    RAISE EXCEPTION 'late_hand_close_refused: refund_active' USING ERRCODE = 'P0001';
  END IF;

  PERFORM private.consume_admin_step_up(p_step_up_id, p_admin_id, p_session_id, 'late_payment_hand_close', p_record_id::text,
    '{"reason":' || to_json(v_reason)::text
    || ',"reference":' || COALESCE(to_json(v_ref)::text, 'null')
    || ',"refund_date":' || COALESCE(to_json(p_refund_date::text)::text, 'null')
    || ',"result":' || to_json(p_result)::text || '}');

  UPDATE public.late_payments
     SET state = 'closed_by_hand', close_result = p_result, closed_at = now(),
         return_path = CASE WHEN p_result = 'money_returned' THEN 'refund_outside' ELSE return_path END
   WHERE id = rec.id;
  INSERT INTO public.late_payment_events (late_payment_id, actor, role, from_state, to_state, reference, reason, evidence_date)
  VALUES (rec.id, p_admin_id, 'admin', 'open', 'closed_by_hand', v_ref, p_result || ': ' || v_reason, p_refund_date);
  INSERT INTO public.admin_audit_logs (actor_id, action, entity_type, entity_id, details)
  VALUES ((SELECT pr.id FROM public.profiles pr WHERE pr.id = p_admin_id), 'late_payment_hand_close', 'late_payment', rec.id,
          jsonb_build_object('admin_id', p_admin_id, 'result', p_result, 'reference', v_ref, 'refund_date', p_refund_date,
                             'reason', v_reason, 'step_up_id', p_step_up_id, 'business_id', rec.business_id));
  RETURN jsonb_build_object('state', 'closed_by_hand', 'close_result', p_result);
END
$function$;

-- ── 5. Review -> late (S6a) ──
CREATE OR REPLACE FUNCTION private.late_payment_reclassify(
  p_record_id uuid, p_new_kind text, p_reason text, p_admin_id uuid, p_session_id text, p_step_up_id uuid)
 RETURNS jsonb
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO ''
AS $function$
-- M622 (S6a): payment_review -> late once; a P2 internal_review -> payment_review
-- or late once. Order -> payment -> record, like Stage 1 (S8): the order row lock
-- serialises this with the reopen guard (a staff reopen waits, then sees the new
-- kind). Refused while the payment is a sale (success).
DECLARE v_reason text := btrim(COALESCE(p_reason, ''), E' \t\n\r\f\013'); v_pay uuid; v_order uuid; pay record; rec record;
BEGIN
  IF p_record_id IS NULL OR p_admin_id IS NULL OR p_step_up_id IS NULL
     OR p_new_kind IS NULL OR p_new_kind NOT IN ('late', 'payment_review') OR length(v_reason) NOT BETWEEN 3 AND 500 THEN
    RAISE EXCEPTION 'late_reclassify_refused: invalid' USING ERRCODE = '22023';
  END IF;
  SELECT r.payment_id, r.order_id INTO v_pay, v_order FROM public.late_payments r WHERE r.id = p_record_id;
  IF NOT FOUND THEN RAISE EXCEPTION 'late_reclassify_refused: not_found' USING ERRCODE = 'P0002'; END IF;
  -- The record's order is the one the reopen guard checks (r.order_id); it never changes.
  IF v_order IS NOT NULL THEN
    PERFORM 1 FROM public.orders o WHERE o.id = v_order FOR UPDATE;
  END IF;
  SELECT x.id, x.status::text AS status INTO pay FROM public.payments x WHERE x.id = v_pay FOR UPDATE;
  SELECT r.* INTO rec FROM public.late_payments r WHERE r.id = p_record_id FOR UPDATE;
  IF rec.state <> 'open' THEN RAISE EXCEPTION 'late_reclassify_refused: not_open' USING ERRCODE = 'P0001'; END IF;
  IF NOT ((rec.kind = 'payment_review' AND p_new_kind = 'late')
          OR (rec.kind = 'internal_review' AND rec.reason IN ('two_orders', 'business_mismatch'))) THEN
    RAISE EXCEPTION 'late_reclassify_refused: not_allowed' USING ERRCODE = 'P0001';
  END IF;
  IF pay.status = 'success' THEN RAISE EXCEPTION 'late_reclassify_refused: payment_is_sale' USING ERRCODE = 'P0001'; END IF;
  PERFORM private.consume_admin_step_up(p_step_up_id, p_admin_id, p_session_id, 'late_payment_reclassify', p_record_id::text,
    '{"new_kind":' || to_json(p_new_kind)::text || ',"reason":' || to_json(v_reason)::text || '}');
  UPDATE public.late_payments SET kind = p_new_kind WHERE id = rec.id;
  INSERT INTO public.late_payment_events (late_payment_id, actor, role, from_state, to_state, reason)
  VALUES (rec.id, p_admin_id, 'admin', 'open', 'open', 'kind ' || rec.kind || ' -> ' || p_new_kind || ': ' || v_reason);
  INSERT INTO public.admin_audit_logs (actor_id, action, entity_type, entity_id, details)
  VALUES ((SELECT pr.id FROM public.profiles pr WHERE pr.id = p_admin_id), 'late_payment_reclassify', 'late_payment', rec.id,
          jsonb_build_object('admin_id', p_admin_id, 'from_kind', rec.kind, 'to_kind', p_new_kind, 'reason', v_reason,
                             'step_up_id', p_step_up_id, 'business_id', rec.business_id));
  RETURN jsonb_build_object('kind', p_new_kind);
END
$function$;

-- ── 6. Custody correction (F36) ──
CREATE OR REPLACE FUNCTION private.late_payment_correct_custody(
  p_record_id uuid, p_custody text, p_provider_reference text, p_reason text,
  p_admin_id uuid, p_session_id text, p_step_up_id uuid)
 RETURNS jsonb
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO ''
AS $function$
-- M622 (F36): unknown -> known once, with the provider's reference as evidence (ids only).
DECLARE
  v_reason text := btrim(COALESCE(p_reason, ''), E' \t\n\r\f\013');
  v_ref text := btrim(COALESCE(p_provider_reference, ''), E' \t\n\r\f\013');
  v_pay uuid; rec record;
BEGIN
  IF p_record_id IS NULL OR p_admin_id IS NULL OR p_step_up_id IS NULL
     OR p_custody IS NULL OR p_custody NOT IN ('merchant_own', 'merchant_split', 'waaiio_held')
     OR length(v_ref) NOT BETWEEN 1 AND 200 OR length(v_reason) NOT BETWEEN 3 AND 500 THEN
    RAISE EXCEPTION 'late_custody_refused: invalid' USING ERRCODE = '22023';
  END IF;
  SELECT r.payment_id INTO v_pay FROM public.late_payments r WHERE r.id = p_record_id;
  IF NOT FOUND THEN RAISE EXCEPTION 'late_custody_refused: not_found' USING ERRCODE = 'P0002'; END IF;
  PERFORM 1 FROM public.payments x WHERE x.id = v_pay FOR UPDATE;
  SELECT r.* INTO rec FROM public.late_payments r WHERE r.id = p_record_id FOR UPDATE;
  IF rec.state <> 'open' THEN RAISE EXCEPTION 'late_custody_refused: not_open' USING ERRCODE = 'P0001'; END IF;
  IF rec.custody <> 'unknown' THEN RAISE EXCEPTION 'late_custody_refused: already_known' USING ERRCODE = 'P0001'; END IF;
  PERFORM private.consume_admin_step_up(p_step_up_id, p_admin_id, p_session_id, 'late_payment_custody_correct', p_record_id::text,
    '{"custody":' || to_json(p_custody)::text || ',"provider_reference":' || to_json(v_ref)::text
    || ',"reason":' || to_json(v_reason)::text || '}');
  UPDATE public.late_payments
     SET custody = p_custody,
         custody_evidence = rec.custody_evidence || jsonb_build_object('corrected_provider_reference', v_ref, 'corrected_by', p_admin_id::text)
   WHERE id = rec.id;
  INSERT INTO public.late_payment_events (late_payment_id, actor, role, from_state, to_state, reference, reason)
  VALUES (rec.id, p_admin_id, 'admin', 'open', 'open', v_ref, 'custody unknown -> ' || p_custody || ': ' || v_reason);
  INSERT INTO public.admin_audit_logs (actor_id, action, entity_type, entity_id, details)
  VALUES ((SELECT pr.id FROM public.profiles pr WHERE pr.id = p_admin_id), 'late_payment_custody_correct', 'late_payment', rec.id,
          jsonb_build_object('admin_id', p_admin_id, 'custody', p_custody, 'provider_reference', v_ref, 'reason', v_reason,
                             'step_up_id', p_step_up_id, 'business_id', rec.business_id));
  RETURN jsonb_build_object('custody', p_custody);
END
$function$;

-- ── 7. Customer notice claim / stamp (F16, S11) ──
CREATE OR REPLACE FUNCTION private.late_payment_claim_customer_notice(p_record_id uuid)
 RETURNS jsonb
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO ''
AS $function$
-- M622: claim the customer notice. 'claimed' means send it now; anything else means
-- do not. Only an open late or payment_review case younger than 24 hours.
DECLARE rec record;
BEGIN
  SELECT r.id, r.kind, r.state, r.created_at, r.customer_notice_claimed_at, r.customer_notice_sent_at,
         r.customer_notice_attempts
    INTO rec FROM public.late_payments r WHERE r.id = p_record_id FOR UPDATE;
  IF NOT FOUND THEN RAISE EXCEPTION 'late_notice_record_not_found' USING ERRCODE = 'P0002'; END IF;
  IF rec.customer_notice_sent_at IS NOT NULL THEN RETURN jsonb_build_object('status', 'already_sent'); END IF;
  IF rec.kind NOT IN ('late', 'payment_review') OR rec.state NOT IN ('open', 'refund_started') THEN
    RETURN jsonb_build_object('status', 'not_eligible');
  END IF;
  IF rec.created_at < now() - interval '24 hours' THEN RETURN jsonb_build_object('status', 'expired'); END IF;
  IF rec.customer_notice_claimed_at IS NULL THEN
    UPDATE public.late_payments SET customer_notice_claimed_at = now(), customer_notice_attempts = 1 WHERE id = rec.id;
    RETURN jsonb_build_object('status', 'claimed', 'retry', false);
  END IF;
  -- One retry only (r6.1: "retry once"); after that the case stays "not told".
  IF rec.customer_notice_attempts >= 2 THEN RETURN jsonb_build_object('status', 'not_told'); END IF;
  IF rec.customer_notice_claimed_at < now() - interval '1 hour' THEN
    UPDATE public.late_payments SET customer_notice_claimed_at = now(), customer_notice_attempts = 2 WHERE id = rec.id;
    RETURN jsonb_build_object('status', 'claimed', 'retry', true);
  END IF;
  RETURN jsonb_build_object('status', 'in_progress');
END
$function$;

CREATE OR REPLACE FUNCTION private.late_payment_stamp_customer_notice(p_record_id uuid)
 RETURNS boolean
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO ''
AS $function$
-- M622: stamp the customer notice sent (an accepted WhatsApp text or email); first stamp wins.
BEGIN
  UPDATE public.late_payments SET customer_notice_sent_at = now() WHERE id = p_record_id AND customer_notice_sent_at IS NULL;
  RETURN FOUND;
END
$function$;

-- ── Wrappers (M601 / M616 pattern) ──
CREATE OR REPLACE FUNCTION public.svc_late_payment_acknowledge(p_record_id uuid, p_actor uuid, p_role text, p_business_id uuid)
 RETURNS jsonb LANGUAGE sql SECURITY INVOKER SET search_path TO 'public', 'pg_temp'
AS $function$ SELECT private.late_payment_acknowledge(p_record_id, p_actor, p_role, p_business_id) $function$;

CREATE OR REPLACE FUNCTION public.svc_late_payment_hand_close(
  p_record_id uuid, p_result text, p_reference text, p_refund_date date, p_reason text,
  p_admin_id uuid, p_session_id text, p_step_up_id uuid)
 RETURNS jsonb LANGUAGE sql SECURITY INVOKER SET search_path TO 'public', 'pg_temp'
AS $function$ SELECT private.late_payment_hand_close(p_record_id, p_result, p_reference, p_refund_date, p_reason,
  p_admin_id, p_session_id, p_step_up_id) $function$;

CREATE OR REPLACE FUNCTION public.svc_late_payment_reclassify(
  p_record_id uuid, p_new_kind text, p_reason text, p_admin_id uuid, p_session_id text, p_step_up_id uuid)
 RETURNS jsonb LANGUAGE sql SECURITY INVOKER SET search_path TO 'public', 'pg_temp'
AS $function$ SELECT private.late_payment_reclassify(p_record_id, p_new_kind, p_reason, p_admin_id, p_session_id, p_step_up_id) $function$;

CREATE OR REPLACE FUNCTION public.svc_late_payment_correct_custody(
  p_record_id uuid, p_custody text, p_provider_reference text, p_reason text,
  p_admin_id uuid, p_session_id text, p_step_up_id uuid)
 RETURNS jsonb LANGUAGE sql SECURITY INVOKER SET search_path TO 'public', 'pg_temp'
AS $function$ SELECT private.late_payment_correct_custody(p_record_id, p_custody, p_provider_reference, p_reason,
  p_admin_id, p_session_id, p_step_up_id) $function$;

CREATE OR REPLACE FUNCTION public.svc_late_payment_claim_customer_notice(p_record_id uuid)
 RETURNS jsonb LANGUAGE sql SECURITY INVOKER SET search_path TO 'public', 'pg_temp'
AS $function$ SELECT private.late_payment_claim_customer_notice(p_record_id) $function$;

CREATE OR REPLACE FUNCTION public.svc_late_payment_stamp_customer_notice(p_record_id uuid)
 RETURNS boolean LANGUAGE sql SECURITY INVOKER SET search_path TO 'public', 'pg_temp'
AS $function$ SELECT private.late_payment_stamp_customer_notice(p_record_id) $function$;

-- ── 8. Step-up actions (R6): M617's list plus the late-payment actions ──
ALTER TABLE public.admin_step_up_authorizations
  DROP CONSTRAINT IF EXISTS admin_step_up_authorizations_action_type_check;
ALTER TABLE public.admin_step_up_authorizations
  ADD CONSTRAINT admin_step_up_authorizations_action_type_check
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
    'refund_debt_approve','payout_release_withheld','debt_writeoff_prepare','debt_writeoff_approve',
    'refund_request_decide','reply_topup','reply_rate_set','reply_rate_remove',
    'delivery_tariff_create','delivery_setting_change',
    'delivery_rider_bank_approve','delivery_rider_adjust','delivery_rider_approve',
    'delivery_refund','delivery_desk_action',
    'late_payment_hand_close','late_payment_reclassify','late_payment_custody_correct'));

-- ── 9. Grants (writers reached only through the wrappers; service_role only) ──
REVOKE ALL ON FUNCTION
  private.late_payment_acknowledge(uuid, uuid, text, uuid),
  private.late_payment_hand_close(uuid, text, text, date, text, uuid, text, uuid),
  private.late_payment_reclassify(uuid, text, text, uuid, text, uuid),
  private.late_payment_correct_custody(uuid, text, text, text, uuid, text, uuid),
  private.late_payment_claim_customer_notice(uuid),
  private.late_payment_stamp_customer_notice(uuid),
  public.svc_late_payment_acknowledge(uuid, uuid, text, uuid),
  public.svc_late_payment_hand_close(uuid, text, text, date, text, uuid, text, uuid),
  public.svc_late_payment_reclassify(uuid, text, text, uuid, text, uuid),
  public.svc_late_payment_correct_custody(uuid, text, text, text, uuid, text, uuid),
  public.svc_late_payment_claim_customer_notice(uuid),
  public.svc_late_payment_stamp_customer_notice(uuid)
  FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION
  private.late_payment_acknowledge(uuid, uuid, text, uuid),
  private.late_payment_hand_close(uuid, text, text, date, text, uuid, text, uuid),
  private.late_payment_reclassify(uuid, text, text, uuid, text, uuid),
  private.late_payment_correct_custody(uuid, text, text, text, uuid, text, uuid),
  private.late_payment_claim_customer_notice(uuid),
  private.late_payment_stamp_customer_notice(uuid),
  public.svc_late_payment_acknowledge(uuid, uuid, text, uuid),
  public.svc_late_payment_hand_close(uuid, text, text, date, text, uuid, text, uuid),
  public.svc_late_payment_reclassify(uuid, text, text, uuid, text, uuid),
  public.svc_late_payment_correct_custody(uuid, text, text, text, uuid, text, uuid),
  public.svc_late_payment_claim_customer_notice(uuid),
  public.svc_late_payment_stamp_customer_notice(uuid)
  TO service_role;

-- ── 10. Verification (DB-001 / DB-002 / DB-006) ──
DO $m622_verify$
DECLARE v_sig text; v_priv text;
BEGIN
  FOREACH v_sig IN ARRAY ARRAY[
      'private.late_payment_acknowledge(uuid,uuid,text,uuid)',
      'private.late_payment_hand_close(uuid,text,text,date,text,uuid,text,uuid)',
      'private.late_payment_reclassify(uuid,text,text,uuid,text,uuid)',
      'private.late_payment_correct_custody(uuid,text,text,text,uuid,text,uuid)',
      'private.late_payment_claim_customer_notice(uuid)',
      'private.late_payment_stamp_customer_notice(uuid)'] LOOP
    IF NOT EXISTS (SELECT 1 FROM pg_proc WHERE oid = v_sig::regprocedure AND prosecdef AND proconfig = ARRAY['search_path=""']) THEN
      RAISE EXCEPTION 'M622 verify: % writer attributes', v_sig;
    END IF;
    IF NOT has_function_privilege('service_role', v_sig, 'EXECUTE')
       OR has_function_privilege('anon', v_sig, 'EXECUTE') OR has_function_privilege('authenticated', v_sig, 'EXECUTE') THEN
      RAISE EXCEPTION 'M622 verify: % grants', v_sig;
    END IF;
  END LOOP;
  FOREACH v_sig IN ARRAY ARRAY[
      'public.svc_late_payment_acknowledge(uuid,uuid,text,uuid)',
      'public.svc_late_payment_hand_close(uuid,text,text,date,text,uuid,text,uuid)',
      'public.svc_late_payment_reclassify(uuid,text,text,uuid,text,uuid)',
      'public.svc_late_payment_correct_custody(uuid,text,text,text,uuid,text,uuid)',
      'public.svc_late_payment_claim_customer_notice(uuid)',
      'public.svc_late_payment_stamp_customer_notice(uuid)'] LOOP
    IF NOT EXISTS (SELECT 1 FROM pg_proc WHERE oid = v_sig::regprocedure AND NOT prosecdef AND proconfig = ARRAY['search_path=public, pg_temp']) THEN
      RAISE EXCEPTION 'M622 verify: % wrapper attributes', v_sig;
    END IF;
    IF NOT has_function_privilege('service_role', v_sig, 'EXECUTE')
       OR has_function_privilege('anon', v_sig, 'EXECUTE') OR has_function_privilege('authenticated', v_sig, 'EXECUTE') THEN
      RAISE EXCEPTION 'M622 verify: % grants', v_sig;
    END IF;
  END LOOP;
  -- The reopen guard: definer, empty search_path, no app role can call it, trigger enabled.
  IF NOT EXISTS (SELECT 1 FROM pg_proc WHERE oid = 'private.orders_late_payment_reopen_guard_622()'::regprocedure
                   AND prosecdef AND proconfig = ARRAY['search_path=""'] AND provolatile = 'v')
     OR has_function_privilege('service_role', 'private.orders_late_payment_reopen_guard_622()', 'EXECUTE')
     OR has_function_privilege('authenticated', 'private.orders_late_payment_reopen_guard_622()', 'EXECUTE')
     OR has_function_privilege('anon', 'private.orders_late_payment_reopen_guard_622()', 'EXECUTE')
     OR NOT EXISTS (SELECT 1 FROM pg_trigger WHERE tgrelid = 'public.orders'::regclass
                      AND tgname = 'orders_late_payment_reopen_guard_622' AND tgenabled = 'O') THEN
    RAISE EXCEPTION 'M622 verify: reopen guard';
  END IF;
  -- The late tables stay service_role SELECT-only (M601 unchanged).
  FOREACH v_priv IN ARRAY ARRAY['INSERT', 'UPDATE', 'DELETE', 'TRUNCATE'] LOOP
    IF has_table_privilege('service_role', 'public.late_payments', v_priv)
       OR has_table_privilege('service_role', 'public.late_payment_events', v_priv)
       OR has_table_privilege('authenticated', 'public.late_payment_events', 'SELECT') THEN
      RAISE EXCEPTION 'M622 verify: a late table gained %', v_priv;
    END IF;
  END LOOP;
  IF (SELECT count(*) FROM pg_constraint WHERE conrelid = 'public.admin_step_up_authorizations'::regclass
        AND conname = 'admin_step_up_authorizations_action_type_check') <> 1 THEN
    RAISE EXCEPTION 'M622 verify: step-up CHECK';
  END IF;
END $m622_verify$;

COMMIT;
