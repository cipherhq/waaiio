-- M613: rider multi-job. A rider sets how many delivery jobs they carry at once (1 to 10, start 1); Waaiio offers
-- and assigns jobs up to that number, across every shop. Rider dispatch stays switched off.
--
-- §1. riders.max_jobs smallint NOT NULL DEFAULT 1, CHECK 1..10. One number for all the rider's shops. riders stays
--     deny-all (RLS on, no policy, service_role only); a shop never reads it.
-- §2. The unique index delivery_jobs_one_live_per_rider (M599) is replaced by the non-unique
--     delivery_jobs_live_by_rider on the same rows, so the count under the rider lock stays an index read.
-- §3. riders.code_job_id uuid NULL REFERENCES delivery_jobs(id) ON DELETE SET NULL, with its own index: the job the
--     rider last tapped Delivered on. A typed delivery code is checked against that job only. Backfill: each rider
--     with a job already waiting for a code points at it (at most one each under the old unique index).
-- §4. CREATE OR REPLACE of the M599 functions below, each restating LANGUAGE plpgsql VOLATILE SECURITY DEFINER
--     SET search_path = '' (DB-002) and the M599 grants:
--     - dispatch_top_up_offers: offers only while live jobs < max; one-by-one asks riders carrying fewer jobs first.
--     - dispatch_rider_action: Accept checks the max under the rider lock (reply 'busy', with held and max_jobs);
--       every Delivered tap that ends in a code prompt sets riders.code_job_id.
--     - dispatch_withdraw_other_offers: other offers are withdrawn only once the rider is at their max.
--     - dispatch_shop_action: give_to checks the max under the rider lock, not counting the job given ('rider_busy').
--     - rider_clock_in, rider_clock_out: 'live_job' kept (one id) and 'live_jobs' added (every id).
-- §5. dispatch_delivery_code gains a last argument p_job_id uuid DEFAULT NULL. The 4-argument private function and
--     its public.svc_ wrapper are dropped and the 5-argument pair created, so exactly one of each name exists and a
--     call without p_job_id (the current app) still resolves. With p_job_id: that job only. Without: the rider's
--     pointer, only while it names this rider's job waiting for a code on this number (or a web session); else
--     'tap_delivered' when another order on this number waits, else 'not_awaiting'. Never a guess.
-- §6. New private.rider_set_max_jobs(phone, channel, web session, max) + public.svc_rider_set_max_jobs (SECURITY
--     INVOKER, service_role only). WhatsApp only on Waaiio's shared number; never creates a riders row; a number
--     with no active link gets 'invalid'.
--
-- LOCK ORDER: order -> job -> (offers, secrets) -> rider row. A rider row is never locked before a job or an
-- order. Accept and Give lock the rider row FOR NO KEY UPDATE after the order, the job (and the offer), so two
-- claims for one rider take turns; Delivered updates the rider row after its order and job; the code check reads
-- the rider row FOR SHARE after its order and job and never locks a second job. Top-up and withdraw read the rider
-- row without a lock (Accept re-checks under the lock).
--
-- At the default max of 1 every result is today's: one live job, 'busy', other offers withdrawn after Accept, one
-- job waiting for a code (the backfill points at it). No digest() or extension call (DB-001, DB-006 do not apply).
-- No new table, policy or grant to anon/authenticated. No money, fee, payout or custody change.
--
-- ROLLBACK: docs/ops/613-rider-multi-job-rollback.sql, as a reviewed migration. Revert the app first, set every
-- max_jobs to 1 and wait until no rider holds more than one live job (the unique index needs it).
BEGIN;

-- §1
ALTER TABLE public.riders ADD COLUMN IF NOT EXISTS max_jobs smallint NOT NULL DEFAULT 1;
DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_catalog.pg_constraint WHERE conname = 'riders_max_jobs_range'
                   AND conrelid = 'public.riders'::regclass) THEN
    ALTER TABLE public.riders ADD CONSTRAINT riders_max_jobs_range CHECK (max_jobs BETWEEN 1 AND 10);
  END IF;
END $$;

-- §2
DROP INDEX IF EXISTS public.delivery_jobs_one_live_per_rider;
CREATE INDEX IF NOT EXISTS delivery_jobs_live_by_rider ON public.delivery_jobs (rider_id)
  WHERE status IN ('accepted','picked_up','awaiting_code');

-- §3
ALTER TABLE public.riders ADD COLUMN IF NOT EXISTS code_job_id uuid REFERENCES public.delivery_jobs(id) ON DELETE SET NULL;
CREATE INDEX IF NOT EXISTS riders_code_job_id_idx ON public.riders (code_job_id) WHERE code_job_id IS NOT NULL;
UPDATE public.riders r SET code_job_id = j.id
  FROM public.delivery_jobs j
 WHERE j.rider_id = r.id AND j.status = 'awaiting_code' AND r.code_job_id IS DISTINCT FROM j.id;

-- §4
CREATE OR REPLACE FUNCTION private.dispatch_top_up_offers(p_job_id uuid)
RETURNS integer
LANGUAGE plpgsql
VOLATILE
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
  j public.delivery_jobs%ROWTYPE;
  r record;
  v_count integer := 0;
  v_expires timestamptz;
BEGIN
  SELECT * INTO j FROM public.delivery_jobs WHERE id = p_job_id;
  IF NOT FOUND OR j.status <> 'offered' THEN RETURN 0; END IF;
  -- One-by-one mode: one open offer at a time.
  IF j.offer_mode = 'sequential' AND EXISTS (SELECT 1 FROM public.delivery_offers o
       WHERE o.job_id = j.id AND o.status = 'offered' AND o.expires_at > pg_catalog.now()) THEN
    RETURN 0;
  END IF;
  FOR r IN
    SELECT s.staff_id, s.rider_id, s.rider_phone, s.channel_id, s.started_at
      FROM public.rider_shifts s
      JOIN public.business_staff bs ON bs.id = s.staff_id
     WHERE s.business_id = j.business_id AND s.ended_at IS NULL
       AND bs.business_id = j.business_id AND bs.is_rider AND bs.is_active AND bs.rider_status = 'active'
       AND bs.rider_phone = s.rider_phone
       AND NOT (s.rider_id = ANY (j.excluded_rider_ids))
       AND NOT EXISTS (SELECT 1 FROM public.delivery_offers o WHERE o.job_id = j.id AND o.staff_id = s.staff_id)
       -- F7: only while the rider's live jobs, across every shop, are under their own max (M613).
       AND (SELECT pg_catalog.count(*) FROM public.delivery_jobs h WHERE h.rider_id = s.rider_id
             AND h.status IN ('accepted','picked_up','awaiting_code'))
           < (SELECT rd.max_jobs FROM public.riders rd WHERE rd.id = s.rider_id)
       AND NOT private.dispatch_rider_barred(j.business_id, s.rider_phone)
     -- Q9 = A: riders carrying fewer jobs first, then the longest-waiting since their last delivery (as before).
     ORDER BY (SELECT pg_catalog.count(*) FROM public.delivery_jobs h WHERE h.rider_id = s.rider_id
                AND h.status IN ('accepted','picked_up','awaiting_code')),
              COALESCE((SELECT pg_catalog.max(h.delivered_at) FROM public.delivery_jobs h WHERE h.rider_id = s.rider_id),
                       s.started_at), s.started_at
     LIMIT CASE WHEN j.offer_mode = 'sequential' THEN 1 ELSE 500 END
  LOOP
    v_expires := CASE WHEN j.offer_mode = 'sequential' THEN pg_catalog.now() + interval '3 minutes'
                      ELSE j.offers_expire_at END;
    INSERT INTO public.delivery_offers (job_id, business_id, staff_id, rider_id, rider_phone, channel_id, expires_at)
    VALUES (j.id, j.business_id, r.staff_id, r.rider_id, r.rider_phone, r.channel_id, v_expires)
    ON CONFLICT DO NOTHING;
    IF FOUND THEN
      v_count := v_count + 1;
      -- One-by-one: the job stays open as long as the current rider's 3 minutes; No rider only after the last.
      IF j.offer_mode = 'sequential' THEN
        UPDATE public.delivery_jobs SET offers_expire_at = v_expires WHERE id = j.id;
      END IF;
      PERFORM private.dispatch_outbox_add(j.business_id, j.order_id, j.id, 'rider_offer', r.rider_phone, 'v' || j.version::text);
    END IF;
  END LOOP;
  RETURN v_count;
