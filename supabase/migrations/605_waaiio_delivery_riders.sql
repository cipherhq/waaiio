-- M605: Waaiio Delivery PR-4 — pool riders, applications, private documents, payout accounts with the bank-change
-- hold, rider terms, and the rider earnings ledger (earnings only: no payout, no transfer).
-- Requirements waaiio-delivery r3.1 §10b PR-4 (WD-S11, WD-F46–F48, WD-F50, WD-F56, WD-M11 earnings; OL6).
--
-- Everything is OFF: every rider write needs the M603 platform switch `waaiio_delivery_enabled` (ships false) and a
-- published rider terms version (none ships: the lawyer writes them, Q1). Nothing here pays anyone.
--
-- §1  rider_pool_members: a rider's pool status, separate from step 1's shop riders (WD-F50: same riders row,
--     separate pool state). Only an approved member may ever get a pool offer (private.wdr_pool_rider_offerable).
-- §2  rider_terms (append-only, published with a recorded Owner OK and a step-up).
-- §3  rider_applications: WhatsApp "RIDER JOIN" and desk sign-up share one record. ID and NIN numbers are kept as the
--     last 4 characters plus a keyed HMAC computed on the server (WD-F48), never in full and never as a plain hash.
-- §4  rider_documents: rows for files in the private bucket `rider-documents` (5 MB, JPEG/PNG; service role only).
--     Retention (Q12): 30 days after a rejected or abandoned application, 12 months after the rider is removed.
-- §5  rider_payout_accounts: the sign-up account (active on approval) and changes (WD-F56): rider YES, the resolved
--     name must match the ID name, admin approval with step-up, then the hold (setting bank_change_hold_hours, 48 h);
--     no change within 7 days of a phone number change. Account numbers are last 4 + keyed HMAC only.
-- §6  rider_earnings (WD-M11): append-only; one row per job and kind (job, cancel_trip); adjustments correct a row,
--     carry their own idempotency key, need a reason and a step-up. Written only by functions; nothing pays it yet.
-- §7  step-up action types: the M603 list plus delivery_rider_bank_approve and delivery_rider_adjust.
--
-- DB-002: decision functions are SECURITY DEFINER with search_path '' (helpers INVOKER, no app-role EXECUTE);
-- svc_wdr_ wrappers are SECURITY INVOKER, EXECUTE for service_role only. DB-003: RLS on every new table, no policy:
-- anon and authenticated have nothing; service_role may only SELECT. DB-001/DB-006: no extension call.
-- Payments, fees, payouts, refunds, orders, step 1 dispatch and bot flows are not touched.
-- Naming: private.wdr_* / public.svc_wdr_* (not wd_, counted by the M603 test; not rider_, counted by the M599 one);
-- trigger names avoid "rider" and "append_only" (the M599 rollback test counts those).
-- ROLLBACK: docs/ops/605-waaiio-delivery-riders-rollback.sql, as a reviewed migration. Revert the app first.
BEGIN;

-- ════════════════════════════════════════════════════════════════════════════
-- Helpers (INVOKER, no app-role EXECUTE)
-- ════════════════════════════════════════════════════════════════════════════
CREATE OR REPLACE FUNCTION private.wdr_frozen() RETURNS trigger
LANGUAGE plpgsql SECURITY INVOKER SET search_path = '' AS $$
BEGIN
  RAISE EXCEPTION '% rows are never changed or deleted', TG_TABLE_NAME USING ERRCODE = '42501';
END;
$$;

CREATE OR REPLACE FUNCTION private.wdr_platform_on() RETURNS boolean
LANGUAGE sql STABLE SECURITY INVOKER SET search_path = '' AS $$
  SELECT COALESCE((SELECT value FROM public.delivery_operational_settings WHERE key = 'waaiio_delivery_enabled') = 'true'::jsonb, false)
$$;

CREATE OR REPLACE FUNCTION private.wdr_reason_ok(p text) RETURNS boolean
LANGUAGE sql IMMUTABLE SECURITY INVOKER SET search_path = '' AS $$
  SELECT pg_catalog.length(pg_catalog.btrim(COALESCE(p, ''))) BETWEEN 10 AND 500
$$;

CREATE OR REPLACE FUNCTION private.wdr_audit(p_admin_id uuid, p_action text, p_entity_type text, p_entity_id uuid, p_details jsonb)
RETURNS void LANGUAGE sql SECURITY INVOKER SET search_path = '' AS $$
  INSERT INTO public.admin_audit_logs (actor_id, action, entity_type, entity_id, details)
  VALUES ((SELECT pr.id FROM public.profiles pr WHERE pr.id = p_admin_id), p_action, p_entity_type, p_entity_id,
          p_details || jsonb_build_object('admin_id', p_admin_id))
$$;

-- ════════════════════════════════════════════════════════════════════════════
-- §1. Pool membership (WD-S11, WD-F50)
-- ════════════════════════════════════════════════════════════════════════════
CREATE TABLE IF NOT EXISTS public.rider_pool_members (
  rider_id uuid PRIMARY KEY REFERENCES public.riders(id) ON DELETE RESTRICT,
  status text NOT NULL CHECK (status IN ('none', 'applied', 'approved', 'paused', 'suspended', 'removed')),
  status_at timestamptz NOT NULL DEFAULT now(),
  status_reason text,
  city_id uuid REFERENCES public.delivery_cities(id),
  approved_application_id uuid,
  decided_by uuid,
  phone_changed_at timestamptz,
  -- A short WhatsApp conversation with a member (the BANK change); expires after 30 minutes.
  step text CHECK (step IS NULL OR step ~ '^[a-z_]{2,40}$'),
  step_data jsonb NOT NULL DEFAULT '{}'::jsonb CHECK (jsonb_typeof(step_data) = 'object' AND length(step_data::text) <= 2000),
  step_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT now()
);
COMMENT ON TABLE public.rider_pool_members IS
  'M605 WD-S11/F50: a rider''s Waaiio Delivery pool status, apart from step 1 shop links. Written only by private.wdr_* functions.';

-- AT-23: only an approved pool member may be offered a pool job (PR-7 calls this from the offer audience).
CREATE OR REPLACE FUNCTION private.wdr_pool_rider_offerable(p_rider_id uuid) RETURNS boolean
LANGUAGE sql STABLE SECURITY INVOKER SET search_path = '' AS $$
  SELECT EXISTS (SELECT 1 FROM public.rider_pool_members m WHERE m.rider_id = p_rider_id AND m.status = 'approved')
$$;

-- WD-F56: a phone number change locks bank changes for 7 days. Step 1 never changes riders.phone; if anything does,
-- the time is kept on the pool row.
CREATE OR REPLACE FUNCTION private.wdr_phone_changed() RETURNS trigger
LANGUAGE plpgsql SECURITY INVOKER SET search_path = '' AS $$
BEGIN
  IF NEW.phone IS DISTINCT FROM OLD.phone THEN
    UPDATE public.rider_pool_members SET phone_changed_at = now() WHERE rider_id = NEW.id;
  END IF;
  RETURN NEW;
END;
$$;
DROP TRIGGER IF EXISTS pool_phone_change_mark ON public.riders;
CREATE TRIGGER pool_phone_change_mark AFTER UPDATE OF phone ON public.riders
  FOR EACH ROW EXECUTE FUNCTION private.wdr_phone_changed();

-- ════════════════════════════════════════════════════════════════════════════
-- §2. Rider terms (contractor terms; the lawyer writes them, Q1)
-- ════════════════════════════════════════════════════════════════════════════
CREATE TABLE IF NOT EXISTS public.rider_terms (
  version integer PRIMARY KEY CHECK (version >= 1),
  body text NOT NULL CHECK (length(btrim(body)) BETWEEN 50 AND 20000),
  owner_ok_ref text NOT NULL CHECK (length(btrim(owner_ok_ref)) BETWEEN 10 AND 500),
  published_by uuid NOT NULL,
  step_up_id uuid NOT NULL UNIQUE,
  published_at timestamptz NOT NULL DEFAULT now()
);
COMMENT ON TABLE public.rider_terms IS
  'M605 WD-F46: Waaiio rider (contractor) terms. Append-only; published with a recorded Owner OK. None at launch.';
CREATE OR REPLACE FUNCTION private.wdr_latest_terms() RETURNS integer
LANGUAGE sql STABLE SECURITY INVOKER SET search_path = '' AS $$
  SELECT max(version) FROM public.rider_terms
$$;

DROP TRIGGER IF EXISTS pool_terms_frozen ON public.rider_terms;
CREATE TRIGGER pool_terms_frozen BEFORE UPDATE OR DELETE ON public.rider_terms
  FOR EACH ROW EXECUTE FUNCTION private.wdr_frozen();

-- ════════════════════════════════════════════════════════════════════════════
-- §3. Applications (WD-F46/F47)
-- ════════════════════════════════════════════════════════════════════════════
CREATE TABLE IF NOT EXISTS public.rider_applications (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  rider_id uuid NOT NULL REFERENCES public.riders(id) ON DELETE RESTRICT,
  channel text NOT NULL CHECK (channel IN ('whatsapp', 'desk')),
  status text NOT NULL DEFAULT 'in_progress'
    CHECK (status IN ('in_progress', 'submitted', 'more_info', 'approved', 'rejected', 'withdrawn')),
  step text CHECK (step IS NULL OR step ~ '^[a-z_]{2,40}$'),
  step_data jsonb NOT NULL DEFAULT '{}'::jsonb CHECK (jsonb_typeof(step_data) = 'object' AND length(step_data::text) <= 2000),
  -- When the rider's WhatsApp step was last set: a step older than 30 minutes no longer captures their messages.
  step_at timestamptz,
  full_name text CHECK (full_name IS NULL OR length(btrim(full_name)) BETWEEN 3 AND 120),
  date_of_birth date,
  city_id uuid REFERENCES public.delivery_cities(id),
  vehicle_type text CHECK (vehicle_type IS NULL OR vehicle_type IN ('bike', 'tricycle', 'car')),
  plate_number text CHECK (plate_number IS NULL OR plate_number ~ '^[A-Z0-9 -]{3,12}$'),
  id_type text CHECK (id_type IS NULL OR id_type IN ('nin', 'voters_card', 'drivers_licence')),
  id_number_last4 text CHECK (id_number_last4 IS NULL OR id_number_last4 ~ '^[A-Z0-9]{4}$'),
  id_number_hmac text CHECK (id_number_hmac IS NULL OR id_number_hmac ~ '^[0-9a-f]{64}$'),
  nin_last4 text CHECK (nin_last4 IS NULL OR nin_last4 ~ '^[0-9]{4}$'),
  nin_hmac text CHECK (nin_hmac IS NULL OR nin_hmac ~ '^[0-9a-f]{64}$'),
  lasrra_held boolean,
  lasdri_held boolean,
  emergency_name text CHECK (emergency_name IS NULL OR length(btrim(emergency_name)) BETWEEN 2 AND 80),
  emergency_phone text CHECK (emergency_phone IS NULL OR emergency_phone ~ '^[1-9][0-9]{6,14}$'),
  orientation_score smallint CHECK (orientation_score IS NULL OR orientation_score BETWEEN 0 AND 5),
  orientation_passed_at timestamptz,
  terms_version integer REFERENCES public.rider_terms(version),
  terms_accepted_at timestamptz,
  nin_check text CHECK (nin_check IS NULL OR nin_check IN ('match', 'no_match')),
  nin_checked_by uuid,
  nin_checked_at timestamptz,
  nin_check_note text CHECK (nin_check_note IS NULL OR length(nin_check_note) <= 500),
  created_by_admin uuid,
  submitted_at timestamptz,
  decided_by uuid,
  decided_at timestamptz,
  decision_reason text,
  name_override_reason text,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT rider_applications_desk_admin CHECK (channel <> 'desk' OR created_by_admin IS NOT NULL),
  CONSTRAINT rider_applications_orientation CHECK (orientation_passed_at IS NULL OR orientation_score = 5),
  CONSTRAINT rider_applications_terms CHECK ((terms_version IS NULL) = (terms_accepted_at IS NULL)),
  CONSTRAINT rider_applications_nin_check CHECK ((nin_check IS NULL) = (nin_checked_by IS NULL)
    AND (nin_check IS NULL) = (nin_checked_at IS NULL))
);
CREATE UNIQUE INDEX IF NOT EXISTS rider_applications_one_open
  ON public.rider_applications (rider_id) WHERE status IN ('in_progress', 'submitted', 'more_info');
CREATE INDEX IF NOT EXISTS rider_applications_queue ON public.rider_applications (status, submitted_at);
CREATE INDEX IF NOT EXISTS rider_applications_id_hmac ON public.rider_applications (id_number_hmac) WHERE id_number_hmac IS NOT NULL;
CREATE INDEX IF NOT EXISTS rider_applications_nin_hmac ON public.rider_applications (nin_hmac) WHERE nin_hmac IS NOT NULL;
COMMENT ON TABLE public.rider_applications IS
  'M605 WD-F46/F47: pool rider sign-up (WhatsApp RIDER JOIN or desk). ID/NIN numbers are last 4 + keyed HMAC only. Written only by private.wdr_* functions.';

-- ════════════════════════════════════════════════════════════════════════════
-- §4. Documents (WD-F48): files live in the private bucket; rows point at them
-- ════════════════════════════════════════════════════════════════════════════
CREATE TABLE IF NOT EXISTS public.rider_documents (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  application_id uuid NOT NULL REFERENCES public.rider_applications(id) ON DELETE RESTRICT,
  rider_id uuid NOT NULL REFERENCES public.riders(id) ON DELETE RESTRICT,
  kind text NOT NULL CHECK (kind IN ('id_photo', 'nin_photo', 'selfie', 'licence', 'vehicle_licence', 'proof_of_ownership',
    'roadworthiness', 'insurance', 'lasrra', 'lasdri')),
  storage_path text NOT NULL UNIQUE
    CHECK (storage_path ~ '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\.(jpg|png)$'),
  content_type text NOT NULL CHECK (content_type IN ('image/jpeg', 'image/png')),
  size_bytes integer NOT NULL CHECK (size_bytes BETWEEN 1 AND 5242880),
  sha256 text NOT NULL CHECK (sha256 ~ '^[0-9a-f]{64}$'),
  uploaded_via text NOT NULL CHECK (uploaded_via IN ('whatsapp', 'desk')),
  uploaded_by_admin uuid,
  uploaded_at timestamptz NOT NULL DEFAULT now(),
  superseded_at timestamptz,
  deleted_at timestamptz,
  CONSTRAINT rider_documents_desk_admin CHECK (uploaded_via <> 'desk' OR uploaded_by_admin IS NOT NULL)
);
CREATE UNIQUE INDEX IF NOT EXISTS rider_documents_one_current
  ON public.rider_documents (application_id, kind) WHERE superseded_at IS NULL AND deleted_at IS NULL;
