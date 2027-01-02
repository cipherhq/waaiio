-- ════════════════════════════════════════════════════════════════════════════
-- Rollback for Migration 726 — class deposit per spot (#1792 r5 S2, S7).
--
-- Order: roll the app back first (the #1792 app calls create_class_atomic with p_deposit_amount,
-- which the 11-argument function below does not accept), then run this file.
--  1. create_class_atomic: the 12-argument M726 function is dropped and the exact M325 11-argument
--     function restored, with its attributes (SECURITY DEFINER, SET search_path = public), owner
--     postgres and grants (EXECUTE revoked from PUBLIC, anon and authenticated; granted to service_role).
--     Classes created while M726 was live keep the deposit they were saved with.
--  2. private.scheduling_604_quote: the exact M531 body, by CREATE OR REPLACE with the same signature
--     and defaults, so its owner and grants are unchanged.
-- Idempotent: the DROP uses IF EXISTS and both functions are rewritten whole.
-- ════════════════════════════════════════════════════════════════════════════
BEGIN;

DROP FUNCTION IF EXISTS public.create_class_atomic(uuid, text, integer, integer, integer, text, time, uuid, uuid, integer, text, integer);
DROP FUNCTION IF EXISTS public.create_class_atomic(uuid, text, integer, integer, integer, text, time, uuid, uuid, integer, text);

-- 1. M325 325_production_drift_reconciliation.sql, create_class_atomic
CREATE FUNCTION public.create_class_atomic(
  p_business_id uuid, p_name text,
  p_price integer DEFAULT 0, p_duration_minutes integer DEFAULT 60,
  p_max_capacity integer DEFAULT 10,
  p_weekday text DEFAULT NULL, p_start_time time DEFAULT NULL,
  p_staff_id uuid DEFAULT NULL, p_location_id uuid DEFAULT NULL,
  p_capacity_override integer DEFAULT NULL, p_description text DEFAULT NULL
) RETURNS jsonb
LANGUAGE plpgsql SECURITY DEFINER SET search_path = public AS $$
DECLARE v_service_id uuid; v_rule_result jsonb;
BEGIN
  IF p_duration_minutes IS NOT NULL AND p_duration_minutes < 1 THEN RETURN jsonb_build_object('success', false, 'reason', 'invalid_duration'); END IF;
  IF p_max_capacity IS NOT NULL AND p_max_capacity < 1 THEN RETURN jsonb_build_object('success', false, 'reason', 'invalid_capacity'); END IF;
  IF p_staff_id IS NOT NULL AND NOT EXISTS (SELECT 1 FROM business_staff WHERE id = p_staff_id AND business_id = p_business_id AND is_active = true) THEN RETURN jsonb_build_object('success', false, 'reason', 'invalid_staff'); END IF;
  IF p_location_id IS NOT NULL AND NOT EXISTS (SELECT 1 FROM business_locations WHERE id = p_location_id AND business_id = p_business_id AND is_active = true) THEN RETURN jsonb_build_object('success', false, 'reason', 'invalid_location'); END IF;
  INSERT INTO services (business_id, name, description, price, duration_minutes, max_capacity, is_class, is_active)
  VALUES (p_business_id, p_name, p_description, p_price, p_duration_minutes, p_max_capacity, true, true) RETURNING id INTO v_service_id;
  IF p_weekday IS NOT NULL AND p_start_time IS NOT NULL THEN
    SELECT create_class_recurrence_atomic(p_business_id, v_service_id, p_weekday, p_start_time, p_staff_id, p_location_id, p_capacity_override) INTO v_rule_result;
    IF NOT (v_rule_result->>'success')::boolean THEN RAISE EXCEPTION 'Recurrence creation failed: %', v_rule_result->>'reason'; END IF;
  END IF;
  RETURN jsonb_build_object('success', true, 'service_id', v_service_id,
    'rule_id', CASE WHEN v_rule_result IS NOT NULL THEN v_rule_result->>'rule_id' END,
    'sessions_generated', COALESCE((v_rule_result->>'sessions_generated')::int, 0));
END;
$$;
ALTER FUNCTION public.create_class_atomic(uuid, text, integer, integer, integer, text, time, uuid, uuid, integer, text) OWNER TO postgres;
REVOKE ALL ON FUNCTION public.create_class_atomic(uuid, text, integer, integer, integer, text, time, uuid, uuid, integer, text) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.create_class_atomic(uuid, text, integer, integer, integer, text, time, uuid, uuid, integer, text) TO service_role;

-- 2. M531 531_merchant_tax_purchase_authority.sql, private.scheduling_604_quote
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

DO $verify_726_rollback$
DECLARE q oid := to_regprocedure('private.scheduling_604_quote(uuid,uuid,uuid,integer,jsonb,uuid,jsonb,boolean)'); src text;
BEGIN
  IF to_regprocedure('public.create_class_atomic(uuid,text,integer,integer,integer,text,time,uuid,uuid,integer,text)') IS NULL
    OR (SELECT count(*) FROM pg_proc WHERE proname = 'create_class_atomic') <> 1 THEN
    RAISE EXCEPTION 'M726 rollback FAILED: the M325 create_class_atomic is not the only one';
  END IF;
  SELECT prosrc INTO src FROM pg_proc WHERE oid = q;
  IF position('item->>''is_class''' IN src) > 0 THEN RAISE EXCEPTION 'M726 rollback FAILED: quote still has the M726 class branch'; END IF;
END $verify_726_rollback$;

COMMIT;
