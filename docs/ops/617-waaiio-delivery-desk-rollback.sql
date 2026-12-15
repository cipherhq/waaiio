-- Rollback of M617 (Waaiio Delivery PR-5a: the job lifecycle and the dispatch desk). NOT a migration: copy into a
-- new, reviewed migration with its own number, catalog delta and Owner approval.
--
-- READ FIRST:
--   * Revert the app first: it calls the public.svc_wdj_* functions.
--   * Refused while any pool job exists (delivery_jobs.source = 'pool_order') or any automatic delivery refund exists:
--     close or keep them first by a reviewed decision. The six M617 tables are dropped (take a copy first if any row
--     exists).
--   * Run this before any rollback of M613, M609, M605 or M604.
--   * Every restated function goes back to its earlier body (M599 / M609) with the same attributes and grants; the four
--     step 1 functions M617 renamed to *_s1 get their names back, with their own grants and owner.
-- Proof: on a replay without M617, applying M617 and then this file leaves the catalog of public and private equal to
-- before; the CI step "Waaiio Delivery PR-5a desk (M617)" checks it, and that M617 re-applies.
BEGIN;

DO $r617$
BEGIN
  IF EXISTS (SELECT 1 FROM public.delivery_jobs WHERE source = 'pool_order') THEN
    RAISE EXCEPTION 'M617 rollback: pool jobs exist';
  END IF;
  IF EXISTS (SELECT 1 FROM public.waaiio_delivery_refunds WHERE origin = 'automatic') THEN
    RAISE EXCEPTION 'M617 rollback: automatic delivery refunds exist';
  END IF;
  IF EXISTS (SELECT 1 FROM public.admin_step_up_authorizations WHERE action_type = 'delivery_desk_action') THEN
    RAISE EXCEPTION 'M617 rollback: delivery_desk_action step-up rows exist';
  END IF;
END $r617$;

DROP TRIGGER IF EXISTS orders_waaiio_delivery_guard ON public.orders;
DROP TRIGGER IF EXISTS orders_waaiio_delivery_phone_guard ON public.orders;

-- The svc_ wrappers and every wdj_ function.
DO $r617_drop$
DECLARE r record;
BEGIN
  FOR r IN SELECT p.oid::regprocedure AS sig FROM pg_proc p
            WHERE (p.pronamespace = 'public'::regnamespace AND p.proname LIKE 'svc\_wdj\_%') LOOP
    EXECUTE 'DROP FUNCTION ' || r.sig::text;
  END LOOP;
END $r617_drop$;

-- Step 1 names back: drop the wrappers, rename the originals.
DROP FUNCTION private.dispatch_reconcile(uuid);
DROP FUNCTION private.dispatch_shop_action(uuid, uuid, uuid, uuid, text, uuid, integer, uuid);
DROP FUNCTION private.dispatch_rider_action(uuid, text, uuid, uuid, text, text);
DROP FUNCTION private.dispatch_hand_over(uuid, uuid, uuid, uuid, integer, text);
ALTER FUNCTION private.dispatch_reconcile_s1(uuid) RENAME TO dispatch_reconcile;
ALTER FUNCTION private.dispatch_shop_action_s1(uuid, uuid, uuid, uuid, text, uuid, integer, uuid) RENAME TO dispatch_shop_action;
ALTER FUNCTION private.dispatch_rider_action_s1(uuid, text, uuid, uuid, text, text) RENAME TO dispatch_rider_action;
ALTER FUNCTION private.dispatch_hand_over_s1(uuid, uuid, uuid, uuid, integer, text) RENAME TO dispatch_hand_over;

DO $r617_drop2$
DECLARE r record;
BEGIN
  FOR r IN SELECT p.oid::regprocedure AS sig FROM pg_proc p
            WHERE p.pronamespace = 'private'::regnamespace AND p.proname LIKE 'wdj\_%' LOOP
    EXECUTE 'DROP FUNCTION ' || r.sig::text || ' CASCADE';
  END LOOP;
END $r617_drop2$;

-- The M599 timer and outbox claim, and the M609 refund guard.
CREATE OR REPLACE FUNCTION private.dispatch_due_jobs(p_limit integer)
 RETURNS SETOF uuid
 LANGUAGE sql
 STABLE SECURITY DEFINER
 SET search_path TO ''