END;
$$;

CREATE OR REPLACE FUNCTION private.dispatch_rider_action(p_offer_token uuid, p_phone text, p_channel_id uuid,
  p_web_session_id uuid, p_action text, p_context_message_id text)
RETURNS jsonb
LANGUAGE plpgsql
VOLATILE
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
  f public.delivery_offers%ROWTYPE;
  j public.delivery_jobs%ROWTYPE;
  v_order record;
  v_web boolean := p_web_session_id IS NOT NULL;
  v_phone text := p_phone;
  v_name text;
  v_updated integer;
  v_won boolean := false;
  v_sec public.delivery_job_secrets%ROWTYPE;
  v_gone text;
  v_max smallint;
  v_held integer;
BEGIN
  IF v_web THEN
    v_phone := private.rider_web_session_phone(p_web_session_id);
    IF v_phone IS NULL THEN RETURN '{"ok":false,"reply":"session_ended"}'::jsonb; END IF;
  END IF;
  IF v_phone IS NULL OR p_action NOT IN ('accept','decline','arrived','show_pickup_code','delivered') THEN
    RETURN '{"ok":false,"reply":"invalid"}'::jsonb;
  END IF;
  -- Look up without locks, then lock order -> job -> offer (S6 lock order; B r9 P3).
  SELECT * INTO f FROM public.delivery_offers WHERE offer_token = p_offer_token;
  IF NOT FOUND OR f.rider_phone <> v_phone THEN RETURN '{"ok":false,"reply":"invalid"}'::jsonb; END IF;
  IF NOT v_web AND (f.channel_id IS DISTINCT FROM p_channel_id) THEN RETURN '{"ok":false,"reply":"invalid"}'::jsonb; END IF;
  -- The tap must answer a message Waaiio sent to this number about this job (F34); the web needs none.
  IF NOT v_web AND NOT EXISTS (SELECT 1 FROM public.delivery_message_refs m
       WHERE m.meta_message_id = p_context_message_id AND m.recipient_phone = v_phone
         AND (m.offer_id = f.id OR (m.job_id = f.job_id AND p_action <> 'accept' AND p_action <> 'decline'))) THEN
    RETURN '{"ok":false,"reply":"invalid"}'::jsonb;
  END IF;
  SELECT o.id, o.status::text AS status INTO v_order FROM public.orders o
   WHERE o.id = (SELECT x.order_id FROM public.delivery_jobs x WHERE x.id = f.job_id) FOR UPDATE;
  SELECT * INTO j FROM public.delivery_jobs WHERE id = f.job_id FOR UPDATE;
  SELECT * INTO f FROM public.delivery_offers WHERE id = f.id FOR UPDATE;

  IF p_action IN ('accept','decline') THEN
    -- Lazy expiry (X1): a job whose acceptance time ran out is closed on the tap.
    IF j.status = 'offered' AND j.offer_mode <> 'sequential' AND j.offers_expire_at <= pg_catalog.now()
       AND NOT private.dispatch_setting_on('maintenance_mode') THEN
      PERFORM private.dispatch_no_rider(j.id);
      RETURN pg_catalog.jsonb_build_object('ok', false, 'reply', 'too_late', 'job_id', j.id);
    END IF;
    IF f.status = 'accepted' AND j.rider_staff_id = f.staff_id AND j.status IN ('accepted','picked_up','awaiting_code') THEN
      RETURN pg_catalog.jsonb_build_object('ok', false, 'reply', 'already_accepted', 'job_id', j.id);
    END IF;
    IF p_action = 'decline' THEN
      UPDATE public.delivery_offers SET status = 'declined', responded_at = pg_catalog.now()
       WHERE id = f.id AND status = 'offered';
      IF FOUND THEN
        IF j.status = 'offered' THEN
          PERFORM private.dispatch_top_up_offers(j.id);
          IF NOT EXISTS (SELECT 1 FROM public.delivery_offers o WHERE o.job_id = j.id AND o.status = 'offered')
             AND j.offer_mode = 'sequential' THEN
            PERFORM private.dispatch_no_rider(j.id);
          END IF;
        END IF;
        RETURN pg_catalog.jsonb_build_object('ok', true, 'reply', 'declined', 'job_id', j.id, 'business_id', j.business_id);
      END IF;
      RETURN pg_catalog.jsonb_build_object('ok', false, 'reply', 'invalid', 'job_id', j.id);
    END IF;
    -- (1) the rider's own offer, still open.
    UPDATE public.delivery_offers SET status = 'accepted', responded_at = pg_catalog.now()
     WHERE id = f.id AND status = 'offered' AND rider_phone = v_phone AND expires_at > pg_catalog.now()
       AND (v_web OR channel_id IS NOT DISTINCT FROM p_channel_id);
    GET DIAGNOSTICS v_updated = ROW_COUNT;
    IF v_updated = 0 THEN
      RETURN pg_catalog.jsonb_build_object('ok', false, 'job_id', j.id, 'reply',
        CASE WHEN j.status IN ('accepted','picked_up','awaiting_code','delivered') THEN 'taken'
             WHEN f.status IN ('expired','lost') OR j.status IN ('no_rider','cancelled','manual')
                  OR (f.status = 'offered' AND f.expires_at <= pg_catalog.now()) THEN 'too_late'
             ELSE 'invalid' END);
    END IF;
    -- (2) checks at this moment: link, block/suspension/opt-out, paid proof, order status, shop state.
    IF NOT private.dispatch_link_usable(f.staff_id, j.business_id, v_phone) THEN
      UPDATE public.delivery_offers SET status = 'withdrawn' WHERE id = f.id;
      RETURN pg_catalog.jsonb_build_object('ok', false, 'reply', 'invalid', 'job_id', j.id);
    END IF;
    IF v_order.status NOT IN ('confirmed','processing','ready') THEN
      UPDATE public.delivery_offers SET status = 'lost' WHERE id = f.id;
      PERFORM private.dispatch_close_job(j.id, CASE WHEN v_order.status = 'cancelled' THEN 'cancelled' ELSE 'manual' END,
        CASE WHEN v_order.status = 'cancelled' THEN 'order_cancelled' ELSE 'order_status' END);
      RETURN pg_catalog.jsonb_build_object('ok', false, 'reply', 'too_late', 'job_id', j.id);
    END IF;
    IF NOT private.dispatch_paid_proof(j.order_id) THEN
      UPDATE public.delivery_offers SET status = 'lost' WHERE id = f.id;
      PERFORM private.dispatch_close_job(j.id, 'manual', 'proof_gone', 'proof_gone');
      RETURN pg_catalog.jsonb_build_object('ok', false, 'reply', 'too_late', 'job_id', j.id);
    END IF;
    -- S11: a shop that became inactive or messaging-suspended sends nobody out; the job goes to the shop.
    IF private.dispatch_shop_state(j.business_id) IN ('inactive','messaging_suspended','not_found') THEN
      UPDATE public.delivery_offers SET status = 'lost' WHERE id = f.id;
      PERFORM private.dispatch_close_job(j.id, 'manual', 'shop_unavailable', 'shop_unavailable');
      RETURN pg_catalog.jsonb_build_object('ok', false, 'reply', 'too_late', 'job_id', j.id);
    END IF;
    SELECT bs.name INTO v_name FROM public.business_staff bs WHERE bs.id = f.staff_id;
    -- (3) the rider's own max, across every shop (F8, F10; M613 S2). The rider row is locked after the order, the
    -- job and the offer, so two claims for one rider (two Accepts, or an Accept and a Give) take turns here.
    SELECT r.max_jobs INTO v_max FROM public.riders r WHERE r.id = f.rider_id FOR NO KEY UPDATE;
    SELECT pg_catalog.count(*) INTO v_held FROM public.delivery_jobs h
     WHERE h.rider_id = f.rider_id AND h.status IN ('accepted','picked_up','awaiting_code');
    IF v_max IS NULL OR v_held >= v_max THEN
      UPDATE public.delivery_offers SET status = 'expired' WHERE id = f.id;
      RETURN pg_catalog.jsonb_build_object('ok', false, 'reply', 'busy', 'job_id', j.id, 'held', v_held, 'max_jobs', v_max);
    END IF;
    -- (4) the job, still open.
    UPDATE public.delivery_jobs
       SET status = 'accepted', rider_staff_id = f.staff_id, rider_id = f.rider_id, rider_name = v_name,
           rider_phone = v_phone, accepted_at = pg_catalog.now(), version = version + 1, updated_at = pg_catalog.now(),
           needs_attention = NULL, needs_attention_at = NULL
     WHERE id = j.id AND status = 'offered' AND offers_expire_at > pg_catalog.now();
    v_won := FOUND;
    IF NOT v_won THEN
      UPDATE public.delivery_offers SET status = 'lost' WHERE id = f.id;
      RETURN pg_catalog.jsonb_build_object('ok', false, 'reply', 'taken', 'job_id', j.id);
    END IF;
    UPDATE public.delivery_offers SET status = 'lost', responded_at = pg_catalog.now()
     WHERE id IN (SELECT o.id FROM public.delivery_offers o WHERE o.job_id = j.id AND o.status = 'offered' ORDER BY o.id FOR UPDATE);
    PERFORM private.dispatch_assign_code(j.id);
    SELECT * INTO j FROM public.delivery_jobs WHERE id = j.id;
    PERFORM private.dispatch_outbox_add(j.business_id, j.order_id, j.id, 'rider_job', v_phone, 'v' || j.version::text,
      pg_catalog.jsonb_build_object('given', false));
    PERFORM private.dispatch_outbox_add(j.business_id, j.order_id, j.id, 'customer_accepted', NULL, 'v' || j.version::text);
    -- The winner's offers on OTHER jobs are withdrawn later, each in its own transaction (B r4 P2-6).
    PERFORM private.dispatch_outbox_add(j.business_id, NULL, j.id, 'withdraw_other_offers', v_phone, 'v' || j.version::text,
      pg_catalog.jsonb_build_object('rider_id', j.rider_id));
    RETURN pg_catalog.jsonb_build_object('ok', true, 'reply', 'accepted', 'job_id', j.id, 'business_id', j.business_id);
  END IF;

  -- Actions on the rider's own live job.
  IF j.rider_staff_id IS DISTINCT FROM f.staff_id OR j.rider_phone IS DISTINCT FROM v_phone
     OR f.status <> 'accepted' THEN
    RETURN pg_catalog.jsonb_build_object('ok', false, 'reply', 'invalid', 'job_id', j.id);
  END IF;
  v_gone := private.dispatch_rider_gone(f.staff_id, j.business_id, v_phone);
  IF v_gone IS NOT NULL THEN
    IF j.status IN ('accepted','picked_up','awaiting_code') THEN PERFORM private.dispatch_close_job(j.id, 'manual', NULL, v_gone); END IF;
    RETURN pg_catalog.jsonb_build_object('ok', false, 'reply', 'invalid', 'job_id', j.id);
  END IF;
  IF p_action = 'arrived' THEN
    IF j.status <> 'accepted' THEN RETURN pg_catalog.jsonb_build_object('ok', false, 'reply', 'invalid', 'job_id', j.id); END IF;
    IF j.arrived_at IS NOT NULL THEN
      RETURN pg_catalog.jsonb_build_object('ok', true, 'reply', 'arrived_again', 'job_id', j.id, 'business_id', j.business_id);
    END IF;
    UPDATE public.delivery_jobs SET arrived_at = pg_catalog.now(), updated_at = pg_catalog.now() WHERE id = j.id;
    IF j.ready_at IS NOT NULL AND j.ready_at > pg_catalog.now() AND j.arrived_nudged_at IS NULL THEN
      UPDATE public.delivery_jobs SET arrived_nudged_at = pg_catalog.now() WHERE id = j.id;
      PERFORM private.dispatch_outbox_add(j.business_id, j.order_id, j.id, 'shop_rider_arrived', NULL, 'arrived');
    END IF;
    RETURN pg_catalog.jsonb_build_object('ok', true, 'reply', 'arrived', 'job_id', j.id, 'business_id', j.business_id);
  END IF;
  IF p_action = 'show_pickup_code' THEN
    IF j.status <> 'accepted' THEN RETURN pg_catalog.jsonb_build_object('ok', false, 'reply', 'invalid', 'job_id', j.id); END IF;
    SELECT * INTO v_sec FROM public.delivery_job_secrets WHERE job_id = j.id FOR UPDATE;
    IF v_sec.pickup_code IS NULL OR v_sec.pickup_assignment IS DISTINCT FROM j.version THEN
      RETURN pg_catalog.jsonb_build_object('ok', false, 'reply', 'invalid', 'job_id', j.id);
    END IF;
    IF v_sec.pickup_code_sends >= 5
       OR (v_sec.pickup_code_last_sent_at IS NOT NULL AND v_sec.pickup_code_last_sent_at > pg_catalog.now() - interval '1 minute') THEN
      RETURN pg_catalog.jsonb_build_object('ok', false, 'reply', 'code_limit', 'job_id', j.id);
    END IF;
    UPDATE public.delivery_job_secrets SET pickup_code_sends = pickup_code_sends + 1,
           pickup_code_last_sent_at = pg_catalog.now(), updated_at = pg_catalog.now() WHERE job_id = j.id;
    PERFORM private.dispatch_outbox_add(j.business_id, j.order_id, j.id, 'rider_pickup_code', v_phone,
      'v' || j.version::text || ':' || (v_sec.pickup_code_sends + 1)::text);
    RETURN pg_catalog.jsonb_build_object('ok', true, 'reply', 'pickup_code_sent', 'job_id', j.id, 'business_id', j.business_id);
  END IF;
  -- delivered: ask for the customer's code (F44); the order must be out for delivery (S27 guard).
  -- Every tap that ends in a code prompt points the rider at this job (M613 S4): a typed code is checked
  -- against this job only. The rider row is locked after the order and the job (lock order).
  IF j.status = 'awaiting_code' THEN
    UPDATE public.riders SET code_job_id = j.id WHERE id = j.rider_id;
    RETURN pg_catalog.jsonb_build_object('ok', true, 'reply', 'code_prompt', 'job_id', j.id, 'business_id', j.business_id);
  END IF;
  IF j.status <> 'picked_up' THEN RETURN pg_catalog.jsonb_build_object('ok', false, 'reply', 'invalid', 'job_id', j.id); END IF;
  IF v_order.status <> 'shipped' THEN
    PERFORM private.dispatch_close_job(j.id, CASE WHEN v_order.status = 'cancelled' THEN 'cancelled' ELSE 'manual' END,
      CASE WHEN v_order.status = 'cancelled' THEN 'order_cancelled' ELSE 'order_status' END);
    RETURN pg_catalog.jsonb_build_object('ok', false, 'reply', 'too_late', 'job_id', j.id);
  END IF;
  SELECT * INTO v_sec FROM public.delivery_job_secrets WHERE job_id = j.id FOR UPDATE;
  IF v_sec.code_locked_at IS NOT NULL THEN
    RETURN pg_catalog.jsonb_build_object('ok', false, 'reply', 'code_locked', 'job_id', j.id);
  END IF;
  UPDATE public.delivery_jobs SET status = 'awaiting_code', updated_at = pg_catalog.now() WHERE id = j.id;
  UPDATE public.delivery_job_secrets SET awaiting_code_until = pg_catalog.now() + interval '15 minutes', updated_at = pg_catalog.now()
   WHERE job_id = j.id;
  UPDATE public.riders SET code_job_id = j.id WHERE id = j.rider_id;
  RETURN pg_catalog.jsonb_build_object('ok', true, 'reply', 'code_prompt', 'job_id', j.id, 'business_id', j.business_id);
