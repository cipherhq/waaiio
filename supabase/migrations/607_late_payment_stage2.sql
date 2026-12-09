-- M607: late payment at Stage 2 (late payment part 2).
--
-- Requirements: late payment requirements r6.1 (approved 2026-12-03), part L2:
-- S15a (late at Stage 2) and S15c (not late: internal review), with the r6.1
-- S7 / CTO-16 rule from M601: the late tables are written only by private
-- SECURITY DEFINER functions behind public.svc_* invoker wrappers.
-- Number 607 from the coordinator (2026-12-09).
--
-- 1. Three more reasons for an internal review written at Stage 2:
--    stage2_real_sale (the payment already became a sale: fee row, committed
--    stock marker or spend row naming it, a refund row, or finalized),
--    stage2_taxed (a taxed payment, S23 / CTO-8: it stays success) and
--    stage2_refused (any other stock answer: S15c's list).
-- 2. private.record_order_payment_stage2: called by Stage 2 when
--    apply_order_stock_once did not apply the payment to its order. It locks
--    the order, then the payment (S8), and either
--    - S15a: moves the payment success -> failed, clears the finalization
--      claim and writes a late record, only when nothing of a sale exists and
--      the caller holds the current claim; or
--    - S15c: writes an internal review and leaves the payment as it is.
--    A caller that does not hold the claim gets claim_not_held and nothing is
--    written.
--
-- Changes no existing function body, trigger, grant, policy or row (M601's
-- objects included). Forward-only; safe to re-run; ends with a self-check
-- that also carries the M601 review hardening (column grants checked with
-- has_any_column_privilege; on hosted Supabase, service_role keeps UPDATE on
-- payments, which the M601 refund guard's row lock needs).

-- ── 1. Internal review reasons written at Stage 2 ──
ALTER TABLE public.late_payments DROP CONSTRAINT IF EXISTS late_payments_reason_check;
ALTER TABLE public.late_payments ADD CONSTRAINT late_payments_reason_check CHECK (reason IN (
  'order_closed', 'paid_by_transfer', 'paid_online',
  'balance_closed', 'held_marker_closed', 'pending_order_closed', 'order_moved_closed',
  'two_orders', 'business_mismatch',
  'stage2_real_sale', 'stage2_taxed', 'stage2_refused'));

-- ── 2. Stage 2 for order payments (S15a, S15c) ──
CREATE OR REPLACE FUNCTION private.record_order_payment_stage2(
  p_payment_id uuid, p_claim_token uuid, p_stock_reason text, p_custody text, p_custody_evidence jsonb,
  p_provider_transaction_id text, p_provider_fee numeric)
 RETURNS jsonb
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO ''
AS $function$
-- M607: the stock step did not apply this payment. Lock the order, then the payment;
-- late (S15a) only when nothing of a sale exists; otherwise an internal review (S15c).
DECLARE
  pay record; ord record; rec record; v_winner record;
  v_order uuid; v_meta_text text; v_meta uuid; v_col uuid; v_attempt integer := 0;
  v_reason text; v_sale boolean; v_id uuid;
BEGIN
  IF p_payment_id IS NULL OR p_claim_token IS NULL OR p_stock_reason IS NULL THEN
    RAISE EXCEPTION 'stage2_invalid' USING ERRCODE = '22023';
  END IF;
  IF p_custody IS NULL OR p_custody NOT IN ('merchant_own', 'merchant_split', 'waaiio_held', 'unknown') THEN
    RAISE EXCEPTION 'stage2_invalid_custody' USING ERRCODE = '22023';
  END IF;

  LOOP
    v_attempt := v_attempt + 1;
    SELECT x.id, x.order_id, x.metadata, x.gateway INTO pay FROM public.payments x WHERE x.id = p_payment_id;
    IF NOT FOUND THEN RAISE EXCEPTION 'stage2_payment_not_found' USING ERRCODE = 'P0002'; END IF;
    v_col := pay.order_id;
    v_meta_text := pay.metadata->>'order_id';
    v_meta := CASE WHEN v_meta_text ~* '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$' THEN v_meta_text::uuid END;
    v_order := COALESCE(v_col, v_meta);
    IF v_order IS NULL OR pay.gateway = 'direct' THEN
      RETURN jsonb_build_object('outcome', 'not_handled');
    END IF;
    -- Lock order, then payment (S8), then check the link again.
    SELECT o.id, o.business_id, o.status::text AS status INTO ord
      FROM public.orders o WHERE o.id = v_order FOR UPDATE;
    SELECT x.id, x.business_id, x.order_id, x.metadata, x.gateway, x.status::text AS status, x.amount, x.currency,
           x.tax_allocation, x.finalization_completed_at, x.finalization_claim_token
      INTO pay FROM public.payments x WHERE x.id = p_payment_id FOR UPDATE;
    IF pay.order_id IS NOT DISTINCT FROM v_col AND (pay.metadata->>'order_id') IS NOT DISTINCT FROM v_meta_text THEN
      EXIT;
    END IF;
    IF v_attempt >= 3 THEN RAISE EXCEPTION 'stage2_link_changed' USING ERRCODE = '40001'; END IF;
  END LOOP;

  SELECT r.id, r.kind INTO rec FROM public.late_payments r WHERE r.payment_id = pay.id;
  IF rec.id IS NOT NULL THEN
    RETURN jsonb_build_object('outcome', 'already_recorded', 'record_id', rec.id, 'kind', rec.kind);
  END IF;
  -- Only the worker that holds the current claim may decide; another worker writes nothing.
  IF pay.finalization_completed_at IS NOT NULL OR pay.finalization_claim_token IS DISTINCT FROM p_claim_token THEN
    RETURN jsonb_build_object('outcome', 'claim_not_held');
  END IF;

  -- Anything of a sale already written for this payment makes it a real sale (S15c).
  v_sale := EXISTS (SELECT 1 FROM public.platform_fees f WHERE f.payment_id = pay.id)
    OR EXISTS (SELECT 1 FROM public.order_stock_applications m WHERE m.payment_id = pay.id AND m.reservation_class = 'committed')
    OR EXISTS (SELECT 1 FROM public.order_spend_applications s WHERE s.payment_id = pay.id)
    OR EXISTS (SELECT 1 FROM public.refunds r WHERE r.payment_id = pay.id);

  IF pay.tax_allocation IS NOT NULL THEN
    v_reason := 'stage2_taxed';
  ELSIF v_sale THEN
    v_reason := 'stage2_real_sale';
  ELSIF pay.status <> 'success' OR ord.id IS NULL OR pay.business_id <> ord.business_id
        OR p_stock_reason NOT IN ('order_cancelled', 'payment_conflict', 'payment_link_conflict') THEN
    v_reason := 'stage2_refused';
  ELSIF ord.status = 'cancelled' THEN
    v_reason := 'order_closed';
  ELSE
    -- Another payment that has won this order (same rule as Stage 1, P8; Q6 = A).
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
    v_reason := CASE WHEN v_winner.id IS NULL THEN 'stage2_refused'
                     WHEN v_winner.gateway = 'direct' THEN 'paid_by_transfer' ELSE 'paid_online' END;
  END IF;

  IF v_reason IN ('order_closed', 'paid_by_transfer', 'paid_online') THEN
    -- S15a: close the payment and the claim, then write the record.
    UPDATE public.payments
       SET status = 'failed', gateway_status = 'late_payment_recorded',
           finalization_processing_at = NULL, finalization_claim_token = NULL
     WHERE id = pay.id AND status = 'success';
    INSERT INTO public.late_payments (payment_id, business_id, order_id, kind, reason, custody, custody_evidence, provider,
      provider_transaction_id, amount, currency, provider_fee, waaiio_share_taken, detected_via)
    VALUES (pay.id, pay.business_id, ord.id, 'late', v_reason, p_custody, COALESCE(p_custody_evidence, '{}'::jsonb),
      pay.gateway, p_provider_transaction_id, pay.amount, pay.currency, p_provider_fee, NULL, 'stage2')
    RETURNING id INTO v_id;
    INSERT INTO public.late_payment_events (late_payment_id, role, from_state, to_state, reason)
    VALUES (v_id, 'system', NULL, 'open', v_reason);
    RETURN jsonb_build_object('outcome', 'late', 'record_id', v_id, 'reason', v_reason);
  END IF;

  -- S15c: an internal review; the payment and its claim are left as they are.
  INSERT INTO public.late_payments (payment_id, business_id, order_id, kind, reason, custody, custody_evidence, provider,
    provider_transaction_id, amount, currency, provider_fee, waaiio_share_taken, detected_via)
  VALUES (pay.id, pay.business_id, ord.id, 'internal_review', v_reason, p_custody, COALESCE(p_custody_evidence, '{}'::jsonb),
    pay.gateway, p_provider_transaction_id, pay.amount, pay.currency, p_provider_fee, NULL, 'stage2')
  RETURNING id INTO v_id;
  INSERT INTO public.late_payment_events (late_payment_id, role, from_state, to_state, reason)
  VALUES (v_id, 'system', NULL, 'open', v_reason);
  RETURN jsonb_build_object('outcome', 'internal_review', 'record_id', v_id, 'reason', v_reason);
END
$function$;

CREATE OR REPLACE FUNCTION public.svc_record_order_payment_stage2(
  p_payment_id uuid, p_claim_token uuid, p_stock_reason text, p_custody text, p_custody_evidence jsonb,
  p_provider_transaction_id text, p_provider_fee numeric)
 RETURNS jsonb LANGUAGE sql SECURITY INVOKER SET search_path TO 'public', 'pg_temp'
AS $function$ SELECT private.record_order_payment_stage2(p_payment_id, p_claim_token, p_stock_reason, p_custody,
  p_custody_evidence, p_provider_transaction_id, p_provider_fee) $function$;

-- ── 3. Grants ──
REVOKE ALL ON FUNCTION private.record_order_payment_stage2(uuid,uuid,text,text,jsonb,text,numeric) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION private.record_order_payment_stage2(uuid,uuid,text,text,jsonb,text,numeric) TO service_role;
REVOKE ALL ON FUNCTION public.svc_record_order_payment_stage2(uuid,uuid,text,text,jsonb,text,numeric) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.svc_record_order_payment_stage2(uuid,uuid,text,text,jsonb,text,numeric) TO service_role;

-- ── 4. Verification ──
DO $m607_verify$
DECLARE v_role text; v_priv text; v_sig text; v_table text;
BEGIN
  -- The writer: definer, empty search_path, service_role only; its wrapper: invoker.
  IF NOT EXISTS (SELECT 1 FROM pg_proc WHERE oid = 'private.record_order_payment_stage2(uuid,uuid,text,text,jsonb,text,numeric)'::regprocedure
                   AND prosecdef AND proconfig = ARRAY['search_path=""'])
     OR NOT EXISTS (SELECT 1 FROM pg_proc WHERE oid = 'public.svc_record_order_payment_stage2(uuid,uuid,text,text,jsonb,text,numeric)'::regprocedure
                      AND NOT prosecdef AND proconfig = ARRAY['search_path=public, pg_temp']) THEN
    RAISE EXCEPTION 'M607 verify: writer attributes';
  END IF;
  FOREACH v_sig IN ARRAY ARRAY['private.record_order_payment_stage2(uuid,uuid,text,text,jsonb,text,numeric)',
      'public.svc_record_order_payment_stage2(uuid,uuid,text,text,jsonb,text,numeric)'] LOOP
    IF NOT has_function_privilege('service_role', v_sig, 'EXECUTE')
       OR has_function_privilege('anon', v_sig, 'EXECUTE') OR has_function_privilege('authenticated', v_sig, 'EXECUTE') THEN
      RAISE EXCEPTION 'M607 verify: % grants', v_sig;
    END IF;
  END LOOP;
  -- The late tables (M601) are still written by nobody directly: table and column grants.
  FOREACH v_table IN ARRAY ARRAY['public.late_payments', 'public.late_payment_events'] LOOP
    FOREACH v_role IN ARRAY ARRAY['service_role', 'authenticated', 'anon'] LOOP
      FOREACH v_priv IN ARRAY ARRAY['INSERT', 'UPDATE', 'DELETE', 'TRUNCATE', 'REFERENCES', 'TRIGGER'] LOOP
        IF has_table_privilege(v_role, v_table, v_priv) THEN
          RAISE EXCEPTION 'M607 verify: % has % on %', v_role, v_priv, v_table;
        END IF;
      END LOOP;
      FOREACH v_priv IN ARRAY ARRAY['INSERT', 'UPDATE', 'REFERENCES'] LOOP
        IF has_any_column_privilege(v_role, v_table, v_priv) THEN
          RAISE EXCEPTION 'M607 verify: % has column % on %', v_role, v_priv, v_table;
        END IF;
      END LOOP;
    END LOOP;
  END LOOP;
  IF has_any_column_privilege('anon', 'public.late_payments', 'SELECT')
     OR has_any_column_privilege('anon', 'public.late_payment_events', 'SELECT')
     OR has_any_column_privilege('authenticated', 'public.late_payment_events', 'SELECT')
     OR has_column_privilege('authenticated', 'public.late_payments', 'custody', 'SELECT')
     OR has_column_privilege('authenticated', 'public.late_payments', 'custody_evidence', 'SELECT') THEN
    RAISE EXCEPTION 'M607 verify: late tables exposed to a client role';
  END IF;
  -- The M601 refund guard takes a payment row lock as the inserting role, so service_role
  -- needs UPDATE on payments (L1 reviewer B, P3-3; CTO decision A, 2026-12-09).
  -- Why conditional: on hosted Supabase (staging and production) that grant comes from
  -- Supabase's default privileges, and the supabase_admin role always exists there, so the
  -- check always runs there. The full-replay CI database has neither the role nor those
  -- defaults for payments (its tests grant UPDATE themselves), so there the check is skipped
  -- and the NOTICE below says so. The role's presence is the only switch: nothing in this
  -- migration creates it, so it cannot make the check skip on a hosted database.
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'supabase_admin') THEN
    IF NOT has_table_privilege('service_role', 'public.payments', 'UPDATE') THEN
      RAISE EXCEPTION 'M607 verify: service_role needs UPDATE on payments for the refund guard row lock';
    END IF;
    RAISE NOTICE 'M607 verify: hosted Supabase branch ran: service_role UPDATE on public.payments checked';
  ELSE
    RAISE NOTICE 'M607 verify: no supabase_admin role (not hosted Supabase): service_role UPDATE on public.payments not checked';
  END IF;
  -- The reason CHECK holds every Stage 1 and Stage 2 reason.
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conrelid = 'public.late_payments'::regclass
                   AND conname = 'late_payments_reason_check'
                   AND pg_get_constraintdef(oid) LIKE '%stage2_real_sale%' AND pg_get_constraintdef(oid) LIKE '%stage2_taxed%'
                   AND pg_get_constraintdef(oid) LIKE '%stage2_refused%' AND pg_get_constraintdef(oid) LIKE '%business_mismatch%') THEN
    RAISE EXCEPTION 'M607 verify: reason check';
  END IF;
END $m607_verify$;
