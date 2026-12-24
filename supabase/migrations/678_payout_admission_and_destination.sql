-- M678: atomic verification-tier admission and exact automated payout destination.
-- Existing payout flags, verification limits and custody policies remain unchanged.
BEGIN;

DO $pin$
DECLARE current_hash text; installed boolean;
BEGIN
  SELECT encode(sha256(convert_to(prosrc,'UTF8')),'hex') INTO current_hash FROM pg_proc WHERE oid=to_regprocedure('private.approve_manual_payout_677(uuid,uuid,uuid,text,text)');
  installed:=current_hash='52ed1f9843d604760e9aa3fbb9ba2e7e906d5939022882e41448ea9a7787ffdb';
  IF current_hash IS DISTINCT FROM (CASE WHEN installed THEN '52ed1f9843d604760e9aa3fbb9ba2e7e906d5939022882e41448ea9a7787ffdb' ELSE '512f4f97f4ef353e2677e7644cf5ec156abc537a39918519f9bfc351ef352ee5' END) THEN RAISE EXCEPTION 'M678 unexpected predecessor: private.approve_manual_payout_677(uuid,uuid,uuid,text,text)'; END IF;
  SELECT encode(sha256(convert_to(prosrc,'UTF8')),'hex') INTO current_hash FROM pg_proc WHERE oid=to_regprocedure('public.claim_payout_for_transfer(uuid,text,uuid)');
  IF current_hash IS DISTINCT FROM (CASE WHEN installed THEN 'b896580cac396ac066c5e9f83862419ba59d0f1522ebbbc8cf2c5e827eee56c3' ELSE 'b782f3ad4c751f09751c8519cc2f500dd22a91d59767686072a379d8fe87803f' END) THEN RAISE EXCEPTION 'M678 unexpected predecessor: public.claim_payout_for_transfer(uuid,text,uuid)'; END IF;
  SELECT encode(sha256(convert_to(prosrc,'UTF8')),'hex') INTO current_hash FROM pg_proc WHERE oid=to_regprocedure('private.payout_verification_cap_678(uuid,uuid)');
  IF current_hash IS DISTINCT FROM (CASE WHEN installed THEN '6c0ed4c1b7d1328bb5fd66268c3a2f4659397ab6643c1b73d724282049fb0459' ELSE NULL END) THEN RAISE EXCEPTION 'M678 unexpected new identity: private.payout_verification_cap_678(uuid,uuid)'; END IF;
  SELECT encode(sha256(convert_to(prosrc,'UTF8')),'hex') INTO current_hash FROM pg_proc WHERE oid=to_regprocedure('private.payout_claim_snapshot_678(public.business_payouts,public.payout_accounts,public.businesses,public.countries)');
  IF current_hash IS DISTINCT FROM (CASE WHEN installed THEN '977c228171a0dfe803db78d284c22ea9883e3b613b13820d1f51ea15181fed8d' ELSE NULL END) THEN RAISE EXCEPTION 'M678 unexpected new identity: private.payout_claim_snapshot_678(public.business_payouts,public.payout_accounts,public.businesses,public.countries)'; END IF;
  SELECT encode(sha256(convert_to(prosrc,'UTF8')),'hex') INTO current_hash FROM pg_proc WHERE oid=to_regprocedure('private.payout_account_eligible_678(public.payout_accounts,uuid,text)');
  IF current_hash IS DISTINCT FROM (CASE WHEN installed THEN '6b354b872ae3194a3d1927e98fa1906797b7f61abe61e36b65b4abb786f54a24' ELSE NULL END) THEN RAISE EXCEPTION 'M678 unexpected new identity: private.payout_account_eligible_678(public.payout_accounts,uuid,text)'; END IF;
  SELECT encode(sha256(convert_to(prosrc,'UTF8')),'hex') INTO current_hash FROM pg_proc WHERE oid=to_regprocedure('private.claim_payout_for_transfer_678(uuid,text,uuid,uuid,numeric,text,text,text)');
  IF current_hash IS DISTINCT FROM (CASE WHEN installed THEN 'cc28acc58b6afdc26d506b201f1552feac1c9b914a9cac6531d7afa92605fda4' ELSE NULL END) THEN RAISE EXCEPTION 'M678 unexpected new identity: private.claim_payout_for_transfer_678(uuid,text,uuid,uuid,numeric,text,text,text)'; END IF;
  SELECT encode(sha256(convert_to(prosrc,'UTF8')),'hex') INTO current_hash FROM pg_proc WHERE oid=to_regprocedure('public.svc_claim_payout_for_transfer_exact(uuid,text,uuid,uuid,numeric,text,text,text)');
  IF current_hash IS DISTINCT FROM (CASE WHEN installed THEN '785d50efd3f10cafc32f09fe298bd895aed55b79e8c81e4e878b86836119331a' ELSE NULL END) THEN RAISE EXCEPTION 'M678 unexpected new identity: public.svc_claim_payout_for_transfer_exact(uuid,text,uuid,uuid,numeric,text,text,text)'; END IF;
  SELECT encode(sha256(convert_to(prosrc,'UTF8')),'hex') INTO current_hash FROM pg_proc WHERE oid=to_regprocedure('private.verify_payout_claim_snapshot_678(jsonb)');
  IF current_hash IS DISTINCT FROM (CASE WHEN installed THEN 'f6cc8b7b5815d099c46d26b30543f25ba44bba2efc4736e372d621d473430364' ELSE NULL END) THEN RAISE EXCEPTION 'M678 unexpected new identity: private.verify_payout_claim_snapshot_678(jsonb)'; END IF;
  SELECT encode(sha256(convert_to(prosrc,'UTF8')),'hex') INTO current_hash FROM pg_proc WHERE oid=to_regprocedure('public.svc_verify_payout_claim_snapshot(jsonb)');
  IF current_hash IS DISTINCT FROM (CASE WHEN installed THEN 'ea965c45338b77bb476ff9c4ac68d06d55d9f267b89ed03f6f2795e96bc21174' ELSE NULL END) THEN RAISE EXCEPTION 'M678 unexpected new identity: public.svc_verify_payout_claim_snapshot(jsonb)'; END IF;
