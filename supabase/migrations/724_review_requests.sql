-- M724: WhatsApp review requests (#1729 r7, Owner-approved 2027-01-01).
--
-- §1. review_requests: one review request per completed order or booking (S2, F6).
--     RLS on with no client policies (DB-003); service_role only. The phone_key is the
--     server-normalized phone (customerPhoneBlockKey), so the 30-day limit (Q3) holds whether or
--     not the phone was written with '+'. A request with no usable phone is stored 'skipped' /
--     'no_phone' and never locked on an empty key.
-- §2. Functions (claim -> dispatched barrier -> outcome, the M361 design), so a send is at most once:
--     svc_review_request_schedule, svc_review_request_claim, svc_review_request_mark_dispatched,
--     svc_review_request_outcome. The claim takes a transaction advisory lock on
--     business + phone_key (M715 pattern) and skips with 'asked_recently' when the customer had a
--     request from this shop (claiming, dispatched, sent or indeterminate) in the last 30 days.
-- §3. One rating per order and per booking on customer_feedback (S3, F9).
-- §4. New merchant alert kind 'new_review' (S17): the alert_kind CHECK, the box mapping
--     (svc_merchant_alert_box, latest M562) and the WhatsApp-off default list in
--     svc_record_merchant_alert_agreement (latest M563). Both functions are rewritten in place with
--     their exact attributes and grants (DB-002): SECURITY INVOKER, SET search_path = public, pg_temp;
--     EXECUTE service_role only. Their bodies are M562/M563's, with only 'new_review' added.
--
-- No SECURITY DEFINER. No payment, fee, payout, refund or settlement change. No existing row is
-- changed. §3 fails if production already holds two ratings for one order or booking: the
-- read-only duplicate count is on the production-apply checklist. Rollback:
-- docs/ops/724-review-requests-rollback.sql. Must ship before the app code that calls §2.
BEGIN;

-- §1
CREATE TABLE IF NOT EXISTS public.review_requests (
  id                  uuid        PRIMARY KEY DEFAULT gen_random_uuid(),
  business_id         uuid        NOT NULL REFERENCES public.businesses(id) ON DELETE CASCADE,
  order_id            uuid        REFERENCES public.orders(id) ON DELETE CASCADE,
  booking_id          uuid        REFERENCES public.bookings(id) ON DELETE CASCADE,
  customer_phone      text        NOT NULL,
  phone_key           text,
  due_at              timestamptz NOT NULL,
  status              text        NOT NULL DEFAULT 'scheduled',
  claim_token         uuid,
  claimed_at          timestamptz,
  dispatched_at       timestamptz,
  finished_at         timestamptz,
  reason              text,
  provider_message_id text,
  created_at          timestamptz NOT NULL DEFAULT now(),
  updated_at          timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT review_requests_one_source CHECK ((order_id IS NULL) <> (booking_id IS NULL)),
  CONSTRAINT review_requests_status_check CHECK (status IN
    ('scheduled', 'claiming', 'dispatched', 'sent', 'failed', 'skipped', 'indeterminate')),
  CONSTRAINT review_requests_phone_key_check CHECK (phone_key IS NOT NULL OR status = 'skipped')
);
CREATE UNIQUE INDEX IF NOT EXISTS review_requests_one_per_order ON public.review_requests (order_id) WHERE order_id IS NOT NULL;
CREATE UNIQUE INDEX IF NOT EXISTS review_requests_one_per_booking ON public.review_requests (booking_id) WHERE booking_id IS NOT NULL;
CREATE INDEX IF NOT EXISTS review_requests_due ON public.review_requests (due_at) WHERE status = 'scheduled';
CREATE INDEX IF NOT EXISTS review_requests_recent ON public.review_requests (business_id, phone_key, claimed_at)
  WHERE status IN ('claiming', 'dispatched', 'sent', 'indeterminate');
ALTER TABLE public.review_requests ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON TABLE public.review_requests FROM PUBLIC, anon, authenticated;
GRANT SELECT, INSERT, UPDATE ON TABLE public.review_requests TO service_role;

-- §2. Creates the request for one completed order or booking (F2: an order marked Delivered, a
-- booking marked Completed or checked out). The source must belong to the business. A second call
-- for the same order or booking changes nothing (F6).
CREATE OR REPLACE FUNCTION public.svc_review_request_schedule(
  p_business_id uuid, p_order_id uuid, p_booking_id uuid, p_customer_phone text, p_phone_key text, p_due_at timestamptz
) RETURNS jsonb LANGUAGE plpgsql SECURITY INVOKER SET search_path = public, pg_temp AS $$
DECLARE v_owner uuid; v_done boolean; v_key text := NULLIF(btrim(COALESCE(p_phone_key, '')), ''); v_id uuid;
BEGIN
  IF p_business_id IS NULL OR p_due_at IS NULL OR NULLIF(btrim(COALESCE(p_customer_phone, '')), '') IS NULL
     OR (p_order_id IS NULL) = (p_booking_id IS NULL) THEN
    RETURN jsonb_build_object('scheduled', false, 'reason', 'invalid_request');
  END IF;
  IF p_order_id IS NOT NULL THEN
    SELECT business_id, status = 'delivered' INTO v_owner, v_done FROM public.orders WHERE id = p_order_id;
  ELSE
    SELECT business_id, (status = 'completed' OR (checked_out_at IS NOT NULL AND status NOT IN ('cancelled', 'no_show')))
      INTO v_owner, v_done FROM public.bookings WHERE id = p_booking_id;
  END IF;
  IF v_owner IS NULL OR v_owner IS DISTINCT FROM p_business_id THEN
    RETURN jsonb_build_object('scheduled', false, 'reason', 'cross_business_denied');
  END IF;
  -- F2 (Owner Q2 = A): only an order marked Delivered, or a booking marked Completed or checked out.
  IF NOT COALESCE(v_done, false) THEN
    RETURN jsonb_build_object('scheduled', false, 'reason', 'not_completed');
  END IF;
  INSERT INTO public.review_requests (business_id, order_id, booking_id, customer_phone, phone_key, due_at, status, reason, finished_at)
  VALUES (p_business_id, p_order_id, p_booking_id, btrim(p_customer_phone), v_key, p_due_at,
          CASE WHEN v_key IS NULL THEN 'skipped' ELSE 'scheduled' END,
          CASE WHEN v_key IS NULL THEN 'no_phone' END,
          CASE WHEN v_key IS NULL THEN now() END)
  ON CONFLICT DO NOTHING
  RETURNING id INTO v_id;
  IF v_id IS NULL THEN
    RETURN jsonb_build_object('scheduled', false, 'reason', 'exists');
  END IF;
  RETURN jsonb_build_object('scheduled', v_key IS NOT NULL, 'id', v_id,
    'status', CASE WHEN v_key IS NULL THEN 'skipped' ELSE 'scheduled' END,
    'reason', CASE WHEN v_key IS NULL THEN 'no_phone' END);
END $$;

-- Claims a due request. One claimer per shop + customer at a time (advisory lock on
-- business + phone_key); a customer asked by this shop in the last 30 days is skipped (Q3).
-- A claim left 'claiming' for 10 minutes (the claimer died before the send barrier) may be
-- claimed again; a 'dispatched' request is never claimed again.
CREATE OR REPLACE FUNCTION public.svc_review_request_claim(p_request_id uuid) RETURNS jsonb
LANGUAGE plpgsql SECURITY INVOKER SET search_path = public, pg_temp AS $$
DECLARE r public.review_requests; v_token uuid;
BEGIN
  SELECT * INTO r FROM public.review_requests WHERE id = p_request_id;
  IF NOT FOUND THEN RETURN jsonb_build_object('claimed', false, 'reason', 'not_found'); END IF;
  IF r.phone_key IS NULL THEN RETURN jsonb_build_object('claimed', false, 'reason', 'not_scheduled'); END IF;
  PERFORM pg_catalog.pg_advisory_xact_lock(pg_catalog.hashtextextended('review_request:' || r.business_id::text || ':' || r.phone_key, 0));
  SELECT * INTO r FROM public.review_requests WHERE id = p_request_id FOR UPDATE;
  IF NOT (r.status = 'scheduled' OR (r.status = 'claiming' AND r.claimed_at < now() - interval '10 minutes')) THEN
    RETURN jsonb_build_object('claimed', false, 'reason', 'not_scheduled', 'status', r.status);
  END IF;
  IF r.due_at > now() THEN
    RETURN jsonb_build_object('claimed', false, 'reason', 'not_due');
  END IF;
  IF EXISTS (SELECT 1 FROM public.review_requests o
              WHERE o.business_id = r.business_id AND o.phone_key = r.phone_key AND o.id <> r.id
                AND o.status IN ('claiming', 'dispatched', 'sent', 'indeterminate')
                AND o.claimed_at > now() - interval '30 days') THEN
    UPDATE public.review_requests SET status = 'skipped', reason = 'asked_recently', claim_token = NULL,
           finished_at = now(), updated_at = now() WHERE id = r.id;
    RETURN jsonb_build_object('claimed', false, 'reason', 'asked_recently');
  END IF;
  v_token := gen_random_uuid();
  UPDATE public.review_requests SET status = 'claiming', claim_token = v_token, claimed_at = now(), updated_at = now()
   WHERE id = r.id;
  RETURN jsonb_build_object('claimed', true, 'claim_token', v_token, 'id', r.id, 'business_id', r.business_id,
    'order_id', r.order_id, 'booking_id', r.booking_id, 'customer_phone', r.customer_phone);
END $$;

-- The send barrier: only the current claimer moves 'claiming' to 'dispatched', just before sending.
CREATE OR REPLACE FUNCTION public.svc_review_request_mark_dispatched(p_request_id uuid, p_claim_token uuid) RETURNS jsonb
LANGUAGE plpgsql SECURITY INVOKER SET search_path = public, pg_temp AS $$
BEGIN
  UPDATE public.review_requests SET status = 'dispatched', dispatched_at = now(), updated_at = now()
   WHERE id = p_request_id AND status = 'claiming' AND claim_token = p_claim_token;
  IF NOT FOUND THEN RETURN jsonb_build_object('dispatched', false, 'reason', 'not_claimed'); END IF;
  RETURN jsonb_build_object('dispatched', true);
END $$;

-- Records the result. Before the barrier ('claiming'): 'skipped' or 'failed' (a pre-send refusal).
-- After it ('dispatched'): 'sent', 'failed' or 'indeterminate'. Nothing is ever retried.
CREATE OR REPLACE FUNCTION public.svc_review_request_outcome(
  p_request_id uuid, p_claim_token uuid, p_status text, p_reason text, p_provider_message_id text
) RETURNS jsonb LANGUAGE plpgsql SECURITY INVOKER SET search_path = public, pg_temp AS $$
BEGIN
  UPDATE public.review_requests
     SET status = p_status, reason = NULLIF(left(btrim(COALESCE(p_reason, '')), 200), ''),
         provider_message_id = NULLIF(left(btrim(COALESCE(p_provider_message_id, '')), 200), ''),
         finished_at = now(), updated_at = now()
   WHERE id = p_request_id AND claim_token = p_claim_token
     AND ((status = 'claiming' AND p_status IN ('skipped', 'failed'))
       OR (status = 'dispatched' AND p_status IN ('sent', 'failed', 'indeterminate')));
  IF NOT FOUND THEN RETURN jsonb_build_object('recorded', false, 'reason', 'invalid_transition'); END IF;
  RETURN jsonb_build_object('recorded', true);
END $$;

REVOKE ALL ON FUNCTION public.svc_review_request_schedule(uuid, uuid, uuid, text, text, timestamptz),
  public.svc_review_request_claim(uuid), public.svc_review_request_mark_dispatched(uuid, uuid),
  public.svc_review_request_outcome(uuid, uuid, text, text, text) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.svc_review_request_schedule(uuid, uuid, uuid, text, text, timestamptz),
  public.svc_review_request_claim(uuid), public.svc_review_request_mark_dispatched(uuid, uuid),
  public.svc_review_request_outcome(uuid, uuid, text, text, text) TO service_role;

-- §3
CREATE UNIQUE INDEX IF NOT EXISTS customer_feedback_one_per_booking ON public.customer_feedback (booking_id) WHERE booking_id IS NOT NULL;
CREATE UNIQUE INDEX IF NOT EXISTS customer_feedback_one_per_order ON public.customer_feedback (order_id) WHERE order_id IS NOT NULL;

-- §4
ALTER TABLE public.merchant_notification_deliveries DROP CONSTRAINT IF EXISTS merchant_notification_deliveries_alert_kind_check;
ALTER TABLE public.merchant_notification_deliveries ADD CONSTRAINT merchant_notification_deliveries_alert_kind_check
  CHECK (alert_kind IS NULL OR alert_kind IN ('new_order', 'new_booking', 'new_appointment', 'payment_received',
    'new_ticket_sale', 'new_donation', 'new_invoice_payment', 'subscription_signup', 'renewal_failed',
    'booking_cancelled', 'refund_request', 'new_inquiry', 'new_queue_checkin', 'low_stock', 'new_review'));

-- Box each alert kind belongs to (Q16 = A). 'owner_only' kinds never reach an extra recipient.
CREATE OR REPLACE FUNCTION public.svc_merchant_alert_box(p_kind text) RETURNS text
LANGUAGE sql IMMUTABLE SECURITY INVOKER SET search_path = public, pg_temp AS $$
  SELECT CASE
    WHEN p_kind = 'new_order' THEN 'sale'
    WHEN p_kind IN ('payment_received','new_invoice_payment','new_donation','new_ticket_sale','subscription_signup','renewal_failed','refund_request') THEN 'payment'
    WHEN p_kind = 'new_appointment' THEN 'appointment'
    WHEN p_kind IN ('new_booking','booking_cancelled') THEN 'booking'
    WHEN p_kind IN ('new_inquiry','new_queue_checkin','low_stock','new_review') THEN 'owner_only'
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
    FOREACH v_key IN ARRAY ARRAY['new_inquiry','new_queue_checkin','booking_cancelled','refund_request','low_stock','new_review'] LOOP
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

-- Self-check
DO $verify_724$
DECLARE sig text; fid oid; cfg text[];
BEGIN
  IF NOT (SELECT relrowsecurity FROM pg_class WHERE oid = 'public.review_requests'::regclass) THEN
    RAISE EXCEPTION 'M724: RLS is off on review_requests';
  END IF;
  IF EXISTS (SELECT 1 FROM pg_policies WHERE schemaname = 'public' AND tablename = 'review_requests') THEN
    RAISE EXCEPTION 'M724: review_requests has a client policy';
  END IF;
  FOREACH sig IN ARRAY ARRAY['SELECT', 'INSERT', 'UPDATE', 'DELETE'] LOOP
    IF has_table_privilege('anon', 'public.review_requests', sig) OR has_table_privilege('authenticated', 'public.review_requests', sig) THEN
      RAISE EXCEPTION 'M724: API roles have % on review_requests', sig;
    END IF;
  END LOOP;
  IF to_regclass('public.customer_feedback_one_per_booking') IS NULL OR to_regclass('public.customer_feedback_one_per_order') IS NULL
     OR to_regclass('public.review_requests_one_per_order') IS NULL OR to_regclass('public.review_requests_one_per_booking') IS NULL THEN
    RAISE EXCEPTION 'M724: a unique index is missing';
  END IF;
  IF pg_get_constraintdef((SELECT oid FROM pg_constraint WHERE conname = 'merchant_notification_deliveries_alert_kind_check'
       AND conrelid = 'public.merchant_notification_deliveries'::regclass)) NOT LIKE '%new_review%' THEN
    RAISE EXCEPTION 'M724: alert_kind CHECK lacks new_review';
  END IF;
  IF public.svc_merchant_alert_box('new_review') IS DISTINCT FROM 'owner_only' THEN
    RAISE EXCEPTION 'M724: new_review is not an owner-only alert';
  END IF;
  FOREACH sig IN ARRAY ARRAY['public.svc_review_request_schedule(uuid,uuid,uuid,text,text,timestamp with time zone)',
    'public.svc_review_request_claim(uuid)', 'public.svc_review_request_mark_dispatched(uuid,uuid)',
    'public.svc_review_request_outcome(uuid,uuid,text,text,text)', 'public.svc_merchant_alert_box(text)',
    'public.svc_record_merchant_alert_agreement(uuid,uuid,text,text,text,integer,text,uuid,boolean)'] LOOP
    fid := to_regprocedure(sig);
    IF fid IS NULL THEN RAISE EXCEPTION 'M724: missing %', sig; END IF;
    SELECT proconfig INTO cfg FROM pg_proc WHERE oid = fid;
    IF (SELECT prosecdef FROM pg_proc WHERE oid = fid) OR NOT COALESCE('search_path=public, pg_temp' = ANY(cfg), false) THEN
      RAISE EXCEPTION 'M724: attributes of %', sig;
    END IF;
    IF has_function_privilege('anon', fid, 'EXECUTE') OR has_function_privilege('authenticated', fid, 'EXECUTE')
       OR EXISTS (SELECT 1 FROM aclexplode(COALESCE((SELECT proacl FROM pg_proc WHERE oid = fid), acldefault('f', (SELECT proowner FROM pg_proc WHERE oid = fid)))) a
                  WHERE a.grantee = 0 AND a.privilege_type = 'EXECUTE')
       OR NOT has_function_privilege('service_role', fid, 'EXECUTE') THEN
      RAISE EXCEPTION 'M724: grants of %', sig;
    END IF;
  END LOOP;
  fid := 'public.svc_merchant_alert_box(text)'::regprocedure;
  IF (SELECT provolatile FROM pg_proc WHERE oid = fid) <> 'i'
     OR (SELECT l.lanname FROM pg_proc p JOIN pg_language l ON l.oid = p.prolang WHERE p.oid = fid) <> 'sql' THEN
    RAISE EXCEPTION 'M724: svc_merchant_alert_box must stay IMMUTABLE sql';
  END IF;
  IF (SELECT l.lanname FROM pg_proc p JOIN pg_language l ON l.oid = p.prolang
       WHERE p.oid = 'public.svc_record_merchant_alert_agreement(uuid,uuid,text,text,text,integer,text,uuid,boolean)'::regprocedure) <> 'plpgsql' THEN
    RAISE EXCEPTION 'M724: svc_record_merchant_alert_agreement must stay plpgsql';
  END IF;
END $verify_724$;

COMMIT;
