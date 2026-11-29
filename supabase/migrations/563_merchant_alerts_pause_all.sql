-- M563: one switch stops every paid WhatsApp alert for a business (#1193 Q18 = A, Owner 2026-11-29).
--
-- Q18: "Stop everyone's (Recommended)". Switching WhatsApp alerts off stops ALL paid WhatsApp alerts
-- for that business (owner and staff numbers); staff stay listed and resume when the owner switches
-- alerts back on (their own tick, F5). This changes M562's switch-off, which revoked only the
-- owner's number.
--
-- §1. merchant_alert_settings: one row per business, paused_at set while WhatsApp alerts are off.
--     RLS on, owners read their own row; only service-role functions write it (S9).
-- §2. svc_merchant_alerts_off: sets paused_at; no agreement or recipient is revoked any more.
-- §3. svc_record_merchant_alert_agreement: the owner's own tick clears paused_at.
-- §4. svc_fence_merchant_alert: a paused business's WhatsApp deliveries are suppressed with
--     reason 'alerts_off' (not sent, not charged, never resent). Email is never paused (F3).
-- §2–§4 re-state every attribute (SECURITY INVOKER, SET search_path = public, pg_temp; EXECUTE
-- service_role only), per DB-002. No SECURITY DEFINER. No payment, fee, payout, refund or
-- settlement change; authorize_message_send unchanged. Must be applied after M562 and before the
-- app code that reads merchant_alert_settings. Idempotent.
BEGIN;

-- §1
CREATE TABLE IF NOT EXISTS public.merchant_alert_settings (
  business_id uuid        PRIMARY KEY REFERENCES public.businesses(id) ON DELETE CASCADE,
  paused_at   timestamptz,
  updated_at  timestamptz NOT NULL DEFAULT clock_timestamp()
);
ALTER TABLE public.merchant_alert_settings ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON TABLE public.merchant_alert_settings FROM PUBLIC, anon, authenticated;
GRANT SELECT ON TABLE public.merchant_alert_settings TO authenticated;
GRANT SELECT, INSERT, UPDATE ON TABLE public.merchant_alert_settings TO service_role;
DROP POLICY IF EXISTS merchant_alert_settings_owner_read ON public.merchant_alert_settings;
CREATE POLICY merchant_alert_settings_owner_read ON public.merchant_alert_settings
  FOR SELECT TO authenticated
  USING (business_id IN (SELECT id FROM public.businesses WHERE owner_id = (SELECT auth.uid())));

-- §2. Returns the number of WhatsApp recipients (owner and staff) that are now paused.
CREATE OR REPLACE FUNCTION public.svc_merchant_alerts_off(p_business_id uuid) RETURNS integer
LANGUAGE plpgsql SECURITY INVOKER SET search_path = public, pg_temp AS $$
DECLARE v_count integer;
BEGIN
  PERFORM 1 FROM public.businesses WHERE id = p_business_id FOR NO KEY UPDATE;
  INSERT INTO public.merchant_alert_settings (business_id, paused_at, updated_at)
  VALUES (p_business_id, clock_timestamp(), clock_timestamp())
  ON CONFLICT (business_id) DO UPDATE SET paused_at = COALESCE(merchant_alert_settings.paused_at, EXCLUDED.paused_at), updated_at = EXCLUDED.updated_at;
  SELECT count(*) INTO v_count FROM public.merchant_notification_recipients
   WHERE business_id = p_business_id AND channel = 'whatsapp' AND revoked_at IS NULL;
  RETURN v_count;
END $$;

-- §3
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

-- §4
CREATE OR REPLACE FUNCTION public.svc_fence_merchant_alert(p_id uuid, p_claim_token uuid) RETURNS jsonb
LANGUAGE plpgsql SECURITY INVOKER SET search_path = public, pg_temp AS $$
DECLARE d public.merchant_notification_deliveries; r public.merchant_notification_recipients; src jsonb; v_meta jsonb;
        v_pref text; v_agreement public.merchant_alert_agreements; v_price jsonb; v_reason text;
BEGIN
  SELECT * INTO d FROM public.merchant_notification_deliveries WHERE id = p_id FOR UPDATE;
  IF NOT FOUND OR d.state <> 'claimed' OR d.claim_token IS DISTINCT FROM p_claim_token OR d.lease_until < now() THEN
    RETURN jsonb_build_object('dispatched', false, 'reason', 'not_claimed');
  END IF;
  -- Businesses before recipients (M513 lock order). FOR SHARE serializes with agreement changes
  -- (svc_record / svc_alerts_off take FOR NO KEY UPDATE) without blocking merchant order and
  -- booking writes, which also take FOR SHARE on the business.
  SELECT metadata INTO v_meta FROM public.businesses WHERE id = d.business_id FOR SHARE;
  SELECT * INTO r FROM public.merchant_notification_recipients WHERE id = d.recipient_id FOR SHARE;
  IF NOT FOUND OR NOT r.enabled OR r.revoked_at IS NOT NULL OR r.stopped_at IS NOT NULL
     OR r.verified_at IS DISTINCT FROM d.consent_verified_at OR r.consent_version IS DISTINCT FROM 'merchant-alerts-v1'
     OR r.address <> d.address OR r.channel <> d.channel OR r.whatsapp_channel_id IS DISTINCT FROM d.whatsapp_channel_id
     OR (d.event = 'owner_only' AND NOT r.is_owner)
     OR (d.event <> 'owner_only' AND NOT r.is_owner AND NOT d.event = ANY(r.events)) THEN
    v_reason := 'recipient_changed';
  END IF;
  IF v_reason IS NULL AND d.source_table <> 'alert_events' THEN
    EXECUTE format('SELECT to_jsonb(s) FROM public.%I s WHERE id = $1', d.source_table) INTO src USING d.source_id;
    IF src IS NULL OR (d.source_table <> 'payments' AND (src->>'business_id')::uuid IS DISTINCT FROM d.business_id)
       OR (d.alert_kind IS DISTINCT FROM 'booking_cancelled' AND src->>'status' IN ('cancelled','refunded','failed','draft','no_show'))
       OR (d.source_table = 'payments' AND (src->>'status' <> 'success' OR src->>'finalization_completed_at' IS NULL)) THEN
      v_reason := 'source_inactive';
    END IF;
  END IF;
  IF v_reason IS NULL THEN
    v_pref := public.svc_merchant_alert_pref_key(COALESCE(d.alert_kind, 'payment_received'));
    IF v_meta -> 'notification_preferences' -> v_pref -> d.channel = 'false'::jsonb THEN v_reason := 'event_switched_off'; END IF;
  END IF;
  -- Q18 = A: WhatsApp alerts switched off for the business stop for every number (owner and staff).
  IF v_reason IS NULL AND d.channel = 'whatsapp'
     AND EXISTS (SELECT 1 FROM public.merchant_alert_settings s WHERE s.business_id = d.business_id AND s.paused_at IS NOT NULL) THEN
    v_reason := 'alerts_off';
  END IF;
  IF v_reason IS NULL AND d.channel = 'whatsapp' THEN
    IF EXISTS (SELECT 1 FROM public.whatsapp_channels c WHERE c.is_active
               AND regexp_replace(c.phone_number, '\D', '', 'g') = regexp_replace(d.address, '\D', '', 'g')) THEN
      v_reason := 'recipient_is_bot_number';
    ELSE
      SELECT * INTO v_agreement FROM public.merchant_alert_agreements
       WHERE business_id = d.business_id AND address = d.address AND revoked_at IS NULL;
      IF NOT FOUND THEN
        v_reason := 'no_agreement';
      ELSE
        v_price := public.svc_merchant_alert_price(d.business_id);
        IF NOT (v_price ->> 'available')::boolean THEN
          v_reason := 'price_unavailable';
        ELSIF v_price ->> 'currency' IS DISTINCT FROM v_agreement.currency OR (v_price ->> 'cost_minor')::integer > v_agreement.price_minor THEN
          v_reason := 'price_above_agreed';
        END IF;
      END IF;
    END IF;
  END IF;
  IF v_reason IS NOT NULL THEN
    UPDATE public.merchant_notification_deliveries SET state = 'suppressed', reason = v_reason, lease_until = NULL WHERE id = d.id;
    RETURN jsonb_build_object('dispatched', false, 'reason', v_reason);
  END IF;
  UPDATE public.merchant_notification_deliveries SET state = 'dispatched', dispatched_at = now(), lease_until = NULL WHERE id = d.id;
  RETURN jsonb_build_object('dispatched', true, 'config_version_id', v_price ->> 'config_version_id',
    'cost_minor', (v_price ->> 'cost_minor')::integer, 'currency', v_price ->> 'currency');
END $$;

REVOKE ALL ON FUNCTION public.svc_merchant_alerts_off(uuid),
  public.svc_record_merchant_alert_agreement(uuid, uuid, text, text, text, integer, text, uuid, boolean),
  public.svc_fence_merchant_alert(uuid, uuid) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.svc_merchant_alerts_off(uuid),
  public.svc_record_merchant_alert_agreement(uuid, uuid, text, text, text, integer, text, uuid, boolean),
  public.svc_fence_merchant_alert(uuid, uuid) TO service_role;

-- Self-check
DO $verify_563$
DECLARE sig text; fid oid; cfg text[];
BEGIN
  IF NOT (SELECT relrowsecurity FROM pg_class WHERE oid = 'public.merchant_alert_settings'::regclass) THEN
    RAISE EXCEPTION 'M563: RLS is off on merchant_alert_settings';
  END IF;
  IF has_table_privilege('authenticated', 'public.merchant_alert_settings', 'INSERT') OR has_table_privilege('authenticated', 'public.merchant_alert_settings', 'UPDATE')
     OR has_table_privilege('anon', 'public.merchant_alert_settings', 'SELECT') THEN
    RAISE EXCEPTION 'M563: API roles can write merchant_alert_settings';
  END IF;
  FOREACH sig IN ARRAY ARRAY['public.svc_merchant_alerts_off(uuid)',
    'public.svc_record_merchant_alert_agreement(uuid,uuid,text,text,text,integer,text,uuid,boolean)',
    'public.svc_fence_merchant_alert(uuid,uuid)'] LOOP
    fid := to_regprocedure(sig);
    IF fid IS NULL THEN RAISE EXCEPTION 'M563: missing %', sig; END IF;
    SELECT proconfig INTO cfg FROM pg_proc WHERE oid = fid;
    IF (SELECT prosecdef FROM pg_proc WHERE oid = fid) OR NOT COALESCE('search_path=public, pg_temp' = ANY(cfg), false) THEN
      RAISE EXCEPTION 'M563: attributes of %', sig;
    END IF;
    IF has_function_privilege('anon', fid, 'EXECUTE') OR has_function_privilege('authenticated', fid, 'EXECUTE')
       OR EXISTS (SELECT 1 FROM aclexplode(COALESCE((SELECT proacl FROM pg_proc WHERE oid = fid), acldefault('f', (SELECT proowner FROM pg_proc WHERE oid = fid)))) a
                  WHERE a.grantee = 0 AND a.privilege_type = 'EXECUTE')
       OR NOT has_function_privilege('service_role', fid, 'EXECUTE') THEN
      RAISE EXCEPTION 'M563: grants of %', sig;
    END IF;
  END LOOP;
END $verify_563$;

COMMIT;
