-- M601: late payment records (late payment part 1, database only, not used yet).
--
-- Requirements: late payment requirements r6.1 (approved 2026-12-03), part L1:
-- S1 (the Stage 1 function), S3, S6, S6a, S7, S15b, R7. CTO-16 (coordinator
-- 2026-12-03): the late tables are written only by private SECURITY DEFINER
-- functions behind public.svc_* invoker wrappers; service_role may only read.
-- Numbered 601, not the first reserved 576 (coordinator 2026-12-08, Owner #813
-- precedent): the release lock already observes migrations through about M592.
--
-- 1. public.late_payments: one record per payment that the payment company says
--    was paid but whose order cannot use it (late), or that needs a person to
--    check it (payment_review), or that only Waaiio staff should look at
--    (internal_review). public.late_payment_events: its append-only history.
--    RLS on. A shop owner may read only its own business's late and
--    payment_review records, without the custody columns. No admin policy:
--    Admin reads through a service route. service_role has SELECT only.
-- 2. A trigger refuses changes to identity and money columns, illegal state
--    moves and any delete; another refuses any update or delete of events.
-- 3. private.record_order_payment_stage1: the atomic Stage 1 step for an order
--    payment. It locks the order, then the payment, and either marks the
--    payment paid exactly as today's statement does, or closes it and writes
--    the record. Nothing calls it yet (late payment part 2 wires it).
-- 4. Refund guard: a BEFORE INSERT trigger on public.refunds refuses a refund
--    row for a payment with an unresolved late or payment_review record, or
--    one closed as money_returned (SQLSTATE WA601, never 23505). It is named to
--    fire before guard_merchant_tax_refund_980. While no record exists (all of
--    part 1) it never refuses; it adds a payment row lock to every refund
--    insert.
--
-- Changes no existing function, trigger, grant or row. Forward-only; safe to
-- re-run (the self-check at the end must pass each time).

-- ── 1. Tables ──
CREATE TABLE IF NOT EXISTS public.late_payments (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  payment_id uuid NOT NULL UNIQUE REFERENCES public.payments(id) ON DELETE RESTRICT,
  business_id uuid NOT NULL REFERENCES public.businesses(id) ON DELETE RESTRICT,
  order_id uuid REFERENCES public.orders(id) ON DELETE RESTRICT,
  kind text NOT NULL CHECK (kind IN ('late', 'payment_review', 'internal_review')),
  reason text NOT NULL CHECK (reason IN (
    'order_closed', 'paid_by_transfer', 'paid_online',
    'balance_closed', 'held_marker_closed', 'pending_order_closed', 'order_moved_closed',
    'two_orders', 'business_mismatch')),
  custody text NOT NULL CHECK (custody IN ('merchant_own', 'merchant_split', 'waaiio_held', 'unknown')),
  custody_evidence jsonb NOT NULL DEFAULT '{}'::jsonb CHECK (jsonb_typeof(custody_evidence) = 'object'),
  provider text NOT NULL CHECK (btrim(provider) <> ''),
  provider_transaction_id text,
  amount numeric(20,2) NOT NULL CHECK (amount >= 0),
  currency text NOT NULL CHECK (currency ~ '^[A-Z]{3}$'),
  provider_fee numeric(20,2) CHECK (provider_fee >= 0),
  waaiio_share_taken numeric(20,2) CHECK (waaiio_share_taken >= 0),
  state text NOT NULL DEFAULT 'open' CHECK (state IN ('open', 'refund_started', 'refunded', 'closed_by_hand')),
  return_path text CHECK (return_path IN ('refund_in_waaiio', 'refund_outside')),
  refund_id uuid REFERENCES public.refunds(id) ON DELETE RESTRICT,
  close_result text CHECK (close_result IN ('money_returned', 'no_action')),
  closed_at timestamptz,
  detected_via text NOT NULL CHECK (detected_via IN ('webhook', 'return_page', 'ive_paid', 'reconciliation', 'sweep', 'stage2')),
  shop_notice_claimed_at timestamptz,
  shop_notice_sent_at timestamptz,
  customer_notice_claimed_at timestamptz,
  customer_notice_sent_at timestamptz,
  admin_email_claimed_at timestamptz,
  admin_email_sent_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT late_payments_closed_601 CHECK ((state = 'closed_by_hand') = (close_result IS NOT NULL AND closed_at IS NOT NULL)),
  CONSTRAINT late_payments_refund_started_601 CHECK (state NOT IN ('refund_started', 'refunded') OR refund_id IS NOT NULL),
  CONSTRAINT late_payments_internal_no_money_601 CHECK (kind <> 'internal_review' OR close_result IS DISTINCT FROM 'money_returned')
);
CREATE INDEX IF NOT EXISTS late_payments_business_601 ON public.late_payments (business_id, created_at DESC);
CREATE INDEX IF NOT EXISTS late_payments_order_601 ON public.late_payments (order_id) WHERE order_id IS NOT NULL;
CREATE INDEX IF NOT EXISTS late_payments_open_601 ON public.late_payments (state) WHERE state IN ('open', 'refund_started');

