-- Rollback of M631 (Waaiio Delivery: rider payments made by hand, recorded and confirmed by two staff members). NOT a
-- migration: copy into a new, reviewed migration with its own number, catalog delta and Owner approval.
--
-- READ FIRST:
--   * Revert the app first: the admin riders route (manual payments) and MY PAY call the public.svc_wdmp_* functions.
--   * Refused while any manual payment row exists (recorded, confirmed, cancelled or reversed) or any rider payout is
--     'paid_manually' or waits with 'manual_reversed': money was recorded by then; keep the records by a reviewed
--     decision instead.
--   * Run this before any rollback of M624 (and so before M619, M617, M613, M609 or M605).
--   * The two rider_payouts CHECKs and private.wdp_stop_probe go back to M624's text exactly.
-- Proof: on a replay without M631, applying M631 and then this file leaves the catalog of public and private equal to
-- before; the CI step "Waaiio Delivery manual rider payments (M631)" checks it, and that M631 re-applies.
BEGIN;

DO $r631$
BEGIN
  IF EXISTS (SELECT 1 FROM public.rider_manual_payments)
     OR EXISTS (SELECT 1 FROM public.rider_payouts WHERE status = 'paid_manually' OR wait_reason = 'manual_reversed') THEN
    RAISE EXCEPTION 'M631 rollback: manual payment records exist';
  END IF;
END $r631$;

DROP FUNCTION public.svc_wdmp_record(uuid, text, uuid, uuid, uuid[], bigint, text, date, text, text),
  public.svc_wdmp_reverse(uuid, text, uuid, uuid, text), public.svc_wdmp_decide(uuid, text, uuid, uuid, text, text),
  public.svc_wdmp_rider(uuid), public.svc_wdmp_statement(text);

DROP TABLE public.rider_manual_payment_closures, public.rider_manual_payment_items, public.rider_manual_payments;

DROP FUNCTION private.wdmp_record(uuid, text, uuid, uuid, uuid[], bigint, text, date, text, text),
  private.wdmp_reverse(uuid, text, uuid, uuid, text), private.wdmp_decide(uuid, text, uuid, uuid, text, text),
  private.wdmp_rider(uuid), private.wdmp_statement(text), private.wdmp_payment_guard(), private.wdmp_live(uuid),
  private.wdmp_unpaid(uuid, uuid), private.wdmp_lock_payouts(uuid[]), private.wdmp_audit(uuid, text, uuid, jsonb);

-- private.wdp_stop_probe exactly as M624 created it (grants are kept by CREATE OR REPLACE).
CREATE OR REPLACE FUNCTION private.wdp_stop_probe() RETURNS jsonb
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = '' AS $$
  SELECT jsonb_build_object(
    'sc3', COALESCE((SELECT jsonb_agg(id ORDER BY earned_at) FROM public.rider_payouts
                      WHERE status NOT IN ('paid') AND earned_at < now() - interval '24 hours'
                        AND COALESCE(wait_reason, '') <> 'bank_hold'), '[]'::jsonb),
    'sc9', COALESCE((SELECT jsonb_agg(x.id ORDER BY x.waiting_since) FROM public.rider_payouts x
                      WHERE x.status = 'waiting_float' AND x.waiting_since < now() - interval '2 hours'
                        AND EXISTS (SELECT 1 FROM public.delivery_cities c
                                     WHERE c.slug = 'lagos'
                                       AND extract(hour FROM now() AT TIME ZONE c.timezone) * 60 + extract(minute FROM now() AT TIME ZONE c.timezone)
                                           BETWEEN private.wdp_num('desk_open_minute') AND private.wdp_num('desk_close_minute') - 1)), '[]'::jsonb))
$$;

-- The rider_payouts CHECKs exactly as M624 created them.
ALTER TABLE public.rider_payouts DROP CONSTRAINT rider_payouts_status_check;
ALTER TABLE public.rider_payouts ADD CONSTRAINT rider_payouts_status_check CHECK (status IN ('queued', 'waiting_check',
  'waiting_float', 'waiting_cap', 'sending', 'unknown', 'retry_wait', 'paid', 'failed_final', 'reversed'));
ALTER TABLE public.rider_payouts DROP CONSTRAINT rider_payouts_wait_reason_check;
ALTER TABLE public.rider_payouts ADD CONSTRAINT rider_payouts_wait_reason_check CHECK (wait_reason IS NULL OR wait_reason IN (
  'two_person', 'first_jobs', 'rider_daily_cap', 'over_max', 'no_account', 'bank_hold', 'currency', 'adjustment',
  'adjusted_down', 'reversed', 'float_short', 'balance_short', 'platform_daily_cap'));

DO $r631_verify$
BEGIN
  IF to_regclass('public.rider_manual_payments') IS NOT NULL
     OR EXISTS (SELECT 1 FROM pg_proc WHERE proname LIKE 'wdmp\_%' OR proname LIKE 'svc\_wdmp\_%') THEN
    RAISE EXCEPTION 'M631 rollback incomplete';
  END IF;
END $r631_verify$;

COMMIT;