COMMENT ON TABLE public.rider_documents IS
  'M605 WD-F48: rider ID, NIN, selfie, licence, vehicle papers, LASRRA/LASDRI photos in the private rider-documents bucket. Viewed by admins only through private.wdr_document_for_view (audited, short-lived signed URL).';

-- Only superseded_at and deleted_at may be set, once each; rows are never deleted.
CREATE OR REPLACE FUNCTION private.wdr_document_guard() RETURNS trigger
LANGUAGE plpgsql SECURITY INVOKER SET search_path = '' AS $$
BEGIN
  IF TG_OP = 'DELETE' THEN RAISE EXCEPTION 'rider document rows are never deleted' USING ERRCODE = '42501'; END IF;
  IF (NEW.id, NEW.application_id, NEW.rider_id, NEW.kind, NEW.storage_path, NEW.content_type, NEW.size_bytes, NEW.sha256,
      NEW.uploaded_via, NEW.uploaded_by_admin, NEW.uploaded_at)
     IS DISTINCT FROM (OLD.id, OLD.application_id, OLD.rider_id, OLD.kind, OLD.storage_path, OLD.content_type, OLD.size_bytes,
      OLD.sha256, OLD.uploaded_via, OLD.uploaded_by_admin, OLD.uploaded_at)
     OR (OLD.superseded_at IS NOT NULL AND NEW.superseded_at IS DISTINCT FROM OLD.superseded_at)
     OR (OLD.deleted_at IS NOT NULL AND NEW.deleted_at IS DISTINCT FROM OLD.deleted_at) THEN
    RAISE EXCEPTION 'a rider document row cannot be edited' USING ERRCODE = '42501';
  END IF;
  RETURN NEW;
END;
$$;
DROP TRIGGER IF EXISTS pool_documents_guard ON public.rider_documents;
CREATE TRIGGER pool_documents_guard BEFORE UPDATE OR DELETE ON public.rider_documents
  FOR EACH ROW EXECUTE FUNCTION private.wdr_document_guard();

-- The private bucket (service role only; signed links of 60 s for admins).
INSERT INTO storage.buckets (id, name, public) VALUES ('rider-documents', 'rider-documents', false)
ON CONFLICT (id) DO UPDATE SET public = false;
DO $$ BEGIN
  IF EXISTS (SELECT 1 FROM information_schema.columns WHERE table_schema = 'storage' AND table_name = 'buckets' AND column_name = 'file_size_limit')
     AND EXISTS (SELECT 1 FROM information_schema.columns WHERE table_schema = 'storage' AND table_name = 'buckets' AND column_name = 'allowed_mime_types') THEN
    EXECUTE $q$UPDATE storage.buckets SET file_size_limit = 5242880, allowed_mime_types = ARRAY['image/jpeg','image/png']
      WHERE id = 'rider-documents'$q$;
  END IF;
END $$;
DROP POLICY IF EXISTS "Service manages rider documents" ON storage.objects;
CREATE POLICY "Service manages rider documents" ON storage.objects
  FOR ALL TO service_role USING (bucket_id = 'rider-documents') WITH CHECK (bucket_id = 'rider-documents');

-- ════════════════════════════════════════════════════════════════════════════
-- §5. Payout accounts and bank changes (WD-F46 bank step, WD-F56)
-- ════════════════════════════════════════════════════════════════════════════
CREATE TABLE IF NOT EXISTS public.rider_payout_accounts (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  rider_id uuid NOT NULL REFERENCES public.riders(id) ON DELETE RESTRICT,
  application_id uuid REFERENCES public.rider_applications(id) ON DELETE RESTRICT,
  purpose text NOT NULL CHECK (purpose IN ('signup', 'change')),
  bank_code text NOT NULL CHECK (bank_code ~ '^[0-9A-Za-z]{2,10}$'),
  bank_name text NOT NULL CHECK (length(btrim(bank_name)) BETWEEN 2 AND 80),
  account_last4 text NOT NULL CHECK (account_last4 ~ '^[0-9]{4}$'),
  account_hmac text NOT NULL CHECK (account_hmac ~ '^[0-9a-f]{64}$'),
  resolved_name text NOT NULL CHECK (length(btrim(resolved_name)) BETWEEN 2 AND 120),
  name_match text NOT NULL CHECK (name_match IN ('pass', 'mismatch')),
  recipient_code text NOT NULL CHECK (recipient_code ~ '^RCP_[A-Za-z0-9]{4,40}$'),
  status text NOT NULL CHECK (status IN ('pending', 'awaiting_rider', 'awaiting_admin', 'on_hold', 'active', 'replaced',
    'rejected', 'cancelled')),
  rider_confirmed_at timestamptz,
  approved_by uuid,
  approved_at timestamptz,
  hold_until timestamptz,
  decided_by uuid,
  decided_at timestamptz,
  reason text,
  created_by_admin uuid,
  created_at timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT rider_payout_accounts_purpose_status CHECK (
    (purpose = 'signup' AND status IN ('pending', 'active', 'replaced', 'cancelled', 'rejected'))
    OR (purpose = 'change' AND status IN ('awaiting_rider', 'awaiting_admin', 'on_hold', 'active', 'replaced', 'rejected', 'cancelled'))),
  -- WD-F56: a change goes ahead only with the rider's YES, a name match and an approving admin; then the hold.
  CONSTRAINT rider_payout_accounts_change_gates CHECK (
    purpose <> 'change' OR status NOT IN ('awaiting_admin', 'on_hold', 'active', 'replaced') OR rider_confirmed_at IS NOT NULL),
  CONSTRAINT rider_payout_accounts_change_approved CHECK (
    purpose <> 'change' OR status NOT IN ('on_hold', 'active', 'replaced')
    OR (name_match = 'pass' AND approved_by IS NOT NULL AND approved_at IS NOT NULL AND hold_until IS NOT NULL))
);
CREATE UNIQUE INDEX IF NOT EXISTS rider_payout_accounts_one_current
  ON public.rider_payout_accounts (rider_id) WHERE status IN ('active', 'on_hold');
CREATE UNIQUE INDEX IF NOT EXISTS rider_payout_accounts_one_change
  ON public.rider_payout_accounts (rider_id) WHERE status IN ('awaiting_rider', 'awaiting_admin');
CREATE UNIQUE INDEX IF NOT EXISTS rider_payout_accounts_one_signup
  ON public.rider_payout_accounts (application_id) WHERE status = 'pending';
CREATE INDEX IF NOT EXISTS rider_payout_accounts_hmac ON public.rider_payout_accounts (account_hmac);
COMMENT ON TABLE public.rider_payout_accounts IS
  'M605 WD-S11/F56: where a pool rider''s pay goes. Account numbers are last 4 + keyed HMAC; the Paystack recipient is created on the rider-payout account. Changes: rider YES, name match, admin approval (step-up), then the bank_change_hold_hours hold.';

-- Bank details and the decision fields never change after the fact; only the status moves forward.
CREATE OR REPLACE FUNCTION private.wdr_account_guard() RETURNS trigger
LANGUAGE plpgsql SECURITY INVOKER SET search_path = '' AS $$
BEGIN
  IF TG_OP = 'DELETE' THEN RAISE EXCEPTION 'payout account rows are never deleted' USING ERRCODE = '42501'; END IF;
  IF (NEW.id, NEW.rider_id, NEW.application_id, NEW.purpose, NEW.bank_code, NEW.bank_name, NEW.account_last4,
      NEW.account_hmac, NEW.resolved_name, NEW.name_match, NEW.recipient_code, NEW.created_by_admin, NEW.created_at)
     IS DISTINCT FROM (OLD.id, OLD.rider_id, OLD.application_id, OLD.purpose, OLD.bank_code, OLD.bank_name, OLD.account_last4,
      OLD.account_hmac, OLD.resolved_name, OLD.name_match, OLD.recipient_code, OLD.created_by_admin, OLD.created_at) THEN
    RAISE EXCEPTION 'payout account details cannot be edited; start a bank change' USING ERRCODE = '42501';
  END IF;
  IF OLD.status IN ('replaced', 'rejected', 'cancelled') THEN
    RAISE EXCEPTION 'a % payout account is final', OLD.status USING ERRCODE = '42501';
  END IF;
  RETURN NEW;
END;
$$;
DROP TRIGGER IF EXISTS pool_accounts_guard ON public.rider_payout_accounts;
CREATE TRIGGER pool_accounts_guard BEFORE UPDATE OR DELETE ON public.rider_payout_accounts
  FOR EACH ROW EXECUTE FUNCTION private.wdr_account_guard();

-- ════════════════════════════════════════════════════════════════════════════
-- §6. Earnings ledger (WD-M11; earnings only)
-- ════════════════════════════════════════════════════════════════════════════
CREATE TABLE IF NOT EXISTS public.rider_earnings (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  rider_id uuid NOT NULL REFERENCES public.riders(id) ON DELETE RESTRICT,
  job_id uuid NOT NULL REFERENCES public.delivery_jobs(id) ON DELETE RESTRICT,
  amount_minor bigint NOT NULL CHECK (amount_minor <> 0 AND abs(amount_minor) <= 100000000),
  currency text NOT NULL CHECK (currency ~ '^[A-Z]{3}$'),
  kind text NOT NULL CHECK (kind IN ('job', 'cancel_trip', 'adjustment')),
  corrects_earning_id uuid REFERENCES public.rider_earnings(id) ON DELETE RESTRICT,
  idempotency_key text UNIQUE CHECK (idempotency_key IS NULL OR idempotency_key ~ '^[A-Za-z0-9_.:-]{8,100}$'),
  reason text,
  created_by uuid,
  step_up_id uuid UNIQUE,
  created_at timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT rider_earnings_shape CHECK (
    (kind IN ('job', 'cancel_trip') AND amount_minor > 0 AND corrects_earning_id IS NULL AND idempotency_key IS NULL
      AND step_up_id IS NULL)
    OR (kind = 'adjustment' AND corrects_earning_id IS NOT NULL AND idempotency_key IS NOT NULL AND created_by IS NOT NULL
      AND step_up_id IS NOT NULL AND length(btrim(COALESCE(reason, ''))) BETWEEN 10 AND 500))
);
-- AT-27e: one job row and one cancel_trip row per job; any number of adjustments.
CREATE UNIQUE INDEX IF NOT EXISTS rider_earnings_one_per_job_kind
  ON public.rider_earnings (job_id, kind) WHERE kind <> 'adjustment';
CREATE INDEX IF NOT EXISTS rider_earnings_rider ON public.rider_earnings (rider_id, created_at DESC);
COMMENT ON TABLE public.rider_earnings IS
  'M605 WD-M11: what Waaiio owes pool riders, one row per job and kind; adjustments reference the row they correct. Append-only. Payouts come in PR-6.';
DROP TRIGGER IF EXISTS pool_earnings_frozen ON public.rider_earnings;
CREATE TRIGGER pool_earnings_frozen BEFORE UPDATE OR DELETE ON public.rider_earnings
  FOR EACH ROW EXECUTE FUNCTION private.wdr_frozen();

-- ════════════════════════════════════════════════════════════════════════════
-- RLS and grants (DB-003): no client access at all; the service role reads, functions write
-- ════════════════════════════════════════════════════════════════════════════
ALTER TABLE public.rider_pool_members ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.rider_terms ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.rider_applications ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.rider_documents ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.rider_payout_accounts ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.rider_earnings ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON public.rider_pool_members, public.rider_terms, public.rider_applications, public.rider_documents,
  public.rider_payout_accounts, public.rider_earnings FROM PUBLIC, anon, authenticated, service_role;
GRANT SELECT ON public.rider_pool_members, public.rider_terms, public.rider_applications, public.rider_documents,
  public.rider_payout_accounts, public.rider_earnings TO service_role;

-- ════════════════════════════════════════════════════════════════════════════
-- §7. Step-up action types (the M603 list plus three)
-- ════════════════════════════════════════════════════════════════════════════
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
    'refund_request_decide',
    'reply_topup','reply_rate_set','reply_rate_remove',
    'delivery_tariff_create','delivery_setting_change',
    'delivery_rider_bank_approve','delivery_rider_adjust','delivery_rider_approve'
  ));

-- ════════════════════════════════════════════════════════════════════════════
-- Sign-up functions
-- ════════════════════════════════════════════════════════════════════════════

-- What is still missing, in the order the WhatsApp sign-up asks for it.
CREATE OR REPLACE FUNCTION private.wdr_missing(p_application_id uuid) RETURNS text[]
LANGUAGE plpgsql STABLE SECURITY INVOKER SET search_path = '' AS $$
DECLARE a record; v text[] := '{}'; k text;
  docs text[] := ARRAY(SELECT d.kind FROM public.rider_documents d
                        WHERE d.application_id = p_application_id AND d.superseded_at IS NULL AND d.deleted_at IS NULL);