END;
$$;

CREATE OR REPLACE FUNCTION private.dispatch_withdraw_other_offers(p_rider_id uuid)
RETURNS integer
LANGUAGE plpgsql
VOLATILE
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
  v_offer record;
  v_count integer := 0;
BEGIN
  FOR v_offer IN SELECT o.id, o.job_id FROM public.delivery_offers o
                  WHERE o.rider_id = p_rider_id AND o.status = 'offered' ORDER BY o.id LOOP
    PERFORM 1 FROM public.orders x WHERE x.id = (SELECT j.order_id FROM public.delivery_jobs j WHERE j.id = v_offer.job_id) FOR UPDATE;
    PERFORM 1 FROM public.delivery_jobs j WHERE j.id = v_offer.job_id FOR UPDATE;
    UPDATE public.delivery_offers o SET status = 'expired', responded_at = pg_catalog.now()
     WHERE o.id = v_offer.id AND o.status = 'offered'
       -- F9 (M613): only once the rider is at their own max. Read without a rider lock (a rider row is never
       -- locked before a job); Accept re-checks under the lock, so a kept offer can never take them over the max.
       AND (SELECT pg_catalog.count(*) FROM public.delivery_jobs h WHERE h.rider_id = p_rider_id AND h.id <> v_offer.job_id
              AND h.status IN ('accepted','picked_up','awaiting_code'))
           >= (SELECT rd.max_jobs FROM public.riders rd WHERE rd.id = p_rider_id);
    IF FOUND THEN v_count := v_count + 1; END IF;
  END LOOP;
  RETURN v_count;