END $pin$;

-- One decisive cap calculation, called only after the existing per-shop accounting lock.
CREATE OR REPLACE FUNCTION private.payout_verification_cap_678(p_business_id uuid,p_payout_id uuid)
RETURNS text LANGUAGE plpgsql SECURITY DEFINER SET search_path='' AS $function$
DECLARE b public.businesses%ROWTYPE; p public.business_payouts%ROWTYPE;
  c public.countries%ROWTYPE; v_limit numeric; v_requested numeric; v_used numeric:=0; h record; v_minor numeric; v_month_start timestamptz;
BEGIN
  SELECT * INTO b FROM public.businesses WHERE id=p_business_id FOR SHARE;
  IF NOT FOUND OR b.verification_level IS NULL OR b.verification_level NOT IN ('basic','standard','full') THEN RETURN 'business_unverified'; END IF;
  SELECT * INTO p FROM public.business_payouts WHERE id=p_payout_id AND business_id=p_business_id FOR SHARE;
  IF NOT FOUND OR p.net_amount IS NULL OR p.net_amount::text IN ('NaN','Infinity','-Infinity') OR p.net_amount<0 THEN RETURN 'verification_amount_invalid'; END IF;
  v_requested:=round(p.net_amount*100);
  IF v_requested>9007199254740991 THEN RETURN 'verification_amount_invalid'; END IF;
  SELECT * INTO c FROM public.countries WHERE code=b.country_code AND is_active IS TRUE FOR SHARE;
  IF NOT FOUND OR c.currency_code IS NULL OR c.currency_code !~ '^[A-Z]{3}$'
     OR jsonb_typeof(c.verification_tiers->(b.verification_level::text)->'limit') IS DISTINCT FROM 'number' THEN RETURN 'verification_limit_unavailable'; END IF;
  v_limit:=(c.verification_tiers->(b.verification_level::text)->>'limit')::numeric;
  IF v_limit<0 OR round(v_limit*100)>9007199254740991 THEN RETURN 'verification_limit_unavailable'; END IF;
  IF v_limit=0 THEN RETURN 'verification_limit_exceeded'; END IF;
  -- Existing unlimited major-unit sentinel, before the finite currency/usage checks.
  IF v_limit>=999999999 THEN RETURN 'ok'; END IF;
  IF p.currency IS DISTINCT FROM c.currency_code THEN RETURN 'verification_currency_reconciliation'; END IF;
  v_limit:=round(v_limit*100);
  v_month_start:=date_trunc('month',clock_timestamp() AT TIME ZONE 'UTC') AT TIME ZONE 'UTC';
  FOR h IN SELECT net_amount,currency FROM public.business_payouts
    WHERE business_id=p_business_id AND id<>p_payout_id AND status IN ('approved','processing','paid')
      AND created_at >= v_month_start
  LOOP
    IF h.currency IS DISTINCT FROM c.currency_code OR h.net_amount IS NULL OR h.net_amount::text IN ('NaN','Infinity','-Infinity') OR h.net_amount<0 THEN RETURN 'verification_currency_reconciliation'; END IF;
    v_minor:=round(h.net_amount*100);
    IF v_minor>9007199254740991 OR v_used+v_minor>9007199254740991 THEN RETURN 'verification_amount_invalid'; END IF;
    v_used:=v_used+v_minor;
  END LOOP;
  IF v_used+v_requested>v_limit THEN RETURN 'verification_limit_exceeded'; END IF;
  RETURN 'ok';
