-- ════════════════════════════════════════════════════════════════════════════
-- Rollback for Migration 724 — WhatsApp review requests (#1729 r7 S2, S3, S17).
--
-- Order (r7 S17):
--  1. Every undispatched 'new_review' merchant alert (state 'pending' or 'claimed') is set to
--     'suppressed' with reason 'rollback_1729' and no lease, as the fence does (M562/M563), so none
--     can later go out under the generic template once the kind is gone.
--  2. alert_kind is set to NULL on every 'new_review' delivery row (the CHECK allows NULL), so the
--     billed alert records and their one-per-event index rows stay. No delivery row is deleted.
--  3. The M562 alert_kind CHECK and the M562 svc_merchant_alert_box / M563
--     svc_record_merchant_alert_agreement bodies are restored byte-for-byte, with the same
--     attributes (SECURITY INVOKER, SET search_path = public, pg_temp) and grants (service_role only).
--  4. The M724 functions, the review_requests table (and its rows) and the two customer_feedback
--     unique indexes are dropped. Ratings in customer_feedback are kept.
-- Then re-checks the restored catalog. Idempotent: running it twice leaves the same catalog.
-- ════════════════════════════════════════════════════════════════════════════
BEGIN;

-- 1, 2
DO $suppress_724$
BEGIN
  UPDATE public.merchant_notification_deliveries SET state = 'suppressed', reason = 'rollback_1729', lease_until = NULL
   WHERE alert_kind = 'new_review' AND state IN ('pending', 'claimed');
  UPDATE public.merchant_notification_deliveries SET alert_kind = NULL WHERE alert_kind = 'new_review';
END $suppress_724$;

-- 3
ALTER TABLE public.merchant_notification_deliveries DROP CONSTRAINT IF EXISTS merchant_notification_deliveries_alert_kind_check;
ALTER TABLE public.merchant_notification_deliveries ADD CONSTRAINT merchant_notification_deliveries_alert_kind_check
  CHECK (alert_kind IS NULL OR alert_kind IN ('new_order', 'new_booking', 'new_appointment', 'payment_received',
    'new_ticket_sale', 'new_donation', 'new_invoice_payment', 'subscription_signup', 'renewal_failed',
    'booking_cancelled', 'refund_request', 'new_inquiry', 'new_queue_checkin', 'low_stock'));

-- Box each alert kind belongs to (Q16 = A). 'owner_only' kinds never reach an extra recipient.
CREATE OR REPLACE FUNCTION public.svc_merchant_alert_box(p_kind text) RETURNS text
LANGUAGE sql IMMUTABLE SECURITY INVOKER SET search_path = public, pg_temp AS $$
  SELECT CASE
    WHEN p_kind = 'new_order' THEN 'sale'
    WHEN p_kind IN ('payment_received','new_invoice_payment','new_donation','new_ticket_sale','subscription_signup','renewal_failed','refund_request') THEN 'payment'
    WHEN p_kind = 'new_appointment' THEN 'appointment'
    WHEN p_kind IN ('new_booking','booking_cancelled') THEN 'booking'
    WHEN p_kind IN ('new_inquiry','new_queue_checkin','low_stock') THEN 'owner_only'
  END
$$;

CREATE OR REPLACE FUNCTION public.svc_record_merchant_alert_agreement(
  p_business_id uuid, p_user_id uuid, p_address text, p_kind text, p_notice_version text,
  p_price_minor integer, p_currency text, p_channel_id uuid, p_owner_proven boolean
) RETURNS jsonb LANGUAGE plpgsql SECURITY INVOKER SET search_path = public, pg_temp AS $$
DECLARE v_owner uuid; v_price jsonb; v_first boolean; v_agreement uuid; v_recipient public.merchant_notification_recipients;
        v_stopped boolean; v_verify boolean; v_prefs jsonb; v_key text;
BEGIN
  IF p_kind NOT IN ('own', 'other') OR p_address !~ '^\+[1-9][0-9]{7,14}$' THEN
    RETURN jsonb_build_object('recorded', false, 'reason', 'invalid_request');
  END IF;
  SELECT owner_id INTO v_owner FROM public.businesses WHERE id = p_business_id FOR NO KEY UPDATE;
  IF NOT FOUND OR v_owner IS DISTINCT FROM p_user_id THEN
    RETURN jsonb_build_object('recorded', false, 'reason', 'not_owner');
  END IF;
  IF EXISTS (SELECT 1 FROM public.whatsapp_channels c WHERE c.is_active
             AND regexp_replace(c.phone_number, '\D', '', 'g') = regexp_replace(p_address, '\D', '', 'g')) THEN
    RETURN jsonb_build_object('recorded', false, 'reason', 'bot_number');
  END IF;
  IF p_channel_id IS NULL OR NOT EXISTS (SELECT 1 FROM public.whatsapp_channels c WHERE c.id = p_channel_id
             AND c.is_active AND c.channel_type = 'shared') THEN
    RETURN jsonb_build_object('recorded', false, 'reason', 'channel_unavailable');
  END IF;
  v_price := public.svc_merchant_alert_price(p_business_id);
  IF NOT (v_price ->> 'available')::boolean THEN
    RETURN jsonb_build_object('recorded', false, 'reason', 'price_unavailable');
  END IF;
  IF (v_price ->> 'cost_minor')::integer IS DISTINCT FROM p_price_minor OR v_price ->> 'currency' IS DISTINCT FROM p_currency THEN
    RETURN jsonb_build_object('recorded', false, 'reason', 'price_changed', 'price', v_price);
  END IF;
  v_first := NOT EXISTS (SELECT 1 FROM public.merchant_alert_agreements WHERE business_id = p_business_id);

  UPDATE public.merchant_alert_agreements SET revoked_at = clock_timestamp(), revoked_reason = 'superseded'
   WHERE business_id = p_business_id AND address = p_address AND revoked_at IS NULL;
  INSERT INTO public.merchant_alert_agreements (business_id, address, kind, user_id, notice_version, price_minor, currency, gate_on)
  VALUES (p_business_id, p_address, p_kind, p_user_id, p_notice_version, p_price_minor, p_currency, (v_price ->> 'gate_on')::boolean)
  RETURNING id INTO v_agreement;

  -- F11 / Q10 = A: the first WhatsApp agreement of any kind sets the WhatsApp defaults.
  IF v_first THEN
    SELECT COALESCE(metadata -> 'notification_preferences', '{}'::jsonb) INTO v_prefs FROM public.businesses WHERE id = p_business_id;
    IF jsonb_typeof(v_prefs) <> 'object' THEN v_prefs := '{}'::jsonb; END IF;
    FOREACH v_key IN ARRAY ARRAY['new_order','new_booking','payment_received','new_ticket_sale','new_donation','new_invoice_payment','subscription_membership'] LOOP
      v_prefs := jsonb_set(v_prefs, ARRAY[v_key], COALESCE(CASE WHEN jsonb_typeof(v_prefs -> v_key) = 'object' THEN v_prefs -> v_key END, '{}'::jsonb) || '{"whatsapp": true}'::jsonb);
    END LOOP;
    FOREACH v_key IN ARRAY ARRAY['new_inquiry','new_queue_checkin','booking_cancelled','refund_request','low_stock'] LOOP
      v_prefs := jsonb_set(v_prefs, ARRAY[v_key], COALESCE(CASE WHEN jsonb_typeof(v_prefs -> v_key) = 'object' THEN v_prefs -> v_key END, '{}'::jsonb) || '{"whatsapp": false}'::jsonb);
    END LOOP;
    UPDATE public.businesses SET metadata = jsonb_set(COALESCE(metadata, '{}'::jsonb), '{notification_preferences}', v_prefs)
     WHERE id = p_business_id;
  END IF;

  IF p_kind = 'other' THEN
    RETURN jsonb_build_object('recorded', true, 'agreement_id', v_agreement, 'first_opt_in', v_first);
  END IF;

  -- Q18 = A: switching WhatsApp alerts back on (the owner's own tick) resumes every number.
  UPDATE public.merchant_alert_settings SET paused_at = NULL, updated_at = clock_timestamp() WHERE business_id = p_business_id;

  -- The owner changed their alert number: the old one stops getting alerts and charges.
  UPDATE public.merchant_alert_agreements a SET revoked_at = clock_timestamp(), revoked_reason = 'superseded'
    FROM public.merchant_notification_recipients r
   WHERE r.business_id = p_business_id AND r.is_owner AND r.revoked_at IS NULL AND r.address <> p_address
     AND a.business_id = p_business_id AND a.address = r.address AND a.revoked_at IS NULL;
  UPDATE public.merchant_notification_recipients SET enabled = false, verified_at = NULL, consent_version = NULL, revoked_at = clock_timestamp()
   WHERE business_id = p_business_id AND is_owner AND revoked_at IS NULL AND address <> p_address;

  v_stopped := EXISTS (SELECT 1 FROM public.merchant_notification_recipients WHERE channel = 'whatsapp'
                       AND address = p_address AND stopped_at IS NOT NULL
                       AND (business_id = p_business_id OR whatsapp_channel_id = p_channel_id));
  v_verify := COALESCE(p_owner_proven, false) AND NOT v_stopped;

  SELECT * INTO v_recipient FROM public.merchant_notification_recipients
   WHERE business_id = p_business_id AND channel = 'whatsapp' AND address = p_address AND revoked_at IS NULL FOR UPDATE;
  IF FOUND THEN
    UPDATE public.merchant_notification_recipients
       SET is_owner = true, enabled = true, events = ARRAY['sale','payment','appointment','booking']::text[],
           verified_at = CASE WHEN v_verify THEN clock_timestamp() ELSE verified_at END,
           consent_version = CASE WHEN v_verify THEN 'merchant-alerts-v1' ELSE consent_version END,
           whatsapp_channel_id = CASE WHEN v_verify THEN p_channel_id ELSE whatsapp_channel_id END
     WHERE id = v_recipient.id RETURNING * INTO v_recipient;
  ELSE
    INSERT INTO public.merchant_notification_recipients (business_id, label, channel, address, events, is_owner, verified_at, consent_version, whatsapp_channel_id)
    VALUES (p_business_id, 'Owner', 'whatsapp', p_address, ARRAY['sale','payment','appointment','booking']::text[], true,
            CASE WHEN v_verify THEN clock_timestamp() END, CASE WHEN v_verify THEN 'merchant-alerts-v1' END,
            CASE WHEN v_verify THEN p_channel_id END)
    RETURNING * INTO v_recipient;
  END IF;


  RETURN jsonb_build_object('recorded', true, 'agreement_id', v_agreement, 'recipient_id', v_recipient.id,
    'verified', v_recipient.verified_at IS NOT NULL, 'needs_link', v_recipient.verified_at IS NULL, 'first_opt_in', v_first);
END $$;

REVOKE ALL ON FUNCTION public.svc_merchant_alert_box(text),
  public.svc_record_merchant_alert_agreement(uuid, uuid, text, text, text, integer, text, uuid, boolean) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.svc_merchant_alert_box(text),
  public.svc_record_merchant_alert_agreement(uuid, uuid, text, text, text, integer, text, uuid, boolean) TO service_role;

-- 4
DROP FUNCTION IF EXISTS public.svc_review_request_schedule(uuid, uuid, uuid, text, text, timestamptz);
DROP FUNCTION IF EXISTS public.svc_review_request_claim(uuid);
DROP FUNCTION IF EXISTS public.svc_review_request_mark_dispatched(uuid, uuid);
DROP FUNCTION IF EXISTS public.svc_review_request_outcome(uuid, uuid, text, text, text);
DROP TABLE IF EXISTS public.review_requests;
DROP INDEX IF EXISTS public.customer_feedback_one_per_booking;
DROP INDEX IF EXISTS public.customer_feedback_one_per_order;

DO $verify_m724_rollback$
DECLARE sig text; fid oid; cfg text[];
BEGIN
  IF to_regclass('public.review_requests') IS NOT NULL OR to_regclass('public.customer_feedback_one_per_booking') IS NOT NULL
     OR to_regclass('public.customer_feedback_one_per_order') IS NOT NULL
     OR to_regprocedure('public.svc_review_request_claim(uuid)') IS NOT NULL THEN
    RAISE EXCEPTION 'M724 rollback verification FAILED: an M724 object remains';
  END IF;
  IF pg_get_constraintdef((SELECT oid FROM pg_constraint WHERE conname = 'merchant_notification_deliveries_alert_kind_check'
       AND conrelid = 'public.merchant_notification_deliveries'::regclass)) LIKE '%new_review%' THEN
    RAISE EXCEPTION 'M724 rollback verification FAILED: alert_kind CHECK still has new_review';
  END IF;
  IF public.svc_merchant_alert_box('new_review') IS NOT NULL OR public.svc_merchant_alert_box('low_stock') IS DISTINCT FROM 'owner_only' THEN
    RAISE EXCEPTION 'M724 rollback verification FAILED: svc_merchant_alert_box is not the M562 body';
  END IF;
  IF position('new_review' IN (SELECT prosrc FROM pg_proc WHERE oid = 'public.svc_record_merchant_alert_agreement(uuid,uuid,text,text,text,integer,text,uuid,boolean)'::regprocedure)) <> 0 THEN
    RAISE EXCEPTION 'M724 rollback verification FAILED: svc_record_merchant_alert_agreement is not the M563 body';
  END IF;
  FOREACH sig IN ARRAY ARRAY['public.svc_merchant_alert_box(text)',
    'public.svc_record_merchant_alert_agreement(uuid,uuid,text,text,text,integer,text,uuid,boolean)'] LOOP
    fid := to_regprocedure(sig);
    SELECT proconfig INTO cfg FROM pg_proc WHERE oid = fid;
    IF (SELECT prosecdef FROM pg_proc WHERE oid = fid) OR NOT COALESCE('search_path=public, pg_temp' = ANY(cfg), false) THEN
      RAISE EXCEPTION 'M724 rollback verification FAILED: attributes of %', sig;
    END IF;
    IF has_function_privilege('anon', fid, 'EXECUTE') OR has_function_privilege('authenticated', fid, 'EXECUTE')
       OR EXISTS (SELECT 1 FROM aclexplode(COALESCE((SELECT proacl FROM pg_proc WHERE oid = fid), acldefault('f', (SELECT proowner FROM pg_proc WHERE oid = fid)))) a
                  WHERE a.grantee = 0 AND a.privilege_type = 'EXECUTE')
       OR NOT has_function_privilege('service_role', fid, 'EXECUTE') THEN
      RAISE EXCEPTION 'M724 rollback verification FAILED: grants of %', sig;
    END IF;
  END LOOP;
  IF EXISTS (SELECT 1 FROM public.merchant_notification_deliveries WHERE alert_kind = 'new_review') THEN
    RAISE EXCEPTION 'M724 rollback verification FAILED: a new_review delivery row remains';
  END IF;
END $verify_m724_rollback$;
COMMIT;