CREATE TABLE IF NOT EXISTS public.late_payment_events (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  late_payment_id uuid NOT NULL REFERENCES public.late_payments(id) ON DELETE RESTRICT,
  at timestamptz NOT NULL DEFAULT now(),
  actor uuid,
  role text NOT NULL CHECK (role IN ('system', 'shop', 'admin')),
  from_state text,
  to_state text NOT NULL,
  reference text,
  reason text
);
CREATE INDEX IF NOT EXISTS late_payment_events_record_601 ON public.late_payment_events (late_payment_id, at);

-- ── 2. Access (S6, CTO-16) ──
ALTER TABLE public.late_payments ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.late_payment_events ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON TABLE public.late_payments, public.late_payment_events FROM PUBLIC, anon, authenticated, service_role;
GRANT SELECT ON TABLE public.late_payments, public.late_payment_events TO service_role;
-- The shop reads its own late and payment_review records without the custody columns
-- (its label is rendered by a server route, F24).
GRANT SELECT (id, payment_id, business_id, order_id, kind, reason, provider, amount, currency, state,
  close_result, closed_at, created_at, updated_at) ON TABLE public.late_payments TO authenticated;
DROP POLICY IF EXISTS late_payments_owner_read_601 ON public.late_payments;
CREATE POLICY late_payments_owner_read_601 ON public.late_payments
  FOR SELECT TO authenticated
  USING (kind IN ('late', 'payment_review')
         AND business_id IN (SELECT b.id FROM public.businesses b WHERE b.owner_id = (SELECT auth.uid())));

-- ── 3. Record guard (S3, S6a) ──
CREATE OR REPLACE FUNCTION private.late_payment_record_guard_601()
 RETURNS trigger
 LANGUAGE plpgsql
 SECURITY INVOKER
 SET search_path TO ''
