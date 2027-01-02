-- 726: Class deposit / pay at booking, per spot (#1792 r5, Owner-approved 2027-01-01; CTO C1 = A)
--
-- 1. create_class_atomic gains p_deposit_amount integer DEFAULT 0 (r5 S2). The 11-argument M325
--    function is dropped and the 12-argument one created in this same transaction, so there is one
--    function and no PostgREST overload. A call without the argument still resolves (DEFAULT 0), so
--    the app before this change keeps working. NULL means 0. A deposit below 0 or above the price
--    returns {success:false, reason:'invalid_deposit'} (new classes are fixed price). The deposit is
--    written in this function's own services INSERT; create_class_recurrence_atomic is unchanged.
--    The drop discards the ACL, so every attribute is restated: SECURITY DEFINER, SET search_path =
--    public (as M325; hardening is #1801), OWNER postgres, EXECUTE revoked from PUBLIC, anon and
--    authenticated, granted to service_role. Business ownership stays with the create route's
--    requireCapability guard, as today.
-- 2. private.scheduling_604_quote (final M531) is rewritten with CREATE OR REPLACE: same signature
--    and defaults (p_require_tax_confirmation boolean DEFAULT true), SECURITY DEFINER and
--    search_path 'public', 'extensions' repeated (DB-002), so owner and grants carry over. The one
--    change (r5 S7): for a class (services.is_class = true) the deposit due is deposit x spots,
--    capped at (price - discount) x spots for a fixed price, uncapped when the price varies.
--    Appointments, a null is_class and every other branch (source 'public', 'free', package, manual,
--    per guest, prepay, tax) are as M531. expected.deposit stays the stored per-spot deposit, so the
--    terms check is unchanged.
-- Self-checks both functions at the end. Rollback: app first, then
-- docs/ops/726-class-deposit-per-spot-rollback.sql.

BEGIN;

DROP FUNCTION public.create_class_atomic(uuid, text, integer, integer, integer, text, time, uuid, uuid, integer, text);

CREATE FUNCTION public.create_class_atomic(
  p_business_id uuid, p_name text,
  p_price integer DEFAULT 0, p_duration_minutes integer DEFAULT 60,
  p_max_capacity integer DEFAULT 10,
  p_weekday text DEFAULT NULL, p_start_time time DEFAULT NULL,
  p_staff_id uuid DEFAULT NULL, p_location_id uuid DEFAULT NULL,
  p_capacity_override integer DEFAULT NULL, p_description text DEFAULT NULL,
  p_deposit_amount integer DEFAULT 0
) RETURNS jsonb
LANGUAGE plpgsql SECURITY DEFINER SET search_path = public AS $$
DECLARE v_service_id uuid; v_rule_result jsonb; v_deposit integer := COALESCE(p_deposit_amount, 0);
BEGIN
  IF p_duration_minutes IS NOT NULL AND p_duration_minutes < 1 THEN RETURN jsonb_build_object('success', false, 'reason', 'invalid_duration'); END IF;
  IF p_max_capacity IS NOT NULL AND p_max_capacity < 1 THEN RETURN jsonb_build_object('success', false, 'reason', 'invalid_capacity'); END IF;
  -- #1792: deposit per spot on a fixed-price class (the Services rule: 0 <= deposit <= price)
  IF v_deposit < 0 OR v_deposit > COALESCE(p_price, 0) THEN RETURN jsonb_build_object('success', false, 'reason', 'invalid_deposit'); END IF;
  IF p_staff_id IS NOT NULL AND NOT EXISTS (SELECT 1 FROM business_staff WHERE id = p_staff_id AND business_id = p_business_id AND is_active = true) THEN RETURN jsonb_build_object('success', false, 'reason', 'invalid_staff'); END IF;
  IF p_location_id IS NOT NULL AND NOT EXISTS (SELECT 1 FROM business_locations WHERE id = p_location_id AND business_id = p_business_id AND is_active = true) THEN RETURN jsonb_build_object('success', false, 'reason', 'invalid_location'); END IF;
  INSERT INTO services (business_id, name, description, price, duration_minutes, max_capacity, is_class, is_active, deposit_amount)
  VALUES (p_business_id, p_name, p_description, p_price, p_duration_minutes, p_max_capacity, true, true, v_deposit) RETURNING id INTO v_service_id;
  IF p_weekday IS NOT NULL AND p_start_time IS NOT NULL THEN
    SELECT create_class_recurrence_atomic(p_business_id, v_service_id, p_weekday, p_start_time, p_staff_id, p_location_id, p_capacity_override) INTO v_rule_result;
    IF NOT (v_rule_result->>'success')::boolean THEN RAISE EXCEPTION 'Recurrence creation failed: %', v_rule_result->>'reason'; END IF;
  END IF;
  RETURN jsonb_build_object('success', true, 'service_id', v_service_id,
    'rule_id', CASE WHEN v_rule_result IS NOT NULL THEN v_rule_result->>'rule_id' END,
    'sessions_generated', COALESCE((v_rule_result->>'sessions_generated')::int, 0));
END;
$$;

ALTER FUNCTION public.create_class_atomic(uuid, text, integer, integer, integer, text, time, uuid, uuid, integer, text, integer) OWNER TO postgres;
REVOKE ALL ON FUNCTION public.create_class_atomic(uuid, text, integer, integer, integer, text, time, uuid, uuid, integer, text, integer) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.create_class_atomic(uuid, text, integer, integer, integer, text, time, uuid, uuid, integer, text, integer) TO service_role;

CREATE OR REPLACE FUNCTION private.scheduling_604_quote(p_business uuid, p_service uuid, p_appointment uuid, p_party integer, p_addons jsonb, p_promo uuid, p_expected jsonb, p_require_tax_confirmation boolean DEFAULT true)
 RETURNS jsonb
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public', 'extensions'
AS $function$
DECLARE
  b record; item jsonb; addon record; promo record; selected jsonb;
  unit_price numeric; unit_deposit numeric; discount numeric := 0;
  addon_total numeric := 0; total numeric; due numeric; reserved bigint;
  mode text; prepay boolean; item_id uuid := COALESCE(p_service,p_appointment);
  raw_price numeric; raw_deposit numeric; variable boolean; bot_claim boolean;
  tax_context jsonb; tax_snapshot jsonb; tax_lines jsonb:='[]'; tax_addons jsonb:='[]';
  base_total numeric; effective_due numeric; tax_skipped boolean;
BEGIN
  IF p_party IS NULL OR p_party < 1 OR p_party > 50 THEN RAISE EXCEPTION 'invalid_party_size'; END IF;
  IF p_service IS NOT NULL AND p_appointment IS NOT NULL THEN RAISE EXCEPTION 'invalid_booking_item'; END IF;
  SELECT * INTO b FROM public.businesses WHERE id=p_business FOR SHARE;
  IF NOT FOUND OR b.status::text <> 'active' THEN RAISE EXCEPTION 'business_unavailable'; END IF;
  tax_context:=private.merchant_tax_context_980(p_business);
  IF p_service IS NOT NULL THEN
    SELECT to_jsonb(s) INTO item FROM public.services s WHERE s.id=p_service AND s.business_id=p_business FOR SHARE;
  ELSIF p_appointment IS NOT NULL THEN
    SELECT to_jsonb(a) INTO item FROM public.appointments a WHERE a.id=p_appointment AND a.business_id=p_business FOR SHARE;
  ELSE
    item := jsonb_build_object('price',0,'deposit_amount',0,'is_active',true,'max_capacity',1);
  END IF;
  IF item IS NULL OR (item->>'is_active')::boolean IS NOT TRUE OR item->>'deleted_at' IS NOT NULL THEN
    RAISE EXCEPTION 'item_unavailable';
  END IF;
  -- appointments.price/deposit_amount are numeric: accept whole amounts such as 1500.00.
  raw_price := COALESCE((item->>'price')::numeric,0);
  raw_deposit := COALESCE((item->>'deposit_amount')::numeric,0);
  IF raw_price<>trunc(raw_price) OR raw_deposit<>trunc(raw_deposit)
     OR raw_price>2147483647 OR raw_deposit>2147483647 THEN RAISE EXCEPTION 'invalid_item_terms'; END IF;
  unit_price := raw_price::numeric;
  unit_deposit := raw_deposit::numeric;
  variable := COALESCE((item->>'price_is_variable')::boolean,false);
  -- Set only by create_booking from the bot session's confirmation claim; callers cannot set it.
  bot_claim := p_expected->>'bot_claim' = 'true';
  -- "Price varies" items (Owner decision 2026-11-05, option A):
  --  * WhatsApp bookings carry a confirmed session claim; the confirmed amount is
  --    used, never below the stored starting price.
  --  * Public page and dashboard bookings have no claim and book at the stored
  --    starting price, as before M518. The terms check below then requires the
  --    caller's expected price to equal that stored price.
  IF variable AND bot_claim THEN
    IF (p_expected->>'price')::numeric IS NULL OR (p_expected->>'price')::numeric<unit_price THEN
       RAISE EXCEPTION 'verified_quote_required';
    END IF;
    unit_price := (p_expected->>'price')::numeric;
  END IF;
  IF unit_price < 0 OR unit_deposit < 0 THEN RAISE EXCEPTION 'invalid_item_terms'; END IF;
  IF p_expected IS NULL OR jsonb_typeof(p_expected) <> 'object'
     OR p_expected->>'price' IS NULL OR p_expected->>'deposit' IS NULL
     OR (p_expected->>'price')::numeric IS DISTINCT FROM unit_price
     OR (p_expected->>'deposit')::numeric IS DISTINCT FROM unit_deposit
     OR p_expected->>'country' IS DISTINCT FROM b.country_code THEN
    RAISE EXCEPTION 'terms_changed';
  END IF;
  IF jsonb_typeof(COALESCE(p_addons,'[]')) <> 'array' THEN RAISE EXCEPTION 'invalid_addons'; END IF;
  IF (SELECT count(*) FROM jsonb_array_elements(COALESCE(p_addons,'[]'))) <>
     (SELECT count(DISTINCT x->>'id') FROM jsonb_array_elements(COALESCE(p_addons,'[]')) x) THEN
    RAISE EXCEPTION 'duplicate_addon';
  END IF;
  -- Stable ordering prevents cross-booking addon lock inversion.
  FOR selected IN SELECT x FROM jsonb_array_elements(COALESCE(p_addons,'[]')) x ORDER BY x->>'id' LOOP
    SELECT * INTO addon FROM public.service_addons
      WHERE id=(selected->>'id')::uuid AND business_id=p_business FOR SHARE;
    IF NOT FOUND OR addon.is_active IS NOT TRUE
       OR (addon.service_id IS NOT NULL AND addon.service_id IS DISTINCT FROM p_service)
       OR addon.price < 0 OR (selected->>'price')::numeric IS DISTINCT FROM addon.price THEN
      RAISE EXCEPTION 'addon_terms_changed';
    END IF;
    addon_total := addon_total + addon.price;
    IF (tax_context->>'enabled')::boolean THEN
      tax_addons:=tax_addons||jsonb_build_array(jsonb_build_object('id','addon:'||addon.id,'description',addon.name,
        'quantity',1,'unitAmount',private.tax_minor_980(addon.price),'tax',private.tax_override_980(item),'discountEligible',false));
    END IF;
  END LOOP;
  -- Required add-ons are offered and chosen only in the WhatsApp flow. The public
  -- page and dashboard never collected them, and keep booking such services as before.
  IF bot_claim AND EXISTS (SELECT 1 FROM public.service_addons a WHERE a.business_id=p_business AND a.is_active
      AND a.is_required AND (a.service_id IS NULL OR a.service_id=p_service)
      AND NOT EXISTS (SELECT 1 FROM jsonb_array_elements(COALESCE(p_addons,'[]')) x WHERE x->>'id'=a.id::text)) THEN
    RAISE EXCEPTION 'required_addon_missing';
  END IF;
  IF p_promo IS NOT NULL THEN
    SELECT * INTO promo FROM public.promo_codes WHERE id=p_promo FOR UPDATE;
    IF NOT FOUND OR promo.business_id IS DISTINCT FROM p_business OR promo.is_active IS NOT TRUE
      OR (promo.valid_from IS NOT NULL AND now()<promo.valid_from)
      OR (promo.valid_until IS NOT NULL AND now()>=promo.valid_until)
      OR (COALESCE(cardinality(promo.applicable_flow_types),0)>0 AND NOT 'scheduling'=ANY(promo.applicable_flow_types))
      OR (COALESCE(cardinality(promo.applicable_services),0)>0 AND (item_id IS NULL OR NOT item_id=ANY(promo.applicable_services)))
      OR COALESCE(promo.min_order_amount,0)>unit_price THEN RAISE EXCEPTION 'promo_unavailable'; END IF;
    SELECT count(*) INTO reserved FROM public.promo_reservations WHERE promo_code_id=p_promo AND state='reserved';
    IF promo.max_uses IS NOT NULL AND COALESCE(promo.current_uses,0)+reserved >= promo.max_uses THEN
      RAISE EXCEPTION 'promo_exhausted';
    END IF;
    IF promo.discount_type='percentage' AND promo.discount_value>0 AND promo.discount_value<=100 THEN
      discount := LEAST(unit_price,round(unit_price::numeric*promo.discount_value/100)::numeric);
    ELSIF promo.discount_type='fixed' AND promo.discount_value>0 THEN
      discount := LEAST(unit_price,round(promo.discount_value)::numeric);
    ELSE RAISE EXCEPTION 'invalid_promo'; END IF;
  END IF;
  IF (p_expected->>'discount')::numeric IS DISTINCT FROM discount THEN RAISE EXCEPTION 'terms_changed'; END IF;
  -- Existing fixed discount applies to each participant's service, never addons.
  total := (unit_price::numeric-discount)*p_party + addon_total;
  mode := COALESCE(b.metadata->>'prepay_mode','auto');
  prepay := mode='full' OR (mode='auto' AND b.category::text=ANY(ARRAY[
    'barber','spa','salon','tattoo','gym','clinic','dental','veterinary','consultant',
    'tutor','photographer','car_wash','laundry','coworking']));
  IF p_expected->>'source'='public' THEN due:=COALESCE(NULLIF(unit_deposit,0),unit_price)::numeric*p_party;
  ELSIF mode='free' THEN due:=0;
  -- Fixed price: deposit capped at the discounted service value, add-ons excluded
  -- (resolveRuntimeDeposit, #376). "Price varies": the configured deposit, uncapped.
  -- #1792 (M726): a class deposit is per spot (Owner Q2): deposit x spots, capped at the discounted
  -- service value for a fixed price and uncapped when the price varies. Every other item unchanged.
  ELSIF unit_deposit>0 AND item->>'is_class'='true' THEN due:=CASE WHEN variable THEN unit_deposit*p_party
    ELSE LEAST(unit_deposit*p_party,(unit_price::numeric-discount)*p_party) END;
  ELSIF unit_deposit>0 THEN due:=CASE WHEN variable THEN unit_deposit
    ELSE LEAST(unit_deposit,(unit_price::numeric-discount)*p_party) END;
  ELSIF COALESCE(b.deposit_per_guest,0)>0 THEN due:=b.deposit_per_guest::numeric*p_party;
  ELSIF prepay THEN due:=total;
  ELSE due:=0; END IF;
  tax_skipped:=COALESCE((p_expected->>'_tax_package_redemption')::boolean,false) OR COALESCE(item->>'service_type','')='giving';
  IF (tax_context->>'enabled')::boolean AND NOT tax_skipped THEN
    effective_due:=CASE WHEN p_expected->>'_tax_mode'='manual' THEN 0 ELSE due END;
    base_total:=total;
    IF variable AND effective_due>base_total THEN base_total:=effective_due; END IF;
    IF NOT variable AND unit_price=0 AND unit_deposit=0 THEN base_total:=effective_due; END IF;
    IF effective_due>base_total THEN RAISE EXCEPTION 'invalid_booking_amount'; END IF;
    tax_lines:=jsonb_build_array(jsonb_build_object('id','service:'||COALESCE(item_id::text,'business'),
      'description',COALESCE(item->>'name','Service'),'quantity',p_party,'unitAmount',private.tax_minor_980(unit_price),
      'lineDiscountAmount',private.tax_minor_980(discount*p_party),'tax',private.tax_override_980(item)))||tax_addons;
    IF base_total>total THEN
      tax_lines:=tax_lines||jsonb_build_array(jsonb_build_object('id','service:consideration-adjustment',
        'description',COALESCE(item->>'name','Service')||' — additional confirmed amount','quantity',1,
        'unitAmount',private.tax_minor_980(base_total-total),'tax',private.tax_override_980(item)));
    ELSIF base_total<total THEN
      -- A zero-priced manual booking has no purchase consideration; no tax on a void amount.
      IF base_total<>0 THEN RAISE EXCEPTION 'invalid_booking_tax_basis'; END IF;
      tax_lines:=jsonb_build_array(jsonb_build_object('id','service:'||COALESCE(item_id::text,'business'),
        'description',COALESCE(item->>'name','Service'),'quantity',p_party,'unitAmount',0,'tax',private.tax_override_980(item)));
    END IF;
    tax_snapshot:=public.calculate_merchant_tax_quote_980(tax_context->'config',tax_context->>'currency',tax_lines,0);
    total:=(tax_snapshot->>'grossAmount')::numeric/100;
    due:=CASE WHEN base_total=0 THEN 0 ELSE div(private.tax_minor_980(effective_due)::numeric*(tax_snapshot->>'grossAmount')::numeric*2
      +private.tax_minor_980(base_total),private.tax_minor_980(base_total)::numeric*2)/100 END;
  END IF;
  IF p_require_tax_confirmation AND tax_snapshot IS DISTINCT FROM NULLIF(p_expected->'tax_snapshot','null'::jsonb) THEN RAISE EXCEPTION 'tax_terms_changed'; END IF;
  -- The final total/due relation is settled in create_booking, after manual and
  -- package bookings set the amount due to zero.
  IF p_expected->>'_tax_mode'='manual' OR COALESCE((p_expected->>'_tax_package_redemption')::boolean,false) THEN due:=0; END IF;
  IF tax_snapshot IS NULL THEN
    IF variable AND due>total THEN total:=due; END IF;
    IF NOT variable AND unit_price=0 AND unit_deposit=0 THEN total:=due; END IF;
  END IF;
  IF due>total OR total>2147483647 OR due>2147483647 THEN RAISE EXCEPTION 'invalid_booking_amount'; END IF;
  RETURN jsonb_build_object('total',total,'deposit',due,'price',unit_price,'variable',variable,
    'zero_item',tax_snapshot IS NULL AND NOT variable AND unit_price=0 AND unit_deposit=0, 'tax_snapshot',tax_snapshot,
    'tax_exempt_reason',CASE WHEN COALESCE((p_expected->>'_tax_package_redemption')::boolean,false) THEN 'package_redemption' WHEN item->>'service_type'='giving' THEN 'giving' ELSE NULL END,
    'item_deposit',unit_deposit,'discount',discount,'country',b.country_code,
    'capacity',CASE WHEN item->'metadata'->>'is_dropoff'='true' THEN 9999 ELSE COALESCE((item->>'max_capacity')::integer,1) END,
    'buffer',COALESCE((item->>'buffer_minutes')::integer,(item->'metadata'->>'buffer_minutes')::integer,0),
    'duration',COALESCE((item->>'duration_minutes')::integer,30),
    'auto_approve',COALESCE((item->>'auto_approve')::boolean,true));
END;
$function$
;

DO $verify_m726$
DECLARE f oid := to_regprocedure('public.create_class_atomic(uuid,text,integer,integer,integer,text,time,uuid,uuid,integer,text,integer)');
  q oid := to_regprocedure('private.scheduling_604_quote(uuid,uuid,uuid,integer,jsonb,uuid,jsonb,boolean)'); d record;
BEGIN
  IF f IS NULL THEN RAISE EXCEPTION 'M726 verification FAILED: create_class_atomic (12 arguments) missing'; END IF;
  IF (SELECT count(*) FROM pg_proc WHERE proname = 'create_class_atomic') <> 1 THEN
    RAISE EXCEPTION 'M726 verification FAILED: more than one create_class_atomic';
  END IF;
  SELECT p.prosecdef, p.proconfig, p.proowner INTO d FROM pg_proc p WHERE p.oid = f;
  IF NOT d.prosecdef OR d.proconfig IS DISTINCT FROM ARRAY['search_path=public']::text[] OR d.proowner::regrole::text <> 'postgres' THEN
    RAISE EXCEPTION 'M726 verification FAILED: create_class_atomic SECURITY DEFINER / search_path / owner';
  END IF;
  IF EXISTS (SELECT 1 FROM pg_proc p, aclexplode(COALESCE(p.proacl, acldefault('f', p.proowner))) a WHERE p.oid = f AND a.grantee = 0 AND a.privilege_type = 'EXECUTE')
    OR has_function_privilege('anon', f, 'EXECUTE') OR has_function_privilege('authenticated', f, 'EXECUTE')
    OR NOT has_function_privilege('service_role', f, 'EXECUTE') THEN
    RAISE EXCEPTION 'M726 verification FAILED: create_class_atomic EXECUTE must be service_role only';
  END IF;
  IF q IS NULL THEN RAISE EXCEPTION 'M726 verification FAILED: scheduling_604_quote missing'; END IF;
  SELECT p.prosecdef, p.proconfig, p.proowner, p.prosrc, pg_get_function_arguments(p.oid) AS args INTO d FROM pg_proc p WHERE p.oid = q;
  IF NOT d.prosecdef OR d.proconfig IS DISTINCT FROM ARRAY['search_path=public, extensions']::text[] OR d.proowner::regrole::text <> 'postgres'
    OR position('p_require_tax_confirmation boolean DEFAULT true' IN d.args) = 0 THEN
    RAISE EXCEPTION 'M726 verification FAILED: scheduling_604_quote attributes or defaults changed';
  END IF;
  IF EXISTS (SELECT 1 FROM pg_proc p, aclexplode(COALESCE(p.proacl, acldefault('f', p.proowner))) a WHERE p.oid = q AND a.grantee = 0 AND a.privilege_type = 'EXECUTE')
    OR has_function_privilege('anon', q, 'EXECUTE') OR has_function_privilege('authenticated', q, 'EXECUTE')
    OR has_function_privilege('service_role', q, 'EXECUTE') THEN
    RAISE EXCEPTION 'M726 verification FAILED: scheduling_604_quote EXECUTE granted beyond the owner';
  END IF;
  IF position('unit_deposit>0 AND item->>''is_class''=''true''' IN d.prosrc) = 0 THEN
    RAISE EXCEPTION 'M726 verification FAILED: scheduling_604_quote is not the M726 body';
  END IF;
END $verify_m726$;

COMMIT;
