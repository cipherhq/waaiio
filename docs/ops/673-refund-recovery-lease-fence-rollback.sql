-- Pristine-only rollback. Never erase proven recovery history or live leases.
BEGIN;
SET LOCAL lock_timeout = '5s';
-- Freeze claims/results before checking pristine history; no late claim may
-- appear after the check but before the authority columns are removed.
LOCK TABLE public.refunds IN ACCESS EXCLUSIVE MODE;
DO $$ BEGIN
 IF EXISTS(SELECT 1 FROM public.refunds WHERE recovery_dispatch_token IS NOT NULL OR recovery_claimed_at>clock_timestamp()-INTERVAL '5 minutes') THEN
   RAISE EXCEPTION 'refund_recovery_active_or_used';
 END IF;
END $$;
DROP TRIGGER guard_refund_legacy_cutoff_673 ON public.refunds;
DROP FUNCTION private.guard_refund_legacy_cutoff_673();
DROP TRIGGER guard_refund_recovery_673 ON public.refunds;
DROP FUNCTION private.guard_refund_recovery_673();
DROP FUNCTION public.svc_mark_refund_unknown_673(uuid,uuid,uuid,uuid,text,text);
DROP FUNCTION public.svc_record_refund_recovery_673(uuid,uuid,jsonb,text,text,text,text,jsonb);
DROP FUNCTION public.svc_guard_refund_recovery_673(uuid,uuid,jsonb);
DROP FUNCTION public.svc_claim_refund_recovery_673(uuid,uuid,uuid,uuid,text,boolean);
DROP FUNCTION private.refund_recovery_scope_673(uuid,uuid,uuid);
CREATE OR REPLACE FUNCTION public.claim_refund_dispatch(p_refund_id uuid, p_recovery_token uuid DEFAULT NULL::uuid)
 RETURNS TABLE(claimed boolean, refund_id uuid, payment_id uuid, amount numeric, gateway text, gateway_reference text, refund_type text, is_direct_split boolean, connect_account_id text, provider_connection_id text)
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO ''
AS $function$
DECLARE v_refund RECORD; v_business UUID;
BEGIN
  -- M571: shop lock first, before the refund row (one lock order with payouts).
  SELECT r.business_id INTO v_business FROM public.refunds r WHERE r.id = p_refund_id;
  IF v_business IS NOT NULL THEN
    PERFORM accounting_private.accounting_business_lock(v_business);
  END IF;

  IF p_recovery_token IS NOT NULL THEN
    -- Token-bound claim: only the holder of the active recovery token can dispatch.
    -- PRESERVE dispatched_at: the replay-safety window is anchored to the FIRST
    -- provider dispatch, never refreshed by recovery/replay claims. This prevents
    -- repeated recoveries from extending eligibility beyond the provider's idempotency
    -- window (e.g., Stripe's 24h key pruning).
    UPDATE public.refunds r
    SET recovery_token = NULL, recovery_claimed_at = NULL
    WHERE r.id = p_refund_id AND r.status = 'pending' AND r.recovery_token = p_recovery_token
    RETURNING r.id, r.payment_id, r.amount, r.gateway, r.refund_type, r.is_direct_split, r.connect_account_id, r.provider_connection_id
    INTO v_refund;
  ELSE
    -- Normal claim: pending + never dispatched
    UPDATE public.refunds r
    SET dispatched_at = now()
    WHERE r.id = p_refund_id AND r.status = 'pending' AND r.dispatched_at IS NULL AND r.recovery_token IS NULL
    RETURNING r.id, r.payment_id, r.amount, r.gateway, r.refund_type, r.is_direct_split, r.connect_account_id, r.provider_connection_id
    INTO v_refund;
  END IF;

  IF NOT FOUND THEN
    claimed := false; RETURN NEXT; RETURN;
  END IF;

  claimed := true;
  refund_id := v_refund.id; payment_id := v_refund.payment_id; amount := v_refund.amount;
  gateway := v_refund.gateway; refund_type := v_refund.refund_type; is_direct_split := v_refund.is_direct_split;
  connect_account_id := v_refund.connect_account_id; provider_connection_id := v_refund.provider_connection_id;

  SELECT p.gateway_reference INTO gateway_reference FROM public.payments p WHERE p.id = v_refund.payment_id;

  -- M571: stop at sending. A refund never fails because of a payout: a failed
  -- stop is rolled back on its own and recorded; claim, approve, release and
  -- confirm re-check the amount before money leaves.
  BEGIN
    PERFORM private.stop_payouts_for_refund(v_refund.id);
  EXCEPTION WHEN OTHERS THEN
    INSERT INTO public.admin_audit_logs (actor_id, action, entity_type, entity_id, details)
    VALUES (NULL, 'payout_stop_failed', 'refund', v_refund.id, jsonb_build_object('sqlstate', SQLSTATE, 'message', SQLERRM));
  END;
  RETURN NEXT;
END;
$function$;

CREATE OR REPLACE FUNCTION private.claim_refund_dispatch_gated(p_refund_id uuid, p_recovery_token uuid, p_gate boolean)
 RETURNS TABLE(claimed boolean, refund_id uuid, payment_id uuid, amount numeric, gateway text, gateway_reference text, refund_type text, is_direct_split boolean, connect_account_id text, provider_connection_id text, awaiting_approval boolean)
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO ''
AS $function$
-- M609: goods cap (the Waaiio Delivery part of a payment is never a merchant refund).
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
          v_fee_only := COALESCE((SELECT COALESCE(pay.refund_amount, 0) + v.amount >= pay.amount - COALESCE(pay.waaiio_delivery_amount, 0) FROM public.payments pay WHERE pay.id = v.payment_id)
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

CREATE OR REPLACE FUNCTION public.recover_interrupted_dispatch(p_refund_id UUID)
RETURNS JSONB
LANGUAGE plpgsql SECURITY DEFINER SET search_path = ''
AS $$
DECLARE v_refund RECORD; v_token UUID;
BEGIN
  SELECT r.* INTO v_refund FROM public.refunds r WHERE r.id = p_refund_id FOR UPDATE;
  IF NOT FOUND THEN RETURN jsonb_build_object('recovered', false, 'reason', 'refund_not_found'); END IF;

  -- Only pending + dispatched (interrupted) can be recovered
  IF v_refund.status != 'pending' OR v_refund.dispatched_at IS NULL THEN
    RETURN jsonb_build_object('recovered', false, 'reason', 'not_interrupted', 'status', v_refund.status);
  END IF;

  -- Tier-1 only (proven idempotent replay)
  IF v_refund.gateway IS NULL OR v_refund.gateway NOT IN ('stripe', 'paypal') THEN
    RETURN jsonb_build_object('recovered', false, 'reason', 'gateway_not_replay_safe', 'gateway', v_refund.gateway);
  END IF;

  -- Provider-specific replay window
  IF v_refund.dispatched_at < now() - INTERVAL '23 hours' THEN
    RETURN jsonb_build_object('recovered', false, 'reason', 'replay_window_expired');
  END IF;

  -- Check for stale lease from prior recovery attempt
  IF v_refund.recovery_token IS NOT NULL THEN
    IF v_refund.recovery_claimed_at IS NOT NULL AND v_refund.recovery_claimed_at > now() - INTERVAL '5 minutes' THEN
      RETURN jsonb_build_object('recovered', false, 'reason', 'recovery_lease_active');
    END IF;
    -- Stale lease — clear it
  END IF;

  -- Acquire recovery lease (single-winner via FOR UPDATE + atomic token set)
  v_token := gen_random_uuid();
  UPDATE public.refunds SET recovery_token = v_token, recovery_claimed_at = now() WHERE id = p_refund_id;

  RETURN jsonb_build_object('recovered', true, 'recovery_token', v_token, 'refund_id', p_refund_id);
END;
$$;

CREATE OR REPLACE FUNCTION public.recover_ambiguous_refund(p_refund_id UUID)
RETURNS JSONB
LANGUAGE plpgsql SECURITY DEFINER SET search_path = ''
AS $$
DECLARE v_refund RECORD; v_token UUID;
BEGIN
  SELECT r.* INTO v_refund FROM public.refunds r WHERE r.id = p_refund_id FOR UPDATE;
  IF NOT FOUND THEN RETURN jsonb_build_object('recovered', false, 'reason', 'refund_not_found'); END IF;

  IF v_refund.status != 'provider_ambiguous' THEN
    RETURN jsonb_build_object('recovered', false, 'reason', 'not_ambiguous', 'current_status', v_refund.status);
  END IF;

  IF v_refund.gateway IS NULL OR v_refund.gateway NOT IN ('stripe', 'paypal') THEN
    RETURN jsonb_build_object('recovered', false, 'reason', 'gateway_not_replay_safe', 'gateway', v_refund.gateway);
  END IF;

  IF v_refund.dispatched_at IS NULL OR v_refund.dispatched_at < now() - INTERVAL '23 hours' THEN
    RETURN jsonb_build_object('recovered', false, 'reason', 'replay_window_expired');
  END IF;

  -- Reset to pending + acquire recovery lease for token-bound re-dispatch.
  -- PRESERVE dispatched_at so that if a crash occurs between this commit and
  -- the subsequent claim, the row enters the 'pending + dispatched_at IS NOT NULL'
  -- state which recover_interrupted_dispatch() can reclaim.
  v_token := gen_random_uuid();
  UPDATE public.refunds
  SET status = 'pending', recovery_token = v_token, recovery_claimed_at = now()
  WHERE id = p_refund_id;

  RETURN jsonb_build_object('recovered', true, 'recovery_token', v_token, 'refund_id', p_refund_id);
END;
$$;
DROP FUNCTION private.claim_refund_dispatch_gated_673(uuid,uuid,boolean,uuid,boolean);
DROP FUNCTION private.claim_refund_dispatch_673(uuid,uuid,uuid,boolean);
DROP FUNCTION private.acquire_refund_recovery_673(uuid,text,uuid,boolean);
ALTER TABLE public.refunds DROP COLUMN recovery_dispatch_token;
COMMIT;