AS $function$
-- M601: identity and money columns never change; only the S6a moves are allowed.
BEGIN
  IF TG_OP = 'DELETE' THEN
    RAISE EXCEPTION 'late_payment_record_immutable: delete' USING ERRCODE = '42501';
  END IF;
  IF (NEW.id, NEW.payment_id, NEW.business_id, NEW.order_id, NEW.reason, NEW.provider, NEW.provider_transaction_id,
      NEW.amount, NEW.currency, NEW.provider_fee, NEW.waaiio_share_taken, NEW.detected_via, NEW.created_at)
     IS DISTINCT FROM
     (OLD.id, OLD.payment_id, OLD.business_id, OLD.order_id, OLD.reason, OLD.provider, OLD.provider_transaction_id,
      OLD.amount, OLD.currency, OLD.provider_fee, OLD.waaiio_share_taken, OLD.detected_via, OLD.created_at) THEN
    RAISE EXCEPTION 'late_payment_record_immutable: identity or money column' USING ERRCODE = '42501';
  END IF;
  -- Part 1: the stored refund id can never be set (part 7 restates this guard for start_late_refund).
  IF NEW.refund_id IS DISTINCT FROM OLD.refund_id THEN
    RAISE EXCEPTION 'late_payment_record_immutable: refund id' USING ERRCODE = '42501';
  END IF;
  IF NEW.return_path IS DISTINCT FROM OLD.return_path AND OLD.return_path IS NOT NULL THEN
    RAISE EXCEPTION 'late_payment_record_immutable: return path' USING ERRCODE = '42501';
  END IF;
  -- Kind: payment_review -> late once; a P2 internal_review -> payment_review or late once; only while open.
  IF NEW.kind IS DISTINCT FROM OLD.kind THEN
    IF OLD.state <> 'open' OR NEW.state <> 'open'
       OR NOT ((OLD.kind = 'payment_review' AND NEW.kind = 'late')
               OR (OLD.kind = 'internal_review' AND NEW.kind IN ('payment_review', 'late')
                   AND OLD.reason IN ('two_orders', 'business_mismatch'))) THEN
      RAISE EXCEPTION 'late_payment_illegal_move: kind % -> %', OLD.kind, NEW.kind USING ERRCODE = '42501';
    END IF;
  END IF;
  -- Custody: unknown -> known once, with evidence.
  IF NEW.custody IS DISTINCT FROM OLD.custody THEN
    IF OLD.custody <> 'unknown' OR NEW.custody = 'unknown' OR NEW.custody_evidence = '{}'::jsonb
       OR NEW.custody_evidence IS NOT DISTINCT FROM OLD.custody_evidence THEN
      RAISE EXCEPTION 'late_payment_illegal_move: custody % -> %', OLD.custody, NEW.custody USING ERRCODE = '42501';
    END IF;
  ELSIF NEW.custody_evidence IS DISTINCT FROM OLD.custody_evidence THEN
    RAISE EXCEPTION 'late_payment_record_immutable: custody evidence' USING ERRCODE = '42501';
  END IF;
  -- State: open -> refund_started -> refunded; refund_started -> open; open -> closed_by_hand.
  -- Only a late record can be refunded; a review record can only be closed by hand.
  IF NEW.state IN ('refund_started', 'refunded') AND NEW.kind <> 'late' THEN
    RAISE EXCEPTION 'late_payment_illegal_move: % cannot be refunded', NEW.kind USING ERRCODE = '42501';
  END IF;
  IF NEW.state IS DISTINCT FROM OLD.state THEN
    IF NOT ((OLD.state = 'open' AND NEW.state IN ('refund_started', 'closed_by_hand'))
            OR (OLD.state = 'refund_started' AND NEW.state IN ('refunded', 'open'))) THEN
      RAISE EXCEPTION 'late_payment_illegal_move: state % -> %', OLD.state, NEW.state USING ERRCODE = '42501';
    END IF;
  END IF;
  IF OLD.state IN ('refunded', 'closed_by_hand')
     AND (NEW.close_result, NEW.closed_at) IS DISTINCT FROM (OLD.close_result, OLD.closed_at) THEN
    RAISE EXCEPTION 'late_payment_record_immutable: closed' USING ERRCODE = '42501';
  END IF;
  NEW.updated_at := now();
  RETURN NEW;
END
$function$;

CREATE OR REPLACE FUNCTION private.late_payment_events_append_only_601()
 RETURNS trigger
 LANGUAGE plpgsql
 SECURITY INVOKER
 SET search_path TO ''
AS $function$
-- M601: the history is append-only.
BEGIN
  RAISE EXCEPTION 'late_payment_events_append_only' USING ERRCODE = '42501';
END
$function$;

DROP TRIGGER IF EXISTS late_payment_record_guard_601 ON public.late_payments;
CREATE TRIGGER late_payment_record_guard_601 BEFORE UPDATE OR DELETE ON public.late_payments
  FOR EACH ROW EXECUTE FUNCTION private.late_payment_record_guard_601();
DROP TRIGGER IF EXISTS late_payment_events_append_only_601 ON public.late_payment_events;
CREATE TRIGGER late_payment_events_append_only_601 BEFORE UPDATE OR DELETE ON public.late_payment_events
  FOR EACH ROW EXECUTE FUNCTION private.late_payment_events_append_only_601();

-- ── 4. Stage 1 for order payments (S1, §6.1) ──
CREATE OR REPLACE FUNCTION private.record_order_payment_stage1(
  p_payment_id uuid, p_gateway_status text, p_custody text, p_custody_evidence jsonb,
  p_provider_transaction_id text, p_provider_fee numeric, p_waaiio_share_taken numeric, p_detected_via text)
 RETURNS jsonb
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO ''
AS $function$
-- M601: lock the order, then the payment; apply the §6.1 table (first match wins);
-- then either mark the payment paid exactly as today's Stage 1 statement does, or
-- close it and write the record and its first event, in one transaction.
-- A deadlock or serialization error ends the call; the caller (part 2) retries.
DECLARE
  pay record; ord record; rec record; v_order uuid; v_meta_text text; v_meta uuid; v_col uuid;
  v_attempt integer := 0; v_kind text; v_reason text; v_winner record; v_id uuid; v_today text;
