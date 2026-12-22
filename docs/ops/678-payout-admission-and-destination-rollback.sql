-- Restore M677 manual approval and M571 automated claim after reverting app, with payout gates disabled.
-- No historical payout/audit records are deleted.
BEGIN;
CREATE OR REPLACE FUNCTION private.approve_manual_payout_677(
  p_payout_id uuid, p_admin_id uuid, p_expected_account_id uuid, p_reference text, p_notes text
) RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path='' AS $function$
DECLARE
  v_business uuid;
  v_verification text;
  v_account uuid;
  v_candidate_count integer;
  v_check text;
  v_updated uuid;
  p public.business_payouts%ROWTYPE;
  a public.payout_accounts%ROWTYPE;
BEGIN
  IF p_admin_id IS NULL THEN
    RETURN jsonb_build_object('status','refused','reason','approval_actor_required');
  END IF;
  SELECT b.business_id INTO v_business FROM public.business_payouts b WHERE b.id=p_payout_id;
  IF NOT FOUND THEN RETURN jsonb_build_object('status','not_found'); END IF;

  -- Existing accounting/refund lock first. The business row then serializes
  -- the normal account swap and verification changes; it precedes account rows.
  PERFORM accounting_private.accounting_business_lock(v_business);
  SELECT b.verification_level::text INTO v_verification FROM public.businesses b
    WHERE b.id=v_business FOR SHARE;
  IF NOT FOUND THEN RETURN jsonb_build_object('status','not_found'); END IF;
  SELECT * INTO p FROM public.business_payouts b WHERE b.id=p_payout_id AND b.business_id=v_business FOR UPDATE;
  IF NOT FOUND THEN RETURN jsonb_build_object('status','not_found'); END IF;
  IF p.status='approved' AND p.transfer_method='manual_bank' THEN
    IF p_expected_account_id IS NOT NULL AND p.payout_account_id IS DISTINCT FROM p_expected_account_id THEN
      RETURN jsonb_build_object('status','refused','reason','account_unavailable');
    END IF;
    RETURN jsonb_build_object('status','already_approved');
  END IF;
  IF p.status NOT IN ('pending','held') THEN
    RETURN jsonb_build_object('status','conflict','current_status',p.status);
  END IF;

  -- Keep canonical hold, stop and current payable refusal priority.
  v_check:=private.check_payout_owed_now(p_payout_id);
  IF v_check='stopped' THEN RETURN jsonb_build_object('status','stopped'); END IF;
  IF v_check='hold' THEN RETURN jsonb_build_object('status','refused','reason','accounting_hold'); END IF;
  IF v_check<>'ok' THEN RETURN jsonb_build_object('status','refused','reason',substr(v_check,9)); END IF;

  IF v_verification IS NULL OR v_verification NOT IN ('basic','standard','full') THEN
    RETURN jsonb_build_object('status','refused','reason','business_unverified');
  END IF;
  -- Legacy signature can only use an already-linked account. New callers pin
  -- their exact preflight account and may atomically link an unlinked payout.
  v_account:=COALESCE(p_expected_account_id,p.payout_account_id);
  IF v_account IS NULL OR (p.payout_account_id IS NOT NULL AND p.payout_account_id IS DISTINCT FROM v_account) THEN
    RETURN jsonb_build_object('status','refused','reason','account_unavailable');
  END IF;
  SELECT * INTO a FROM public.payout_accounts WHERE id=v_account AND business_id=v_business FOR SHARE;
  IF NOT FOUND OR a.is_active IS NOT TRUE OR a.verified_at IS NULL THEN
    RETURN jsonb_build_object('status','refused','reason','account_unavailable');
  END IF;
  IF p.payout_account_id IS NULL THEN
    SELECT count(*) INTO v_candidate_count FROM (
      SELECT id FROM public.payout_accounts WHERE business_id=v_business AND is_active IS TRUE AND verified_at IS NOT NULL
      ORDER BY id FOR SHARE
    ) candidates;
    IF v_candidate_count<>1 THEN RETURN jsonb_build_object('status','refused','reason','account_unavailable'); END IF;
  END IF;

  UPDATE public.business_payouts
    SET status='approved', approved_by=p_admin_id, approved_at=now(), transfer_method='manual_bank',
        payout_account_id=v_account, transfer_reference=NULLIF(p_reference,''), notes=NULLIF(p_notes,''), updated_at=now()
    WHERE id=p_payout_id AND business_id=v_business AND status IN ('pending','held')
      AND payout_account_id IS NOT DISTINCT FROM p.payout_account_id
    RETURNING id INTO v_updated;
  IF v_updated IS NULL THEN RETURN jsonb_build_object('status','conflict'); END IF;

  INSERT INTO public.admin_audit_logs(actor_id,action,entity_type,entity_id,details)
    VALUES(p_admin_id,'approve_payout','business_payout',p_payout_id,
      jsonb_build_object('business_id',v_business,'amount',p.net_amount,'transfer_method','manual_bank',
                         'gateway_transfer_code',NULL,'currency',p.currency,'status','approved'));
  RETURN jsonb_build_object('status','approved');