END
$function$;

-- Internal-only snapshot. Both claim and the last provider-bound proof use the same exact fields.
CREATE OR REPLACE FUNCTION private.payout_claim_snapshot_678(p public.business_payouts,a public.payout_accounts,b public.businesses,c public.countries)
RETURNS jsonb LANGUAGE sql IMMUTABLE SET search_path='' AS $function$
  SELECT jsonb_build_object('payout_id',p.id,'business_id',p.business_id,'account_id',a.id,
    'claim_token',p.claim_token,'provider_key',p.provider_idempotency_key,'net_amount',p.net_amount,
    'amount_minor',round(p.net_amount*100),'currency',p.currency,'transfer_method',p.transfer_method,
    'country_code',b.country_code,'country_currency',c.currency_code,'country_gateway',c.payment_gateway,'account_gateway',a.gateway,
    'verification_level',b.verification_level,'verification_limit_major',c.verification_tiers->(b.verification_level::text)->'limit',
    'verified_at_epoch',extract(epoch from a.verified_at)::text,'bank_code',CASE WHEN p.transfer_method='paystack_transfer' THEN a.bank_code END,
    'account_number',CASE WHEN p.transfer_method='paystack_transfer' THEN a.account_number END,
    'account_name',CASE WHEN p.transfer_method='paystack_transfer' THEN a.account_name END,
    'stripe_account_id',CASE WHEN p.transfer_method='stripe_transfer' THEN a.stripe_account_id END)
$function$;

CREATE OR REPLACE FUNCTION private.payout_account_eligible_678(a public.payout_accounts,p_business uuid,p_method text)
RETURNS boolean LANGUAGE sql IMMUTABLE SET search_path='' AS $function$
  SELECT COALESCE(a.business_id=p_business AND a.is_active IS TRUE AND a.verified_at IS NOT NULL AND
    ((p_method='paystack_transfer' AND a.gateway='paystack' AND nullif(btrim(a.bank_code),'') IS NOT NULL
      AND nullif(btrim(a.account_number),'') IS NOT NULL AND nullif(btrim(a.account_name),'') IS NOT NULL)
     OR (p_method='stripe_transfer' AND a.gateway='stripe' AND nullif(btrim(a.stripe_account_id),'') IS NOT NULL)),false)
$function$;

CREATE OR REPLACE FUNCTION private.claim_payout_for_transfer_678(
  p_payout_id uuid,p_transfer_method text,p_approved_by uuid,p_expected_account_id uuid,p_expected_amount numeric,p_expected_currency text,p_expected_country text,p_expected_gateway text
) RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path='' AS $function$
DECLARE p public.business_payouts%ROWTYPE; b public.businesses%ROWTYPE; a public.payout_accounts%ROWTYPE; c public.countries%ROWTYPE;
  v_business uuid; v_account uuid; v_candidates integer; v_token uuid; v_key text; v_check text;
