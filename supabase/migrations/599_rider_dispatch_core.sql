-- M599: rider delivery dispatch, step 1 (the shop's own riders) — database core.
-- Requirements r9.1 (private; Owner approved the build 2026-12-08). CTO: X1 per-minute cron + lazy expiry,
-- X3 new `delivery` capability (Pro, Premium, trial), X5 fair-use billing (app side), X6 platform link (app side).
--
-- Everything here is OFF until the platform setting `rider_dispatch_enabled` is set to true AND a shop switches
-- dispatch on (delivery_settings.dispatch_enabled, default false). With both off, the only live effect is the
-- orders trigger (§7), which inserts at most one outbox row per order status change and never raises.
--
-- §1  capability_type value 'delivery' (X3).
-- §2  riders (one row per WhatsApp number) and the rider link columns on business_staff (S1), with the
--     SECURITY INVOKER guard trigger (S2) and the link-change hook (S3).
-- §3  tables: delivery_settings, rider_shifts, delivery_jobs, delivery_offers, delivery_job_secrets,
--     delivery_message_refs, delivery_outbox, delivery_job_events, order_handover_grants, rider_consents,
--     rider_invites, rider_add_drafts, rider_web_logins, rider_web_sessions, private.dispatch_write_marks.
-- §4  RLS and grants (S10): owner + admin SELECT on settings/shifts/jobs/offers/events; everything else
--     service_role only. Append-only guards on rider_consents and delivery_job_events.
-- §5  helpers: shop state, plan check, paid proof (S5), rider checks (S15), codes, outbox insert.
-- §6  job lifecycle: reconcile (S7 rules a–f), release (F88), offers, claim (S6), rider actions, hand over
--     (S27/S28), shop actions (F31, F81, F92, F93), timer ticks (S8), outbox claim/complete.
-- §7  orders trigger (S7, never raises) and business_members status trigger (S28).
-- §8  links, invites, consent, clock in/out, grants, settings, ADD RIDER drafts, rider web sign-in.
-- §9  svc_ wrappers (SECURITY INVOKER, EXECUTE service_role only) and the self-check.
--
-- Lock order everywhere: order row, then job, then offers / secrets (S6). No digest(): codes and tokens are
-- hashed by the server before they reach the database, so DB-001/DB-006 do not apply. DB-002: every function
-- is new. DB-003: RLS on every new table. No payment, fee, payout or refund row is written (S17).
-- ROLLBACK: docs/ops/599-rider-dispatch-rollback.sql (drops only what this file adds; revert the app first).
BEGIN;

-- §1 ─────────────────────────────────────────────────────────────────────────────────────────────────────────
ALTER TYPE public.capability_type ADD VALUE IF NOT EXISTS 'delivery';

-- §2 ─────────────────────────────────────────────────────────────────────────────────────────────────────────
CREATE TABLE IF NOT EXISTS public.riders (
  id                 uuid        PRIMARY KEY DEFAULT gen_random_uuid(),
  phone              text        NOT NULL UNIQUE CHECK (phone ~ '^[1-9][0-9]{6,14}$'),
  invites_blocked_at timestamptz,
  created_at         timestamptz NOT NULL DEFAULT now()
);

ALTER TABLE public.business_staff
  ADD COLUMN IF NOT EXISTS is_rider        boolean NOT NULL DEFAULT false,
  ADD COLUMN IF NOT EXISTS rider_id        uuid REFERENCES public.riders(id) ON DELETE RESTRICT,
  ADD COLUMN IF NOT EXISTS rider_phone     text,
  ADD COLUMN IF NOT EXISTS rider_status    text,
  ADD COLUMN IF NOT EXISTS rider_status_at timestamptz;

DO $$ BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'business_staff_rider_status_check') THEN
    ALTER TABLE public.business_staff ADD CONSTRAINT business_staff_rider_status_check
      CHECK (rider_status IS NULL OR rider_status IN ('invited','active','paused','declined','left','removed'));
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'business_staff_rider_complete_check') THEN
    ALTER TABLE public.business_staff ADD CONSTRAINT business_staff_rider_complete_check
      CHECK (NOT is_rider OR (rider_id IS NOT NULL AND rider_phone IS NOT NULL AND rider_status IS NOT NULL));
  END IF;
END $$;

CREATE UNIQUE INDEX IF NOT EXISTS business_staff_one_live_rider_link
  ON public.business_staff (business_id, rider_id)
  WHERE is_rider AND rider_status NOT IN ('removed','left','declined');
CREATE INDEX IF NOT EXISTS business_staff_rider_phone_idx ON public.business_staff (rider_phone) WHERE is_rider;

-- S2: rider columns are server-only. SECURITY INVOKER on purpose: inside the private definer functions
-- current_user is the function owner, so only browser (authenticated) and anon sessions are refused.
CREATE OR REPLACE FUNCTION private.business_staff_rider_guard()
RETURNS trigger
LANGUAGE plpgsql
SECURITY INVOKER
SET search_path = ''
AS $$
DECLARE
  v_browser boolean := current_user IN ('authenticated', 'anon');
BEGIN
  IF TG_OP = 'DELETE' THEN
    IF v_browser AND OLD.is_rider THEN
      RAISE EXCEPTION 'Riders are removed through Waaiio, not deleted' USING ERRCODE = '42501';
    END IF;
    RETURN OLD;
  END IF;
  IF TG_OP = 'INSERT' THEN
    IF v_browser AND (NEW.is_rider OR NEW.rider_id IS NOT NULL OR NEW.rider_phone IS NOT NULL
                      OR NEW.rider_status IS NOT NULL OR NEW.rider_status_at IS NOT NULL) THEN
      RAISE EXCEPTION 'Rider fields are set by Waaiio only' USING ERRCODE = '42501';
    END IF;
    RETURN NEW;
  END IF;
  -- UPDATE
  IF OLD.rider_id IS NOT NULL AND (NEW.rider_id IS DISTINCT FROM OLD.rider_id
                                   OR NEW.rider_phone IS DISTINCT FROM OLD.rider_phone) THEN
    RAISE EXCEPTION 'A rider link''s number cannot change' USING ERRCODE = '42501';
  END IF;
  IF v_browser AND (NEW.is_rider IS DISTINCT FROM OLD.is_rider OR NEW.rider_id IS DISTINCT FROM OLD.rider_id
                    OR NEW.rider_phone IS DISTINCT FROM OLD.rider_phone OR NEW.rider_status IS DISTINCT FROM OLD.rider_status
                    OR NEW.rider_status_at IS DISTINCT FROM OLD.rider_status_at) THEN
    RAISE EXCEPTION 'Rider fields are set by Waaiio only' USING ERRCODE = '42501';
  END IF;
  IF v_browser AND OLD.is_rider AND (NEW.phone IS DISTINCT FROM OLD.phone) THEN
    RAISE EXCEPTION 'A rider link''s number cannot change' USING ERRCODE = '42501';
  END IF;
  -- A rider link belongs to one shop for good: moving it would skip the other shop's invite and the rider's Yes.
  IF OLD.rider_id IS NOT NULL AND NEW.business_id IS DISTINCT FROM OLD.business_id THEN
    RAISE EXCEPTION 'A rider link cannot move to another shop' USING ERRCODE = '42501';
  END IF;
  -- A removed, left or declined link stays closed: the rider must be invited again and say Yes.
  IF v_browser AND OLD.is_rider AND OLD.rider_status IN ('removed','left','declined')
     AND NEW.is_active IS TRUE AND OLD.is_active IS NOT TRUE THEN
    RAISE EXCEPTION 'Invite the rider again instead' USING ERRCODE = '42501';
  END IF;
  RETURN NEW;
END;
$$;
REVOKE ALL ON FUNCTION private.business_staff_rider_guard() FROM PUBLIC, anon, authenticated;
DROP TRIGGER IF EXISTS business_staff_rider_guard ON public.business_staff;
CREATE TRIGGER business_staff_rider_guard
  BEFORE INSERT OR UPDATE OR DELETE ON public.business_staff
  FOR EACH ROW EXECUTE FUNCTION private.business_staff_rider_guard();