AS $function$
  SELECT j.id FROM public.delivery_jobs j
   WHERE j.status IN ('scheduled','searching','offered','accepted','picked_up','awaiting_code')
   ORDER BY COALESCE(j.release_at, j.offers_expire_at, j.updated_at)
   LIMIT GREATEST(1, LEAST(COALESCE(p_limit, 200), 1000));
$function$;

CREATE OR REPLACE FUNCTION private.dispatch_outbox_claim(p_limit integer, p_lease_seconds integer)
 RETURNS SETOF delivery_outbox
 LANGUAGE sql
 SECURITY DEFINER
 SET search_path TO ''
AS $function$
  UPDATE public.delivery_outbox x
     SET claimed_until = pg_catalog.now() + pg_catalog.make_interval(secs => GREATEST(10, LEAST(COALESCE(p_lease_seconds, 60), 600))),
         attempts = x.attempts + 1
   WHERE x.id IN (SELECT y.id FROM public.delivery_outbox y
                   WHERE y.done_at IS NULL AND (y.claimed_until IS NULL OR y.claimed_until < pg_catalog.now()) AND y.attempts < 5
                   ORDER BY y.id
                   LIMIT GREATEST(1, LEAST(COALESCE(p_limit, 50), 500))
                   FOR UPDATE SKIP LOCKED)
  RETURNING x.*;
$function$;

CREATE OR REPLACE FUNCTION private.wdm_delivery_refund_guard()
 RETURNS trigger
 LANGUAGE plpgsql
 SET search_path TO ''
AS $function$
BEGIN
  IF TG_OP = 'DELETE' THEN
    RAISE EXCEPTION 'Waaiio Delivery refunds are never deleted' USING ERRCODE = '42501';
  END IF;
  IF (NEW.id, NEW.request_key, NEW.payment_id, NEW.order_id, NEW.business_id, NEW.currency, NEW.gateway, NEW.amount,
      NEW.reason, NEW.initiated_by, NEW.step_up_id, NEW.created_at)
     IS DISTINCT FROM
     (OLD.id, OLD.request_key, OLD.payment_id, OLD.order_id, OLD.business_id, OLD.currency, OLD.gateway, OLD.amount,
      OLD.reason, OLD.initiated_by, OLD.step_up_id, OLD.created_at)
     OR (OLD.provider_refund_id IS NOT NULL AND NEW.provider_refund_id IS DISTINCT FROM OLD.provider_refund_id)
     OR (OLD.dispatched_at IS NOT NULL AND NEW.dispatched_at IS DISTINCT FROM OLD.dispatched_at)
     OR (OLD.notice_claimed_at IS NOT NULL AND NEW.notice_claimed_at IS DISTINCT FROM OLD.notice_claimed_at)
     OR (OLD.status IN ('success', 'failed') AND NEW.status IS DISTINCT FROM OLD.status) THEN
    RAISE EXCEPTION 'a Waaiio Delivery refund is not edited' USING ERRCODE = '42501';
  END IF;
  IF NEW.status IS DISTINCT FROM OLD.status AND NOT (
       (OLD.status = 'pending' AND NEW.status IN ('dispatched', 'failed'))
    OR (OLD.status = 'dispatched' AND NEW.status IN ('provider_pending', 'provider_ambiguous', 'success', 'failed'))
    OR (OLD.status = 'provider_pending' AND NEW.status IN ('provider_ambiguous', 'success', 'failed'))
    OR (OLD.status = 'provider_ambiguous' AND NEW.status IN ('provider_pending', 'success', 'failed'))) THEN
    RAISE EXCEPTION 'Waaiio Delivery refund status % cannot become %', OLD.status, NEW.status USING ERRCODE = '42501';
  END IF;
  NEW.updated_at := now();
  RETURN NEW;
END;
$function$;

-- The six tables.
DROP TABLE public.waaiio_delivery_holds;
DROP TABLE public.waaiio_delivery_couriers;
DROP TABLE public.waaiio_delivery_claims;
DROP TABLE public.waaiio_delivery_desk_tasks;
DROP TABLE public.waaiio_delivery_job_events;
DROP TABLE public.waaiio_delivery_jobs;