BEGIN
  SELECT * INTO a FROM public.rider_applications WHERE id = p_application_id;
  IF NOT FOUND THEN RETURN ARRAY['application']; END IF;
  IF a.full_name IS NULL THEN v := array_append(v, 'full_name'); END IF;
  IF a.date_of_birth IS NULL THEN v := array_append(v, 'date_of_birth'); END IF;
  IF a.city_id IS NULL THEN v := array_append(v, 'city'); END IF;
  IF a.vehicle_type IS NULL THEN v := array_append(v, 'vehicle_type'); END IF;
  IF a.plate_number IS NULL THEN v := array_append(v, 'plate_number'); END IF;
  IF a.id_type IS NULL THEN v := array_append(v, 'id_type'); END IF;
  IF a.id_number_hmac IS NULL THEN v := array_append(v, 'id_number'); END IF;
  -- With a NIN as the ID, the ID photo is the NIN slip/card photo.
  IF COALESCE(a.id_type, 'nin') <> 'nin' AND NOT ('id_photo' = ANY (docs)) THEN v := array_append(v, 'id_photo'); END IF;
  IF a.nin_hmac IS NULL THEN v := array_append(v, 'nin_number'); END IF;
  IF NOT ('nin_photo' = ANY (docs)) THEN v := array_append(v, 'nin_photo'); END IF;
  FOREACH k IN ARRAY ARRAY['selfie', 'licence', 'vehicle_licence', 'proof_of_ownership', 'roadworthiness', 'insurance'] LOOP
    IF NOT (k = ANY (docs)) THEN v := array_append(v, k); END IF;
  END LOOP;
  IF a.lasrra_held IS NULL THEN v := array_append(v, 'lasrra_held');
  ELSIF a.lasrra_held AND NOT ('lasrra' = ANY (docs)) THEN v := array_append(v, 'lasrra'); END IF;
  IF a.lasdri_held IS NULL THEN v := array_append(v, 'lasdri_held');
  ELSIF a.lasdri_held AND NOT ('lasdri' = ANY (docs)) THEN v := array_append(v, 'lasdri'); END IF;
  IF NOT EXISTS (SELECT 1 FROM public.rider_payout_accounts p WHERE p.application_id = a.id AND p.status = 'pending') THEN
    v := array_append(v, 'bank');
  -- An account the desk entered needs the rider's own YES on WhatsApp before approval (CTO, PR #1318 review).
  ELSIF EXISTS (SELECT 1 FROM public.rider_payout_accounts p WHERE p.application_id = a.id AND p.status = 'pending'
                 AND p.rider_confirmed_at IS NULL) THEN
    v := array_append(v, 'bank_confirm');
  END IF;
  IF a.emergency_name IS NULL OR a.emergency_phone IS NULL THEN v := array_append(v, 'emergency_contact'); END IF;
  IF a.orientation_passed_at IS NULL THEN v := array_append(v, 'orientation'); END IF;
  IF a.terms_version IS NULL OR a.terms_version IS DISTINCT FROM private.wdr_latest_terms() THEN v := array_append(v, 'terms'); END IF;
  RETURN v;
END;
$$;

-- The application a caller may change: the rider (by the phone the message came from) or a desk admin.
CREATE OR REPLACE FUNCTION private.wdr_open_app(p_application_id uuid, p_phone text, p_admin_id uuid)
RETURNS public.rider_applications
LANGUAGE plpgsql SECURITY INVOKER SET search_path = '' AS $$
DECLARE a public.rider_applications;
BEGIN
  IF (p_phone IS NULL) = (p_admin_id IS NULL) THEN RAISE EXCEPTION 'rider_signup_refused: invalid_caller'; END IF;
  SELECT * INTO a FROM public.rider_applications WHERE id = p_application_id FOR UPDATE;
  IF NOT FOUND THEN RAISE EXCEPTION 'rider_signup_refused: not_found'; END IF;
  IF p_phone IS NOT NULL AND NOT EXISTS (SELECT 1 FROM public.riders r WHERE r.id = a.rider_id AND r.phone = p_phone) THEN
    RAISE EXCEPTION 'rider_signup_refused: not_found';
  END IF;
  IF a.status NOT IN ('in_progress', 'more_info') THEN RAISE EXCEPTION 'rider_signup_refused: not_open'; END IF;
  IF NOT private.wdr_platform_on() THEN RAISE EXCEPTION 'rider_signup_refused: platform_off'; END IF;
  RETURN a;
END;
$$;

-- The application's state without secrets (no HMACs): what the WhatsApp flow and the desk form show.
CREATE OR REPLACE FUNCTION private.wdr_app_json(p_application_id uuid) RETURNS jsonb
LANGUAGE sql STABLE SECURITY INVOKER SET search_path = '' AS $$
  SELECT jsonb_build_object('id', a.id, 'rider_id', a.rider_id, 'channel', a.channel, 'status', a.status, 'step', a.step,
    'step_data', a.step_data, 'full_name', a.full_name, 'date_of_birth', a.date_of_birth, 'city_id', a.city_id,
    'vehicle_type', a.vehicle_type, 'plate_number', a.plate_number, 'id_type', a.id_type,
    'id_number_last4', a.id_number_last4, 'nin_last4', a.nin_last4, 'lasrra_held', a.lasrra_held,
    'lasdri_held', a.lasdri_held, 'emergency_name', a.emergency_name, 'orientation_score', a.orientation_score,
    'orientation_passed', a.orientation_passed_at IS NOT NULL, 'terms_version', a.terms_version,
    'decision_reason', CASE WHEN a.status = 'more_info' THEN a.decision_reason END,
    'pending_account', (SELECT jsonb_build_object('bank_name', p.bank_name, 'account_last4', p.account_last4)
       FROM public.rider_payout_accounts p WHERE p.application_id = a.id AND p.status = 'pending'),
    'missing', to_jsonb(private.wdr_missing(a.id)))
  FROM public.rider_applications a WHERE a.id = p_application_id
$$;

-- RIDER JOIN on WhatsApp, or the desk starting a sign-up for a phone number. Re-uses the rider's open application.
CREATE OR REPLACE FUNCTION private.wdr_start(p_phone text, p_channel text, p_admin_id uuid) RETURNS jsonb
LANGUAGE plpgsql SECURITY DEFINER SET search_path = '' AS $$
DECLARE v_rider uuid; m record; a record; v_id uuid;
BEGIN
  IF p_phone IS NULL OR p_phone !~ '^[1-9][0-9]{6,14}$' OR p_channel NOT IN ('whatsapp', 'desk')
     OR (p_channel = 'desk') <> (p_admin_id IS NOT NULL) THEN
    RETURN jsonb_build_object('refused', 'invalid_request');
  END IF;
  IF NOT private.wdr_platform_on() OR private.wdr_latest_terms() IS NULL THEN RETURN jsonb_build_object('refused', 'not_open'); END IF;
  INSERT INTO public.riders (phone) VALUES (p_phone) ON CONFLICT (phone) DO NOTHING;
  SELECT id INTO v_rider FROM public.riders WHERE phone = p_phone FOR UPDATE;
  SELECT * INTO m FROM public.rider_pool_members WHERE rider_id = v_rider;
  IF m.status IN ('approved', 'paused', 'suspended') THEN RETURN jsonb_build_object('refused', 'already_member', 'status', m.status); END IF;
  IF m.status = 'removed' THEN RETURN jsonb_build_object('refused', 'removed'); END IF;
  SELECT * INTO a FROM public.rider_applications WHERE rider_id = v_rider AND status IN ('in_progress', 'submitted', 'more_info');
  IF FOUND THEN
    RETURN jsonb_build_object('application', private.wdr_app_json(a.id), 'resumed', true);
  END IF;
  INSERT INTO public.rider_applications (rider_id, channel, created_by_admin) VALUES (v_rider, p_channel, p_admin_id)
  RETURNING id INTO v_id;
  IF p_admin_id IS NOT NULL THEN
    PERFORM private.wdr_audit(p_admin_id, 'waaiio_delivery_rider_desk_signup', 'rider_application', v_id, '{}'::jsonb);
  END IF;
  RETURN jsonb_build_object('application', private.wdr_app_json(v_id), 'resumed', false);
END;
$$;

-- Everything the WhatsApp handler needs for one phone number: is the pool open, the rider's pool status, the open
-- application (if any) and a bank change waiting for the rider's YES.
CREATE OR REPLACE FUNCTION private.wdr_whatsapp_state(p_phone text) RETURNS jsonb
LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path = '' AS $$
DECLARE v_rider uuid; m record; a record; c record;
BEGIN
  IF NOT private.wdr_platform_on() THEN RETURN jsonb_build_object('open', false); END IF;
  SELECT id INTO v_rider FROM public.riders WHERE phone = p_phone;
  SELECT * INTO m FROM public.rider_pool_members WHERE rider_id = v_rider;
  SELECT * INTO a FROM public.rider_applications WHERE rider_id = v_rider AND status IN ('in_progress', 'submitted', 'more_info');
  SELECT * INTO c FROM public.rider_payout_accounts WHERE rider_id = v_rider AND status = 'awaiting_rider';
  RETURN jsonb_build_object('open', private.wdr_latest_terms() IS NOT NULL, 'member_status', m.status,
    'member_name', (SELECT ap.full_name FROM public.rider_applications ap WHERE ap.id = m.approved_application_id),
    'member_step', CASE WHEN m.step IS NOT NULL AND m.step_at > now() - interval '30 minutes'
      THEN jsonb_build_object('step', m.step, 'data', m.step_data) END,
    -- Like the member step: a sign-up step older than 30 minutes no longer captures the rider's messages (they go
    -- to the bot); RIDER JOIN resumes the sign-up.
    'application', CASE WHEN a.id IS NULL THEN NULL ELSE private.wdr_app_json(a.id)
      || CASE WHEN a.step_at IS NULL OR a.step_at <= now() - interval '30 minutes' THEN jsonb_build_object('step', NULL)
         ELSE '{}'::jsonb END END,
    'bank_change', CASE WHEN c.id IS NULL THEN NULL ELSE jsonb_build_object('id', c.id, 'bank_name', c.bank_name,
      'account_last4', c.account_last4) END);
END;
$$;

-- The member's current WhatsApp step (BANK change), set or cleared by the handler. Approved or paused members only.
CREATE OR REPLACE FUNCTION private.wdr_member_step(p_phone text, p_step text, p_step_data jsonb) RETURNS jsonb
LANGUAGE plpgsql SECURITY DEFINER SET search_path = '' AS $$
DECLARE v_rider uuid;
BEGIN
  IF NOT private.wdr_platform_on() THEN RETURN jsonb_build_object('refused', 'platform_off'); END IF;
  IF p_step IS NOT NULL AND p_step !~ '^[a-z_]{2,40}$' THEN RETURN jsonb_build_object('refused', 'invalid_step'); END IF;
  IF p_step_data IS NOT NULL AND (jsonb_typeof(p_step_data) <> 'object' OR length(p_step_data::text) > 2000) THEN
    RETURN jsonb_build_object('refused', 'invalid_step');
  END IF;
  SELECT r.id INTO v_rider FROM public.riders r JOIN public.rider_pool_members m ON m.rider_id = r.id
   WHERE r.phone = p_phone AND m.status IN ('approved', 'paused');
  IF v_rider IS NULL THEN RETURN jsonb_build_object('refused', 'not_member'); END IF;
  UPDATE public.rider_pool_members SET step = p_step, step_data = COALESCE(p_step_data, '{}'::jsonb),
    step_at = CASE WHEN p_step IS NULL THEN NULL ELSE now() END WHERE rider_id = v_rider;
  RETURN jsonb_build_object('step', p_step);
END;
$$;

-- One sign-up answer (WD-F46). ID/NIN numbers arrive as {last4, hmac}; the server computed the keyed HMAC.
CREATE OR REPLACE FUNCTION private.wdr_answer(p_application_id uuid, p_phone text, p_admin_id uuid, p_field text,
  p_value jsonb, p_step text, p_step_data jsonb) RETURNS jsonb