BEGIN
  IF p_transfer_method IS NULL OR p_transfer_method NOT IN ('paystack_transfer','stripe_transfer') THEN
    RAISE EXCEPTION 'Unsupported transfer method' USING ERRCODE='invalid_parameter_value';
  END IF;
  SELECT business_id INTO v_business FROM public.business_payouts WHERE id=p_payout_id;
  IF NOT FOUND THEN RETURN NULL; END IF;
  PERFORM accounting_private.accounting_business_lock(v_business);
  SELECT * INTO b FROM public.businesses WHERE id=v_business FOR SHARE;
  IF NOT FOUND OR b.verification_level IS NULL OR b.verification_level NOT IN ('basic','standard','full') THEN RETURN NULL; END IF;
  SELECT * INTO p FROM public.business_payouts WHERE id=p_payout_id AND business_id=v_business FOR UPDATE;
  IF NOT FOUND OR p.status NOT IN ('pending','approved','held') OR p.transfer_method='manual_bank' OR nullif(p.gateway_transfer_code,'') IS NOT NULL THEN RETURN NULL; END IF;
  -- As before, canonical owed/refund authority can stop a payout. Accounting hold is enforced by the existing guard.
  v_check:=private.check_payout_owed_now(p_payout_id);
  IF v_check NOT IN ('ok','hold') THEN RETURN NULL; END IF;
  v_account:=COALESCE(p_expected_account_id,p.payout_account_id);
  IF v_account IS NULL OR (p.payout_account_id IS NOT NULL AND p.payout_account_id IS DISTINCT FROM v_account) THEN RETURN NULL; END IF;
  IF p_expected_account_id IS NOT NULL AND (p.net_amount IS DISTINCT FROM p_expected_amount OR p.currency IS DISTINCT FROM p_expected_currency) THEN RETURN NULL; END IF;
  IF p_expected_country IS NOT NULL AND b.country_code IS DISTINCT FROM p_expected_country THEN RETURN NULL; END IF;
  SELECT * INTO a FROM public.payout_accounts WHERE id=v_account AND business_id=v_business FOR SHARE;
  IF NOT FOUND OR NOT private.payout_account_eligible_678(a,v_business,p_transfer_method) THEN RETURN NULL; END IF;
  IF p.payout_account_id IS NULL THEN
    SELECT count(*) INTO v_candidates FROM (SELECT id FROM public.payout_accounts WHERE business_id=v_business AND is_active IS TRUE AND verified_at IS NOT NULL ORDER BY id FOR SHARE) candidates;
    IF v_candidates<>1 THEN RETURN NULL; END IF;
  END IF;
  SELECT * INTO c FROM public.countries WHERE code=b.country_code AND is_active IS TRUE FOR SHARE;
  IF NOT FOUND OR (p_expected_gateway IS NOT NULL AND (c.payment_gateway IS DISTINCT FROM p_expected_gateway OR c.currency_code IS DISTINCT FROM p.currency)) THEN RETURN NULL; END IF;
  IF private.payout_verification_cap_678(v_business,p_payout_id) IS DISTINCT FROM 'ok' THEN RETURN NULL; END IF;
  v_token:=gen_random_uuid(); v_key:='payout_'||p_payout_id::text;
  UPDATE public.business_payouts SET status='processing',claim_token=v_token,provider_idempotency_key=v_key,
    processing_started_at=now(),transfer_method=p_transfer_method,approved_by=COALESCE(p_approved_by,approved_by),
    approved_at=COALESCE(approved_at,now()),updated_at=now(),payout_account_id=v_account
    WHERE id=p_payout_id AND business_id=v_business AND status IN ('pending','approved','held')
      AND (transfer_method IS NULL OR transfer_method IS DISTINCT FROM 'manual_bank')
      AND payout_account_id IS NOT DISTINCT FROM p.payout_account_id
    RETURNING * INTO p;
  IF NOT FOUND THEN RETURN NULL; END IF;
  RETURN private.payout_claim_snapshot_678(p,a,b,c);
