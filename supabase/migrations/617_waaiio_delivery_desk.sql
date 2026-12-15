-- M617: Waaiio Delivery PR-5a — the job lifecycle and the dispatch desk (switched off).
-- Requirements waaiio-delivery r3.1 §10b PR-5 (private Owner work folder), first half (coordinator split, 2026-12-14):
-- WD-F25, F25a, F25b, F26 (desk part: no pool offers, that is PR-7), F29, F29a, F29b, F30, F31, F32, F33–F36k (shop
-- compensation for damaged / lost goods waits for the Owner, see §6), F38–F42, F53; AT-20, 20b, 20c, 20d, 20i, 21,
-- 21b, 21c, 22, 25, 28. Desk WhatsApp alerts, stop conditions, the daily reconciliation and the Owner report are PR-5b.
--
-- Everything stays OFF: a Waaiio Delivery job only exists for an order paid with a Waaiio Delivery part (M609), and no
-- such payment exists unless the platform switch `waaiio_delivery_enabled` is on. Turning the switch off stops new pool
-- work (private.wdj_on: no release, desk offer, rider Accept, "confirmed by phone" or courier booking); jobs that already
-- exist finish, with their refunds and rider earnings (default awaiting the Owner's decision, coordinator 2026-12-14).
--
-- §1  delivery_jobs takes `source = 'pool_order'` and the status `courier_booked` (CHECKs restated, DB-002); the
--     one-live-job-per-order index counts `courier_booked` too. The delivery-fee refund table takes automatic refunds
--     (NR7: delivery part only, at most one per order, capped at the fee) and the step-up list one desk action.
-- §2  New tables, deny-all RLS, service_role SELECT only, written by the functions below only:
--     waaiio_delivery_jobs (the Waaiio side of a pool job: timers, desk assignment, outcome), waaiio_delivery_job_events
--     (append-only timeline), waaiio_delivery_desk_tasks (what a person must do), waaiio_delivery_couriers (outside
--     courier, receipt required), waaiio_delivery_holds (two-person rule), waaiio_delivery_claims (damaged / lost goods).
-- §3  One state machine (WD-F29b): private.wdj_apply runs every transition of a pool job under step 1's lock order
--     (order → job → offers), after first applying the job's due timers (lazy, same rules as the per-minute timer).
-- §4  Step 1 (shops' own riders, M599/M613) is unchanged for shop jobs: dispatch_reconcile, dispatch_shop_action,
--     dispatch_rider_action and dispatch_hand_over are renamed to *_s1 (body, owner and grants kept byte for byte) and
--     a thin wrapper under the old name sends a Waaiio Delivery order or pool job to the wdj_ functions and everything
--     else to *_s1. dispatch_due_jobs and dispatch_outbox_claim no longer return pool jobs / pool rows.
-- §5  Orders guard (W-D24): while a pool job is live, the shop cannot set the order to shipped or delivered, nor
--     cancel it after pickup. Waaiio Delivery's own order writes (dispatch_mark_own_write) pass.
--
-- DB-001/DB-002/DB-006: definers in private with search_path ''; helpers INVOKER with no app-role EXECUTE; service_role
-- reaches the definers only through public.svc_wdj_* wrappers (SECURITY INVOKER). No extension call. DB-003: RLS on.
-- ROLLBACK: docs/ops/617-waaiio-delivery-desk-rollback.sql, as a reviewed migration. Revert the app first.
BEGIN;

-- Drift pins: the objects M617 renames or restates must be exactly the earlier text (or already M617's), so a re-run
-- changes nothing and a changed install is refused, not overwritten.
DO $m617_pins$
DECLARE r record; v_def text;
BEGIN
  FOR r IN SELECT * FROM (VALUES
      ('dispatch_reconcile', 'fc7b84eee7f5dd01df059e8a8337b8b6'),
      ('dispatch_shop_action', 'f78a66571a50193e85d4be6bfd91556e'),
      ('dispatch_rider_action', '5b1f13b5a1189204577f9a98680e5bf8'),
      ('dispatch_hand_over', '1fe388eec4ac2d52f2acb59d2a2feb9c')) AS v(fname, src_md5) LOOP
    IF EXISTS (SELECT 1 FROM pg_proc p WHERE p.pronamespace = 'private'::regnamespace AND p.proname = r.fname || '_s1') THEN
      IF NOT EXISTS (SELECT 1 FROM pg_proc p WHERE p.pronamespace = 'private'::regnamespace AND p.proname = r.fname || '_s1'
                       AND md5(p.prosrc) = r.src_md5) THEN
        RAISE EXCEPTION 'M617: private.%_s1 drift', r.fname;
      END IF;
    ELSIF NOT EXISTS (SELECT 1 FROM pg_proc p WHERE p.pronamespace = 'private'::regnamespace AND p.proname = r.fname
                        AND md5(p.prosrc) = r.src_md5) THEN
      RAISE EXCEPTION 'M617: private.% drift (expected the M599/M613 body)', r.fname;
    END IF;
  END LOOP;
  -- Restated in place: the earlier body (M599 / M609) or M617's own.
  FOR r IN SELECT * FROM (VALUES
      ('dispatch_due_jobs', '5f66913abeca1ffd1167f0ce0766deee', '02b702b2fb6de348e3892f1dd76cf5db'),
      ('dispatch_outbox_claim', '304a85e45732454a997ccd339f7bf19a', 'e761e3829e2dbc974bfee100deb8eb13'),
      ('wdm_delivery_refund_guard', '124513aba0a59bd29b31ae0b78f5594f', 'b95c42c16270575b35bb9b0c8afa017e')) AS v(fname, old_md5, new_md5) LOOP
    IF NOT EXISTS (SELECT 1 FROM pg_proc p WHERE p.pronamespace = 'private'::regnamespace AND p.proname = r.fname
                     AND md5(p.prosrc) IN (r.old_md5, r.new_md5)) THEN
      RAISE EXCEPTION 'M617: private.% drift', r.fname;
    END IF;
  END LOOP;
  SELECT md5(pg_get_constraintdef(c.oid)) INTO v_def FROM pg_constraint c
   WHERE c.conrelid = 'public.admin_step_up_authorizations'::regclass AND c.conname = 'admin_step_up_authorizations_action_type_check';
  IF v_def IS NULL OR v_def NOT IN ('f14a4d46d105c51f58c327b8cf7e3258', '4a22167fdc9253ddc992485788daed08') THEN
    RAISE EXCEPTION 'M617: admin_step_up_authorizations_action_type_check drift (expected the M609 list or M617''s)';
  END IF;
END $m617_pins$;

-- ════════════════════════════════════════════════════════════════════════════
-- §1. Restated CHECKs and indexes
-- ════════════════════════════════════════════════════════════════════════════
ALTER TABLE public.delivery_jobs DROP CONSTRAINT IF EXISTS delivery_jobs_source_check;
ALTER TABLE public.delivery_jobs ADD CONSTRAINT delivery_jobs_source_check CHECK (source IN ('shop_order', 'pool_order'));
ALTER TABLE public.delivery_jobs DROP CONSTRAINT IF EXISTS delivery_jobs_status_check;
ALTER TABLE public.delivery_jobs ADD CONSTRAINT delivery_jobs_status_check CHECK (status IN ('scheduled', 'searching',
  'offered', 'accepted', 'courier_booked', 'picked_up', 'awaiting_code', 'delivered', 'no_rider', 'manual', 'cancelled'));
ALTER TABLE public.delivery_jobs DROP CONSTRAINT IF EXISTS delivery_jobs_close_reason_check;
ALTER TABLE public.delivery_jobs ADD CONSTRAINT delivery_jobs_close_reason_check CHECK (close_reason IS NULL OR close_reason IN (
  'delivered', 'shop_delivered', 'shop_stopped', 'order_cancelled', 'order_status', 'proof_gone', 'shop_unavailable',
  'replaced', 'waaiio_outcome'));
-- A courier-booked job is live: one live job per order still holds.
DROP INDEX IF EXISTS public.delivery_jobs_one_live_per_order;
CREATE UNIQUE INDEX IF NOT EXISTS delivery_jobs_one_live_per_order ON public.delivery_jobs (order_id)
  WHERE status IN ('scheduled', 'searching', 'offered', 'accepted', 'courier_booked', 'picked_up', 'awaiting_code');
CREATE INDEX IF NOT EXISTS delivery_jobs_pool_live ON public.delivery_jobs (status)
  WHERE source = 'pool_order' AND status IN ('scheduled', 'searching', 'offered', 'accepted', 'courier_booked',
                                             'picked_up', 'awaiting_code', 'no_rider');

-- NR7 automatic delivery-fee refunds: no admin and no step-up; at most one per order; tied to the job.
ALTER TABLE public.waaiio_delivery_refunds ADD COLUMN IF NOT EXISTS origin text NOT NULL DEFAULT 'desk';
ALTER TABLE public.waaiio_delivery_refunds ADD COLUMN IF NOT EXISTS job_id uuid REFERENCES public.delivery_jobs(id) ON DELETE RESTRICT;
ALTER TABLE public.waaiio_delivery_refunds ALTER COLUMN initiated_by DROP NOT NULL;
ALTER TABLE public.waaiio_delivery_refunds ALTER COLUMN step_up_id DROP NOT NULL;
ALTER TABLE public.waaiio_delivery_refunds DROP CONSTRAINT IF EXISTS waaiio_delivery_refunds_origin_check;
ALTER TABLE public.waaiio_delivery_refunds ADD CONSTRAINT waaiio_delivery_refunds_origin_check CHECK (
  (origin = 'desk' AND initiated_by IS NOT NULL AND step_up_id IS NOT NULL)
  OR (origin = 'automatic' AND initiated_by IS NULL AND step_up_id IS NULL AND job_id IS NOT NULL));
CREATE UNIQUE INDEX IF NOT EXISTS waaiio_delivery_refunds_one_automatic ON public.waaiio_delivery_refunds (order_id)
  WHERE origin = 'automatic';
COMMENT ON COLUMN public.waaiio_delivery_refunds.origin IS
  'M617 NR7: desk (an admin with step-up) or automatic (the job state machine; delivery part only, at most one per order).';

-- The M609 guard, restated: origin and job_id never change either.
CREATE OR REPLACE FUNCTION private.wdm_delivery_refund_guard() RETURNS trigger
LANGUAGE plpgsql SECURITY INVOKER SET search_path = '' AS $$
BEGIN
  IF TG_OP = 'DELETE' THEN
    RAISE EXCEPTION 'Waaiio Delivery refunds are never deleted' USING ERRCODE = '42501';
  END IF;
  IF (NEW.id, NEW.request_key, NEW.payment_id, NEW.order_id, NEW.business_id, NEW.currency, NEW.gateway, NEW.amount,
      NEW.reason, NEW.initiated_by, NEW.step_up_id, NEW.created_at, NEW.origin, NEW.job_id)
     IS DISTINCT FROM
     (OLD.id, OLD.request_key, OLD.payment_id, OLD.order_id, OLD.business_id, OLD.currency, OLD.gateway, OLD.amount,
      OLD.reason, OLD.initiated_by, OLD.step_up_id, OLD.created_at, OLD.origin, OLD.job_id)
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
$$;

-- Step-up action type: the M609 list plus 'delivery_desk_action' (desk actions that move money or bypass a proof).
ALTER TABLE public.admin_step_up_authorizations
  DROP CONSTRAINT IF EXISTS admin_step_up_authorizations_action_type_check;
ALTER TABLE public.admin_step_up_authorizations
  ADD CONSTRAINT admin_step_up_authorizations_action_type_check
  CHECK (action_type IN (
    'payout_approve','payout_reject','payout_generate',
    'payout_confirm_settlement','payout_force_settle',
    'provider_config','team_grant','team_revoke','impersonate','refund',
    'reseller_payout_approve','reseller_payout_reject',
    'reseller_payout_mark_paid','reseller_payout_generate',
    'commercial_config','messaging_config','messaging_suspension',
    'business_status','channel_change_execute',
    'passkey_approve','passkey_remove',
    'customer_suspension',
    'admin_broadcast',
    'subscription_admin_action',
    'signin_pause_clear','mfa_factor_remove','two_step_rollout',
    'payout_record_sent','payout_cancel_unsent','refund_record_outside','refund_outside_close',
    'refund_debt_approve','payout_release_withheld','debt_writeoff_prepare','debt_writeoff_approve',
    'refund_request_decide','reply_topup','reply_rate_set','reply_rate_remove',
    'delivery_tariff_create','delivery_setting_change',
    'delivery_rider_bank_approve','delivery_rider_adjust','delivery_rider_approve',
    'delivery_refund','delivery_desk_action'));

-- ════════════════════════════════════════════════════════════════════════════
-- §2. Tables
-- ════════════════════════════════════════════════════════════════════════════
CREATE TABLE IF NOT EXISTS public.waaiio_delivery_jobs (
  job_id uuid PRIMARY KEY REFERENCES public.delivery_jobs(id) ON DELETE RESTRICT,
  order_id uuid NOT NULL UNIQUE REFERENCES public.waaiio_delivery_ledger(order_id) ON DELETE RESTRICT,
  business_id uuid NOT NULL REFERENCES public.businesses(id) ON DELETE RESTRICT,
  city_id uuid NOT NULL REFERENCES public.delivery_cities(id),
  fee_minor bigint NOT NULL CHECK (fee_minor > 0),
  rider_pay_minor bigint NOT NULL CHECK (rider_pay_minor >= 0 AND rider_pay_minor <= fee_minor),
  paid_at timestamptz NOT NULL,
  prep_minutes integer NOT NULL CHECK (prep_minutes BETWEEN 0 AND 240),
  -- Maintenance pauses the release and 30-minute timers (WD-F25a); seconds paused before and after release.
  maintenance_since timestamptz,
  paused_before_release integer NOT NULL DEFAULT 0 CHECK (paused_before_release >= 0),
  paused_after_release integer NOT NULL DEFAULT 0 CHECK (paused_after_release >= 0),
  shop_more_minutes integer NOT NULL DEFAULT 0 CHECK (shop_more_minutes BETWEEN 0 AND 240),
  desk_extra_minutes integer NOT NULL DEFAULT 0 CHECK (desk_extra_minutes BETWEEN 0 AND 240),
  release_nudged_at timestamptz,
  -- Desk assignment (WD-F30, F31). assign_version binds the pickup code to this assignment.
  assignment text CHECK (assignment IS NULL OR assignment IN ('rider', 'courier')),
  assign_version integer,
  assigned_by uuid,
  assigned_reason text,
  confirmed_by_phone_by uuid,
  no_show_alerted_at timestamptz,
  -- No rider (WD-F29) and the customer's choice (Q5b = A).
  no_rider_at timestamptz,
  no_rider_reason text CHECK (no_rider_reason IS NULL OR no_rider_reason IN ('no_rider_30', 'release_deadline',
    'desk_closed', 'desk')),
  choice text CHECK (choice IS NULL OR choice IN ('pickup', 'fee_back')),
  choice_source text CHECK (choice_source IS NULL OR choice_source IN ('customer', 'default', 'unreachable', 'desk')),
  choice_at timestamptz,
  -- How it ended.
  delivered_via text CHECK (delivered_via IS NULL OR delivered_via IN ('code', 'phone')),
  delivered_by uuid,
  delivered_note text,
  outcome text CHECK (outcome IS NULL OR outcome IN ('delivered', 'no_rider_pickup', 'no_rider_fee_back',
    'customer_before_accept', 'customer_after_accept', 'customer_after_pickup', 'door_refused', 'shop_cant_fulfil',
    'rider_never_came', 'lost_goods')),
  fee_refund_minor bigint CHECK (fee_refund_minor IS NULL OR (fee_refund_minor >= 0 AND fee_refund_minor <= fee_minor)),
  -- Goods back at the shop (WD-F35, F36c): the rider is paid the job once a person confirms it.
  goods_back_due_from timestamptz,
  goods_back_rider_id uuid REFERENCES public.riders(id),
  goods_back_at timestamptz,
  goods_back_by uuid,
  -- Every admin who assigned, confirmed or delivered by phone, or recorded a courier (two-person rule, WD-F30).
  involved_admins uuid[] NOT NULL DEFAULT '{}',
  -- When the per-minute timer last looked at the job: private.wdj_due takes the least recently looked-at first, so jobs
  -- with nothing due never hold the front of the list.
  ticked_at timestamptz,
  -- A desk offer (WD-F29, F31) has its own 10-minute window: while it is open the 30-minute rule and desk close wait for
  -- it, and if it runs out or is declined the job goes back to where the desk took it from (No rider stays No rider).
  desk_offer_id uuid,
  desk_offer_from text CHECK (desk_offer_from IS NULL OR desk_offer_from IN ('searching', 'offered', 'no_rider')),
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT waaiio_delivery_jobs_choice_shape CHECK ((choice IS NULL) = (choice_source IS NULL) AND (choice IS NULL) = (choice_at IS NULL)),
  CONSTRAINT waaiio_delivery_jobs_goods_back CHECK (goods_back_at IS NULL OR goods_back_due_from IS NOT NULL)
);
COMMENT ON TABLE public.waaiio_delivery_jobs IS
  'M617 WD-F25–F36: the Waaiio side of a pool job (timers, desk assignment, customer choice, outcome). Written only by private.wdj_* functions.';

CREATE TABLE IF NOT EXISTS public.waaiio_delivery_job_events (
  id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  job_id uuid NOT NULL REFERENCES public.delivery_jobs(id) ON DELETE RESTRICT,
  order_id uuid NOT NULL,
  business_id uuid NOT NULL,
  kind text NOT NULL CHECK (kind ~ '^[a-z_]{3,40}$'),
  actor_kind text NOT NULL CHECK (actor_kind IN ('system', 'timer', 'customer', 'shop', 'rider', 'admin')),
  actor_id uuid,
  details jsonb NOT NULL DEFAULT '{}'::jsonb CHECK (jsonb_typeof(details) = 'object'),
  created_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS waaiio_delivery_job_events_job ON public.waaiio_delivery_job_events (job_id, id);
CREATE INDEX IF NOT EXISTS waaiio_delivery_job_events_recent ON public.waaiio_delivery_job_events (created_at DESC);
COMMENT ON TABLE public.waaiio_delivery_job_events IS
  'M617 WD-F38: the job timeline (who, when, what, amounts). Append-only; never holds a code or a phone number.';

CREATE TABLE IF NOT EXISTS public.waaiio_delivery_desk_tasks (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  job_id uuid NOT NULL REFERENCES public.delivery_jobs(id) ON DELETE RESTRICT,
  order_id uuid NOT NULL,
  business_id uuid NOT NULL,
  kind text NOT NULL CHECK (kind IN ('goods_refund', 'release_late', 'rider_no_show', 'shop_request', 'pickup_locked',
    'code_locked', 'goods_back_overdue', 'goods_back_decide', 'claim', 'refund_blocked', 'customer_unreachable',
    'proof_gone', 'cancelled_after_pickup', 'shop_compensation', 'rider_not_told')),
  status text NOT NULL DEFAULT 'open' CHECK (status IN ('open', 'done')),
  details jsonb NOT NULL DEFAULT '{}'::jsonb CHECK (jsonb_typeof(details) = 'object'),
  created_at timestamptz NOT NULL DEFAULT now(),
  done_by uuid,
  done_at timestamptz,
  done_note text,
  CONSTRAINT waaiio_delivery_desk_tasks_done CHECK ((status = 'done') = (done_at IS NOT NULL) AND (status = 'done') = (done_by IS NOT NULL))
);
CREATE UNIQUE INDEX IF NOT EXISTS waaiio_delivery_desk_tasks_one_open ON public.waaiio_delivery_desk_tasks (job_id, kind)
  WHERE status = 'open';
CREATE INDEX IF NOT EXISTS waaiio_delivery_desk_tasks_open ON public.waaiio_delivery_desk_tasks (created_at) WHERE status = 'open';
COMMENT ON TABLE public.waaiio_delivery_desk_tasks IS
  'M617: what a person on the desk must do for a pool job (NR7: goods refunds are always done by a person).';

CREATE TABLE IF NOT EXISTS public.waaiio_delivery_couriers (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  job_id uuid NOT NULL REFERENCES public.delivery_jobs(id) ON DELETE RESTRICT,
  company text NOT NULL CHECK (length(btrim(company)) BETWEEN 2 AND 120),
  booking_ref text NOT NULL CHECK (length(btrim(booking_ref)) BETWEEN 2 AND 120),
  courier_phone text NOT NULL CHECK (courier_phone ~ '^[1-9][0-9]{6,14}$'),
  cost_minor bigint NOT NULL CHECK (cost_minor > 0 AND cost_minor <= 100000000),
  -- AT-21c: a courier cost without a receipt can't be saved (a private storage path, never a public URL).
  receipt_path text NOT NULL CHECK (length(receipt_path) BETWEEN 6 AND 300 AND receipt_path ~ '^[A-Za-z0-9][A-Za-z0-9/_.-]*$'
    AND receipt_path !~ '\.\.'),
  paid_by uuid NOT NULL,
  recorded_by uuid NOT NULL,
  step_up_id uuid NOT NULL UNIQUE,
  created_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS waaiio_delivery_couriers_job ON public.waaiio_delivery_couriers (job_id);
COMMENT ON TABLE public.waaiio_delivery_couriers IS
  'M617 WD-F31: an outside courier booked by the desk; its cost is a Waaiio expense (never charged to the customer or shop). Append-only.';

CREATE TABLE IF NOT EXISTS public.waaiio_delivery_holds (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  job_id uuid NOT NULL REFERENCES public.delivery_jobs(id) ON DELETE RESTRICT,
  kind text NOT NULL CHECK (kind IN ('rider_pay', 'courier_cost')),
  earning_id uuid REFERENCES public.rider_earnings(id) ON DELETE RESTRICT,
  courier_id uuid REFERENCES public.waaiio_delivery_couriers(id) ON DELETE RESTRICT,
  -- claim_not_delivered: an accepted "not delivered" claim holds the rider's job pay until the desk decides who was at
  -- fault (Owner decided 2026-12-14): released, or the pay cancelled by an adjustment that brings it to zero.
  reason text NOT NULL CHECK (reason IN ('confirmed_by_phone', 'delivered_by_phone', 'courier', 'claim_not_delivered')),
  involved_admins uuid[] NOT NULL CHECK (cardinality(involved_admins) > 0),
  created_at timestamptz NOT NULL DEFAULT now(),
  cleared_by uuid,
  cleared_at timestamptz,
  clear_note text,
  clear_step_up_id uuid UNIQUE,
  outcome text CHECK (outcome IS NULL OR outcome IN ('released', 'pay_cancelled')),
  CONSTRAINT waaiio_delivery_holds_outcome CHECK ((cleared_at IS NULL) = (outcome IS NULL)
    AND (outcome IS DISTINCT FROM 'pay_cancelled' OR reason = 'claim_not_delivered')),
  CONSTRAINT waaiio_delivery_holds_target CHECK ((kind = 'rider_pay') = (earning_id IS NOT NULL)
    AND (kind = 'courier_cost') = (courier_id IS NOT NULL)),
  CONSTRAINT waaiio_delivery_holds_cleared CHECK ((cleared_at IS NULL) = (cleared_by IS NULL)
    AND (cleared_at IS NULL) = (clear_step_up_id IS NULL)),
  -- AT-21b / AT-27b: the admin who clears is never one who assigned, confirmed or delivered by phone.
  CONSTRAINT waaiio_delivery_holds_two_people CHECK (cleared_by IS NULL OR NOT (cleared_by = ANY (involved_admins)))
);
CREATE UNIQUE INDEX IF NOT EXISTS waaiio_delivery_holds_one_per_target ON public.waaiio_delivery_holds
  (kind, reason, COALESCE(earning_id, courier_id));
COMMENT ON TABLE public.waaiio_delivery_holds IS
  'M617 WD-F30: pay or courier cost held until a different admin clears it (PR-6 pays only cleared earnings).';

CREATE TABLE IF NOT EXISTS public.waaiio_delivery_claims (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  job_id uuid NOT NULL REFERENCES public.delivery_jobs(id) ON DELETE RESTRICT,
  order_id uuid NOT NULL,
  business_id uuid NOT NULL,
  kind text NOT NULL CHECK (kind IN ('damaged', 'lost', 'not_delivered', 'wrong_item', 'other')),
  reported_by text NOT NULL CHECK (reported_by IN ('customer', 'shop', 'rider', 'desk')),
  goods_value_minor bigint CHECK (goods_value_minor IS NULL OR goods_value_minor >= 0),
  details text NOT NULL CHECK (length(btrim(details)) BETWEEN 10 AND 1000),
  opened_by uuid NOT NULL,
  status text NOT NULL DEFAULT 'open' CHECK (status IN ('open', 'accepted', 'rejected')),
  decided_by uuid,
  decided_at timestamptz,
  decision_note text,
  -- TODO(Owner Q10, coordinator 2026-12-14): how Waaiio pays the shop back for damaged or lost items is not decided.
  -- An accepted damaged/lost claim only records 'awaiting_owner_decision' and opens a desk task; no money moves.
  shop_compensation text NOT NULL DEFAULT 'not_applicable'
    CHECK (shop_compensation IN ('not_applicable', 'awaiting_owner_decision')),
  created_at timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT waaiio_delivery_claims_decided CHECK ((status = 'open') = (decided_at IS NULL) AND (decided_at IS NULL) = (decided_by IS NULL))
);
CREATE INDEX IF NOT EXISTS waaiio_delivery_claims_recent ON public.waaiio_delivery_claims (created_at DESC);
CREATE INDEX IF NOT EXISTS waaiio_delivery_claims_job ON public.waaiio_delivery_claims (job_id);
COMMENT ON TABLE public.waaiio_delivery_claims IS
  'M617 WD-F36e/f, F38: damaged, lost or other delivery problems and the desk decision (SC4 counts damaged/lost claims in PR-5b).';

-- Facts never change: events, couriers and claims only move forward through the functions below.
CREATE OR REPLACE FUNCTION private.wdj_events_frozen() RETURNS trigger
LANGUAGE plpgsql SECURITY INVOKER SET search_path = '' AS $$
BEGIN
  RAISE EXCEPTION '% rows are never changed or deleted', TG_TABLE_NAME USING ERRCODE = '42501';
END;
$$;
DROP TRIGGER IF EXISTS waaiio_delivery_job_events_frozen ON public.waaiio_delivery_job_events;
CREATE TRIGGER waaiio_delivery_job_events_frozen BEFORE UPDATE OR DELETE ON public.waaiio_delivery_job_events
  FOR EACH ROW EXECUTE FUNCTION private.wdj_events_frozen();
DROP TRIGGER IF EXISTS waaiio_delivery_couriers_frozen ON public.waaiio_delivery_couriers;
CREATE TRIGGER waaiio_delivery_couriers_frozen BEFORE UPDATE OR DELETE ON public.waaiio_delivery_couriers
  FOR EACH ROW EXECUTE FUNCTION private.wdj_events_frozen();

ALTER TABLE public.waaiio_delivery_jobs ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.waaiio_delivery_job_events ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.waaiio_delivery_desk_tasks ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.waaiio_delivery_couriers ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.waaiio_delivery_holds ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.waaiio_delivery_claims ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON public.waaiio_delivery_jobs, public.waaiio_delivery_job_events, public.waaiio_delivery_desk_tasks,
  public.waaiio_delivery_couriers, public.waaiio_delivery_holds, public.waaiio_delivery_claims
  FROM PUBLIC, anon, authenticated, service_role;
GRANT SELECT ON public.waaiio_delivery_jobs, public.waaiio_delivery_job_events, public.waaiio_delivery_desk_tasks,
  public.waaiio_delivery_couriers, public.waaiio_delivery_holds, public.waaiio_delivery_claims TO service_role;

-- ════════════════════════════════════════════════════════════════════════════
-- §3. The state machine. Helpers (INVOKER, called only from the definers below, with the locks held).
-- ════════════════════════════════════════════════════════════════════════════
CREATE OR REPLACE FUNCTION private.wdj_event(p_job_id uuid, p_kind text, p_actor_kind text, p_actor_id uuid, p_details jsonb)
RETURNS void LANGUAGE sql SECURITY INVOKER SET search_path = '' AS $$
  INSERT INTO public.waaiio_delivery_job_events (job_id, order_id, business_id, kind, actor_kind, actor_id, details)
  SELECT j.id, j.order_id, j.business_id, p_kind, p_actor_kind, p_actor_id, COALESCE(p_details, '{}'::jsonb)
    FROM public.delivery_jobs j WHERE j.id = p_job_id
$$;

CREATE OR REPLACE FUNCTION private.wdj_task(p_job_id uuid, p_kind text, p_details jsonb)
RETURNS void LANGUAGE sql SECURITY INVOKER SET search_path = '' AS $$
  INSERT INTO public.waaiio_delivery_desk_tasks (job_id, order_id, business_id, kind, details)
  SELECT j.id, j.order_id, j.business_id, p_kind, COALESCE(p_details, '{}'::jsonb)
    FROM public.delivery_jobs j WHERE j.id = p_job_id
  ON CONFLICT (job_id, kind) WHERE status = 'open' DO NOTHING
$$;

-- The customer's WhatsApp number (digits only) for a Waaiio Delivery order.
CREATE OR REPLACE FUNCTION private.wdj_customer_phone(p_order_id uuid)
RETURNS text LANGUAGE sql STABLE SECURITY INVOKER SET search_path = '' AS $$
  SELECT NULLIF(pg_catalog.regexp_replace(COALESCE(o.delivery_phone, ''), '[^0-9]', '', 'g'), '')
    FROM public.orders o WHERE o.id = p_order_id
$$;

-- A pool rider's first name (WD-F27: the customer is told the rider's first name).
CREATE OR REPLACE FUNCTION private.wdj_rider_first_name(p_rider_id uuid)
RETURNS text LANGUAGE sql STABLE SECURITY INVOKER SET search_path = '' AS $$
  SELECT pg_catalog.split_part(pg_catalog.btrim(a.full_name), ' ', 1)
    FROM public.rider_pool_members m JOIN public.rider_applications a ON a.id = m.approved_application_id
   WHERE m.rider_id = p_rider_id
$$;

CREATE OR REPLACE FUNCTION private.wdj_add_admin(p_job_id uuid, p_admin uuid)
RETURNS void LANGUAGE sql SECURITY INVOKER SET search_path = '' AS $$
  UPDATE public.waaiio_delivery_jobs
     SET involved_admins = CASE WHEN p_admin = ANY (involved_admins) THEN involved_admins ELSE involved_admins || p_admin END,
         updated_at = now()
   WHERE job_id = p_job_id AND p_admin IS NOT NULL
$$;

-- The platform switch (waaiio_delivery_enabled, the setting M609 reads for payments). While it is off no new pool
-- work starts: no release, no desk offer, no rider Accept, no "confirmed by phone", no courier booking. Jobs that
-- already exist finish (pickup, delivery, cancel, No rider, the customer's choice, claims), and their refunds and
-- rider earnings are recorded as usual (Owner decided 2026-12-14).
CREATE OR REPLACE FUNCTION private.wdj_on()
RETURNS boolean LANGUAGE sql STABLE SECURITY INVOKER SET search_path = '' AS $$
  SELECT COALESCE(private.wd_setting('waaiio_delivery_enabled') = 'true'::jsonb, false)
$$;

-- NR7: the automatic delivery-fee refund (delivery part only, Waaiio-held B1 money, at most one per order, capped at
-- what is left of the fee). The payment-row lock, the M609 custody/route re-check and the M609 combined cap, as
-- private.wdm_request_delivery_refund. When it cannot start now (a goods refund or another delivery refund in
-- flight, or a payment that is not Waaiio-held), the desk gets a task instead.
CREATE OR REPLACE FUNCTION private.wdj_auto_refund(p_job_id uuid, p_amount_minor bigint, p_reason text)
RETURNS uuid LANGUAGE plpgsql SECURITY INVOKER SET search_path = '' AS $$
DECLARE s record; p record; v_goods numeric; v_delivery numeric; v_outside numeric; v_amount numeric; v_id uuid; v_block text;
BEGIN
  IF p_amount_minor IS NULL OR p_amount_minor <= 0 THEN RETURN NULL; END IF;
  SELECT w.*, l.payment_id INTO s FROM public.waaiio_delivery_jobs w JOIN public.waaiio_delivery_ledger l ON l.order_id = w.order_id
   WHERE w.job_id = p_job_id;
  IF NOT FOUND THEN RAISE EXCEPTION 'wdj_refused: not_pool_job'; END IF;
  SELECT x.id INTO v_id FROM public.waaiio_delivery_refunds x WHERE x.order_id = s.order_id AND x.origin = 'automatic';
  IF FOUND THEN RETURN v_id; END IF;
  SELECT py.id, py.amount, py.waaiio_delivery_amount, py.status::text AS status, py.currency, py.gateway, py.gateway_reference,
         py.metadata
    INTO p FROM public.payments py WHERE py.id = s.payment_id FOR UPDATE;
  v_amount := LEAST(p_amount_minor, s.fee_minor)::numeric / 100;
  SELECT COALESCE(sum(r.amount), 0) INTO v_goods FROM public.refunds r WHERE r.payment_id = p.id AND r.status NOT IN ('failed', 'declined');
  SELECT COALESCE(sum(x.amount), 0) INTO v_delivery FROM public.waaiio_delivery_refunds x WHERE x.payment_id = p.id AND x.status <> 'failed';
  SELECT COALESCE(sum(e.amount), 0) INTO v_outside FROM public.outside_refund_events e
   WHERE e.payment_id = p.id AND e.state IN ('deferred', 'reported');
  v_amount := LEAST(v_amount, p.waaiio_delivery_amount - v_delivery);
  -- Custody: Waaiio-held B1 only (the M609 payment guard admitted nothing else; checked again here, as M609 does).
  IF p.waaiio_delivery_amount IS NULL OR p.gateway IS DISTINCT FROM 'paystack' OR p.currency IS DISTINCT FROM 'NGN'
     OR p.metadata ? 'provider_split' OR COALESCE((p.metadata->>'byo')::boolean, false)
     OR COALESCE((p.metadata->>'connect')::boolean, false) OR COALESCE(p.metadata->>'payment_origin', 'platform') <> 'platform'
     OR p.gateway_reference IS NULL THEN
    v_block := 'route_not_supported';
  ELSIF p.status NOT IN ('success', 'refunded') THEN v_block := 'payment_not_successful';
  ELSIF v_amount <= 0 THEN v_block := 'nothing_left';
  ELSIF v_goods + v_delivery + v_outside + v_amount > p.amount THEN v_block := 'over_payment';
  ELSIF EXISTS (SELECT 1 FROM public.waaiio_delivery_refunds x WHERE x.payment_id = p.id
                  AND x.status IN ('pending', 'dispatched', 'provider_pending', 'provider_ambiguous')) THEN
    v_block := 'delivery_refund_in_flight';
  ELSIF EXISTS (SELECT 1 FROM public.refunds r WHERE r.payment_id = p.id
                  AND r.status IN ('pending', 'provider_pending', 'provider_ambiguous', 'provider_success_unfinalized', 'awaiting_approval')) THEN
    v_block := 'goods_refund_in_flight';
  END IF;
  IF v_block IS NOT NULL THEN
    PERFORM private.wdj_task(p_job_id, 'refund_blocked', pg_catalog.jsonb_build_object('amount_minor', p_amount_minor, 'why', v_block));
    PERFORM private.wdj_event(p_job_id, 'fee_refund_blocked', 'system', NULL,
      pg_catalog.jsonb_build_object('amount_minor', p_amount_minor, 'why', v_block));
    RETURN NULL;
  END IF;
  INSERT INTO public.waaiio_delivery_refunds (request_key, payment_id, order_id, business_id, currency, gateway, amount,
    reason, origin, job_id)
  VALUES (md5('wdj-auto:' || s.order_id::text)::uuid, p.id, s.order_id, s.business_id, p.currency, p.gateway, v_amount,
    p_reason, 'automatic', p_job_id)
  RETURNING id INTO v_id;
  PERFORM private.wdj_event(p_job_id, 'fee_refund_requested', 'system', NULL,
    pg_catalog.jsonb_build_object('refund_id', v_id, 'amount_minor', (v_amount * 100)::bigint));
  RETURN v_id;
END;
$$;

-- An earning for the job's pool rider (M605 wdr_record_earning: replay-safe, pool jobs only); held when the job was
-- assigned "confirmed by phone" or delivered by phone, until a different admin clears it (WD-F30).
CREATE OR REPLACE FUNCTION private.wdj_earn(p_job_id uuid, p_rider_id uuid, p_kind text, p_amount_minor bigint)
RETURNS void LANGUAGE plpgsql SECURITY INVOKER SET search_path = '' AS $$
DECLARE s public.waaiio_delivery_jobs%ROWTYPE; v jsonb; v_reason text;
BEGIN
  IF p_rider_id IS NULL OR p_amount_minor IS NULL OR p_amount_minor <= 0 THEN RETURN; END IF;
  SELECT * INTO s FROM public.waaiio_delivery_jobs WHERE job_id = p_job_id;
  v := private.wdr_record_earning(p_rider_id, p_job_id, p_kind, p_amount_minor);
  PERFORM private.wdj_event(p_job_id, 'rider_earning', 'system', NULL,
    pg_catalog.jsonb_build_object('earning_id', v ->> 'id', 'kind', p_kind, 'amount_minor', p_amount_minor));
  v_reason := CASE WHEN s.confirmed_by_phone_by IS NOT NULL THEN 'confirmed_by_phone'
                   WHEN s.delivered_via = 'phone' THEN 'delivered_by_phone' END;
  IF v_reason IS NOT NULL AND cardinality(s.involved_admins) > 0 THEN
    INSERT INTO public.waaiio_delivery_holds (job_id, kind, earning_id, reason, involved_admins)
    VALUES (p_job_id, 'rider_pay', (v ->> 'id')::uuid, v_reason, s.involved_admins)
    ON CONFLICT (kind, reason, COALESCE(earning_id, courier_id)) DO NOTHING;
  END IF;
END;
$$;

-- Close a pool job with an outcome (job locked). Withdraws open offers, kills the pickup code, tells the rider who
-- held it. Live statuses only.
CREATE OR REPLACE FUNCTION private.wdj_close(p_job_id uuid, p_status text, p_outcome text, p_fee_refund_minor bigint)
RETURNS void LANGUAGE plpgsql SECURITY INVOKER SET search_path = '' AS $$
DECLARE j public.delivery_jobs%ROWTYPE;
BEGIN
  SELECT * INTO j FROM public.delivery_jobs WHERE id = p_job_id;
  UPDATE public.delivery_offers SET status = 'withdrawn', responded_at = now() WHERE job_id = p_job_id AND status = 'offered';
  UPDATE public.delivery_jobs
     SET status = p_status, close_reason = CASE WHEN p_status = 'delivered' THEN 'delivered' ELSE 'waaiio_outcome' END,
         closed_at = now(), delivered_at = CASE WHEN p_status = 'delivered' THEN now() ELSE delivered_at END,
         version = version + 1, updated_at = now()
   WHERE id = p_job_id;
  UPDATE public.delivery_job_secrets SET pickup_code = NULL, awaiting_code_until = NULL,
         delivery_code = CASE WHEN p_status = 'delivered' THEN NULL ELSE delivery_code END, updated_at = now()
   WHERE job_id = p_job_id;
  UPDATE public.waaiio_delivery_jobs SET outcome = p_outcome, fee_refund_minor = p_fee_refund_minor, updated_at = now()
   WHERE job_id = p_job_id;
  IF j.rider_phone IS NOT NULL AND j.status IN ('accepted', 'picked_up', 'awaiting_code') AND p_status <> 'delivered' THEN
    PERFORM private.dispatch_outbox_add(j.business_id, j.order_id, j.id, 'wd_rider_job_closed', j.rider_phone, 'v' || (j.version + 1)::text);
  END IF;
  PERFORM private.wdj_event(p_job_id, 'closed', 'system', NULL,
    pg_catalog.jsonb_build_object('status', p_status, 'outcome', p_outcome, 'fee_refund_minor', p_fee_refund_minor));
END;
$$;

-- No rider (WD-F29): offers withdrawn, the customer is asked (W-D20), the shop sees it on the dashboard (W-D44).
CREATE OR REPLACE FUNCTION private.wdj_no_rider(p_job_id uuid, p_reason text, p_actor_kind text, p_actor_id uuid)
RETURNS void LANGUAGE plpgsql SECURITY INVOKER SET search_path = '' AS $$
DECLARE j public.delivery_jobs%ROWTYPE;
BEGIN
  SELECT * INTO j FROM public.delivery_jobs WHERE id = p_job_id;
  UPDATE public.delivery_offers SET status = 'withdrawn', responded_at = now() WHERE job_id = p_job_id AND status = 'offered';
  UPDATE public.delivery_jobs SET status = 'no_rider', version = version + 1, updated_at = now() WHERE id = p_job_id;
  UPDATE public.waaiio_delivery_jobs SET no_rider_at = now(), no_rider_reason = p_reason, desk_offer_id = NULL, desk_offer_from = NULL,
         updated_at = now() WHERE job_id = p_job_id;
  PERFORM private.wdj_event(p_job_id, 'no_rider', p_actor_kind, p_actor_id, pg_catalog.jsonb_build_object('reason', p_reason));
  PERFORM private.dispatch_outbox_add(j.business_id, j.order_id, j.id, 'wd_customer_no_rider', private.wdj_customer_phone(j.order_id),
    'v' || (j.version + 1)::text);
END;
$$;

-- A desk offer made on a No rider job ends (taken back by the desk, or the desk sets No rider): open offers withdrawn,
-- the job back to No rider, still waiting for the customer's choice. No message; no_rider_at unchanged (WD-F31).
CREATE OR REPLACE FUNCTION private.wdj_back_to_no_rider(p_job_id uuid, p_why text, p_actor_kind text, p_actor_id uuid)
RETURNS void LANGUAGE plpgsql SECURITY INVOKER SET search_path = '' AS $$
BEGIN
  UPDATE public.delivery_offers SET status = 'withdrawn', responded_at = now() WHERE job_id = p_job_id AND status = 'offered';
  UPDATE public.delivery_jobs SET status = 'no_rider', version = version + 1, updated_at = now() WHERE id = p_job_id AND status = 'offered';
  UPDATE public.waaiio_delivery_jobs SET desk_offer_id = NULL, desk_offer_from = NULL, updated_at = now() WHERE job_id = p_job_id;
  PERFORM private.wdj_event(p_job_id, 'back_to_no_rider', p_actor_kind, p_actor_id, pg_catalog.jsonb_build_object('why', p_why));
END;
$$;

-- Release to the desk (WD-F25): the job is now searching for a rider.
CREATE OR REPLACE FUNCTION private.wdj_release(p_job_id uuid, p_source text)
RETURNS void LANGUAGE plpgsql SECURITY INVOKER SET search_path = '' AS $$
BEGIN
  UPDATE public.delivery_jobs
     SET status = 'searching', released_at = now(), release_source = p_source,
         ready_at = CASE WHEN p_source = 'shop_ready' THEN LEAST(COALESCE(ready_at, now()), now()) ELSE ready_at END,
         version = version + 1, updated_at = now()
   WHERE id = p_job_id AND status = 'scheduled';
  PERFORM private.wdj_event(p_job_id, 'released', CASE WHEN p_source = 'shop_ready' THEN 'shop' ELSE 'timer' END, NULL,
    pg_catalog.jsonb_build_object('source', p_source));
END;
$$;

-- The customer's choice after No rider (Q5b = A): the job closes, the whole fee is refunded automatically (NR7).
CREATE OR REPLACE FUNCTION private.wdj_choose(p_job_id uuid, p_choice text, p_source text, p_actor_kind text, p_actor_id uuid)
RETURNS void LANGUAGE plpgsql SECURITY INVOKER SET search_path = '' AS $$
DECLARE j public.delivery_jobs%ROWTYPE; s public.waaiio_delivery_jobs%ROWTYPE;
BEGIN
  SELECT * INTO j FROM public.delivery_jobs WHERE id = p_job_id;
  SELECT * INTO s FROM public.waaiio_delivery_jobs WHERE job_id = p_job_id;
  UPDATE public.waaiio_delivery_jobs SET choice = p_choice, choice_source = p_source, choice_at = now(), updated_at = now()
   WHERE job_id = p_job_id;
  PERFORM private.wdj_event(p_job_id, 'customer_choice', p_actor_kind, p_actor_id,
    pg_catalog.jsonb_build_object('choice', p_choice, 'source', p_source));
  PERFORM private.wdj_close(p_job_id, 'cancelled', CASE WHEN p_choice = 'pickup' THEN 'no_rider_pickup' ELSE 'no_rider_fee_back' END,
    s.fee_minor);
  PERFORM private.wdj_auto_refund(p_job_id, s.fee_minor, 'No Waaiio rider took the order (' || p_choice || ')');
  IF p_source IN ('customer', 'default', 'desk') THEN
    PERFORM private.dispatch_outbox_add(j.business_id, j.order_id, j.id,
      CASE WHEN p_choice = 'pickup' THEN 'wd_customer_pickup' ELSE 'wd_customer_fee_back' END,
      private.wdj_customer_phone(j.order_id), 'choice');
  END IF;
END;
$$;

-- The job's due timers, applied under the caller's locks (the per-minute timer and every transition, so a late event
-- never wins over a deadline that already passed). Returns what happened.
CREATE OR REPLACE FUNCTION private.wdj_timers(p_job_id uuid)
RETURNS text LANGUAGE plpgsql SECURITY INVOKER SET search_path = '' AS $$
DECLARE
  j public.delivery_jobs%ROWTYPE;
  s public.waaiio_delivery_jobs%ROWTYPE;
  v_tz text;
  v_minute integer;
  v_pause interval;
  v_open integer;
  v_desk_offer boolean;
  v_back text;
BEGIN
  SELECT * INTO j FROM public.delivery_jobs WHERE id = p_job_id;
  SELECT * INTO s FROM public.waaiio_delivery_jobs WHERE job_id = p_job_id;
  IF NOT FOUND THEN RETURN 'not_pool'; END IF;

  -- Goods back at the shop (WD-F35, F36c): 4 hours → the desk is asked; 24 hours → the desk decides.
  IF j.status = 'cancelled' AND s.goods_back_due_from IS NOT NULL AND s.goods_back_at IS NULL THEN
    IF now() >= s.goods_back_due_from + interval '24 hours' THEN
      PERFORM private.wdj_task(p_job_id, 'goods_back_decide', '{}'::jsonb);
    ELSIF now() >= s.goods_back_due_from + interval '4 hours' THEN
      PERFORM private.wdj_task(p_job_id, 'goods_back_overdue', '{}'::jsonb);
    END IF;
    RETURN 'goods_back_wait';
  END IF;
  IF j.status NOT IN ('scheduled', 'searching', 'offered', 'accepted', 'courier_booked', 'no_rider') THEN RETURN 'nothing'; END IF;

  -- Maintenance (step 1 F88): nothing advances; the release and 30-minute timers pause (WD-F25a).
  IF private.dispatch_setting_on('maintenance_mode') THEN
    IF s.maintenance_since IS NULL THEN
      UPDATE public.waaiio_delivery_jobs SET maintenance_since = now(), updated_at = now() WHERE job_id = p_job_id;
    END IF;
    RETURN 'maintenance';
  END IF;
  IF s.maintenance_since IS NOT NULL THEN
    v_pause := now() - s.maintenance_since;
    IF j.status = 'scheduled' THEN
      UPDATE public.waaiio_delivery_jobs SET paused_before_release = paused_before_release + EXTRACT(EPOCH FROM v_pause)::integer,
             maintenance_since = NULL, updated_at = now() WHERE job_id = p_job_id;
      UPDATE public.delivery_jobs SET release_at = release_at + v_pause, updated_at = now() WHERE id = p_job_id;
    ELSE
      UPDATE public.waaiio_delivery_jobs SET paused_after_release = paused_after_release + EXTRACT(EPOCH FROM v_pause)::integer,
             maintenance_since = NULL, updated_at = now() WHERE job_id = p_job_id;
    END IF;
    PERFORM private.wdj_event(p_job_id, 'maintenance_pause', 'timer', NULL,
      pg_catalog.jsonb_build_object('seconds', EXTRACT(EPOCH FROM v_pause)::integer));
    SELECT * INTO j FROM public.delivery_jobs WHERE id = p_job_id;
    SELECT * INTO s FROM public.waaiio_delivery_jobs WHERE job_id = p_job_id;
  END IF;

  -- No rider: two hours without an answer → "Pick up myself" (Q5b).
  IF j.status = 'no_rider' THEN
    IF s.choice IS NULL AND now() >= s.no_rider_at + interval '2 hours' THEN
      PERFORM private.wdj_choose(p_job_id, 'pickup', 'default', 'timer', NULL);
      RETURN 'default_choice';
    END IF;
    RETURN 'waiting_choice';
  END IF;

  -- A desk offer still open (its own window, WD-F31): the desk-close and 30-minute rules wait for it.
  v_desk_offer := j.status = 'offered' AND s.desk_offer_id IS NOT NULL AND EXISTS (SELECT 1 FROM public.delivery_offers o
    WHERE o.id = s.desk_offer_id AND o.job_id = p_job_id AND o.status = 'offered' AND o.expires_at > now());

  -- Desk close (OL2, WD-F25a): a job nobody has taken goes to No rider at close. A desk offer made on a No rider job is
  -- left to the offer expiry below, which takes it back to No rider silently whatever the hour.
  IF j.status IN ('scheduled', 'searching', 'offered') AND NOT v_desk_offer AND s.desk_offer_from IS DISTINCT FROM 'no_rider' THEN
    SELECT c.timezone INTO v_tz FROM public.delivery_cities c WHERE c.id = s.city_id;
    v_minute := EXTRACT(HOUR FROM (now() AT TIME ZONE v_tz))::integer * 60 + EXTRACT(MINUTE FROM (now() AT TIME ZONE v_tz))::integer;
    IF v_minute >= (private.wd_setting('desk_close_minute') #>> '{}')::integer
       OR v_minute < (private.wd_setting('desk_open_minute') #>> '{}')::integer THEN
      PERFORM private.wdj_no_rider(p_job_id, 'desk_closed', 'timer', NULL);
      RETURN 'no_rider';
    END IF;
  END IF;

  IF j.status = 'scheduled' THEN
    -- While the switch is off nothing is released; the release deadline below still runs (No rider, fee back).
    IF j.release_at <= now() AND private.wdj_on() THEN
      PERFORM private.wdj_release(p_job_id, 'timer');
      RETURN 'released';
    END IF;
    -- Release deadline (Q5): prep + 30 min → one nudge and a desk task; prep + 60 min → No rider.
    IF now() >= s.paid_at + pg_catalog.make_interval(mins => s.prep_minutes + 60, secs => s.paused_before_release) THEN
      PERFORM private.wdj_no_rider(p_job_id, 'release_deadline', 'timer', NULL);
      RETURN 'no_rider';
    END IF;
    IF s.release_nudged_at IS NULL
       AND now() >= s.paid_at + pg_catalog.make_interval(mins => s.prep_minutes + 30, secs => s.paused_before_release) THEN
      UPDATE public.waaiio_delivery_jobs SET release_nudged_at = now(), updated_at = now() WHERE job_id = p_job_id;
      PERFORM private.wdj_task(p_job_id, 'release_late', '{}'::jsonb);
      PERFORM private.wdj_event(p_job_id, 'release_late', 'timer', NULL, '{}'::jsonb);
      PERFORM private.dispatch_outbox_add(j.business_id, j.order_id, j.id, 'shop_release_nudge', NULL, 'nudge');
      RETURN 'nudged';
    END IF;
    RETURN 'waiting_release';
  END IF;

  IF j.status = 'offered' THEN
    UPDATE public.delivery_offers SET status = 'expired', responded_at = now()
     WHERE job_id = p_job_id AND status = 'offered' AND expires_at <= now();
    SELECT pg_catalog.count(*) INTO v_open FROM public.delivery_offers o WHERE o.job_id = p_job_id AND o.status = 'offered';
    IF v_open = 0 THEN
      -- A desk offer made on a No rider job that ran out: back to No rider, still waiting for the customer's choice
      -- (no second message; the two-hour default keeps counting from the first).
      v_back := CASE WHEN s.desk_offer_from = 'no_rider' THEN 'no_rider' ELSE 'searching' END;
      UPDATE public.delivery_jobs SET status = v_back, version = version + 1, updated_at = now() WHERE id = p_job_id;
      UPDATE public.waaiio_delivery_jobs SET desk_offer_id = NULL, desk_offer_from = NULL, updated_at = now() WHERE job_id = p_job_id;
      PERFORM private.wdj_event(p_job_id, 'offer_expired', 'timer', NULL, '{}'::jsonb);
      IF v_back = 'no_rider' THEN RETURN 'waiting_choice'; END IF;
      j.status := 'searching';
    END IF;
  END IF;

  -- The 30-minute rule (D6, Q5): counted from release; maintenance and desk "extend wait" add to it.
  IF j.status IN ('searching', 'offered') AND NOT v_desk_offer AND s.desk_offer_from IS DISTINCT FROM 'no_rider'
     AND now() >= j.released_at + pg_catalog.make_interval(mins => 30 + s.desk_extra_minutes, secs => s.paused_after_release) THEN
    PERFORM private.wdj_no_rider(p_job_id, 'no_rider_30', 'timer', NULL);
    RETURN 'no_rider';
  END IF;

  -- Rider no-show (WD-F32, Q15): no pickup by ready time + 20 min → the desk is asked once.
  IF j.status = 'accepted' AND s.no_show_alerted_at IS NULL
     AND now() >= GREATEST(COALESCE(j.ready_at, j.accepted_at), j.accepted_at) + interval '20 minutes' THEN
    UPDATE public.waaiio_delivery_jobs SET no_show_alerted_at = now(), updated_at = now() WHERE job_id = p_job_id;
    PERFORM private.wdj_task(p_job_id, 'rider_no_show', '{}'::jsonb);
    PERFORM private.wdj_event(p_job_id, 'rider_no_show', 'timer', NULL, '{}'::jsonb);
    RETURN 'no_show';
  END IF;
  RETURN 'nothing';
END;
$$;

-- Create the pool job for a paid Waaiio Delivery order (WD-F25). Order locked by the caller.
CREATE OR REPLACE FUNCTION private.wdj_create(p_order_id uuid, p_order_status text)
RETURNS uuid LANGUAGE plpgsql SECURITY INVOKER SET search_path = '' AS $$
DECLARE w record; l record; q record; v_prep integer; v_lead integer; v_ready timestamptz; v_job uuid;
BEGIN
  SELECT * INTO w FROM public.waaiio_delivery_orders WHERE order_id = p_order_id AND status = 'paid';
  IF NOT FOUND THEN RETURN NULL; END IF;
  SELECT * INTO l FROM public.waaiio_delivery_ledger WHERE order_id = p_order_id;
  IF NOT FOUND THEN RETURN NULL; END IF;
  SELECT city_id INTO q FROM public.delivery_quotes WHERE id = w.quote_id;
  SELECT COALESCE(d.prep_minutes, 0), COALESCE(d.lead_minutes, 10) INTO v_prep, v_lead
    FROM public.delivery_settings d WHERE d.business_id = w.business_id;
  v_prep := COALESCE(v_prep, 0); v_lead := COALESCE(v_lead, 10);
  v_ready := CASE WHEN p_order_status = 'ready' THEN now() ELSE l.collected_at + pg_catalog.make_interval(mins => v_prep) END;
  INSERT INTO public.delivery_jobs (business_id, order_id, source, status, offer_mode, ready_at, release_at)
  VALUES (w.business_id, p_order_id, 'pool_order', 'scheduled', 'all', v_ready,
          GREATEST(now(), v_ready - pg_catalog.make_interval(mins => v_lead)))
  ON CONFLICT DO NOTHING
  RETURNING id INTO v_job;
  IF v_job IS NULL THEN RETURN NULL; END IF;
  INSERT INTO public.delivery_job_secrets (job_id) VALUES (v_job);
  INSERT INTO public.waaiio_delivery_jobs (job_id, order_id, business_id, city_id, fee_minor, rider_pay_minor, paid_at, prep_minutes)
  VALUES (v_job, p_order_id, w.business_id, q.city_id, l.fee_minor, l.rider_pay_minor, l.collected_at, v_prep);
  PERFORM private.wdj_event(v_job, 'created', 'system', NULL,
    pg_catalog.jsonb_build_object('ready_at', v_ready, 'prep_minutes', v_prep));
  RETURN v_job;
END;
$$;

-- Every transition of a pool job (WD-F29b). The caller holds the order and job locks (wdj_lock).
-- Events: release, shop_more_time, shop_request, desk_offer, rider_accept, rider_decline, desk_confirm_by_phone,
-- courier_booked, picked_up, delivered, no_rider, customer_choice, customer_unreachable, cancel, goods_back,
-- reoffer, extend_wait.
CREATE OR REPLACE FUNCTION private.wdj_apply(p_job_id uuid, p_event text, p_actor_kind text, p_actor_id uuid, p_args jsonb)
RETURNS jsonb LANGUAGE plpgsql SECURITY INVOKER SET search_path = '' AS $$
DECLARE
  j public.delivery_jobs%ROWTYPE;
  s public.waaiio_delivery_jobs%ROWTYPE;
  f public.delivery_offers%ROWTYPE;
  v_args jsonb := COALESCE(p_args, '{}'::jsonb);
  v_order_status text;
  v_rider uuid;
  v_phone text;
  v_kind text;
  v_fee_back bigint;
  v_offer uuid;
  v_courier uuid;
  v_live integer;
  v_max integer;
  v_minutes integer;
BEGIN
  -- A committed order cancellation wins over everything, deadlines included: before pickup it closes the job as
  -- "Can't fulfil" (full fee back, goods refund a desk task) and the event is refused. The cancel it applies comes back
  -- here with from = 'order' and skips this step. Then the job's due timers (a late event never beats a passed deadline).
  IF NOT (p_event = 'cancel' AND COALESCE(v_args ->> 'from', '') = 'order') THEN
    IF private.wdj_order_cancelled(p_job_id) LIKE 'closed:%' THEN
      RETURN pg_catalog.jsonb_build_object('ok', false, 'reason', 'order_cancelled', 'reply', 'too_late', 'job_id', p_job_id);
    END IF;
    PERFORM private.wdj_timers(p_job_id);
  END IF;
  SELECT * INTO j FROM public.delivery_jobs WHERE id = p_job_id;
  SELECT * INTO s FROM public.waaiio_delivery_jobs WHERE job_id = p_job_id;
  IF NOT FOUND OR j.source <> 'pool_order' THEN RETURN '{"ok":false,"reason":"not_pool_job"}'::jsonb; END IF;
  SELECT o.status::text INTO v_order_status FROM public.orders o WHERE o.id = j.order_id;
  -- No new pool work while the platform switch is off (private.wdj_on); everything else finishes (Owner decided
  -- 2026-12-14). A rider's Accept is checked after "already yours" (below), so a rider re-tapping a job they hold is
  -- told it is theirs.
  IF p_event IN ('release', 'desk_offer', 'desk_confirm_by_phone', 'courier_booked') AND NOT private.wdj_on() THEN
    RETURN pg_catalog.jsonb_build_object('ok', false, 'reason', 'platform_off', 'reply', 'platform_off', 'job_id', j.id);
  END IF;

  IF p_event = 'release' THEN
    IF j.status <> 'scheduled' THEN RETURN pg_catalog.jsonb_build_object('ok', true, 'reason', 'already_released', 'job_id', j.id); END IF;
    IF private.dispatch_setting_on('maintenance_mode') THEN
      -- Remembered: the timer releases it once maintenance ends.
      UPDATE public.delivery_jobs SET ready_at = LEAST(COALESCE(ready_at, now()), now()), release_at = now(), updated_at = now()
       WHERE id = j.id;
      RETURN pg_catalog.jsonb_build_object('ok', true, 'reason', 'postponed', 'job_id', j.id);
    END IF;
    PERFORM private.wdj_release(j.id, COALESCE(v_args ->> 'source', 'timer'));
    RETURN pg_catalog.jsonb_build_object('ok', true, 'reason', 'released', 'job_id', j.id);
  END IF;

  IF p_event = 'shop_more_time' THEN
    v_minutes := COALESCE((v_args ->> 'minutes')::integer, 0);
    IF j.status <> 'scheduled' THEN RETURN '{"ok":false,"reason":"already_released"}'::jsonb; END IF;
    IF v_minutes NOT BETWEEN 5 AND 60 OR s.shop_more_minutes + v_minutes > 240 THEN RETURN '{"ok":false,"reason":"invalid"}'::jsonb; END IF;
    -- Counts toward the release deadline (WD-F25b): the deadline itself is not moved.
    UPDATE public.delivery_jobs SET ready_at = ready_at + pg_catalog.make_interval(mins => v_minutes),
           release_at = release_at + pg_catalog.make_interval(mins => v_minutes), version = version + 1, updated_at = now()
     WHERE id = j.id;
    UPDATE public.waaiio_delivery_jobs SET shop_more_minutes = shop_more_minutes + v_minutes, updated_at = now() WHERE job_id = j.id;
    PERFORM private.wdj_event(j.id, 'shop_more_time', p_actor_kind, p_actor_id, pg_catalog.jsonb_build_object('minutes', v_minutes));
    RETURN pg_catalog.jsonb_build_object('ok', true, 'reason', 'extended', 'job_id', j.id);
  END IF;

  IF p_event = 'shop_request' THEN
    -- Give to a rider / Stop dispatch / Wrong person / New code on a Waaiio job: the desk decides (WD-F25b).
    PERFORM private.wdj_task(j.id, 'shop_request', pg_catalog.jsonb_build_object('request', v_args ->> 'request',
      'note', pg_catalog.left(v_args ->> 'note', 300)));
    PERFORM private.wdj_event(j.id, 'shop_request', p_actor_kind, p_actor_id,
      pg_catalog.jsonb_build_object('request', v_args ->> 'request'));
    RETURN pg_catalog.jsonb_build_object('ok', true, 'reason', 'sent_to_desk', 'job_id', j.id);
  END IF;

  IF p_event IN ('desk_offer', 'desk_confirm_by_phone') THEN
    -- The desk can assign until the customer's choice is applied (WD-F29).
    IF NOT (j.status IN ('searching', 'offered') OR (j.status = 'no_rider' AND s.choice IS NULL)) THEN
      RETURN pg_catalog.jsonb_build_object('ok', false, 'reason', 'not_assignable', 'status', j.status);
    END IF;
    -- The shop already sent or delivered the order itself (allowed while No rider): nothing for a rider to pick up.
    IF v_order_status IN ('shipped', 'delivered') THEN
      RETURN pg_catalog.jsonb_build_object('ok', false, 'reason', 'order_status', 'status', v_order_status);
    END IF;
    v_rider := (v_args ->> 'rider_id')::uuid;
    IF v_rider IS NULL OR NOT private.wdr_pool_rider_offerable(v_rider) THEN RETURN '{"ok":false,"reason":"rider_not_approved"}'::jsonb; END IF;
    -- The rider row is locked after the order and the job (the M613 order), so two claims for one rider on two jobs
    -- (two Accepts, an Accept and a "confirmed by phone", or two of those) take turns on the live-job count.
    SELECT r.phone, r.max_jobs INTO v_phone, v_max FROM public.riders r WHERE r.id = v_rider FOR NO KEY UPDATE;
    SELECT pg_catalog.count(*) INTO v_live FROM public.delivery_jobs x
     WHERE x.rider_id = v_rider AND x.status IN ('accepted', 'picked_up', 'awaiting_code');
    IF v_live >= COALESCE(v_max, 1) THEN RETURN '{"ok":false,"reason":"rider_busy"}'::jsonb; END IF;
    IF v_args ->> 'reason' IS NULL OR length(btrim(v_args ->> 'reason')) NOT BETWEEN 3 AND 300 THEN
      RETURN '{"ok":false,"reason":"reason_required"}'::jsonb;
    END IF;
    UPDATE public.delivery_offers SET status = 'withdrawn', responded_at = now() WHERE job_id = j.id AND status = 'offered';
    IF p_event = 'desk_offer' THEN
      -- The rider still taps Accept on Waaiio's number (proves the number; same claim as step 1).
      INSERT INTO public.delivery_offers (job_id, business_id, rider_id, rider_phone, status, expires_at)
      VALUES (j.id, j.business_id, v_rider, v_phone, 'offered', now() + interval '10 minutes')
      RETURNING id INTO v_offer;
      UPDATE public.delivery_jobs SET status = 'offered', version = version + 1, updated_at = now() WHERE id = j.id;
      UPDATE public.waaiio_delivery_jobs SET assigned_by = p_actor_id, assigned_reason = btrim(v_args ->> 'reason'),
             desk_offer_id = v_offer,
             desk_offer_from = CASE WHEN j.status = 'no_rider' THEN 'no_rider' ELSE COALESCE(s.desk_offer_from, j.status) END,
             updated_at = now()
       WHERE job_id = j.id;
      PERFORM private.wdj_add_admin(j.id, p_actor_id);
      PERFORM private.wdj_event(j.id, 'desk_offer', p_actor_kind, p_actor_id,
        pg_catalog.jsonb_build_object('rider_id', v_rider, 'offer_id', v_offer, 'reason', btrim(v_args ->> 'reason')));
      PERFORM private.dispatch_outbox_add(j.business_id, j.order_id, j.id, 'wd_rider_offer', v_phone, 'offer:' || v_offer::text);
      RETURN pg_catalog.jsonb_build_object('ok', true, 'reason', 'offered', 'job_id', j.id, 'offer_id', v_offer);
    END IF;
    -- "Rider confirmed by phone" (audited, step-up in the caller): the same claim without the tap; pay is held.
    INSERT INTO public.delivery_offers (job_id, business_id, rider_id, rider_phone, status, expires_at, responded_at)
    VALUES (j.id, j.business_id, v_rider, v_phone, 'accepted', now(), now())
    RETURNING id INTO v_offer;
    UPDATE public.delivery_jobs SET status = 'accepted', rider_id = v_rider, rider_phone = v_phone,
           rider_name = private.wdj_rider_first_name(v_rider), accepted_at = now(), version = version + 1, updated_at = now()
     WHERE id = j.id;
    PERFORM private.dispatch_assign_code(j.id);
    UPDATE public.waaiio_delivery_jobs SET assignment = 'rider', assign_version = j.version + 1, assigned_by = p_actor_id,
           assigned_reason = btrim(v_args ->> 'reason'), confirmed_by_phone_by = p_actor_id, no_show_alerted_at = NULL, desk_offer_id = NULL,
           desk_offer_from = NULL, updated_at = now()
     WHERE job_id = j.id;
    PERFORM private.wdj_add_admin(j.id, p_actor_id);
    PERFORM private.wdj_event(j.id, 'confirmed_by_phone', p_actor_kind, p_actor_id,
      pg_catalog.jsonb_build_object('rider_id', v_rider, 'reason', btrim(v_args ->> 'reason')));
    PERFORM private.dispatch_outbox_add(j.business_id, j.order_id, j.id, 'wd_rider_job', v_phone, 'v' || (j.version + 1)::text);
    PERFORM private.dispatch_outbox_add(j.business_id, j.order_id, j.id, 'wd_customer_accepted', private.wdj_customer_phone(j.order_id),
      'v' || (j.version + 1)::text);
    RETURN pg_catalog.jsonb_build_object('ok', true, 'reason', 'accepted', 'job_id', j.id);
  END IF;

  IF p_event IN ('rider_accept', 'rider_decline') THEN
    SELECT * INTO f FROM public.delivery_offers WHERE id = (v_args ->> 'offer_id')::uuid AND job_id = j.id FOR UPDATE;
    IF NOT FOUND THEN RETURN '{"ok":false,"reply":"invalid"}'::jsonb; END IF;
    IF f.status = 'accepted' AND j.rider_id = f.rider_id AND j.status IN ('accepted', 'picked_up') THEN
      RETURN pg_catalog.jsonb_build_object('ok', true, 'reply', 'already_yours', 'job_id', j.id);
    END IF;
    IF p_event = 'rider_accept' AND NOT private.wdj_on() THEN
      RETURN pg_catalog.jsonb_build_object('ok', false, 'reason', 'platform_off', 'reply', 'platform_off', 'job_id', j.id);
    END IF;
    -- A rider Accept after No rider (or after the offer ran out or moved) is refused (WD-F29b).
    IF f.status <> 'offered' OR j.status <> 'offered' OR f.expires_at <= now() THEN
      IF f.status = 'offered' THEN UPDATE public.delivery_offers SET status = 'expired', responded_at = now() WHERE id = f.id; END IF;
      RETURN pg_catalog.jsonb_build_object('ok', false, 'reply', 'too_late', 'job_id', j.id);
    END IF;
    IF p_event = 'rider_decline' THEN
      UPDATE public.delivery_offers SET status = 'declined', responded_at = now() WHERE id = f.id;
      -- A declined desk offer on a No rider job goes back to No rider (as when it runs out).
      UPDATE public.delivery_jobs SET status = CASE WHEN f.id = s.desk_offer_id AND s.desk_offer_from = 'no_rider' THEN 'no_rider' ELSE 'searching' END,
             version = version + 1, updated_at = now() WHERE id = j.id;
      IF f.id = s.desk_offer_id THEN
        UPDATE public.waaiio_delivery_jobs SET desk_offer_id = NULL, desk_offer_from = NULL, updated_at = now() WHERE job_id = j.id;
      END IF;
      PERFORM private.wdj_event(j.id, 'rider_declined', 'rider', f.rider_id, '{}'::jsonb);
      RETURN pg_catalog.jsonb_build_object('ok', true, 'reply', 'declined', 'job_id', j.id);
    END IF;
    IF NOT private.wdr_pool_rider_offerable(f.rider_id) THEN RETURN '{"ok":false,"reply":"invalid"}'::jsonb; END IF;
    -- The rider row after the order, the job and the offer (M613 order): two Accepts on two jobs take turns here.
    SELECT r.max_jobs INTO v_max FROM public.riders r WHERE r.id = f.rider_id FOR NO KEY UPDATE;
    SELECT pg_catalog.count(*) INTO v_live FROM public.delivery_jobs x
     WHERE x.rider_id = f.rider_id AND x.status IN ('accepted', 'picked_up', 'awaiting_code');
    IF v_live >= COALESCE(v_max, 1) THEN RETURN pg_catalog.jsonb_build_object('ok', false, 'reply', 'busy', 'job_id', j.id); END IF;
    UPDATE public.delivery_offers SET status = 'accepted', responded_at = now() WHERE id = f.id;
    UPDATE public.delivery_jobs SET status = 'accepted', rider_id = f.rider_id, rider_phone = f.rider_phone,
           rider_name = private.wdj_rider_first_name(f.rider_id), accepted_at = now(), version = version + 1, updated_at = now()
     WHERE id = j.id;
    PERFORM private.dispatch_assign_code(j.id);
    UPDATE public.waaiio_delivery_jobs SET assignment = 'rider', assign_version = j.version + 1, no_show_alerted_at = NULL,
           confirmed_by_phone_by = NULL, desk_offer_id = NULL, desk_offer_from = NULL, updated_at = now() WHERE job_id = j.id;
    PERFORM private.wdj_event(j.id, 'rider_accepted', 'rider', f.rider_id, pg_catalog.jsonb_build_object('offer_id', f.id));
    PERFORM private.dispatch_outbox_add(j.business_id, j.order_id, j.id, 'wd_rider_job', f.rider_phone, 'v' || (j.version + 1)::text);
    PERFORM private.dispatch_outbox_add(j.business_id, j.order_id, j.id, 'wd_customer_accepted', private.wdj_customer_phone(j.order_id),
      'v' || (j.version + 1)::text);
    RETURN pg_catalog.jsonb_build_object('ok', true, 'reply', 'accepted', 'job_id', j.id);
  END IF;

  IF p_event = 'courier_booked' THEN
    IF NOT (j.status IN ('searching', 'offered') OR (j.status = 'no_rider' AND s.choice IS NULL)) THEN
      RETURN pg_catalog.jsonb_build_object('ok', false, 'reason', 'not_assignable', 'status', j.status);
    END IF;
    IF v_order_status IN ('shipped', 'delivered') THEN
      RETURN pg_catalog.jsonb_build_object('ok', false, 'reason', 'order_status', 'status', v_order_status);
    END IF;
    IF (v_args ->> 'paid_by') IS NULL OR (v_args ->> 'step_up_id') IS NULL OR (v_args ->> 'company') IS NULL
       OR (v_args ->> 'booking_ref') IS NULL OR (v_args ->> 'courier_phone') IS NULL OR (v_args ->> 'receipt_path') IS NULL
       OR (v_args ->> 'cost_minor') IS NULL THEN
      RETURN '{"ok":false,"reason":"invalid"}'::jsonb;
    END IF;
    UPDATE public.delivery_offers SET status = 'withdrawn', responded_at = now() WHERE job_id = j.id AND status = 'offered';
    INSERT INTO public.waaiio_delivery_couriers (job_id, company, booking_ref, courier_phone, cost_minor, receipt_path, paid_by,
      recorded_by, step_up_id)
    VALUES (j.id, btrim(v_args ->> 'company'), btrim(v_args ->> 'booking_ref'), v_args ->> 'courier_phone',
      (v_args ->> 'cost_minor')::bigint, v_args ->> 'receipt_path', (v_args ->> 'paid_by')::uuid, p_actor_id,
      (v_args ->> 'step_up_id')::uuid)
    RETURNING id INTO v_courier;
    UPDATE public.delivery_jobs SET status = 'courier_booked', rider_name = btrim(v_args ->> 'company'), accepted_at = now(),
           version = version + 1, updated_at = now() WHERE id = j.id;
    PERFORM private.dispatch_assign_code(j.id);
    UPDATE public.waaiio_delivery_jobs SET assignment = 'courier', assign_version = j.version + 1, assigned_by = p_actor_id,
           assigned_reason = 'courier', desk_offer_id = NULL, desk_offer_from = NULL, updated_at = now() WHERE job_id = j.id;
    PERFORM private.wdj_add_admin(j.id, p_actor_id);
    PERFORM private.wdj_add_admin(j.id, (v_args ->> 'paid_by')::uuid);
    SELECT * INTO s FROM public.waaiio_delivery_jobs WHERE job_id = j.id;
    INSERT INTO public.waaiio_delivery_holds (job_id, kind, courier_id, reason, involved_admins)
    VALUES (j.id, 'courier_cost', v_courier, 'courier', s.involved_admins);
    PERFORM private.wdj_event(j.id, 'courier_booked', p_actor_kind, p_actor_id,
      pg_catalog.jsonb_build_object('courier_id', v_courier, 'cost_minor', (v_args ->> 'cost_minor')::bigint));
    RETURN pg_catalog.jsonb_build_object('ok', true, 'reason', 'courier_booked', 'job_id', j.id, 'courier_id', v_courier);
  END IF;

  IF p_event = 'picked_up' THEN
    -- The shop's pickup code (wdj_hand_over) or, for a courier, the desk after the shop confirmed by phone.
    IF j.status NOT IN ('accepted', 'courier_booked') THEN
      RETURN pg_catalog.jsonb_build_object('ok', false, 'reason', 'job_changed', 'status', j.status);
    END IF;
    -- A cancelled order is never picked up (the timer closes its job: private.wdj_order_cancelled).
    IF v_order_status = 'cancelled' THEN
      RETURN pg_catalog.jsonb_build_object('ok', false, 'reason', 'order_cancelled', 'status', j.status);
    END IF;
    PERFORM private.dispatch_mark_own_write(j.id);
    -- The locked order must move to shipped; when it can't (any other status), the job is not picked up either.
    UPDATE public.orders SET status = 'shipped', shipped_at = now() WHERE id = j.order_id AND status::text IN ('confirmed', 'processing', 'ready');
    IF NOT FOUND THEN
      RETURN pg_catalog.jsonb_build_object('ok', false, 'reason', 'order_status', 'status', j.status);
    END IF;
    UPDATE public.delivery_jobs SET status = 'picked_up', picked_up_at = now(), version = version + 1, updated_at = now() WHERE id = j.id;
    UPDATE public.delivery_job_secrets SET pickup_code = NULL, delivery_code = private.dispatch_new_code(), code_attempts = 0,
           code_locked_at = NULL, updated_at = now() WHERE job_id = j.id;
    PERFORM private.wdj_event(j.id, 'picked_up', p_actor_kind, p_actor_id, pg_catalog.jsonb_build_object('via', v_args ->> 'via'));
    IF j.rider_phone IS NOT NULL THEN
      PERFORM private.dispatch_outbox_add(j.business_id, j.order_id, j.id, 'wd_rider_picked_up', j.rider_phone, 'v' || (j.version + 1)::text);
    END IF;
    PERFORM private.dispatch_outbox_add(j.business_id, j.order_id, j.id, 'customer_on_the_way', NULL, 'v' || (j.version + 1)::text);
    RETURN pg_catalog.jsonb_build_object('ok', true, 'reason', 'handed_over', 'job_id', j.id);
  END IF;

  IF p_event = 'delivered' THEN
    IF j.status NOT IN ('picked_up', 'awaiting_code') THEN
      RETURN pg_catalog.jsonb_build_object('ok', false, 'reason', 'not_picked_up', 'status', j.status);
    END IF;
    UPDATE public.waaiio_delivery_jobs SET delivered_via = v_args ->> 'via', delivered_by = CASE WHEN p_actor_kind = 'admin' THEN p_actor_id END,
           delivered_note = v_args ->> 'note', updated_at = now() WHERE job_id = j.id;
    IF v_args ->> 'via' = 'phone' OR p_actor_kind = 'admin' THEN PERFORM private.wdj_add_admin(j.id, p_actor_id); END IF;
    PERFORM private.dispatch_mark_own_write(j.id);
    UPDATE public.orders SET status = 'delivered' WHERE id = j.order_id AND status::text = 'shipped';
    PERFORM private.wdj_close(j.id, 'delivered', 'delivered', 0);
    PERFORM private.wdj_earn(j.id, j.rider_id, 'job', s.rider_pay_minor);
    IF j.rider_phone IS NOT NULL THEN
      PERFORM private.dispatch_outbox_add(j.business_id, j.order_id, j.id, 'wd_rider_delivered', j.rider_phone, 'done');
    END IF;
    PERFORM private.dispatch_outbox_add(j.business_id, j.order_id, j.id, 'customer_delivered', NULL, 'done');
    RETURN pg_catalog.jsonb_build_object('ok', true, 'reason', 'delivered', 'reply', 'delivered', 'job_id', j.id);
  END IF;

  IF p_event = 'no_rider' THEN
    IF j.status NOT IN ('scheduled', 'searching', 'offered') THEN
      RETURN pg_catalog.jsonb_build_object('ok', false, 'reason', 'job_changed', 'status', j.status);
    END IF;
    -- A desk offer made on a No rider job: back to No rider silently (the customer was already asked; no_rider_at kept).
    IF j.status = 'offered' AND s.desk_offer_from = 'no_rider' THEN
      PERFORM private.wdj_back_to_no_rider(j.id, 'desk_no_rider', p_actor_kind, p_actor_id);
      RETURN pg_catalog.jsonb_build_object('ok', true, 'reason', 'no_rider', 'job_id', j.id);
    END IF;
    PERFORM private.wdj_no_rider(j.id, 'desk', p_actor_kind, p_actor_id);
    RETURN pg_catalog.jsonb_build_object('ok', true, 'reason', 'no_rider', 'job_id', j.id);
  END IF;

  IF p_event IN ('customer_choice', 'customer_unreachable') THEN
    -- Applies only while the job is still No rider with no choice (WD-F29b), including while a desk offer made on the
    -- No rider job is open: the answer closes the job and withdraws that offer (wdj_close), so the default never
    -- overrides it.
    IF NOT (j.status = 'no_rider' OR (j.status = 'offered' AND s.desk_offer_from = 'no_rider')) OR s.choice IS NOT NULL THEN
      RETURN pg_catalog.jsonb_build_object('ok', false, 'reply', 'too_late', 'job_id', j.id, 'status', j.status);
    END IF;
    IF p_event = 'customer_unreachable' THEN
      -- STOP, blocked, suspended or a failed template (WD-F29a): the Q5b default at once, the desk is told.
      PERFORM private.wdj_task(j.id, 'customer_unreachable', pg_catalog.jsonb_build_object('why', v_args ->> 'why'));
      PERFORM private.wdj_choose(j.id, 'pickup', 'unreachable', p_actor_kind, p_actor_id);
      RETURN pg_catalog.jsonb_build_object('ok', true, 'reply', 'default_applied', 'job_id', j.id);
    END IF;
    IF v_args ->> 'choice' NOT IN ('pickup', 'fee_back') THEN RETURN '{"ok":false,"reply":"invalid"}'::jsonb; END IF;
    PERFORM private.wdj_choose(j.id, v_args ->> 'choice', CASE WHEN p_actor_kind = 'admin' THEN 'desk' ELSE 'customer' END,
      p_actor_kind, p_actor_id);
    RETURN pg_catalog.jsonb_build_object('ok', true, 'reply', v_args ->> 'choice', 'job_id', j.id);
  END IF;

  IF p_event = 'cancel' THEN
    v_kind := v_args ->> 'kind';
    -- §3.6 table (AT-20i). Fee back in kobo; rider pay as Q7 / Q18 (c).
    IF v_kind = 'customer_before_accept' THEN
      IF NOT (j.status IN ('scheduled', 'searching', 'offered') OR (j.status = 'no_rider' AND s.choice IS NULL)) THEN
        RETURN pg_catalog.jsonb_build_object('ok', false, 'reason', 'wrong_stage', 'status', j.status);
      END IF;
      v_fee_back := s.fee_minor;
      -- Q7b: the goods money comes back in full only if the shop had not marked the order Ready; a person does it (NR7).
      IF v_order_status NOT IN ('ready') AND COALESCE(j.release_source, '') <> 'shop_ready' THEN
        PERFORM private.wdj_task(j.id, 'goods_refund', '{"goods":"full","why":"customer_cancelled_before_ready"}'::jsonb);
      END IF;
    ELSIF v_kind = 'customer_after_accept' THEN
      IF j.status NOT IN ('accepted', 'courier_booked') THEN
        RETURN pg_catalog.jsonb_build_object('ok', false, 'reason', 'wrong_stage', 'status', j.status);
      END IF;
      -- Q7: the fee minus ₦300, which is the rider's cancel_trip pay. An outside courier earns no cancel_trip pay, so
      -- the whole fee comes back (Owner decided 2026-12-14).
      v_fee_back := CASE WHEN s.assignment = 'courier' THEN s.fee_minor ELSE GREATEST(s.fee_minor - 30000, 0) END;
    ELSIF v_kind IN ('customer_after_pickup', 'door_refused') THEN
      IF j.status NOT IN ('picked_up', 'awaiting_code') THEN
        RETURN pg_catalog.jsonb_build_object('ok', false, 'reason', 'wrong_stage', 'status', j.status);
      END IF;
      v_fee_back := 0;
    ELSIF v_kind IN ('shop_cant_fulfil', 'rider_never_came') THEN
      IF NOT (j.status IN ('scheduled', 'searching', 'offered', 'accepted', 'courier_booked')
              OR (j.status = 'no_rider' AND s.choice IS NULL)) THEN
        RETURN pg_catalog.jsonb_build_object('ok', false, 'reason', 'wrong_stage', 'status', j.status);
      END IF;
      IF v_kind = 'rider_never_came' AND j.status NOT IN ('accepted', 'courier_booked') THEN
        RETURN pg_catalog.jsonb_build_object('ok', false, 'reason', 'wrong_stage', 'status', j.status);
      END IF;
      v_fee_back := s.fee_minor;
      IF v_kind = 'shop_cant_fulfil' THEN
        PERFORM private.wdj_task(j.id, 'goods_refund', '{"goods":"per_shop_route","why":"shop_cant_fulfil"}'::jsonb);
      END IF;
    ELSIF v_kind = 'lost_goods' THEN
      IF j.status NOT IN ('picked_up', 'awaiting_code') THEN
        RETURN pg_catalog.jsonb_build_object('ok', false, 'reason', 'wrong_stage', 'status', j.status);
      END IF;
      v_fee_back := s.fee_minor;
    ELSE
      RETURN '{"ok":false,"reason":"invalid"}'::jsonb;
    END IF;
    PERFORM private.wdj_event(j.id, 'cancel', p_actor_kind, p_actor_id,
      pg_catalog.jsonb_build_object('kind', v_kind, 'note', pg_catalog.left(v_args ->> 'note', 300)));
    v_rider := j.rider_id;
    PERFORM private.wdj_close(j.id, 'cancelled', v_kind, v_fee_back);
    IF v_kind = 'customer_after_accept' AND s.assignment = 'rider' THEN
      -- Capped at the fee: the rider never earns more than the customer paid for delivery.
      PERFORM private.wdj_earn(j.id, v_rider, 'cancel_trip', LEAST(30000, s.fee_minor));
    END IF;
    IF v_kind IN ('customer_after_pickup', 'door_refused') THEN
      UPDATE public.waaiio_delivery_jobs SET goods_back_due_from = now(),
             goods_back_rider_id = CASE WHEN s.assignment = 'rider' THEN v_rider END, updated_at = now() WHERE job_id = j.id;
    END IF;
    IF v_kind = 'lost_goods' THEN
      PERFORM private.wdj_task(j.id, 'claim', '{"kind":"lost"}'::jsonb);
    END IF;
    PERFORM private.wdj_auto_refund(j.id, v_fee_back, 'Waaiio Delivery cancelled: ' || v_kind);
    RETURN pg_catalog.jsonb_build_object('ok', true, 'reason', 'cancelled', 'job_id', j.id, 'fee_refund_minor', v_fee_back);
  END IF;

  IF p_event = 'goods_back' THEN
    -- Q18 (c): the rider earns the job's normal pay once a person confirms the goods are back at the shop.
    IF s.goods_back_due_from IS NULL OR s.goods_back_at IS NOT NULL THEN
      RETURN pg_catalog.jsonb_build_object('ok', false, 'reason', 'not_waiting', 'job_id', j.id);
    END IF;
    UPDATE public.waaiio_delivery_jobs SET goods_back_at = now(), goods_back_by = p_actor_id, updated_at = now() WHERE job_id = j.id;
    UPDATE public.waaiio_delivery_desk_tasks SET status = 'done', done_by = p_actor_id, done_at = now(), done_note = 'goods back'
     WHERE job_id = j.id AND kind IN ('goods_back_overdue', 'goods_back_decide') AND status = 'open';
    PERFORM private.wdj_event(j.id, 'goods_back', p_actor_kind, p_actor_id, '{}'::jsonb);
    PERFORM private.wdj_earn(j.id, s.goods_back_rider_id, 'job', s.rider_pay_minor);
    RETURN pg_catalog.jsonb_build_object('ok', true, 'reason', 'goods_back', 'job_id', j.id);
  END IF;

  IF p_event = 'reoffer' THEN
    -- WD-F32: the desk takes the job back from a rider who did not come; the rider is told (W-D65).
    IF j.status NOT IN ('accepted', 'offered') THEN
      RETURN pg_catalog.jsonb_build_object('ok', false, 'reason', 'job_changed', 'status', j.status);
    END IF;
    -- Taking back a desk offer made on a No rider job returns it to No rider, like a decline or an expiry: the
    -- customer's question stays open, no second message, no_rider_at kept.
    IF j.status = 'offered' AND s.desk_offer_from = 'no_rider' THEN
      PERFORM private.wdj_back_to_no_rider(j.id, 'reoffer', p_actor_kind, p_actor_id);
      RETURN pg_catalog.jsonb_build_object('ok', true, 'reason', 'no_rider', 'job_id', j.id);
    END IF;
    UPDATE public.delivery_offers SET status = 'withdrawn', responded_at = now()
     WHERE job_id = j.id AND status IN ('offered', 'accepted');
    UPDATE public.delivery_jobs SET status = 'searching', rider_id = NULL, rider_phone = NULL, rider_name = NULL, accepted_at = NULL,
           version = version + 1, updated_at = now() WHERE id = j.id;
    UPDATE public.delivery_job_secrets SET pickup_code = NULL, updated_at = now() WHERE job_id = j.id;
    UPDATE public.waaiio_delivery_jobs SET assignment = NULL, assign_version = NULL, confirmed_by_phone_by = NULL, desk_offer_id = NULL,
           desk_offer_from = NULL, updated_at = now()
     WHERE job_id = j.id;
    PERFORM private.wdj_event(j.id, 'reoffer', p_actor_kind, p_actor_id,
      pg_catalog.jsonb_build_object('rider_id', j.rider_id, 'note', pg_catalog.left(v_args ->> 'note', 300)));
    IF j.status = 'accepted' AND j.rider_phone IS NOT NULL THEN
      PERFORM private.dispatch_outbox_add(j.business_id, j.order_id, j.id, 'wd_rider_moved', j.rider_phone, 'v' || (j.version + 1)::text);
    END IF;
    RETURN pg_catalog.jsonb_build_object('ok', true, 'reason', 'searching', 'job_id', j.id);
  END IF;

  IF p_event = 'extend_wait' THEN
    v_minutes := COALESCE((v_args ->> 'minutes')::integer, 0);
    IF j.status NOT IN ('searching', 'offered') THEN RETURN '{"ok":false,"reason":"wrong_stage"}'::jsonb; END IF;
    IF v_minutes NOT BETWEEN 5 AND 60 OR s.desk_extra_minutes + v_minutes > 240 THEN RETURN '{"ok":false,"reason":"invalid"}'::jsonb; END IF;
    UPDATE public.waaiio_delivery_jobs SET desk_extra_minutes = desk_extra_minutes + v_minutes, updated_at = now() WHERE job_id = j.id;
    PERFORM private.wdj_event(j.id, 'extend_wait', p_actor_kind, p_actor_id, pg_catalog.jsonb_build_object('minutes', v_minutes));
    RETURN pg_catalog.jsonb_build_object('ok', true, 'reason', 'extended', 'job_id', j.id);
  END IF;

  RETURN '{"ok":false,"reason":"invalid_event"}'::jsonb;
END;
$$;

-- ════════════════════════════════════════════════════════════════════════════
-- §3b. Entry points (SECURITY DEFINER). Each takes the order lock, then the job lock (step 1 lock order).
-- ════════════════════════════════════════════════════════════════════════════

-- Lock the order then the job of a pool job. Returns false when the job is not a pool job.
CREATE OR REPLACE FUNCTION private.wdj_lock(p_job_id uuid)
RETURNS boolean LANGUAGE plpgsql SECURITY INVOKER SET search_path = '' AS $$
BEGIN
  PERFORM 1 FROM public.orders o WHERE o.id = (SELECT j.order_id FROM public.delivery_jobs j WHERE j.id = p_job_id) FOR UPDATE;
  PERFORM 1 FROM public.delivery_jobs j WHERE j.id = p_job_id AND j.source = 'pool_order' FOR UPDATE;
  IF NOT FOUND THEN RETURN false; END IF;
  PERFORM 1 FROM public.waaiio_delivery_jobs w WHERE w.job_id = p_job_id FOR UPDATE;
  RETURN true;
END;
$$;

-- The order was cancelled (order and job locked by the caller): before pickup the job closes as "Can't fulfil"
-- (WD-F25b: full fee back, goods refund a desk task); after pickup the desk is asked. NULL when the order is not
-- cancelled or the job is already past both. Run by wdj_reconcile and by the per-minute wdj_tick, so an order
-- cancelled while courier_booked (which the M599 order watch does not queue) is closed within a minute.
CREATE OR REPLACE FUNCTION private.wdj_order_cancelled(p_job_id uuid)
RETURNS text LANGUAGE plpgsql SECURITY INVOKER SET search_path = '' AS $$
DECLARE j public.delivery_jobs%ROWTYPE; v_status text; v_r jsonb;
BEGIN
  SELECT * INTO j FROM public.delivery_jobs WHERE id = p_job_id;
  SELECT o.status::text INTO v_status FROM public.orders o WHERE o.id = j.order_id;
  IF v_status IS DISTINCT FROM 'cancelled' THEN RETURN NULL; END IF;
  IF j.status IN ('scheduled', 'searching', 'offered', 'accepted', 'courier_booked')
     OR (j.status = 'no_rider' AND NOT EXISTS (SELECT 1 FROM public.waaiio_delivery_jobs w WHERE w.job_id = j.id AND w.choice IS NOT NULL)) THEN
    v_r := private.wdj_apply(j.id, 'cancel', 'shop', NULL,
      '{"kind":"shop_cant_fulfil","note":"shop cancelled the order","from":"order"}'::jsonb);
    RETURN 'closed:shop_cant_fulfil';
  END IF;
  IF j.status IN ('picked_up', 'awaiting_code') THEN
    PERFORM private.wdj_task(j.id, 'cancelled_after_pickup', '{}'::jsonb);
    RETURN 'desk';
  END IF;
  RETURN NULL;
END;
$$;

-- S7 for Waaiio Delivery orders (called through the dispatch_reconcile wrapper): create the pool job for a paid
-- order, apply its timers, release on Ready, and "Can't fulfil" when the shop cancels before pickup (WD-F25b).
-- The job of an order paid while the switch was on is still created after it goes off, so its fee has a way back
-- (no release while off: the release deadline takes it to No rider and the customer's choice refunds the fee).
CREATE OR REPLACE FUNCTION private.wdj_reconcile(p_order_id uuid)
RETURNS text LANGUAGE plpgsql SECURITY DEFINER SET search_path = '' AS $$
DECLARE o record; j public.delivery_jobs%ROWTYPE; v_job uuid; v_r jsonb; v_c text;
BEGIN
  SELECT x.id, x.status::text AS status INTO o FROM public.orders x WHERE x.id = p_order_id FOR UPDATE;
  IF NOT FOUND THEN RETURN 'no_order'; END IF;
  IF NOT EXISTS (SELECT 1 FROM public.waaiio_delivery_orders w WHERE w.order_id = o.id) THEN RETURN 'not_waaiio_delivery'; END IF;
  SELECT * INTO j FROM public.delivery_jobs x WHERE x.order_id = o.id AND x.source = 'pool_order'
   ORDER BY x.created_at DESC LIMIT 1 FOR UPDATE;
  IF NOT FOUND THEN
    -- One pool job per paid order, created at payment success (no restart: a closed job is final). An order the shop
    -- cancelled before its job was created still gets the job, closed at once as "Can't fulfil" (full fee back, the
    -- goods refund a desk task). Shipped or delivered can't come first: the orders guard refuses them for a paid order
    -- with no job yet.
    IF o.status NOT IN ('confirmed', 'processing', 'ready', 'cancelled') THEN RETURN 'nothing'; END IF;
    v_job := private.wdj_create(o.id, o.status);
    IF v_job IS NULL THEN RETURN 'not_paid'; END IF;
    v_c := private.wdj_order_cancelled(v_job);
    IF v_c IS NOT NULL THEN RETURN 'created:' || v_c; END IF;
    PERFORM private.wdj_timers(v_job);
    RETURN 'created';
  END IF;
  PERFORM 1 FROM public.waaiio_delivery_jobs w WHERE w.job_id = j.id FOR UPDATE;
  -- A committed cancellation first, then the timers (a passed deadline never hides the shop's cancel).
  v_c := private.wdj_order_cancelled(j.id);
  IF v_c IS NOT NULL THEN RETURN v_c; END IF;
  PERFORM private.wdj_timers(j.id);
  SELECT * INTO j FROM public.delivery_jobs WHERE id = j.id;
  IF o.status = 'ready' AND j.status = 'scheduled' THEN
    v_r := private.wdj_apply(j.id, 'release', 'shop', NULL, '{"source":"shop_ready"}'::jsonb);
    RETURN 'release:' || (v_r ->> 'reason');
  END IF;
  IF j.status IN ('scheduled', 'searching', 'offered', 'accepted', 'courier_booked', 'picked_up', 'awaiting_code')
     AND NOT private.dispatch_paid_proof(o.id) THEN
    PERFORM private.wdj_task(j.id, 'proof_gone', '{}'::jsonb);
  END IF;
  RETURN 'agree';
END;
$$;

-- The per-minute timer: due pool jobs, paid orders whose job is missing, and goods-back waits. The job of a paid order
-- is created by the order watch (M599 orders_dispatch_watch → dispatch_reconcile → wdj_reconcile) or, failing that,
-- by this list's 'order' rows (the cron calls svc_wdj_reconcile).
CREATE OR REPLACE FUNCTION private.wdj_due(p_limit integer)
RETURNS TABLE (kind text, id uuid) LANGUAGE sql STABLE SECURITY DEFINER SET search_path = '' AS $$
  -- Least recently looked-at first (wdj_tick stamps ticked_at), so a batch of jobs with nothing due never starves newer ones.
  (SELECT 'job'::text, j.id FROM public.delivery_jobs j JOIN public.waaiio_delivery_jobs w ON w.job_id = j.id
    WHERE j.source = 'pool_order' AND j.status IN ('scheduled', 'searching', 'offered', 'accepted', 'courier_booked', 'no_rider')
    ORDER BY w.ticked_at NULLS FIRST, j.updated_at LIMIT GREATEST(1, LEAST(COALESCE(p_limit, 200), 1000)))
  UNION ALL
  (SELECT 'job'::text, w.job_id FROM public.waaiio_delivery_jobs w
    WHERE w.goods_back_due_from IS NOT NULL AND w.goods_back_at IS NULL
    ORDER BY w.ticked_at NULLS FIRST, w.goods_back_due_from LIMIT GREATEST(1, LEAST(COALESCE(p_limit, 200), 1000)))
  UNION ALL
  (SELECT 'order'::text, l.order_id FROM public.waaiio_delivery_ledger l
    WHERE NOT EXISTS (SELECT 1 FROM public.delivery_jobs j WHERE j.order_id = l.order_id AND j.source = 'pool_order')
      AND l.collected_at > now() - interval '2 days'
    ORDER BY l.collected_at LIMIT GREATEST(1, LEAST(COALESCE(p_limit, 200), 1000)))
$$;

-- One due job: the order's status first (a cancelled order closes the job, as wdj_reconcile does), then its timers.
CREATE OR REPLACE FUNCTION private.wdj_tick(p_job_id uuid)
RETURNS text LANGUAGE plpgsql SECURITY DEFINER SET search_path = '' AS $$
DECLARE v_t text;
BEGIN
  IF NOT private.wdj_lock(p_job_id) THEN RETURN 'not_pool'; END IF;
  UPDATE public.waaiio_delivery_jobs SET ticked_at = now() WHERE job_id = p_job_id;
  -- A committed cancellation first, then the timers (as wdj_reconcile).
  v_t := private.wdj_order_cancelled(p_job_id);
  IF v_t IS NOT NULL THEN RETURN v_t; END IF;
  RETURN private.wdj_timers(p_job_id);
END;
$$;

-- A pool rider's tap on Waaiio's number (button id wdj:<offer token>:acc|dec). The tap must answer a message
-- Waaiio sent to this number about this offer (step 1 F34).
CREATE OR REPLACE FUNCTION private.wdj_rider_tap(p_offer_token uuid, p_phone text, p_action text, p_context_message_id text)
RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path = '' AS $$
DECLARE f public.delivery_offers%ROWTYPE;
BEGIN
  IF p_action NOT IN ('accept', 'decline') THEN RETURN '{"ok":false,"reply":"invalid"}'::jsonb; END IF;
  SELECT o.* INTO f FROM public.delivery_offers o JOIN public.delivery_jobs j ON j.id = o.job_id
   WHERE o.offer_token = p_offer_token AND j.source = 'pool_order';
  IF NOT FOUND OR f.rider_phone IS DISTINCT FROM p_phone THEN RETURN '{"ok":false,"reply":"invalid"}'::jsonb; END IF;
  IF NOT EXISTS (SELECT 1 FROM public.delivery_message_refs m WHERE m.meta_message_id = p_context_message_id
                   AND m.recipient_phone = p_phone AND m.offer_id = f.id) THEN
    RETURN '{"ok":false,"reply":"invalid"}'::jsonb;
  END IF;
  IF NOT private.wdj_lock(f.job_id) THEN RETURN '{"ok":false,"reply":"invalid"}'::jsonb; END IF;
  RETURN private.wdj_apply(f.job_id, CASE WHEN p_action = 'accept' THEN 'rider_accept' ELSE 'rider_decline' END, 'rider', f.rider_id,
    pg_catalog.jsonb_build_object('offer_id', f.id));
END;
$$;

-- A pool rider sends the customer's 4-digit code to Waaiio's number (WD-F28). With one picked-up pool job on this
-- number the code is checked for it. With several (M613 max jobs), the code is the job selector: it delivers the one
-- job whose code it is; a code that is no job's counts as a wrong try on each of them (5 lock a job and the desk is
-- asked, AT-22). Never a guess between two jobs: two equal codes go to the desk.
CREATE OR REPLACE FUNCTION private.wdj_rider_code(p_phone text, p_code text)
RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path = '' AS $$
DECLARE v_jobs uuid[]; v_job uuid; v_hits uuid[] := '{}'; v_r jsonb; v_left integer;
BEGIN
  IF p_phone IS NULL OR p_code IS NULL OR p_code !~ '^[0-9]{4}$' THEN RETURN '{"ok":false,"reply":"not_awaiting"}'::jsonb; END IF;
  SELECT pg_catalog.array_agg(j.id ORDER BY j.id) INTO v_jobs FROM public.delivery_jobs j
   WHERE j.source = 'pool_order' AND j.rider_phone = p_phone AND j.status IN ('picked_up', 'awaiting_code');
  IF v_jobs IS NULL THEN RETURN '{"ok":false,"reply":"not_awaiting"}'::jsonb; END IF;
  IF cardinality(v_jobs) = 1 THEN
    RETURN private.wdj_check_code(v_jobs[1], p_code, 'rider', (SELECT j.rider_id FROM public.delivery_jobs j WHERE j.id = v_jobs[1]));
  END IF;
  -- Several: lock each job (order, then job, in id order) and compare the code with each one's.
  FOREACH v_job IN ARRAY v_jobs LOOP
    IF private.wdj_lock(v_job) AND EXISTS (SELECT 1 FROM public.delivery_job_secrets x JOIN public.delivery_jobs j ON j.id = x.job_id
         WHERE x.job_id = v_job AND j.status IN ('picked_up', 'awaiting_code') AND x.code_locked_at IS NULL
           AND x.delivery_code IS NOT NULL AND x.delivery_code = p_code) THEN
      v_hits := v_hits || v_job;
    END IF;
  END LOOP;
  IF cardinality(v_hits) = 1 THEN
    RETURN private.wdj_check_code(v_hits[1], p_code, 'rider', (SELECT j.rider_id FROM public.delivery_jobs j WHERE j.id = v_hits[1]));
  END IF;
  IF cardinality(v_hits) > 1 THEN
    FOREACH v_job IN ARRAY v_hits LOOP PERFORM private.wdj_task(v_job, 'code_locked', '{"why":"same_code"}'::jsonb); END LOOP;
    RETURN pg_catalog.jsonb_build_object('ok', false, 'reply', 'several_jobs', 'job_ids', pg_catalog.to_jsonb(v_hits));
  END IF;
  -- No job's code: a wrong try on each job still open for a code.
  FOREACH v_job IN ARRAY v_jobs LOOP
    v_r := private.wdj_check_code(v_job, p_code, 'rider', (SELECT j.rider_id FROM public.delivery_jobs j WHERE j.id = v_job));
    IF v_r ->> 'reply' = 'code_wrong' THEN v_left := LEAST(COALESCE(v_left, 5), (v_r ->> 'tries_left')::integer); END IF;
  END LOOP;
  IF v_left IS NULL THEN
    RETURN pg_catalog.jsonb_build_object('ok', false, 'reply', 'code_locked', 'job_ids', pg_catalog.to_jsonb(v_jobs));
  END IF;
  RETURN pg_catalog.jsonb_build_object('ok', false, 'reply', 'code_wrong', 'tries_left', v_left, 'job_ids', pg_catalog.to_jsonb(v_jobs));
END;
$$;

-- The delivery-code check (rider on WhatsApp, or the desk for a courier). Locks inside.
CREATE OR REPLACE FUNCTION private.wdj_check_code(p_job_id uuid, p_code text, p_actor_kind text, p_actor_id uuid,
  p_note text DEFAULT NULL)
RETURNS jsonb LANGUAGE plpgsql SECURITY INVOKER SET search_path = '' AS $$
DECLARE j public.delivery_jobs%ROWTYPE; v_sec public.delivery_job_secrets%ROWTYPE;
BEGIN
  -- Code-entry validation: exactly 4 digits, else nothing happens (no try counted).
  IF p_code IS NULL OR p_code !~ '^[0-9]{4}$' THEN RETURN '{"ok":false,"reason":"invalid_code","reply":"invalid_code"}'::jsonb; END IF;
  IF NOT private.wdj_lock(p_job_id) THEN RETURN '{"ok":false,"reply":"not_awaiting"}'::jsonb; END IF;
  SELECT * INTO j FROM public.delivery_jobs WHERE id = p_job_id;
  IF j.status NOT IN ('picked_up', 'awaiting_code') THEN RETURN '{"ok":false,"reply":"not_awaiting"}'::jsonb; END IF;
  SELECT * INTO v_sec FROM public.delivery_job_secrets WHERE job_id = j.id FOR UPDATE;
  IF v_sec.code_locked_at IS NOT NULL THEN RETURN pg_catalog.jsonb_build_object('ok', false, 'reply', 'code_locked', 'job_id', j.id); END IF;
  IF v_sec.delivery_code IS NULL OR v_sec.delivery_code IS DISTINCT FROM p_code THEN
    UPDATE public.delivery_job_secrets SET code_attempts = code_attempts + 1, updated_at = now() WHERE job_id = j.id;
    PERFORM private.wdj_event(j.id, 'code_wrong', p_actor_kind, p_actor_id, '{}'::jsonb);
    IF v_sec.code_attempts + 1 >= 5 THEN
      UPDATE public.delivery_job_secrets SET code_locked_at = now() WHERE job_id = j.id;
      PERFORM private.wdj_task(j.id, 'code_locked', '{}'::jsonb);
      PERFORM private.wdj_event(j.id, 'code_locked', p_actor_kind, p_actor_id, '{}'::jsonb);
      RETURN pg_catalog.jsonb_build_object('ok', false, 'reply', 'code_locked', 'job_id', j.id);
    END IF;
    RETURN pg_catalog.jsonb_build_object('ok', false, 'reply', 'code_wrong', 'tries_left', 5 - (v_sec.code_attempts + 1), 'job_id', j.id);
  END IF;
  RETURN private.wdj_apply(j.id, 'delivered', p_actor_kind, p_actor_id, pg_catalog.jsonb_build_object('via', 'code', 'note', p_note));
END;
$$;

-- The customer's answer to W-D20 (button id wdc:<customer token>:p|f), from the order's own phone number.
CREATE OR REPLACE FUNCTION private.wdj_customer_tap(p_customer_token text, p_phone text, p_choice text)
RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path = '' AS $$
DECLARE v_job uuid;
BEGIN
  IF p_choice NOT IN ('pickup', 'fee_back') THEN RETURN '{"ok":false,"reply":"invalid"}'::jsonb; END IF;
  SELECT s.job_id INTO v_job FROM public.delivery_job_secrets s JOIN public.delivery_jobs j ON j.id = s.job_id
   WHERE s.customer_token = p_customer_token AND j.source = 'pool_order';
  IF v_job IS NULL OR private.wdj_customer_phone((SELECT j.order_id FROM public.delivery_jobs j WHERE j.id = v_job))
       IS DISTINCT FROM p_phone THEN
    RETURN '{"ok":false,"reply":"invalid"}'::jsonb;
  END IF;
  IF NOT private.wdj_lock(v_job) THEN RETURN '{"ok":false,"reply":"invalid"}'::jsonb; END IF;
  RETURN private.wdj_apply(v_job, 'customer_choice', 'customer', NULL, pg_catalog.jsonb_build_object('choice', p_choice));
END;
$$;

-- The customer could not be asked (WD-F29a): called by the sender on STOP, blocked, suspended or a failed template.
CREATE OR REPLACE FUNCTION private.wdj_customer_unreachable(p_job_id uuid, p_why text)
RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path = '' AS $$
BEGIN
  IF p_why NOT IN ('stop', 'blocked', 'suspended', 'template_failed', 'no_phone') THEN RETURN '{"ok":false,"reason":"invalid"}'::jsonb; END IF;
  IF NOT private.wdj_lock(p_job_id) THEN RETURN '{"ok":false,"reason":"not_pool_job"}'::jsonb; END IF;
  RETURN private.wdj_apply(p_job_id, 'customer_unreachable', 'system', NULL, pg_catalog.jsonb_build_object('why', p_why));
END;
$$;

-- The exact text a desk step-up is bound to (lib/waaiio-delivery/desk-step-up.ts deskStepUpParams, hashed there as
-- sha256(stableStringify(params))): action, job_id and note, plus the arguments the action acts on, keys in byte
-- order, values as sent (JSON text). confirm_by_phone: rider_id; courier_booked: company, booking_ref, courier_phone,
-- cost_minor, receipt_path, paid_by; cancel: kind; customer_choice: choice; claim_open: kind, reported_by,
-- goods_value_minor; claim_decide: claim_id, decision; clear_hold: hold_id, decision; task_done: task_id. A changed argument is a
-- different step-up (step_up_invalid), as M609 binds a refund's amount. A delivery code is never bound (never stored).
CREATE OR REPLACE FUNCTION private.wdj_desk_step_up_text(p_action text, p_job_id uuid, p_note text, p_args jsonb)
RETURNS text LANGUAGE sql IMMUTABLE SECURITY INVOKER SET search_path = '' AS $$
  SELECT '{' || pg_catalog.string_agg(pg_catalog.to_json(x.k)::text || ':' || x.v, ',' ORDER BY x.k COLLATE "C") || '}'
    FROM (SELECT 'action' AS k, pg_catalog.to_json(p_action)::text AS v
          UNION ALL SELECT 'job_id', pg_catalog.to_json(p_job_id::text)::text
          UNION ALL SELECT 'note', pg_catalog.to_json(p_note)::text
          UNION ALL SELECT e.key, e.value::text FROM pg_catalog.jsonb_each(COALESCE(p_args, '{}'::jsonb)) e
           WHERE e.key = ANY (CASE p_action
                                WHEN 'confirm_by_phone' THEN ARRAY['rider_id']
                                WHEN 'courier_booked' THEN ARRAY['company', 'booking_ref', 'courier_phone', 'cost_minor',
                                                                  'receipt_path', 'paid_by']
                                WHEN 'cancel' THEN ARRAY['kind']
                                WHEN 'customer_choice' THEN ARRAY['choice']
                                WHEN 'claim_open' THEN ARRAY['kind', 'reported_by', 'goods_value_minor']
                                WHEN 'claim_decide' THEN ARRAY['claim_id', 'decision']
                                WHEN 'clear_hold' THEN ARRAY['hold_id', 'decision']
                                WHEN 'task_done' THEN ARRAY['task_id']
                                ELSE ARRAY[]::text[] END)) x
$$;

-- One desk action (WD-F30–F32, F38, F42), audited by its caller private.wdj_desk whatever the answer. Actions marked †
-- consume a step-up bound by private.wdj_desk_step_up_text and need a note: † confirm_by_phone, † courier_booked,
-- † picked_up (a courier's pickup the shop confirmed by phone, without the pickup code), † delivered_code (a code the
-- desk types in: recorded as the admin's delivery and added to the job's admins; unlike delivered_phone the rider's pay is not held), † delivered_phone, † no_rider, † cancel,
-- † customer_choice, † goods_back (records the rider's pay), † claim_open, † claim_decide, † clear_hold, † task_done.
-- offer and reoffer need a note. reveal is audited only and never shows the delivery code (Owner decided 2026-12-14).
CREATE OR REPLACE FUNCTION private.wdj_desk_act(p_admin_id uuid, p_session_id text, p_step_up_id uuid, p_job_id uuid, p_action text,
  p_args jsonb)
RETURNS jsonb LANGUAGE plpgsql SECURITY INVOKER SET search_path = '' AS $$
DECLARE
  v_args jsonb := COALESCE(p_args, '{}'::jsonb);
  v_note text := pg_catalog.btrim(COALESCE(v_args ->> 'note', ''));
  v_r jsonb;
  v_claim public.waaiio_delivery_claims%ROWTYPE;
  v_hold public.waaiio_delivery_holds%ROWTYPE;
  v_task public.waaiio_delivery_desk_tasks%ROWTYPE;
  v_id uuid;
  v_s public.waaiio_delivery_jobs%ROWTYPE;
  v_earning uuid;
  v_total bigint;
  v_rider uuid;
  v_currency text;
BEGIN
  IF p_admin_id IS NULL OR p_job_id IS NULL OR p_action IS NULL OR p_action NOT IN ('offer', 'confirm_by_phone', 'courier_booked',
       'picked_up', 'delivered_code', 'delivered_phone', 'no_rider', 'customer_choice', 'cancel', 'goods_back', 'reoffer',
       'extend_wait', 'claim_open', 'claim_decide', 'clear_hold', 'task_done', 'reveal') THEN
    RETURN '{"ok":false,"reason":"invalid"}'::jsonb;
  END IF;
  IF p_action IN ('confirm_by_phone', 'courier_booked', 'picked_up', 'delivered_code', 'delivered_phone', 'no_rider', 'cancel',
                  'customer_choice', 'goods_back', 'claim_open', 'claim_decide', 'clear_hold', 'task_done') THEN
    -- A claim's note is its description (10 to 1000 characters, checked below); every other note 3 to 300.
    IF length(v_note) NOT BETWEEN 3 AND (CASE WHEN p_action = 'claim_open' THEN 1000 ELSE 300 END) THEN
      RETURN '{"ok":false,"reason":"note_required"}'::jsonb;
    END IF;
    PERFORM private.consume_admin_step_up(p_step_up_id, p_admin_id, p_session_id, 'delivery_desk_action', p_job_id::text,
      private.wdj_desk_step_up_text(p_action, p_job_id, v_note, v_args));
  END IF;
  IF p_action IN ('offer', 'reoffer') AND length(v_note) NOT BETWEEN 3 AND 300 THEN
    RETURN '{"ok":false,"reason":"note_required"}'::jsonb;
  END IF;
  IF NOT private.wdj_lock(p_job_id) THEN RETURN '{"ok":false,"reason":"not_pool_job"}'::jsonb; END IF;

  IF p_action = 'offer' THEN
    v_r := private.wdj_apply(p_job_id, 'desk_offer', 'admin', p_admin_id, v_args || pg_catalog.jsonb_build_object('reason', v_note));
  ELSIF p_action = 'confirm_by_phone' THEN
    v_r := private.wdj_apply(p_job_id, 'desk_confirm_by_phone', 'admin', p_admin_id, v_args || pg_catalog.jsonb_build_object('reason', v_note));
  ELSIF p_action = 'courier_booked' THEN
    v_r := private.wdj_apply(p_job_id, 'courier_booked', 'admin', p_admin_id, v_args || pg_catalog.jsonb_build_object('step_up_id', p_step_up_id));
  ELSIF p_action = 'picked_up' THEN
    -- A courier pickup the shop confirmed to the desk by phone (a rider's pickup always needs the shop's code).
    IF NOT EXISTS (SELECT 1 FROM public.waaiio_delivery_jobs w WHERE w.job_id = p_job_id AND w.assignment = 'courier') THEN
      RETURN '{"ok":false,"reason":"shop_enters_code"}'::jsonb;
    END IF;
    v_r := private.wdj_apply(p_job_id, 'picked_up', 'admin', p_admin_id, pg_catalog.jsonb_build_object('via', 'desk', 'note', v_note));
  ELSIF p_action = 'delivered_code' THEN
    v_r := private.wdj_check_code(p_job_id, v_args ->> 'code', 'admin', p_admin_id, v_note);
  ELSIF p_action = 'delivered_phone' THEN
    v_r := private.wdj_apply(p_job_id, 'delivered', 'admin', p_admin_id, pg_catalog.jsonb_build_object('via', 'phone', 'note', v_note));
  ELSIF p_action = 'no_rider' THEN
    v_r := private.wdj_apply(p_job_id, 'no_rider', 'admin', p_admin_id, pg_catalog.jsonb_build_object('note', v_note));
  ELSIF p_action = 'customer_choice' THEN
    v_r := private.wdj_apply(p_job_id, 'customer_choice', 'admin', p_admin_id, pg_catalog.jsonb_build_object('choice', v_args ->> 'choice'));
  ELSIF p_action = 'cancel' THEN
    v_r := private.wdj_apply(p_job_id, 'cancel', 'admin', p_admin_id, pg_catalog.jsonb_build_object('kind', v_args ->> 'kind', 'note', v_note));
  ELSIF p_action = 'goods_back' THEN
    v_r := private.wdj_apply(p_job_id, 'goods_back', 'admin', p_admin_id, pg_catalog.jsonb_build_object('note', v_note));
  ELSIF p_action = 'reoffer' THEN
    v_r := private.wdj_apply(p_job_id, 'reoffer', 'admin', p_admin_id, pg_catalog.jsonb_build_object('note', v_note));
  ELSIF p_action = 'extend_wait' THEN
    v_r := private.wdj_apply(p_job_id, 'extend_wait', 'admin', p_admin_id, v_args);
  ELSIF p_action = 'claim_open' THEN
    IF v_args ->> 'kind' NOT IN ('damaged', 'lost', 'not_delivered', 'wrong_item', 'other')
       OR v_args ->> 'reported_by' NOT IN ('customer', 'shop', 'rider', 'desk') OR length(v_note) NOT BETWEEN 10 AND 1000 THEN
      RETURN '{"ok":false,"reason":"invalid"}'::jsonb;
    END IF;
    -- A claim is about a job that has ended (delivered, or closed); a live job is handled by its own actions.
    IF NOT EXISTS (SELECT 1 FROM public.delivery_jobs j WHERE j.id = p_job_id AND j.status IN ('delivered', 'cancelled')) THEN
      RETURN '{"ok":false,"reason":"job_live"}'::jsonb;
    END IF;
    -- Damaged goods are reported within 2 hours of delivery (Q15).
    IF v_args ->> 'kind' = 'damaged' AND NOT EXISTS (SELECT 1 FROM public.delivery_jobs j WHERE j.id = p_job_id
         AND j.status = 'delivered' AND j.delivered_at > now() - interval '2 hours') THEN
      RETURN '{"ok":false,"reason":"damage_window_passed"}'::jsonb;
    END IF;
    INSERT INTO public.waaiio_delivery_claims (job_id, order_id, business_id, kind, reported_by, goods_value_minor, details, opened_by)
    SELECT j.id, j.order_id, j.business_id, v_args ->> 'kind', v_args ->> 'reported_by', (v_args ->> 'goods_value_minor')::bigint,
           v_note, p_admin_id FROM public.delivery_jobs j WHERE j.id = p_job_id
    RETURNING id INTO v_id;
    PERFORM private.wdj_task(p_job_id, 'claim', pg_catalog.jsonb_build_object('claim_id', v_id, 'kind', v_args ->> 'kind'));
    PERFORM private.wdj_event(p_job_id, 'claim_opened', 'admin', p_admin_id, pg_catalog.jsonb_build_object('claim_id', v_id, 'kind', v_args ->> 'kind'));
    v_r := pg_catalog.jsonb_build_object('ok', true, 'reason', 'claim_opened', 'claim_id', v_id);
  ELSIF p_action = 'claim_decide' THEN
    SELECT * INTO v_claim FROM public.waaiio_delivery_claims WHERE id = (v_args ->> 'claim_id')::uuid AND job_id = p_job_id FOR UPDATE;
    IF NOT FOUND OR v_claim.status <> 'open' OR v_args ->> 'decision' NOT IN ('accepted', 'rejected') THEN
      RETURN '{"ok":false,"reason":"invalid"}'::jsonb;
    END IF;
    IF NOT EXISTS (SELECT 1 FROM public.delivery_jobs j WHERE j.id = p_job_id AND j.status IN ('delivered', 'cancelled')) THEN
      RETURN '{"ok":false,"reason":"job_live"}'::jsonb;
    END IF;
    UPDATE public.waaiio_delivery_claims SET status = v_args ->> 'decision', decided_by = p_admin_id, decided_at = now(),
           decision_note = v_note,
           shop_compensation = CASE WHEN v_args ->> 'decision' = 'accepted' AND v_claim.kind IN ('damaged', 'lost')
                                    THEN 'awaiting_owner_decision' ELSE 'not_applicable' END
     WHERE id = v_claim.id;
    PERFORM private.wdj_event(p_job_id, 'claim_decided', 'admin', p_admin_id,
      pg_catalog.jsonb_build_object('claim_id', v_claim.id, 'decision', v_args ->> 'decision', 'kind', v_claim.kind));
    IF v_args ->> 'decision' = 'accepted' AND v_claim.kind IN ('damaged', 'lost', 'not_delivered') THEN
      -- WD-F36e/f: the delivery fee back (automatic, NR7) and the goods money back by a person (NR7). Shop compensation:
      -- TODO(Owner Q10) — recorded as awaiting the Owner's decision, no money moves here.
      SELECT * INTO v_s FROM public.waaiio_delivery_jobs WHERE job_id = p_job_id;
      PERFORM private.wdj_auto_refund(p_job_id, v_s.fee_minor, 'Waaiio Delivery claim accepted: ' || v_claim.kind);
      PERFORM private.wdj_task(p_job_id, 'goods_refund', pg_catalog.jsonb_build_object('goods', 'full', 'why', 'claim_' || v_claim.kind));
      -- "Not delivered", on a delivered or a cancelled job (Owner decided 2026-12-14, "Cancelled jobs too"): any job
      -- pay the rider has (e.g. goods-back pay) is held until the desk decides who was at fault;
      -- a different admin releases it or cancels it (clear_hold). The two-person list adds the admin who decided.
      IF v_claim.kind = 'not_delivered' THEN
        SELECT e.id INTO v_earning FROM public.rider_earnings e WHERE e.job_id = p_job_id AND e.kind = 'job';
        IF v_earning IS NOT NULL THEN
          INSERT INTO public.waaiio_delivery_holds (job_id, kind, earning_id, reason, involved_admins)
          VALUES (p_job_id, 'rider_pay', v_earning, 'claim_not_delivered',
            ARRAY(SELECT DISTINCT x FROM pg_catalog.unnest(pg_catalog.array_append(v_s.involved_admins, p_admin_id)) x))
          ON CONFLICT (kind, reason, COALESCE(earning_id, courier_id)) DO NOTHING;
          -- Logged only when a hold was put on (a second accepted claim after a cleared hold adds none).
          IF FOUND THEN
            PERFORM private.wdj_event(p_job_id, 'rider_pay_held', 'admin', p_admin_id,
              pg_catalog.jsonb_build_object('claim_id', v_claim.id, 'earning_id', v_earning));
          END IF;
        END IF;
      END IF;
      IF v_claim.kind IN ('damaged', 'lost') THEN
        PERFORM private.wdj_task(p_job_id, 'shop_compensation', pg_catalog.jsonb_build_object('claim_id', v_claim.id,
          'status', 'awaiting_owner_decision'));
      END IF;
    END IF;
    UPDATE public.waaiio_delivery_desk_tasks SET status = 'done', done_by = p_admin_id, done_at = now(), done_note = 'claim decided'
     WHERE job_id = p_job_id AND kind = 'claim' AND status = 'open';
    v_r := pg_catalog.jsonb_build_object('ok', true, 'reason', 'claim_' || (v_args ->> 'decision'));
  ELSIF p_action = 'clear_hold' THEN
    SELECT * INTO v_hold FROM public.waaiio_delivery_holds WHERE id = (v_args ->> 'hold_id')::uuid AND job_id = p_job_id FOR UPDATE;
    IF NOT FOUND OR v_hold.cleared_at IS NOT NULL THEN RETURN '{"ok":false,"reason":"not_held"}'::jsonb; END IF;
    -- Two-person rule against the hold's list and the job's current one (an admin who later closed the job counts too).
    IF p_admin_id = ANY (v_hold.involved_admins)
       OR p_admin_id = ANY (COALESCE((SELECT w.involved_admins FROM public.waaiio_delivery_jobs w WHERE w.job_id = p_job_id), '{}'::uuid[])) THEN
      RETURN '{"ok":false,"reason":"same_admin"}'::jsonb;
    END IF;
    -- release (default) or, for a "not delivered" claim's hold, cancel_pay: an adjustment brings the job pay to zero
    -- (rider_earnings is append-only; the adjustment is bound to this hold, this admin and this step-up).
    IF COALESCE(v_args ->> 'decision', 'release') NOT IN ('release', 'cancel_pay')
       OR (v_args ->> 'decision' = 'cancel_pay' AND v_hold.reason <> 'claim_not_delivered') THEN
      RETURN '{"ok":false,"reason":"invalid"}'::jsonb;
    END IF;
    IF v_args ->> 'decision' = 'cancel_pay' THEN
      SELECT e.amount_minor + COALESCE((SELECT sum(x.amount_minor) FROM public.rider_earnings x WHERE x.corrects_earning_id = e.id), 0),
             e.rider_id, e.currency
        INTO v_total, v_rider, v_currency
        FROM public.rider_earnings e WHERE e.id = v_hold.earning_id FOR UPDATE;
      IF v_total > 0 THEN
        INSERT INTO public.rider_earnings (rider_id, job_id, amount_minor, currency, kind, corrects_earning_id, idempotency_key,
          reason, created_by, step_up_id)
        VALUES (v_rider, p_job_id, -v_total, v_currency, 'adjustment', v_hold.earning_id, 'wdj-hold:' || v_hold.id::text,
          pg_catalog.left('Not delivered claim, pay cancelled: ' || v_note, 500), p_admin_id, p_step_up_id);
      END IF;
    END IF;
    UPDATE public.waaiio_delivery_holds SET cleared_by = p_admin_id, cleared_at = now(), clear_note = v_note, clear_step_up_id = p_step_up_id,
           outcome = CASE WHEN v_args ->> 'decision' = 'cancel_pay' THEN 'pay_cancelled' ELSE 'released' END
     WHERE id = v_hold.id;
    PERFORM private.wdj_event(p_job_id, 'hold_cleared', 'admin', p_admin_id, pg_catalog.jsonb_build_object('hold_id', v_hold.id, 'kind', v_hold.kind,
      'outcome', CASE WHEN v_args ->> 'decision' = 'cancel_pay' THEN 'pay_cancelled' ELSE 'released' END));
    v_r := pg_catalog.jsonb_build_object('ok', true, 'reason', 'cleared');
  ELSIF p_action = 'task_done' THEN
    SELECT * INTO v_task FROM public.waaiio_delivery_desk_tasks WHERE id = (v_args ->> 'task_id')::uuid AND job_id = p_job_id FOR UPDATE;
    IF NOT FOUND OR v_task.status <> 'open' OR length(v_note) NOT BETWEEN 3 AND 300 THEN RETURN '{"ok":false,"reason":"invalid"}'::jsonb; END IF;
    UPDATE public.waaiio_delivery_desk_tasks SET status = 'done', done_by = p_admin_id, done_at = now(), done_note = v_note WHERE id = v_task.id;
    PERFORM private.wdj_event(p_job_id, 'task_done', 'admin', p_admin_id, pg_catalog.jsonb_build_object('task_id', v_task.id, 'kind', v_task.kind));
    v_r := pg_catalog.jsonb_build_object('ok', true, 'reason', 'done');
  ELSIF p_action = 'reveal' THEN
    -- WD-F31/F42: phones and the courier's pickup code, shown to the admin only, every view audited. The delivery code is
    -- never shown: only the customer gives it (to the rider or courier), and the desk types what it is told.
    PERFORM private.wdj_event(p_job_id, 'revealed', 'admin', p_admin_id, pg_catalog.jsonb_build_object('what', v_args ->> 'what'));
    SELECT pg_catalog.jsonb_build_object('ok', true, 'reason', 'revealed',
      'customer_phone', CASE WHEN v_args ->> 'what' = 'phones' THEN private.wdj_customer_phone(j.order_id) END,
      'rider_phone', CASE WHEN v_args ->> 'what' = 'phones' THEN j.rider_phone END,
      'pickup_phone', CASE WHEN v_args ->> 'what' = 'phones' THEN w.pickup_phone END,
      'pickup_code', CASE WHEN v_args ->> 'what' = 'codes' AND x.assignment = 'courier' AND j.status = 'courier_booked' THEN s.pickup_code END)
      INTO v_r
      FROM public.delivery_jobs j JOIN public.waaiio_delivery_orders w ON w.order_id = j.order_id
      JOIN public.waaiio_delivery_jobs x ON x.job_id = j.id JOIN public.delivery_job_secrets s ON s.job_id = j.id
     WHERE j.id = p_job_id;
  END IF;
  RETURN v_r;
END;
$$;

-- The desk (admin route: role checked there). Every answer is audited, refusals included (a step-up consumed and then
-- refused is on the record). Only a raised error (a bad step-up, a lock timeout) rolls back with nothing written.
CREATE OR REPLACE FUNCTION private.wdj_desk(p_admin_id uuid, p_session_id text, p_step_up_id uuid, p_job_id uuid, p_action text,
  p_args jsonb)
RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path = '' AS $$
DECLARE v_r jsonb; v_note text := pg_catalog.btrim(COALESCE(COALESCE(p_args, '{}'::jsonb) ->> 'note', ''));
BEGIN
  v_r := private.wdj_desk_act(p_admin_id, p_session_id, p_step_up_id, p_job_id, p_action, p_args);
  IF p_admin_id IS NOT NULL AND p_job_id IS NOT NULL THEN
    PERFORM private.wdr_audit(p_admin_id, 'waaiio_delivery_desk_' || COALESCE(pg_catalog.left(p_action, 40), 'none'), 'delivery_job', p_job_id,
      pg_catalog.jsonb_build_object('ok', v_r -> 'ok', 'reason', v_r -> 'reason', 'note', NULLIF(v_note, ''), 'step_up_id', p_step_up_id));
  END IF;
  RETURN v_r;
END;
$$;

-- The pool-job outbox: wd_* rows and every row of a pool job (step 1 never claims them; see §4).
CREATE OR REPLACE FUNCTION private.wdj_outbox_claim(p_limit integer, p_lease_seconds integer)
RETURNS SETOF public.delivery_outbox LANGUAGE sql VOLATILE SECURITY DEFINER SET search_path = '' AS $$
  UPDATE public.delivery_outbox x
     SET claimed_until = pg_catalog.now() + pg_catalog.make_interval(secs => GREATEST(10, LEAST(COALESCE(p_lease_seconds, 60), 600))),
         attempts = x.attempts + 1
   WHERE x.id IN (SELECT y.id FROM public.delivery_outbox y
                   WHERE y.done_at IS NULL AND (y.claimed_until IS NULL OR y.claimed_until < pg_catalog.now()) AND y.attempts < 5
                     AND (y.kind LIKE 'wd\_%' OR EXISTS (SELECT 1 FROM public.delivery_jobs j WHERE j.id = y.job_id AND j.source = 'pool_order'))
                   ORDER BY y.id
                   LIMIT GREATEST(1, LEAST(COALESCE(p_limit, 50), 500))
                   FOR UPDATE SKIP LOCKED)
  RETURNING x.*;
$$;

-- What the pool sender may render for one wd_* row (codes only for the person who may see them).
CREATE OR REPLACE FUNCTION private.wdj_render(p_outbox_id bigint)
RETURNS jsonb LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path = '' AS $$
DECLARE x public.delivery_outbox%ROWTYPE; j public.delivery_jobs%ROWTYPE; s public.delivery_job_secrets%ROWTYPE;
  w public.waaiio_delivery_orders%ROWTYPE; d public.waaiio_delivery_jobs%ROWTYPE; v_shop record; v_ref text;
  -- The offer's fields as plain variables: NULL for every message but an offer (a record never assigned can't be read).
  v_offer_id uuid; v_offer_token uuid; v_offer_status text; v_offer_expires timestamptz;
BEGIN
  SELECT * INTO x FROM public.delivery_outbox WHERE id = p_outbox_id;
  IF NOT FOUND THEN RETURN NULL; END IF;
  SELECT * INTO j FROM public.delivery_jobs WHERE id = x.job_id;
  SELECT * INTO s FROM public.delivery_job_secrets WHERE job_id = x.job_id;
  SELECT * INTO w FROM public.waaiio_delivery_orders WHERE order_id = j.order_id;
  SELECT * INTO d FROM public.waaiio_delivery_jobs WHERE job_id = j.id;
  SELECT b.name, b.id INTO v_shop FROM public.businesses b WHERE b.id = j.business_id;
  SELECT o.reference_code INTO v_ref FROM public.orders o WHERE o.id = j.order_id;
  IF x.kind = 'wd_rider_offer' THEN
    SELECT o.id, o.offer_token, o.status, o.expires_at INTO v_offer_id, v_offer_token, v_offer_status, v_offer_expires
      FROM public.delivery_offers o
     WHERE o.id = pg_catalog.substr(x.step, 7)::uuid AND o.job_id = j.id;
  END IF;
  RETURN pg_catalog.jsonb_build_object(
    'kind', x.kind, 'job_id', j.id, 'order_id', j.order_id, 'business_id', j.business_id, 'recipient_phone', x.recipient_phone,
    'job_status', j.status, 'shop_name', v_shop.name, 'order_ref', v_ref, 'ready_at', j.ready_at,
    'fee_minor', d.fee_minor, 'rider_pay_minor', d.rider_pay_minor, 'road_tenths_km', w.road_tenths_km,
    'dropoff_area', w.dropoff_area, 'rider_name', j.rider_name, 'customer_token', s.customer_token,
    'city_timezone', (SELECT c.timezone FROM public.delivery_cities c WHERE c.id = d.city_id),
    'shop_neighborhood', (SELECT b.neighborhood FROM public.businesses b WHERE b.id = j.business_id),
    'shop_city', (SELECT b.city FROM public.businesses b WHERE b.id = j.business_id),
    'offer_id', v_offer_id, 'offer_token', v_offer_token,
    -- Revealed to the rider only after Accept (WD-F27), while the job is still theirs.
    'reveal', CASE WHEN x.kind = 'wd_rider_job' AND j.status = 'accepted' AND j.rider_phone = x.recipient_phone THEN
      pg_catalog.jsonb_build_object('pickup_address', w.pickup_address, 'pickup_notes', w.pickup_notes, 'pickup_phone', w.pickup_phone,
        'pickup_lat', w.pickup_lat, 'pickup_lng', w.pickup_lng, 'dropoff_address', w.dropoff_formatted, 'dropoff_notes', w.dropoff_notes,
        'dropoff_lat', w.dropoff_lat, 'dropoff_lng', w.dropoff_lng, 'customer_phone', private.wdj_customer_phone(j.order_id),
        'pickup_code', CASE WHEN s.pickup_assignment = d.assign_version THEN s.pickup_code END) END,
    'pickup_address', CASE WHEN x.kind = 'wd_customer_pickup' THEN w.pickup_address END,
    'still_current', CASE
       WHEN x.kind = 'wd_rider_offer' THEN j.status = 'offered' AND v_offer_status = 'offered' AND v_offer_expires > pg_catalog.now()
         AND private.wdj_on()
       WHEN x.kind = 'wd_rider_job' THEN j.status = 'accepted' AND j.rider_phone = x.recipient_phone
       WHEN x.kind = 'wd_customer_accepted' THEN j.status IN ('accepted', 'picked_up')
       -- Still current during a desk offer made on the No rider job: the customer's choice stays open (WD-F31).
       WHEN x.kind = 'wd_customer_no_rider' THEN (j.status = 'no_rider' OR (j.status = 'offered' AND d.desk_offer_from = 'no_rider'))
         AND d.choice IS NULL
       ELSE true END);
END;
$$;

-- The sender stores the WhatsApp message id before a tap can match it (step 1 S8); an offer that could not be sent
-- is marked failed and the job goes back to searching (the desk sees it).
CREATE OR REPLACE FUNCTION private.wdj_record_send(p_outbox_id bigint, p_meta_message_id text, p_failed boolean)
RETURNS void LANGUAGE plpgsql SECURITY DEFINER SET search_path = '' AS $$
DECLARE x public.delivery_outbox%ROWTYPE; v_offer uuid; v_back text;
BEGIN
  SELECT * INTO x FROM public.delivery_outbox WHERE id = p_outbox_id;
  IF NOT FOUND OR x.job_id IS NULL OR x.recipient_phone IS NULL THEN RETURN; END IF;
  IF x.kind = 'wd_rider_offer' THEN v_offer := pg_catalog.substr(x.step, 7)::uuid; END IF;
  IF p_meta_message_id IS NOT NULL AND NOT p_failed THEN
    INSERT INTO public.delivery_message_refs (meta_message_id, business_id, job_id, offer_id, recipient_phone, kind)
    VALUES (p_meta_message_id, x.business_id, x.job_id, v_offer, x.recipient_phone, x.kind)
    ON CONFLICT (meta_message_id) DO NOTHING;
    IF v_offer IS NOT NULL THEN
      UPDATE public.delivery_offers SET meta_message_id = p_meta_message_id, sent_at = now() WHERE id = v_offer AND meta_message_id IS NULL;
    END IF;
  ELSIF p_failed AND v_offer IS NOT NULL THEN
    IF NOT private.wdj_lock(x.job_id) THEN RETURN; END IF;
    UPDATE public.delivery_offers SET status = 'send_failed' WHERE id = v_offer AND status = 'offered';
    IF FOUND THEN
      -- A desk offer made on a No rider job goes back to No rider (no second message, no_rider_at unchanged).
      SELECT CASE WHEN w.desk_offer_id = v_offer AND w.desk_offer_from = 'no_rider' THEN 'no_rider' ELSE 'searching' END
        INTO v_back FROM public.waaiio_delivery_jobs w WHERE w.job_id = x.job_id;
      UPDATE public.delivery_jobs SET status = COALESCE(v_back, 'searching'), version = version + 1, updated_at = now()
       WHERE id = x.job_id AND status = 'offered'
         AND NOT EXISTS (SELECT 1 FROM public.delivery_offers o WHERE o.job_id = x.job_id AND o.status = 'offered');
      UPDATE public.waaiio_delivery_jobs SET desk_offer_id = NULL, desk_offer_from = NULL, updated_at = now()
       WHERE job_id = x.job_id AND desk_offer_id = v_offer;
      PERFORM private.wdj_event(x.job_id, 'offer_not_delivered', 'system', NULL, pg_catalog.jsonb_build_object('offer_id', v_offer));
    END IF;
  ELSIF p_failed AND x.kind = 'wd_rider_job' THEN
    -- The sender gave up on the rider's job message (pickup details and code): the desk is told, to call the rider.
    IF NOT private.wdj_lock(x.job_id) THEN RETURN; END IF;
    PERFORM private.wdj_task(x.job_id, 'rider_not_told', pg_catalog.jsonb_build_object('outbox_id', x.id));
    PERFORM private.wdj_event(x.job_id, 'rider_job_not_sent', 'system', NULL, pg_catalog.jsonb_build_object('outbox_id', x.id));
  END IF;
END;
$$;

-- Pending automatic refunds for the sender (lib/waaiio-delivery/refunds.ts sendDeliveryRefund).
CREATE OR REPLACE FUNCTION private.wdj_pending_refunds(p_limit integer)
RETURNS SETOF uuid LANGUAGE sql STABLE SECURITY DEFINER SET search_path = '' AS $$
  SELECT r.id FROM public.waaiio_delivery_refunds r WHERE r.origin = 'automatic' AND r.status = 'pending'
   ORDER BY r.created_at LIMIT GREATEST(1, LEAST(COALESCE(p_limit, 20), 200))
$$;

-- ════════════════════════════════════════════════════════════════════════════
-- §4. Step 1 stays byte for byte for shop jobs: rename, then a thin wrapper under the old name.
-- ════════════════════════════════════════════════════════════════════════════
DO $m617_rename$
BEGIN
  IF to_regprocedure('private.dispatch_reconcile_s1(uuid)') IS NULL THEN
    ALTER FUNCTION private.dispatch_reconcile(uuid) RENAME TO dispatch_reconcile_s1;
  END IF;
  IF to_regprocedure('private.dispatch_shop_action_s1(uuid, uuid, uuid, uuid, text, uuid, integer, uuid)') IS NULL THEN
    ALTER FUNCTION private.dispatch_shop_action(uuid, uuid, uuid, uuid, text, uuid, integer, uuid) RENAME TO dispatch_shop_action_s1;
  END IF;
  IF to_regprocedure('private.dispatch_rider_action_s1(uuid, text, uuid, uuid, text, text)') IS NULL THEN
    ALTER FUNCTION private.dispatch_rider_action(uuid, text, uuid, uuid, text, text) RENAME TO dispatch_rider_action_s1;
  END IF;
  IF to_regprocedure('private.dispatch_hand_over_s1(uuid, uuid, uuid, uuid, integer, text)') IS NULL THEN
    ALTER FUNCTION private.dispatch_hand_over(uuid, uuid, uuid, uuid, integer, text) RENAME TO dispatch_hand_over_s1;
  END IF;
END $m617_rename$;

-- A Waaiio Delivery order is never a shop job (WD-F25: no shop_order job for it).
CREATE OR REPLACE FUNCTION private.dispatch_reconcile(p_order_id uuid)
RETURNS text LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path = '' AS $$
-- M617 wrapper: Waaiio Delivery orders → private.wdj_reconcile; every other order → the M599 body (dispatch_reconcile_s1).
BEGIN
  IF EXISTS (SELECT 1 FROM public.waaiio_delivery_orders w WHERE w.order_id = p_order_id) THEN
    RETURN private.wdj_reconcile(p_order_id);
  END IF;
  RETURN private.dispatch_reconcile_s1(p_order_id);
END;
$$;

-- WD-F25b: the shop's controls on a Waaiio job. Ready and Need more time act; Give to, Stop, Wrong person and New code
-- go to the desk with the shop's reason; Delivered is refused (W-D24); Send to riders again never starts a shop job.
CREATE OR REPLACE FUNCTION private.dispatch_shop_action(p_job_id uuid, p_order_id uuid, p_business_id uuid,
  p_actor_user_id uuid, p_action text, p_staff_id uuid, p_minutes integer, p_channel_id uuid)
RETURNS jsonb LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path = '' AS $$
-- M617 wrapper: a Waaiio Delivery order or pool job → the WD-F25b rules; everything else → the M613 body (dispatch_shop_action_s1).
DECLARE v_order uuid; v_job uuid; v_status text;
BEGIN
  v_order := COALESCE(p_order_id, (SELECT x.order_id FROM public.delivery_jobs x WHERE x.id = p_job_id));
  IF NOT EXISTS (SELECT 1 FROM public.waaiio_delivery_orders w WHERE w.order_id = v_order)
     AND NOT EXISTS (SELECT 1 FROM public.delivery_jobs x WHERE x.id = p_job_id AND x.source = 'pool_order') THEN
    RETURN private.dispatch_shop_action_s1(p_job_id, p_order_id, p_business_id, p_actor_user_id, p_action, p_staff_id, p_minutes, p_channel_id);
  END IF;
  IF NOT EXISTS (SELECT 1 FROM public.businesses b WHERE b.id = p_business_id AND b.owner_id = p_actor_user_id) THEN
    RETURN '{"ok":false,"reason":"not_allowed"}'::jsonb;
  END IF;
  IF p_action NOT IN ('resend','give_to','mark_delivered','stop','wrong_person','new_code','ready','extend') THEN
    RETURN '{"ok":false,"reason":"invalid"}'::jsonb;
  END IF;
  SELECT o.status::text INTO v_status FROM public.orders o WHERE o.id = v_order AND o.business_id = p_business_id FOR UPDATE;
  IF NOT FOUND THEN RETURN '{"ok":false,"reason":"not_found"}'::jsonb; END IF;
  SELECT x.id INTO v_job FROM public.delivery_jobs x WHERE x.order_id = v_order AND x.source = 'pool_order'
     AND (p_job_id IS NULL OR x.id = p_job_id) ORDER BY x.created_at DESC LIMIT 1;
  IF p_action = 'resend' THEN RETURN '{"ok":false,"reason":"waaiio_delivery"}'::jsonb; END IF;
  IF p_action = 'mark_delivered' THEN RETURN '{"ok":false,"reason":"waaiio_delivery"}'::jsonb; END IF;
  IF v_job IS NULL OR NOT private.wdj_lock(v_job) THEN RETURN '{"ok":false,"reason":"not_found"}'::jsonb; END IF;
  IF p_action = 'ready' THEN
    -- While the switch is off nothing is released: refused before the order changes (the order route can still save Ready).
    IF NOT private.wdj_on() THEN RETURN '{"ok":false,"reason":"platform_off"}'::jsonb; END IF;
    IF v_status IN ('confirmed', 'processing') THEN
      PERFORM private.dispatch_mark_own_write(v_job);
      UPDATE public.orders SET status = 'ready' WHERE id = v_order;
    ELSIF v_status <> 'ready' THEN
      RETURN '{"ok":false,"reason":"order_status"}'::jsonb;
    END IF;
    RETURN private.wdj_apply(v_job, 'release', 'shop', p_actor_user_id, '{"source":"shop_ready"}'::jsonb);
  END IF;
  IF p_action = 'extend' THEN
    RETURN private.wdj_apply(v_job, 'shop_more_time', 'shop', p_actor_user_id, pg_catalog.jsonb_build_object('minutes', p_minutes));
  END IF;
  RETURN private.wdj_apply(v_job, 'shop_request', 'shop', p_actor_user_id, pg_catalog.jsonb_build_object('request', p_action));
END;
$$;

-- Pool offers are answered on Waaiio's number (private.wdj_rider_tap), never through the shop's rider buttons.
CREATE OR REPLACE FUNCTION private.dispatch_rider_action(p_offer_token uuid, p_phone text, p_channel_id uuid,
  p_web_session_id uuid, p_action text, p_context_message_id text)
RETURNS jsonb LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path = '' AS $$
-- M617 wrapper: a pool job's offer → invalid; everything else → the M613 body (dispatch_rider_action_s1).
BEGIN
  IF EXISTS (SELECT 1 FROM public.delivery_offers o JOIN public.delivery_jobs j ON j.id = o.job_id
              WHERE o.offer_token = p_offer_token AND j.source = 'pool_order') THEN
    RETURN '{"ok":false,"reply":"invalid"}'::jsonb;
  END IF;
  RETURN private.dispatch_rider_action_s1(p_offer_token, p_phone, p_channel_id, p_web_session_id, p_action, p_context_message_id);
END;
$$;

-- WD-F28: the shop enters the pool rider's (or courier's) pickup code, as for its own riders; 5 wrong tries lock it and
-- the desk, not the shop, is asked (AT-22).
CREATE OR REPLACE FUNCTION private.dispatch_hand_over(p_job_id uuid, p_business_id uuid, p_actor_user_id uuid,
  p_shown_rider_staff_id uuid, p_version integer, p_code text)
RETURNS jsonb LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path = '' AS $$
-- M617 wrapper: a pool job → the Waaiio Delivery hand-over; everything else → the M599 body (dispatch_hand_over_s1).
DECLARE j public.delivery_jobs%ROWTYPE; d public.waaiio_delivery_jobs%ROWTYPE; v_sec public.delivery_job_secrets%ROWTYPE; v_actor jsonb;
BEGIN
  IF NOT EXISTS (SELECT 1 FROM public.delivery_jobs x WHERE x.id = p_job_id AND x.business_id = p_business_id AND x.source = 'pool_order') THEN
    RETURN private.dispatch_hand_over_s1(p_job_id, p_business_id, p_actor_user_id, p_shown_rider_staff_id, p_version, p_code);
  END IF;
  IF NOT private.wdj_lock(p_job_id) THEN RETURN '{"ok":false,"reason":"not_found"}'::jsonb; END IF;
  PERFORM private.wdj_timers(p_job_id);
  SELECT * INTO j FROM public.delivery_jobs WHERE id = p_job_id;
  SELECT * INTO d FROM public.waaiio_delivery_jobs WHERE job_id = p_job_id;
  v_actor := private.dispatch_handover_actor(p_business_id, p_actor_user_id, true);
  IF v_actor IS NULL THEN
    PERFORM private.wdj_event(j.id, 'handover_denied', 'shop', p_actor_user_id, '{}'::jsonb);
    RETURN '{"ok":false,"reason":"not_allowed"}'::jsonb;
  END IF;
  IF j.status NOT IN ('accepted', 'courier_booked') OR j.version <> p_version THEN RETURN '{"ok":false,"reason":"job_changed"}'::jsonb; END IF;
  SELECT * INTO v_sec FROM public.delivery_job_secrets WHERE job_id = j.id FOR UPDATE;
  IF v_sec.pickup_locked_at IS NOT NULL THEN RETURN '{"ok":false,"reason":"locked"}'::jsonb; END IF;
  IF p_code IS NULL OR p_code !~ '^[0-9]{4}$' OR v_sec.pickup_code IS NULL OR v_sec.pickup_code <> p_code
     OR v_sec.pickup_assignment IS DISTINCT FROM d.assign_version THEN
    UPDATE public.delivery_job_secrets SET pickup_attempts = pickup_attempts + 1, updated_at = now() WHERE job_id = j.id;
    PERFORM private.wdj_event(j.id, 'handover_wrong_code', 'shop', p_actor_user_id, pg_catalog.jsonb_build_object('role', v_actor ->> 'role'));
    IF v_sec.pickup_attempts + 1 >= 5 THEN
      UPDATE public.delivery_job_secrets SET pickup_locked_at = now() WHERE job_id = j.id;
      PERFORM private.wdj_task(j.id, 'pickup_locked', '{}'::jsonb);
      PERFORM private.wdj_event(j.id, 'handover_locked', 'shop', p_actor_user_id, '{}'::jsonb);
      RETURN '{"ok":false,"reason":"locked","tries_left":0}'::jsonb;
    END IF;
    RETURN pg_catalog.jsonb_build_object('ok', false, 'reason', 'wrong_code', 'tries_left', 5 - (v_sec.pickup_attempts + 1));
  END IF;
  RETURN private.wdj_apply(j.id, 'picked_up', 'shop', p_actor_user_id, '{"via":"pickup_code"}'::jsonb)
         || pg_catalog.jsonb_build_object('rider_name', j.rider_name);
END;
$$;

-- The step 1 timer and outbox no longer see pool jobs (their own timer and sender are wdj_due / wdj_outbox_claim).
CREATE OR REPLACE FUNCTION private.dispatch_due_jobs(p_limit integer)
RETURNS SETOF uuid
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = ''
AS $$
  SELECT j.id FROM public.delivery_jobs j
   WHERE j.status IN ('scheduled','searching','offered','accepted','picked_up','awaiting_code')
     AND j.source = 'shop_order'
   ORDER BY COALESCE(j.release_at, j.offers_expire_at, j.updated_at)
   LIMIT GREATEST(1, LEAST(COALESCE(p_limit, 200), 1000));
$$;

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
                     AND y.kind NOT LIKE 'wd\_%'
                     AND NOT EXISTS (SELECT 1 FROM public.delivery_jobs j WHERE j.id = y.job_id AND j.source = 'pool_order')
                   ORDER BY y.id
                   LIMIT GREATEST(1, LEAST(COALESCE(p_limit, 50), 500))
                   FOR UPDATE SKIP LOCKED)
  RETURNING x.*;
$$;

-- ════════════════════════════════════════════════════════════════════════════
-- §5. Orders guard (WD-F25b, W-D24)
-- ════════════════════════════════════════════════════════════════════════════
CREATE OR REPLACE FUNCTION private.wdj_orders_guard()
RETURNS trigger LANGUAGE plpgsql SECURITY DEFINER SET search_path = '' AS $$
DECLARE v_job uuid; v_status text;
BEGIN
  IF NEW.status IS NOT DISTINCT FROM OLD.status OR NEW.status::text NOT IN ('shipped', 'delivered', 'cancelled', 'pending') THEN RETURN NEW; END IF;
  IF NOT EXISTS (SELECT 1 FROM public.waaiio_delivery_orders w WHERE w.order_id = NEW.id) THEN RETURN NEW; END IF;
  SELECT j.id, j.status INTO v_job, v_status FROM public.delivery_jobs j
   WHERE j.order_id = NEW.id AND j.source = 'pool_order'
     AND j.status IN ('scheduled', 'searching', 'offered', 'accepted', 'courier_booked', 'picked_up', 'awaiting_code', 'no_rider')
   ORDER BY j.created_at DESC LIMIT 1;
  IF v_job IS NULL THEN
    -- Paid, collected and waiting for its job (the reconcile creates it within a minute: private.wdj_create needs
    -- exactly these two rows): Waaiio delivers it, so not shipped or delivered by the shop. Once a job exists and has
    -- closed (No rider "pick up myself", a cancel), the shop fulfils as usual.
    -- Moving it back to pending is refused too: a pending order would never get its job.
    IF NEW.status::text IN ('shipped', 'delivered', 'pending')
       AND EXISTS (SELECT 1 FROM public.waaiio_delivery_orders w WHERE w.order_id = NEW.id AND w.status = 'paid')
       AND EXISTS (SELECT 1 FROM public.waaiio_delivery_ledger l WHERE l.order_id = NEW.id)
       AND NOT EXISTS (SELECT 1 FROM public.delivery_jobs j WHERE j.order_id = NEW.id AND j.source = 'pool_order') THEN
      IF NEW.status::text = 'pending' THEN
        RAISE EXCEPTION 'A paid Waaiio Delivery order can''t go back to pending.' USING ERRCODE = 'P0001', HINT = 'waaiio_delivery_pending';
      END IF;
      RAISE EXCEPTION 'This order is being delivered by Waaiio.' USING ERRCODE = 'P0001', HINT = 'waaiio_delivery_live';
    END IF;
    RETURN NEW;
  END IF;
  IF EXISTS (SELECT 1 FROM private.dispatch_write_marks m WHERE m.txid = pg_catalog.txid_current() AND m.job_id = v_job) THEN
    RETURN NEW;
  END IF;
  -- Back to pending while Waaiio delivers it is refused (the pickup needs the order to move on to shipped).
  IF NEW.status::text = 'pending' THEN
    RAISE EXCEPTION 'A paid Waaiio Delivery order can''t go back to pending.' USING ERRCODE = 'P0001', HINT = 'waaiio_delivery_pending';
  END IF;
  IF NEW.status::text IN ('shipped', 'delivered') AND v_status <> 'no_rider' THEN
    RAISE EXCEPTION 'This order is being delivered by Waaiio.' USING ERRCODE = 'P0001', HINT = 'waaiio_delivery_live';
  END IF;
  IF NEW.status::text = 'cancelled' AND v_status IN ('picked_up', 'awaiting_code') THEN
    RAISE EXCEPTION 'This order is being delivered by Waaiio.' USING ERRCODE = 'P0001', HINT = 'waaiio_delivery_picked_up';
  END IF;
  RETURN NEW;
END;
$$;
DROP TRIGGER IF EXISTS orders_waaiio_delivery_guard ON public.orders;
CREATE TRIGGER orders_waaiio_delivery_guard BEFORE UPDATE OF status ON public.orders
  FOR EACH ROW EXECUTE FUNCTION private.wdj_orders_guard();

-- The customer contact of a Waaiio Delivery order is fixed once its record exists (wdq_attach_quote checked it
-- against the quote's phone): customer messages, the delivery code and the customer's own replies are bound to it.
-- Only the customer delete route may clear it, after wdq_erase_customer (as orders_waaiio_delivery_address_guard).
CREATE OR REPLACE FUNCTION private.wdj_orders_phone_guard()
RETURNS trigger LANGUAGE plpgsql SECURITY DEFINER SET search_path = '' AS $$
DECLARE v_erased timestamptz;
BEGIN
  SELECT w.erased_at INTO v_erased FROM public.waaiio_delivery_orders w WHERE w.order_id = NEW.id;
  IF FOUND
     AND pg_catalog.regexp_replace(COALESCE(NEW.delivery_phone, ''), '[^0-9]', '', 'g')
         IS DISTINCT FROM pg_catalog.regexp_replace(COALESCE(OLD.delivery_phone, ''), '[^0-9]', '', 'g')
     AND NOT (v_erased IS NOT NULL AND NEW.delivery_phone IS NULL) THEN
    RAISE EXCEPTION 'the customer phone of this Waaiio Delivery order can''t be changed' USING ERRCODE = '42501',
      HINT = 'waaiio_delivery_phone';
  END IF;
  RETURN NEW;
END;
$$;
DROP TRIGGER IF EXISTS orders_waaiio_delivery_phone_guard ON public.orders;
CREATE TRIGGER orders_waaiio_delivery_phone_guard BEFORE UPDATE OF delivery_phone ON public.orders
  FOR EACH ROW WHEN (OLD.delivery_phone IS DISTINCT FROM NEW.delivery_phone)
  EXECUTE FUNCTION private.wdj_orders_phone_guard();

-- ════════════════════════════════════════════════════════════════════════════
-- §6. Grants and svc_ wrappers
-- ════════════════════════════════════════════════════════════════════════════
REVOKE ALL ON FUNCTION private.wdj_events_frozen(), private.wdj_event(uuid, text, text, uuid, jsonb), private.wdj_task(uuid, text, jsonb),
  private.wdj_back_to_no_rider(uuid, text, text, uuid),
  private.wdj_customer_phone(uuid), private.wdj_rider_first_name(uuid), private.wdj_add_admin(uuid, uuid),
  private.wdj_auto_refund(uuid, bigint, text), private.wdj_earn(uuid, uuid, text, bigint), private.wdj_close(uuid, text, text, bigint),
  private.wdj_no_rider(uuid, text, text, uuid), private.wdj_release(uuid, text), private.wdj_choose(uuid, text, text, text, uuid),
  private.wdj_timers(uuid), private.wdj_create(uuid, text), private.wdj_apply(uuid, text, text, uuid, jsonb), private.wdj_lock(uuid),
  private.wdj_check_code(uuid, text, text, uuid, text), private.wdj_on(), private.wdj_order_cancelled(uuid),
  private.wdj_desk_step_up_text(text, uuid, text, jsonb), private.wdj_desk_act(uuid, text, uuid, uuid, text, jsonb)
  FROM PUBLIC, anon, authenticated, service_role;
REVOKE ALL ON FUNCTION private.wdj_reconcile(uuid), private.wdj_due(integer), private.wdj_tick(uuid),
  private.wdj_rider_tap(uuid, text, text, text), private.wdj_rider_code(text, text), private.wdj_customer_tap(text, text, text),
  private.wdj_customer_unreachable(uuid, text), private.wdj_desk(uuid, text, uuid, uuid, text, jsonb),
  private.wdj_outbox_claim(integer, integer), private.wdj_render(bigint), private.wdj_record_send(bigint, text, boolean),
  private.wdj_pending_refunds(integer), private.wdj_orders_guard(), private.wdj_orders_phone_guard(),
  private.dispatch_reconcile(uuid), private.dispatch_shop_action(uuid, uuid, uuid, uuid, text, uuid, integer, uuid),
  private.dispatch_rider_action(uuid, text, uuid, uuid, text, text), private.dispatch_hand_over(uuid, uuid, uuid, uuid, integer, text),
  private.dispatch_due_jobs(integer), private.dispatch_outbox_claim(integer, integer)
  FROM PUBLIC, anon, authenticated;
-- The wrappers are INVOKER: service_role needs EXECUTE on the definers they call (as M599, M609).
GRANT EXECUTE ON FUNCTION private.wdj_reconcile(uuid), private.wdj_due(integer), private.wdj_tick(uuid),
  private.wdj_rider_tap(uuid, text, text, text), private.wdj_rider_code(text, text), private.wdj_customer_tap(text, text, text),
  private.wdj_customer_unreachable(uuid, text), private.wdj_desk(uuid, text, uuid, uuid, text, jsonb),
  private.wdj_outbox_claim(integer, integer), private.wdj_render(bigint), private.wdj_record_send(bigint, text, boolean),
  private.wdj_pending_refunds(integer),
  private.dispatch_reconcile(uuid), private.dispatch_shop_action(uuid, uuid, uuid, uuid, text, uuid, integer, uuid),
  private.dispatch_rider_action(uuid, text, uuid, uuid, text, text), private.dispatch_hand_over(uuid, uuid, uuid, uuid, integer, text),
  private.dispatch_due_jobs(integer), private.dispatch_outbox_claim(integer, integer)
  TO service_role;
-- The orders guards run as triggers only.
REVOKE ALL ON FUNCTION private.wdj_orders_guard(), private.wdj_orders_phone_guard() FROM service_role;

CREATE OR REPLACE FUNCTION public.svc_wdj_due(p_limit integer) RETURNS TABLE (kind text, id uuid)
LANGUAGE sql SECURITY INVOKER SET search_path = '' AS $$ SELECT * FROM private.wdj_due(p_limit); $$;
CREATE OR REPLACE FUNCTION public.svc_wdj_tick(p_job_id uuid) RETURNS text
LANGUAGE sql SECURITY INVOKER SET search_path = '' AS $$ SELECT private.wdj_tick(p_job_id); $$;
CREATE OR REPLACE FUNCTION public.svc_wdj_reconcile(p_order_id uuid) RETURNS text
LANGUAGE sql SECURITY INVOKER SET search_path = '' AS $$ SELECT private.wdj_reconcile(p_order_id); $$;
CREATE OR REPLACE FUNCTION public.svc_wdj_rider_tap(p_offer_token uuid, p_phone text, p_action text, p_context_message_id text) RETURNS jsonb
LANGUAGE sql SECURITY INVOKER SET search_path = '' AS $$ SELECT private.wdj_rider_tap(p_offer_token, p_phone, p_action, p_context_message_id); $$;
CREATE OR REPLACE FUNCTION public.svc_wdj_rider_code(p_phone text, p_code text) RETURNS jsonb
LANGUAGE sql SECURITY INVOKER SET search_path = '' AS $$ SELECT private.wdj_rider_code(p_phone, p_code); $$;
CREATE OR REPLACE FUNCTION public.svc_wdj_customer_tap(p_customer_token text, p_phone text, p_choice text) RETURNS jsonb
LANGUAGE sql SECURITY INVOKER SET search_path = '' AS $$ SELECT private.wdj_customer_tap(p_customer_token, p_phone, p_choice); $$;
CREATE OR REPLACE FUNCTION public.svc_wdj_customer_unreachable(p_job_id uuid, p_why text) RETURNS jsonb
LANGUAGE sql SECURITY INVOKER SET search_path = '' AS $$ SELECT private.wdj_customer_unreachable(p_job_id, p_why); $$;
CREATE OR REPLACE FUNCTION public.svc_wdj_desk(p_admin_id uuid, p_session_id text, p_step_up_id uuid, p_job_id uuid, p_action text,
  p_args jsonb) RETURNS jsonb
LANGUAGE sql SECURITY INVOKER SET search_path = '' AS $$ SELECT private.wdj_desk(p_admin_id, p_session_id, p_step_up_id, p_job_id, p_action, p_args); $$;
CREATE OR REPLACE FUNCTION public.svc_wdj_outbox_claim(p_limit integer, p_lease_seconds integer) RETURNS SETOF public.delivery_outbox
LANGUAGE sql SECURITY INVOKER SET search_path = '' AS $$ SELECT * FROM private.wdj_outbox_claim(p_limit, p_lease_seconds); $$;
CREATE OR REPLACE FUNCTION public.svc_wdj_render(p_outbox_id bigint) RETURNS jsonb
LANGUAGE sql SECURITY INVOKER SET search_path = '' AS $$ SELECT private.wdj_render(p_outbox_id); $$;
CREATE OR REPLACE FUNCTION public.svc_wdj_record_send(p_outbox_id bigint, p_meta_message_id text, p_failed boolean) RETURNS void
LANGUAGE sql SECURITY INVOKER SET search_path = '' AS $$ SELECT private.wdj_record_send(p_outbox_id, p_meta_message_id, p_failed); $$;
CREATE OR REPLACE FUNCTION public.svc_wdj_pending_refunds(p_limit integer) RETURNS SETOF uuid
LANGUAGE sql SECURITY INVOKER SET search_path = '' AS $$ SELECT * FROM private.wdj_pending_refunds(p_limit); $$;
REVOKE ALL ON FUNCTION public.svc_wdj_due(integer), public.svc_wdj_tick(uuid),
  public.svc_wdj_reconcile(uuid), public.svc_wdj_rider_tap(uuid, text, text, text), public.svc_wdj_rider_code(text, text),
  public.svc_wdj_customer_tap(text, text, text), public.svc_wdj_customer_unreachable(uuid, text),
  public.svc_wdj_desk(uuid, text, uuid, uuid, text, jsonb), public.svc_wdj_outbox_claim(integer, integer),
  public.svc_wdj_render(bigint), public.svc_wdj_record_send(bigint, text, boolean), public.svc_wdj_pending_refunds(integer)
  FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.svc_wdj_due(integer), public.svc_wdj_tick(uuid),
  public.svc_wdj_reconcile(uuid), public.svc_wdj_rider_tap(uuid, text, text, text), public.svc_wdj_rider_code(text, text),
  public.svc_wdj_customer_tap(text, text, text), public.svc_wdj_customer_unreachable(uuid, text),
  public.svc_wdj_desk(uuid, text, uuid, uuid, text, jsonb), public.svc_wdj_outbox_claim(integer, integer),
  public.svc_wdj_render(bigint), public.svc_wdj_record_send(bigint, text, boolean), public.svc_wdj_pending_refunds(integer)
  TO service_role;

-- ════════════════════════════════════════════════════════════════════════════
-- Verification
-- ════════════════════════════════════════════════════════════════════════════
DO $m617_verify$
DECLARE r record; t text;
  v_definers text[] := ARRAY['wdj_reconcile', 'wdj_due', 'wdj_tick', 'wdj_rider_tap', 'wdj_rider_code',
    'wdj_customer_tap', 'wdj_customer_unreachable', 'wdj_desk', 'wdj_outbox_claim', 'wdj_render', 'wdj_record_send',
    'wdj_pending_refunds'];
BEGIN
  FOR r IN SELECT p.oid::regprocedure AS sig, p.proname, p.prosecdef, p.proconfig FROM pg_proc p
            WHERE p.pronamespace = 'private'::regnamespace AND p.proname LIKE 'wdj\_%' LOOP
    IF r.proname = ANY (v_definers) THEN
      IF NOT r.prosecdef OR r.proconfig IS DISTINCT FROM ARRAY['search_path=""'] THEN
        RAISE EXCEPTION 'M617: % must be SECURITY DEFINER with search_path ''''', r.sig;
      END IF;
      IF has_function_privilege('anon', r.sig, 'EXECUTE') OR has_function_privilege('authenticated', r.sig, 'EXECUTE')
         OR NOT has_function_privilege('service_role', r.sig, 'EXECUTE') THEN
        RAISE EXCEPTION 'M617: wrong EXECUTE grants on %', r.sig;
      END IF;
    ELSIF r.proname IN ('wdj_orders_guard', 'wdj_orders_phone_guard') THEN
      IF NOT r.prosecdef OR r.proconfig IS DISTINCT FROM ARRAY['search_path=""'] OR has_function_privilege('anon', r.sig, 'EXECUTE')
         OR has_function_privilege('authenticated', r.sig, 'EXECUTE') OR has_function_privilege('service_role', r.sig, 'EXECUTE') THEN
        RAISE EXCEPTION 'M617: % must be a definer trigger with no app-role EXECUTE', r.sig;
      END IF;
    ELSIF r.prosecdef OR has_function_privilege('anon', r.sig, 'EXECUTE') OR has_function_privilege('authenticated', r.sig, 'EXECUTE')
          OR has_function_privilege('service_role', r.sig, 'EXECUTE') THEN
      RAISE EXCEPTION 'M617: helper % must be INVOKER with no app-role EXECUTE', r.sig;
    END IF;
  END LOOP;
  -- The renamed step 1 bodies and their wrappers: definers, search_path '', service_role only.
  FOR r IN SELECT p.oid::regprocedure AS sig, p.prosecdef, p.proconfig FROM pg_proc p
            WHERE p.pronamespace = 'private'::regnamespace
              AND p.proname IN ('dispatch_reconcile', 'dispatch_shop_action', 'dispatch_rider_action', 'dispatch_hand_over',
                                'dispatch_reconcile_s1', 'dispatch_shop_action_s1', 'dispatch_rider_action_s1', 'dispatch_hand_over_s1',
                                'dispatch_due_jobs', 'dispatch_outbox_claim') LOOP
    IF NOT r.prosecdef OR r.proconfig IS DISTINCT FROM ARRAY['search_path=""']
       OR has_function_privilege('anon', r.sig, 'EXECUTE') OR has_function_privilege('authenticated', r.sig, 'EXECUTE')
       OR NOT has_function_privilege('service_role', r.sig, 'EXECUTE') THEN
      RAISE EXCEPTION 'M617: wrong definer or grants on %', r.sig;
    END IF;
  END LOOP;
  IF (SELECT pg_catalog.count(*) FROM pg_proc p WHERE p.pronamespace = 'private'::regnamespace
       AND p.proname IN ('dispatch_reconcile_s1', 'dispatch_shop_action_s1', 'dispatch_rider_action_s1', 'dispatch_hand_over_s1')) <> 4 THEN
    RAISE EXCEPTION 'M617: expected the four renamed step 1 functions';
  END IF;
  FOR r IN SELECT p.oid::regprocedure AS sig, p.prosecdef FROM pg_proc p
            WHERE p.pronamespace = 'public'::regnamespace AND p.proname LIKE 'svc\_wdj\_%' LOOP
    IF r.prosecdef OR has_function_privilege('anon', r.sig, 'EXECUTE') OR has_function_privilege('authenticated', r.sig, 'EXECUTE')
       OR NOT has_function_privilege('service_role', r.sig, 'EXECUTE') THEN
      RAISE EXCEPTION 'M617: wrapper % must be INVOKER and service_role only', r.sig;
    END IF;
  END LOOP;
  FOREACH t IN ARRAY ARRAY['waaiio_delivery_jobs', 'waaiio_delivery_job_events', 'waaiio_delivery_desk_tasks',
                           'waaiio_delivery_couriers', 'waaiio_delivery_holds', 'waaiio_delivery_claims'] LOOP
    IF NOT (SELECT relrowsecurity FROM pg_class WHERE oid = ('public.' || t)::regclass) THEN RAISE EXCEPTION 'M617: RLS off on %', t; END IF;
    IF has_table_privilege('anon', 'public.' || t, 'SELECT,INSERT,UPDATE,DELETE,TRUNCATE,REFERENCES,TRIGGER')
       OR has_table_privilege('authenticated', 'public.' || t, 'SELECT,INSERT,UPDATE,DELETE,TRUNCATE,REFERENCES,TRIGGER')
       OR has_any_column_privilege('authenticated', 'public.' || t, 'SELECT')
       OR has_table_privilege('service_role', 'public.' || t, 'INSERT,UPDATE,DELETE,TRUNCATE,REFERENCES,TRIGGER')
       OR NOT has_table_privilege('service_role', 'public.' || t, 'SELECT') THEN
      RAISE EXCEPTION 'M617: wrong grants on %', t;
    END IF;
    IF EXISTS (SELECT 1 FROM pg_policies WHERE schemaname = 'public' AND tablename = t) THEN
      RAISE EXCEPTION 'M617: % must have no policy (deny-all)', t;
    END IF;
  END LOOP;
END $m617_verify$;

COMMIT;
