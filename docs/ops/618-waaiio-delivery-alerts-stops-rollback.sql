-- Rollback of M618 (Waaiio Delivery PR-5b: desk alerts, stop conditions, reconciliation, Owner report). NOT a
-- migration: copy into a new, reviewed migration with its own number, catalog delta and Owner approval.
--
-- READ FIRST:
--   * Revert the app first: it calls the public.svc_wda_* / svc_wds_* / svc_wdo_* / svc_wdj_customer_report functions.
--   * Refused while a stop is open (a rollback must not quietly restart Waaiio Delivery) or while a
--     delivery_stop_clear / delivery_report_settings step-up row exists. The seven M618 tables are dropped (take a
--     copy first: alerts, stops and reconciliations are records).
--   * Run this before any rollback of M617.
--   * private.wd_quote_context goes back to M603's body (no 'paused' blocker); the step-up list goes back to M617's.
-- Proof: on a replay without M618, applying M618 and then this file leaves the catalog of public and private equal to
-- before; the CI step "Waaiio Delivery PR-5b alerts and stops (M618)" checks it, and that M618 re-applies.
BEGIN;

DO $r618$
BEGIN
  IF to_regclass('public.waaiio_delivery_stops') IS NOT NULL
     AND EXISTS (SELECT 1 FROM public.waaiio_delivery_stops WHERE cleared_at IS NULL) THEN
    RAISE EXCEPTION 'M618 rollback: a stop is open';
  END IF;
  IF EXISTS (SELECT 1 FROM public.admin_step_up_authorizations
              WHERE action_type IN ('delivery_stop_clear', 'delivery_report_settings')) THEN
    RAISE EXCEPTION 'M618 rollback: delivery_stop_clear / delivery_report_settings step-up rows exist';
  END IF;
END $r618$;

DROP TRIGGER IF EXISTS waaiio_delivery_job_events_alert ON public.waaiio_delivery_job_events;
DROP TRIGGER IF EXISTS delivery_outbox_wd_report_offer ON public.delivery_outbox;
-- Report-offer rows not yet sent would have no sender branch after the app is reverted.
DELETE FROM public.delivery_outbox WHERE kind = 'wd_customer_report_offer' AND done_at IS NULL;

DROP FUNCTION IF EXISTS public.svc_wda_claim(integer, integer), public.svc_wda_record(bigint, uuid, text, boolean),
  public.svc_wda_email_claim(integer), public.svc_wda_email_record(bigint, boolean),
  public.svc_wda_number_start(uuid, text, text), public.svc_wda_number_confirm(uuid, text),
  public.svc_wda_number_opt(uuid, boolean), public.svc_wda_number_get(uuid), public.svc_wds_check(),
  public.svc_wds_desk_stop(uuid, text, uuid, text), public.svc_wds_clear(uuid, text, uuid, uuid, text, text),
  public.svc_wdj_customer_report(text, text, text), public.svc_wds_reconcile(), public.svc_wdo_report_claim(timestamptz),
  public.svc_wdo_report_sent(date, boolean), public.svc_wdo_settings_set(uuid, text, uuid, text, integer, text),
  public.svc_wdo_settings_get();
DROP FUNCTION IF EXISTS private.wda_claim(integer, integer), private.wda_record(bigint, uuid, text, boolean),
  private.wda_email_claim(integer), private.wda_email_record(bigint, boolean),
  private.wda_number_start(uuid, text, text), private.wda_number_confirm(uuid, text),
  private.wda_number_opt(uuid, boolean), private.wda_number_get(uuid), private.wds_check(),
  private.wds_desk_stop(uuid, text, uuid, text), private.wds_clear(uuid, text, uuid, uuid, text, text),
  private.wdj_customer_report(text, text, text), private.wds_reconcile(), private.wdo_report_claim(timestamptz),
  private.wdo_report_sent(date, boolean), private.wdo_settings_set(uuid, text, uuid, text, integer, text),
  private.wdo_settings_get(), private.wda_on_job_event(), private.wdj_report_offer_queue();