END
$function$;

-- Keep the old return shape and zero-row refusal, while requiring the exact linked current account and cap.
CREATE OR REPLACE FUNCTION public.claim_payout_for_transfer(p_payout_id uuid,p_transfer_method text,p_approved_by uuid DEFAULT NULL::uuid)
RETURNS TABLE(claimed_id uuid,claimed_token uuid,idempotency_key text)
LANGUAGE sql SECURITY DEFINER SET search_path TO 'public','extensions' AS $function$
  SELECT (r->>'payout_id')::uuid,(r->>'claim_token')::uuid,r->>'provider_key'
    FROM (SELECT private.claim_payout_for_transfer_678(p_payout_id,p_transfer_method,p_approved_by,NULL,NULL,NULL,NULL,NULL) AS r OFFSET 0) x
    WHERE r IS NOT NULL
$function$;

CREATE OR REPLACE FUNCTION public.svc_claim_payout_for_transfer_exact(p_payout_id uuid,p_transfer_method text,p_approved_by uuid,p_expected_account_id uuid,p_expected_amount numeric,p_expected_currency text,p_expected_country text,p_expected_gateway text)
RETURNS jsonb LANGUAGE plpgsql SECURITY INVOKER SET search_path TO 'public','pg_temp' AS $function$
BEGIN
  IF p_expected_account_id IS NULL OR p_expected_amount IS NULL OR p_expected_currency IS NULL THEN RETURN NULL; END IF;
  RETURN private.claim_payout_for_transfer_678(p_payout_id,p_transfer_method,p_approved_by,p_expected_account_id,p_expected_amount,p_expected_currency,p_expected_country,p_expected_gateway);
END
$function$;

CREATE OR REPLACE FUNCTION private.verify_payout_claim_snapshot_678(p_snapshot jsonb)
RETURNS boolean LANGUAGE plpgsql SECURITY DEFINER SET search_path='' AS $function$
DECLARE p public.business_payouts%ROWTYPE; b public.businesses%ROWTYPE; a public.payout_accounts%ROWTYPE; c public.countries%ROWTYPE;
  v_business uuid; v_payout uuid; v_account uuid; v_token uuid;
BEGIN
  IF jsonb_typeof(p_snapshot) IS DISTINCT FROM 'object' THEN RETURN false; END IF;
  BEGIN
    v_business:=(p_snapshot->>'business_id')::uuid; v_payout:=(p_snapshot->>'payout_id')::uuid;
    v_account:=(p_snapshot->>'account_id')::uuid; v_token:=(p_snapshot->>'claim_token')::uuid;
  EXCEPTION WHEN invalid_text_representation THEN RETURN false; END;
  IF v_business IS NULL OR v_payout IS NULL OR v_account IS NULL OR v_token IS NULL THEN RETURN false; END IF;
  PERFORM accounting_private.accounting_business_lock(v_business);
  SELECT * INTO b FROM public.businesses WHERE id=v_business FOR SHARE;
  IF NOT FOUND OR b.verification_level IS NULL OR b.verification_level NOT IN ('basic','standard','full') THEN RETURN false; END IF;
  SELECT * INTO p FROM public.business_payouts WHERE id=v_payout AND business_id=v_business FOR UPDATE;
  IF NOT FOUND OR p.status<>'processing' OR p.claim_token IS DISTINCT FROM v_token OR p.payout_account_id IS DISTINCT FROM v_account
    OR p.provider_idempotency_key IS DISTINCT FROM 'payout_'||v_payout::text OR nullif(p.gateway_transfer_code,'') IS NOT NULL THEN RETURN false; END IF;
  IF EXISTS(SELECT 1 FROM public.merchant_accounting_holds WHERE business_id=v_business AND active) THEN RETURN false; END IF;
  SELECT * INTO a FROM public.payout_accounts WHERE id=v_account AND business_id=v_business FOR SHARE;
  IF NOT FOUND OR NOT private.payout_account_eligible_678(a,v_business,p.transfer_method) THEN RETURN false; END IF;
  SELECT * INTO c FROM public.countries WHERE code=b.country_code AND is_active IS TRUE FOR SHARE;
  IF NOT FOUND THEN RETURN false; END IF;
  RETURN private.payout_claim_snapshot_678(p,a,b,c)=p_snapshot;