END;
$$;

CREATE OR REPLACE FUNCTION private.dispatch_shop_action(p_job_id uuid, p_order_id uuid, p_business_id uuid,
  p_actor_user_id uuid, p_action text, p_staff_id uuid, p_minutes integer, p_channel_id uuid)
RETURNS jsonb
LANGUAGE plpgsql
VOLATILE
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
  v_order record;
  j public.delivery_jobs%ROWTYPE;
  v_job uuid;
  v_link record;
  v_old_phone text;
  v_result text;
  v_settings public.delivery_settings%ROWTYPE;
  v_channel uuid;
  v_max smallint;
  v_held integer;
BEGIN
  IF NOT EXISTS (SELECT 1 FROM public.businesses b WHERE b.id = p_business_id AND b.owner_id = p_actor_user_id) THEN
    RETURN '{"ok":false,"reason":"not_allowed"}'::jsonb;
  END IF;
  IF p_action NOT IN ('resend','give_to','mark_delivered','stop','wrong_person','new_code','ready','extend') THEN
    RETURN '{"ok":false,"reason":"invalid"}'::jsonb;
  END IF;
  SELECT o.id, o.business_id, o.status::text AS status INTO v_order FROM public.orders o
   WHERE o.id = COALESCE(p_order_id, (SELECT x.order_id FROM public.delivery_jobs x WHERE x.id = p_job_id))
     AND o.business_id = p_business_id FOR UPDATE;
  IF NOT FOUND THEN RETURN '{"ok":false,"reason":"not_found"}'::jsonb; END IF;
  IF p_job_id IS NOT NULL THEN
    SELECT * INTO j FROM public.delivery_jobs WHERE id = p_job_id AND order_id = v_order.id FOR UPDATE;
    IF NOT FOUND THEN RETURN '{"ok":false,"reason":"not_found"}'::jsonb; END IF;
  ELSE
    SELECT * INTO j FROM public.delivery_jobs WHERE order_id = v_order.id ORDER BY created_at DESC LIMIT 1 FOR UPDATE;
  END IF;

  IF p_action = 'resend' THEN
    IF j.id IS NOT NULL AND j.status IN ('scheduled','searching','offered','accepted','picked_up','awaiting_code') THEN
      RETURN '{"ok":false,"reason":"job_live"}'::jsonb;
    END IF;
    IF v_order.status NOT IN ('confirmed','processing','ready') THEN RETURN '{"ok":false,"reason":"order_status"}'::jsonb; END IF;
    IF private.dispatch_shop_state(p_business_id) <> 'ok' THEN RETURN '{"ok":false,"reason":"shop_unavailable"}'::jsonb; END IF;
    IF NOT private.dispatch_is_delivery_order(v_order.id) OR NOT private.dispatch_paid_proof(v_order.id) THEN
      RETURN '{"ok":false,"reason":"not_eligible"}'::jsonb;
    END IF;
    IF j.id IS NOT NULL AND j.status IN ('no_rider','manual') THEN
      UPDATE public.delivery_jobs SET status = 'cancelled', close_reason = 'replaced', closed_at = pg_catalog.now(),
             version = version + 1, updated_at = pg_catalog.now() WHERE id = j.id;
    END IF;
    SELECT * INTO v_settings FROM public.delivery_settings WHERE business_id = p_business_id;
    INSERT INTO public.delivery_jobs (business_id, order_id, status, offer_mode, ready_at, release_at, started_by)
    VALUES (p_business_id, v_order.id, 'scheduled', COALESCE(v_settings.offer_mode, 'all'), pg_catalog.now(), pg_catalog.now(), p_actor_user_id)
    RETURNING id INTO v_job;
    INSERT INTO public.delivery_job_secrets (job_id) VALUES (v_job);
    v_result := private.dispatch_release_locked(v_job, 'resend');
    RETURN pg_catalog.jsonb_build_object('ok', v_result IN ('released','no_rider','postponed'), 'reason', v_result, 'job_id', v_job);
  END IF;

  IF j.id IS NULL THEN RETURN '{"ok":false,"reason":"not_found"}'::jsonb; END IF;

  IF p_action = 'ready' THEN
    IF v_order.status IN ('confirmed','processing') THEN
      PERFORM private.dispatch_mark_own_write(j.id);
      UPDATE public.orders SET status = 'ready' WHERE id = v_order.id;
    ELSIF v_order.status <> 'ready' THEN
      RETURN '{"ok":false,"reason":"order_status"}'::jsonb;
    END IF;
    IF j.status <> 'scheduled' THEN RETURN pg_catalog.jsonb_build_object('ok', true, 'reason', 'already_released', 'job_id', j.id); END IF;
    v_result := private.dispatch_release_locked(j.id, 'shop_ready');
    RETURN pg_catalog.jsonb_build_object('ok', true, 'reason', v_result, 'job_id', j.id);
  END IF;

  IF p_action = 'extend' THEN
    IF j.status NOT IN ('scheduled','searching','offered','accepted') THEN RETURN '{"ok":false,"reason":"too_late"}'::jsonb; END IF;
    IF p_minutes IS NULL OR p_minutes < 1 OR p_minutes > 120
       OR (NOT j.running_late AND p_minutes NOT IN (10, 20, 30)) THEN
      RETURN '{"ok":false,"reason":"invalid_minutes"}'::jsonb;
    END IF;
    UPDATE public.delivery_jobs
       SET ready_at = GREATEST(COALESCE(ready_at, pg_catalog.now()), pg_catalog.now()) + pg_catalog.make_interval(mins => p_minutes),
           release_at = CASE WHEN status = 'scheduled' THEN release_at + pg_catalog.make_interval(mins => p_minutes) ELSE release_at END,
           extensions = extensions + 1, extended_minutes = extended_minutes + p_minutes,
           running_late = running_late OR extensions + 1 >= 3 OR extended_minutes + p_minutes >= 60,
           updated_at = pg_catalog.now()
     WHERE id = j.id;
    SELECT * INTO j FROM public.delivery_jobs WHERE id = j.id;
    IF j.status = 'accepted' THEN
      PERFORM private.dispatch_outbox_add(j.business_id, j.order_id, j.id, 'rider_more_time', j.rider_phone, 'x' || j.extensions::text);
    END IF;
    IF j.delay_notices < 3 AND j.customer_no_thanks_at IS NULL THEN
      UPDATE public.delivery_jobs SET delay_notices = delay_notices + 1 WHERE id = j.id;
      PERFORM private.dispatch_outbox_add(j.business_id, j.order_id, j.id, 'customer_more_time', NULL, 'x' || j.extensions::text,
        pg_catalog.jsonb_build_object('apology', j.running_late AND j.apology_sent_at IS NULL));
      IF j.running_late AND j.apology_sent_at IS NULL THEN
        UPDATE public.delivery_jobs SET apology_sent_at = pg_catalog.now() WHERE id = j.id;
      END IF;
    END IF;
    RETURN pg_catalog.jsonb_build_object('ok', true, 'reason', 'extended', 'job_id', j.id, 'ready_at', j.ready_at,
      'running_late', j.running_late);
  END IF;

  IF p_action = 'stop' THEN
    IF j.status NOT IN ('scheduled','searching','offered','accepted','picked_up','awaiting_code','no_rider','manual') THEN
      RETURN '{"ok":false,"reason":"closed"}'::jsonb;
    END IF;
    PERFORM private.dispatch_close_job(j.id, 'cancelled', 'shop_stopped');
    RETURN pg_catalog.jsonb_build_object('ok', true, 'reason', 'stopped', 'job_id', j.id);
  END IF;

  IF p_action = 'mark_delivered' THEN
    IF j.status NOT IN ('picked_up','awaiting_code','manual','no_rider','accepted') THEN RETURN '{"ok":false,"reason":"closed"}'::jsonb; END IF;
    IF v_order.status <> 'shipped' THEN
      PERFORM private.dispatch_close_job(j.id, CASE WHEN v_order.status = 'cancelled' THEN 'cancelled' ELSE 'manual' END,
        CASE WHEN v_order.status = 'cancelled' THEN 'order_cancelled' ELSE 'order_status' END);
      RETURN '{"ok":false,"reason":"order_status"}'::jsonb;
    END IF;
    PERFORM private.dispatch_mark_own_write(j.id);
    UPDATE public.orders SET status = 'delivered' WHERE id = v_order.id;
    UPDATE public.delivery_offers SET status = 'withdrawn' WHERE job_id = j.id AND status = 'offered';
    UPDATE public.delivery_jobs SET status = 'delivered', delivered_at = pg_catalog.now(), closed_at = pg_catalog.now(),
           close_reason = 'shop_delivered', needs_attention = NULL, version = version + 1, updated_at = pg_catalog.now()
     WHERE id = j.id;
    UPDATE public.delivery_job_secrets SET awaiting_code_until = NULL WHERE job_id = j.id;
    IF j.rider_phone IS NOT NULL THEN
      PERFORM private.dispatch_outbox_add(j.business_id, j.order_id, j.id, 'rider_job_closed', j.rider_phone, 'shop_delivered');
    END IF;
    PERFORM private.dispatch_outbox_add(j.business_id, j.order_id, j.id, 'customer_delivered', NULL, 'done');
    RETURN pg_catalog.jsonb_build_object('ok', true, 'reason', 'delivered', 'job_id', j.id);
  END IF;

  IF p_action = 'new_code' THEN
    IF j.status NOT IN ('picked_up','awaiting_code') THEN RETURN '{"ok":false,"reason":"invalid"}'::jsonb; END IF;
    IF v_order.status <> 'shipped' THEN
      PERFORM private.dispatch_close_job(j.id, CASE WHEN v_order.status = 'cancelled' THEN 'cancelled' ELSE 'manual' END,
        CASE WHEN v_order.status = 'cancelled' THEN 'order_cancelled' ELSE 'order_status' END);
      RETURN '{"ok":false,"reason":"order_status"}'::jsonb;
    END IF;
    UPDATE public.delivery_job_secrets SET delivery_code = private.dispatch_new_code(), code_attempts = 0, code_locked_at = NULL,
           updated_at = pg_catalog.now() WHERE job_id = j.id;
    UPDATE public.delivery_jobs SET needs_attention = NULL, needs_attention_at = NULL, version = version + 1,
           updated_at = pg_catalog.now() WHERE id = j.id;
    PERFORM private.dispatch_outbox_add(j.business_id, j.order_id, j.id, 'customer_new_code', NULL, 'v' || (j.version + 1)::text);
    RETURN pg_catalog.jsonb_build_object('ok', true, 'reason', 'new_code', 'job_id', j.id);
  END IF;

  IF p_action = 'wrong_person' THEN
    IF j.status <> 'accepted' THEN RETURN '{"ok":false,"reason":"invalid"}'::jsonb; END IF;
    IF v_order.status NOT IN ('confirmed','processing','ready') THEN RETURN '{"ok":false,"reason":"order_status"}'::jsonb; END IF;
    v_old_phone := j.rider_phone;
    UPDATE public.delivery_offers SET status = 'lost' WHERE job_id = j.id AND staff_id = j.rider_staff_id AND status = 'accepted';
    UPDATE public.delivery_jobs
       SET status = 'searching', excluded_rider_ids = pg_catalog.array_append(excluded_rider_ids, rider_id),
           rider_staff_id = NULL, rider_id = NULL, rider_name = NULL, rider_phone = NULL, accepted_at = NULL, arrived_at = NULL,
           arrived_nudged_at = NULL, needs_attention = NULL, needs_attention_at = NULL, version = version + 1, updated_at = pg_catalog.now()
     WHERE id = j.id;
    UPDATE public.delivery_job_secrets SET pickup_code = NULL, pickup_attempts = 0, pickup_locked_at = NULL,
           pickup_assignment = NULL, updated_at = pg_catalog.now() WHERE job_id = j.id;
    INSERT INTO public.delivery_job_events (business_id, job_id, kind, actor_user_id, actor_role, actor_label)
    VALUES (p_business_id, j.id, 'wrong_person', p_actor_user_id, 'owner', 'owner');
    PERFORM private.dispatch_outbox_add(j.business_id, j.order_id, j.id, 'rider_taken_back', v_old_phone, 'v' || (j.version + 1)::text);
    v_result := private.dispatch_release_locked(j.id, 'resend');
    RETURN pg_catalog.jsonb_build_object('ok', true, 'reason', v_result, 'job_id', j.id);
  END IF;

  -- give_to: any time before pickup, also after a pickup lock (F93); same conditional claim as Accept (S6).
  IF j.status NOT IN ('scheduled','searching','offered','no_rider','manual','accepted') THEN RETURN '{"ok":false,"reason":"invalid"}'::jsonb; END IF;
  IF v_order.status NOT IN ('confirmed','processing','ready') THEN
    PERFORM private.dispatch_close_job(j.id, CASE WHEN v_order.status = 'cancelled' THEN 'cancelled' ELSE 'manual' END,
      CASE WHEN v_order.status = 'cancelled' THEN 'order_cancelled' ELSE 'order_status' END);
    RETURN '{"ok":false,"reason":"order_status"}'::jsonb;
  END IF;
  IF NOT private.dispatch_paid_proof(v_order.id) THEN RETURN '{"ok":false,"reason":"not_eligible"}'::jsonb; END IF;
  IF j.give_count >= 5 THEN RETURN '{"ok":false,"reason":"limit"}'::jsonb; END IF;
  SELECT bs.id, bs.name, bs.rider_id, bs.rider_phone INTO v_link FROM public.business_staff bs
   WHERE bs.id = p_staff_id AND bs.business_id = p_business_id AND bs.is_rider AND bs.is_active AND bs.rider_status = 'active';
  IF NOT FOUND OR private.dispatch_rider_barred(p_business_id, v_link.rider_phone) THEN
    RETURN '{"ok":false,"reason":"rider_unavailable"}'::jsonb;
  END IF;
  -- The channel the rider talks to this shop on (P1-1): their open shift here, else the shop's channel the
  -- server resolved (S12). Every later WhatsApp tap and typed code is checked against it.
  SELECT s.channel_id INTO v_channel FROM public.rider_shifts s
   WHERE s.staff_id = v_link.id AND s.business_id = p_business_id AND s.ended_at IS NULL
   ORDER BY s.started_at DESC LIMIT 1;
  v_channel := COALESCE(v_channel, p_channel_id);
  IF v_channel IS NULL THEN RETURN '{"ok":false,"reason":"no_channel"}'::jsonb; END IF;
  -- The rider's own max, across every shop, not counting this job (F24, Q2 = A; M613 S2). Locked after the
  -- order and the job. Re-giving a job to the rider who holds it is never refused for capacity.
  SELECT r.max_jobs INTO v_max FROM public.riders r WHERE r.id = v_link.rider_id FOR NO KEY UPDATE;
  SELECT pg_catalog.count(*) INTO v_held FROM public.delivery_jobs h
   WHERE h.rider_id = v_link.rider_id AND h.id <> j.id AND h.status IN ('accepted','picked_up','awaiting_code');
  -- A re-give to the rider who already holds this job adds no job, so it is not refused even when they have
  -- since lowered their max below what they hold.
  IF NOT (j.status = 'accepted' AND j.rider_id IS NOT DISTINCT FROM v_link.rider_id)
     AND (v_max IS NULL OR v_held >= v_max) THEN
    RETURN '{"ok":false,"reason":"rider_busy"}'::jsonb;
  END IF;
  v_old_phone := CASE WHEN j.status = 'accepted' AND j.rider_staff_id IS DISTINCT FROM v_link.id THEN j.rider_phone END;
  UPDATE public.delivery_jobs
       SET status = 'accepted', rider_staff_id = v_link.id, rider_id = v_link.rider_id, rider_name = v_link.name,
           rider_phone = v_link.rider_phone, accepted_at = pg_catalog.now(), arrived_at = NULL, arrived_nudged_at = NULL,
           released_at = COALESCE(released_at, pg_catalog.now()), release_source = COALESCE(release_source, 'shop_give'),
           excluded_rider_ids = pg_catalog.array_remove(excluded_rider_ids, v_link.rider_id),
           needs_attention = NULL, needs_attention_at = NULL, give_count = give_count + 1,
           version = version + 1, updated_at = pg_catalog.now()
     WHERE id = j.id AND status IN ('scheduled','searching','offered','no_rider','manual','accepted');
  UPDATE public.delivery_offers SET status = CASE WHEN staff_id = v_link.id THEN 'accepted' ELSE 'withdrawn' END,
         responded_at = pg_catalog.now()
   WHERE job_id = j.id AND (status = 'offered' OR (status = 'accepted' AND staff_id IS DISTINCT FROM v_link.id));
  INSERT INTO public.delivery_offers (job_id, business_id, staff_id, rider_id, rider_phone, channel_id, status, expires_at, responded_at)
  VALUES (j.id, p_business_id, v_link.id, v_link.rider_id, v_link.rider_phone, v_channel, 'accepted', pg_catalog.now(), pg_catalog.now())
  ON CONFLICT (job_id, staff_id) DO UPDATE SET status = 'accepted', channel_id = EXCLUDED.channel_id, responded_at = pg_catalog.now();
  PERFORM private.dispatch_assign_code(j.id);
  SELECT * INTO j FROM public.delivery_jobs WHERE id = j.id;
  INSERT INTO public.delivery_job_events (business_id, job_id, kind, actor_user_id, actor_role, actor_label)
  VALUES (p_business_id, j.id, 'give_to', p_actor_user_id, 'owner', 'owner');
  IF v_old_phone IS NOT NULL THEN
    PERFORM private.dispatch_outbox_add(j.business_id, j.order_id, j.id, 'rider_taken_back', v_old_phone, 'v' || j.version::text);
  END IF;
  PERFORM private.dispatch_outbox_add(j.business_id, j.order_id, j.id, 'rider_job', v_link.rider_phone, 'v' || j.version::text,
    pg_catalog.jsonb_build_object('given', true));
  PERFORM private.dispatch_outbox_add(j.business_id, NULL, j.id, 'withdraw_other_offers', v_link.rider_phone, 'v' || j.version::text,
    pg_catalog.jsonb_build_object('rider_id', v_link.rider_id));
  RETURN pg_catalog.jsonb_build_object('ok', true, 'reason', 'given', 'job_id', j.id);