-- Delivery refunds: desk only again.
DROP INDEX IF EXISTS public.waaiio_delivery_refunds_one_automatic;
ALTER TABLE public.waaiio_delivery_refunds DROP CONSTRAINT IF EXISTS waaiio_delivery_refunds_origin_check;
ALTER TABLE public.waaiio_delivery_refunds DROP COLUMN IF EXISTS origin;
ALTER TABLE public.waaiio_delivery_refunds DROP COLUMN IF EXISTS job_id;
ALTER TABLE public.waaiio_delivery_refunds ALTER COLUMN initiated_by SET NOT NULL;
ALTER TABLE public.waaiio_delivery_refunds ALTER COLUMN step_up_id SET NOT NULL;

-- delivery_jobs CHECKs and indexes as M599 left them.
DROP INDEX IF EXISTS public.delivery_jobs_pool_live;
DROP INDEX IF EXISTS public.delivery_jobs_one_live_per_order;
CREATE UNIQUE INDEX delivery_jobs_one_live_per_order ON public.delivery_jobs USING btree (order_id) WHERE (status = ANY (ARRAY['scheduled'::text, 'searching'::text, 'offered'::text, 'accepted'::text, 'picked_up'::text, 'awaiting_code'::text]));
ALTER TABLE public.delivery_jobs DROP CONSTRAINT delivery_jobs_source_check;
ALTER TABLE public.delivery_jobs ADD CONSTRAINT delivery_jobs_source_check CHECK ((source = 'shop_order'::text));
ALTER TABLE public.delivery_jobs DROP CONSTRAINT delivery_jobs_status_check;
ALTER TABLE public.delivery_jobs ADD CONSTRAINT delivery_jobs_status_check CHECK ((status = ANY (ARRAY['scheduled'::text, 'searching'::text, 'offered'::text, 'accepted'::text, 'picked_up'::text, 'awaiting_code'::text, 'delivered'::text, 'no_rider'::text, 'manual'::text, 'cancelled'::text])));
ALTER TABLE public.delivery_jobs DROP CONSTRAINT delivery_jobs_close_reason_check;
ALTER TABLE public.delivery_jobs ADD CONSTRAINT delivery_jobs_close_reason_check CHECK (((close_reason IS NULL) OR (close_reason = ANY (ARRAY['delivered'::text, 'shop_delivered'::text, 'shop_stopped'::text, 'order_cancelled'::text, 'order_status'::text, 'proof_gone'::text, 'shop_unavailable'::text, 'replaced'::text]))));

-- The M609 step-up action list.
ALTER TABLE public.admin_step_up_authorizations DROP CONSTRAINT admin_step_up_authorizations_action_type_check;
ALTER TABLE public.admin_step_up_authorizations ADD CONSTRAINT admin_step_up_authorizations_action_type_check CHECK ((action_type = ANY (ARRAY['payout_approve'::text, 'payout_reject'::text, 'payout_generate'::text, 'payout_confirm_settlement'::text, 'payout_force_settle'::text, 'provider_config'::text, 'team_grant'::text, 'team_revoke'::text, 'impersonate'::text, 'refund'::text, 'reseller_payout_approve'::text, 'reseller_payout_reject'::text, 'reseller_payout_mark_paid'::text, 'reseller_payout_generate'::text, 'commercial_config'::text, 'messaging_config'::text, 'messaging_suspension'::text, 'business_status'::text, 'channel_change_execute'::text, 'passkey_approve'::text, 'passkey_remove'::text, 'customer_suspension'::text, 'admin_broadcast'::text, 'subscription_admin_action'::text, 'signin_pause_clear'::text, 'mfa_factor_remove'::text, 'two_step_rollout'::text, 'payout_record_sent'::text, 'payout_cancel_unsent'::text, 'refund_record_outside'::text, 'refund_outside_close'::text, 'refund_debt_approve'::text, 'payout_release_withheld'::text, 'debt_writeoff_prepare'::text, 'debt_writeoff_approve'::text, 'refund_request_decide'::text, 'reply_topup'::text, 'reply_rate_set'::text, 'reply_rate_remove'::text, 'delivery_tariff_create'::text, 'delivery_setting_change'::text, 'delivery_rider_bank_approve'::text, 'delivery_rider_adjust'::text, 'delivery_rider_approve'::text, 'delivery_refund'::text])));

COMMIT;