END
$function$;

CREATE OR REPLACE FUNCTION public.svc_verify_payout_claim_snapshot(p_snapshot jsonb)
RETURNS boolean LANGUAGE sql SECURITY INVOKER SET search_path TO 'public','pg_temp' AS $function$
  SELECT private.verify_payout_claim_snapshot_678(p_snapshot)
$function$;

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

  -- M678: both admission paths use the same current locked cap.
  v_check:=private.payout_verification_cap_678(v_business,p_payout_id);
  IF v_check IS DISTINCT FROM 'ok' THEN RETURN jsonb_build_object('status','refused','reason',v_check); END IF;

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

REVOKE ALL ON FUNCTION private.payout_verification_cap_678(uuid,uuid),
  private.payout_claim_snapshot_678(public.business_payouts,public.payout_accounts,public.businesses,public.countries),
  private.payout_account_eligible_678(public.payout_accounts,uuid,text),
  private.claim_payout_for_transfer_678(uuid,text,uuid,uuid,numeric,text,text,text),
  public.svc_claim_payout_for_transfer_exact(uuid,text,uuid,uuid,numeric,text,text,text),
  private.verify_payout_claim_snapshot_678(jsonb),
  public.svc_verify_payout_claim_snapshot(jsonb),
  private.approve_manual_payout_677(uuid,uuid,uuid,text,text),
  public.claim_payout_for_transfer(uuid,text,uuid) FROM PUBLIC,anon,authenticated;
REVOKE ALL ON FUNCTION private.payout_verification_cap_678(uuid,uuid),
  private.payout_claim_snapshot_678(public.business_payouts,public.payout_accounts,public.businesses,public.countries),
  private.payout_account_eligible_678(public.payout_accounts,uuid,text) FROM service_role;
GRANT EXECUTE ON FUNCTION private.claim_payout_for_transfer_678(uuid,text,uuid,uuid,numeric,text,text,text),
  public.svc_claim_payout_for_transfer_exact(uuid,text,uuid,uuid,numeric,text,text,text),
  private.verify_payout_claim_snapshot_678(jsonb),
  public.svc_verify_payout_claim_snapshot(jsonb),
  private.approve_manual_payout_677(uuid,uuid,uuid,text,text),
  public.claim_payout_for_transfer(uuid,text,uuid) TO service_role;

DO $verify$
DECLARE sig text;
BEGIN
  FOREACH sig IN ARRAY ARRAY['private.claim_payout_for_transfer_678(uuid,text,uuid,uuid,numeric,text,text,text)','public.svc_claim_payout_for_transfer_exact(uuid,text,uuid,uuid,numeric,text,text,text)','private.verify_payout_claim_snapshot_678(jsonb)','public.svc_verify_payout_claim_snapshot(jsonb)','private.approve_manual_payout_677(uuid,uuid,uuid,text,text)','public.claim_payout_for_transfer(uuid,text,uuid)'] LOOP
    IF NOT has_function_privilege('service_role',sig,'EXECUTE') OR has_function_privilege('anon',sig,'EXECUTE') OR has_function_privilege('authenticated',sig,'EXECUTE') THEN RAISE EXCEPTION 'M678 wrong grants: %',sig; END IF;
  END LOOP;
  FOREACH sig IN ARRAY ARRAY['private.payout_verification_cap_678(uuid,uuid)','private.payout_claim_snapshot_678(public.business_payouts,public.payout_accounts,public.businesses,public.countries)','private.payout_account_eligible_678(public.payout_accounts,uuid,text)'] LOOP
    IF has_function_privilege('service_role',sig,'EXECUTE') OR has_function_privilege('anon',sig,'EXECUTE') OR has_function_privilege('authenticated',sig,'EXECUTE') THEN RAISE EXCEPTION 'M678 internal helper grant: %',sig; END IF;
  END LOOP;
END $verify$;
COMMIT;