BEGIN
  IF p_payment_id IS NULL OR p_detected_via IS NULL THEN RAISE EXCEPTION 'stage1_invalid' USING ERRCODE = '22023'; END IF;
  IF p_custody IS NULL OR p_custody NOT IN ('merchant_own', 'merchant_split', 'waaiio_held', 'unknown') THEN
    RAISE EXCEPTION 'stage1_invalid_custody' USING ERRCODE = '22023';
  END IF;

  LOOP
    v_attempt := v_attempt + 1;
    -- Read the payment (no lock) to learn its order link.
    SELECT x.id, x.order_id, x.metadata, x.gateway INTO pay FROM public.payments x WHERE x.id = p_payment_id;
    IF NOT FOUND THEN RAISE EXCEPTION 'stage1_payment_not_found' USING ERRCODE = 'P0002'; END IF;
    v_col := pay.order_id;
    v_meta_text := pay.metadata->>'order_id';
    v_meta := CASE WHEN v_meta_text ~* '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$' THEN v_meta_text::uuid END;
    v_order := COALESCE(v_col, v_meta);
    -- P1: not linked to an order, or a bank-transfer (direct) payment: not handled here.
    IF v_order IS NULL OR pay.gateway = 'direct' THEN
      RETURN jsonb_build_object('outcome', 'not_handled');
    END IF;
    -- Lock order, then payment (S8), then check the link again.
    SELECT o.id, o.business_id, o.status::text AS status, o.balance_amount, o.balance_paid_at INTO ord
      FROM public.orders o WHERE o.id = v_order FOR UPDATE;
    IF NOT FOUND THEN RETURN jsonb_build_object('outcome', 'not_handled'); END IF;
    SELECT x.id, x.business_id, x.order_id, x.metadata, x.gateway, x.status::text AS status, x.amount, x.currency
      INTO pay FROM public.payments x WHERE x.id = p_payment_id FOR UPDATE;
    -- The link read before the locks must still hold; otherwise start again.
    IF pay.order_id IS NOT DISTINCT FROM v_col AND (pay.metadata->>'order_id') IS NOT DISTINCT FROM v_meta_text THEN
      EXIT;
    END IF;
    IF v_attempt >= 3 THEN RAISE EXCEPTION 'stage1_link_changed' USING ERRCODE = '40001'; END IF;
  END LOOP;

  SELECT r.id, r.kind INTO rec FROM public.late_payments r WHERE r.payment_id = pay.id;
  v_today := CASE pay.status WHEN 'success' THEN 'already_paid' WHEN 'refunded' THEN 'already_resolved' ELSE 'closed' END;

  -- P2: linked to two orders, or payment and order of different businesses: internal review,
  -- and the payment keeps exactly today's result.
  IF (pay.order_id IS NOT NULL AND v_meta IS NOT NULL AND pay.order_id <> v_meta) OR pay.business_id <> ord.business_id THEN
    IF rec.id IS NOT NULL THEN
      RETURN jsonb_build_object('outcome', v_today, 'internal_review_id', rec.id);
    END IF;
    v_reason := CASE WHEN pay.business_id <> ord.business_id THEN 'business_mismatch' ELSE 'two_orders' END;
    INSERT INTO public.late_payments (payment_id, business_id, order_id, kind, reason, custody, custody_evidence, provider,
      provider_transaction_id, amount, currency, provider_fee, waaiio_share_taken, detected_via)
    VALUES (pay.id, pay.business_id, ord.id, 'internal_review', v_reason, p_custody, COALESCE(p_custody_evidence, '{}'::jsonb),
      pay.gateway, p_provider_transaction_id, pay.amount, pay.currency, p_provider_fee, p_waaiio_share_taken, p_detected_via)
    RETURNING id INTO v_id;
    INSERT INTO public.late_payment_events (late_payment_id, role, from_state, to_state, reason)
    VALUES (v_id, 'system', NULL, 'open', v_reason);
    IF pay.status = 'pending' THEN
      UPDATE public.payments SET status = 'success', paid_at = now(), gateway_status = COALESCE(p_gateway_status, 'success')
       WHERE id = pay.id AND status = 'pending';
      RETURN jsonb_build_object('outcome', 'paid', 'internal_review_id', v_id);
    END IF;
    RETURN jsonb_build_object('outcome', v_today, 'internal_review_id', v_id);
  END IF;

  -- P3, P4.
  IF pay.status = 'refunded' THEN RETURN jsonb_build_object('outcome', 'already_resolved'); END IF;
  IF pay.status = 'success' THEN RETURN jsonb_build_object('outcome', 'already_paid'); END IF;
  -- P5: already recorded: the same record is returned.
  IF rec.id IS NOT NULL THEN
    RETURN jsonb_build_object('outcome', 'already_recorded', 'record_id', rec.id, 'kind', rec.kind);
  END IF;

  -- Another payment that has won this order (P7, P8).
  SELECT w.id, w.gateway INTO v_winner FROM public.payments w
   WHERE w.id <> pay.id
     AND (w.status = 'success'
          OR (w.status::text = 'refunded' AND EXISTS (SELECT 1 FROM public.order_stock_applications m
                WHERE m.order_id = ord.id AND m.payment_id = w.id AND m.reservation_class = 'committed'))
          OR (w.gateway = 'direct' AND ord.status = 'paid_pending_approval'))
     AND (w.order_id = ord.id OR w.metadata->>'order_id' = ord.id::text
          OR EXISTS (SELECT 1 FROM public.order_stock_applications m
                      WHERE m.order_id = ord.id AND m.payment_id = w.id AND m.reservation_class = 'committed'))
   ORDER BY (w.gateway = 'direct') DESC, w.id
   LIMIT 1;

  IF ord.status = 'cancelled' THEN
    -- P6: wins over everything below, balance payments included.
    v_kind := 'late'; v_reason := 'order_closed';
  ELSIF v_winner.id IS NOT NULL AND COALESCE(ord.balance_amount, 0) > 0 AND ord.balance_paid_at IS NULL
        AND pay.amount = ord.balance_amount THEN
    -- P7: a balance payment on a live order keeps today's result while pending; closed -> payment review.
    IF pay.status = 'pending' THEN v_kind := NULL; ELSE v_kind := 'payment_review'; v_reason := 'balance_closed'; END IF;
  ELSIF v_winner.id IS NOT NULL THEN
    -- P8 (Q6 = A): already paid by transfer or online.
    v_kind := 'late'; v_reason := CASE WHEN v_winner.gateway = 'direct' THEN 'paid_by_transfer' ELSE 'paid_online' END;
  ELSIF pay.status = 'pending' THEN
    -- P9: today's behaviour.
    v_kind := NULL;
  ELSIF ord.status = 'pending' AND EXISTS (SELECT 1 FROM public.order_stock_applications m WHERE m.order_id = ord.id) THEN
    -- P10: declined, then paid (Q5 open): payment review until answered.
    v_kind := 'payment_review'; v_reason := 'held_marker_closed';
  ELSIF ord.status = 'pending' THEN
    -- P11.
    v_kind := 'payment_review'; v_reason := 'pending_order_closed';
  ELSE
    -- P12: draft, or confirmed and later with no winner.
    v_kind := 'payment_review'; v_reason := 'order_moved_closed';
  END IF;

  IF v_kind IS NULL THEN
    -- Today's statement (authority.ts Stage 1), unchanged.
    UPDATE public.payments SET status = 'success', paid_at = now(), gateway_status = COALESCE(p_gateway_status, 'success')
     WHERE id = pay.id AND status = 'pending';
    RETURN jsonb_build_object('outcome', 'paid');
  END IF;

  -- Close the payment (S5: it stays failed until refunded) and write the record.
  IF pay.status = 'pending' THEN
    UPDATE public.payments SET status = 'failed', gateway_status = 'late_payment_recorded' WHERE id = pay.id AND status = 'pending';
  END IF;
  INSERT INTO public.late_payments (payment_id, business_id, order_id, kind, reason, custody, custody_evidence, provider,
    provider_transaction_id, amount, currency, provider_fee, waaiio_share_taken, detected_via)
  VALUES (pay.id, pay.business_id, ord.id, v_kind, v_reason, p_custody, COALESCE(p_custody_evidence, '{}'::jsonb),
    pay.gateway, p_provider_transaction_id, pay.amount, pay.currency, p_provider_fee, p_waaiio_share_taken, p_detected_via)
  RETURNING id INTO v_id;
  INSERT INTO public.late_payment_events (late_payment_id, role, from_state, to_state, reason)
  VALUES (v_id, 'system', NULL, 'open', v_reason);
  RETURN jsonb_build_object('outcome', v_kind, 'record_id', v_id, 'reason', v_reason);