END;
$$;

CREATE OR REPLACE FUNCTION private.rider_clock_in(p_phone text, p_channel_id uuid, p_business_ids uuid[])
RETURNS jsonb
LANGUAGE plpgsql
VOLATILE
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
  v_biz uuid;
  v_link record;
  v_on uuid[] := '{}';
  v_skipped jsonb := '[]'::jsonb;
  v_state text;
  v_shift public.rider_shifts%ROWTYPE;
  v_job uuid;
BEGIN
  IF p_phone IS NULL OR p_channel_id IS NULL THEN RETURN '{"ok":false,"on":[]}'::jsonb; END IF;
  FOREACH v_biz IN ARRAY COALESCE(p_business_ids, '{}') LOOP
    SELECT bs.id, bs.rider_id INTO v_link FROM public.business_staff bs
     WHERE bs.business_id = v_biz AND bs.is_rider AND bs.is_active AND bs.rider_status = 'active' AND bs.rider_phone = p_phone;
    IF NOT FOUND THEN CONTINUE; END IF;
    v_state := private.dispatch_shop_state(v_biz);
    IF v_state <> 'ok' OR private.dispatch_rider_barred(v_biz, p_phone) THEN
      v_skipped := v_skipped || pg_catalog.jsonb_build_object('business_id', v_biz, 'reason', CASE WHEN v_state = 'ok' THEN 'barred' ELSE v_state END);
      CONTINUE;
    END IF;
    SELECT * INTO v_shift FROM public.rider_shifts s WHERE s.staff_id = v_link.id AND s.ended_at IS NULL FOR UPDATE;
    IF FOUND AND v_shift.channel_id IS DISTINCT FROM p_channel_id THEN
      PERFORM private.rider_end_shift(v_shift.id, 'channel_changed');
      v_shift := NULL;
    END IF;
    IF v_shift.id IS NOT NULL THEN
      UPDATE public.rider_shifts SET last_inbound_at = pg_catalog.now(), reminded_at = NULL WHERE id = v_shift.id;
    ELSE
      INSERT INTO public.rider_shifts (business_id, staff_id, rider_id, channel_id, rider_phone)
      VALUES (v_biz, v_link.id, v_link.rider_id, p_channel_id, p_phone);
    END IF;
    v_on := v_on || v_biz;
  END LOOP;
  -- Jobs still open for acceptance in these shops reach the new rider too (each job: order -> job lock).
  FOR v_job IN SELECT j.id FROM public.delivery_jobs j WHERE j.business_id = ANY (v_on) AND j.status = 'offered'
                  AND j.offers_expire_at > pg_catalog.now() ORDER BY j.id LOOP
    PERFORM 1 FROM public.orders x WHERE x.id = (SELECT d.order_id FROM public.delivery_jobs d WHERE d.id = v_job) FOR UPDATE;
    PERFORM 1 FROM public.delivery_jobs d WHERE d.id = v_job FOR UPDATE;
    PERFORM private.dispatch_top_up_offers(v_job);
  END LOOP;
  RETURN pg_catalog.jsonb_build_object('ok', pg_catalog.cardinality(v_on) > 0, 'on', pg_catalog.to_jsonb(v_on), 'skipped', v_skipped,
    'live_job', (SELECT j.id FROM public.delivery_jobs j WHERE j.rider_phone = p_phone
                   AND j.status IN ('accepted','picked_up','awaiting_code') ORDER BY j.accepted_at, j.id LIMIT 1),
    'live_jobs', pg_catalog.to_jsonb(ARRAY(SELECT j.id FROM public.delivery_jobs j WHERE j.rider_phone = p_phone
                   AND j.status IN ('accepted','picked_up','awaiting_code') ORDER BY j.accepted_at, j.id)));