-- §3 ─────────────────────────────────────────────────────────────────────────────────────────────────────────
CREATE TABLE IF NOT EXISTS public.delivery_settings (
  business_id      uuid        PRIMARY KEY REFERENCES public.businesses(id) ON DELETE CASCADE,
  dispatch_enabled boolean     NOT NULL DEFAULT false,
  prep_minutes     integer     CHECK (prep_minutes IS NULL OR prep_minutes = 0 OR prep_minutes BETWEEN 5 AND 240),
  lead_minutes     integer     NOT NULL DEFAULT 10 CHECK (lead_minutes BETWEEN 0 AND 60),
  offer_mode       text        NOT NULL DEFAULT 'all' CHECK (offer_mode IN ('all','sequential')),
  updated_by       uuid,
  updated_at       timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS public.rider_shifts (
  id              uuid        PRIMARY KEY DEFAULT gen_random_uuid(),
  business_id     uuid        NOT NULL REFERENCES public.businesses(id) ON DELETE CASCADE,
  staff_id        uuid        REFERENCES public.business_staff(id) ON DELETE SET NULL,
  rider_id        uuid        REFERENCES public.riders(id) ON DELETE SET NULL,
  channel_id      uuid,
  rider_phone     text        NOT NULL,
  started_at      timestamptz NOT NULL DEFAULT now(),
  last_inbound_at timestamptz NOT NULL DEFAULT now(),
  reminded_at     timestamptz,
  ended_at        timestamptz,
  end_reason      text        CHECK (end_reason IS NULL OR end_reason IN ('off_duty','window_closed','removed','left',
                    'paused','shop_switched_off','stopped','blocked','suspended','channel_changed','plan_ended','dispatch_off'))
);
CREATE UNIQUE INDEX IF NOT EXISTS rider_shifts_one_open ON public.rider_shifts (staff_id) WHERE ended_at IS NULL;
CREATE INDEX IF NOT EXISTS rider_shifts_open_phone ON public.rider_shifts (rider_phone, channel_id) WHERE ended_at IS NULL;
CREATE INDEX IF NOT EXISTS rider_shifts_open_business ON public.rider_shifts (business_id) WHERE ended_at IS NULL;

CREATE TABLE IF NOT EXISTS public.delivery_jobs (
  id                uuid        PRIMARY KEY DEFAULT gen_random_uuid(),
  business_id       uuid        NOT NULL REFERENCES public.businesses(id) ON DELETE CASCADE,
  order_id          uuid        NOT NULL REFERENCES public.orders(id) ON DELETE CASCADE,
  source            text        NOT NULL DEFAULT 'shop_order' CHECK (source IN ('shop_order')),
  status            text        NOT NULL CHECK (status IN ('scheduled','searching','offered','accepted','picked_up',
                                  'awaiting_code','delivered','no_rider','manual','cancelled')),
  offer_mode        text        NOT NULL DEFAULT 'all' CHECK (offer_mode IN ('all','sequential')),
  rider_staff_id    uuid        REFERENCES public.business_staff(id) ON DELETE SET NULL,
  rider_id          uuid        REFERENCES public.riders(id) ON DELETE SET NULL,
  rider_name        text,
  rider_phone       text,
  excluded_rider_ids uuid[]     NOT NULL DEFAULT '{}',
  offers_expire_at  timestamptz,
  ready_at          timestamptz,
  release_at        timestamptz,
  released_at       timestamptz,
  release_source    text        CHECK (release_source IS NULL OR release_source IN ('timer','shop_ready','shop_give','resend')),
  extensions        integer     NOT NULL DEFAULT 0,
  extended_minutes  integer     NOT NULL DEFAULT 0,
  running_late      boolean     NOT NULL DEFAULT false,
  apology_sent_at   timestamptz,
  delay_notices     integer     NOT NULL DEFAULT 0,
  arrived_at        timestamptz,
  arrived_nudged_at timestamptz,
  accepted_at       timestamptz,
  picked_up_at      timestamptz,
  delivered_at      timestamptz,
  wait_minutes      integer,
  needs_attention   text        CHECK (needs_attention IS NULL OR needs_attention IN ('no_rider','rider_paused',
                                  'rider_removed','rider_left','pickup_locked','code_locked','proof_gone',
                                  'channel_changed','shop_unavailable','rider_blocked')),
  needs_attention_at timestamptz,
  give_count        integer     NOT NULL DEFAULT 0,
  customer_no_thanks_at timestamptz,
  track_replies     integer     NOT NULL DEFAULT 0,
  last_track_reply_at timestamptz,
  started_by        uuid,
  closed_at         timestamptz,
  close_reason      text        CHECK (close_reason IS NULL OR close_reason IN ('delivered','shop_delivered','shop_stopped',
                                  'order_cancelled','order_status','proof_gone','shop_unavailable','replaced')),
  version           integer     NOT NULL DEFAULT 0,
  created_at        timestamptz NOT NULL DEFAULT now(),
  updated_at        timestamptz NOT NULL DEFAULT now()
);
CREATE UNIQUE INDEX IF NOT EXISTS delivery_jobs_one_live_per_order ON public.delivery_jobs (order_id)
  WHERE status IN ('scheduled','searching','offered','accepted','picked_up','awaiting_code');
-- Q7 = A: one live job per rider across every shop (D15/F66).
CREATE UNIQUE INDEX IF NOT EXISTS delivery_jobs_one_live_per_rider ON public.delivery_jobs (rider_id)
  WHERE status IN ('accepted','picked_up','awaiting_code');
CREATE INDEX IF NOT EXISTS delivery_jobs_business ON public.delivery_jobs (business_id, created_at DESC);
CREATE INDEX IF NOT EXISTS delivery_jobs_order ON public.delivery_jobs (order_id);
CREATE INDEX IF NOT EXISTS delivery_jobs_due ON public.delivery_jobs (status, release_at, offers_expire_at)
  WHERE status IN ('scheduled','searching','offered','awaiting_code');

CREATE TABLE IF NOT EXISTS public.delivery_offers (
  id              uuid        PRIMARY KEY DEFAULT gen_random_uuid(),
  job_id          uuid        NOT NULL REFERENCES public.delivery_jobs(id) ON DELETE CASCADE,
  business_id     uuid        NOT NULL REFERENCES public.businesses(id) ON DELETE CASCADE,
  staff_id        uuid        REFERENCES public.business_staff(id) ON DELETE SET NULL,
  rider_id        uuid        REFERENCES public.riders(id) ON DELETE SET NULL,
  rider_phone     text        NOT NULL,
  channel_id      uuid,
  offer_token     uuid        NOT NULL UNIQUE DEFAULT gen_random_uuid(),
  status          text        NOT NULL DEFAULT 'offered' CHECK (status IN ('offered','accepted','lost','declined',
                                'expired','withdrawn','send_failed')),
  sent_at         timestamptz,
  expires_at      timestamptz NOT NULL,
  meta_message_id text,
  responded_at    timestamptz,
  created_at      timestamptz NOT NULL DEFAULT now()
);
CREATE UNIQUE INDEX IF NOT EXISTS delivery_offers_one_per_rider ON public.delivery_offers (job_id, staff_id);
CREATE INDEX IF NOT EXISTS delivery_offers_open_rider ON public.delivery_offers (rider_id) WHERE status = 'offered';

-- Codes live only here (S24, S27): deny-all, never returned to a shop route, never logged.
CREATE TABLE IF NOT EXISTS public.delivery_job_secrets (
  job_id                   uuid        PRIMARY KEY REFERENCES public.delivery_jobs(id) ON DELETE CASCADE,
  pickup_code              text        CHECK (pickup_code IS NULL OR pickup_code ~ '^[0-9]{4}$'),
  pickup_attempts          integer     NOT NULL DEFAULT 0,
  pickup_assignment        integer,
  pickup_locked_at         timestamptz,
  pickup_code_sends        integer     NOT NULL DEFAULT 0,
  pickup_code_last_sent_at timestamptz,
  delivery_code            text        CHECK (delivery_code IS NULL OR delivery_code ~ '^[0-9]{4}$'),
  code_attempts            integer     NOT NULL DEFAULT 0,
  awaiting_code_until      timestamptz,
  code_locked_at           timestamptz,
  customer_token           text        NOT NULL UNIQUE DEFAULT replace(gen_random_uuid()::text, '-', ''),
  created_at               timestamptz NOT NULL DEFAULT now(),
  updated_at               timestamptz NOT NULL DEFAULT now()
);

-- Which sent WhatsApp message a tap answers (F34: context.id must equal the message Waaiio sent).
CREATE TABLE IF NOT EXISTS public.delivery_message_refs (
  meta_message_id text        PRIMARY KEY,
  business_id     uuid,
  job_id          uuid        REFERENCES public.delivery_jobs(id) ON DELETE CASCADE,
  offer_id        uuid        REFERENCES public.delivery_offers(id) ON DELETE CASCADE,
  recipient_phone text        NOT NULL,
  kind            text        NOT NULL,
  created_at      timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS delivery_message_refs_job ON public.delivery_message_refs (job_id);

-- Every message and every deferred step goes through the outbox (S8). The payload never holds a code.
CREATE TABLE IF NOT EXISTS public.delivery_outbox (
  id              bigint      GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  business_id     uuid,
  order_id        uuid,
  job_id          uuid,
  kind            text        NOT NULL,
  recipient_phone text,
  step            text        NOT NULL DEFAULT '',
  payload         jsonb       NOT NULL DEFAULT '{}'::jsonb,
  created_at      timestamptz NOT NULL DEFAULT now(),
  claimed_until   timestamptz,
  attempts        integer     NOT NULL DEFAULT 0,
  done_at         timestamptz,
  last_error      text
);
CREATE UNIQUE INDEX IF NOT EXISTS delivery_outbox_once ON public.delivery_outbox
  (kind, COALESCE(order_id, '00000000-0000-0000-0000-000000000000'::uuid),
   COALESCE(job_id, '00000000-0000-0000-0000-000000000000'::uuid), COALESCE(recipient_phone, ''), step);
CREATE INDEX IF NOT EXISTS delivery_outbox_pending ON public.delivery_outbox (created_at) WHERE done_at IS NULL;

-- Append-only audit of hand-over attempts, grants and wrong-person reports (S28). Never holds a code.
CREATE TABLE IF NOT EXISTS public.delivery_job_events (
  id              uuid        PRIMARY KEY DEFAULT gen_random_uuid(),
  business_id     uuid        NOT NULL REFERENCES public.businesses(id) ON DELETE CASCADE,
  job_id          uuid        REFERENCES public.delivery_jobs(id) ON DELETE SET NULL,
  kind            text        NOT NULL CHECK (kind IN ('handover_ok','handover_wrong_code','handover_denied',
                                'handover_locked','wrong_person','give_to','handover_grant','handover_revoke')),
  actor_user_id   uuid,
  actor_member_id uuid,
  actor_role      text,
  actor_label     text,
  created_at      timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS delivery_job_events_business ON public.delivery_job_events (business_id, created_at DESC);

CREATE TABLE IF NOT EXISTS public.order_handover_grants (
  id          uuid        PRIMARY KEY DEFAULT gen_random_uuid(),
  business_id uuid        NOT NULL REFERENCES public.businesses(id) ON DELETE CASCADE,
  member_id   uuid        NOT NULL REFERENCES public.business_members(id) ON DELETE CASCADE,
  granted_by  uuid        NOT NULL,
  granted_at  timestamptz NOT NULL DEFAULT now(),
  revoked_by  uuid,
  revoked_at  timestamptz
);
CREATE UNIQUE INDEX IF NOT EXISTS order_handover_grants_live ON public.order_handover_grants (business_id, member_id)
  WHERE revoked_at IS NULL;

-- Consent log (F60): append-only. rider_id has no FK so erasure of a rider never rewrites history; the
-- number is kept only as a server-made hash.
CREATE TABLE IF NOT EXISTS public.rider_consents (
  id            uuid        PRIMARY KEY DEFAULT gen_random_uuid(),
  rider_id      uuid,
  phone_hash    text        NOT NULL,
  business_id   uuid,
  staff_id      uuid,
  action        text        NOT NULL CHECK (action IN ('invited','reinvited','accepted','declined','invites_blocked',
                                'left','stopped','removed_by_shop','paused','resumed','rejoined')),
  via           text        NOT NULL CHECK (via IN ('template','link','web','dashboard','whatsapp_owner','stop')),
  actor         text        NOT NULL CHECK (actor IN ('rider','shop','system')),
  actor_user_id uuid,
  channel_id    uuid,
  created_at    timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS rider_consents_shop_phone ON public.rider_consents (business_id, phone_hash, created_at);

CREATE TABLE IF NOT EXISTS public.rider_invites (
  id                  uuid        PRIMARY KEY DEFAULT gen_random_uuid(),
  business_id         uuid        NOT NULL REFERENCES public.businesses(id) ON DELETE CASCADE,
  staff_id            uuid        REFERENCES public.business_staff(id) ON DELETE SET NULL,
  rider_id            uuid        NOT NULL REFERENCES public.riders(id) ON DELETE CASCADE,
  code_hash           text        NOT NULL UNIQUE,
  expires_at          timestamptz NOT NULL,
  used_at             timestamptz,
  sends               integer     NOT NULL DEFAULT 0,
  last_sent_at        timestamptz,
  template_message_id text,
  delivery_failed_at  timestamptz,
  created_at          timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS rider_invites_rider ON public.rider_invites (rider_id) WHERE used_at IS NULL;

CREATE TABLE IF NOT EXISTS public.rider_add_drafts (
  owner_user_id uuid        NOT NULL,
  channel_id    uuid        NOT NULL,
  business_id   uuid,
  step          text        NOT NULL CHECK (step IN ('pick_shop','name','phone')),
  name          text        CHECK (name IS NULL OR char_length(name) BETWEEN 1 AND 60),
  attempts      integer     NOT NULL DEFAULT 0,
  expires_at    timestamptz NOT NULL,
  updated_at    timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (owner_user_id, channel_id)
);

CREATE TABLE IF NOT EXISTS public.rider_web_logins (
  id                uuid        PRIMARY KEY DEFAULT gen_random_uuid(),
  rider_phone       text        NOT NULL CHECK (rider_phone ~ '^[1-9][0-9]{6,14}$'),
  code_hash         text        NOT NULL,
  phrase            text        NOT NULL,
  browser_hash      text        NOT NULL,
  ip_hash           text        NOT NULL,
  expires_at        timestamptz NOT NULL,
  prompt_message_id text,
  prompted_at       timestamptz,
  confirmed_at      timestamptz,
  cancelled_at      timestamptz,
  consumed_at       timestamptz,
  created_at        timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS rider_web_logins_phone ON public.rider_web_logins (rider_phone, created_at DESC);
CREATE INDEX IF NOT EXISTS rider_web_logins_ip ON public.rider_web_logins (ip_hash, created_at DESC);
CREATE UNIQUE INDEX IF NOT EXISTS rider_web_logins_code ON public.rider_web_logins (code_hash) WHERE consumed_at IS NULL;

CREATE TABLE IF NOT EXISTS public.rider_web_sessions (
  id           uuid        PRIMARY KEY DEFAULT gen_random_uuid(),
  rider_id     uuid        NOT NULL REFERENCES public.riders(id) ON DELETE CASCADE,
  rider_phone  text        NOT NULL,
  token_hash   text        NOT NULL UNIQUE,
  created_at   timestamptz NOT NULL DEFAULT now(),
  expires_at   timestamptz NOT NULL,
  revoked_at   timestamptz,
  last_seen_at timestamptz
);

-- Dispatch's own order writes (S6/S7): a row per (transaction, job), written by the definer functions only.
-- A set_config() value would not do: any session can set one.
CREATE TABLE IF NOT EXISTS private.dispatch_write_marks (
  txid       bigint      NOT NULL,
  job_id     uuid        NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (txid, job_id)
);
REVOKE ALL ON private.dispatch_write_marks FROM PUBLIC, anon, authenticated, service_role;

-- §4 ─────────────────────────────────────────────────────────────────────────────────────────────────────────
DO $$
DECLARE
  t text;
BEGIN
  FOREACH t IN ARRAY ARRAY['riders','delivery_settings','rider_shifts','delivery_jobs','delivery_offers',
    'delivery_job_secrets','delivery_message_refs','delivery_outbox','delivery_job_events','order_handover_grants',
    'rider_consents','rider_invites','rider_add_drafts','rider_web_logins','rider_web_sessions'] LOOP
    EXECUTE format('ALTER TABLE public.%I ENABLE ROW LEVEL SECURITY', t);
    EXECUTE format('REVOKE ALL ON public.%I FROM PUBLIC, anon, authenticated', t);
    EXECUTE format('GRANT SELECT, INSERT, UPDATE, DELETE ON public.%I TO service_role', t);
  END LOOP;
  -- Owner and Waaiio admin may read these five; nobody but the server writes any of them.
  FOREACH t IN ARRAY ARRAY['delivery_settings','rider_shifts','delivery_jobs','delivery_offers','delivery_job_events'] LOOP
    EXECUTE format('GRANT SELECT ON public.%I TO authenticated', t);
    EXECUTE format('DROP POLICY IF EXISTS %I ON public.%I', 'Owners read own ' || t, t);
    EXECUTE format('CREATE POLICY %I ON public.%I FOR SELECT TO authenticated USING '
      || '(business_id IN (SELECT b.id FROM public.businesses b WHERE b.owner_id = auth.uid()))', 'Owners read own ' || t, t);
    EXECUTE format('DROP POLICY IF EXISTS %I ON public.%I', 'Admins read ' || t, t);
    EXECUTE format('CREATE POLICY %I ON public.%I FOR SELECT TO authenticated USING (public.is_admin())', 'Admins read ' || t, t);
  END LOOP;
  -- Deny-all: no policy for anyone but service_role (which bypasses RLS).
  FOREACH t IN ARRAY ARRAY['riders','delivery_job_secrets','delivery_message_refs','delivery_outbox',
    'order_handover_grants','rider_consents','rider_invites','rider_add_drafts','rider_web_logins','rider_web_sessions'] LOOP
    EXECUTE format('DROP POLICY IF EXISTS %I ON public.%I', 'No client access', t);
    EXECUTE format('CREATE POLICY %I ON public.%I FOR ALL TO anon, authenticated USING (false) WITH CHECK (false)', 'No client access', t);
  END LOOP;
END $$;
-- Owners read offers without the tap token (A P3-3): column-level SELECT only.
REVOKE SELECT ON public.delivery_offers FROM authenticated;
GRANT SELECT (id, job_id, business_id, staff_id, rider_id, rider_phone, channel_id, status, sent_at, expires_at,
              meta_message_id, responded_at, created_at) ON public.delivery_offers TO authenticated;

-- Append-only tables: the service role may insert and read, never change, delete or truncate (TRUNCATE skips row
-- triggers). Exact grants, whatever the platform's default privileges gave.
REVOKE ALL ON public.rider_consents, public.delivery_job_events FROM service_role;
GRANT SELECT, INSERT ON public.rider_consents, public.delivery_job_events TO service_role;

CREATE OR REPLACE FUNCTION private.dispatch_append_only()
RETURNS trigger
LANGUAGE plpgsql
SECURITY INVOKER
SET search_path = ''
AS $$
BEGIN
  -- A business deleted in full may remove its own rows (ON DELETE CASCADE / SET NULL from the parent).
  IF TG_OP = 'DELETE' AND pg_catalog.pg_trigger_depth() > 1 THEN RETURN OLD; END IF;
  IF TG_OP = 'UPDATE' AND pg_catalog.pg_trigger_depth() > 1
     AND NEW.job_id IS NULL AND OLD.job_id IS NOT NULL THEN RETURN NEW; END IF;
  RAISE EXCEPTION '% is append-only', TG_TABLE_NAME USING ERRCODE = '42501';
END;
$$;
REVOKE ALL ON FUNCTION private.dispatch_append_only() FROM PUBLIC, anon, authenticated;
DROP TRIGGER IF EXISTS rider_consents_append_only ON public.rider_consents;
CREATE TRIGGER rider_consents_append_only BEFORE UPDATE OR DELETE ON public.rider_consents
  FOR EACH ROW EXECUTE FUNCTION private.dispatch_append_only();
DROP TRIGGER IF EXISTS delivery_job_events_append_only ON public.delivery_job_events;
CREATE TRIGGER delivery_job_events_append_only BEFORE UPDATE OR DELETE ON public.delivery_job_events
  FOR EACH ROW EXECUTE FUNCTION private.dispatch_append_only();

-- §5 ─────────────────────────────────────────────────────────────────────────────────────────────────────────
-- Platform switch (S11): rider dispatch is off until an admin sets rider_dispatch_enabled to true.
INSERT INTO public.platform_settings (key, value, description)
VALUES ('rider_dispatch_enabled', 'false'::jsonb, 'Rider delivery dispatch (step 1). Off until launch.')
ON CONFLICT (key) DO NOTHING;

CREATE OR REPLACE FUNCTION private.dispatch_setting_on(p_key text)
RETURNS boolean
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = ''
AS $$
  SELECT COALESCE((SELECT s.value = 'true'::jsonb OR s.value ->> 'enabled' = 'true'
                     FROM public.platform_settings s WHERE s.key = p_key), false);
$$;

-- Pro, Premium, the Starter feature trial (M525) or an admin override of the `delivery` capability (Q1, X3).
CREATE OR REPLACE FUNCTION private.dispatch_plan_ok(p_business_id uuid)
RETURNS boolean
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = ''
AS $$
  SELECT EXISTS (
    SELECT 1 FROM public.businesses b
     WHERE b.id = p_business_id
       AND (COALESCE(b.subscription_tier, 'free') IN ('growth', 'business')
            OR (COALESCE(b.subscription_tier, 'free') = 'free' AND b.feature_trial_ends_at > pg_catalog.now())
            OR EXISTS (SELECT 1 FROM public.capability_overrides o
                        WHERE o.business_id = b.id AND o.capability::text = 'delivery')));
$$;

-- 'ok' or why this shop can't dispatch now. Maintenance is reported separately (it postpones, never closes).
CREATE OR REPLACE FUNCTION private.dispatch_shop_state(p_business_id uuid)
RETURNS text
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
  b record;
BEGIN
  IF NOT private.dispatch_setting_on('rider_dispatch_enabled') THEN RETURN 'platform_off'; END IF;
  SELECT x.status, x.messaging_suspended INTO b FROM public.businesses x WHERE x.id = p_business_id;
  IF NOT FOUND THEN RETURN 'not_found'; END IF;
  IF b.status IS DISTINCT FROM 'active' THEN RETURN 'inactive'; END IF;
  IF b.messaging_suspended IS TRUE THEN RETURN 'messaging_suspended'; END IF;
  IF NOT private.dispatch_plan_ok(p_business_id) THEN RETURN 'plan'; END IF;
  IF NOT COALESCE((SELECT d.dispatch_enabled FROM public.delivery_settings d WHERE d.business_id = p_business_id), false) THEN
    RETURN 'dispatch_off';
  END IF;
  RETURN 'ok';
END;
$$;

-- S5: paid in full by proof, not by status. Free orders (total 0) count once they are past pending.
CREATE OR REPLACE FUNCTION private.dispatch_paid_proof(p_order_id uuid)
RETURNS boolean
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = ''
AS $$
  SELECT COALESCE((
    SELECT CASE
      WHEN o.status::text IN ('draft', 'pending', 'paid_pending_approval', 'cancelled') THEN false
      WHEN COALESCE(o.balance_amount, 0) > 0 AND o.balance_paid_at IS NULL THEN false
      WHEN COALESCE(o.total_amount, 0) = 0 THEN true
      ELSE EXISTS (SELECT 1 FROM public.order_stock_applications a
                    WHERE a.order_id = o.id AND a.reservation_class = 'committed')
       AND (SELECT pg_catalog.count(DISTINCT p.currency) <= 1
                   AND COALESCE(pg_catalog.sum(p.amount - COALESCE(p.refund_amount, 0)), 0) >= o.total_amount
              FROM public.payments p
             WHERE p.order_id = o.id AND p.status::text = 'success' AND p.deleted_at IS NULL)
    END
    FROM public.orders o WHERE o.id = p_order_id), false);
$$;

-- A delivery order (T11): has a drop-off and is not a pickup order.
CREATE OR REPLACE FUNCTION private.dispatch_is_delivery_order(p_order_id uuid)
RETURNS boolean
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = ''
AS $$
  SELECT COALESCE((SELECT (NULLIF(pg_catalog.btrim(o.delivery_address), '') IS NOT NULL
                           OR NULLIF(pg_catalog.btrim(o.dropoff_address), '') IS NOT NULL)
                          AND COALESCE(o.notes, '') <> 'Pickup order' AND o.deleted_at IS NULL
                     FROM public.orders o WHERE o.id = p_order_id), false);
$$;

-- S15: the rider's number is blocked by this shop (table, '+' form, legacy metadata), suspended by Waaiio,
-- or has opted out of this shop's messages.
CREATE OR REPLACE FUNCTION private.dispatch_rider_barred(p_business_id uuid, p_phone text)
RETURNS boolean
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = ''
AS $$
  SELECT EXISTS (SELECT 1 FROM public.blocked_phones bp
                  WHERE bp.business_id = p_business_id
                    AND pg_catalog.regexp_replace(bp.phone, '[^0-9]', '', 'g') = p_phone)
      OR EXISTS (SELECT 1 FROM public.businesses b,
                        pg_catalog.jsonb_array_elements_text(
                          CASE WHEN pg_catalog.jsonb_typeof(b.metadata -> 'blocked_phones') = 'array'
                               THEN b.metadata -> 'blocked_phones' ELSE '[]'::jsonb END) x(v)
                  WHERE b.id = p_business_id AND pg_catalog.regexp_replace(x.v, '[^0-9]', '', 'g') = p_phone)
      OR EXISTS (SELECT 1 FROM public.customer_suspensions cs WHERE cs.phone = p_phone)
      OR EXISTS (SELECT 1 FROM public.messaging_opt_outs m
                  WHERE m.business_id = p_business_id AND m.resubscribed_at IS NULL
                    AND pg_catalog.regexp_replace(m.phone, '[^0-9]', '', 'g') = p_phone);
$$;

-- A strong-random 4-digit code (gen_random_uuid uses the server's strong random source). The only function here
-- whose search_path is not empty: pg_catalog first, then extensions (migration lint EXTENSION_SEARCH_PATH);
-- every name in it is schema-qualified, so nothing resolves through the path.
CREATE OR REPLACE FUNCTION private.dispatch_new_code()
RETURNS text
LANGUAGE sql
VOLATILE
SECURITY DEFINER
SET search_path = pg_catalog, extensions
AS $$
  SELECT pg_catalog.lpad(((('x' || pg_catalog.substr(pg_catalog.replace(pg_catalog.gen_random_uuid()::text, '-', ''), 1, 8))::bit(32)::bigint
          % 10000))::text, 4, '0');
$$;

CREATE OR REPLACE FUNCTION private.dispatch_outbox_add(p_business_id uuid, p_order_id uuid, p_job_id uuid, p_kind text,
  p_recipient text, p_step text, p_payload jsonb DEFAULT '{}'::jsonb)
RETURNS void
LANGUAGE sql
VOLATILE
SECURITY DEFINER
SET search_path = ''
AS $$
  INSERT INTO public.delivery_outbox (business_id, order_id, job_id, kind, recipient_phone, step, payload)
  VALUES (p_business_id, p_order_id, p_job_id, p_kind, p_recipient, COALESCE(p_step, ''), COALESCE(p_payload, '{}'::jsonb))
  ON CONFLICT DO NOTHING;
$$;

CREATE OR REPLACE FUNCTION private.dispatch_mark_own_write(p_job_id uuid)
RETURNS void
LANGUAGE sql
VOLATILE
SECURITY DEFINER
SET search_path = ''
AS $$
  INSERT INTO private.dispatch_write_marks (txid, job_id) VALUES (pg_catalog.txid_current(), p_job_id)
  ON CONFLICT DO NOTHING;
$$;

-- Does the job's state agree with the order's status? (S7 rules b–d, also the S8 backstop.)
CREATE OR REPLACE FUNCTION private.dispatch_job_order_agree(p_job_status text, p_order_status text)
RETURNS boolean
LANGUAGE sql
IMMUTABLE
SECURITY DEFINER
SET search_path = ''
AS $$
  SELECT CASE
    WHEN p_job_status IN ('scheduled','searching','offered','accepted') THEN p_order_status IN ('confirmed','processing','ready')
    WHEN p_job_status IN ('picked_up','awaiting_code') THEN p_order_status = 'shipped'
    ELSE true END;
$$;

-- §6 ─────────────────────────────────────────────────────────────────────────────────────────────────────────
-- Close a job (job row already locked). Tells the rider who holds it, and withdraws open offers.
CREATE OR REPLACE FUNCTION private.dispatch_close_job(p_job_id uuid, p_status text, p_reason text, p_attention text DEFAULT NULL)
RETURNS void
LANGUAGE plpgsql
VOLATILE
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
  j public.delivery_jobs%ROWTYPE;
BEGIN
  SELECT * INTO j FROM public.delivery_jobs WHERE id = p_job_id;
  IF NOT FOUND OR j.status NOT IN ('scheduled','searching','offered','accepted','picked_up','awaiting_code','no_rider','manual') THEN
    RETURN;
  END IF;
  UPDATE public.delivery_offers SET status = 'withdrawn', responded_at = pg_catalog.now()
   WHERE job_id = p_job_id AND status = 'offered';
  UPDATE public.delivery_jobs
     SET status = p_status,
         close_reason = CASE WHEN p_status IN ('cancelled','delivered') OR p_reason IS NOT NULL THEN p_reason ELSE close_reason END,
         closed_at = CASE WHEN p_status IN ('cancelled','delivered') THEN pg_catalog.now() ELSE closed_at END,
         needs_attention = COALESCE(p_attention, needs_attention),
         needs_attention_at = CASE WHEN p_attention IS NOT NULL THEN pg_catalog.now() ELSE needs_attention_at END,
         version = version + 1, updated_at = pg_catalog.now()
   WHERE id = p_job_id;
  UPDATE public.delivery_job_secrets SET pickup_code = NULL, awaiting_code_until = NULL, updated_at = pg_catalog.now()
   WHERE job_id = p_job_id;
  IF j.rider_phone IS NOT NULL AND j.status IN ('accepted','picked_up','awaiting_code') THEN
    PERFORM private.dispatch_outbox_add(j.business_id, j.order_id, j.id,
      CASE WHEN p_reason = 'order_cancelled' THEN 'rider_job_cancelled' ELSE 'rider_job_closed' END,
      j.rider_phone, 'v' || (j.version + 1)::text);
  END IF;
  IF p_attention IS NOT NULL THEN
    PERFORM private.dispatch_outbox_add(j.business_id, j.order_id, j.id, 'shop_needs_you', NULL, p_attention || ':v' || (j.version + 1)::text,
      pg_catalog.jsonb_build_object('reason', p_attention));
  END IF;
END;
$$;

-- Send the job to on-duty riders who may take it (job locked, status 'offered'). Returns offers created.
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
       AND NOT EXISTS (SELECT 1 FROM public.delivery_jobs h WHERE h.rider_id = s.rider_id
                         AND h.status IN ('accepted','picked_up','awaiting_code'))
       AND NOT private.dispatch_rider_barred(j.business_id, s.rider_phone)
     ORDER BY COALESCE((SELECT pg_catalog.max(h.delivered_at) FROM public.delivery_jobs h WHERE h.rider_id = s.rider_id),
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

-- No rider: nobody on duty, every offer answered or gone, or time ran out (F25, F26). Job locked.
CREATE OR REPLACE FUNCTION private.dispatch_no_rider(p_job_id uuid)
RETURNS void
LANGUAGE plpgsql
VOLATILE
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
  j public.delivery_jobs%ROWTYPE;
BEGIN
  SELECT * INTO j FROM public.delivery_jobs WHERE id = p_job_id;
  IF NOT FOUND OR j.status NOT IN ('offered','searching') THEN RETURN; END IF;
  UPDATE public.delivery_offers SET status = 'expired', responded_at = pg_catalog.now()
   WHERE job_id = p_job_id AND status = 'offered';
  UPDATE public.delivery_jobs SET status = 'no_rider', needs_attention = 'no_rider', needs_attention_at = pg_catalog.now(),
         version = version + 1, updated_at = pg_catalog.now()
   WHERE id = p_job_id;
  PERFORM private.dispatch_outbox_add(j.business_id, j.order_id, j.id, 'shop_no_rider', NULL, 'v' || (j.version + 1)::text);
END;
$$;

-- F88: release a job to riders (order and job locked by the caller). Re-checks proof and shop state.
-- Returns 'released', 'postponed' (maintenance), 'no_rider' or 'closed:<reason>'.
CREATE OR REPLACE FUNCTION private.dispatch_release_locked(p_job_id uuid, p_source text)
RETURNS text
LANGUAGE plpgsql
VOLATILE
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
  j public.delivery_jobs%ROWTYPE;
  v_state text;
  v_status text;
  v_mode text;
  v_offers integer;
BEGIN
  SELECT * INTO j FROM public.delivery_jobs WHERE id = p_job_id;
  IF NOT FOUND OR j.status NOT IN ('scheduled','searching') THEN RETURN 'not_releasable'; END IF;
  SELECT o.status::text INTO v_status FROM public.orders o WHERE o.id = j.order_id;
  IF v_status = 'cancelled' THEN
    PERFORM private.dispatch_close_job(j.id, 'cancelled', 'order_cancelled');
    RETURN 'closed:order_cancelled';
  END IF;
  IF v_status NOT IN ('confirmed','processing','ready') THEN
    PERFORM private.dispatch_close_job(j.id, 'manual', 'order_status');
    RETURN 'closed:order_status';
  END IF;
  IF NOT private.dispatch_paid_proof(j.order_id) THEN
    PERFORM private.dispatch_close_job(j.id, 'manual', 'proof_gone', 'proof_gone');
    RETURN 'closed:proof_gone';
  END IF;
  IF private.dispatch_setting_on('maintenance_mode') THEN
    -- Postponed: a shop Ready is remembered; the timer releases it once maintenance ends.
    IF p_source = 'shop_ready' THEN
      UPDATE public.delivery_jobs SET ready_at = LEAST(COALESCE(ready_at, pg_catalog.now()), pg_catalog.now()),
             release_at = pg_catalog.now(), updated_at = pg_catalog.now()
       WHERE id = j.id AND status = 'scheduled';
    END IF;
    RETURN 'postponed';
  END IF;
  v_state := private.dispatch_shop_state(j.business_id);
  IF v_state <> 'ok' THEN
    PERFORM private.dispatch_close_job(j.id, 'manual', 'shop_unavailable', 'shop_unavailable');
    RETURN 'closed:' || v_state;
  END IF;
  SELECT COALESCE(d.offer_mode, 'all') INTO v_mode FROM public.delivery_settings d WHERE d.business_id = j.business_id;
  UPDATE public.delivery_jobs
     SET status = 'offered', offer_mode = COALESCE(v_mode, 'all'), released_at = pg_catalog.now(), release_source = p_source,
         ready_at = CASE WHEN p_source = 'shop_ready' THEN LEAST(COALESCE(ready_at, pg_catalog.now()), pg_catalog.now()) ELSE ready_at END,
         offers_expire_at = pg_catalog.now() + interval '5 minutes', version = version + 1, updated_at = pg_catalog.now()
   WHERE id = j.id AND status IN ('scheduled','searching');
  IF NOT FOUND THEN RETURN 'not_releasable'; END IF;
  v_offers := private.dispatch_top_up_offers(j.id);
  IF v_offers = 0 AND NOT EXISTS (SELECT 1 FROM public.rider_shifts s WHERE s.business_id = j.business_id AND s.ended_at IS NULL) THEN
    PERFORM private.dispatch_no_rider(j.id);
    RETURN 'no_rider';
  END IF;
  RETURN 'released';
END;
$$;

-- S7 rules a–f, applied to the order's CURRENT state under the order lock. Called from the outbox
-- ('reconcile' rows from the orders trigger), the timer backstop and the shop's Ready.
CREATE OR REPLACE FUNCTION private.dispatch_reconcile(p_order_id uuid)
RETURNS text
LANGUAGE plpgsql
VOLATILE
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
  o record;
  j public.delivery_jobs%ROWTYPE;
  s public.delivery_settings%ROWTYPE;
  v_job uuid;
  v_ready timestamptz;
BEGIN
  SELECT x.id, x.business_id, x.status::text AS status INTO o FROM public.orders x WHERE x.id = p_order_id FOR UPDATE;
  IF NOT FOUND THEN RETURN 'no_order'; END IF;
  SELECT * INTO j FROM public.delivery_jobs
   WHERE order_id = o.id AND status IN ('scheduled','searching','offered','accepted','picked_up','awaiting_code') FOR UPDATE;
  IF FOUND THEN
    IF o.status = 'cancelled' THEN
      PERFORM private.dispatch_close_job(j.id, 'cancelled', 'order_cancelled');
      RETURN 'closed:order_cancelled';
    END IF;
    IF NOT private.dispatch_job_order_agree(j.status, o.status) THEN
      PERFORM private.dispatch_close_job(j.id, 'manual', 'order_status');
      RETURN 'closed:order_status';
    END IF;
    IF j.status = 'scheduled' AND o.status = 'ready' THEN
      RETURN 'release:' || private.dispatch_release_locked(j.id, 'shop_ready');
    END IF;
    -- S5 sweep: a refund after release moves a live job to the shop (a refund never changes the order status).
    IF NOT private.dispatch_paid_proof(o.id) THEN
      PERFORM private.dispatch_close_job(j.id, 'manual', 'proof_gone', 'proof_gone');
      RETURN 'closed:proof_gone';
    END IF;
    RETURN 'agree';
  END IF;
  -- A job left with the shop (No rider / by hand) closes once the order is cancelled or delivered (B P3-2).
  IF o.status IN ('cancelled','delivered') THEN
    SELECT * INTO j FROM public.delivery_jobs WHERE order_id = o.id AND status IN ('no_rider','manual')
     ORDER BY created_at DESC LIMIT 1 FOR UPDATE;
    IF FOUND THEN
      PERFORM private.dispatch_close_job(j.id, CASE WHEN o.status = 'cancelled' THEN 'cancelled' ELSE 'delivered' END,
        CASE WHEN o.status = 'cancelled' THEN 'order_cancelled' ELSE 'shop_delivered' END);
      UPDATE public.delivery_jobs SET needs_attention = NULL, needs_attention_at = NULL,
             delivered_at = CASE WHEN o.status = 'delivered' THEN pg_catalog.now() ELSE delivered_at END
       WHERE id = j.id;
      RETURN 'closed:' || o.status;
    END IF;
  END IF;
  -- No live job: consider schedule (confirmed/processing, rules a and f) or dispatch (ready, rule e).
  IF o.status NOT IN ('confirmed','processing','ready') THEN RETURN 'nothing'; END IF;
  -- No restart after the shop stopped or any earlier job: only Send to riders again starts a new one.
  IF EXISTS (SELECT 1 FROM public.delivery_jobs x WHERE x.order_id = o.id) THEN RETURN 'had_job'; END IF;
  IF private.dispatch_shop_state(o.business_id) <> 'ok' THEN RETURN 'shop_off'; END IF;
  IF NOT private.dispatch_is_delivery_order(o.id) OR NOT private.dispatch_paid_proof(o.id) THEN RETURN 'not_eligible'; END IF;
  SELECT * INTO s FROM public.delivery_settings WHERE business_id = o.business_id;
  IF o.status <> 'ready' AND s.prep_minutes IS NULL THEN RETURN 'wait_for_ready'; END IF;
  v_ready := CASE WHEN o.status = 'ready' THEN pg_catalog.now()
                  ELSE pg_catalog.now() + pg_catalog.make_interval(mins => s.prep_minutes) END;
  INSERT INTO public.delivery_jobs (business_id, order_id, status, offer_mode, ready_at, release_at)
  VALUES (o.business_id, o.id, 'scheduled', s.offer_mode, v_ready,
          GREATEST(pg_catalog.now(), v_ready - pg_catalog.make_interval(mins => s.lead_minutes)))
  ON CONFLICT DO NOTHING
  RETURNING id INTO v_job;
  IF v_job IS NULL THEN RETURN 'duplicate'; END IF;
  INSERT INTO public.delivery_job_secrets (job_id) VALUES (v_job);
  IF o.status = 'ready' OR s.prep_minutes = 0 THEN
    RETURN 'release:' || private.dispatch_release_locked(v_job, CASE WHEN o.status = 'ready' THEN 'shop_ready' ELSE 'timer' END);
  END IF;
  PERFORM private.dispatch_outbox_add(o.business_id, o.id, v_job, 'shop_new_delivery_order', NULL, 'scheduled');
  RETURN 'scheduled';
END;
$$;

-- Give the job to a rider (accepted, or Give to): new pickup code, old code dead (F89, F93, F96). Locked.
CREATE OR REPLACE FUNCTION private.dispatch_assign_code(p_job_id uuid)
RETURNS void
LANGUAGE sql
VOLATILE
SECURITY DEFINER
SET search_path = ''
AS $$
  INSERT INTO public.delivery_job_secrets (job_id, pickup_code, pickup_attempts, pickup_assignment, pickup_locked_at,
                                           pickup_code_sends, pickup_code_last_sent_at)
  SELECT j.id, private.dispatch_new_code(), 0, j.version, NULL, 0, NULL
    FROM public.delivery_jobs j WHERE j.id = p_job_id
  ON CONFLICT (job_id) DO UPDATE
    SET pickup_code = EXCLUDED.pickup_code, pickup_attempts = 0, pickup_assignment = EXCLUDED.pickup_assignment,
        pickup_locked_at = NULL, pickup_code_sends = 0, pickup_code_last_sent_at = NULL, updated_at = pg_catalog.now();
$$;

-- The rider's own link to this shop is usable right now (F34).
CREATE OR REPLACE FUNCTION private.dispatch_link_usable(p_staff_id uuid, p_business_id uuid, p_phone text)
RETURNS boolean
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = ''
AS $$
  SELECT EXISTS (SELECT 1 FROM public.business_staff bs
                  WHERE bs.id = p_staff_id AND bs.business_id = p_business_id AND bs.is_rider AND bs.is_active
                    AND bs.rider_status = 'active' AND bs.rider_phone = p_phone)
     AND NOT private.dispatch_rider_barred(p_business_id, p_phone);
$$;

-- Why the rider holding a job may no longer act on it (NULL: they still may). S3, F34, B P2-3.
CREATE OR REPLACE FUNCTION private.dispatch_rider_gone(p_staff_id uuid, p_business_id uuid, p_phone text)
RETURNS text
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = ''
AS $$
  SELECT CASE
    WHEN private.dispatch_rider_barred(p_business_id, p_phone) THEN 'rider_blocked'
    WHEN private.dispatch_link_usable(p_staff_id, p_business_id, p_phone) THEN NULL
    ELSE COALESCE((SELECT CASE WHEN bs.rider_status = 'paused' AND bs.is_active THEN 'rider_paused'
                               WHEN bs.rider_status IN ('left','declined') THEN 'rider_left'
                               ELSE 'rider_removed' END
                     FROM public.business_staff bs WHERE bs.id = p_staff_id), 'rider_removed') END;
$$;

-- A valid rider web session for this phone (S23); NULL session = WhatsApp path.
CREATE OR REPLACE FUNCTION private.rider_web_session_phone(p_session_id uuid)
RETURNS text
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = ''
AS $$
  SELECT s.rider_phone FROM public.rider_web_sessions s
   WHERE s.id = p_session_id AND s.revoked_at IS NULL AND s.expires_at > pg_catalog.now()
     AND NOT EXISTS (SELECT 1 FROM public.customer_suspensions cs WHERE cs.phone = s.rider_phone);
$$;

-- S6 + F34: every rider action on an offer or job, from a WhatsApp tap (phone + channel + context id) or the
-- web (session). Actions: accept, decline, arrived, show_pickup_code, delivered. Result jsonb:
--   {ok, reply, job_id, business_id}; reply is a wording key the app sends (as Waaiio when ok=false).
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
    -- (3) the job, still open; the per-rider unique index refuses a second live job (Q7 = A).
    BEGIN
      UPDATE public.delivery_jobs
         SET status = 'accepted', rider_staff_id = f.staff_id, rider_id = f.rider_id, rider_name = v_name,
             rider_phone = v_phone, accepted_at = pg_catalog.now(), version = version + 1, updated_at = pg_catalog.now(),
             needs_attention = NULL, needs_attention_at = NULL
       WHERE id = j.id AND status = 'offered' AND offers_expire_at > pg_catalog.now();
      v_won := FOUND;
    EXCEPTION WHEN unique_violation THEN
      UPDATE public.delivery_offers SET status = 'expired' WHERE id = f.id;
      RETURN pg_catalog.jsonb_build_object('ok', false, 'reply', 'busy', 'job_id', j.id);
    END;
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
  IF j.status = 'awaiting_code' THEN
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
  RETURN pg_catalog.jsonb_build_object('ok', true, 'reply', 'code_prompt', 'job_id', j.id, 'business_id', j.business_id);
END;
$$;

-- F44/F45: the customer's 4-digit code typed by the rider (WhatsApp: phone + channel; web: session).
-- {ok:false, reply:'not_awaiting'} means "not a delivery code": the app sends the text to the normal bot.
CREATE OR REPLACE FUNCTION private.dispatch_delivery_code(p_phone text, p_channel_id uuid, p_web_session_id uuid, p_code text)
RETURNS jsonb
LANGUAGE plpgsql
VOLATILE
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
  v_phone text := p_phone;
  v_job uuid;
  v_order record;
  j public.delivery_jobs%ROWTYPE;
  v_sec public.delivery_job_secrets%ROWTYPE;
  v_gone text;
BEGIN
  IF p_web_session_id IS NOT NULL THEN
    v_phone := private.rider_web_session_phone(p_web_session_id);
    IF v_phone IS NULL THEN RETURN '{"ok":false,"reply":"session_ended"}'::jsonb; END IF;
  END IF;
  IF v_phone IS NULL OR p_code IS NULL OR p_code !~ '^[0-9]{4}$' THEN RETURN '{"ok":false,"reply":"not_awaiting"}'::jsonb; END IF;
  SELECT x.id INTO v_job FROM public.delivery_jobs x
   WHERE x.rider_phone = v_phone AND x.status = 'awaiting_code'
     AND (p_web_session_id IS NOT NULL OR EXISTS (SELECT 1 FROM public.delivery_offers o
            WHERE o.job_id = x.id AND o.staff_id = x.rider_staff_id AND o.channel_id IS NOT DISTINCT FROM p_channel_id))
   LIMIT 1;
  IF v_job IS NULL THEN RETURN '{"ok":false,"reply":"not_awaiting"}'::jsonb; END IF;
  SELECT o.id, o.status::text AS status INTO v_order FROM public.orders o
   WHERE o.id = (SELECT x.order_id FROM public.delivery_jobs x WHERE x.id = v_job) FOR UPDATE;
  SELECT * INTO j FROM public.delivery_jobs WHERE id = v_job FOR UPDATE;
  IF j.status <> 'awaiting_code' OR j.rider_phone <> v_phone THEN RETURN '{"ok":false,"reply":"not_awaiting"}'::jsonb; END IF;
  v_gone := private.dispatch_rider_gone(j.rider_staff_id, j.business_id, v_phone);
  IF v_gone IS NOT NULL THEN
    PERFORM private.dispatch_close_job(j.id, 'manual', NULL, v_gone);
    RETURN pg_catalog.jsonb_build_object('ok', false, 'reply', 'invalid', 'job_id', j.id);
  END IF;
  SELECT * INTO v_sec FROM public.delivery_job_secrets WHERE job_id = j.id FOR UPDATE;
  IF v_sec.awaiting_code_until IS NULL OR v_sec.awaiting_code_until <= pg_catalog.now() THEN
    UPDATE public.delivery_jobs SET status = 'picked_up', updated_at = pg_catalog.now() WHERE id = j.id;
    UPDATE public.delivery_job_secrets SET awaiting_code_until = NULL WHERE job_id = j.id;
    RETURN pg_catalog.jsonb_build_object('ok', false, 'reply', 'code_time_up', 'job_id', j.id);
  END IF;
  IF v_order.status <> 'shipped' THEN
    PERFORM private.dispatch_close_job(j.id, CASE WHEN v_order.status = 'cancelled' THEN 'cancelled' ELSE 'manual' END,
      CASE WHEN v_order.status = 'cancelled' THEN 'order_cancelled' ELSE 'order_status' END);
    RETURN pg_catalog.jsonb_build_object('ok', false, 'reply', 'too_late', 'job_id', j.id);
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

-- S28: may this signed-in user hand over orders for this shop? Returns role/label/member id or NULL.
CREATE OR REPLACE FUNCTION private.dispatch_handover_actor(p_business_id uuid, p_actor_user_id uuid, p_lock boolean)
RETURNS jsonb
LANGUAGE plpgsql
VOLATILE
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
  m record;
  g uuid;
  v_email text;
BEGIN
  IF p_actor_user_id IS NULL THEN RETURN NULL; END IF;
  IF EXISTS (SELECT 1 FROM public.businesses b WHERE b.id = p_business_id AND b.owner_id = p_actor_user_id) THEN
    RETURN pg_catalog.jsonb_build_object('role', 'owner', 'label', 'owner', 'member_id', NULL);
  END IF;
  IF p_lock THEN
    SELECT bm.id, bm.role, bm.email, bm.status INTO m FROM public.business_members bm
     WHERE bm.business_id = p_business_id AND bm.user_id = p_actor_user_id AND bm.status = 'active' FOR SHARE;
  ELSE
    SELECT bm.id, bm.role, bm.email, bm.status INTO m FROM public.business_members bm
     WHERE bm.business_id = p_business_id AND bm.user_id = p_actor_user_id AND bm.status = 'active';
  END IF;
  IF NOT FOUND THEN RETURN NULL; END IF;
  IF p_lock THEN
    SELECT gr.id INTO g FROM public.order_handover_grants gr
     WHERE gr.business_id = p_business_id AND gr.member_id = m.id AND gr.revoked_at IS NULL FOR SHARE;
  ELSE
    SELECT gr.id INTO g FROM public.order_handover_grants gr
     WHERE gr.business_id = p_business_id AND gr.member_id = m.id AND gr.revoked_at IS NULL;
  END IF;
  IF g IS NULL THEN RETURN NULL; END IF;
  SELECT u.email INTO v_email FROM auth.users u WHERE u.id = p_actor_user_id AND u.email_confirmed_at IS NOT NULL;
  IF v_email IS NULL OR m.email IS NULL OR pg_catalog.lower(v_email) <> pg_catalog.lower(m.email) THEN RETURN NULL; END IF;
  RETURN pg_catalog.jsonb_build_object('role', m.role, 'label', m.email, 'member_id', m.id);
END;
$$;

-- S27/S28: the shop enters the rider's pickup code. Authorisation is decided here, under the order lock.
CREATE OR REPLACE FUNCTION private.dispatch_hand_over(p_job_id uuid, p_business_id uuid, p_actor_user_id uuid,
  p_shown_rider_staff_id uuid, p_version integer, p_code text)
RETURNS jsonb
LANGUAGE plpgsql
VOLATILE
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
  v_order record;
  j public.delivery_jobs%ROWTYPE;
  v_sec public.delivery_job_secrets%ROWTYPE;
  v_actor jsonb;
  v_wait integer;
  v_gone text;
BEGIN
  SELECT o.id, o.status::text AS status INTO v_order FROM public.orders o
   WHERE o.id = (SELECT x.order_id FROM public.delivery_jobs x WHERE x.id = p_job_id AND x.business_id = p_business_id) FOR UPDATE;
  IF NOT FOUND THEN RETURN '{"ok":false,"reason":"not_found"}'::jsonb; END IF;
  SELECT * INTO j FROM public.delivery_jobs WHERE id = p_job_id AND business_id = p_business_id FOR UPDATE;
  v_actor := private.dispatch_handover_actor(p_business_id, p_actor_user_id, true);
  IF v_actor IS NULL THEN
    INSERT INTO public.delivery_job_events (business_id, job_id, kind, actor_user_id)
    VALUES (p_business_id, j.id, 'handover_denied', p_actor_user_id);
    RETURN '{"ok":false,"reason":"not_allowed"}'::jsonb;
  END IF;
  IF v_order.status NOT IN ('confirmed','processing','ready') THEN
    IF j.status IN ('scheduled','searching','offered','accepted') THEN
      PERFORM private.dispatch_close_job(j.id, CASE WHEN v_order.status = 'cancelled' THEN 'cancelled' ELSE 'manual' END,
        CASE WHEN v_order.status = 'cancelled' THEN 'order_cancelled' ELSE 'order_status' END);
    END IF;
    RETURN '{"ok":false,"reason":"job_changed"}'::jsonb;
  END IF;
  IF j.status <> 'accepted' OR j.rider_staff_id IS DISTINCT FROM p_shown_rider_staff_id OR j.version <> p_version THEN
    RETURN '{"ok":false,"reason":"job_changed"}'::jsonb;
  END IF;
  SELECT * INTO v_sec FROM public.delivery_job_secrets WHERE job_id = j.id FOR UPDATE;
  IF v_sec.pickup_locked_at IS NOT NULL THEN RETURN '{"ok":false,"reason":"locked"}'::jsonb; END IF;
  IF NOT private.dispatch_paid_proof(j.order_id) THEN
    PERFORM private.dispatch_close_job(j.id, 'manual', 'proof_gone', 'proof_gone');
    RETURN '{"ok":false,"reason":"job_changed"}'::jsonb;
  END IF;
  -- The rider shown was blocked, suspended, opted out or unlinked since: the job goes to the shop (S3).
  v_gone := private.dispatch_rider_gone(j.rider_staff_id, j.business_id, j.rider_phone);
  IF v_gone IS NOT NULL THEN
    PERFORM private.dispatch_close_job(j.id, 'manual', NULL, v_gone);
    RETURN '{"ok":false,"reason":"job_changed"}'::jsonb;
  END IF;
  IF p_code IS NULL OR p_code !~ '^[0-9]{4}$' OR v_sec.pickup_code IS NULL OR v_sec.pickup_code <> p_code
     OR v_sec.pickup_assignment IS DISTINCT FROM j.version THEN
    UPDATE public.delivery_job_secrets SET pickup_attempts = pickup_attempts + 1, updated_at = pg_catalog.now() WHERE job_id = j.id;
    INSERT INTO public.delivery_job_events (business_id, job_id, kind, actor_user_id, actor_member_id, actor_role, actor_label)
    VALUES (p_business_id, j.id, 'handover_wrong_code', p_actor_user_id, (v_actor ->> 'member_id')::uuid, v_actor ->> 'role', v_actor ->> 'label');
    IF v_sec.pickup_attempts + 1 >= 5 THEN
      UPDATE public.delivery_job_secrets SET pickup_locked_at = pg_catalog.now() WHERE job_id = j.id;
      UPDATE public.delivery_jobs SET needs_attention = 'pickup_locked', needs_attention_at = pg_catalog.now(),
             updated_at = pg_catalog.now() WHERE id = j.id;
      INSERT INTO public.delivery_job_events (business_id, job_id, kind, actor_user_id, actor_member_id, actor_role, actor_label)
      VALUES (p_business_id, j.id, 'handover_locked', p_actor_user_id, (v_actor ->> 'member_id')::uuid, v_actor ->> 'role', v_actor ->> 'label');
      PERFORM private.dispatch_outbox_add(j.business_id, j.order_id, j.id, 'shop_pickup_locked', NULL, 'v' || j.version::text);
      PERFORM private.dispatch_outbox_add(j.business_id, j.order_id, j.id, 'rider_pickup_locked', j.rider_phone, 'v' || j.version::text);
      RETURN '{"ok":false,"reason":"locked","tries_left":0}'::jsonb;
    END IF;
    RETURN pg_catalog.jsonb_build_object('ok', false, 'reason', 'wrong_code', 'tries_left', 5 - (v_sec.pickup_attempts + 1));
  END IF;
  v_wait := CASE WHEN j.arrived_at IS NULL THEN NULL
                 ELSE GREATEST(0, (EXTRACT(EPOCH FROM (pg_catalog.now() - GREATEST(j.arrived_at, COALESCE(j.ready_at, j.arrived_at)))) / 60)::integer) END;
  PERFORM private.dispatch_mark_own_write(j.id);
  UPDATE public.orders SET status = 'shipped', shipped_at = pg_catalog.now() WHERE id = j.order_id;
  UPDATE public.delivery_jobs SET status = 'picked_up', picked_up_at = pg_catalog.now(), wait_minutes = v_wait,
         needs_attention = NULL, needs_attention_at = NULL, updated_at = pg_catalog.now() WHERE id = j.id;
  UPDATE public.delivery_job_secrets SET pickup_code = NULL, delivery_code = private.dispatch_new_code(), code_attempts = 0,
         code_locked_at = NULL, updated_at = pg_catalog.now() WHERE job_id = j.id;
  INSERT INTO public.delivery_job_events (business_id, job_id, kind, actor_user_id, actor_member_id, actor_role, actor_label)
  VALUES (p_business_id, j.id, 'handover_ok', p_actor_user_id, (v_actor ->> 'member_id')::uuid, v_actor ->> 'role', v_actor ->> 'label');
  PERFORM private.dispatch_outbox_add(j.business_id, j.order_id, j.id, 'rider_picked_up', j.rider_phone, 'v' || j.version::text);
  PERFORM private.dispatch_outbox_add(j.business_id, j.order_id, j.id, 'customer_on_the_way', NULL, 'v' || j.version::text);
  RETURN pg_catalog.jsonb_build_object('ok', true, 'reason', 'handed_over', 'rider_name', j.rider_name);
END;
$$;

-- F31, F80, F81, F92, F93, F43: owner-only shop actions on a job. p_staff_id for give_to; p_minutes for extend.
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
  v_old_phone := CASE WHEN j.status = 'accepted' AND j.rider_staff_id IS DISTINCT FROM v_link.id THEN j.rider_phone END;
  BEGIN
    UPDATE public.delivery_jobs
       SET status = 'accepted', rider_staff_id = v_link.id, rider_id = v_link.rider_id, rider_name = v_link.name,
           rider_phone = v_link.rider_phone, accepted_at = pg_catalog.now(), arrived_at = NULL, arrived_nudged_at = NULL,
           released_at = COALESCE(released_at, pg_catalog.now()), release_source = COALESCE(release_source, 'shop_give'),
           excluded_rider_ids = pg_catalog.array_remove(excluded_rider_ids, v_link.rider_id),
           needs_attention = NULL, needs_attention_at = NULL, give_count = give_count + 1,
           version = version + 1, updated_at = pg_catalog.now()
     WHERE id = j.id AND status IN ('scheduled','searching','offered','no_rider','manual','accepted');
  EXCEPTION WHEN unique_violation THEN
    RETURN '{"ok":false,"reason":"rider_busy"}'::jsonb;
  END;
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

-- The rider now holds a live job: their open offers on other jobs end, one job per transaction, each with the
-- same lock order (B r4 P2-6). The other shop sees "expired", never why (F64).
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
       AND EXISTS (SELECT 1 FROM public.delivery_jobs h WHERE h.rider_id = p_rider_id AND h.id <> v_offer.job_id
                     AND h.status IN ('accepted','picked_up','awaiting_code'));
    IF FOUND THEN v_count := v_count + 1; END IF;
  END LOOP;
  RETURN v_count;
END;
$$;

-- S8 timer, per job (one transaction each, lock order order -> job): release due jobs, expire offers, top up
-- offers for riders who came on duty or became free, end the code window, and the S5/S7 backstop.
CREATE OR REPLACE FUNCTION private.dispatch_tick_job(p_job_id uuid)
RETURNS text
LANGUAGE plpgsql
VOLATILE
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
  j public.delivery_jobs%ROWTYPE;
  v_maint boolean := private.dispatch_setting_on('maintenance_mode');
  v_open integer;
  v_gone text;
BEGIN
  PERFORM 1 FROM public.orders x WHERE x.id = (SELECT d.order_id FROM public.delivery_jobs d WHERE d.id = p_job_id) FOR UPDATE;
  SELECT * INTO j FROM public.delivery_jobs WHERE id = p_job_id FOR UPDATE;
  IF NOT FOUND THEN RETURN 'not_found'; END IF;
  IF j.status NOT IN ('scheduled','searching','offered','accepted','picked_up','awaiting_code') THEN RETURN 'closed'; END IF;
  IF v_maint THEN
    -- Maintenance: nothing expires or advances; live offers get their full time again after (Q18 item 7).
    UPDATE public.delivery_jobs SET offers_expire_at = GREATEST(offers_expire_at, pg_catalog.now() + interval '5 minutes')
     WHERE id = j.id AND status = 'offered';
    UPDATE public.delivery_offers SET expires_at = GREATEST(expires_at, pg_catalog.now() + interval '3 minutes')
     WHERE job_id = j.id AND status = 'offered';
    RETURN 'maintenance';
  END IF;
  -- Backstop for a lost close intent and the paid-proof sweep (S5, S7).
  IF private.dispatch_reconcile(j.order_id) LIKE 'closed:%' THEN RETURN 'closed'; END IF;
  SELECT * INTO j FROM public.delivery_jobs WHERE id = p_job_id;
  -- S11: the shop became inactive or messaging-suspended -> the live job goes to the shop.
  IF private.dispatch_shop_state(j.business_id) IN ('inactive','messaging_suspended','not_found') THEN
    PERFORM private.dispatch_close_job(j.id, 'manual', 'shop_unavailable', 'shop_unavailable');
    RETURN 'closed';
  END IF;
  -- S3: the rider holding the job was blocked, suspended, opted out or unlinked -> the job goes to the shop.
  IF j.status IN ('accepted','picked_up','awaiting_code') THEN
    v_gone := private.dispatch_rider_gone(j.rider_staff_id, j.business_id, j.rider_phone);
    IF v_gone IS NOT NULL THEN
      PERFORM private.dispatch_close_job(j.id, 'manual', NULL, v_gone);
      RETURN 'closed';
    END IF;
  END IF;
  IF j.status IN ('scheduled','searching') AND COALESCE(j.release_at, pg_catalog.now()) <= pg_catalog.now() THEN
    RETURN 'release:' || private.dispatch_release_locked(j.id, COALESCE(j.release_source, 'timer'));
  END IF;
  IF j.status = 'offered' THEN
    IF j.offer_mode <> 'sequential' AND j.offers_expire_at <= pg_catalog.now() THEN
      PERFORM private.dispatch_no_rider(j.id);
      RETURN 'no_rider';
    END IF;
    UPDATE public.delivery_offers SET status = 'expired', responded_at = pg_catalog.now()
     WHERE job_id = j.id AND status = 'offered' AND expires_at <= pg_catalog.now();
    PERFORM private.dispatch_top_up_offers(j.id);
    SELECT pg_catalog.count(*) INTO v_open FROM public.delivery_offers o WHERE o.job_id = j.id AND o.status = 'offered';
    IF j.offer_mode = 'sequential' AND v_open = 0 THEN
      PERFORM private.dispatch_no_rider(j.id);
      RETURN 'no_rider';
    END IF;
    RETURN 'offered';
  END IF;
  IF j.status = 'awaiting_code' AND EXISTS (SELECT 1 FROM public.delivery_job_secrets s
       WHERE s.job_id = j.id AND (s.awaiting_code_until IS NULL OR s.awaiting_code_until <= pg_catalog.now())) THEN
    UPDATE public.delivery_jobs SET status = 'picked_up', updated_at = pg_catalog.now() WHERE id = j.id;
    UPDATE public.delivery_job_secrets SET awaiting_code_until = NULL WHERE job_id = j.id;
    PERFORM private.dispatch_outbox_add(j.business_id, j.order_id, j.id, 'rider_code_time_up', j.rider_phone,
      'v' || j.version::text || ':' || pg_catalog.to_char(pg_catalog.now(), 'YYYYMMDDHH24MI'));
    RETURN 'code_time_up';
  END IF;
  RETURN 'nothing';
END;
$$;

-- Jobs the timer should look at now.
CREATE OR REPLACE FUNCTION private.dispatch_due_jobs(p_limit integer)
RETURNS SETOF uuid
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = ''
AS $$
  SELECT j.id FROM public.delivery_jobs j
   WHERE j.status IN ('scheduled','searching','offered','accepted','picked_up','awaiting_code')
   ORDER BY COALESCE(j.release_at, j.offers_expire_at, j.updated_at)
   LIMIT GREATEST(1, LEAST(COALESCE(p_limit, 200), 1000));
$$;

-- Shift timer (F15, F75, F18): 23-hour reminder, 24-hour end, blocked/suspended/unlinked riders.
CREATE OR REPLACE FUNCTION private.dispatch_tick_shifts()
RETURNS integer
LANGUAGE plpgsql
VOLATILE
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
  s record;
  v_count integer := 0;
  v_reason text;
BEGIN
  -- A mark only matters inside its own transaction (S6); old ones are cleared here.
  DELETE FROM private.dispatch_write_marks WHERE created_at < pg_catalog.now() - interval '10 minutes';
  IF private.dispatch_setting_on('maintenance_mode') THEN RETURN 0; END IF;
  FOR s IN SELECT x.* FROM public.rider_shifts x WHERE x.ended_at IS NULL ORDER BY x.id LOOP
    v_reason := NULL;
    IF NOT EXISTS (SELECT 1 FROM public.business_staff bs WHERE bs.id = s.staff_id AND bs.is_rider AND bs.is_active
                     AND bs.rider_status = 'active') THEN
      v_reason := 'removed';
    ELSIF EXISTS (SELECT 1 FROM public.customer_suspensions cs WHERE cs.phone = s.rider_phone) THEN
      v_reason := 'suspended';
    ELSIF private.dispatch_rider_barred(s.business_id, s.rider_phone) THEN
      v_reason := 'blocked';
    ELSIF s.last_inbound_at <= pg_catalog.now() - interval '24 hours' THEN
      v_reason := 'window_closed';
    ELSIF private.dispatch_shop_state(s.business_id) IN ('plan') THEN
      v_reason := 'plan_ended';
    ELSIF private.dispatch_shop_state(s.business_id) IN ('dispatch_off','inactive','messaging_suspended','platform_off') THEN
      v_reason := 'dispatch_off';
    END IF;
    IF v_reason IS NOT NULL THEN
      PERFORM private.rider_end_shift(s.id, v_reason);
      v_count := v_count + 1;
    ELSIF s.last_inbound_at <= pg_catalog.now() - interval '23 hours' AND s.reminded_at IS NULL THEN
      UPDATE public.rider_shifts SET reminded_at = pg_catalog.now() WHERE id = s.id;
      PERFORM private.dispatch_outbox_add(s.business_id, NULL, NULL, 'rider_still_on_duty', s.rider_phone,
        s.id::text || ':' || pg_catalog.to_char(s.last_inbound_at, 'YYYYMMDDHH24MISS'));
    END IF;
  END LOOP;
  RETURN v_count;
END;
$$;

-- End one shift; its open offers are withdrawn (lock order order -> job -> offer per offer).
CREATE OR REPLACE FUNCTION private.rider_end_shift(p_shift_id uuid, p_reason text)
RETURNS void
LANGUAGE plpgsql
VOLATILE
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
  s public.rider_shifts%ROWTYPE;
  v_offer record;
BEGIN
  UPDATE public.rider_shifts SET ended_at = pg_catalog.now(), end_reason = p_reason
   WHERE id = p_shift_id AND ended_at IS NULL RETURNING * INTO s;
  IF NOT FOUND THEN RETURN; END IF;
  FOR v_offer IN SELECT o.id, o.job_id FROM public.delivery_offers o
                  WHERE o.staff_id = s.staff_id AND o.status = 'offered' ORDER BY o.id LOOP
    PERFORM 1 FROM public.orders x WHERE x.id = (SELECT j.order_id FROM public.delivery_jobs j WHERE j.id = v_offer.job_id) FOR UPDATE;
    PERFORM 1 FROM public.delivery_jobs j WHERE j.id = v_offer.job_id FOR UPDATE;
    UPDATE public.delivery_offers SET status = 'withdrawn', responded_at = pg_catalog.now()
     WHERE id = v_offer.id AND status = 'offered';
  END LOOP;
END;
$$;

-- Outbox: claim a batch with a lease (S8); rows are re-claimable once the lease runs out.
CREATE OR REPLACE FUNCTION private.dispatch_outbox_claim(p_limit integer, p_lease_seconds integer)
RETURNS SETOF public.delivery_outbox
LANGUAGE sql
VOLATILE
SECURITY DEFINER
SET search_path = ''
AS $$
  UPDATE public.delivery_outbox x
     SET claimed_until = pg_catalog.now() + pg_catalog.make_interval(secs => GREATEST(10, LEAST(COALESCE(p_lease_seconds, 60), 600))),
         attempts = x.attempts + 1
   WHERE x.id IN (SELECT y.id FROM public.delivery_outbox y
                   WHERE y.done_at IS NULL AND (y.claimed_until IS NULL OR y.claimed_until < pg_catalog.now()) AND y.attempts < 5
                   ORDER BY y.id
                   LIMIT GREATEST(1, LEAST(COALESCE(p_limit, 50), 500))
                   FOR UPDATE SKIP LOCKED)
  RETURNING x.*;
$$;

CREATE OR REPLACE FUNCTION private.dispatch_outbox_complete(p_id bigint, p_error text)
RETURNS void
LANGUAGE sql
VOLATILE
SECURITY DEFINER
SET search_path = ''
AS $$
  UPDATE public.delivery_outbox
     SET done_at = CASE WHEN p_error IS NULL OR attempts >= 5 THEN pg_catalog.now() ELSE NULL END,
         claimed_until = CASE WHEN p_error IS NULL THEN claimed_until ELSE NULL END,
         last_error = pg_catalog.left(p_error, 300)
   WHERE id = p_id AND done_at IS NULL;
$$;

-- The sender stores the WhatsApp message id before a tap can match it (S8). Offers: also marks them sent
-- or failed; when every offer of a job failed, the job goes to No rider (S14).
CREATE OR REPLACE FUNCTION private.dispatch_record_send(p_kind text, p_job_id uuid, p_offer_id uuid, p_recipient text,
  p_meta_message_id text, p_failed boolean)
RETURNS void
LANGUAGE plpgsql
VOLATILE
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
  v_business uuid;
BEGIN
  SELECT j.business_id INTO v_business FROM public.delivery_jobs j WHERE j.id = p_job_id;
  IF p_meta_message_id IS NOT NULL AND NOT p_failed THEN
    INSERT INTO public.delivery_message_refs (meta_message_id, business_id, job_id, offer_id, recipient_phone, kind)
    VALUES (p_meta_message_id, v_business, p_job_id, p_offer_id, p_recipient, p_kind)
    ON CONFLICT (meta_message_id) DO NOTHING;
  END IF;
  IF p_offer_id IS NOT NULL THEN
    PERFORM 1 FROM public.orders x WHERE x.id = (SELECT j.order_id FROM public.delivery_jobs j WHERE j.id = p_job_id) FOR UPDATE;
    PERFORM 1 FROM public.delivery_jobs j WHERE j.id = p_job_id FOR UPDATE;
    IF p_failed THEN
      UPDATE public.delivery_offers SET status = 'send_failed' WHERE id = p_offer_id AND status = 'offered';
      IF NOT EXISTS (SELECT 1 FROM public.delivery_offers o WHERE o.job_id = p_job_id AND o.status IN ('offered','accepted'))
         AND EXISTS (SELECT 1 FROM public.delivery_jobs j WHERE j.id = p_job_id AND j.status = 'offered')
         AND NOT EXISTS (SELECT 1 FROM public.delivery_offers o WHERE o.job_id = p_job_id AND o.status <> 'send_failed') THEN
        PERFORM private.dispatch_no_rider(p_job_id);
      END IF;
    ELSE
      UPDATE public.delivery_offers SET meta_message_id = p_meta_message_id, sent_at = pg_catalog.now()
       WHERE id = p_offer_id AND meta_message_id IS NULL;
    END IF;
  END IF;
END;
$$;

-- What the sender may render for one outbox row, read at send time (codes only for the rider or customer who
-- may see them; S27: the outbox payload never holds a code).
CREATE OR REPLACE FUNCTION private.dispatch_render_context(p_outbox_id bigint)
RETURNS jsonb
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
  x public.delivery_outbox%ROWTYPE;
  j public.delivery_jobs%ROWTYPE;
  s public.delivery_job_secrets%ROWTYPE;
  v_offer uuid;
  v_token uuid;
BEGIN
  SELECT * INTO x FROM public.delivery_outbox WHERE id = p_outbox_id;
  IF NOT FOUND THEN RETURN NULL; END IF;
  SELECT * INTO j FROM public.delivery_jobs WHERE id = x.job_id;
  SELECT * INTO s FROM public.delivery_job_secrets WHERE job_id = x.job_id;
  IF x.kind = 'rider_offer' THEN
    SELECT o.id, o.offer_token INTO v_offer, v_token FROM public.delivery_offers o
     WHERE o.job_id = x.job_id AND o.rider_phone = x.recipient_phone AND o.status = 'offered';
  ELSIF x.kind IN ('rider_job','rider_pickup_code','rider_picked_up','rider_code_time_up','rider_more_time') THEN
    SELECT o.id, o.offer_token INTO v_offer, v_token FROM public.delivery_offers o
     WHERE o.job_id = x.job_id AND o.rider_phone = x.recipient_phone AND o.status = 'accepted';
  END IF;
  RETURN pg_catalog.jsonb_build_object(
    'kind', x.kind, 'job_id', x.job_id, 'order_id', COALESCE(x.order_id, j.order_id), 'business_id', COALESCE(x.business_id, j.business_id),
    'recipient_phone', x.recipient_phone, 'payload', x.payload, 'offer_id', v_offer, 'offer_token', v_token,
    'job_status', j.status, 'job_version', j.version, 'rider_name', j.rider_name, 'ready_at', j.ready_at,
    'release_at', j.release_at, 'accepted_at', j.accepted_at, 'picked_up_at', j.picked_up_at, 'delivered_at', j.delivered_at,
    -- The pickup code goes only into the assigned rider's own messages, while the job is still theirs.
    'pickup_code', CASE WHEN x.kind IN ('rider_job','rider_pickup_code') AND j.status = 'accepted'
                         AND j.rider_phone = x.recipient_phone AND s.pickup_assignment = j.version THEN s.pickup_code END,
    -- The delivery code goes only into the customer's on-the-way and new-code messages.
    'delivery_code', CASE WHEN x.kind IN ('customer_on_the_way','customer_new_code') AND j.status IN ('picked_up','awaiting_code')
                           THEN s.delivery_code END,
    'customer_token', CASE WHEN x.kind LIKE 'customer_%' THEN s.customer_token END,
    'still_current', CASE
       WHEN x.kind = 'rider_offer' THEN j.status = 'offered' AND v_offer IS NOT NULL
       WHEN x.kind IN ('rider_job','rider_pickup_code') THEN j.status = 'accepted' AND j.rider_phone = x.recipient_phone
       WHEN x.kind IN ('customer_accepted') THEN j.status = 'accepted'
       WHEN x.kind IN ('customer_on_the_way','customer_new_code') THEN j.status IN ('picked_up','awaiting_code')
       ELSE true END);
END;
$$;

-- §7 ─────────────────────────────────────────────────────────────────────────────────────────────────────────
-- S7: the orders trigger. It fires inside payment RPCs, so it never raises and takes no lock beyond its own
-- outbox insert; the reconcile step (outbox processor / timer) does the real work under the order lock.
-- Dispatch's own order writes are skipped through private.dispatch_write_marks (S6); a shop typing a status
-- is never skipped. Rule (f): an order INSERTED as confirmed (free orders) is considered too.
CREATE OR REPLACE FUNCTION private.orders_dispatch_watch()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
  v_job uuid;
BEGIN
  BEGIN
    IF TG_OP = 'INSERT' THEN
      IF NEW.status::text <> 'confirmed' THEN RETURN NEW; END IF;
    ELSIF NEW.status IS NOT DISTINCT FROM OLD.status THEN
      RETURN NEW;
    END IF;
    SELECT j.id INTO v_job FROM public.delivery_jobs j
     WHERE j.order_id = NEW.id AND j.status IN ('scheduled','searching','offered','accepted','picked_up','awaiting_code');
    IF v_job IS NULL AND NEW.status::text IN ('cancelled','delivered') THEN
      SELECT j.id INTO v_job FROM public.delivery_jobs j
       WHERE j.order_id = NEW.id AND j.status IN ('no_rider','manual') ORDER BY j.created_at DESC LIMIT 1;
      IF v_job IS NULL THEN RETURN NEW; END IF;
      IF EXISTS (SELECT 1 FROM private.dispatch_write_marks m WHERE m.txid = pg_catalog.txid_current() AND m.job_id = v_job) THEN
        RETURN NEW;
      END IF;
    ELSIF v_job IS NULL THEN
      IF NEW.status::text NOT IN ('confirmed','processing','ready') THEN RETURN NEW; END IF;
      IF NOT EXISTS (SELECT 1 FROM public.delivery_settings d WHERE d.business_id = NEW.business_id AND d.dispatch_enabled) THEN
        RETURN NEW;
      END IF;
    ELSIF EXISTS (SELECT 1 FROM private.dispatch_write_marks m WHERE m.txid = pg_catalog.txid_current() AND m.job_id = v_job) THEN
      RETURN NEW;
    END IF;
    INSERT INTO public.delivery_outbox (business_id, order_id, job_id, kind, step)
    VALUES (NEW.business_id, NEW.id, v_job, 'reconcile', 'tx' || pg_catalog.txid_current()::text || ':' || NEW.status::text)
    ON CONFLICT DO NOTHING;
  EXCEPTION WHEN OTHERS THEN
    RAISE WARNING 'rider dispatch watch skipped for order %: %', NEW.id, SQLSTATE;
  END;
  RETURN NEW;
END;
$$;
DROP TRIGGER IF EXISTS orders_dispatch_watch ON public.orders;
CREATE TRIGGER orders_dispatch_watch AFTER INSERT OR UPDATE OF status ON public.orders
  FOR EACH ROW EXECUTE FUNCTION private.orders_dispatch_watch();

-- S3: a rider link stops being usable (paused, removed, left, declined, switched inactive, deleted by the
-- server) -> end that shop's shift, withdraw its offers, move a live job to "needs you" (Q18 item 2).
-- Only this shop's rows are touched (D15). BEFORE DELETE so the job is still found before ON DELETE SET NULL.
CREATE OR REPLACE FUNCTION private.business_staff_rider_hook()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
  v_row public.business_staff%ROWTYPE;
  v_reason text;
  v_attention text;
  v_shift uuid;
  v_job record;
BEGIN
  IF TG_OP = 'DELETE' THEN v_row := OLD; ELSE v_row := NEW; END IF;
  IF NOT COALESCE(v_row.is_rider, false) AND NOT (TG_OP = 'UPDATE' AND OLD.is_rider) THEN
    RETURN CASE WHEN TG_OP = 'DELETE' THEN OLD ELSE NEW END;
  END IF;
  IF TG_OP = 'UPDATE' AND OLD.rider_status = 'paused' AND NEW.rider_status = 'active' THEN
    PERFORM private.dispatch_outbox_add(NEW.business_id, NULL, NULL, 'rider_link_resumed', NEW.rider_phone,
      NEW.id::text || ':' || pg_catalog.to_char(pg_catalog.now(), 'YYYYMMDDHH24MISSUS'));
  END IF;
  IF TG_OP <> 'DELETE' AND NEW.is_rider AND NEW.is_active AND NEW.rider_status = 'active' THEN RETURN NEW; END IF;
  IF TG_OP = 'UPDATE' AND NOT (OLD.is_rider AND OLD.is_active AND OLD.rider_status = 'active')
     AND NOT EXISTS (SELECT 1 FROM public.rider_shifts s WHERE s.staff_id = OLD.id AND s.ended_at IS NULL)
     AND NOT EXISTS (SELECT 1 FROM public.delivery_jobs j WHERE j.rider_staff_id = OLD.id
                       AND j.status IN ('accepted','picked_up','awaiting_code')) THEN
    RETURN NEW;
  END IF;
  v_reason := CASE WHEN TG_OP = 'DELETE' OR v_row.rider_status = 'removed' THEN 'removed'
                   WHEN v_row.rider_status IN ('left','declined') THEN 'left'
                   ELSE 'paused' END;
  v_attention := 'rider_' || v_reason;
  FOR v_shift IN SELECT s.id FROM public.rider_shifts s WHERE s.staff_id = v_row.id AND s.ended_at IS NULL LOOP
    PERFORM private.rider_end_shift(v_shift, v_reason);
  END LOOP;
  -- Offers outside a shift (e.g. clocked out) end too.
  UPDATE public.delivery_offers SET status = 'withdrawn', responded_at = pg_catalog.now()
   WHERE staff_id = v_row.id AND status = 'offered';
  FOR v_job IN SELECT j.id, j.order_id FROM public.delivery_jobs j
                WHERE j.rider_staff_id = v_row.id AND j.status IN ('accepted','picked_up','awaiting_code') LOOP
    PERFORM 1 FROM public.orders x WHERE x.id = v_job.order_id FOR UPDATE;
    PERFORM 1 FROM public.delivery_jobs j WHERE j.id = v_job.id FOR UPDATE;
    PERFORM private.dispatch_close_job(v_job.id, 'manual', NULL, v_attention);
  END LOOP;
  IF v_reason IN ('removed','paused') AND v_row.rider_phone IS NOT NULL
     AND (TG_OP = 'DELETE' OR OLD.rider_status IS DISTINCT FROM v_row.rider_status OR OLD.is_active IS DISTINCT FROM v_row.is_active) THEN
    PERFORM private.dispatch_outbox_add(v_row.business_id, NULL, NULL,
      CASE WHEN v_reason = 'removed' THEN 'rider_link_removed' ELSE 'rider_link_paused' END, v_row.rider_phone,
      v_row.id::text || ':' || pg_catalog.to_char(pg_catalog.now(), 'YYYYMMDDHH24MISSUS'));
  END IF;
  RETURN CASE WHEN TG_OP = 'DELETE' THEN OLD ELSE NEW END;
END;
$$;
DROP TRIGGER IF EXISTS business_staff_rider_hook ON public.business_staff;
CREATE TRIGGER business_staff_rider_hook AFTER UPDATE OF is_active, is_rider, rider_status ON public.business_staff
  FOR EACH ROW EXECUTE FUNCTION private.business_staff_rider_hook();
DROP TRIGGER IF EXISTS business_staff_rider_hook_delete ON public.business_staff;
CREATE TRIGGER business_staff_rider_hook_delete BEFORE DELETE ON public.business_staff
  FOR EACH ROW EXECUTE FUNCTION private.business_staff_rider_hook();

-- S28: a member who stops being active loses the hand-over right for good (re-activation needs a new grant).
CREATE OR REPLACE FUNCTION private.business_members_handover_revoke()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
BEGIN
  BEGIN
    IF OLD.status = 'active' AND NEW.status IS DISTINCT FROM 'active' THEN
      WITH revoked AS (
        UPDATE public.order_handover_grants SET revoked_at = pg_catalog.now(), revoked_by = NULL
         WHERE member_id = NEW.id AND revoked_at IS NULL
        RETURNING business_id)
      INSERT INTO public.delivery_job_events (business_id, kind, actor_member_id, actor_role, actor_label)
      SELECT r.business_id, 'handover_revoke', NEW.id, 'system', NEW.email FROM revoked r;
    END IF;
  EXCEPTION WHEN OTHERS THEN
    RAISE WARNING 'hand-over grant revoke skipped for member %: %', NEW.id, SQLSTATE;
  END;
  RETURN NEW;
END;
$$;
DROP TRIGGER IF EXISTS business_members_handover_revoke ON public.business_members;
CREATE TRIGGER business_members_handover_revoke AFTER UPDATE OF status ON public.business_members
  FOR EACH ROW EXECUTE FUNCTION private.business_members_handover_revoke();

-- §8 ─────────────────────────────────────────────────────────────────────────────────────────────────────────
CREATE OR REPLACE FUNCTION private.rider_consent(p_rider_id uuid, p_phone_hash text, p_business_id uuid, p_staff_id uuid,
  p_action text, p_via text, p_actor text, p_actor_user_id uuid, p_channel_id uuid)
RETURNS void
LANGUAGE sql
VOLATILE
SECURITY DEFINER
SET search_path = ''
AS $$
  INSERT INTO public.rider_consents (rider_id, phone_hash, business_id, staff_id, action, via, actor, actor_user_id, channel_id)
  VALUES (p_rider_id, p_phone_hash, p_business_id, p_staff_id, p_action, p_via, p_actor, p_actor_user_id, p_channel_id);
$$;

-- F1/F48: a shop adds a rider. The server passes the invite code's hash and the phone hash (made with a server
-- secret); the plain code never reaches the database. Returns the link and whether to send the template.
CREATE OR REPLACE FUNCTION private.rider_link_create(p_business_id uuid, p_actor_user_id uuid, p_name text, p_phone text,
  p_via text, p_code_hash text, p_phone_hash text)
RETURNS jsonb
LANGUAGE plpgsql
VOLATILE
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
  v_name text := pg_catalog.btrim(p_name);
  v_rider public.riders%ROWTYPE;
  v_staff uuid;
  v_invite uuid;
  v_send boolean;
BEGIN
  IF NOT EXISTS (SELECT 1 FROM public.businesses b WHERE b.id = p_business_id AND b.owner_id = p_actor_user_id) THEN
    RETURN '{"ok":false,"reason":"not_allowed"}'::jsonb;
  END IF;
  IF p_via NOT IN ('dashboard','whatsapp_owner') THEN RETURN '{"ok":false,"reason":"invalid"}'::jsonb; END IF;
  IF v_name IS NULL OR pg_catalog.char_length(v_name) NOT BETWEEN 1 AND 60 THEN RETURN '{"ok":false,"reason":"invalid_name"}'::jsonb; END IF;
  IF p_phone IS NULL OR p_phone !~ '^[1-9][0-9]{6,14}$' THEN RETURN '{"ok":false,"reason":"invalid_phone"}'::jsonb; END IF;
  IF p_code_hash IS NULL OR pg_catalog.length(p_code_hash) < 32 OR p_phone_hash IS NULL THEN RETURN '{"ok":false,"reason":"invalid"}'::jsonb; END IF;
  IF NOT private.dispatch_plan_ok(p_business_id) THEN RETURN '{"ok":false,"reason":"plan"}'::jsonb; END IF;
  PERFORM 1 FROM public.businesses b WHERE b.id = p_business_id FOR NO KEY UPDATE;
  IF EXISTS (SELECT 1 FROM public.business_staff bs WHERE bs.business_id = p_business_id AND bs.is_rider
               AND bs.rider_phone = p_phone AND bs.rider_status NOT IN ('removed','left','declined')) THEN
    RETURN '{"ok":false,"reason":"duplicate"}'::jsonb;
  END IF;
  -- Q30: after No thanks, Leave or STOP to this shop, no template invite again (counted from the log, F59).
  IF EXISTS (SELECT 1 FROM public.rider_consents c WHERE c.business_id = p_business_id AND c.phone_hash = p_phone_hash
               AND c.action IN ('declined','left','stopped')
               AND NOT EXISTS (SELECT 1 FROM public.rider_consents r WHERE r.business_id = c.business_id
                                 AND r.phone_hash = c.phone_hash AND r.action IN ('accepted','rejoined') AND r.created_at > c.created_at)) THEN
    RETURN '{"ok":false,"reason":"said_no"}'::jsonb;
  END IF;
  IF (SELECT pg_catalog.count(*) FROM public.rider_consents c WHERE c.business_id = p_business_id
        AND c.action IN ('invited','reinvited') AND c.created_at > pg_catalog.now() - interval '24 hours') >= 20 THEN
    RETURN '{"ok":false,"reason":"daily_limit"}'::jsonb;
  END IF;
  IF p_via = 'whatsapp_owner' AND (SELECT pg_catalog.count(*) FROM public.rider_consents c
        WHERE c.actor_user_id = p_actor_user_id AND c.via = 'whatsapp_owner' AND c.action = 'invited'
          AND c.created_at > pg_catalog.now() - interval '24 hours') >= 10 THEN
    RETURN '{"ok":false,"reason":"owner_daily_limit"}'::jsonb;
  END IF;
  INSERT INTO public.riders (phone) VALUES (p_phone) ON CONFLICT (phone) DO NOTHING;
  SELECT * INTO v_rider FROM public.riders WHERE phone = p_phone;
  INSERT INTO public.business_staff (business_id, name, phone, role, is_active, is_rider, rider_id, rider_phone, rider_status, rider_status_at)
  VALUES (p_business_id, v_name, '+' || p_phone, 'Rider', true, true, v_rider.id, p_phone, 'invited', pg_catalog.now())
  RETURNING id INTO v_staff;
  INSERT INTO public.rider_invites (business_id, staff_id, rider_id, code_hash, expires_at)
  VALUES (p_business_id, v_staff, v_rider.id, p_code_hash, pg_catalog.now() + interval '7 days')
  RETURNING id INTO v_invite;
  PERFORM private.rider_consent(v_rider.id, p_phone_hash, p_business_id, v_staff, 'invited', p_via, 'shop', p_actor_user_id, NULL);
  -- Stop all invites (F50): no template, and this shop sees exactly what it sees for an unanswered invite.
  v_send := v_rider.invites_blocked_at IS NULL;
  IF v_send THEN
    PERFORM private.dispatch_outbox_add(p_business_id, NULL, NULL, 'rider_invite', p_phone, v_invite::text);
  END IF;
  RETURN pg_catalog.jsonb_build_object('ok', true, 'staff_id', v_staff, 'rider_id', v_rider.id, 'invite_id', v_invite);
END;
$$;

-- The sender records each invite template it sent (or failed to send): a template tap must answer the latest
-- one (T36 whitelist + context.id, B P3-1); an undeliverable invite shows S-W4d to the shop.
CREATE OR REPLACE FUNCTION private.rider_invite_sent(p_invite_id uuid, p_meta_message_id text, p_failed boolean)
RETURNS void
LANGUAGE plpgsql
VOLATILE
SECURITY DEFINER
SET search_path = ''
AS $$
BEGIN
  UPDATE public.rider_invites
     SET sends = sends + 1, last_sent_at = pg_catalog.now(),
         template_message_id = CASE WHEN p_failed OR p_meta_message_id IS NULL THEN template_message_id ELSE p_meta_message_id END,
         delivery_failed_at = CASE WHEN p_failed THEN pg_catalog.now() ELSE NULL END
   WHERE id = p_invite_id AND used_at IS NULL;
END;
$$;

-- F59: re-invite an Invited link whose invite expired: at most once per 24 h and 3 times per (shop, number).
CREATE OR REPLACE FUNCTION private.rider_reinvite(p_business_id uuid, p_actor_user_id uuid, p_staff_id uuid, p_code_hash text, p_phone_hash text)
RETURNS jsonb
LANGUAGE plpgsql
VOLATILE
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
  v_link record;
  v_invite uuid;
  v_blocked timestamptz;
BEGIN
  IF NOT EXISTS (SELECT 1 FROM public.businesses b WHERE b.id = p_business_id AND b.owner_id = p_actor_user_id) THEN
    RETURN '{"ok":false,"reason":"not_allowed"}'::jsonb;
  END IF;
  IF p_code_hash IS NULL OR pg_catalog.length(p_code_hash) < 32 OR p_phone_hash IS NULL THEN RETURN '{"ok":false,"reason":"invalid"}'::jsonb; END IF;
  SELECT bs.id, bs.rider_id, bs.rider_phone, bs.rider_status INTO v_link FROM public.business_staff bs
   WHERE bs.id = p_staff_id AND bs.business_id = p_business_id AND bs.is_rider FOR NO KEY UPDATE;
  IF NOT FOUND OR v_link.rider_status <> 'invited' THEN RETURN '{"ok":false,"reason":"not_invited"}'::jsonb; END IF;
  IF EXISTS (SELECT 1 FROM public.rider_invites i WHERE i.staff_id = v_link.id AND i.used_at IS NULL AND i.expires_at > pg_catalog.now()) THEN
    RETURN '{"ok":false,"reason":"invite_open"}'::jsonb;
  END IF;
  IF EXISTS (SELECT 1 FROM public.rider_consents c WHERE c.business_id = p_business_id AND c.phone_hash = p_phone_hash
               AND c.action = 'reinvited' AND c.created_at > pg_catalog.now() - interval '24 hours') THEN
    RETURN '{"ok":false,"reason":"once_a_day"}'::jsonb;
  END IF;
  IF (SELECT pg_catalog.count(*) FROM public.rider_consents c WHERE c.business_id = p_business_id
        AND c.phone_hash = p_phone_hash AND c.action = 'reinvited') >= 3 THEN
    RETURN '{"ok":false,"reason":"no_more"}'::jsonb;
  END IF;
  IF (SELECT pg_catalog.count(*) FROM public.rider_consents c WHERE c.business_id = p_business_id
        AND c.action IN ('invited','reinvited') AND c.created_at > pg_catalog.now() - interval '24 hours') >= 20 THEN
    RETURN '{"ok":false,"reason":"daily_limit"}'::jsonb;
  END IF;
  INSERT INTO public.rider_invites (business_id, staff_id, rider_id, code_hash, expires_at)
  VALUES (p_business_id, v_link.id, v_link.rider_id, p_code_hash, pg_catalog.now() + interval '7 days')
  RETURNING id INTO v_invite;
  PERFORM private.rider_consent(v_link.rider_id, p_phone_hash, p_business_id, v_link.id, 'reinvited', 'dashboard', 'shop', p_actor_user_id, NULL);
  SELECT r.invites_blocked_at INTO v_blocked FROM public.riders r WHERE r.id = v_link.rider_id;
  IF v_blocked IS NULL THEN
    PERFORM private.dispatch_outbox_add(p_business_id, NULL, NULL, 'rider_invite', v_link.rider_phone, v_invite::text);
  END IF;
  RETURN pg_catalog.jsonb_build_object('ok', true, 'invite_id', v_invite,
    'reinvites_left', 3 - (SELECT pg_catalog.count(*) FROM public.rider_consents c WHERE c.business_id = p_business_id
                             AND c.phone_hash = p_phone_hash AND c.action = 'reinvited'));
END;
$$;

-- S-W4f / S-W44: a fresh free link code for a link (no template). Used after Declined/Left so the rider can rejoin.
CREATE OR REPLACE FUNCTION private.rider_link_code(p_business_id uuid, p_actor_user_id uuid, p_staff_id uuid, p_code_hash text)
RETURNS jsonb
LANGUAGE plpgsql
VOLATILE
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
  v_link record;
  v_invite uuid;
BEGIN
  IF NOT EXISTS (SELECT 1 FROM public.businesses b WHERE b.id = p_business_id AND b.owner_id = p_actor_user_id) THEN
    RETURN '{"ok":false,"reason":"not_allowed"}'::jsonb;
  END IF;
  IF p_code_hash IS NULL OR pg_catalog.length(p_code_hash) < 32 THEN RETURN '{"ok":false,"reason":"invalid"}'::jsonb; END IF;
  SELECT bs.id, bs.rider_id, bs.rider_status INTO v_link FROM public.business_staff bs
   WHERE bs.id = p_staff_id AND bs.business_id = p_business_id AND bs.is_rider FOR NO KEY UPDATE;
  IF NOT FOUND OR v_link.rider_status NOT IN ('invited','declined','left') THEN RETURN '{"ok":false,"reason":"invalid"}'::jsonb; END IF;
  IF (SELECT pg_catalog.count(*) FROM public.rider_invites i WHERE i.business_id = p_business_id
        AND i.created_at > pg_catalog.now() - interval '24 hours') >= 50 THEN
    RETURN '{"ok":false,"reason":"daily_limit"}'::jsonb;
  END IF;
  INSERT INTO public.rider_invites (business_id, staff_id, rider_id, code_hash, expires_at)
  VALUES (p_business_id, v_link.id, v_link.rider_id, p_code_hash, pg_catalog.now() + interval '7 days')
  RETURNING id INTO v_invite;
  RETURN pg_catalog.jsonb_build_object('ok', true, 'invite_id', v_invite);
END;
$$;

-- F3/F5: Pause, Resume, Remove (dashboard, owner only). The S3 hook ends shifts and moves a live job.
CREATE OR REPLACE FUNCTION private.rider_link_set(p_business_id uuid, p_actor_user_id uuid, p_staff_id uuid, p_action text, p_phone_hash text)
RETURNS jsonb
LANGUAGE plpgsql
VOLATILE
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
  v_link record;
  v_new text;
BEGIN
  IF NOT EXISTS (SELECT 1 FROM public.businesses b WHERE b.id = p_business_id AND b.owner_id = p_actor_user_id) THEN
    RETURN '{"ok":false,"reason":"not_allowed"}'::jsonb;
  END IF;
  SELECT bs.id, bs.rider_id, bs.rider_status INTO v_link FROM public.business_staff bs
   WHERE bs.id = p_staff_id AND bs.business_id = p_business_id AND bs.is_rider FOR NO KEY UPDATE;
  IF NOT FOUND THEN RETURN '{"ok":false,"reason":"not_found"}'::jsonb; END IF;
  v_new := CASE
    WHEN p_action = 'pause' AND v_link.rider_status = 'active' THEN 'paused'
    WHEN p_action = 'resume' AND v_link.rider_status = 'paused' THEN 'active'
    WHEN p_action = 'remove' AND v_link.rider_status <> 'removed' THEN 'removed' END;
  IF v_new IS NULL THEN RETURN '{"ok":false,"reason":"invalid"}'::jsonb; END IF;
  UPDATE public.business_staff SET rider_status = v_new, rider_status_at = pg_catalog.now(),
         is_active = CASE WHEN v_new = 'removed' THEN false ELSE is_active END, updated_at = pg_catalog.now()
   WHERE id = v_link.id;
  UPDATE public.rider_invites SET expires_at = LEAST(expires_at, pg_catalog.now())
   WHERE staff_id = v_link.id AND used_at IS NULL AND v_new = 'removed';
  PERFORM private.rider_consent(v_link.rider_id, COALESCE(p_phone_hash, 'unknown'), p_business_id, v_link.id,
    CASE p_action WHEN 'pause' THEN 'paused' WHEN 'resume' THEN 'resumed' ELSE 'removed_by_shop' END,
    'dashboard', 'shop', p_actor_user_id, NULL);
  RETURN pg_catalog.jsonb_build_object('ok', true, 'status', v_new);
END;
$$;

-- F49/F50/F69: the rider answers an invite: a template tap (invite id + context id), "RIDER JOIN <code>" (code
-- hash) or the web (session). accept | decline | block. Only for the invite's own number.
CREATE OR REPLACE FUNCTION private.rider_invite_respond(p_invite_id uuid, p_code_hash text, p_phone text, p_channel_id uuid,
  p_context_message_id text, p_web_session_id uuid, p_action text, p_phone_hash text)
RETURNS jsonb
LANGUAGE plpgsql
VOLATILE
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
  v_phone text := p_phone;
  i public.rider_invites%ROWTYPE;
  v_link record;
  v_via text;
  v_from text;
  v_name text;
BEGIN
  IF p_web_session_id IS NOT NULL THEN
    v_phone := private.rider_web_session_phone(p_web_session_id);
    IF v_phone IS NULL THEN RETURN '{"ok":false,"reply":"session_ended"}'::jsonb; END IF;
  END IF;
  IF v_phone IS NULL OR p_action NOT IN ('accept','decline','block') OR p_phone_hash IS NULL THEN
    RETURN '{"ok":false,"reply":"invalid"}'::jsonb;
  END IF;
  IF p_invite_id IS NOT NULL THEN
    SELECT * INTO i FROM public.rider_invites WHERE id = p_invite_id FOR UPDATE;
    v_via := CASE WHEN p_web_session_id IS NOT NULL THEN 'web' ELSE 'template' END;
    -- A template tap must answer the template Waaiio sent (T36 whitelist + context.id).
    IF FOUND AND p_web_session_id IS NULL AND i.template_message_id IS DISTINCT FROM p_context_message_id THEN
      RETURN '{"ok":false,"reply":"invalid"}'::jsonb;
    END IF;
  ELSE
    SELECT * INTO i FROM public.rider_invites WHERE code_hash = p_code_hash FOR UPDATE;
    v_via := 'link';
  END IF;
  IF NOT FOUND THEN RETURN '{"ok":false,"reply":"invite_expired"}'::jsonb; END IF;
  IF NOT EXISTS (SELECT 1 FROM public.riders r WHERE r.id = i.rider_id AND r.phone = v_phone) THEN
    RETURN '{"ok":false,"reply":"invite_expired"}'::jsonb;
  END IF;
  IF i.used_at IS NOT NULL OR i.expires_at <= pg_catalog.now() THEN RETURN '{"ok":false,"reply":"invite_expired"}'::jsonb; END IF;
  SELECT bs.id, bs.rider_status, bs.name INTO v_link FROM public.business_staff bs
   WHERE bs.id = i.staff_id AND bs.business_id = i.business_id AND bs.is_rider FOR NO KEY UPDATE;
  IF NOT FOUND OR v_link.rider_status IN ('removed') THEN RETURN '{"ok":false,"reply":"invite_expired"}'::jsonb; END IF;
  v_from := v_link.rider_status;
  UPDATE public.rider_invites SET used_at = pg_catalog.now() WHERE id = i.id;
  IF p_action = 'accept' THEN
    IF v_from IN ('active','paused') THEN
      RETURN pg_catalog.jsonb_build_object('ok', true, 'reply', 'already_rider', 'business_id', i.business_id, 'staff_id', v_link.id);
    END IF;
    BEGIN
      UPDATE public.business_staff SET rider_status = 'active', rider_status_at = pg_catalog.now(), is_active = true,
             updated_at = pg_catalog.now() WHERE id = v_link.id;
    EXCEPTION WHEN unique_violation THEN
      RETURN '{"ok":false,"reply":"invite_expired"}'::jsonb;
    END;
    IF v_via = 'link' THEN UPDATE public.riders SET invites_blocked_at = NULL WHERE id = i.rider_id; END IF;
    PERFORM private.rider_consent(i.rider_id, p_phone_hash, i.business_id, v_link.id,
      CASE WHEN v_from IN ('declined','left') THEN 'rejoined' ELSE 'accepted' END, v_via, 'rider', NULL, p_channel_id);
    RETURN pg_catalog.jsonb_build_object('ok', true, 'reply', 'joined', 'business_id', i.business_id, 'staff_id', v_link.id);
  END IF;
  IF v_from = 'invited' THEN
    UPDATE public.business_staff SET rider_status = 'declined', rider_status_at = pg_catalog.now(), updated_at = pg_catalog.now()
     WHERE id = v_link.id;
  END IF;
  IF p_action = 'block' THEN
    UPDATE public.riders SET invites_blocked_at = pg_catalog.now() WHERE id = i.rider_id;
    PERFORM private.rider_consent(i.rider_id, p_phone_hash, i.business_id, v_link.id, 'invites_blocked', v_via, 'rider', NULL, p_channel_id);
    RETURN pg_catalog.jsonb_build_object('ok', true, 'reply', 'invites_blocked', 'business_id', i.business_id);
  END IF;
  PERFORM private.rider_consent(i.rider_id, p_phone_hash, i.business_id, v_link.id, 'declined', v_via, 'rider', NULL, p_channel_id);
  RETURN pg_catalog.jsonb_build_object('ok', true, 'reply', 'declined', 'business_id', i.business_id);
END;
$$;

-- F58/F17: the rider leaves one shop (Leave, STOP on that shop's own number, or the shared-number STOP picker).
CREATE OR REPLACE FUNCTION private.rider_leave(p_phone text, p_business_id uuid, p_via text, p_phone_hash text, p_channel_id uuid)
RETURNS jsonb
LANGUAGE plpgsql
VOLATILE
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
  v_link record;
BEGIN
  IF p_via NOT IN ('link','web','stop') OR p_phone_hash IS NULL THEN RETURN '{"ok":false,"reason":"invalid"}'::jsonb; END IF;
  SELECT bs.id, bs.rider_id INTO v_link FROM public.business_staff bs
   WHERE bs.business_id = p_business_id AND bs.is_rider AND bs.rider_phone = p_phone
     AND bs.rider_status IN ('invited','active','paused') FOR NO KEY UPDATE;
  IF NOT FOUND THEN RETURN '{"ok":false,"reason":"not_found"}'::jsonb; END IF;
  UPDATE public.business_staff SET rider_status = 'left', rider_status_at = pg_catalog.now(), updated_at = pg_catalog.now()
   WHERE id = v_link.id;
  PERFORM private.rider_consent(v_link.rider_id, p_phone_hash, p_business_id, v_link.id,
    CASE WHEN p_via = 'stop' THEN 'stopped' ELSE 'left' END, p_via, 'rider', NULL, p_channel_id);
  RETURN '{"ok":true,"reason":"left"}'::jsonb;
END;
$$;

-- F10/F11: "On duty" on one channel for the shops the server resolved to that channel (it passes them; each
-- is re-checked here). Opens or renews one shift per shop; tops up offers of open jobs (F23 / Q18 item 9).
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
                   AND j.status IN ('accepted','picked_up','awaiting_code') LIMIT 1));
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
                   AND j.status IN ('accepted','picked_up','awaiting_code') LIMIT 1));
END;
$$;

-- Every rider message renews the shift's 24-hour window (F15, F75).
CREATE OR REPLACE FUNCTION private.rider_touch(p_phone text, p_channel_id uuid)
RETURNS integer
LANGUAGE sql
VOLATILE
SECURITY DEFINER
SET search_path = ''
AS $$
  WITH t AS (UPDATE public.rider_shifts SET last_inbound_at = pg_catalog.now(), reminded_at = NULL
              WHERE rider_phone = p_phone AND channel_id = p_channel_id AND ended_at IS NULL RETURNING 1)
  SELECT pg_catalog.count(*)::integer FROM t;
$$;

-- S28/F97: only the owner turns a member's hand-over right on or off. Every change is audited.
CREATE OR REPLACE FUNCTION private.handover_grant_set(p_business_id uuid, p_actor_user_id uuid, p_member_id uuid, p_on boolean)
RETURNS jsonb
LANGUAGE plpgsql
VOLATILE
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
  m record;
  v_changed integer;
BEGIN
  IF NOT EXISTS (SELECT 1 FROM public.businesses b WHERE b.id = p_business_id AND b.owner_id = p_actor_user_id) THEN
    RETURN '{"ok":false,"reason":"not_allowed"}'::jsonb;
  END IF;
  SELECT bm.id, bm.status, bm.email, bm.role INTO m FROM public.business_members bm
   WHERE bm.id = p_member_id AND bm.business_id = p_business_id FOR UPDATE;
  IF NOT FOUND THEN RETURN '{"ok":false,"reason":"not_found"}'::jsonb; END IF;
  IF p_on THEN
    IF m.status <> 'active' THEN RETURN '{"ok":false,"reason":"not_active"}'::jsonb; END IF;
    INSERT INTO public.order_handover_grants (business_id, member_id, granted_by) VALUES (p_business_id, m.id, p_actor_user_id)
    ON CONFLICT DO NOTHING;
    GET DIAGNOSTICS v_changed = ROW_COUNT;
  ELSE
    UPDATE public.order_handover_grants SET revoked_at = pg_catalog.now(), revoked_by = p_actor_user_id
     WHERE business_id = p_business_id AND member_id = m.id AND revoked_at IS NULL;
    GET DIAGNOSTICS v_changed = ROW_COUNT;
  END IF;
  IF v_changed > 0 THEN
    INSERT INTO public.delivery_job_events (business_id, kind, actor_user_id, actor_member_id, actor_role, actor_label)
    VALUES (p_business_id, CASE WHEN p_on THEN 'handover_grant' ELSE 'handover_revoke' END, p_actor_user_id, m.id, m.role, m.email);
  END IF;
  RETURN pg_catalog.jsonb_build_object('ok', true, 'on', p_on);
END;
$$;

-- F98: the shops this signed-in user may hand over for (owner, or member with a live grant and matching email).
CREATE OR REPLACE FUNCTION private.handover_shops(p_actor_user_id uuid)
RETURNS TABLE (business_id uuid, business_name text, role text)
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path = ''
AS $$
#variable_conflict use_column
BEGIN
  -- plpgsql so the body is not bound at create time (the CI auth stub has no email_confirmed_at; Supabase has).
  RETURN QUERY
  SELECT b.id, b.name::text, 'owner'::text FROM public.businesses b WHERE b.owner_id = p_actor_user_id AND p_actor_user_id IS NOT NULL
  UNION
  SELECT b.id, b.name::text, bm.role::text FROM public.business_members bm
    JOIN public.businesses b ON b.id = bm.business_id
    JOIN public.order_handover_grants g ON g.member_id = bm.id AND g.business_id = bm.business_id AND g.revoked_at IS NULL
    JOIN auth.users u ON u.id = bm.user_id
   WHERE bm.user_id = p_actor_user_id AND bm.status = 'active' AND u.email_confirmed_at IS NOT NULL
     AND u.email IS NOT NULL AND pg_catalog.lower(u.email) = pg_catalog.lower(bm.email);
END;
$$;

-- F98: the accepted jobs of one shop the actor may hand over (no customer data, no codes, no prices).
CREATE OR REPLACE FUNCTION private.handover_jobs(p_business_id uuid, p_actor_user_id uuid)
RETURNS TABLE (job_id uuid, reference_code text, rider_staff_id uuid, rider_name text, item_count bigint,
               ready_at timestamptz, version integer, pickup_locked boolean, tries_left integer)
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path = ''
AS $$
BEGIN
  IF private.dispatch_handover_actor(p_business_id, p_actor_user_id, false) IS NULL THEN RETURN; END IF;
  RETURN QUERY
  SELECT j.id, o.reference_code::text, j.rider_staff_id, j.rider_name,
         (SELECT COALESCE(pg_catalog.sum(oi.quantity), 0)::bigint FROM public.order_items oi WHERE oi.order_id = o.id),
         j.ready_at, j.version, s.pickup_locked_at IS NOT NULL, GREATEST(0, 5 - COALESCE(s.pickup_attempts, 0))
    FROM public.delivery_jobs j
    JOIN public.orders o ON o.id = j.order_id
    LEFT JOIN public.delivery_job_secrets s ON s.job_id = j.id
   WHERE j.business_id = p_business_id AND j.status = 'accepted'
   ORDER BY j.accepted_at;
END;
$$;

-- F7/F77/F79: the shop's delivery settings (owner only; switching on needs the plan).
CREATE OR REPLACE FUNCTION private.delivery_settings_set(p_business_id uuid, p_actor_user_id uuid, p_dispatch_enabled boolean,
  p_prep_minutes integer, p_lead_minutes integer, p_offer_mode text)
RETURNS jsonb
LANGUAGE plpgsql
VOLATILE
SECURITY DEFINER
SET search_path = ''
AS $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM public.businesses b WHERE b.id = p_business_id AND b.owner_id = p_actor_user_id) THEN
    RETURN '{"ok":false,"reason":"not_allowed"}'::jsonb;
  END IF;
  IF p_dispatch_enabled AND NOT private.dispatch_plan_ok(p_business_id) THEN RETURN '{"ok":false,"reason":"plan"}'::jsonb; END IF;
  IF p_prep_minutes IS NOT NULL AND NOT (p_prep_minutes = 0 OR p_prep_minutes BETWEEN 5 AND 240) THEN
    RETURN '{"ok":false,"reason":"invalid_prep"}'::jsonb;
  END IF;
  IF p_lead_minutes IS NULL OR p_lead_minutes NOT BETWEEN 0 AND 60 THEN RETURN '{"ok":false,"reason":"invalid_lead"}'::jsonb; END IF;
  IF p_offer_mode NOT IN ('all','sequential') THEN RETURN '{"ok":false,"reason":"invalid_mode"}'::jsonb; END IF;
  INSERT INTO public.delivery_settings (business_id, dispatch_enabled, prep_minutes, lead_minutes, offer_mode, updated_by, updated_at)
  VALUES (p_business_id, COALESCE(p_dispatch_enabled, false), p_prep_minutes, p_lead_minutes, p_offer_mode, p_actor_user_id, pg_catalog.now())
  ON CONFLICT (business_id) DO UPDATE
    SET dispatch_enabled = EXCLUDED.dispatch_enabled, prep_minutes = EXCLUDED.prep_minutes, lead_minutes = EXCLUDED.lead_minutes,
        offer_mode = EXCLUDED.offer_mode, updated_by = EXCLUDED.updated_by, updated_at = EXCLUDED.updated_at;
  RETURN '{"ok":true}'::jsonb;
END;
$$;

-- F48: ADD RIDER from WhatsApp. The owner is the auth user whose CONFIRMED sign-in phone is this number and who
-- owns the shop; the server passes the shops whose resolved channel is the inbound channel.
CREATE OR REPLACE FUNCTION private.rider_add_owner_shops(p_phone text, p_business_ids uuid[])
RETURNS jsonb
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
  v_owner uuid;
BEGIN
  IF p_phone IS NULL THEN RETURN NULL; END IF;
  SELECT u.id INTO v_owner FROM auth.users u
   WHERE u.phone_confirmed_at IS NOT NULL
     AND pg_catalog.regexp_replace(COALESCE(u.phone, ''), '[^0-9]', '', 'g') = p_phone
   LIMIT 1;
  IF v_owner IS NULL THEN RETURN NULL; END IF;
  RETURN pg_catalog.jsonb_build_object('owner_user_id', v_owner, 'shops',
           COALESCE((SELECT pg_catalog.jsonb_agg(pg_catalog.jsonb_build_object('id', b.id, 'name', b.name) ORDER BY b.name)
                       FROM public.businesses b
                      WHERE b.owner_id = v_owner AND b.id = ANY (COALESCE(p_business_ids, '{}'))
                        AND b.status = 'active' AND b.messaging_suspended IS NOT TRUE
                        AND private.dispatch_plan_ok(b.id)), '[]'::jsonb));
END;
$$;

-- F48 conversation state (never bot_sessions). Actions: start, pick, answer, cancel.
CREATE OR REPLACE FUNCTION private.rider_add_draft(p_owner_user_id uuid, p_channel_id uuid, p_action text, p_business_id uuid,
  p_text text, p_code_hash text, p_phone_hash text)
RETURNS jsonb
LANGUAGE plpgsql
VOLATILE
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
  d public.rider_add_drafts%ROWTYPE;
  v_text text := pg_catalog.btrim(COALESCE(p_text, ''));
  v_phone text;
  v_res jsonb;
BEGIN
  IF p_owner_user_id IS NULL OR p_channel_id IS NULL THEN RETURN '{"ok":false,"reply":"invalid"}'::jsonb; END IF;
  IF p_action = 'cancel' THEN
    DELETE FROM public.rider_add_drafts WHERE owner_user_id = p_owner_user_id AND channel_id = p_channel_id;
    RETURN '{"ok":true,"reply":"cancelled"}'::jsonb;
  END IF;
  IF p_action = 'start' THEN
    IF (SELECT pg_catalog.count(*) FROM public.rider_consents c WHERE c.actor_user_id = p_owner_user_id
          AND c.via = 'whatsapp_owner' AND c.action = 'invited' AND c.created_at > pg_catalog.now() - interval '24 hours') >= 10 THEN
      RETURN '{"ok":false,"reply":"owner_daily_limit"}'::jsonb;
    END IF;
    IF p_business_id IS NOT NULL AND NOT EXISTS (SELECT 1 FROM public.businesses b WHERE b.id = p_business_id AND b.owner_id = p_owner_user_id) THEN
      RETURN '{"ok":false,"reply":"invalid"}'::jsonb;
    END IF;
    INSERT INTO public.rider_add_drafts (owner_user_id, channel_id, business_id, step, expires_at)
    VALUES (p_owner_user_id, p_channel_id, p_business_id, CASE WHEN p_business_id IS NULL THEN 'pick_shop' ELSE 'name' END,
            pg_catalog.now() + interval '10 minutes')
    ON CONFLICT (owner_user_id, channel_id) DO UPDATE
      SET business_id = EXCLUDED.business_id, step = EXCLUDED.step, name = NULL, attempts = 0,
          expires_at = EXCLUDED.expires_at, updated_at = pg_catalog.now();
    RETURN pg_catalog.jsonb_build_object('ok', true, 'reply', CASE WHEN p_business_id IS NULL THEN 'pick_shop' ELSE 'ask_name' END);
  END IF;
  SELECT * INTO d FROM public.rider_add_drafts WHERE owner_user_id = p_owner_user_id AND channel_id = p_channel_id FOR UPDATE;
  IF NOT FOUND THEN RETURN '{"ok":false,"reply":"no_draft"}'::jsonb; END IF;
  IF d.expires_at <= pg_catalog.now() THEN
    DELETE FROM public.rider_add_drafts WHERE owner_user_id = p_owner_user_id AND channel_id = p_channel_id;
    RETURN '{"ok":false,"reply":"no_draft"}'::jsonb;
  END IF;
  IF p_action = 'pick' THEN
    IF d.step <> 'pick_shop' OR NOT EXISTS (SELECT 1 FROM public.businesses b WHERE b.id = p_business_id AND b.owner_id = p_owner_user_id) THEN
      RETURN '{"ok":false,"reply":"invalid"}'::jsonb;
    END IF;
    UPDATE public.rider_add_drafts SET business_id = p_business_id, step = 'name', expires_at = pg_catalog.now() + interval '10 minutes',
           updated_at = pg_catalog.now() WHERE owner_user_id = p_owner_user_id AND channel_id = p_channel_id;
    RETURN '{"ok":true,"reply":"ask_name"}'::jsonb;
  END IF;
  IF p_action <> 'answer' THEN RETURN '{"ok":false,"reply":"invalid"}'::jsonb; END IF;
  IF d.step = 'name' THEN
    IF pg_catalog.char_length(v_text) NOT BETWEEN 1 AND 60 THEN RETURN '{"ok":true,"reply":"ask_name"}'::jsonb; END IF;
    UPDATE public.rider_add_drafts SET name = v_text, step = 'phone', attempts = 0,
           expires_at = pg_catalog.now() + interval '10 minutes', updated_at = pg_catalog.now()
     WHERE owner_user_id = p_owner_user_id AND channel_id = p_channel_id;
    RETURN pg_catalog.jsonb_build_object('ok', true, 'reply', 'ask_phone', 'name', v_text);
  END IF;
  IF d.step <> 'phone' THEN RETURN '{"ok":false,"reply":"invalid"}'::jsonb; END IF;
  v_phone := pg_catalog.regexp_replace(v_text, '[^0-9]', '', 'g');
  IF v_phone !~ '^[1-9][0-9]{6,14}$' OR v_text ~ '[A-Za-z]' THEN
    IF d.attempts + 1 >= 3 THEN
      DELETE FROM public.rider_add_drafts WHERE owner_user_id = p_owner_user_id AND channel_id = p_channel_id;
      RETURN '{"ok":false,"reply":"cancelled"}'::jsonb;
    END IF;
    UPDATE public.rider_add_drafts SET attempts = attempts + 1, expires_at = pg_catalog.now() + interval '10 minutes',
           updated_at = pg_catalog.now() WHERE owner_user_id = p_owner_user_id AND channel_id = p_channel_id;
    RETURN '{"ok":true,"reply":"invalid_phone"}'::jsonb;
  END IF;
  v_res := private.rider_link_create(d.business_id, p_owner_user_id, d.name, v_phone, 'whatsapp_owner', p_code_hash, p_phone_hash);
  DELETE FROM public.rider_add_drafts WHERE owner_user_id = p_owner_user_id AND channel_id = p_channel_id;
  RETURN v_res || pg_catalog.jsonb_build_object('reply', CASE WHEN (v_res ->> 'ok')::boolean THEN 'added' ELSE v_res ->> 'reason' END,
    'name', d.name, 'phone', v_phone, 'business_id', d.business_id);
END;
$$;

-- F53/S23: rider web sign-in by reverse code with a Yes tap. Hashes are made by the server.
CREATE OR REPLACE FUNCTION private.rider_web_login_start(p_phone text, p_code_hash text, p_phrase text, p_browser_hash text, p_ip_hash text)
RETURNS jsonb
LANGUAGE plpgsql
VOLATILE
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
  v_id uuid;
BEGIN
  IF p_phone IS NULL OR p_phone !~ '^[1-9][0-9]{6,14}$' THEN RETURN '{"ok":false,"reason":"invalid_phone"}'::jsonb; END IF;
  IF p_code_hash IS NULL OR p_browser_hash IS NULL OR p_ip_hash IS NULL OR p_phrase IS NULL THEN
    RETURN '{"ok":false,"reason":"invalid"}'::jsonb;
  END IF;
  IF (SELECT pg_catalog.count(*) FROM public.rider_web_logins l WHERE l.rider_phone = p_phone
        AND l.created_at > pg_catalog.now() - interval '1 hour') >= 5
     OR (SELECT pg_catalog.count(*) FROM public.rider_web_logins l WHERE l.ip_hash = p_ip_hash
        AND l.created_at > pg_catalog.now() - interval '1 hour') >= 20 THEN
    RETURN '{"ok":false,"reason":"too_many"}'::jsonb;
  END IF;
  INSERT INTO public.rider_web_logins (rider_phone, code_hash, phrase, browser_hash, ip_hash, expires_at)
  VALUES (p_phone, p_code_hash, p_phrase, p_browser_hash, p_ip_hash, pg_catalog.now() + interval '10 minutes')
  RETURNING id INTO v_id;
  RETURN pg_catalog.jsonb_build_object('ok', true, 'login_id', v_id);
END;
$$;

-- "RIDER LOGIN <code>" arrived on a Waaiio shared number from p_phone: only creates the Yes/No prompt.
CREATE OR REPLACE FUNCTION private.rider_web_login_prompt(p_phone text, p_code_hash text)
RETURNS jsonb
LANGUAGE plpgsql
VOLATILE
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
  l public.rider_web_logins%ROWTYPE;
BEGIN
  SELECT * INTO l FROM public.rider_web_logins
   WHERE code_hash = p_code_hash AND consumed_at IS NULL FOR UPDATE;
  IF NOT FOUND OR l.rider_phone <> p_phone OR l.expires_at <= pg_catalog.now() OR l.confirmed_at IS NOT NULL
     OR l.cancelled_at IS NOT NULL THEN
    RETURN '{"ok":false,"reply":"login_expired"}'::jsonb;
  END IF;
  UPDATE public.rider_web_logins SET prompted_at = pg_catalog.now() WHERE id = l.id;
  RETURN pg_catalog.jsonb_build_object('ok', true, 'reply', 'login_prompt', 'login_id', l.id, 'phrase', l.phrase);
END;
$$;

CREATE OR REPLACE FUNCTION private.rider_web_login_prompt_sent(p_login_id uuid, p_meta_message_id text)
RETURNS void
LANGUAGE sql
VOLATILE
SECURITY DEFINER
SET search_path = ''
AS $$
  UPDATE public.rider_web_logins SET prompt_message_id = p_meta_message_id
   WHERE id = p_login_id AND prompt_message_id IS NULL AND consumed_at IS NULL;
$$;

-- Yes / No tap on the S-W54 prompt: must come from the same number and answer that very prompt (context.id).
CREATE OR REPLACE FUNCTION private.rider_web_login_answer(p_phone text, p_context_message_id text, p_yes boolean)
RETURNS jsonb
LANGUAGE plpgsql
VOLATILE
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
  l public.rider_web_logins%ROWTYPE;
BEGIN
  IF p_context_message_id IS NULL THEN RETURN '{"ok":false,"reply":"login_expired"}'::jsonb; END IF;
  SELECT * INTO l FROM public.rider_web_logins WHERE prompt_message_id = p_context_message_id FOR UPDATE;
  IF NOT FOUND OR l.rider_phone <> p_phone OR l.expires_at <= pg_catalog.now() OR l.consumed_at IS NOT NULL
     OR l.confirmed_at IS NOT NULL OR l.cancelled_at IS NOT NULL THEN
    RETURN '{"ok":false,"reply":"login_expired"}'::jsonb;
  END IF;
  IF p_yes THEN
    UPDATE public.rider_web_logins SET confirmed_at = pg_catalog.now() WHERE id = l.id;
    RETURN '{"ok":true,"reply":"login_confirmed"}'::jsonb;
  END IF;
  UPDATE public.rider_web_logins SET cancelled_at = pg_catalog.now() WHERE id = l.id;
  RETURN '{"ok":true,"reply":"login_cancelled"}'::jsonb;
END;
$$;

-- The page polls; once confirmed, the same browser gets a 12-hour session (one use). The response for a
-- number that is not a rider is the same "waiting" until confirmation, then "no_links".
CREATE OR REPLACE FUNCTION private.rider_web_login_finish(p_login_id uuid, p_browser_hash text, p_token_hash text)
RETURNS jsonb
LANGUAGE plpgsql
VOLATILE
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
  l public.rider_web_logins%ROWTYPE;
  v_rider uuid;
  v_session uuid;
BEGIN
  SELECT * INTO l FROM public.rider_web_logins WHERE id = p_login_id FOR UPDATE;
  IF NOT FOUND OR l.browser_hash <> p_browser_hash THEN RETURN '{"ok":false,"state":"expired"}'::jsonb; END IF;
  IF l.consumed_at IS NOT NULL THEN RETURN '{"ok":false,"state":"expired"}'::jsonb; END IF;
  IF l.cancelled_at IS NOT NULL THEN RETURN '{"ok":false,"state":"cancelled"}'::jsonb; END IF;
  IF l.expires_at <= pg_catalog.now() THEN RETURN '{"ok":false,"state":"expired"}'::jsonb; END IF;
  IF l.confirmed_at IS NULL THEN RETURN '{"ok":false,"state":"waiting"}'::jsonb; END IF;
  UPDATE public.rider_web_logins SET consumed_at = pg_catalog.now() WHERE id = l.id;
  SELECT r.id INTO v_rider FROM public.riders r WHERE r.phone = l.rider_phone
     AND EXISTS (SELECT 1 FROM public.business_staff bs WHERE bs.rider_id = r.id AND bs.is_rider
                   AND bs.rider_status IN ('invited','active','paused'));
  IF v_rider IS NULL OR EXISTS (SELECT 1 FROM public.customer_suspensions cs WHERE cs.phone = l.rider_phone) THEN
    RETURN '{"ok":false,"state":"no_links"}'::jsonb;
  END IF;
  IF p_token_hash IS NULL OR pg_catalog.length(p_token_hash) < 32 THEN RETURN '{"ok":false,"state":"expired"}'::jsonb; END IF;
  INSERT INTO public.rider_web_sessions (rider_id, rider_phone, token_hash, expires_at)
  VALUES (v_rider, l.rider_phone, p_token_hash, pg_catalog.now() + interval '12 hours')
  RETURNING id INTO v_session;
  PERFORM private.dispatch_outbox_add(NULL, NULL, NULL, 'rider_web_signed_in', l.rider_phone, v_session::text);
  RETURN pg_catalog.jsonb_build_object('ok', true, 'state', 'signed_in', 'session_id', v_session);
END;
$$;

-- F57: a session is valid while not revoked, not past 12 h, the number not suspended, and it still has an
-- Invited or Active (or Paused) link somewhere.
CREATE OR REPLACE FUNCTION private.rider_web_session_get(p_token_hash text)
RETURNS jsonb
LANGUAGE plpgsql
VOLATILE
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
  s public.rider_web_sessions%ROWTYPE;
BEGIN
  SELECT * INTO s FROM public.rider_web_sessions WHERE token_hash = p_token_hash;
  IF NOT FOUND OR s.revoked_at IS NOT NULL OR s.expires_at <= pg_catalog.now() THEN RETURN NULL; END IF;
  IF EXISTS (SELECT 1 FROM public.customer_suspensions cs WHERE cs.phone = s.rider_phone)
     OR NOT EXISTS (SELECT 1 FROM public.business_staff bs WHERE bs.rider_id = s.rider_id AND bs.is_rider
                      AND bs.rider_status IN ('invited','active','paused')) THEN
    UPDATE public.rider_web_sessions SET revoked_at = pg_catalog.now() WHERE id = s.id;
    RETURN NULL;
  END IF;
  UPDATE public.rider_web_sessions SET last_seen_at = pg_catalog.now() WHERE id = s.id;
  RETURN pg_catalog.jsonb_build_object('session_id', s.id, 'rider_id', s.rider_id, 'rider_phone', s.rider_phone,
    'expires_at', s.expires_at);
END;
$$;

CREATE OR REPLACE FUNCTION private.rider_web_sessions_revoke(p_phone text, p_session_id uuid)
RETURNS integer
LANGUAGE sql
VOLATILE
SECURITY DEFINER
SET search_path = ''
AS $$
  WITH r AS (UPDATE public.rider_web_sessions SET revoked_at = pg_catalog.now()
              WHERE revoked_at IS NULL AND rider_phone = p_phone AND (p_session_id IS NULL OR id = p_session_id) RETURNING 1)
  SELECT pg_catalog.count(*)::integer FROM r;
$$;

-- §9 ─────────────────────────────────────────────────────────────────────────────────────────────────────────
-- svc_ wrappers: SECURITY INVOKER, search_path public, pg_temp (M571/M595 pattern); EXECUTE service_role only.
DO $$
DECLARE
  w record;
BEGIN
  FOR w IN SELECT * FROM (VALUES
    ('dispatch_reconcile',            'p_order_id uuid',                                                  'p_order_id',                                         'text'),
    ('dispatch_rider_action',         'p_offer_token uuid, p_phone text, p_channel_id uuid, p_web_session_id uuid, p_action text, p_context_message_id text',
                                      'p_offer_token, p_phone, p_channel_id, p_web_session_id, p_action, p_context_message_id', 'jsonb'),
    ('dispatch_delivery_code',        'p_phone text, p_channel_id uuid, p_web_session_id uuid, p_code text', 'p_phone, p_channel_id, p_web_session_id, p_code', 'jsonb'),
    ('dispatch_hand_over',            'p_job_id uuid, p_business_id uuid, p_actor_user_id uuid, p_shown_rider_staff_id uuid, p_version integer, p_code text',
                                      'p_job_id, p_business_id, p_actor_user_id, p_shown_rider_staff_id, p_version, p_code', 'jsonb'),
    ('dispatch_shop_action',          'p_job_id uuid, p_order_id uuid, p_business_id uuid, p_actor_user_id uuid, p_action text, p_staff_id uuid, p_minutes integer, p_channel_id uuid',
                                      'p_job_id, p_order_id, p_business_id, p_actor_user_id, p_action, p_staff_id, p_minutes, p_channel_id', 'jsonb'),
    ('dispatch_withdraw_other_offers','p_rider_id uuid',                                                  'p_rider_id',                                         'integer'),
    ('dispatch_tick_job',             'p_job_id uuid',                                                    'p_job_id',                                           'text'),
    ('dispatch_tick_shifts',          '',                                                                 '',                                                   'integer'),
    ('dispatch_outbox_complete',      'p_id bigint, p_error text',                                        'p_id, p_error',                                      'void'),
    ('dispatch_record_send',          'p_kind text, p_job_id uuid, p_offer_id uuid, p_recipient text, p_meta_message_id text, p_failed boolean',
                                      'p_kind, p_job_id, p_offer_id, p_recipient, p_meta_message_id, p_failed', 'void'),
    ('dispatch_render_context',       'p_outbox_id bigint',                                               'p_outbox_id',                                        'jsonb'),
    ('dispatch_shop_state',           'p_business_id uuid',                                               'p_business_id',                                      'text'),
    ('dispatch_plan_ok',              'p_business_id uuid',                                               'p_business_id',                                      'boolean'),
    ('rider_link_create',             'p_business_id uuid, p_actor_user_id uuid, p_name text, p_phone text, p_via text, p_code_hash text, p_phone_hash text',
                                      'p_business_id, p_actor_user_id, p_name, p_phone, p_via, p_code_hash, p_phone_hash', 'jsonb'),
    ('rider_reinvite',                'p_business_id uuid, p_actor_user_id uuid, p_staff_id uuid, p_code_hash text, p_phone_hash text',
                                      'p_business_id, p_actor_user_id, p_staff_id, p_code_hash, p_phone_hash', 'jsonb'),
    ('rider_link_code',               'p_business_id uuid, p_actor_user_id uuid, p_staff_id uuid, p_code_hash text',
                                      'p_business_id, p_actor_user_id, p_staff_id, p_code_hash', 'jsonb'),
    ('rider_link_set',                'p_business_id uuid, p_actor_user_id uuid, p_staff_id uuid, p_action text, p_phone_hash text',
                                      'p_business_id, p_actor_user_id, p_staff_id, p_action, p_phone_hash', 'jsonb'),
    ('rider_invite_respond',          'p_invite_id uuid, p_code_hash text, p_phone text, p_channel_id uuid, p_context_message_id text, p_web_session_id uuid, p_action text, p_phone_hash text',
                                      'p_invite_id, p_code_hash, p_phone, p_channel_id, p_context_message_id, p_web_session_id, p_action, p_phone_hash', 'jsonb'),
    ('rider_leave',                   'p_phone text, p_business_id uuid, p_via text, p_phone_hash text, p_channel_id uuid',
                                      'p_phone, p_business_id, p_via, p_phone_hash, p_channel_id', 'jsonb'),
    ('rider_clock_in',                'p_phone text, p_channel_id uuid, p_business_ids uuid[]',           'p_phone, p_channel_id, p_business_ids',              'jsonb'),
    ('rider_clock_out',               'p_phone text, p_channel_id uuid, p_business_id uuid',              'p_phone, p_channel_id, p_business_id',               'jsonb'),
    ('rider_touch',                   'p_phone text, p_channel_id uuid',                                  'p_phone, p_channel_id',                              'integer'),
    ('handover_grant_set',            'p_business_id uuid, p_actor_user_id uuid, p_member_id uuid, p_on boolean',
                                      'p_business_id, p_actor_user_id, p_member_id, p_on', 'jsonb'),
    ('delivery_settings_set',         'p_business_id uuid, p_actor_user_id uuid, p_dispatch_enabled boolean, p_prep_minutes integer, p_lead_minutes integer, p_offer_mode text',
                                      'p_business_id, p_actor_user_id, p_dispatch_enabled, p_prep_minutes, p_lead_minutes, p_offer_mode', 'jsonb'),
    ('rider_add_owner_shops',         'p_phone text, p_business_ids uuid[]',                              'p_phone, p_business_ids',                            'jsonb'),
    ('rider_add_draft',               'p_owner_user_id uuid, p_channel_id uuid, p_action text, p_business_id uuid, p_text text, p_code_hash text, p_phone_hash text',
                                      'p_owner_user_id, p_channel_id, p_action, p_business_id, p_text, p_code_hash, p_phone_hash', 'jsonb'),
    ('rider_web_login_start',         'p_phone text, p_code_hash text, p_phrase text, p_browser_hash text, p_ip_hash text',
                                      'p_phone, p_code_hash, p_phrase, p_browser_hash, p_ip_hash', 'jsonb'),
    ('rider_web_login_prompt',        'p_phone text, p_code_hash text',                                   'p_phone, p_code_hash',                               'jsonb'),
    ('rider_web_login_prompt_sent',   'p_login_id uuid, p_meta_message_id text',                          'p_login_id, p_meta_message_id',                      'void'),
    ('rider_web_login_answer',        'p_phone text, p_context_message_id text, p_yes boolean',           'p_phone, p_context_message_id, p_yes',               'jsonb'),
    ('rider_web_login_finish',        'p_login_id uuid, p_browser_hash text, p_token_hash text',          'p_login_id, p_browser_hash, p_token_hash',           'jsonb'),
    ('rider_web_session_get',         'p_token_hash text',                                                'p_token_hash',                                       'jsonb'),
    ('rider_web_sessions_revoke',     'p_phone text, p_session_id uuid',                                  'p_phone, p_session_id',                              'integer'),
    ('rider_invite_sent',             'p_invite_id uuid, p_meta_message_id text, p_failed boolean',       'p_invite_id, p_meta_message_id, p_failed',           'void')
  ) AS v(fname, args, names, rtype) LOOP
    EXECUTE format('CREATE OR REPLACE FUNCTION public.%I(%s) RETURNS %s LANGUAGE sql VOLATILE SECURITY INVOKER '
                   'SET search_path TO ''public'', ''pg_temp'' AS $w$ SELECT private.%I(%s) $w$',
                   'svc_' || w.fname, w.args, w.rtype, w.fname, w.names);
    EXECUTE format('REVOKE ALL ON FUNCTION public.%I(%s) FROM PUBLIC, anon, authenticated', 'svc_' || w.fname, w.args);
    EXECUTE format('GRANT EXECUTE ON FUNCTION public.%I(%s) TO service_role', 'svc_' || w.fname, w.args);
  END LOOP;
END $$;

-- Set-returning wrappers.
CREATE OR REPLACE FUNCTION public.svc_dispatch_due_jobs(p_limit integer)
RETURNS SETOF uuid LANGUAGE sql STABLE SECURITY INVOKER SET search_path TO 'public', 'pg_temp'
AS $$ SELECT * FROM private.dispatch_due_jobs(p_limit) $$;
CREATE OR REPLACE FUNCTION public.svc_dispatch_outbox_claim(p_limit integer, p_lease_seconds integer)
RETURNS SETOF public.delivery_outbox LANGUAGE sql VOLATILE SECURITY INVOKER SET search_path TO 'public', 'pg_temp'
AS $$ SELECT * FROM private.dispatch_outbox_claim(p_limit, p_lease_seconds) $$;
CREATE OR REPLACE FUNCTION public.svc_handover_shops(p_actor_user_id uuid)
RETURNS TABLE (business_id uuid, business_name text, role text) LANGUAGE sql STABLE SECURITY INVOKER SET search_path TO 'public', 'pg_temp'
AS $$ SELECT * FROM private.handover_shops(p_actor_user_id) $$;
CREATE OR REPLACE FUNCTION public.svc_handover_jobs(p_business_id uuid, p_actor_user_id uuid)
RETURNS TABLE (job_id uuid, reference_code text, rider_staff_id uuid, rider_name text, item_count bigint,
               ready_at timestamptz, version integer, pickup_locked boolean, tries_left integer)
LANGUAGE sql STABLE SECURITY INVOKER SET search_path TO 'public', 'pg_temp'
AS $$ SELECT * FROM private.handover_jobs(p_business_id, p_actor_user_id) $$;
REVOKE ALL ON FUNCTION public.svc_dispatch_due_jobs(integer), public.svc_dispatch_outbox_claim(integer, integer),
  public.svc_handover_shops(uuid), public.svc_handover_jobs(uuid, uuid) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.svc_dispatch_due_jobs(integer), public.svc_dispatch_outbox_claim(integer, integer),
  public.svc_handover_shops(uuid), public.svc_handover_jobs(uuid, uuid) TO service_role;

-- Private functions: no EXECUTE for PUBLIC, anon or authenticated; service_role may call them (through svc_).
-- Trigger functions get no EXECUTE grant at all.
DO $$
DECLARE
  f record;
BEGIN
  FOR f IN SELECT p.oid::regprocedure AS sig, p.prorettype = 'trigger'::regtype AS is_trigger
             FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace
            WHERE n.nspname = 'private'
              AND (p.proname LIKE 'dispatch\_%' OR p.proname LIKE 'rider\_%' OR p.proname LIKE 'handover\_%'
                   OR p.proname IN ('delivery_settings_set','orders_dispatch_watch','business_staff_rider_guard',
                                    'business_staff_rider_hook','business_members_handover_revoke')) LOOP
    EXECUTE format('REVOKE ALL ON FUNCTION %s FROM PUBLIC, anon, authenticated', f.sig);
    IF f.is_trigger THEN
      EXECUTE format('REVOKE ALL ON FUNCTION %s FROM service_role', f.sig);
    ELSE
      EXECUTE format('GRANT EXECUTE ON FUNCTION %s TO service_role', f.sig);
    END IF;
  END LOOP;
END $$;

-- Self-check (raises, undoing the file, if anything is off).
DO $$
DECLARE
  v_bad text;
BEGIN
  SELECT string_agg(c.relname, ', ') INTO v_bad FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
   WHERE n.nspname = 'public' AND c.relkind = 'r' AND NOT c.relrowsecurity
     AND c.relname IN ('riders','delivery_settings','rider_shifts','delivery_jobs','delivery_offers','delivery_job_secrets',
       'delivery_message_refs','delivery_outbox','delivery_job_events','order_handover_grants','rider_consents','rider_invites',
       'rider_add_drafts','rider_web_logins','rider_web_sessions');
  IF v_bad IS NOT NULL THEN RAISE EXCEPTION 'M599: RLS off on %', v_bad; END IF;
  SELECT string_agg(t.table_name || ':' || t.grantee || ':' || t.privilege_type, ', ') INTO v_bad
    FROM information_schema.role_table_grants t
   WHERE t.table_schema = 'public' AND t.grantee IN ('anon','authenticated','PUBLIC')
     AND t.table_name IN ('riders','delivery_settings','rider_shifts','delivery_jobs','delivery_offers','delivery_job_secrets',
       'delivery_message_refs','delivery_outbox','delivery_job_events','order_handover_grants','rider_consents','rider_invites',
       'rider_add_drafts','rider_web_logins','rider_web_sessions')
     AND NOT (t.grantee = 'authenticated' AND t.privilege_type = 'SELECT'
              AND t.table_name IN ('delivery_settings','rider_shifts','delivery_jobs','delivery_offers','delivery_job_events'));
  IF v_bad IS NOT NULL THEN RAISE EXCEPTION 'M599: client grants found: %', v_bad; END IF;
  SELECT string_agg(p.oid::regprocedure::text, ', ') INTO v_bad FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace
   WHERE n.nspname = 'private' AND (p.proname LIKE 'dispatch\_%' OR p.proname LIKE 'rider\_%' OR p.proname LIKE 'handover\_%')
     AND p.prorettype <> 'trigger'::regtype
     AND (NOT p.prosecdef OR NOT (p.proconfig @> ARRAY[CASE WHEN p.proname = 'dispatch_new_code'
                                                         THEN 'search_path=pg_catalog, extensions' ELSE 'search_path=""' END]));
  IF v_bad IS NOT NULL THEN RAISE EXCEPTION 'M599: private function not definer with empty search_path: %', v_bad; END IF;
  SELECT string_agg(p.oid::regprocedure::text, ', ') INTO v_bad FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace
   WHERE ((n.nspname = 'private' AND (p.proname LIKE 'dispatch\_%' OR p.proname LIKE 'rider\_%' OR p.proname LIKE 'handover\_%'))
       OR (n.nspname = 'public' AND (p.proname LIKE 'svc\_dispatch\_%' OR p.proname LIKE 'svc\_rider\_%'
                                     OR p.proname LIKE 'svc\_handover\_%' OR p.proname = 'svc_delivery_settings_set')))
     AND (has_function_privilege('anon', p.oid, 'EXECUTE') OR has_function_privilege('authenticated', p.oid, 'EXECUTE'));
  IF v_bad IS NOT NULL THEN RAISE EXCEPTION 'M599: client EXECUTE on %', v_bad; END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_trigger WHERE tgname = 'orders_dispatch_watch' AND tgrelid = 'public.orders'::regclass) THEN
    RAISE EXCEPTION 'M599: orders trigger missing';
  END IF;
END $$;

COMMIT;
