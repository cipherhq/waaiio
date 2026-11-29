-- M562: Paid WhatsApp merchant alerts (#1193 r5, Owner approval 2026-11-29; builds on M511–M513 / #811).
--
-- §1. merchant_alert_agreements: the server-recorded payment agreement per business and
--     WhatsApp number (S1a, S9, F6): who ticked, when, the notice version and the exact price
--     and currency shown. Only service-role routes write it (after the ownership check);
--     owners can read their own rows. A re-tick supersedes the previous row.
-- §2. merchant_notification_recipients.is_owner: the owner's own WhatsApp number is a #511
--     recipient (S1b). It follows the business-wide switches only (Q12 = A) and is the only
--     recipient that gets owner-only events (inquiry, queue check-in, low stock; Q16 = A).
-- §3. merchant_notification_deliveries.alert_kind / event_key: what the alert is about, and one
--     key per business event, so each recipient gets at most one alert per event on each channel
--     across the #511 trigger, bot flows, Stage 3, retries and duplicate webhooks (F31). A
--     SECURITY INVOKER BEFORE INSERT trigger fills both for rows the existing #511 capture
--     writes, so capture_merchant_notification() (M511) is not changed. Two existing CHECKs
--     widen: event may also be 'owner_only'; source_table may also be 'alert_events'
--     (events with no single source row, e.g. a failed renewal). A SECURITY DEFINER trigger on
--     bookings adds Payments-only extra recipients for confirmed ticket bookings (Q16 = A).
-- §4. Service-role functions (all SECURITY INVOKER, SET search_path = public, pg_temp, EXECUTE
--     for service_role only; no SECURITY DEFINER, so DB-001/DB-002/DB-006 do not apply):
--     svc_merchant_alert_price      live utility price, resolved exactly as billing does (F5, S4)
--     svc_record_merchant_alert_agreement  tick → agreement (+ owner's proven number, F7, Q2/Q3)
--     svc_merchant_alerts_off       owner switches WhatsApp alerts off (F16)
--     svc_enqueue_merchant_alert    alerts with no #511 trigger (F9, F12, Q9 = A)
--     svc_claim_merchant_alert      claim one queued row for inline delivery (search_path also has extensions)
--     svc_fence_merchant_alert      dispatch fence: agreement, live price ≤ agreed price, not a
--                                   bot number, business-wide switch, recipient box; no monthly
--                                   cap and no allowance use (F6, F14, F17, F32, S10, S12)
--     svc_recover_merchant_alert_pre_emission  transient pre-emission recovery without allowance
-- The M511–M513 functions are not changed. The app stops calling fence_merchant_notification
-- and recover_merchant_notification_pre_emission (the 50/month allowance is not used for paid
-- alerts, Q4 = A); they stay in place, unchanged, with their grants.
-- No payment, fee, payout, refund or settlement change (S4). authorize_message_send unchanged.
-- Must be applied before the app code that calls these functions. Idempotent.
BEGIN;

-- §1
CREATE TABLE IF NOT EXISTS public.merchant_alert_agreements (
  id             uuid        PRIMARY KEY DEFAULT gen_random_uuid(),
  business_id    uuid        NOT NULL REFERENCES public.businesses(id) ON DELETE CASCADE,
  address        text        NOT NULL CHECK (address ~ '^\+[1-9][0-9]{7,14}$'),
  kind           text        NOT NULL CHECK (kind IN ('own', 'other')),
  user_id        uuid        NOT NULL,
  notice_version text        NOT NULL CHECK (char_length(notice_version) BETWEEN 1 AND 40),
  price_minor    integer     NOT NULL CHECK (price_minor >= 0),
  currency       text        NOT NULL CHECK (currency ~ '^[A-Z]{3}$'),
  gate_on        boolean     NOT NULL,
  agreed_at      timestamptz NOT NULL DEFAULT clock_timestamp(),
  revoked_at     timestamptz,
  revoked_reason text        CHECK (revoked_reason IS NULL OR revoked_reason IN ('superseded', 'switched_off', 'removed'))
);
CREATE UNIQUE INDEX IF NOT EXISTS merchant_alert_agreements_active
  ON public.merchant_alert_agreements (business_id, address) WHERE revoked_at IS NULL;
ALTER TABLE public.merchant_alert_agreements ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON TABLE public.merchant_alert_agreements FROM PUBLIC, anon, authenticated;
GRANT SELECT ON TABLE public.merchant_alert_agreements TO authenticated;
GRANT SELECT, INSERT, UPDATE ON TABLE public.merchant_alert_agreements TO service_role;
DROP POLICY IF EXISTS merchant_alert_agreement_owner_read ON public.merchant_alert_agreements;
CREATE POLICY merchant_alert_agreement_owner_read ON public.merchant_alert_agreements
  FOR SELECT TO authenticated
  USING (business_id IN (SELECT id FROM public.businesses WHERE owner_id = (SELECT auth.uid())));

-- §2
ALTER TABLE public.merchant_notification_recipients ADD COLUMN IF NOT EXISTS is_owner boolean NOT NULL DEFAULT false;
CREATE UNIQUE INDEX IF NOT EXISTS merchant_notification_one_owner
  ON public.merchant_notification_recipients (business_id) WHERE is_owner AND revoked_at IS NULL;

-- §3
ALTER TABLE public.merchant_notification_deliveries ADD COLUMN IF NOT EXISTS alert_kind text;
ALTER TABLE public.merchant_notification_deliveries ADD COLUMN IF NOT EXISTS event_key text;
ALTER TABLE public.merchant_notification_deliveries DROP CONSTRAINT IF EXISTS merchant_notification_deliveries_event_check;
ALTER TABLE public.merchant_notification_deliveries ADD CONSTRAINT merchant_notification_deliveries_event_check
  CHECK (event IN ('sale', 'payment', 'appointment', 'booking', 'owner_only'));
ALTER TABLE public.merchant_notification_deliveries DROP CONSTRAINT IF EXISTS merchant_notification_deliveries_source_table_check;
ALTER TABLE public.merchant_notification_deliveries ADD CONSTRAINT merchant_notification_deliveries_source_table_check
  CHECK (source_table IN ('orders', 'bookings', 'reservations', 'payments', 'alert_events'));
ALTER TABLE public.merchant_notification_deliveries DROP CONSTRAINT IF EXISTS merchant_notification_deliveries_alert_kind_check;
ALTER TABLE public.merchant_notification_deliveries ADD CONSTRAINT merchant_notification_deliveries_alert_kind_check
  CHECK (alert_kind IS NULL OR alert_kind IN ('new_order', 'new_booking', 'new_appointment', 'payment_received',
    'new_ticket_sale', 'new_donation', 'new_invoice_payment', 'subscription_signup', 'renewal_failed',
    'booking_cancelled', 'refund_request', 'new_inquiry', 'new_queue_checkin', 'low_stock'));
CREATE UNIQUE INDEX IF NOT EXISTS merchant_notification_one_per_event
  ON public.merchant_notification_deliveries (recipient_id, channel, event_key) WHERE event_key IS NOT NULL;

CREATE SCHEMA IF NOT EXISTS private;
REVOKE ALL ON SCHEMA private FROM PUBLIC, anon, authenticated;

-- Classifies rows written by the #511 capture trigger. For WhatsApp, a payment for an order,
-- booking or reservation shares that source's key, so its "order received" and "payment received"
-- rows collapse into one paid alert per recipient (F31); email rows keep M511's behaviour.
CREATE OR REPLACE FUNCTION private.merchant_delivery_classify() RETURNS trigger
LANGUAGE plpgsql SECURITY INVOKER SET search_path = '' AS $$
DECLARE p jsonb; v_flow text; v_meta jsonb;
BEGIN
  IF NEW.source_table = 'payments' THEN
    SELECT to_jsonb(x) INTO p FROM public.payments x WHERE x.id = NEW.source_id;
    -- A routine customer-subscription renewal charge never sends a paid WhatsApp alert (Q10b = A).
    -- Email deliveries keep their M511 behaviour.
    IF NEW.alert_kind IS NULL AND NEW.channel = 'whatsapp'
       AND (p -> 'metadata' ->> 'subscription_id' IS NOT NULL OR p -> 'metadata' ->> 'recurring' = 'true') THEN
      RETURN NULL;
    END IF;
    IF p->>'booking_id' IS NOT NULL THEN
      SELECT b.flow_type INTO v_flow FROM public.bookings b WHERE b.id = (p->>'booking_id')::uuid;
    END IF;
  ELSIF NEW.source_table = 'bookings' THEN
    SELECT b.flow_type INTO v_flow FROM public.bookings b WHERE b.id = NEW.source_id;
  END IF;
  -- A ticket purchase is a ticket sale, under the Payments box (Q16 = A).
  IF NEW.alert_kind IS NULL AND v_flow = 'ticketing' AND NEW.source_table IN ('bookings', 'payments') THEN
    NEW.alert_kind := 'new_ticket_sale';
    NEW.event := 'payment';
  END IF;
  IF NEW.alert_kind IS NULL THEN
    NEW.alert_kind := CASE
      WHEN NEW.event = 'sale' THEN 'new_order'
      WHEN NEW.event = 'appointment' THEN 'new_appointment'
      WHEN NEW.event = 'booking' THEN 'new_booking'
      WHEN NEW.event = 'payment' AND p->>'invoice_id' IS NOT NULL THEN 'new_invoice_payment'
      WHEN NEW.event = 'payment' AND p->>'campaign_id' IS NOT NULL THEN 'new_donation'
      WHEN NEW.event = 'payment' THEN 'payment_received'
    END;
  END IF;
  -- A WhatsApp row whose business-wide switch is off is not queued at all, so it cannot take the
  -- event's one alert slot from a sibling whose switch is on (e.g. "New booking" on, "Payment
  -- received" off: the paid booking still alerts once). The fence re-checks at send time (F11).
  IF NEW.channel = 'whatsapp' THEN
    SELECT b.metadata INTO v_meta FROM public.businesses b WHERE b.id = NEW.business_id;
    IF v_meta -> 'notification_preferences' -> public.svc_merchant_alert_pref_key(NEW.alert_kind) -> 'whatsapp' = 'false'::jsonb THEN
      RETURN NULL;
    END IF;
  END IF;
  -- One paid WhatsApp alert per business event (F31). Email rows from the M511 capture get no
  -- key, so an order email and its payment email both still go, as before.
  IF NEW.event_key IS NULL AND NEW.channel = 'whatsapp' THEN
    NEW.event_key := CASE
      WHEN NEW.source_table IN ('orders', 'bookings', 'reservations') THEN 'new:' || NEW.source_table || ':' || NEW.source_id
      WHEN NEW.source_table = 'payments' AND p->>'order_id' IS NOT NULL THEN 'new:orders:' || (p->>'order_id')
      WHEN NEW.source_table = 'payments' AND p->>'booking_id' IS NOT NULL THEN 'new:bookings:' || (p->>'booking_id')
      WHEN NEW.source_table = 'payments' AND p->>'reservation_id' IS NOT NULL THEN 'new:reservations:' || (p->>'reservation_id')
      WHEN NEW.source_table = 'payments' THEN 'new:payments:' || NEW.source_id
    END;
  END IF;
  RETURN NEW;
END $$;
REVOKE ALL ON FUNCTION private.merchant_delivery_classify() FROM PUBLIC, anon, authenticated, service_role;
DROP TRIGGER IF EXISTS merchant_delivery_classify ON public.merchant_notification_deliveries;
CREATE TRIGGER merchant_delivery_classify BEFORE INSERT ON public.merchant_notification_deliveries
  FOR EACH ROW EXECUTE FUNCTION private.merchant_delivery_classify();

-- §4
-- Live per-alert price, read the way authorize_message_send (M461 + M551) reads it: newest
-- effective config, the single currency bucket that has the business country, then
-- country+'utility' → country+'*' → default_cost_minor (JSON numbers only).
CREATE OR REPLACE FUNCTION public.svc_merchant_alert_price(p_business_id uuid) RETURNS jsonb
LANGUAGE plpgsql STABLE SECURITY INVOKER SET search_path = public, pg_temp AS $$
DECLARE v_country text; v_config record; v_pricing jsonb; v_key text; v_bucket jsonb; v_currency text;
        v_matches integer := 0; v_cost integer; v_rates jsonb;
BEGIN
  SELECT country_code INTO v_country FROM public.businesses WHERE id = p_business_id;
  IF v_country IS NULL THEN RETURN jsonb_build_object('available', false, 'reason', 'business_country_not_found'); END IF;
  SELECT id, config_snapshot INTO v_config FROM public.platform_config_versions
   WHERE effective_from <= clock_timestamp() ORDER BY effective_from DESC LIMIT 1;
  IF v_config.id IS NULL THEN RETURN jsonb_build_object('available', false, 'reason', 'no_config_version'); END IF;
  v_pricing := v_config.config_snapshot -> 'messaging_pricing';
  IF v_pricing IS NULL OR jsonb_typeof(v_pricing) <> 'object' THEN
    RETURN jsonb_build_object('available', false, 'reason', 'no_messaging_pricing');
  END IF;
  FOR v_key, v_bucket IN SELECT key, value FROM jsonb_each(v_pricing) LOOP
    IF jsonb_typeof(v_bucket) = 'object' AND v_bucket -> 'rates' -> v_country IS NOT NULL THEN
      v_matches := v_matches + 1; v_currency := v_key; v_rates := v_bucket;
    END IF;
  END LOOP;
  IF v_matches <> 1 THEN RETURN jsonb_build_object('available', false, 'reason', 'no_currency_for_country'); END IF;
  IF jsonb_typeof(v_rates -> 'rates' -> v_country -> 'utility') = 'number' THEN
    v_cost := (v_rates -> 'rates' -> v_country -> 'utility')::integer;
  ELSIF jsonb_typeof(v_rates -> 'rates' -> v_country -> '*') = 'number' THEN
    v_cost := (v_rates -> 'rates' -> v_country -> '*')::integer;
  ELSIF jsonb_typeof(v_rates -> 'default_cost_minor') = 'number' THEN
    v_cost := (v_rates -> 'default_cost_minor')::integer;
  END IF;
  IF v_cost IS NULL OR v_cost < 0 THEN RETURN jsonb_build_object('available', false, 'reason', 'unresolved_rate'); END IF;
  RETURN jsonb_build_object('available', true, 'cost_minor', v_cost, 'currency', v_currency,
    'config_version_id', v_config.id,
    'gate_on', COALESCE(v_config.config_snapshot -> 'messaging_financial_gate' = 'true'::jsonb, false));
END $$;

-- Records a tick (W2 own number / W2b another number). Refuses a bot number (F7 / W8) and a
-- price that is no longer the live price (shown = charged, S4). For the owner's own number
-- (p_kind 'own') it also makes that number the owner recipient: verified at once when the
-- number was proven by the sign-up WhatsApp code (Q2 = A, Q3 = A), otherwise it needs the
-- #511 link. A number that replied STOP always needs the link again (F15). The first agreement
-- for a business (own or another number) sets the Q10 = A WhatsApp defaults (F11).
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

-- F16: the owner switches WhatsApp alerts off. Queued rows are suppressed by the fence.
CREATE OR REPLACE FUNCTION public.svc_merchant_alerts_off(p_business_id uuid) RETURNS integer
LANGUAGE plpgsql SECURITY INVOKER SET search_path = public, pg_temp AS $$
DECLARE v_count integer;
BEGIN
  PERFORM 1 FROM public.businesses WHERE id = p_business_id FOR NO KEY UPDATE;
  UPDATE public.merchant_alert_agreements a SET revoked_at = clock_timestamp(), revoked_reason = 'switched_off'
    FROM public.merchant_notification_recipients r
   WHERE r.business_id = p_business_id AND r.is_owner AND r.revoked_at IS NULL
     AND a.business_id = p_business_id AND a.address = r.address AND a.revoked_at IS NULL;
  UPDATE public.merchant_notification_recipients SET enabled = false, verified_at = NULL, consent_version = NULL, revoked_at = clock_timestamp()
   WHERE business_id = p_business_id AND is_owner AND revoked_at IS NULL;
  GET DIAGNOSTICS v_count = ROW_COUNT;
  RETURN v_count;
END $$;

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

-- Business-wide Settings switch for each kind (F11).
CREATE OR REPLACE FUNCTION public.svc_merchant_alert_pref_key(p_kind text) RETURNS text
LANGUAGE sql IMMUTABLE SECURITY INVOKER SET search_path = public, pg_temp AS $$
  SELECT CASE
    WHEN p_kind IN ('new_booking','new_appointment') THEN 'new_booking'
    WHEN p_kind IN ('subscription_signup','renewal_failed') THEN 'subscription_membership'
    ELSE p_kind
  END
$$;

-- Alerts the #511 trigger does not capture (Q9 = A). One row per eligible recipient; the
-- event key makes a repeat (retry, duplicate webhook, second code path) a no-op (F31).
CREATE OR REPLACE FUNCTION public.svc_enqueue_merchant_alert(
  p_business_id uuid, p_kind text, p_source_table text, p_source_id uuid, p_event_key text,
  p_title text, p_reference text, p_detail text
) RETURNS uuid[] LANGUAGE plpgsql SECURITY INVOKER SET search_path = public, pg_temp AS $$
DECLARE v_box text := public.svc_merchant_alert_box(p_kind); v_source uuid := p_source_id; v_src jsonb; v_owner_biz uuid; v_ids uuid[];
BEGIN
  IF v_box IS NULL OR p_event_key IS NULL OR char_length(p_event_key) NOT BETWEEN 3 AND 200
     OR p_source_table NOT IN ('orders','bookings','reservations','payments','alert_events') THEN
    RAISE EXCEPTION 'Invalid merchant alert';
  END IF;
  IF p_source_table = 'alert_events' THEN
    v_source := md5(p_business_id::text || ':' || p_event_key)::uuid;
  ELSE
    IF v_source IS NULL THEN RAISE EXCEPTION 'Merchant alert source required'; END IF;
    EXECUTE format('SELECT to_jsonb(s) FROM public.%I s WHERE id = $1', p_source_table) INTO v_src USING v_source;
    IF v_src IS NULL THEN RETURN ARRAY[]::uuid[]; END IF;
    IF p_source_table = 'payments' THEN
      v_owner_biz := COALESCE((v_src->>'business_id')::uuid,
        (SELECT business_id FROM public.orders WHERE id = (v_src->>'order_id')::uuid),
        (SELECT business_id FROM public.bookings WHERE id = (v_src->>'booking_id')::uuid),
        (SELECT business_id FROM public.reservations WHERE id = (v_src->>'reservation_id')::uuid));
    ELSE
      v_owner_biz := (v_src->>'business_id')::uuid;
    END IF;
    -- Never alert (or bill) a business for another business's record.
    IF v_owner_biz IS DISTINCT FROM p_business_id THEN RETURN ARRAY[]::uuid[]; END IF;
  END IF;
  WITH inserted AS (
    INSERT INTO public.merchant_notification_deliveries
      (business_id, recipient_id, channel, address, whatsapp_channel_id, consent_verified_at, event, source_table, source_id, payload, alert_kind, event_key)
    SELECT p_business_id, r.id, r.channel, r.address, r.whatsapp_channel_id, r.verified_at,
           v_box, p_source_table, v_source,
           jsonb_build_object('title', left(p_title, 120), 'reference', left(p_reference, 120), 'detail', left(p_detail, 300)),
           p_kind, p_event_key
      FROM public.merchant_notification_recipients r
     WHERE r.business_id = p_business_id AND r.enabled AND r.revoked_at IS NULL AND r.verified_at IS NOT NULL
       AND r.consent_version = 'merchant-alerts-v1'
       AND (CASE WHEN v_box = 'owner_only' THEN r.is_owner AND r.channel = 'whatsapp' ELSE (r.is_owner OR v_box = ANY(r.events)) END)
    ON CONFLICT DO NOTHING
    RETURNING id
  ) SELECT COALESCE(array_agg(id), ARRAY[]::uuid[]) INTO v_ids FROM inserted;
  RETURN v_ids;
END $$;

-- Claim one specific queued row (inline delivery right after enqueue). The every-minute
-- dispatcher picks up anything an inline attempt leaves pending.
CREATE OR REPLACE FUNCTION public.svc_claim_merchant_alert(p_id uuid) RETURNS jsonb
LANGUAGE plpgsql SECURITY INVOKER SET search_path = public, extensions, pg_temp AS $$
DECLARE d public.merchant_notification_deliveries;
BEGIN
  SELECT * INTO d FROM public.merchant_notification_deliveries
   WHERE id = p_id AND state = 'pending' AND available_at <= now() AND attempts < 5 FOR UPDATE SKIP LOCKED;
  IF NOT FOUND THEN RETURN NULL; END IF;
  UPDATE public.merchant_notification_deliveries SET state = 'claimed', claim_token = gen_random_uuid(),
         lease_until = now() + interval '2 minutes', attempts = attempts + 1
   WHERE id = d.id RETURNING * INTO d;
  RETURN to_jsonb(d);
END $$;

-- The dispatch fence for paid alerts. Same recipient and source checks as M513's fence, plus
-- the paid-alert rules; no monthly cap and no allowance reservation (F14, F17). Returns the
-- config version, cost and currency it checked, so the send pins them on the attempt and billing
-- refuses (uncharged) if any of them changes before authorization (S12).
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

-- Proven zero-emission transient failure: back to pending. No allowance to return (F14).
CREATE OR REPLACE FUNCTION public.svc_recover_merchant_alert_pre_emission(p_id uuid, p_claim_token uuid) RETURNS boolean
LANGUAGE plpgsql SECURITY INVOKER SET search_path = public, pg_temp AS $$
BEGIN
  UPDATE public.merchant_notification_deliveries
     SET state = CASE WHEN attempts >= 5 THEN 'failed' ELSE 'pending' END, reason = 'transient_pre_emission',
         dispatched_at = NULL, claim_token = NULL, lease_until = NULL, available_at = now() + interval '5 minutes'
   WHERE id = p_id AND p_claim_token IS NOT NULL AND claim_token = p_claim_token AND state = 'dispatched' AND channel = 'whatsapp';
  RETURN FOUND;
END $$;

-- F12 item 8: a new paid customer subscription/membership (merchant's customer, not Waaiio's
-- own plan) alerts once, when it first becomes active. Resuming a paused one, or a recovered
-- renewal, does not. The merchant's write always succeeds (Owner decision 2026-11-05, M511).
CREATE OR REPLACE FUNCTION private.capture_subscription_signup_alert() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path = '' AS $$
BEGIN
  IF NEW.status <> 'active' OR COALESCE(NEW.amount, 0) <= 0
     OR (TG_OP = 'UPDATE' AND OLD.status IS DISTINCT FROM 'pending') THEN
    RETURN NEW;
  END IF;
  BEGIN
    PERFORM public.svc_enqueue_merchant_alert(NEW.business_id, 'subscription_signup', 'alert_events', NULL,
      'signup:' || NEW.id, 'New subscription',
      COALESCE(NULLIF(btrim(NEW.customer_name), ''), 'A customer'),
      'A customer started a paid subscription. View your dashboard for details.');
  EXCEPTION WHEN OTHERS THEN
    RAISE WARNING 'subscription alert capture skipped for %: %', NEW.id, SQLSTATE;
  END;
  RETURN NEW;
END $$;
REVOKE ALL ON FUNCTION private.capture_subscription_signup_alert() FROM PUBLIC, anon, authenticated, service_role;
DROP TRIGGER IF EXISTS merchant_subscription_signup_alert ON public.customer_subscriptions;
CREATE TRIGGER merchant_subscription_signup_alert AFTER INSERT OR UPDATE OF status ON public.customer_subscriptions
  FOR EACH ROW EXECUTE FUNCTION private.capture_subscription_signup_alert();

-- Q16 = A: a ticket sale belongs to the Payments box. The M511 capture picks recipients by the
-- Bookings box for a confirmed ticket booking (the classifier then moves the row to Payments), so
-- an extra recipient with Payments but not Bookings would miss a free ticket (paid tickets reach
-- them through the payment row). This adds exactly those recipients. Writes never fail (M511).
CREATE OR REPLACE FUNCTION private.capture_ticket_sale_payments_box() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path = '' AS $$
BEGIN
  IF NEW.flow_type IS DISTINCT FROM 'ticketing' OR NEW.status IS DISTINCT FROM 'confirmed'
     OR (TG_OP = 'UPDATE' AND OLD.status = 'confirmed') THEN
    RETURN NEW;
  END IF;
  BEGIN
    INSERT INTO public.merchant_notification_deliveries
      (business_id, recipient_id, channel, address, whatsapp_channel_id, consent_verified_at, event, source_table, source_id, payload, alert_kind)
    SELECT NEW.business_id, r.id, r.channel, r.address, r.whatsapp_channel_id, r.verified_at, 'payment', 'bookings', NEW.id,
           jsonb_build_object('title', 'Ticket sale', 'reference', COALESCE(NEW.reference_code, NEW.id::text),
                              'detail', 'View your dashboard for the ticket and customer details.'),
           'new_ticket_sale'
      FROM public.merchant_notification_recipients r
     WHERE r.business_id = NEW.business_id AND r.enabled AND r.revoked_at IS NULL AND r.verified_at IS NOT NULL
       AND r.consent_version = 'merchant-alerts-v1' AND NOT r.is_owner
       AND 'payment' = ANY(r.events) AND NOT 'booking' = ANY(r.events)
    ON CONFLICT DO NOTHING;
  EXCEPTION WHEN OTHERS THEN
    RAISE WARNING 'ticket alert capture skipped for %: %', NEW.id, SQLSTATE;
  END;
  RETURN NEW;
END $$;
REVOKE ALL ON FUNCTION private.capture_ticket_sale_payments_box() FROM PUBLIC, anon, authenticated, service_role;
DROP TRIGGER IF EXISTS merchant_ticket_sale_payments_box ON public.bookings;
CREATE TRIGGER merchant_ticket_sale_payments_box AFTER INSERT OR UPDATE ON public.bookings
  FOR EACH ROW EXECUTE FUNCTION private.capture_ticket_sale_payments_box();

REVOKE ALL ON FUNCTION public.svc_merchant_alert_price(uuid), public.svc_record_merchant_alert_agreement(uuid, uuid, text, text, text, integer, text, uuid, boolean),
  public.svc_merchant_alerts_off(uuid), public.svc_merchant_alert_box(text), public.svc_merchant_alert_pref_key(text),
  public.svc_enqueue_merchant_alert(uuid, text, text, uuid, text, text, text, text), public.svc_claim_merchant_alert(uuid),
  public.svc_fence_merchant_alert(uuid, uuid), public.svc_recover_merchant_alert_pre_emission(uuid, uuid)
  FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.svc_merchant_alert_price(uuid), public.svc_record_merchant_alert_agreement(uuid, uuid, text, text, text, integer, text, uuid, boolean),
  public.svc_merchant_alerts_off(uuid), public.svc_merchant_alert_box(text), public.svc_merchant_alert_pref_key(text),
  public.svc_enqueue_merchant_alert(uuid, text, text, uuid, text, text, text, text), public.svc_claim_merchant_alert(uuid),
  public.svc_fence_merchant_alert(uuid, uuid), public.svc_recover_merchant_alert_pre_emission(uuid, uuid)
  TO service_role;

-- Self-check
DO $verify_562$
DECLARE sig text; fid oid; r text; cfg text[];
BEGIN
  IF NOT (SELECT relrowsecurity FROM pg_class WHERE oid = 'public.merchant_alert_agreements'::regclass) THEN
    RAISE EXCEPTION 'M562: RLS is off on merchant_alert_agreements';
  END IF;
  FOREACH r IN ARRAY ARRAY['anon', 'authenticated'] LOOP
    IF has_table_privilege(r, 'public.merchant_alert_agreements', 'INSERT') OR has_table_privilege(r, 'public.merchant_alert_agreements', 'UPDATE')
       OR has_table_privilege(r, 'public.merchant_alert_agreements', 'DELETE') THEN
      RAISE EXCEPTION 'M562: % can write merchant_alert_agreements', r;
    END IF;
  END LOOP;
  IF has_table_privilege('anon', 'public.merchant_alert_agreements', 'SELECT') THEN RAISE EXCEPTION 'M562: anon can read agreements'; END IF;
  FOREACH sig IN ARRAY ARRAY[
    'public.svc_merchant_alert_price(uuid)',
    'public.svc_record_merchant_alert_agreement(uuid,uuid,text,text,text,integer,text,uuid,boolean)',
    'public.svc_merchant_alerts_off(uuid)', 'public.svc_merchant_alert_box(text)', 'public.svc_merchant_alert_pref_key(text)',
    'public.svc_enqueue_merchant_alert(uuid,text,text,uuid,text,text,text,text)', 'public.svc_claim_merchant_alert(uuid)',
    'public.svc_fence_merchant_alert(uuid,uuid)', 'public.svc_recover_merchant_alert_pre_emission(uuid,uuid)'] LOOP
    fid := to_regprocedure(sig);
    IF fid IS NULL THEN RAISE EXCEPTION 'M562: missing %', sig; END IF;
    IF (SELECT prosecdef FROM pg_proc WHERE oid = fid) THEN RAISE EXCEPTION 'M562: % is SECURITY DEFINER', sig; END IF;
    SELECT proconfig INTO cfg FROM pg_proc WHERE oid = fid;
    -- svc_claim_merchant_alert also has extensions (gen_random_uuid, release-gate lint).
    IF NOT COALESCE((CASE WHEN sig = 'public.svc_claim_merchant_alert(uuid)' THEN 'search_path=public, extensions, pg_temp' ELSE 'search_path=public, pg_temp' END) = ANY(cfg), false) THEN
      RAISE EXCEPTION 'M562: search_path for %', sig;
    END IF;
    IF has_function_privilege('anon', fid, 'EXECUTE') OR has_function_privilege('authenticated', fid, 'EXECUTE')
       OR EXISTS (SELECT 1 FROM aclexplode(COALESCE((SELECT proacl FROM pg_proc WHERE oid = fid), acldefault('f', (SELECT proowner FROM pg_proc WHERE oid = fid)))) a
                  WHERE a.grantee = 0 AND a.privilege_type = 'EXECUTE') THEN
      RAISE EXCEPTION 'M562: public execution for %', sig;
    END IF;
    IF NOT has_function_privilege('service_role', fid, 'EXECUTE') THEN RAISE EXCEPTION 'M562: service_role cannot execute %', sig; END IF;
  END LOOP;
  IF (SELECT prosecdef FROM pg_proc WHERE oid = 'private.merchant_delivery_classify()'::regprocedure)
     OR has_function_privilege('authenticated', 'private.merchant_delivery_classify()', 'EXECUTE') THEN
    RAISE EXCEPTION 'M562: classify trigger function attributes';
  END IF;
  SELECT proconfig INTO cfg FROM pg_proc WHERE oid = 'private.capture_subscription_signup_alert()'::regprocedure;
  IF NOT (SELECT prosecdef FROM pg_proc WHERE oid = 'private.capture_subscription_signup_alert()'::regprocedure)
     OR NOT COALESCE('search_path=""' = ANY(cfg), false)
     OR has_function_privilege('service_role', 'private.capture_subscription_signup_alert()', 'EXECUTE')
     OR has_function_privilege('authenticated', 'private.capture_subscription_signup_alert()', 'EXECUTE') THEN
    RAISE EXCEPTION 'M562: subscription alert trigger function attributes';
  END IF;
  SELECT proconfig INTO cfg FROM pg_proc WHERE oid = 'private.capture_ticket_sale_payments_box()'::regprocedure;
  IF NOT (SELECT prosecdef FROM pg_proc WHERE oid = 'private.capture_ticket_sale_payments_box()'::regprocedure)
     OR NOT COALESCE('search_path=""' = ANY(cfg), false)
     OR has_function_privilege('service_role', 'private.capture_ticket_sale_payments_box()', 'EXECUTE')
     OR has_function_privilege('authenticated', 'private.capture_ticket_sale_payments_box()', 'EXECUTE')
     OR NOT EXISTS (SELECT 1 FROM pg_trigger WHERE tgrelid = 'public.bookings'::regclass
                    AND tgname = 'merchant_ticket_sale_payments_box' AND NOT tgisinternal AND tgenabled = 'O') THEN
    RAISE EXCEPTION 'M562: ticket sale trigger attributes';
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_trigger WHERE tgrelid = 'public.customer_subscriptions'::regclass
                 AND tgname = 'merchant_subscription_signup_alert' AND NOT tgisinternal AND tgenabled = 'O') THEN
    RAISE EXCEPTION 'M562: subscription alert trigger missing';
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_trigger WHERE tgrelid = 'public.merchant_notification_deliveries'::regclass
                 AND tgname = 'merchant_delivery_classify' AND NOT tgisinternal AND tgenabled = 'O') THEN
    RAISE EXCEPTION 'M562: classify trigger missing';
  END IF;
END $verify_562$;

COMMIT;