END;
$$;

-- F14: "Off duty" (all shops on this channel) or "Switch off a shop" (one). A live job is kept (Q18 item 2).
CREATE OR REPLACE FUNCTION private.rider_clock_out(p_phone text, p_channel_id uuid, p_business_id uuid)
RETURNS jsonb
LANGUAGE plpgsql
VOLATILE
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
  s record;
  v_off uuid[] := '{}';
BEGIN
  FOR s IN SELECT x.id, x.business_id FROM public.rider_shifts x
            WHERE x.rider_phone = p_phone AND x.ended_at IS NULL
              AND (p_channel_id IS NULL OR x.channel_id = p_channel_id)
              AND (p_business_id IS NULL OR x.business_id = p_business_id) ORDER BY x.id LOOP
    PERFORM private.rider_end_shift(s.id, CASE WHEN p_business_id IS NULL THEN 'off_duty' ELSE 'shop_switched_off' END);
    v_off := v_off || s.business_id;
  END LOOP;
  RETURN pg_catalog.jsonb_build_object('ok', true, 'off', pg_catalog.to_jsonb(v_off),
    'live_job', (SELECT j.id FROM public.delivery_jobs j WHERE j.rider_phone = p_phone
                   AND j.status IN ('accepted','picked_up','awaiting_code') ORDER BY j.accepted_at, j.id LIMIT 1),
    'live_jobs', pg_catalog.to_jsonb(ARRAY(SELECT j.id FROM public.delivery_jobs j WHERE j.rider_phone = p_phone
                   AND j.status IN ('accepted','picked_up','awaiting_code') ORDER BY j.accepted_at, j.id)));
