-- Restore exact M571 manual approval authority after reverting the app; keep payouts disabled.
-- No historical approvals or audit rows are deleted.
BEGIN;
DROP FUNCTION public.svc_approve_manual_payout_exact(uuid,uuid,uuid,text,text);
CREATE OR REPLACE FUNCTION private.approve_manual_payout(p_payout_id uuid, p_admin_id uuid, p_reference text DEFAULT NULL, p_notes text DEFAULT NULL)
 RETURNS jsonb
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO ''
AS $function$
-- M571: manual (bank) approve with the shop lock first and the owed-now check.
DECLARE v_business uuid; p record; v_check text;
BEGIN
  SELECT b.business_id INTO v_business FROM public.business_payouts b WHERE b.id = p_payout_id;
  IF NOT FOUND THEN RETURN jsonb_build_object('status', 'not_found'); END IF;
  PERFORM accounting_private.accounting_business_lock(v_business);
  SELECT b.status, b.transfer_method INTO p FROM public.business_payouts b WHERE b.id = p_payout_id FOR UPDATE;
  IF p.status = 'approved' AND p.transfer_method = 'manual_bank' THEN
    RETURN jsonb_build_object('status', 'already_approved');
  END IF;
  IF p.status NOT IN ('pending', 'held') THEN
    RETURN jsonb_build_object('status', 'conflict', 'current_status', p.status);
  END IF;
  v_check := private.check_payout_owed_now(p_payout_id);
  IF v_check = 'stopped' THEN RETURN jsonb_build_object('status', 'stopped'); END IF;
  IF v_check = 'hold' THEN RETURN jsonb_build_object('status', 'refused', 'reason', 'accounting_hold'); END IF;
  IF v_check <> 'ok' THEN RETURN jsonb_build_object('status', 'refused', 'reason', substr(v_check, 9)); END IF;
  UPDATE public.business_payouts
     SET status = 'approved', approved_by = p_admin_id, approved_at = now(), transfer_method = 'manual_bank',
         transfer_reference = NULLIF(p_reference, ''), notes = NULLIF(p_notes, ''), updated_at = now()
   WHERE id = p_payout_id;
  RETURN jsonb_build_object('status', 'approved');
END
$function$;
DROP FUNCTION private.approve_manual_payout_677(uuid,uuid,uuid,text,text);
COMMIT;