END
$function$;

CREATE OR REPLACE FUNCTION public.svc_record_order_payment_stage1(
  p_payment_id uuid, p_gateway_status text, p_custody text, p_custody_evidence jsonb,
  p_provider_transaction_id text, p_provider_fee numeric, p_waaiio_share_taken numeric, p_detected_via text)
 RETURNS jsonb LANGUAGE sql SECURITY INVOKER SET search_path TO 'public', 'pg_temp'
AS $function$ SELECT private.record_order_payment_stage1(p_payment_id, p_gateway_status, p_custody, p_custody_evidence,
  p_provider_transaction_id, p_provider_fee, p_waaiio_share_taken, p_detected_via) $function$;

-- ── 5. Refund guard (S15b, R7) ──
CREATE OR REPLACE FUNCTION private.late_payment_refund_guard_601()
 RETURNS trigger
 LANGUAGE plpgsql
 SECURITY INVOKER
 SET search_path TO ''
AS $function$
-- M601: no refund row for a payment with an unresolved late or payment_review record,
-- or one closed as money_returned. Takes the payment row lock first.
BEGIN
  IF NEW.payment_id IS NULL THEN RETURN NEW; END IF;
  PERFORM 1 FROM public.payments x WHERE x.id = NEW.payment_id FOR UPDATE;
  IF EXISTS (SELECT 1 FROM public.late_payments r
              WHERE r.payment_id = NEW.payment_id
                AND ((r.kind IN ('late', 'payment_review') AND r.state IN ('open', 'refund_started'))
                     OR r.close_result = 'money_returned')) THEN
    RAISE EXCEPTION 'late_payment_refund_blocked: payment %', NEW.payment_id USING ERRCODE = 'WA601';
  END IF;
  RETURN NEW;