END;
$$;

-- §5
DROP FUNCTION IF EXISTS public.svc_dispatch_delivery_code(text, uuid, uuid, text);
DROP FUNCTION IF EXISTS private.dispatch_delivery_code(text, uuid, uuid, text);
CREATE OR REPLACE FUNCTION private.dispatch_delivery_code(p_phone text, p_channel_id uuid, p_web_session_id uuid, p_code text,
  p_job_id uuid DEFAULT NULL)
RETURNS jsonb
LANGUAGE plpgsql
VOLATILE
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
  v_phone text := p_phone;
  v_web boolean := p_web_session_id IS NOT NULL;
  v_job uuid;
  v_ptr uuid;
  v_biz uuid;
  v_order record;
  j public.delivery_jobs%ROWTYPE;
  v_sec public.delivery_job_secrets%ROWTYPE;
  v_gone text;
BEGIN
  IF v_web THEN
    v_phone := private.rider_web_session_phone(p_web_session_id);
    IF v_phone IS NULL THEN RETURN '{"ok":false,"reply":"session_ended"}'::jsonb; END IF;
  END IF;
  IF v_phone IS NULL OR p_code IS NULL OR p_code !~ '^[0-9]{4}$' THEN RETURN '{"ok":false,"reply":"not_awaiting"}'::jsonb; END IF;
  -- Which job (S4): the one the page names, else the one the rider last tapped Delivered on. Never a guess.
  IF p_job_id IS NOT NULL THEN
    v_job := p_job_id;
  ELSE
    SELECT r.code_job_id INTO v_ptr FROM public.riders r WHERE r.phone = v_phone;
    v_job := v_ptr;
  END IF;
  -- The job must be this number's, waiting for a code, and (except on the web) on the number the code was typed on.
  IF v_job IS NOT NULL AND NOT EXISTS (SELECT 1 FROM public.delivery_jobs x
       WHERE x.id = v_job AND x.rider_phone = v_phone AND x.status = 'awaiting_code'
         AND (v_web OR EXISTS (SELECT 1 FROM public.delivery_offers o
                WHERE o.job_id = x.id AND o.staff_id = x.rider_staff_id AND o.channel_id IS NOT DISTINCT FROM p_channel_id))) THEN
    v_job := NULL;
  END IF;
  IF v_job IS NOT NULL THEN
    SELECT o.id, o.status::text AS status INTO v_order FROM public.orders o
     WHERE o.id = (SELECT x.order_id FROM public.delivery_jobs x WHERE x.id = v_job) FOR UPDATE;
    SELECT * INTO j FROM public.delivery_jobs WHERE id = v_job FOR UPDATE;
    IF j.status <> 'awaiting_code' OR j.rider_phone <> v_phone THEN
      v_job := NULL;
    ELSIF p_job_id IS NULL THEN
      -- The pointer must not have moved since it was read (a Delivered tap on another job in between). The rider
      -- row is only read, after the order and the job, and no second job is locked (lock order, no deadlock).
      SELECT r.code_job_id INTO v_ptr FROM public.riders r WHERE r.id = j.rider_id FOR SHARE;
      IF v_ptr IS DISTINCT FROM j.id THEN
        RETURN pg_catalog.jsonb_build_object('ok', false, 'reply', 'tap_delivered', 'business_id', j.business_id);
      END IF;
    END IF;
  END IF;
  IF v_job IS NULL THEN
    -- A job named by the page is checked alone.
    IF p_job_id IS NOT NULL THEN RETURN '{"ok":false,"reply":"not_awaiting"}'::jsonb; END IF;
    -- Another order on this number waits for its code: ask the rider to tap Delivered on the one they are at
    -- (S-MJ7). Its business sends the reply, on this number. Nothing is locked or counted.
    SELECT x.business_id INTO v_biz FROM public.delivery_jobs x
     WHERE x.rider_phone = v_phone AND x.status = 'awaiting_code'
       AND (v_web OR EXISTS (SELECT 1 FROM public.delivery_offers o
              WHERE o.job_id = x.id AND o.staff_id = x.rider_staff_id AND o.channel_id IS NOT DISTINCT FROM p_channel_id))
     ORDER BY x.updated_at DESC, x.id LIMIT 1;
    IF FOUND THEN
      RETURN pg_catalog.jsonb_build_object('ok', false, 'reply', 'tap_delivered', 'business_id', v_biz);
    END IF;
    RETURN '{"ok":false,"reply":"not_awaiting"}'::jsonb;
  END IF;
  -- From here on: the M599 check, unchanged, on this one job.
  v_gone := private.dispatch_rider_gone(j.rider_staff_id, j.business_id, v_phone);
  IF v_gone IS NOT NULL THEN
    PERFORM private.dispatch_close_job(j.id, 'manual', NULL, v_gone);
    RETURN pg_catalog.jsonb_build_object('ok', false, 'reply', 'invalid', 'job_id', j.id);
  END IF;
  SELECT * INTO v_sec FROM public.delivery_job_secrets WHERE job_id = j.id FOR UPDATE;
  IF v_sec.awaiting_code_until IS NULL OR v_sec.awaiting_code_until <= pg_catalog.now() THEN
    UPDATE public.delivery_jobs SET status = 'picked_up', updated_at = pg_catalog.now() WHERE id = j.id;
    UPDATE public.delivery_job_secrets SET awaiting_code_until = NULL WHERE job_id = j.id;
    RETURN pg_catalog.jsonb_build_object('ok', false, 'reply', 'code_time_up', 'job_id', j.id, 'business_id', j.business_id);
  END IF;
  IF v_order.status <> 'shipped' THEN
    PERFORM private.dispatch_close_job(j.id, CASE WHEN v_order.status = 'cancelled' THEN 'cancelled' ELSE 'manual' END,
      CASE WHEN v_order.status = 'cancelled' THEN 'order_cancelled' ELSE 'order_status' END);
    RETURN pg_catalog.jsonb_build_object('ok', false, 'reply', 'too_late', 'job_id', j.id, 'business_id', j.business_id);
  END IF;
  IF v_sec.delivery_code IS NULL OR v_sec.delivery_code <> p_code THEN
    UPDATE public.delivery_job_secrets SET code_attempts = code_attempts + 1, updated_at = pg_catalog.now() WHERE job_id = j.id;
    IF v_sec.code_attempts + 1 >= 5 THEN
      UPDATE public.delivery_job_secrets SET code_locked_at = pg_catalog.now(), awaiting_code_until = NULL WHERE job_id = j.id;
      UPDATE public.delivery_jobs SET status = 'picked_up', needs_attention = 'code_locked', needs_attention_at = pg_catalog.now(),
             updated_at = pg_catalog.now() WHERE id = j.id;
      PERFORM private.dispatch_outbox_add(j.business_id, j.order_id, j.id, 'shop_code_locked', NULL, 'v' || j.version::text);
      RETURN pg_catalog.jsonb_build_object('ok', false, 'reply', 'code_locked', 'job_id', j.id, 'business_id', j.business_id);
    END IF;
    RETURN pg_catalog.jsonb_build_object('ok', false, 'reply', 'code_wrong', 'tries_left', 5 - (v_sec.code_attempts + 1),
      'job_id', j.id, 'business_id', j.business_id);
  END IF;
  PERFORM private.dispatch_mark_own_write(j.id);
  UPDATE public.orders SET status = 'delivered' WHERE id = j.order_id;
  UPDATE public.delivery_jobs SET status = 'delivered', delivered_at = pg_catalog.now(), closed_at = pg_catalog.now(),
         close_reason = 'delivered', version = version + 1, updated_at = pg_catalog.now() WHERE id = j.id;
  UPDATE public.delivery_job_secrets SET awaiting_code_until = NULL, updated_at = pg_catalog.now() WHERE job_id = j.id;
  PERFORM private.dispatch_outbox_add(j.business_id, j.order_id, j.id, 'rider_delivered', v_phone, 'done');
  PERFORM private.dispatch_outbox_add(j.business_id, j.order_id, j.id, 'customer_delivered', NULL, 'done');
  RETURN pg_catalog.jsonb_build_object('ok', true, 'reply', 'delivered', 'job_id', j.id, 'business_id', j.business_id);