LANGUAGE plpgsql SECURITY DEFINER SET search_path = '' AS $$
DECLARE a public.rider_applications; v_text text; v_date date; v_score integer; v_min_age integer; v_tz text; v_phone text;
BEGIN
  a := private.wdr_open_app(p_application_id, p_phone, p_admin_id);
  v_text := CASE WHEN jsonb_typeof(p_value) = 'string' THEN btrim(p_value #>> '{}') END;
  -- The payout name (the name the bank account must match) on a WhatsApp sign-up comes only from the rider.
  IF p_admin_id IS NOT NULL AND p_field = 'full_name' AND a.channel = 'whatsapp' THEN
    RETURN jsonb_build_object('refused', 'rider_only');
  END IF;
  IF p_field = 'full_name' THEN
    IF v_text IS NULL OR length(v_text) NOT BETWEEN 3 AND 120 OR v_text !~ '\S\s+\S' THEN RETURN jsonb_build_object('refused', 'invalid_value'); END IF;
    UPDATE public.rider_applications SET full_name = regexp_replace(v_text, '\s+', ' ', 'g') WHERE id = a.id;
  ELSIF p_field = 'date_of_birth' THEN
    BEGIN v_date := v_text::date; EXCEPTION WHEN OTHERS THEN RETURN jsonb_build_object('refused', 'invalid_value'); END;
    SELECT COALESCE((SELECT timezone FROM public.delivery_cities WHERE id = a.city_id), 'Africa/Lagos') INTO v_tz;
    IF v_date IS NULL OR v_date < date '1930-01-01' OR v_date > (now() AT TIME ZONE v_tz)::date THEN
      RETURN jsonb_build_object('refused', 'invalid_value');
    END IF;
    v_min_age := (SELECT (value #>> '{}')::integer FROM public.delivery_operational_settings WHERE key = 'min_rider_age');
    IF v_date > ((now() AT TIME ZONE v_tz)::date - make_interval(years => COALESCE(v_min_age, 18)))::date THEN
      RETURN jsonb_build_object('refused', 'too_young', 'min_age', COALESCE(v_min_age, 18));
    END IF;
    UPDATE public.rider_applications SET date_of_birth = v_date WHERE id = a.id;
  ELSIF p_field = 'city' THEN
    IF v_text IS NULL OR v_text !~ '^[0-9a-f-]{36}$' OR NOT EXISTS (SELECT 1 FROM public.delivery_cities WHERE id = v_text::uuid) THEN
      RETURN jsonb_build_object('refused', 'invalid_value');
    END IF;
    UPDATE public.rider_applications SET city_id = v_text::uuid WHERE id = a.id;
  ELSIF p_field = 'vehicle_type' THEN
    IF v_text IS NULL OR v_text NOT IN ('bike', 'tricycle', 'car') THEN RETURN jsonb_build_object('refused', 'invalid_value'); END IF;
    UPDATE public.rider_applications SET vehicle_type = v_text WHERE id = a.id;
  ELSIF p_field = 'plate_number' THEN
    v_text := upper(regexp_replace(COALESCE(v_text, ''), '\s+', ' ', 'g'));
    IF v_text !~ '^[A-Z0-9 -]{3,12}$' THEN RETURN jsonb_build_object('refused', 'invalid_value'); END IF;
    UPDATE public.rider_applications SET plate_number = v_text WHERE id = a.id;
  ELSIF p_field = 'id_type' THEN
    IF v_text IS NULL OR v_text NOT IN ('nin', 'voters_card', 'drivers_licence') THEN RETURN jsonb_build_object('refused', 'invalid_value'); END IF;
    -- A different ID type means a different number.
    UPDATE public.rider_applications SET id_type = v_text,
      id_number_last4 = CASE WHEN id_type IS DISTINCT FROM v_text THEN NULL ELSE id_number_last4 END,
      id_number_hmac = CASE WHEN id_type IS DISTINCT FROM v_text THEN NULL ELSE id_number_hmac END
     WHERE id = a.id;
  ELSIF p_field IN ('id_number', 'nin_number') THEN
    IF jsonb_typeof(p_value) <> 'object' OR COALESCE(p_value ->> 'hmac', '') !~ '^[0-9a-f]{64}$'
       OR COALESCE(p_value ->> 'last4', '') !~ (CASE WHEN p_field = 'nin_number' OR a.id_type = 'nin' THEN '^[0-9]{4}$' ELSE '^[A-Z0-9]{4}$' END) THEN
      RETURN jsonb_build_object('refused', 'invalid_value');
    END IF;
    IF p_field = 'id_number' THEN
      IF a.id_type IS NULL THEN RETURN jsonb_build_object('refused', 'invalid_value'); END IF;
      UPDATE public.rider_applications SET id_number_last4 = p_value ->> 'last4', id_number_hmac = p_value ->> 'hmac' WHERE id = a.id;
    END IF;
    -- With a NIN as the ID, the ID number is the NIN.
    IF p_field = 'nin_number' OR a.id_type = 'nin' THEN
      UPDATE public.rider_applications SET nin_last4 = p_value ->> 'last4', nin_hmac = p_value ->> 'hmac' WHERE id = a.id;
    END IF;
  ELSIF p_field IN ('lasrra_held', 'lasdri_held') THEN
    IF jsonb_typeof(p_value) <> 'boolean' THEN RETURN jsonb_build_object('refused', 'invalid_value'); END IF;
    IF p_field = 'lasrra_held' THEN UPDATE public.rider_applications SET lasrra_held = (p_value #>> '{}')::boolean WHERE id = a.id;
    ELSE UPDATE public.rider_applications SET lasdri_held = (p_value #>> '{}')::boolean WHERE id = a.id; END IF;
  ELSIF p_field = 'emergency_name' THEN
    IF v_text IS NULL OR length(v_text) NOT BETWEEN 2 AND 80 THEN RETURN jsonb_build_object('refused', 'invalid_value'); END IF;
    UPDATE public.rider_applications SET emergency_name = v_text WHERE id = a.id;
  ELSIF p_field = 'emergency_phone' THEN
    SELECT phone INTO v_phone FROM public.riders WHERE id = a.rider_id;
    IF v_text IS NULL OR v_text !~ '^[1-9][0-9]{6,14}$' OR v_text = v_phone THEN RETURN jsonb_build_object('refused', 'invalid_value'); END IF;
    UPDATE public.rider_applications SET emergency_phone = v_text WHERE id = a.id;
  ELSIF p_field = 'orientation' THEN
    -- The rider's own check (WhatsApp only): all five right passes.
    IF p_phone IS NULL THEN RETURN jsonb_build_object('refused', 'rider_only'); END IF;
    IF jsonb_typeof(p_value) <> 'number' THEN RETURN jsonb_build_object('refused', 'invalid_value'); END IF;
    v_score := (p_value #>> '{}')::integer;
    IF v_score NOT BETWEEN 0 AND 5 THEN RETURN jsonb_build_object('refused', 'invalid_value'); END IF;
    UPDATE public.rider_applications SET orientation_score = v_score,
      orientation_passed_at = CASE WHEN v_score = 5 THEN now() END WHERE id = a.id;
  ELSIF p_field = 'terms' THEN
    -- The rider's own agreement (WhatsApp only), to the current version.
    IF p_phone IS NULL THEN RETURN jsonb_build_object('refused', 'rider_only'); END IF;
    IF jsonb_typeof(p_value) <> 'number' OR (p_value #>> '{}')::integer IS DISTINCT FROM private.wdr_latest_terms() THEN
      RETURN jsonb_build_object('refused', 'terms_outdated');
    END IF;
    UPDATE public.rider_applications SET terms_version = (p_value #>> '{}')::integer, terms_accepted_at = now() WHERE id = a.id;
  ELSIF p_field = 'bank_confirm' THEN
    -- The rider's YES (or NO) to the account the desk entered. NO cancels it, so the rider enters their own.
    IF p_phone IS NULL THEN RETURN jsonb_build_object('refused', 'rider_only'); END IF;
    IF jsonb_typeof(p_value) <> 'boolean' THEN RETURN jsonb_build_object('refused', 'invalid_value'); END IF;
    IF (p_value #>> '{}')::boolean THEN
      UPDATE public.rider_payout_accounts SET rider_confirmed_at = now()
       WHERE application_id = a.id AND status = 'pending' AND rider_confirmed_at IS NULL;
    ELSE
      UPDATE public.rider_payout_accounts SET status = 'cancelled', decided_at = now(), reason = 'the rider said it is not their account'
       WHERE application_id = a.id AND status = 'pending' AND rider_confirmed_at IS NULL;
    END IF;
    IF NOT FOUND THEN RETURN jsonb_build_object('refused', 'invalid_value'); END IF;
  ELSIF p_field IS NOT NULL THEN
    RETURN jsonb_build_object('refused', 'unknown_field');
  END IF;
  IF p_step IS NOT NULL AND p_step !~ '^[a-z_]{2,40}$' THEN RETURN jsonb_build_object('refused', 'invalid_step'); END IF;
  IF p_step_data IS NOT NULL AND (jsonb_typeof(p_step_data) <> 'object' OR length(p_step_data::text) > 2000) THEN
    RETURN jsonb_build_object('refused', 'invalid_step');
  END IF;
  IF p_phone IS NOT NULL THEN
    UPDATE public.rider_applications SET step = p_step, step_data = COALESCE(p_step_data, '{}'::jsonb),
      step_at = CASE WHEN p_step IS NULL THEN NULL ELSE now() END, updated_at = now() WHERE id = a.id;
  ELSE
    -- A desk answer never moves the rider's WhatsApp step; it is audited (the field, never the value).
    UPDATE public.rider_applications SET updated_at = now() WHERE id = a.id;
    IF p_field IS NOT NULL THEN
      PERFORM private.wdr_audit(p_admin_id, 'waaiio_delivery_rider_desk_answer', 'rider_application', a.id,
        jsonb_build_object('field', p_field));
    END IF;
  END IF;
  RETURN jsonb_build_object('application', private.wdr_app_json(a.id));
END;
$$;

-- A document stored by the server in the private bucket. A newer photo of the same kind replaces the older one.
CREATE OR REPLACE FUNCTION private.wdr_add_document(p_application_id uuid, p_phone text, p_admin_id uuid, p_kind text,
  p_storage_path text, p_content_type text, p_size integer, p_sha256 text) RETURNS jsonb
LANGUAGE plpgsql SECURITY DEFINER SET search_path = '' AS $$
DECLARE a public.rider_applications; v_id uuid; d record;
BEGIN
  a := private.wdr_open_app(p_application_id, p_phone, p_admin_id);
  IF p_kind IS NULL OR p_kind NOT IN ('id_photo', 'nin_photo', 'selfie', 'licence', 'vehicle_licence', 'proof_of_ownership',
       'roadworthiness', 'insurance', 'lasrra', 'lasdri') THEN
    RETURN jsonb_build_object('refused', 'invalid_kind');
  END IF;
  IF p_storage_path IS NULL OR split_part(p_storage_path, '/', 1) <> a.rider_id::text THEN
    RETURN jsonb_build_object('refused', 'invalid_path');
  END IF;
  -- A path that is already recorded is never recorded again: the same photo of this sign-up is a replay (a double
  -- confirm), anything else is refused. Either way the caller must keep the file.
  SELECT id, application_id, kind INTO d FROM public.rider_documents WHERE storage_path = p_storage_path;
  IF FOUND THEN
    IF d.application_id = a.id AND d.kind = p_kind THEN
      RETURN jsonb_build_object('id', d.id, 'replayed', true, 'application', private.wdr_app_json(a.id));
    END IF;
    RETURN jsonb_build_object('refused', 'path_taken');
  END IF;
  BEGIN
    UPDATE public.rider_documents SET superseded_at = now()
     WHERE application_id = a.id AND kind = p_kind AND superseded_at IS NULL AND deleted_at IS NULL;
    INSERT INTO public.rider_documents (application_id, rider_id, kind, storage_path, content_type, size_bytes, sha256,
      uploaded_via, uploaded_by_admin)
    VALUES (a.id, a.rider_id, p_kind, p_storage_path, p_content_type, p_size, p_sha256,
      CASE WHEN p_admin_id IS NULL THEN 'whatsapp' ELSE 'desk' END, p_admin_id)
    RETURNING id INTO v_id;
  EXCEPTION WHEN unique_violation THEN
    -- Recorded at the same moment by another sign-up's call: keep the file, record nothing here.
    RETURN jsonb_build_object('refused', 'path_taken');
  END;
  UPDATE public.rider_applications SET updated_at = now() WHERE id = a.id;
  IF p_admin_id IS NOT NULL THEN
    PERFORM private.wdr_audit(p_admin_id, 'waaiio_delivery_rider_desk_document', 'rider_application', a.id,
      jsonb_build_object('kind', p_kind, 'document_id', v_id));
  END IF;
  RETURN jsonb_build_object('id', v_id, 'application', private.wdr_app_json(a.id));
END;
$$;

-- The sign-up payout account (WD-F46): resolved by Paystack on the server; a name mismatch goes to admin review.
CREATE OR REPLACE FUNCTION private.wdr_signup_bank(p_application_id uuid, p_phone text, p_admin_id uuid, p_bank_code text,
  p_bank_name text, p_last4 text, p_hmac text, p_resolved_name text, p_name_match text, p_recipient_code text) RETURNS jsonb
LANGUAGE plpgsql SECURITY DEFINER SET search_path = '' AS $$
DECLARE a public.rider_applications; v_id uuid;
BEGIN
  a := private.wdr_open_app(p_application_id, p_phone, p_admin_id);
  -- Where a rider is paid comes from the rider (CTO, PR #1318 review): the desk never sets the account of a WhatsApp
  -- sign-up, and an account the desk enters for a desk sign-up waits for the rider's YES (wdr_missing 'bank_confirm').
  IF p_admin_id IS NOT NULL AND a.channel = 'whatsapp' THEN RETURN jsonb_build_object('refused', 'rider_only'); END IF;
  UPDATE public.rider_payout_accounts SET status = 'cancelled', decided_at = now(), reason = 'replaced during sign-up'
   WHERE application_id = a.id AND status = 'pending';
  INSERT INTO public.rider_payout_accounts (rider_id, application_id, purpose, bank_code, bank_name, account_last4,
    account_hmac, resolved_name, name_match, recipient_code, status, created_by_admin, rider_confirmed_at)
  VALUES (a.rider_id, a.id, 'signup', p_bank_code, btrim(p_bank_name), p_last4, p_hmac, btrim(p_resolved_name), p_name_match,
    p_recipient_code, 'pending', p_admin_id, CASE WHEN p_phone IS NOT NULL THEN now() END)
  RETURNING id INTO v_id;
  UPDATE public.rider_applications SET updated_at = now() WHERE id = a.id;
  IF p_admin_id IS NOT NULL THEN
    PERFORM private.wdr_audit(p_admin_id, 'waaiio_delivery_rider_desk_bank', 'rider_application', a.id,
      jsonb_build_object('account_id', v_id, 'bank_name', btrim(p_bank_name), 'account_last4', p_last4, 'name_match', p_name_match));
  END IF;
  RETURN jsonb_build_object('id', v_id, 'name_match', p_name_match, 'application', private.wdr_app_json(a.id));
END;
$$;

-- The rider sends the finished application (W-D61). Refused while anything is missing.
CREATE OR REPLACE FUNCTION private.wdr_submit(p_application_id uuid, p_phone text) RETURNS jsonb
LANGUAGE plpgsql SECURITY DEFINER SET search_path = '' AS $$
DECLARE a public.rider_applications; v_missing text[];
BEGIN
  IF p_phone IS NULL THEN RETURN jsonb_build_object('refused', 'rider_only'); END IF;
  a := private.wdr_open_app(p_application_id, p_phone, NULL);
  v_missing := private.wdr_missing(a.id);
  IF cardinality(v_missing) > 0 THEN RETURN jsonb_build_object('refused', 'incomplete', 'missing', to_jsonb(v_missing)); END IF;
  UPDATE public.rider_applications SET status = 'submitted', submitted_at = now(), step = NULL, step_data = '{}'::jsonb,
    updated_at = now() WHERE id = a.id;
  INSERT INTO public.rider_pool_members (rider_id, status, city_id) VALUES (a.rider_id, 'applied', a.city_id)
  ON CONFLICT (rider_id) DO UPDATE SET status = 'applied', status_at = now(), status_reason = NULL, city_id = EXCLUDED.city_id;
  RETURN jsonb_build_object('status', 'submitted');
END;
$$;

-- The rider stops a sign-up (CANCEL); the documents are deleted 30 days later.
CREATE OR REPLACE FUNCTION private.wdr_withdraw(p_application_id uuid, p_phone text) RETURNS jsonb
LANGUAGE plpgsql SECURITY DEFINER SET search_path = '' AS $$
DECLARE a record;
BEGIN
  SELECT ap.* INTO a FROM public.rider_applications ap JOIN public.riders r ON r.id = ap.rider_id
   WHERE ap.id = p_application_id AND r.phone = p_phone AND ap.status IN ('in_progress', 'more_info') FOR UPDATE OF ap;
  IF NOT FOUND THEN RETURN jsonb_build_object('refused', 'not_open'); END IF;
  UPDATE public.rider_applications SET status = 'withdrawn', decided_at = now(), step = NULL, step_data = '{}'::jsonb,
    updated_at = now() WHERE id = a.id;
  UPDATE public.rider_payout_accounts SET status = 'cancelled', decided_at = now(), reason = 'sign-up withdrawn'
   WHERE application_id = a.id AND status = 'pending';
  UPDATE public.rider_pool_members SET status = 'none', status_at = now(), status_reason = 'withdrawn'
   WHERE rider_id = a.rider_id AND status = 'applied';
  RETURN jsonb_build_object('status', 'withdrawn');
END;
$$;

-- OL6: an admin compares the NIN slip/card photo with the selfie and the name (no paid identity check at launch).
CREATE OR REPLACE FUNCTION private.wdr_nin_check(p_admin_id uuid, p_application_id uuid, p_result text, p_note text) RETURNS jsonb
LANGUAGE plpgsql SECURITY DEFINER SET search_path = '' AS $$
DECLARE a record; v_note text := NULLIF(btrim(COALESCE(p_note, '')), '');
BEGIN
  IF p_admin_id IS NULL OR p_result NOT IN ('match', 'no_match') THEN RAISE EXCEPTION 'rider_decide_refused: invalid_request'; END IF;
  SELECT * INTO a FROM public.rider_applications WHERE id = p_application_id FOR UPDATE;
  IF NOT FOUND THEN RAISE EXCEPTION 'rider_decide_refused: not_found'; END IF;
  IF a.status <> 'submitted' THEN RAISE EXCEPTION 'rider_decide_refused: not_submitted'; END IF;
  IF NOT EXISTS (SELECT 1 FROM public.rider_documents d WHERE d.application_id = a.id AND d.kind = 'nin_photo'
                  AND d.superseded_at IS NULL AND d.deleted_at IS NULL) THEN
    RAISE EXCEPTION 'rider_decide_refused: nin_photo_missing';
  END IF;
  IF p_result = 'no_match' AND NOT private.wdr_reason_ok(v_note) THEN RAISE EXCEPTION 'rider_decide_refused: reason_required'; END IF;
  UPDATE public.rider_applications SET nin_check = p_result, nin_checked_by = p_admin_id, nin_checked_at = now(),
    nin_check_note = v_note, updated_at = now() WHERE id = a.id;
  PERFORM private.wdr_audit(p_admin_id, 'waaiio_delivery_rider_nin_check', 'rider_application', a.id,
    jsonb_build_object('result', p_result, 'note', v_note));
  RETURN jsonb_build_object('nin_check', p_result);
END;
$$;

-- Riders whose ID, NIN or bank account HMAC equals this application's (FR7). Shown to the desk; an approved,
-- paused, suspended or removed one blocks approval.
CREATE OR REPLACE FUNCTION private.wdr_duplicates(p_application_id uuid) RETURNS jsonb
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = '' AS $$
  WITH me AS (SELECT a.* FROM public.rider_applications a WHERE a.id = p_application_id),
  banks AS (SELECT p.account_hmac FROM public.rider_payout_accounts p, me WHERE p.application_id = me.id),
  hits AS (
    SELECT o.rider_id, 'id_number' AS what FROM public.rider_applications o, me
     WHERE o.rider_id <> me.rider_id AND me.id_number_hmac IS NOT NULL
       AND (o.id_number_hmac = me.id_number_hmac OR o.nin_hmac = me.id_number_hmac)
    UNION SELECT o.rider_id, 'nin' FROM public.rider_applications o, me
     WHERE o.rider_id <> me.rider_id AND me.nin_hmac IS NOT NULL AND (o.nin_hmac = me.nin_hmac OR o.id_number_hmac = me.nin_hmac)
    UNION SELECT p.rider_id, 'bank_account' FROM public.rider_payout_accounts p, me
     WHERE p.rider_id <> me.rider_id AND p.account_hmac IN (SELECT account_hmac FROM banks)
    -- FR3 self-dealing: the rider's number is a shop's number (flag only; PR-7 keeps such riders off that shop's jobs).
    UNION SELECT NULL::uuid, 'shop_phone' FROM public.businesses b, me JOIN public.riders r ON r.id = me.rider_id
     WHERE b.phone IS NOT NULL AND regexp_replace(b.phone, '[^0-9]', '', 'g') = r.phone)
  SELECT COALESCE(jsonb_agg(jsonb_build_object('rider_id', h.rider_id, 'what', h.what,
           'member_status', (SELECT m.status FROM public.rider_pool_members m WHERE m.rider_id = h.rider_id))
           ORDER BY h.what, h.rider_id), '[]'::jsonb)
    FROM (SELECT DISTINCT * FROM hits) h
$$;

-- WD-F47/OL6: Approve / Reject (reason) / Ask for more (reason). Approval needs every OL-T4 item and a step-up
-- ('delivery_rider_approve', target the application) bound to {decision, name_override_reason} (CTO, PR #1318 review).
CREATE OR REPLACE FUNCTION private.wdr_decide(p_admin_id uuid, p_session_id text, p_application_id uuid, p_decision text,
  p_reason text, p_name_override_reason text, p_redo text[], p_step_up_id uuid) RETURNS jsonb
LANGUAGE plpgsql SECURITY DEFINER SET search_path = '' AS $$
DECLARE a record; acct record; v_reason text := NULLIF(btrim(COALESCE(p_reason, '')), '');
  v_override text := NULLIF(btrim(COALESCE(p_name_override_reason, '')), ''); v_missing text[]; v_min_age integer; v_tz text;
  v_blocking boolean; v_redo text[] := COALESCE(p_redo, '{}'); k text;
BEGIN
  IF p_admin_id IS NULL OR p_decision NOT IN ('approve', 'reject', 'more_info') THEN
    RAISE EXCEPTION 'rider_decide_refused: invalid_request';
  END IF;
  SELECT * INTO a FROM public.rider_applications WHERE id = p_application_id FOR UPDATE;
  IF NOT FOUND THEN RAISE EXCEPTION 'rider_decide_refused: not_found'; END IF;
  IF a.status <> 'submitted' THEN RAISE EXCEPTION 'rider_decide_refused: not_submitted'; END IF;
  PERFORM 1 FROM public.riders WHERE id = a.rider_id FOR UPDATE;
  IF p_decision IN ('reject', 'more_info') THEN
    IF NOT private.wdr_reason_ok(v_reason) THEN RAISE EXCEPTION 'rider_decide_refused: reason_required'; END IF;
    -- Ask for more: the items the rider must send again (at least one). They become missing again, so the
    -- WhatsApp sign-up asks for exactly those; the NIN check is done again after.
    IF p_decision = 'more_info' THEN
      IF cardinality(v_redo) = 0 OR EXISTS (SELECT 1 FROM unnest(v_redo) x WHERE x IS NULL OR x NOT IN ('full_name',
           'date_of_birth', 'city', 'vehicle_type', 'plate_number', 'id_number', 'nin_number', 'bank', 'emergency_contact',
           'lasrra_held', 'lasdri_held', 'id_photo', 'nin_photo', 'selfie', 'licence', 'vehicle_licence',
           'proof_of_ownership', 'roadworthiness', 'insurance', 'lasrra', 'lasdri')) THEN
        RAISE EXCEPTION 'rider_decide_refused: redo_required';
      END IF;
      UPDATE public.rider_applications SET
        full_name = CASE WHEN 'full_name' = ANY (v_redo) THEN NULL ELSE full_name END,
        date_of_birth = CASE WHEN 'date_of_birth' = ANY (v_redo) THEN NULL ELSE date_of_birth END,
        city_id = CASE WHEN 'city' = ANY (v_redo) THEN NULL ELSE city_id END,
        vehicle_type = CASE WHEN 'vehicle_type' = ANY (v_redo) THEN NULL ELSE vehicle_type END,
        plate_number = CASE WHEN 'plate_number' = ANY (v_redo) THEN NULL ELSE plate_number END,
        id_type = CASE WHEN 'id_number' = ANY (v_redo) THEN NULL ELSE id_type END,
        id_number_last4 = CASE WHEN 'id_number' = ANY (v_redo) THEN NULL ELSE id_number_last4 END,
        id_number_hmac = CASE WHEN 'id_number' = ANY (v_redo) THEN NULL ELSE id_number_hmac END,
        nin_last4 = CASE WHEN 'nin_number' = ANY (v_redo) OR ('id_number' = ANY (v_redo) AND id_type = 'nin') THEN NULL ELSE nin_last4 END,
        nin_hmac = CASE WHEN 'nin_number' = ANY (v_redo) OR ('id_number' = ANY (v_redo) AND id_type = 'nin') THEN NULL ELSE nin_hmac END,
        emergency_name = CASE WHEN 'emergency_contact' = ANY (v_redo) THEN NULL ELSE emergency_name END,
        emergency_phone = CASE WHEN 'emergency_contact' = ANY (v_redo) THEN NULL ELSE emergency_phone END,
        lasrra_held = CASE WHEN 'lasrra_held' = ANY (v_redo) THEN NULL ELSE lasrra_held END,
        lasdri_held = CASE WHEN 'lasdri_held' = ANY (v_redo) THEN NULL ELSE lasdri_held END,
        nin_check = NULL, nin_checked_by = NULL, nin_checked_at = NULL, nin_check_note = NULL,
        step = NULL, step_data = '{}'::jsonb
       WHERE id = a.id;
      UPDATE public.rider_documents SET superseded_at = now()
       WHERE application_id = a.id AND kind = ANY (v_redo) AND superseded_at IS NULL AND deleted_at IS NULL;
      IF 'bank' = ANY (v_redo) THEN
        UPDATE public.rider_payout_accounts SET status = 'cancelled', decided_by = p_admin_id, decided_at = now(),
          reason = 'admin asked for another account' WHERE application_id = a.id AND status = 'pending';
      END IF;
    END IF;
    UPDATE public.rider_applications SET status = CASE WHEN p_decision = 'reject' THEN 'rejected' ELSE 'more_info' END,
      decided_by = p_admin_id, decided_at = now(), decision_reason = v_reason, updated_at = now() WHERE id = a.id;
    IF p_decision = 'reject' THEN
      UPDATE public.rider_payout_accounts SET status = 'rejected', decided_by = p_admin_id, decided_at = now(),
        reason = 'application rejected' WHERE application_id = a.id AND status = 'pending';
      UPDATE public.rider_pool_members SET status = 'none', status_at = now(), status_reason = v_reason, decided_by = p_admin_id
       WHERE rider_id = a.rider_id AND status = 'applied';
    END IF;
  ELSE
    PERFORM private.consume_admin_step_up(p_step_up_id, p_admin_id, p_session_id, 'delivery_rider_approve', a.id::text,
      '{"decision":"approve","name_override_reason":' || to_json(COALESCE(v_override, ''))::text || '}');
    -- OL-T4: nothing missing (documents, licence, vehicle papers, orientation, terms, the rider's YES to a desk-entered
    -- account), the NIN photo checked by an admin as a match, 18+ (setting min_rider_age), no blocking duplicate, and
    -- a name match or an override reason.
    v_missing := private.wdr_missing(a.id);
    IF cardinality(v_missing) > 0 THEN
      RAISE EXCEPTION 'rider_decide_refused: incomplete (%)', array_to_string(v_missing, ',');
    END IF;
    IF a.nin_check IS DISTINCT FROM 'match' THEN RAISE EXCEPTION 'rider_decide_refused: nin_not_checked'; END IF;
    SELECT timezone INTO v_tz FROM public.delivery_cities WHERE id = a.city_id;
    v_min_age := (SELECT (value #>> '{}')::integer FROM public.delivery_operational_settings WHERE key = 'min_rider_age');
    IF a.date_of_birth > ((now() AT TIME ZONE COALESCE(v_tz, 'Africa/Lagos'))::date
                          - make_interval(years => COALESCE(v_min_age, 18)))::date THEN
      RAISE EXCEPTION 'rider_decide_refused: too_young';
    END IF;
    SELECT EXISTS (SELECT 1 FROM jsonb_array_elements(private.wdr_duplicates(a.id)) d
                    WHERE d ->> 'member_status' IN ('approved', 'paused', 'suspended', 'removed')) INTO v_blocking;
    IF v_blocking THEN RAISE EXCEPTION 'rider_decide_refused: duplicate_identity'; END IF;
    SELECT * INTO acct FROM public.rider_payout_accounts WHERE application_id = a.id AND status = 'pending';
    IF acct.name_match = 'mismatch' AND NOT private.wdr_reason_ok(v_override) THEN
      RAISE EXCEPTION 'rider_decide_refused: name_override_required';
    END IF;
    UPDATE public.rider_payout_accounts SET status = 'replaced', decided_by = p_admin_id, decided_at = now(),
      reason = 'replaced by the account from a new approval' WHERE rider_id = a.rider_id AND status IN ('active', 'on_hold');
    UPDATE public.rider_payout_accounts SET status = 'active', approved_by = p_admin_id, approved_at = now(),
      decided_by = p_admin_id, decided_at = now() WHERE id = acct.id;
    UPDATE public.rider_applications SET status = 'approved', decided_by = p_admin_id, decided_at = now(),
      decision_reason = v_reason, name_override_reason = CASE WHEN acct.name_match = 'mismatch' THEN v_override END,
      updated_at = now() WHERE id = a.id;
    INSERT INTO public.rider_pool_members (rider_id, status, city_id, approved_application_id, decided_by)
    VALUES (a.rider_id, 'approved', a.city_id, a.id, p_admin_id)
    ON CONFLICT (rider_id) DO UPDATE SET status = 'approved', status_at = now(), status_reason = NULL,
      city_id = EXCLUDED.city_id, approved_application_id = EXCLUDED.approved_application_id, decided_by = EXCLUDED.decided_by;
  END IF;
  PERFORM private.wdr_audit(p_admin_id, 'waaiio_delivery_rider_' || p_decision, 'rider_application', a.id,
    jsonb_build_object('rider_id', a.rider_id, 'reason', v_reason, 'name_override_reason', v_override,
      'redo', CASE WHEN p_decision = 'more_info' THEN to_jsonb(v_redo) END,
      'step_up_id', CASE WHEN p_decision = 'approve' THEN p_step_up_id END));
  RETURN jsonb_build_object('status', CASE p_decision WHEN 'approve' THEN 'approved' WHEN 'reject' THEN 'rejected' ELSE 'more_info' END,
    'rider_id', a.rider_id);
END;
$$;

-- WD-F49 (admin part): pause, suspend, remove or reinstate an approved rider, with a reason. Removed is final
-- (documents are deleted 12 months later). Strikes and the automatic pause come with pool offers (PR-7).
CREATE OR REPLACE FUNCTION private.wdr_set_status(p_admin_id uuid, p_rider_id uuid, p_status text, p_reason text) RETURNS jsonb
LANGUAGE plpgsql SECURITY DEFINER SET search_path = '' AS $$
DECLARE m record; v_reason text := btrim(COALESCE(p_reason, ''));
BEGIN
  IF p_admin_id IS NULL OR p_status NOT IN ('approved', 'paused', 'suspended', 'removed') THEN
    RAISE EXCEPTION 'rider_status_refused: invalid_request';
  END IF;
  IF NOT private.wdr_reason_ok(v_reason) THEN RAISE EXCEPTION 'rider_status_refused: reason_required'; END IF;
  SELECT * INTO m FROM public.rider_pool_members WHERE rider_id = p_rider_id FOR UPDATE;
  IF NOT FOUND THEN RAISE EXCEPTION 'rider_status_refused: not_found'; END IF;
  IF m.status NOT IN ('approved', 'paused', 'suspended') OR m.status = p_status THEN
    RAISE EXCEPTION 'rider_status_refused: not_allowed';
  END IF;
  UPDATE public.rider_pool_members SET status = p_status, status_at = now(), status_reason = v_reason, decided_by = p_admin_id
   WHERE rider_id = p_rider_id;
  IF p_status = 'removed' THEN
    UPDATE public.rider_payout_accounts SET status = 'cancelled', decided_by = p_admin_id, decided_at = now(),
      reason = 'rider removed' WHERE rider_id = p_rider_id AND status IN ('awaiting_rider', 'awaiting_admin');
  END IF;
  PERFORM private.wdr_audit(p_admin_id, 'waaiio_delivery_rider_status', 'rider', p_rider_id,
    jsonb_build_object('from', m.status, 'to', p_status, 'reason', v_reason));
  RETURN jsonb_build_object('status', p_status, 'previous', m.status);
END;
$$;

-- WD-F48: an admin opens one document. Audited every time; the route signs a 60-second URL for the path.
CREATE OR REPLACE FUNCTION private.wdr_document_for_view(p_admin_id uuid, p_document_id uuid) RETURNS jsonb
LANGUAGE plpgsql SECURITY DEFINER SET search_path = '' AS $$
DECLARE d record;
BEGIN
  IF p_admin_id IS NULL THEN RAISE EXCEPTION 'rider_document_refused: invalid_request'; END IF;
  SELECT * INTO d FROM public.rider_documents WHERE id = p_document_id;
  IF NOT FOUND OR d.deleted_at IS NOT NULL THEN RAISE EXCEPTION 'rider_document_refused: not_found'; END IF;
  PERFORM private.wdr_audit(p_admin_id, 'waaiio_delivery_rider_document_view', 'rider_document', d.id,
    jsonb_build_object('application_id', d.application_id, 'kind', d.kind));
  RETURN jsonb_build_object('storage_path', d.storage_path, 'content_type', d.content_type, 'kind', d.kind);
END;
$$;

-- WD-F48 retention (Q12): photos of rejected, withdrawn or abandoned (30 days without activity) applications after
-- 30 days; photos of removed riders after 12 months. The cron deletes the file, then marks the row.
CREATE OR REPLACE FUNCTION private.wdr_documents_due(p_limit integer) RETURNS jsonb
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = '' AS $$
  SELECT COALESCE(jsonb_agg(jsonb_build_object('id', x.id, 'storage_path', x.storage_path)), '[]'::jsonb) FROM (
    SELECT d.id, d.storage_path FROM public.rider_documents d
      JOIN public.rider_applications a ON a.id = d.application_id
      LEFT JOIN public.rider_pool_members m ON m.rider_id = d.rider_id
     WHERE d.deleted_at IS NULL AND (
           (a.status IN ('rejected', 'withdrawn') AND a.decided_at < now() - interval '30 days')
        OR (a.status IN ('in_progress', 'more_info') AND a.updated_at < now() - interval '30 days')
        OR (m.status = 'removed' AND m.status_at < now() - interval '12 months')
        OR (d.superseded_at IS NOT NULL AND d.superseded_at < now() - interval '30 days'))
     ORDER BY d.uploaded_at LIMIT LEAST(GREATEST(COALESCE(p_limit, 100), 1), 500)) x
$$;

CREATE OR REPLACE FUNCTION private.wdr_document_deleted(p_document_id uuid) RETURNS void
LANGUAGE plpgsql SECURITY DEFINER SET search_path = '' AS $$
BEGIN
  UPDATE public.rider_documents SET deleted_at = now() WHERE id = p_document_id AND deleted_at IS NULL;
  -- An abandoned sign-up whose photos are gone is closed.
  UPDATE public.rider_applications a SET status = 'withdrawn', decided_at = COALESCE(a.decided_at, now()), updated_at = now()
   WHERE a.id = (SELECT application_id FROM public.rider_documents WHERE id = p_document_id)
     AND a.status IN ('in_progress', 'more_info') AND a.updated_at < now() - interval '30 days';
END;
$$;

-- ════════════════════════════════════════════════════════════════════════════
-- Payout accounts: the current one, and bank changes (WD-F56)
-- ════════════════════════════════════════════════════════════════════════════

-- The account a payout would use now (PR-6). An approved change becomes active once its hold has passed;
-- 'payable' is false while it is on hold.
CREATE OR REPLACE FUNCTION private.wdr_payout_account(p_rider_id uuid) RETURNS jsonb
LANGUAGE plpgsql SECURITY DEFINER SET search_path = '' AS $$
DECLARE r record;
BEGIN
  UPDATE public.rider_payout_accounts SET status = 'active'
   WHERE rider_id = p_rider_id AND status = 'on_hold' AND hold_until <= now();
  SELECT * INTO r FROM public.rider_payout_accounts WHERE rider_id = p_rider_id AND status IN ('active', 'on_hold');
  IF NOT FOUND THEN RETURN NULL; END IF;
  RETURN jsonb_build_object('id', r.id, 'status', r.status, 'payable', r.status = 'active', 'hold_until', r.hold_until,
    'bank_name', r.bank_name, 'account_last4', r.account_last4, 'recipient_code', r.recipient_code);
END;
$$;

-- The rider asks for a new account on WhatsApp (BANK). Resolved by Paystack; the name must match the ID name.
CREATE OR REPLACE FUNCTION private.wdr_bank_change_start(p_phone text, p_bank_code text, p_bank_name text, p_last4 text,
  p_hmac text, p_resolved_name text, p_name_match text, p_recipient_code text) RETURNS jsonb
LANGUAGE plpgsql SECURITY DEFINER SET search_path = '' AS $$
DECLARE v_rider uuid; m record; v_id uuid;
BEGIN
  IF NOT private.wdr_platform_on() THEN RETURN jsonb_build_object('refused', 'platform_off'); END IF;
  SELECT id INTO v_rider FROM public.riders WHERE phone = p_phone FOR UPDATE;
  SELECT * INTO m FROM public.rider_pool_members WHERE rider_id = v_rider;
  IF m.status IS NULL OR m.status NOT IN ('approved', 'paused') THEN RETURN jsonb_build_object('refused', 'not_member'); END IF;
  IF m.phone_changed_at IS NOT NULL AND m.phone_changed_at > now() - interval '7 days' THEN
    RETURN jsonb_build_object('refused', 'phone_change_lock');
  END IF;
  IF p_name_match IS DISTINCT FROM 'pass' THEN RETURN jsonb_build_object('refused', 'name_mismatch'); END IF;
  IF EXISTS (SELECT 1 FROM public.rider_payout_accounts WHERE rider_id = v_rider AND status IN ('active', 'on_hold')
              AND account_hmac = p_hmac) THEN
    RETURN jsonb_build_object('refused', 'same_account');
  END IF;
  UPDATE public.rider_payout_accounts SET status = 'cancelled', decided_at = now(), reason = 'replaced by a newer request'
   WHERE rider_id = v_rider AND status IN ('awaiting_rider', 'awaiting_admin');
  INSERT INTO public.rider_payout_accounts (rider_id, purpose, bank_code, bank_name, account_last4, account_hmac,
    resolved_name, name_match, recipient_code, status)
  VALUES (v_rider, 'change', p_bank_code, btrim(p_bank_name), p_last4, p_hmac, btrim(p_resolved_name), p_name_match,
    p_recipient_code, 'awaiting_rider')
  RETURNING id INTO v_id;
  RETURN jsonb_build_object('id', v_id, 'status', 'awaiting_rider');
END;
$$;

-- W-D69: the rider replies YES or NO.
CREATE OR REPLACE FUNCTION private.wdr_bank_change_reply(p_phone text, p_yes boolean) RETURNS jsonb
LANGUAGE plpgsql SECURITY DEFINER SET search_path = '' AS $$
DECLARE c record;
BEGIN
  SELECT p.* INTO c FROM public.rider_payout_accounts p JOIN public.riders r ON r.id = p.rider_id
   WHERE r.phone = p_phone AND p.status = 'awaiting_rider' FOR UPDATE OF p;
  IF NOT FOUND THEN RETURN jsonb_build_object('refused', 'nothing_waiting'); END IF;
  IF p_yes IS TRUE AND c.created_at < now() - interval '24 hours' THEN
    UPDATE public.rider_payout_accounts SET status = 'cancelled', decided_at = now(), reason = 'no reply within 24 hours' WHERE id = c.id;
    RETURN jsonb_build_object('refused', 'expired');
  END IF;
  IF p_yes IS TRUE THEN
    UPDATE public.rider_payout_accounts SET status = 'awaiting_admin', rider_confirmed_at = now() WHERE id = c.id;
    RETURN jsonb_build_object('status', 'awaiting_admin', 'id', c.id);
  END IF;
  UPDATE public.rider_payout_accounts SET status = 'cancelled', decided_at = now(), reason = 'the rider replied NO' WHERE id = c.id;
  RETURN jsonb_build_object('status', 'cancelled', 'id', c.id);
END;
$$;

-- An admin approves (step-up bound to {decision, reason}) or rejects a bank change. Approval starts the hold; the old
-- account is replaced at once, so pay waits and then goes to the new account (WD-F54 (4), PR-6).
CREATE OR REPLACE FUNCTION private.wdr_bank_change_decide(p_admin_id uuid, p_session_id text, p_account_id uuid,
  p_decision text, p_reason text, p_step_up_id uuid) RETURNS jsonb
LANGUAGE plpgsql SECURITY DEFINER SET search_path = '' AS $$
DECLARE c record; m record; v_reason text := btrim(COALESCE(p_reason, '')); v_hours integer; v_until timestamptz;
BEGIN
  IF p_admin_id IS NULL OR p_decision NOT IN ('approve', 'reject') THEN RAISE EXCEPTION 'rider_bank_refused: invalid_request'; END IF;
  IF NOT private.wdr_reason_ok(v_reason) THEN RAISE EXCEPTION 'rider_bank_refused: reason_required'; END IF;
  SELECT * INTO c FROM public.rider_payout_accounts WHERE id = p_account_id FOR UPDATE;
  IF NOT FOUND OR c.purpose <> 'change' THEN RAISE EXCEPTION 'rider_bank_refused: not_found'; END IF;
  IF c.status <> 'awaiting_admin' THEN RAISE EXCEPTION 'rider_bank_refused: not_waiting'; END IF;
  PERFORM private.consume_admin_step_up(p_step_up_id, p_admin_id, p_session_id, 'delivery_rider_bank_approve', c.id::text,
    '{"decision":' || to_json(p_decision)::text || ',"reason":' || to_json(v_reason)::text || '}');
  IF p_decision = 'reject' THEN
    UPDATE public.rider_payout_accounts SET status = 'rejected', decided_by = p_admin_id, decided_at = now(), reason = v_reason
     WHERE id = c.id;
  ELSE
    SELECT * INTO m FROM public.rider_pool_members WHERE rider_id = c.rider_id;
    IF m.phone_changed_at IS NOT NULL AND m.phone_changed_at > now() - interval '7 days' THEN
      RAISE EXCEPTION 'rider_bank_refused: phone_change_lock';
    END IF;
    IF c.name_match <> 'pass' THEN RAISE EXCEPTION 'rider_bank_refused: name_mismatch'; END IF;
    v_hours := (SELECT (value #>> '{}')::integer FROM public.delivery_operational_settings WHERE key = 'bank_change_hold_hours');
    v_until := now() + make_interval(hours => COALESCE(v_hours, 48));
    UPDATE public.rider_payout_accounts SET status = 'replaced', decided_by = p_admin_id, decided_at = now(),
      reason = 'replaced by an approved bank change' WHERE rider_id = c.rider_id AND status IN ('active', 'on_hold');
    UPDATE public.rider_payout_accounts SET status = 'on_hold', approved_by = p_admin_id, approved_at = now(),
      hold_until = v_until, decided_by = p_admin_id, decided_at = now(), reason = v_reason WHERE id = c.id;
  END IF;
  PERFORM private.wdr_audit(p_admin_id, 'waaiio_delivery_rider_bank_' || p_decision, 'rider_payout_account', c.id,
    jsonb_build_object('rider_id', c.rider_id, 'reason', v_reason, 'step_up_id', p_step_up_id, 'hold_until', v_until));
  RETURN jsonb_build_object('status', CASE WHEN p_decision = 'approve' THEN 'on_hold' ELSE 'rejected' END, 'hold_until', v_until,
    'rider_id', c.rider_id);
END;
$$;

-- ════════════════════════════════════════════════════════════════════════════
-- Earnings (WD-M11; written by the job state machine from PR-5; adjustments by an admin)
-- ════════════════════════════════════════════════════════════════════════════

-- A job or cancel_trip earning for the job's rider on a Waaiio pool job. Replays return the existing row.
CREATE OR REPLACE FUNCTION private.wdr_record_earning(p_rider_id uuid, p_job_id uuid, p_kind text, p_amount_minor bigint)
RETURNS jsonb
LANGUAGE plpgsql SECURITY DEFINER SET search_path = '' AS $$
DECLARE j record; v_currency text; e record; v_id uuid;
BEGIN
  IF p_kind NOT IN ('job', 'cancel_trip') OR p_amount_minor IS NULL OR p_amount_minor <= 0 THEN
    RAISE EXCEPTION 'rider_earning_refused: invalid_request';
  END IF;
  SELECT * INTO j FROM public.delivery_jobs WHERE id = p_job_id FOR UPDATE;
  IF NOT FOUND THEN RAISE EXCEPTION 'rider_earning_refused: job_not_found'; END IF;
  -- Waaiio pays pool riders only; a shop's own rider is the shop's business.
  IF j.source IS DISTINCT FROM 'pool_order' THEN RAISE EXCEPTION 'rider_earning_refused: not_pool_job'; END IF;
  IF j.rider_id IS DISTINCT FROM p_rider_id THEN RAISE EXCEPTION 'rider_earning_refused: not_jobs_rider'; END IF;
  SELECT c.currency INTO v_currency FROM public.rider_pool_members m JOIN public.delivery_cities c ON c.id = m.city_id
   WHERE m.rider_id = p_rider_id;
  IF v_currency IS NULL THEN RAISE EXCEPTION 'rider_earning_refused: not_member'; END IF;
  SELECT * INTO e FROM public.rider_earnings WHERE job_id = p_job_id AND kind = p_kind;
  IF FOUND THEN
    IF e.amount_minor <> p_amount_minor OR e.rider_id <> p_rider_id THEN RAISE EXCEPTION 'rider_earning_refused: conflicting_replay'; END IF;
    RETURN jsonb_build_object('id', e.id, 'replayed', true);
  END IF;
  INSERT INTO public.rider_earnings (rider_id, job_id, amount_minor, currency, kind)
  VALUES (p_rider_id, p_job_id, p_amount_minor, v_currency, p_kind) RETURNING id INTO v_id;
  RETURN jsonb_build_object('id', v_id, 'replayed', false);
END;
$$;

-- An admin correction of one earning (never an edit): reason, its own idempotency key and a step-up bound to
-- {amount_minor, idempotency_key, reason}. What the job earns in total can never go below zero.
CREATE OR REPLACE FUNCTION private.wdr_adjust_earning(p_admin_id uuid, p_session_id text, p_earning_id uuid,
  p_amount_minor bigint, p_reason text, p_idempotency_key text, p_step_up_id uuid) RETURNS jsonb
LANGUAGE plpgsql SECURITY DEFINER SET search_path = '' AS $$
DECLARE e record; prior record; v_reason text := btrim(COALESCE(p_reason, '')); v_total bigint; v_id uuid;
BEGIN
  IF p_admin_id IS NULL OR p_amount_minor IS NULL OR p_amount_minor = 0 OR p_idempotency_key IS NULL THEN
    RAISE EXCEPTION 'rider_earning_refused: invalid_request';
  END IF;
  IF NOT private.wdr_reason_ok(v_reason) THEN RAISE EXCEPTION 'rider_earning_refused: reason_required'; END IF;
  SELECT * INTO prior FROM public.rider_earnings WHERE idempotency_key = p_idempotency_key;
  IF FOUND THEN
    IF prior.corrects_earning_id <> p_earning_id OR prior.amount_minor <> p_amount_minor THEN
      RAISE EXCEPTION 'rider_earning_refused: conflicting_replay';
    END IF;
    RETURN jsonb_build_object('id', prior.id, 'replayed', true);
  END IF;
  SELECT * INTO e FROM public.rider_earnings WHERE id = p_earning_id FOR UPDATE;
  IF NOT FOUND OR e.kind = 'adjustment' THEN RAISE EXCEPTION 'rider_earning_refused: not_found'; END IF;
  -- Again under the lock: a parallel call with the same key that got here first is now visible, so this is its replay.
  SELECT * INTO prior FROM public.rider_earnings WHERE idempotency_key = p_idempotency_key;
  IF FOUND THEN
    IF prior.corrects_earning_id <> p_earning_id OR prior.amount_minor <> p_amount_minor THEN
      RAISE EXCEPTION 'rider_earning_refused: conflicting_replay';
    END IF;
    RETURN jsonb_build_object('id', prior.id, 'replayed', true);
  END IF;
  PERFORM private.consume_admin_step_up(p_step_up_id, p_admin_id, p_session_id, 'delivery_rider_adjust', e.id::text,
    '{"amount_minor":' || p_amount_minor::text || ',"idempotency_key":' || to_json(p_idempotency_key)::text
    || ',"reason":' || to_json(v_reason)::text || '}');
  SELECT e.amount_minor + COALESCE(sum(x.amount_minor), 0) INTO v_total
    FROM public.rider_earnings x WHERE x.corrects_earning_id = e.id;
  IF v_total + p_amount_minor < 0 THEN RAISE EXCEPTION 'rider_earning_refused: below_zero'; END IF;
  BEGIN
    INSERT INTO public.rider_earnings (rider_id, job_id, amount_minor, currency, kind, corrects_earning_id, idempotency_key,
      reason, created_by, step_up_id)
    VALUES (e.rider_id, e.job_id, p_amount_minor, e.currency, 'adjustment', e.id, p_idempotency_key, v_reason, p_admin_id, p_step_up_id)
    RETURNING id INTO v_id;
  EXCEPTION WHEN unique_violation THEN
    -- The same key used at the same moment on another earning.
    RAISE EXCEPTION 'rider_earning_refused: conflicting_replay';
  END;
  PERFORM private.wdr_audit(p_admin_id, 'waaiio_delivery_rider_earning_adjust', 'rider_earning', v_id,
    jsonb_build_object('corrects', e.id, 'amount_minor', p_amount_minor, 'reason', v_reason, 'step_up_id', p_step_up_id));
  RETURN jsonb_build_object('id', v_id, 'replayed', false);
END;
$$;

-- Rider terms (contractor terms), published with a recorded Owner OK and a step-up bound to {body, owner_ok_ref}.
CREATE OR REPLACE FUNCTION private.wdr_publish_terms(p_admin_id uuid, p_session_id text, p_body text, p_owner_ok_ref text,
  p_step_up_id uuid) RETURNS jsonb
LANGUAGE plpgsql SECURITY DEFINER SET search_path = '' AS $$
DECLARE v_body text := btrim(COALESCE(p_body, '')); v_ok text := btrim(COALESCE(p_owner_ok_ref, '')); v_version integer;
BEGIN
  IF length(v_body) NOT BETWEEN 50 AND 20000 THEN RAISE EXCEPTION 'rider_terms_refused: invalid_body'; END IF;
  IF NOT private.wdr_reason_ok(v_ok) THEN RAISE EXCEPTION 'rider_terms_refused: owner_ok_required'; END IF;
  PERFORM private.consume_admin_step_up(p_step_up_id, p_admin_id, p_session_id, 'delivery_setting_change', 'rider_terms',
    '{"body":' || to_json(v_body)::text || ',"owner_ok_ref":' || to_json(v_ok)::text || '}');
  LOCK TABLE public.rider_terms IN SHARE ROW EXCLUSIVE MODE;
  v_version := COALESCE(private.wdr_latest_terms(), 0) + 1;
  INSERT INTO public.rider_terms (version, body, owner_ok_ref, published_by, step_up_id)
  VALUES (v_version, v_body, v_ok, p_admin_id, p_step_up_id);
  PERFORM private.wdr_audit(p_admin_id, 'waaiio_delivery_rider_terms_publish', 'rider_terms', NULL,
    jsonb_build_object('version', v_version, 'owner_ok_ref', v_ok, 'step_up_id', p_step_up_id));
  RETURN jsonb_build_object('version', v_version);
END;
$$;

-- ════════════════════════════════════════════════════════════════════════════
-- ACL for functions, and the svc_ wrappers (service_role only)
-- ════════════════════════════════════════════════════════════════════════════
REVOKE ALL ON FUNCTION private.wdr_frozen(), private.wdr_platform_on(), private.wdr_latest_terms(), private.wdr_reason_ok(text),
  private.wdr_audit(uuid, text, text, uuid, jsonb), private.wdr_pool_rider_offerable(uuid), private.wdr_phone_changed(),
  private.wdr_document_guard(), private.wdr_account_guard(), private.wdr_missing(uuid), private.wdr_open_app(uuid, text, uuid),
  private.wdr_app_json(uuid)
  FROM PUBLIC, anon, authenticated, service_role;

REVOKE ALL ON FUNCTION private.wdr_start(text, text, uuid), private.wdr_whatsapp_state(text), private.wdr_member_step(text, text, jsonb), private.wdr_duplicates(uuid),
  private.wdr_answer(uuid, text, uuid, text, jsonb, text, jsonb),
  private.wdr_add_document(uuid, text, uuid, text, text, text, integer, text),
  private.wdr_signup_bank(uuid, text, uuid, text, text, text, text, text, text, text), private.wdr_submit(uuid, text),
  private.wdr_withdraw(uuid, text), private.wdr_nin_check(uuid, uuid, text, text),
  private.wdr_decide(uuid, text, uuid, text, text, text, text[], uuid), private.wdr_set_status(uuid, uuid, text, text),
  private.wdr_document_for_view(uuid, uuid),
  private.wdr_documents_due(integer), private.wdr_document_deleted(uuid), private.wdr_payout_account(uuid),
  private.wdr_bank_change_start(text, text, text, text, text, text, text, text), private.wdr_bank_change_reply(text, boolean),
  private.wdr_bank_change_decide(uuid, text, uuid, text, text, uuid), private.wdr_record_earning(uuid, uuid, text, bigint),
  private.wdr_adjust_earning(uuid, text, uuid, bigint, text, text, uuid), private.wdr_publish_terms(uuid, text, text, text, uuid)
  FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION private.wdr_start(text, text, uuid), private.wdr_whatsapp_state(text), private.wdr_member_step(text, text, jsonb), private.wdr_duplicates(uuid),
  private.wdr_answer(uuid, text, uuid, text, jsonb, text, jsonb),
  private.wdr_add_document(uuid, text, uuid, text, text, text, integer, text),
  private.wdr_signup_bank(uuid, text, uuid, text, text, text, text, text, text, text), private.wdr_submit(uuid, text),
  private.wdr_withdraw(uuid, text), private.wdr_nin_check(uuid, uuid, text, text),
  private.wdr_decide(uuid, text, uuid, text, text, text, text[], uuid), private.wdr_set_status(uuid, uuid, text, text),
  private.wdr_document_for_view(uuid, uuid),
  private.wdr_documents_due(integer), private.wdr_document_deleted(uuid), private.wdr_payout_account(uuid),
  private.wdr_bank_change_start(text, text, text, text, text, text, text, text), private.wdr_bank_change_reply(text, boolean),
  private.wdr_bank_change_decide(uuid, text, uuid, text, text, uuid), private.wdr_record_earning(uuid, uuid, text, bigint),
  private.wdr_adjust_earning(uuid, text, uuid, bigint, text, text, uuid), private.wdr_publish_terms(uuid, text, text, text, uuid)
  TO service_role;

CREATE OR REPLACE FUNCTION public.svc_wdr_start(p_phone text, p_channel text, p_admin_id uuid)
 RETURNS jsonb LANGUAGE sql SECURITY INVOKER SET search_path TO 'public', 'pg_temp'
AS $function$ SELECT private.wdr_start(p_phone, p_channel, p_admin_id) $function$;
CREATE OR REPLACE FUNCTION public.svc_wdr_whatsapp_state(p_phone text)
 RETURNS jsonb LANGUAGE sql SECURITY INVOKER SET search_path TO 'public', 'pg_temp'
AS $function$ SELECT private.wdr_whatsapp_state(p_phone) $function$;
CREATE OR REPLACE FUNCTION public.svc_wdr_answer(p_application_id uuid, p_phone text, p_admin_id uuid, p_field text,
  p_value jsonb, p_step text, p_step_data jsonb)
 RETURNS jsonb LANGUAGE sql SECURITY INVOKER SET search_path TO 'public', 'pg_temp'
AS $function$ SELECT private.wdr_answer(p_application_id, p_phone, p_admin_id, p_field, p_value, p_step, p_step_data) $function$;
CREATE OR REPLACE FUNCTION public.svc_wdr_add_document(p_application_id uuid, p_phone text, p_admin_id uuid, p_kind text,
  p_storage_path text, p_content_type text, p_size integer, p_sha256 text)
 RETURNS jsonb LANGUAGE sql SECURITY INVOKER SET search_path TO 'public', 'pg_temp'
AS $function$ SELECT private.wdr_add_document(p_application_id, p_phone, p_admin_id, p_kind, p_storage_path, p_content_type, p_size, p_sha256) $function$;
CREATE OR REPLACE FUNCTION public.svc_wdr_signup_bank(p_application_id uuid, p_phone text, p_admin_id uuid, p_bank_code text,
  p_bank_name text, p_last4 text, p_hmac text, p_resolved_name text, p_name_match text, p_recipient_code text)
 RETURNS jsonb LANGUAGE sql SECURITY INVOKER SET search_path TO 'public', 'pg_temp'
AS $function$ SELECT private.wdr_signup_bank(p_application_id, p_phone, p_admin_id, p_bank_code, p_bank_name, p_last4, p_hmac, p_resolved_name, p_name_match, p_recipient_code) $function$;
CREATE OR REPLACE FUNCTION public.svc_wdr_submit(p_application_id uuid, p_phone text)
 RETURNS jsonb LANGUAGE sql SECURITY INVOKER SET search_path TO 'public', 'pg_temp'
AS $function$ SELECT private.wdr_submit(p_application_id, p_phone) $function$;
CREATE OR REPLACE FUNCTION public.svc_wdr_withdraw(p_application_id uuid, p_phone text)
 RETURNS jsonb LANGUAGE sql SECURITY INVOKER SET search_path TO 'public', 'pg_temp'
AS $function$ SELECT private.wdr_withdraw(p_application_id, p_phone) $function$;
CREATE OR REPLACE FUNCTION public.svc_wdr_nin_check(p_admin_id uuid, p_application_id uuid, p_result text, p_note text)
 RETURNS jsonb LANGUAGE sql SECURITY INVOKER SET search_path TO 'public', 'pg_temp'
AS $function$ SELECT private.wdr_nin_check(p_admin_id, p_application_id, p_result, p_note) $function$;
CREATE OR REPLACE FUNCTION public.svc_wdr_decide(p_admin_id uuid, p_session_id text, p_application_id uuid, p_decision text,
  p_reason text, p_name_override_reason text, p_redo text[], p_step_up_id uuid)
 RETURNS jsonb LANGUAGE sql SECURITY INVOKER SET search_path TO 'public', 'pg_temp'
AS $function$ SELECT private.wdr_decide(p_admin_id, p_session_id, p_application_id, p_decision, p_reason, p_name_override_reason, p_redo, p_step_up_id) $function$;
CREATE OR REPLACE FUNCTION public.svc_wdr_duplicates(p_application_id uuid)
 RETURNS jsonb LANGUAGE sql SECURITY INVOKER SET search_path TO 'public', 'pg_temp'
AS $function$ SELECT private.wdr_duplicates(p_application_id) $function$;
CREATE OR REPLACE FUNCTION public.svc_wdr_member_step(p_phone text, p_step text, p_step_data jsonb)
 RETURNS jsonb LANGUAGE sql SECURITY INVOKER SET search_path TO 'public', 'pg_temp'
AS $function$ SELECT private.wdr_member_step(p_phone, p_step, p_step_data) $function$;
CREATE OR REPLACE FUNCTION public.svc_wdr_set_status(p_admin_id uuid, p_rider_id uuid, p_status text, p_reason text)
 RETURNS jsonb LANGUAGE sql SECURITY INVOKER SET search_path TO 'public', 'pg_temp'
AS $function$ SELECT private.wdr_set_status(p_admin_id, p_rider_id, p_status, p_reason) $function$;
CREATE OR REPLACE FUNCTION public.svc_wdr_document_for_view(p_admin_id uuid, p_document_id uuid)
 RETURNS jsonb LANGUAGE sql SECURITY INVOKER SET search_path TO 'public', 'pg_temp'
AS $function$ SELECT private.wdr_document_for_view(p_admin_id, p_document_id) $function$;
CREATE OR REPLACE FUNCTION public.svc_wdr_documents_due(p_limit integer)
 RETURNS jsonb LANGUAGE sql SECURITY INVOKER SET search_path TO 'public', 'pg_temp'
AS $function$ SELECT private.wdr_documents_due(p_limit) $function$;
CREATE OR REPLACE FUNCTION public.svc_wdr_document_deleted(p_document_id uuid)
 RETURNS void LANGUAGE sql SECURITY INVOKER SET search_path TO 'public', 'pg_temp'
AS $function$ SELECT private.wdr_document_deleted(p_document_id) $function$;
CREATE OR REPLACE FUNCTION public.svc_wdr_payout_account(p_rider_id uuid)
 RETURNS jsonb LANGUAGE sql SECURITY INVOKER SET search_path TO 'public', 'pg_temp'
AS $function$ SELECT private.wdr_payout_account(p_rider_id) $function$;
CREATE OR REPLACE FUNCTION public.svc_wdr_bank_change_start(p_phone text, p_bank_code text, p_bank_name text, p_last4 text,
  p_hmac text, p_resolved_name text, p_name_match text, p_recipient_code text)
 RETURNS jsonb LANGUAGE sql SECURITY INVOKER SET search_path TO 'public', 'pg_temp'
AS $function$ SELECT private.wdr_bank_change_start(p_phone, p_bank_code, p_bank_name, p_last4, p_hmac, p_resolved_name, p_name_match, p_recipient_code) $function$;
CREATE OR REPLACE FUNCTION public.svc_wdr_bank_change_reply(p_phone text, p_yes boolean)
 RETURNS jsonb LANGUAGE sql SECURITY INVOKER SET search_path TO 'public', 'pg_temp'
AS $function$ SELECT private.wdr_bank_change_reply(p_phone, p_yes) $function$;
CREATE OR REPLACE FUNCTION public.svc_wdr_bank_change_decide(p_admin_id uuid, p_session_id text, p_account_id uuid,
  p_decision text, p_reason text, p_step_up_id uuid)
 RETURNS jsonb LANGUAGE sql SECURITY INVOKER SET search_path TO 'public', 'pg_temp'
AS $function$ SELECT private.wdr_bank_change_decide(p_admin_id, p_session_id, p_account_id, p_decision, p_reason, p_step_up_id) $function$;
CREATE OR REPLACE FUNCTION public.svc_wdr_record_earning(p_rider_id uuid, p_job_id uuid, p_kind text, p_amount_minor bigint)
 RETURNS jsonb LANGUAGE sql SECURITY INVOKER SET search_path TO 'public', 'pg_temp'
AS $function$ SELECT private.wdr_record_earning(p_rider_id, p_job_id, p_kind, p_amount_minor) $function$;
CREATE OR REPLACE FUNCTION public.svc_wdr_adjust_earning(p_admin_id uuid, p_session_id text, p_earning_id uuid,
  p_amount_minor bigint, p_reason text, p_idempotency_key text, p_step_up_id uuid)
 RETURNS jsonb LANGUAGE sql SECURITY INVOKER SET search_path TO 'public', 'pg_temp'
AS $function$ SELECT private.wdr_adjust_earning(p_admin_id, p_session_id, p_earning_id, p_amount_minor, p_reason, p_idempotency_key, p_step_up_id) $function$;
CREATE OR REPLACE FUNCTION public.svc_wdr_publish_terms(p_admin_id uuid, p_session_id text, p_body text, p_owner_ok_ref text,
  p_step_up_id uuid)
 RETURNS jsonb LANGUAGE sql SECURITY INVOKER SET search_path TO 'public', 'pg_temp'
AS $function$ SELECT private.wdr_publish_terms(p_admin_id, p_session_id, p_body, p_owner_ok_ref, p_step_up_id) $function$;

REVOKE ALL ON FUNCTION public.svc_wdr_start(text, text, uuid), public.svc_wdr_whatsapp_state(text), public.svc_wdr_member_step(text, text, jsonb), public.svc_wdr_duplicates(uuid),
  public.svc_wdr_answer(uuid, text, uuid, text, jsonb, text, jsonb),
  public.svc_wdr_add_document(uuid, text, uuid, text, text, text, integer, text),
  public.svc_wdr_signup_bank(uuid, text, uuid, text, text, text, text, text, text, text), public.svc_wdr_submit(uuid, text),
  public.svc_wdr_withdraw(uuid, text), public.svc_wdr_nin_check(uuid, uuid, text, text),
  public.svc_wdr_decide(uuid, text, uuid, text, text, text, text[], uuid), public.svc_wdr_set_status(uuid, uuid, text, text),
  public.svc_wdr_document_for_view(uuid, uuid),
  public.svc_wdr_documents_due(integer), public.svc_wdr_document_deleted(uuid), public.svc_wdr_payout_account(uuid),
  public.svc_wdr_bank_change_start(text, text, text, text, text, text, text, text), public.svc_wdr_bank_change_reply(text, boolean),
  public.svc_wdr_bank_change_decide(uuid, text, uuid, text, text, uuid), public.svc_wdr_record_earning(uuid, uuid, text, bigint),
  public.svc_wdr_adjust_earning(uuid, text, uuid, bigint, text, text, uuid), public.svc_wdr_publish_terms(uuid, text, text, text, uuid)
  FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.svc_wdr_start(text, text, uuid), public.svc_wdr_whatsapp_state(text), public.svc_wdr_member_step(text, text, jsonb), public.svc_wdr_duplicates(uuid),
  public.svc_wdr_answer(uuid, text, uuid, text, jsonb, text, jsonb),
  public.svc_wdr_add_document(uuid, text, uuid, text, text, text, integer, text),
  public.svc_wdr_signup_bank(uuid, text, uuid, text, text, text, text, text, text, text), public.svc_wdr_submit(uuid, text),
  public.svc_wdr_withdraw(uuid, text), public.svc_wdr_nin_check(uuid, uuid, text, text),
  public.svc_wdr_decide(uuid, text, uuid, text, text, text, text[], uuid), public.svc_wdr_set_status(uuid, uuid, text, text),
  public.svc_wdr_document_for_view(uuid, uuid),
  public.svc_wdr_documents_due(integer), public.svc_wdr_document_deleted(uuid), public.svc_wdr_payout_account(uuid),
  public.svc_wdr_bank_change_start(text, text, text, text, text, text, text, text), public.svc_wdr_bank_change_reply(text, boolean),
  public.svc_wdr_bank_change_decide(uuid, text, uuid, text, text, uuid), public.svc_wdr_record_earning(uuid, uuid, text, bigint),
  public.svc_wdr_adjust_earning(uuid, text, uuid, bigint, text, text, uuid), public.svc_wdr_publish_terms(uuid, text, text, text, uuid)
  TO service_role;

-- ════════════════════════════════════════════════════════════════════════════
-- Verification
-- ════════════════════════════════════════════════════════════════════════════
DO $m605_verify$
DECLARE r record; t text; v_definers text[] := ARRAY['wdr_start', 'wdr_whatsapp_state', 'wdr_answer', 'wdr_add_document',
  'wdr_signup_bank', 'wdr_submit', 'wdr_withdraw', 'wdr_nin_check', 'wdr_decide', 'wdr_document_for_view', 'wdr_documents_due',
  'wdr_document_deleted', 'wdr_payout_account', 'wdr_bank_change_start', 'wdr_bank_change_reply', 'wdr_bank_change_decide',
  'wdr_record_earning', 'wdr_adjust_earning', 'wdr_publish_terms', 'wdr_set_status', 'wdr_member_step', 'wdr_duplicates'];
BEGIN
  FOR r IN SELECT p.oid::regprocedure AS sig, p.proname, p.prosecdef, p.proconfig FROM pg_proc p
            WHERE p.pronamespace = 'private'::regnamespace AND p.proname LIKE 'wdr\_%' LOOP
    IF r.proname = ANY (v_definers) THEN
      IF NOT r.prosecdef OR r.proconfig IS DISTINCT FROM ARRAY['search_path=""'] THEN
        RAISE EXCEPTION 'M605: % must be SECURITY DEFINER with search_path ''''', r.sig;
      END IF;
      IF has_function_privilege('anon', r.sig, 'EXECUTE') OR has_function_privilege('authenticated', r.sig, 'EXECUTE')
         OR NOT has_function_privilege('service_role', r.sig, 'EXECUTE') THEN
        RAISE EXCEPTION 'M605: wrong EXECUTE grants on %', r.sig;
      END IF;
    ELSIF r.prosecdef OR has_function_privilege('anon', r.sig, 'EXECUTE') OR has_function_privilege('authenticated', r.sig, 'EXECUTE')
          OR has_function_privilege('service_role', r.sig, 'EXECUTE') THEN
      RAISE EXCEPTION 'M605: helper % must be INVOKER with no app-role EXECUTE', r.sig;
    END IF;
  END LOOP;
  FOR r IN SELECT p.oid::regprocedure AS sig, p.prosecdef FROM pg_proc p
            WHERE p.pronamespace = 'public'::regnamespace AND p.proname LIKE 'svc\_wdr\_%' LOOP
    IF r.prosecdef OR has_function_privilege('anon', r.sig, 'EXECUTE') OR has_function_privilege('authenticated', r.sig, 'EXECUTE')
       OR NOT has_function_privilege('service_role', r.sig, 'EXECUTE') THEN
      RAISE EXCEPTION 'M605: wrapper % must be INVOKER and service_role only', r.sig;
    END IF;
  END LOOP;
  FOREACH t IN ARRAY ARRAY['rider_pool_members', 'rider_terms', 'rider_applications', 'rider_documents', 'rider_payout_accounts',
                           'rider_earnings'] LOOP
    IF NOT (SELECT relrowsecurity FROM pg_class WHERE oid = ('public.' || t)::regclass) THEN RAISE EXCEPTION 'M605: RLS off on %', t; END IF;
    IF has_table_privilege('anon', 'public.' || t, 'SELECT,INSERT,UPDATE,DELETE,TRUNCATE,REFERENCES,TRIGGER')
       OR has_table_privilege('authenticated', 'public.' || t, 'SELECT,INSERT,UPDATE,DELETE,TRUNCATE,REFERENCES,TRIGGER')
       OR has_any_column_privilege('authenticated', 'public.' || t, 'SELECT')
       OR has_table_privilege('service_role', 'public.' || t, 'INSERT,UPDATE,DELETE,TRUNCATE,REFERENCES,TRIGGER')
       OR NOT has_table_privilege('service_role', 'public.' || t, 'SELECT') THEN
      RAISE EXCEPTION 'M605: wrong grants on %', t;
    END IF;
    IF EXISTS (SELECT 1 FROM pg_policies WHERE schemaname = 'public' AND tablename = t) THEN
      RAISE EXCEPTION 'M605: % must have no policy (deny-all)', t;
    END IF;
  END LOOP;
  IF EXISTS (SELECT 1 FROM storage.buckets WHERE id = 'rider-documents' AND public) THEN
    RAISE EXCEPTION 'M605: rider-documents bucket is public';
  END IF;
  IF EXISTS (SELECT 1 FROM pg_policies WHERE schemaname = 'storage' AND tablename = 'objects'
      AND (coalesce(qual, '') LIKE '%rider-documents%' OR coalesce(with_check, '') LIKE '%rider-documents%')
      AND NOT roles <@ ARRAY['service_role']::name[]) THEN
    RAISE EXCEPTION 'M605: a non-service storage policy reaches rider-documents';
  END IF;
  IF EXISTS (SELECT 1 FROM public.rider_terms) AND NOT EXISTS (SELECT 1 FROM public.admin_audit_logs
       WHERE action = 'waaiio_delivery_rider_terms_publish') THEN
    RAISE EXCEPTION 'M605: rider terms must ship empty';
  END IF;
END $m605_verify$;

COMMIT;