-- M603's quote context, before the helpers it no longer calls are dropped.
CREATE OR REPLACE FUNCTION private.wd_quote_context(p_business_id uuid, p_at timestamptz) RETURNS jsonb
LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path = '' AS $$
DECLARE l record; c record; t record; v_local timestamp; v_minute integer; v_blockers text[] := '{}';
BEGIN
  SELECT * INTO l FROM public.business_pickup_locations WHERE business_id = p_business_id AND status = 'approved';
  IF NOT FOUND THEN RETURN jsonb_build_object('refused', 'no_approved_pickup'); END IF;
  SELECT * INTO c FROM public.delivery_cities WHERE id = l.city_id;
  SELECT * INTO t FROM public.delivery_tariffs WHERE city_id = c.id AND active_from <= p_at ORDER BY version DESC LIMIT 1;
  IF t.id IS NULL THEN RETURN jsonb_build_object('refused', 'no_tariff'); END IF;
  IF COALESCE(private.wd_setting('waaiio_delivery_enabled') = 'true'::jsonb, false) IS NOT TRUE THEN v_blockers := pg_catalog.array_append(v_blockers, 'platform_off'); END IF;
  IF NOT c.active THEN v_blockers := pg_catalog.array_append(v_blockers, 'city_inactive'); END IF;
  IF NOT private.dispatch_plan_ok(p_business_id) THEN v_blockers := pg_catalog.array_append(v_blockers, 'plan'); END IF;
  IF NOT COALESCE((SELECT s.enabled FROM public.waaiio_delivery_shop_settings s WHERE s.business_id = p_business_id), false) THEN
    v_blockers := pg_catalog.array_append(v_blockers, 'shop_off');
  END IF;
  IF (SELECT s.terms_version FROM public.waaiio_delivery_shop_settings s WHERE s.business_id = p_business_id)
     IS DISTINCT FROM private.wd_latest_terms() THEN
    v_blockers := pg_catalog.array_append(v_blockers, 'terms_outdated');
  END IF;
  IF c.radius_km IS NULL
     OR private.wd_distance_m(c.centre_lat, c.centre_lng, l.lat, l.lng) > c.radius_km * 1000 THEN
    v_blockers := pg_catalog.array_append(v_blockers, 'pickup_outside_area');
  END IF;
  v_local := p_at AT TIME ZONE c.timezone;
  v_minute := extract(hour FROM v_local)::integer * 60 + extract(minute FROM v_local)::integer;
  IF v_minute < (private.wd_setting('desk_open_minute') #>> '{}')::integer
     OR v_minute >= (private.wd_setting('desk_close_minute') #>> '{}')::integer THEN
    v_blockers := pg_catalog.array_append(v_blockers, 'outside_desk_hours');
  END IF;
  IF NOT EXISTS (SELECT 1 FROM public.delivery_on_call_admins o WHERE o.city_id = c.id AND o.day = v_local::date) THEN
    v_blockers := pg_catalog.array_append(v_blockers, 'no_on_call_admin');
  END IF;
  RETURN jsonb_build_object(
    'pickup', jsonb_build_object('id', l.id, 'version', l.version, 'lat', l.lat, 'lng', l.lng,
                                 'formatted_address', l.formatted_address),
    'city', jsonb_build_object('id', c.id, 'name', c.name, 'country_code', c.country_code, 'currency', c.currency,
                               'centre_lat', c.centre_lat, 'centre_lng', c.centre_lng, 'radius_km', c.radius_km),
    'tariff', jsonb_build_object('id', t.id, 'version', t.version, 'base_fee_minor', t.base_fee_minor,
      'per_km_minor', t.per_km_minor, 'minimum_fee_minor', t.minimum_fee_minor, 'maximum_fee_minor', t.maximum_fee_minor,
      'max_distance_km', t.max_distance_km, 'rounding_step_minor', t.rounding_step_minor,
      'rider_share_bps', t.rider_share_bps, 'min_rider_pay_minor', t.min_rider_pay_minor),
    'max_goods_value_minor', private.wd_setting('max_goods_value_minor'),
    'blockers', to_jsonb(v_blockers));
END;
$$;

DROP FUNCTION IF EXISTS private.wds_paused(uuid), private.wds_open(text, text, uuid, text, jsonb, uuid),
  private.wda_render(bigint), private.wda_raise(text, text, uuid, uuid, uuid, jsonb);

DROP TABLE IF EXISTS public.waaiio_delivery_alert_sends, public.waaiio_delivery_desk_alerts,
  public.waaiio_delivery_reconciliations, public.waaiio_delivery_stops, public.waaiio_delivery_alert_numbers,
  public.waaiio_delivery_owner_reports, public.waaiio_delivery_report_settings;

ALTER TABLE public.admin_step_up_authorizations DROP CONSTRAINT admin_step_up_authorizations_action_type_check;
ALTER TABLE public.admin_step_up_authorizations ADD CONSTRAINT admin_step_up_authorizations_action_type_check CHECK ((action_type = ANY (ARRAY['payout_approve'::text, 'payout_reject'::text, 'payout_generate'::text, 'payout_confirm_settlement'::text, 'payout_force_settle'::text, 'provider_config'::text, 'team_grant'::text, 'team_revoke'::text, 'impersonate'::text, 'refund'::text, 'reseller_payout_approve'::text, 'reseller_payout_reject'::text, 'reseller_payout_mark_paid'::text, 'reseller_payout_generate'::text, 'commercial_config'::text, 'messaging_config'::text, 'messaging_suspension'::text, 'business_status'::text, 'channel_change_execute'::text, 'passkey_approve'::text, 'passkey_remove'::text, 'customer_suspension'::text, 'admin_broadcast'::text, 'subscription_admin_action'::text, 'signin_pause_clear'::text, 'mfa_factor_remove'::text, 'two_step_rollout'::text, 'payout_record_sent'::text, 'payout_cancel_unsent'::text, 'refund_record_outside'::text, 'refund_outside_close'::text, 'refund_debt_approve'::text, 'payout_release_withheld'::text, 'debt_writeoff_prepare'::text, 'debt_writeoff_approve'::text, 'refund_request_decide'::text, 'reply_topup'::text, 'reply_rate_set'::text, 'reply_rate_remove'::text, 'delivery_tariff_create'::text, 'delivery_setting_change'::text, 'delivery_rider_bank_approve'::text, 'delivery_rider_adjust'::text, 'delivery_rider_approve'::text, 'delivery_refund'::text, 'delivery_desk_action'::text])));

COMMIT;