END;
$$;

CREATE OR REPLACE FUNCTION public.svc_dispatch_delivery_code(p_phone text, p_channel_id uuid, p_web_session_id uuid,
  p_code text, p_job_id uuid DEFAULT NULL)
RETURNS jsonb LANGUAGE sql VOLATILE SECURITY INVOKER SET search_path TO 'public', 'pg_temp'
AS $w$ SELECT private.dispatch_delivery_code(p_phone, p_channel_id, p_web_session_id, p_code, p_job_id) $w$;

-- §6
CREATE OR REPLACE FUNCTION private.rider_set_max_jobs(p_phone text, p_channel_id uuid, p_web_session_id uuid, p_max integer)
RETURNS jsonb
LANGUAGE plpgsql
VOLATILE
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
  v_phone text := p_phone;
  v_rider uuid;
BEGIN
  IF p_web_session_id IS NOT NULL THEN
    v_phone := private.rider_web_session_phone(p_web_session_id);
    IF v_phone IS NULL THEN RETURN '{"ok":false,"reply":"session_ended"}'::jsonb; END IF;
  ELSIF p_channel_id IS NULL OR NOT EXISTS (SELECT 1 FROM public.whatsapp_channels c
          WHERE c.id = p_channel_id AND c.channel_type = 'shared') THEN
    -- Never on a shop's own number (F29): the max is the rider's own, for every shop.
    RETURN '{"ok":false,"reply":"invalid"}'::jsonb;
  END IF;
  IF v_phone IS NULL OR p_max IS NULL OR p_max < 1 OR p_max > 10 THEN RETURN '{"ok":false,"reply":"invalid"}'::jsonb; END IF;
  -- Only a rider with an active link to a shop; never creates a riders row.
  SELECT r.id INTO v_rider FROM public.riders r
   WHERE r.phone = v_phone
     AND EXISTS (SELECT 1 FROM public.business_staff bs WHERE bs.rider_id = r.id AND bs.rider_phone = r.phone
                   AND bs.is_rider AND bs.is_active AND bs.rider_status = 'active');
  IF v_rider IS NULL THEN RETURN '{"ok":false,"reply":"invalid"}'::jsonb; END IF;
  UPDATE public.riders SET max_jobs = p_max WHERE id = v_rider;
  RETURN pg_catalog.jsonb_build_object('ok', true, 'reply', 'saved', 'max_jobs', p_max);
END;
$$;

CREATE OR REPLACE FUNCTION public.svc_rider_set_max_jobs(p_phone text, p_channel_id uuid, p_web_session_id uuid, p_max integer)
RETURNS jsonb LANGUAGE sql VOLATILE SECURITY INVOKER SET search_path TO 'public', 'pg_temp'
AS $w$ SELECT private.rider_set_max_jobs(p_phone, p_channel_id, p_web_session_id, p_max) $w$;

-- Grants, as M599: private functions service_role only; svc_ wrappers service_role only.
REVOKE ALL ON FUNCTION private.dispatch_top_up_offers(uuid) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION private.dispatch_top_up_offers(uuid) TO service_role;
REVOKE ALL ON FUNCTION private.dispatch_rider_action(uuid, text, uuid, uuid, text, text) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION private.dispatch_rider_action(uuid, text, uuid, uuid, text, text) TO service_role;
REVOKE ALL ON FUNCTION private.dispatch_withdraw_other_offers(uuid) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION private.dispatch_withdraw_other_offers(uuid) TO service_role;
REVOKE ALL ON FUNCTION private.dispatch_shop_action(uuid, uuid, uuid, uuid, text, uuid, integer, uuid) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION private.dispatch_shop_action(uuid, uuid, uuid, uuid, text, uuid, integer, uuid) TO service_role;
REVOKE ALL ON FUNCTION private.rider_clock_in(text, uuid, uuid[]) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION private.rider_clock_in(text, uuid, uuid[]) TO service_role;
REVOKE ALL ON FUNCTION private.rider_clock_out(text, uuid, uuid) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION private.rider_clock_out(text, uuid, uuid) TO service_role;
REVOKE ALL ON FUNCTION private.dispatch_delivery_code(text, uuid, uuid, text, uuid) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION private.dispatch_delivery_code(text, uuid, uuid, text, uuid) TO service_role;
REVOKE ALL ON FUNCTION public.svc_dispatch_delivery_code(text, uuid, uuid, text, uuid) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.svc_dispatch_delivery_code(text, uuid, uuid, text, uuid) TO service_role;
REVOKE ALL ON FUNCTION private.rider_set_max_jobs(text, uuid, uuid, integer) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION private.rider_set_max_jobs(text, uuid, uuid, integer) TO service_role;
REVOKE ALL ON FUNCTION public.svc_rider_set_max_jobs(text, uuid, uuid, integer) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.svc_rider_set_max_jobs(text, uuid, uuid, integer) TO service_role;

-- Self-check (raises, undoing the file, if anything is off).
DO $$
DECLARE
  v_n integer;
BEGIN
  SELECT pg_catalog.count(*) INTO v_n FROM pg_catalog.pg_proc p JOIN pg_catalog.pg_namespace n ON n.oid = p.pronamespace
   WHERE (n.nspname = 'private' AND p.proname = 'dispatch_delivery_code')
      OR (n.nspname = 'public' AND p.proname = 'svc_dispatch_delivery_code');
  IF v_n <> 2 THEN RAISE EXCEPTION 'M613: expected one dispatch_delivery_code and one svc_ wrapper, found %', v_n; END IF;
  IF EXISTS (SELECT 1 FROM pg_catalog.pg_class c JOIN pg_catalog.pg_namespace n ON n.oid = c.relnamespace
              WHERE n.nspname = 'public' AND c.relname = 'delivery_jobs_one_live_per_rider') THEN
    RAISE EXCEPTION 'M613: delivery_jobs_one_live_per_rider still exists';
  END IF;
  IF NOT (SELECT c.relrowsecurity FROM pg_catalog.pg_class c WHERE c.oid = 'public.riders'::regclass) THEN
    RAISE EXCEPTION 'M613: RLS off on riders';
  END IF;
END $$;

COMMIT;
