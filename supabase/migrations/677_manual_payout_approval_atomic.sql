-- M677: atomic exact-account manual approval and accounting audit.
-- Existing automated claims, settlement confirmation, payout figures and refund authority remain unchanged.
BEGIN;

DO $pin$
DECLARE v_body text; v_existing text;
BEGIN
  SELECT pg_catalog.encode(pg_catalog.sha256(pg_catalog.convert_to(prosrc,'UTF8')),'hex') INTO v_body
    FROM pg_catalog.pg_proc WHERE oid='private.approve_manual_payout(uuid,uuid,text,text)'::regprocedure;
  IF v_body NOT IN ('4d9fa03403c6b11d5a1b65904f21363f2ccc133097a7e026759783dbd66badba','ded277912fd494ba2af7a9355191bd5cce9d79fad70e03769b2083c26e95173d') OR v_body IS NULL THEN
    RAISE EXCEPTION 'M677 unexpected manual approval predecessor';
  END IF;
  SELECT pg_catalog.encode(pg_catalog.sha256(pg_catalog.convert_to(prosrc,'UTF8')),'hex') INTO v_existing
    FROM pg_catalog.pg_proc WHERE oid='public.svc_approve_manual_payout(uuid,uuid,text,text)'::regprocedure;
  IF v_existing IS DISTINCT FROM 'ac1eaaa47ee11f537ec2850ec2a7e585aa641225a235e583f8babf3ffb342fae' THEN
    RAISE EXCEPTION 'M677 unexpected approval wrapper';
  END IF;
  IF v_body='ded277912fd494ba2af7a9355191bd5cce9d79fad70e03769b2083c26e95173d' THEN
    SELECT pg_catalog.encode(pg_catalog.sha256(pg_catalog.convert_to(prosrc,'UTF8')),'hex') INTO v_existing
      FROM pg_catalog.pg_proc WHERE oid=to_regprocedure('private.approve_manual_payout_677(uuid,uuid,uuid,text,text)');
    IF v_existing IS DISTINCT FROM '512f4f97f4ef353e2677e7644cf5ec156abc537a39918519f9bfc351ef352ee5' THEN RAISE EXCEPTION 'M677 unexpected current implementation'; END IF;
    SELECT pg_catalog.encode(pg_catalog.sha256(pg_catalog.convert_to(prosrc,'UTF8')),'hex') INTO v_existing
      FROM pg_catalog.pg_proc WHERE oid=to_regprocedure('public.svc_approve_manual_payout_exact(uuid,uuid,uuid,text,text)');
    IF v_existing IS DISTINCT FROM '65b3c821428b44b7453a38a12d9a2c2c7d9641ca78afdf7af13255ac763f6c2a' THEN RAISE EXCEPTION 'M677 unexpected current exact wrapper'; END IF;
  ELSIF to_regprocedure('private.approve_manual_payout_677(uuid,uuid,uuid,text,text)') IS NOT NULL
     OR to_regprocedure('public.svc_approve_manual_payout_exact(uuid,uuid,uuid,text,text)') IS NOT NULL THEN
    RAISE EXCEPTION 'M677 unexpected existing objects';
  END IF;
END $pin$;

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

CREATE OR REPLACE FUNCTION private.approve_manual_payout(p_payout_id uuid, p_admin_id uuid, p_reference text DEFAULT NULL, p_notes text DEFAULT NULL)
 RETURNS jsonb LANGUAGE sql SECURITY DEFINER SET search_path TO ''
AS $function$
  SELECT private.approve_manual_payout_677(p_payout_id,p_admin_id,NULL,p_reference,p_notes)
$function$;

CREATE OR REPLACE FUNCTION public.svc_approve_manual_payout_exact(
  p_payout_id uuid, p_admin_id uuid, p_expected_account_id uuid, p_reference text DEFAULT NULL, p_notes text DEFAULT NULL
) RETURNS jsonb LANGUAGE sql SECURITY INVOKER SET search_path TO 'public', 'pg_temp' AS $function$
  SELECT CASE WHEN p_expected_account_id IS NULL THEN jsonb_build_object('status','refused','reason','account_unavailable')
    ELSE private.approve_manual_payout_677(p_payout_id,p_admin_id,p_expected_account_id,p_reference,p_notes) END
$function$;

REVOKE ALL ON FUNCTION private.approve_manual_payout_677(uuid,uuid,uuid,text,text),private.approve_manual_payout(uuid,uuid,text,text),public.svc_approve_manual_payout_exact(uuid,uuid,uuid,text,text) FROM PUBLIC,anon,authenticated,service_role;
GRANT EXECUTE ON FUNCTION private.approve_manual_payout_677(uuid,uuid,uuid,text,text),private.approve_manual_payout(uuid,uuid,text,text),public.svc_approve_manual_payout_exact(uuid,uuid,uuid,text,text) TO service_role;

DO $verify$
DECLARE sig text;
BEGIN
  FOREACH sig IN ARRAY ARRAY['private.approve_manual_payout_677(uuid,uuid,uuid,text,text)','private.approve_manual_payout(uuid,uuid,text,text)','public.svc_approve_manual_payout(uuid,uuid,text,text)','public.svc_approve_manual_payout_exact(uuid,uuid,uuid,text,text)'] LOOP
    IF has_function_privilege('anon',sig,'EXECUTE') OR has_function_privilege('authenticated',sig,'EXECUTE')
       OR NOT has_function_privilege('service_role',sig,'EXECUTE') THEN RAISE EXCEPTION 'M677 incorrect approval grants: %',sig; END IF;
  END LOOP;
END $verify$;
COMMIT;