END
$function$;

CREATE OR REPLACE FUNCTION public.claim_payout_for_transfer(p_payout_id uuid, p_transfer_method text, p_approved_by uuid DEFAULT NULL::uuid)
 RETURNS TABLE(claimed_id uuid, claimed_token uuid, idempotency_key text)
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public', 'extensions'
AS $function$
DECLARE
  v_token UUID;
  v_key TEXT;
  v_business UUID;
  v_status TEXT;
  v_method TEXT;
BEGIN
  -- Only automated transfer methods may claim
  IF p_transfer_method NOT IN ('paystack_transfer', 'stripe_transfer') THEN
    RAISE EXCEPTION 'Unsupported transfer method: %', p_transfer_method
      USING ERRCODE = 'invalid_parameter_value';
  END IF;

  -- M571: shop lock first, then the payout row; a claimable payout must be
  -- within owed now without it, or it is stopped (or refused) and no row is
  -- returned. Under an accounting hold the existing hold guard decides.
  SELECT bp.business_id INTO v_business FROM public.business_payouts bp WHERE bp.id = p_payout_id;
  IF FOUND THEN
    PERFORM accounting_private.accounting_business_lock(v_business);
    SELECT bp.status, bp.transfer_method INTO v_status, v_method
      FROM public.business_payouts bp WHERE bp.id = p_payout_id FOR UPDATE;
    IF v_status IN ('pending', 'approved', 'held') AND (v_method IS NULL OR v_method IS DISTINCT FROM 'manual_bank')
       AND private.check_payout_owed_now(p_payout_id) NOT IN ('ok', 'hold') THEN
      RETURN;
    END IF;
  END IF;

  -- Generate server-side values
  v_token := gen_random_uuid();
  v_key := 'payout_' || p_payout_id::text;

  -- RETURN QUERY: returns zero rows when CAS predicate fails (M292 contract).
  -- DO NOT use INTO + RETURN NEXT — that returns one NULL row on miss.
  RETURN QUERY
  UPDATE public.business_payouts
  SET status = 'processing',
    claim_token = v_token,
    provider_idempotency_key = v_key,
    processing_started_at = NOW(),
    transfer_method = p_transfer_method,
    approved_by = COALESCE(p_approved_by, approved_by),
    approved_at = COALESCE(approved_at, NOW()),
    updated_at = NOW()
  WHERE id = p_payout_id
    AND status IN ('pending', 'approved', 'held')
    AND (transfer_method IS NULL OR transfer_method IS DISTINCT FROM 'manual_bank')
  RETURNING
    id AS claimed_id,
    claim_token AS claimed_token,
    provider_idempotency_key AS idempotency_key;
END;
$function$;

DROP FUNCTION public.svc_verify_payout_claim_snapshot(jsonb);
DROP FUNCTION private.verify_payout_claim_snapshot_678(jsonb);
DROP FUNCTION public.svc_claim_payout_for_transfer_exact(uuid,text,uuid,uuid,numeric,text,text,text);
DROP FUNCTION private.claim_payout_for_transfer_678(uuid,text,uuid,uuid,numeric,text,text,text);
DROP FUNCTION private.payout_account_eligible_678(public.payout_accounts,uuid,text);
DROP FUNCTION private.payout_claim_snapshot_678(public.business_payouts,public.payout_accounts,public.businesses,public.countries);
DROP FUNCTION private.payout_verification_cap_678(uuid,uuid);
COMMIT;