END
$function$;

DROP TRIGGER IF EXISTS guard_late_payment_refund_601 ON public.refunds;
CREATE TRIGGER guard_late_payment_refund_601 BEFORE INSERT ON public.refunds
  FOR EACH ROW EXECUTE FUNCTION private.late_payment_refund_guard_601();

-- ── 6. Grants ──
REVOKE ALL ON FUNCTION private.late_payment_record_guard_601(), private.late_payment_events_append_only_601(),
  private.late_payment_refund_guard_601() FROM PUBLIC, anon, authenticated, service_role;
REVOKE ALL ON FUNCTION private.record_order_payment_stage1(uuid,text,text,jsonb,text,numeric,numeric,text) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION private.record_order_payment_stage1(uuid,text,text,jsonb,text,numeric,numeric,text) TO service_role;
REVOKE ALL ON FUNCTION public.svc_record_order_payment_stage1(uuid,text,text,jsonb,text,numeric,numeric,text) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.svc_record_order_payment_stage1(uuid,text,text,jsonb,text,numeric,numeric,text) TO service_role;

-- ── 7. Verification ──
DO $m601_verify$
DECLARE v_role text; v_priv text; v_sig text;
BEGIN
  -- Tables: RLS on; nobody but service_role reads everything; nobody writes directly.
  IF NOT (SELECT relrowsecurity FROM pg_class WHERE oid = 'public.late_payments'::regclass)
     OR NOT (SELECT relrowsecurity FROM pg_class WHERE oid = 'public.late_payment_events'::regclass) THEN
    RAISE EXCEPTION 'M601 verify: RLS';
  END IF;
  FOREACH v_role IN ARRAY ARRAY['service_role', 'authenticated', 'anon'] LOOP
    FOREACH v_priv IN ARRAY ARRAY['INSERT', 'UPDATE', 'DELETE', 'TRUNCATE', 'REFERENCES', 'TRIGGER'] LOOP
      IF has_table_privilege(v_role, 'public.late_payments', v_priv) OR has_table_privilege(v_role, 'public.late_payment_events', v_priv) THEN
        RAISE EXCEPTION 'M601 verify: % has % on a late table', v_role, v_priv;
      END IF;
    END LOOP;
  END LOOP;
  IF NOT has_table_privilege('service_role', 'public.late_payments', 'SELECT')
     OR NOT has_table_privilege('service_role', 'public.late_payment_events', 'SELECT') THEN
    RAISE EXCEPTION 'M601 verify: service_role read';
  END IF;
  IF has_table_privilege('anon', 'public.late_payments', 'SELECT') OR has_table_privilege('anon', 'public.late_payment_events', 'SELECT')
     OR has_table_privilege('authenticated', 'public.late_payment_events', 'SELECT')
     OR has_column_privilege('authenticated', 'public.late_payments', 'custody', 'SELECT')
     OR has_column_privilege('authenticated', 'public.late_payments', 'custody_evidence', 'SELECT') THEN
    RAISE EXCEPTION 'M601 verify: exposed to a client role';
  END IF;
  IF (SELECT count(*) FROM pg_policies WHERE schemaname = 'public' AND tablename = 'late_payments') <> 1
     OR (SELECT count(*) FROM pg_policies WHERE schemaname = 'public' AND tablename = 'late_payment_events') <> 0 THEN
    RAISE EXCEPTION 'M601 verify: policies';
  END IF;
  -- The writer: definer, empty search_path, service_role only; its wrapper: invoker.
  IF NOT EXISTS (SELECT 1 FROM pg_proc WHERE oid = 'private.record_order_payment_stage1(uuid,text,text,jsonb,text,numeric,numeric,text)'::regprocedure
                   AND prosecdef AND proconfig = ARRAY['search_path=""'])
     OR NOT EXISTS (SELECT 1 FROM pg_proc WHERE oid = 'public.svc_record_order_payment_stage1(uuid,text,text,jsonb,text,numeric,numeric,text)'::regprocedure
                      AND NOT prosecdef AND proconfig = ARRAY['search_path=public, pg_temp']) THEN
    RAISE EXCEPTION 'M601 verify: writer attributes';
  END IF;
  FOREACH v_sig IN ARRAY ARRAY['private.record_order_payment_stage1(uuid,text,text,jsonb,text,numeric,numeric,text)',
      'public.svc_record_order_payment_stage1(uuid,text,text,jsonb,text,numeric,numeric,text)'] LOOP
    IF NOT has_function_privilege('service_role', v_sig, 'EXECUTE')
       OR has_function_privilege('anon', v_sig, 'EXECUTE') OR has_function_privilege('authenticated', v_sig, 'EXECUTE') THEN
      RAISE EXCEPTION 'M601 verify: % grants', v_sig;
    END IF;
  END LOOP;
  -- Trigger functions: invoker, empty search_path, no app-role EXECUTE.
  FOREACH v_sig IN ARRAY ARRAY['private.late_payment_record_guard_601()', 'private.late_payment_events_append_only_601()',
      'private.late_payment_refund_guard_601()'] LOOP
    IF NOT EXISTS (SELECT 1 FROM pg_proc WHERE oid = v_sig::regprocedure AND NOT prosecdef AND proconfig = ARRAY['search_path=""'])
       OR has_function_privilege('service_role', v_sig, 'EXECUTE') OR has_function_privilege('authenticated', v_sig, 'EXECUTE')
       OR has_function_privilege('anon', v_sig, 'EXECUTE') THEN
      RAISE EXCEPTION 'M601 verify: % attributes', v_sig;
    END IF;
  END LOOP;
  -- Triggers in place; the refund guard is the first BEFORE trigger on refunds.
  IF NOT EXISTS (SELECT 1 FROM pg_trigger WHERE tgrelid = 'public.late_payments'::regclass AND tgname = 'late_payment_record_guard_601' AND tgenabled = 'O')
     OR NOT EXISTS (SELECT 1 FROM pg_trigger WHERE tgrelid = 'public.late_payment_events'::regclass AND tgname = 'late_payment_events_append_only_601' AND tgenabled = 'O')
     OR NOT EXISTS (SELECT 1 FROM pg_trigger WHERE tgrelid = 'public.refunds'::regclass AND tgname = 'guard_late_payment_refund_601'
                      AND tgfoid = 'private.late_payment_refund_guard_601()'::regprocedure AND tgenabled = 'O') THEN
    RAISE EXCEPTION 'M601 verify: triggers';
  END IF;
  IF (SELECT tgname FROM pg_trigger WHERE tgrelid = 'public.refunds'::regclass AND NOT tgisinternal
        AND (tgtype & 2) = 2 AND (tgtype & 4) = 4 ORDER BY tgname LIMIT 1) <> 'guard_late_payment_refund_601' THEN
    RAISE EXCEPTION 'M601 verify: refund guard must fire first';
  END IF;
END $m601_verify$;
