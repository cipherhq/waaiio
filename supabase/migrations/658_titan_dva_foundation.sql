-- M657: Stage 1 Titan DVA admission, consent and account identity.
-- Inert at install. No payment, provider, merchant settlement or activation changes.
BEGIN;
SET LOCAL lock_timeout = '5s';

CREATE TABLE private.dva_rollout_657 (
  singleton boolean PRIMARY KEY DEFAULT true CHECK (singleton),
  enabled boolean NOT NULL DEFAULT false,
  provider_domain text CHECK (provider_domain IN ('test','live')),
  provider_integration_id bigint CHECK (provider_integration_id > 0),
  provider_certified boolean NOT NULL DEFAULT false,
  integration_limit integer NOT NULL DEFAULT 1000 CHECK (integration_limit BETWEEN 1 AND 1000000),
  shop_hourly_limit integer NOT NULL DEFAULT 20 CHECK (shop_hourly_limit BETWEEN 1 AND 10000),
  customer_daily_attempt_limit integer NOT NULL DEFAULT 3 CHECK (customer_daily_attempt_limit BETWEEN 1 AND 100),
  CHECK ((provider_domain IS NULL) = (provider_integration_id IS NULL)),
  CHECK (NOT provider_certified OR provider_integration_id IS NOT NULL),
  CHECK (NOT enabled OR provider_certified)
);
INSERT INTO private.dva_rollout_657(singleton) VALUES (true);

CREATE TABLE private.dva_shop_enrollment_657 (
  business_id uuid PRIMARY KEY REFERENCES public.businesses(id) ON DELETE CASCADE,
  enabled boolean NOT NULL DEFAULT false
);

-- The first consenting shop owns the allocation permanently. The email
-- uniqueness fence also prevents two distinct profiles sharing one Paystack
-- customer from obtaining numbers attributed to different merchants.
CREATE TABLE private.dva_customer_allocations_657 (
  customer_id uuid PRIMARY KEY REFERENCES public.profiles(id),
  business_id uuid NOT NULL REFERENCES public.businesses(id),
  verified_email text NOT NULL UNIQUE CHECK (verified_email = lower(btrim(verified_email))),
  allocated_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  UNIQUE (customer_id, business_id)
);

CREATE TABLE private.dva_email_challenges_657 (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  business_id uuid NOT NULL REFERENCES public.businesses(id) ON DELETE CASCADE,
  customer_id uuid NOT NULL REFERENCES public.profiles(id) ON DELETE CASCADE,
  phone text NOT NULL CHECK (phone ~ '^\+[1-9][0-9]{7,14}$'),
  email text NOT NULL CHECK (email = lower(btrim(email))),
  -- The application supplies a server-keyed HMAC, never the OTP itself.
  code_hash text NOT NULL CHECK (code_hash ~ '^[0-9a-f]{64}$'),
  issued_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  expires_at timestamptz NOT NULL,
  failed_attempts integer NOT NULL DEFAULT 0 CHECK (failed_attempts BETWEEN 0 AND 5),
  verified_at timestamptz,
  consumed_at timestamptz,
  CHECK (expires_at > issued_at),
  CHECK (verified_at IS NULL OR verified_at >= issued_at AND verified_at <= expires_at),
  CHECK (consumed_at IS NULL OR verified_at IS NOT NULL AND consumed_at >= verified_at)
);
CREATE INDEX dva_challenge_customer_time_657 ON private.dva_email_challenges_657(customer_id,issued_at);

CREATE TABLE public.dva_consents (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  business_id uuid NOT NULL,
  customer_id uuid NOT NULL,
  FOREIGN KEY (customer_id,business_id) REFERENCES private.dva_customer_allocations_657(customer_id,business_id),
  action text NOT NULL CHECK (action IN ('agree','withdraw')),
  wording_id text NOT NULL DEFAULT 'DV-W2' CHECK (wording_id = 'DV-W2'),
  wording_version text NOT NULL CHECK (length(btrim(wording_version)) BETWEEN 1 AND 80 AND wording_version !~ '[[:cntrl:]]'),
  wording_hash text NOT NULL CHECK (wording_hash ~ '^[0-9a-f]{64}$'),
  phone text NOT NULL CHECK (phone ~ '^\+[1-9][0-9]{7,14}$'),
  inbound_message_id text NOT NULL UNIQUE CHECK (length(btrim(inbound_message_id)) BETWEEN 1 AND 500 AND inbound_message_id !~ '[[:cntrl:]]'),
  created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  UNIQUE(id,business_id,customer_id)
);

CREATE TABLE public.customer_virtual_accounts (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  business_id uuid NOT NULL,
  customer_id uuid NOT NULL UNIQUE,
  FOREIGN KEY (customer_id,business_id) REFERENCES private.dva_customer_allocations_657(customer_id,business_id),
  consent_id uuid NOT NULL,
  FOREIGN KEY (consent_id,business_id,customer_id) REFERENCES public.dva_consents(id,business_id,customer_id),
  custody_route text NOT NULL DEFAULT 'platform' CHECK (custody_route = 'platform'),
  provider_domain text NOT NULL CHECK (provider_domain IN ('test','live')),
  provider_integration_id bigint NOT NULL CHECK (provider_integration_id > 0),
  paystack_customer_code text CHECK (paystack_customer_code ~ '^CUS_[a-zA-Z0-9]+$'),
  paystack_account_id bigint CHECK (paystack_account_id > 0),
  account_number text CHECK (account_number ~ '^[0-9]{10}$'),
  bank_slug text NOT NULL CHECK ((provider_domain = 'test' AND bank_slug = 'test-bank') OR (provider_domain = 'live' AND bank_slug = 'titan-paystack')),
  account_name text CHECK (length(btrim(account_name)) BETWEEN 1 AND 200 AND account_name !~ '[[:cntrl:]]'),
  status text NOT NULL DEFAULT 'pending' CHECK (status IN ('pending','active','failed','paused','deactivated','orphaned')),
  provider_create_started_at timestamptz,
  provider_deactivated_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  updated_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  CHECK ((paystack_account_id IS NULL) = (account_number IS NULL)),
  CHECK ((paystack_account_id IS NULL) = (account_name IS NULL)),
  CHECK (provider_create_started_at IS NULL OR paystack_customer_code IS NOT NULL),
  CHECK (paystack_account_id IS NULL OR provider_create_started_at IS NOT NULL),
  CHECK (status NOT IN ('active','deactivated') OR paystack_account_id IS NOT NULL),
  CHECK ((status = 'deactivated') = (provider_deactivated_at IS NOT NULL)),
  UNIQUE(provider_domain,provider_integration_id,paystack_customer_code),
  UNIQUE(provider_domain,provider_integration_id,paystack_account_id),
  UNIQUE(provider_domain,provider_integration_id,account_number)
);
CREATE INDEX dva_accounts_shop_time_657 ON public.customer_virtual_accounts(business_id,created_at);

CREATE TABLE private.virtual_account_seed_snapshots (
  account_id uuid PRIMARY KEY REFERENCES public.customer_virtual_accounts(id),
  seed_first_name text NOT NULL CHECK (length(btrim(seed_first_name)) BETWEEN 1 AND 100 AND seed_first_name !~ '[[:cntrl:]]'),
  seed_last_name text NOT NULL CHECK (length(btrim(seed_last_name)) BETWEEN 1 AND 100 AND seed_last_name !~ '[[:cntrl:]]'),
  seed_source text NOT NULL CHECK (seed_source IN ('profile','dv_w3')),
  seed_taken_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  verified_phone text NOT NULL CHECK (verified_phone ~ '^\+[1-9][0-9]{7,14}$')
);

ALTER TABLE private.dva_rollout_657 OWNER TO postgres;
ALTER TABLE private.dva_shop_enrollment_657 OWNER TO postgres;
ALTER TABLE private.dva_customer_allocations_657 OWNER TO postgres;
ALTER TABLE private.dva_email_challenges_657 OWNER TO postgres;
ALTER TABLE public.dva_consents OWNER TO postgres;
ALTER TABLE public.customer_virtual_accounts OWNER TO postgres;
ALTER TABLE private.virtual_account_seed_snapshots OWNER TO postgres;
ALTER TABLE private.dva_rollout_657 ENABLE ROW LEVEL SECURITY;
ALTER TABLE private.dva_shop_enrollment_657 ENABLE ROW LEVEL SECURITY;
ALTER TABLE private.dva_customer_allocations_657 ENABLE ROW LEVEL SECURITY;
ALTER TABLE private.dva_email_challenges_657 ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.dva_consents ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.customer_virtual_accounts ENABLE ROW LEVEL SECURITY;
ALTER TABLE private.virtual_account_seed_snapshots ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON TABLE private.dva_rollout_657, private.dva_shop_enrollment_657, private.dva_customer_allocations_657,
 private.dva_email_challenges_657, public.dva_consents, public.customer_virtual_accounts, private.virtual_account_seed_snapshots
 FROM PUBLIC, anon, authenticated, service_role;

-- All admission writers share the singleton lock. This serializes the
-- global capacity, first-shop and opt-in limits even across competing workers.
CREATE FUNCTION private.dva_eligible_657(p_business_id uuid,p_customer_id uuid) RETURNS boolean
LANGUAGE plpgsql VOLATILE SECURITY INVOKER SET search_path='' AS $$
DECLARE b public.businesses%ROWTYPE; r private.dva_rollout_657%ROWTYPE;
BEGIN
 SELECT * INTO r FROM private.dva_rollout_657 WHERE singleton FOR UPDATE;
 IF NOT FOUND OR NOT r.enabled OR NOT r.provider_certified THEN RETURN false; END IF;
 IF EXISTS(SELECT 1 FROM public.customer_virtual_accounts a WHERE a.customer_id=p_customer_id
    AND (a.provider_domain IS DISTINCT FROM r.provider_domain OR a.provider_integration_id IS DISTINCT FROM r.provider_integration_id)) THEN
   RETURN false;
 END IF;
 SELECT * INTO b FROM public.businesses WHERE id=p_business_id FOR SHARE;
 IF NOT FOUND OR b.status IS DISTINCT FROM 'active' OR b.country_code IS DISTINCT FROM 'NG'
    OR b.payout_mode IS DISTINCT FROM 'platform_managed' OR COALESCE(b.messaging_suspended,false) THEN RETURN false; END IF;
 IF NOT EXISTS(SELECT 1 FROM public.countries WHERE code='NG' AND currency_code='NGN' AND payment_gateway='paystack' AND is_active)
    OR NOT EXISTS(SELECT 1 FROM private.dva_shop_enrollment_657 WHERE business_id=p_business_id AND enabled)
    OR EXISTS(SELECT 1 FROM public.business_payment_credentials WHERE business_id=p_business_id AND is_active)
    OR NOT EXISTS(SELECT 1 FROM public.payout_accounts WHERE business_id=p_business_id AND is_active
                   AND gateway='paystack' AND verified_at IS NOT NULL AND subaccount_code IS NULL
                   AND stripe_account_id IS NULL AND account_name IS NOT NULL AND account_number ~ '^[0-9]{10}$'
                   AND bank_code IS NOT NULL) THEN RETURN false; END IF;
 IF EXISTS(SELECT 1 FROM private.dva_customer_allocations_657 a WHERE a.customer_id=p_customer_id AND a.business_id<>p_business_id)
    OR NOT EXISTS(SELECT 1 FROM public.orders o JOIN public.payments p ON p.order_id=o.id
      WHERE o.business_id=p_business_id AND o.user_id=p_customer_id AND p.business_id=p_business_id
        AND p.status='success' AND p.currency='NGN' AND p.finalization_completed_at IS NOT NULL
        AND p.amount >= o.total_amount) THEN RETURN false; END IF;
 RETURN true;
END; $$;

CREATE FUNCTION private.dva_phone_matches_657(p_customer_id uuid,p_phone text) RETURNS boolean
LANGUAGE sql STABLE SECURITY INVOKER SET search_path='' AS $$
 SELECT COALESCE(p_phone ~ '^\+[1-9][0-9]{7,14}$' AND EXISTS(
  SELECT 1 FROM public.profiles p JOIN auth.users u ON u.id=p.id
  WHERE p.id=p_customer_id AND u.phone_confirmed_at IS NOT NULL
    AND ('+'||ltrim(u.phone,'+'))=p_phone AND ('+'||ltrim(p.phone,'+'))=p_phone
 ),false);
$$;

CREATE FUNCTION private.dva_eligibility_657(p_business_id uuid,p_customer_id uuid) RETURNS jsonb
LANGUAGE plpgsql SECURITY DEFINER SET search_path='' AS $$
BEGIN
 RETURN jsonb_build_object('available',private.dva_eligible_657(p_business_id,p_customer_id));
END; $$;

CREATE FUNCTION private.dva_issue_email_challenge_657(p_business_id uuid,p_customer_id uuid,p_phone text,p_email text,p_code_hash text)
RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path='' AS $$
DECLARE v_id uuid; v_email text:=lower(btrim(p_email)); v_limit integer;
BEGIN
 IF NOT private.dva_eligible_657(p_business_id,p_customer_id) OR NOT private.dva_phone_matches_657(p_customer_id,p_phone)
    OR v_email IS NULL OR length(v_email)>254 OR v_email !~ '^[^[:space:]@]+@[^[:space:]@]+\.[^[:space:]@]+$'
    OR v_email ~ '\.(invalid|test|example|localhost)$' OR v_email ~ '@whatsapp\.waaiio\.com$'
    OR p_code_hash IS NULL OR p_code_hash !~ '^[0-9a-f]{64}$' THEN
   RETURN jsonb_build_object('status','ineligible');
 END IF;
 IF EXISTS(SELECT 1 FROM private.dva_customer_allocations_657 WHERE verified_email=v_email AND customer_id<>p_customer_id)
    OR EXISTS(SELECT 1 FROM private.dva_customer_allocations_657 WHERE customer_id=p_customer_id AND verified_email<>v_email) THEN
   RETURN jsonb_build_object('status','ineligible');
 END IF;
 SELECT customer_daily_attempt_limit INTO v_limit FROM private.dva_rollout_657 WHERE singleton;
 IF (SELECT count(*) FROM private.dva_email_challenges_657 WHERE customer_id=p_customer_id AND issued_at>clock_timestamp()-interval '24 hours')>=v_limit THEN
   RETURN jsonb_build_object('status','limited');
 END IF;
 INSERT INTO private.dva_email_challenges_657(business_id,customer_id,phone,email,code_hash,expires_at)
 VALUES(p_business_id,p_customer_id,p_phone,v_email,p_code_hash,clock_timestamp()+interval '10 minutes') RETURNING id INTO v_id;
 RETURN jsonb_build_object('status','issued','challenge_id',v_id);
END; $$;

CREATE FUNCTION private.dva_verify_email_challenge_657(p_business_id uuid,p_customer_id uuid,p_phone text,p_challenge_id uuid,p_code_hash text)
RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path='' AS $$
DECLARE c private.dva_email_challenges_657%ROWTYPE;
BEGIN
 IF NOT private.dva_eligible_657(p_business_id,p_customer_id) OR NOT private.dva_phone_matches_657(p_customer_id,p_phone) THEN
   RETURN jsonb_build_object('status','ineligible');
 END IF;
 SELECT * INTO c FROM private.dva_email_challenges_657 WHERE id=p_challenge_id AND business_id=p_business_id AND customer_id=p_customer_id AND phone=p_phone FOR UPDATE;
 IF NOT FOUND OR c.consumed_at IS NOT NULL OR c.expires_at<=clock_timestamp() OR c.failed_attempts>=5 THEN
   RETURN jsonb_build_object('status','invalid');
 END IF;
 IF p_code_hash IS DISTINCT FROM c.code_hash THEN
   IF c.verified_at IS NULL THEN UPDATE private.dva_email_challenges_657 SET failed_attempts=failed_attempts+1 WHERE id=c.id; END IF;
   RETURN jsonb_build_object('status','invalid');
 END IF;
 UPDATE private.dva_email_challenges_657 SET verified_at=COALESCE(verified_at,clock_timestamp()) WHERE id=c.id;
 RETURN jsonb_build_object('status','verified');
END; $$;

CREATE FUNCTION private.dva_begin_657(p_business_id uuid,p_customer_id uuid,p_phone text,p_challenge_id uuid,
 p_first_name text,p_last_name text,p_consent_version text,p_consent_hash text,p_message_id text)
RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path='' AS $$
DECLARE r private.dva_rollout_657%ROWTYPE; c private.dva_email_challenges_657%ROWTYPE;
 a public.customer_virtual_accounts%ROWTYPE; v_consent uuid; v_id uuid; v_source text;
BEGIN
 IF NOT private.dva_eligible_657(p_business_id,p_customer_id) OR NOT private.dva_phone_matches_657(p_customer_id,p_phone) THEN RETURN jsonb_build_object('status','ineligible'); END IF;
 SELECT * INTO a FROM public.customer_virtual_accounts WHERE business_id=p_business_id AND customer_id=p_customer_id;
 IF FOUND THEN RETURN jsonb_build_object('status','existing','account_id',a.id,'account_status',a.status); END IF;
 SELECT * INTO c FROM private.dva_email_challenges_657 WHERE id=p_challenge_id AND business_id=p_business_id AND customer_id=p_customer_id AND phone=p_phone FOR UPDATE;
 IF NOT FOUND OR c.verified_at IS NULL OR c.consumed_at IS NOT NULL OR c.expires_at<=clock_timestamp() THEN RETURN jsonb_build_object('status','verification_required'); END IF;
 IF p_first_name IS NULL OR length(btrim(p_first_name)) NOT BETWEEN 1 AND 100 OR p_first_name ~ '[[:cntrl:]]'
    OR p_last_name IS NULL OR length(btrim(p_last_name)) NOT BETWEEN 1 AND 100 OR p_last_name ~ '[[:cntrl:]]'
    OR p_consent_version IS NULL OR length(btrim(p_consent_version)) NOT BETWEEN 1 AND 80 OR p_consent_version ~ '[[:cntrl:]]'
    OR p_consent_hash IS NULL OR p_consent_hash !~ '^[0-9a-f]{64}$'
    OR p_message_id IS NULL OR length(btrim(p_message_id)) NOT BETWEEN 1 AND 500 OR p_message_id ~ '[[:cntrl:]]' THEN
   RETURN jsonb_build_object('status','invalid');
 END IF;
 SELECT * INTO r FROM private.dva_rollout_657 WHERE singleton;
 -- Pending/unknown reservations consume capacity until provider-confirmed
 -- deactivation, preserving the limit even when a network response is lost.
 IF (SELECT count(*) FROM public.customer_virtual_accounts WHERE provider_domain=r.provider_domain
     AND provider_integration_id=r.provider_integration_id AND provider_deactivated_at IS NULL)>=r.integration_limit
    OR (SELECT count(*) FROM public.customer_virtual_accounts WHERE business_id=p_business_id
     AND created_at>clock_timestamp()-interval '1 hour')>=r.shop_hourly_limit THEN RETURN jsonb_build_object('status','limited'); END IF;
 IF EXISTS(SELECT 1 FROM public.dva_consents WHERE inbound_message_id=p_message_id) THEN RETURN jsonb_build_object('status','invalid'); END IF;
 IF EXISTS(SELECT 1 FROM private.dva_customer_allocations_657 WHERE verified_email=c.email AND customer_id<>p_customer_id) THEN RETURN jsonb_build_object('status','ineligible'); END IF;
 INSERT INTO private.dva_customer_allocations_657(customer_id,business_id,verified_email)
 VALUES(p_customer_id,p_business_id,c.email)
 ON CONFLICT(customer_id) DO NOTHING;
 IF NOT EXISTS(SELECT 1 FROM private.dva_customer_allocations_657 WHERE customer_id=p_customer_id AND business_id=p_business_id AND verified_email=c.email) THEN
   RETURN jsonb_build_object('status','ineligible');
 END IF;
 INSERT INTO public.dva_consents(business_id,customer_id,action,wording_version,wording_hash,phone,inbound_message_id)
 VALUES(p_business_id,p_customer_id,'agree',p_consent_version,p_consent_hash,p_phone,p_message_id) RETURNING id INTO v_consent;
 INSERT INTO public.customer_virtual_accounts(business_id,customer_id,consent_id,provider_domain,provider_integration_id,bank_slug)
 VALUES(p_business_id,p_customer_id,v_consent,r.provider_domain,r.provider_integration_id,
        CASE r.provider_domain WHEN 'test' THEN 'test-bank' ELSE 'titan-paystack' END) RETURNING id INTO v_id;
 SELECT CASE WHEN btrim(p.first_name)=btrim(p_first_name) AND btrim(p.last_name)=btrim(p_last_name)
   THEN 'profile' ELSE 'dv_w3' END INTO v_source FROM public.profiles p WHERE p.id=p_customer_id;
 INSERT INTO private.virtual_account_seed_snapshots(account_id,seed_first_name,seed_last_name,seed_source,verified_phone)
 VALUES(v_id,btrim(p_first_name),btrim(p_last_name),v_source,p_phone);
 UPDATE private.dva_email_challenges_657 SET consumed_at=clock_timestamp() WHERE id=c.id;
 -- Only the successful insert returns dispatch identity. A retry receives
 -- 'existing', never a second permission to create a provider account.
 RETURN jsonb_build_object('status','created','account_id',v_id,'first_name',btrim(p_first_name),'last_name',btrim(p_last_name),
 'email',c.email,'phone',p_phone,'country','NG','provider_domain',r.provider_domain,'provider_integration_id',r.provider_integration_id,
 'bank_slug',CASE r.provider_domain WHEN 'test' THEN 'test-bank' ELSE 'titan-paystack' END);
END; $$;

CREATE FUNCTION private.dva_record_customer_657(p_business_id uuid,p_customer_id uuid,p_account_id uuid,
 p_customer_code text,p_provider_email text,p_provider_phone text) RETURNS jsonb
LANGUAGE plpgsql SECURITY DEFINER SET search_path='' AS $$
DECLARE a public.customer_virtual_accounts%ROWTYPE; v_email text; v_phone text;
BEGIN
 PERFORM 1 FROM private.dva_rollout_657 WHERE singleton FOR UPDATE;
 SELECT * INTO a FROM public.customer_virtual_accounts WHERE id=p_account_id AND business_id=p_business_id AND customer_id=p_customer_id FOR UPDATE;
 IF NOT FOUND OR a.status NOT IN ('pending','active','paused') OR p_customer_code IS NULL OR p_customer_code !~ '^CUS_[a-zA-Z0-9]+$' THEN RETURN jsonb_build_object('status','invalid'); END IF;
 SELECT verified_email INTO v_email FROM private.dva_customer_allocations_657 WHERE customer_id=p_customer_id AND business_id=p_business_id;
 SELECT verified_phone INTO v_phone FROM private.virtual_account_seed_snapshots WHERE account_id=a.id;
 IF lower(btrim(p_provider_email)) IS DISTINCT FROM v_email OR ('+'||ltrim(p_provider_phone,'+')) IS DISTINCT FROM v_phone
    OR (a.paystack_customer_code IS NOT NULL AND a.paystack_customer_code<>p_customer_code)
    OR EXISTS(SELECT 1 FROM public.customer_virtual_accounts WHERE provider_domain=a.provider_domain AND provider_integration_id=a.provider_integration_id
              AND paystack_customer_code=p_customer_code AND id<>a.id) THEN RETURN jsonb_build_object('status','review'); END IF;
 UPDATE public.customer_virtual_accounts SET paystack_customer_code=p_customer_code,updated_at=clock_timestamp() WHERE id=a.id AND paystack_customer_code IS NULL;
 RETURN jsonb_build_object('status','recorded','account_id',a.id);
END; $$;

CREATE FUNCTION private.dva_record_assignment_657(p_business_id uuid,p_customer_id uuid,p_account_id uuid,p_provider_domain text,
 p_provider_integration_id bigint,p_paystack_customer_code text,p_paystack_account_id bigint,p_account_number text,p_bank_slug text,p_account_name text)
RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path='' AS $$
DECLARE a public.customer_virtual_accounts%ROWTYPE; v_status text;
BEGIN
 PERFORM 1 FROM private.dva_rollout_657 WHERE singleton FOR UPDATE;
 SELECT * INTO a FROM public.customer_virtual_accounts WHERE id=p_account_id AND business_id=p_business_id AND customer_id=p_customer_id FOR UPDATE;
 IF NOT FOUND OR a.status NOT IN ('pending','active','paused') OR a.provider_domain IS DISTINCT FROM p_provider_domain
    OR a.provider_integration_id IS DISTINCT FROM p_provider_integration_id OR a.paystack_customer_code IS NULL OR a.provider_create_started_at IS NULL
    OR a.paystack_customer_code IS DISTINCT FROM p_paystack_customer_code OR a.bank_slug IS DISTINCT FROM p_bank_slug
    OR p_paystack_account_id IS NULL OR p_paystack_account_id<=0 OR p_account_number IS NULL OR p_account_number !~ '^[0-9]{10}$'
    OR p_account_name IS NULL OR length(btrim(p_account_name)) NOT BETWEEN 1 AND 200 OR p_account_name ~ '[[:cntrl:]]'
    OR EXISTS(SELECT 1 FROM public.customer_virtual_accounts WHERE provider_domain=a.provider_domain AND provider_integration_id=a.provider_integration_id AND id<>a.id
       AND (paystack_account_id=p_paystack_account_id OR account_number=p_account_number)) THEN RETURN jsonb_build_object('status','review'); END IF;
 IF a.paystack_account_id IS NOT NULL THEN
   IF a.paystack_account_id IS DISTINCT FROM p_paystack_account_id OR a.account_number IS DISTINCT FROM p_account_number
      OR a.account_name IS DISTINCT FROM btrim(p_account_name) THEN RETURN jsonb_build_object('status','review'); END IF;
   RETURN jsonb_build_object('status',a.status,'account_id',a.id);
 END IF;
 -- Even if rollout or routing changed after the dispatch, retain the
 -- authenticated provider account identity for future reconciliation.
 v_status:=CASE WHEN a.status='pending' AND private.dva_eligible_657(p_business_id,p_customer_id)
   AND NOT EXISTS(SELECT 1 FROM public.dva_consents WHERE business_id=p_business_id AND customer_id=p_customer_id AND action='withdraw')
   THEN 'active' ELSE 'paused' END;
 UPDATE public.customer_virtual_accounts SET paystack_account_id=p_paystack_account_id,account_number=p_account_number,
  account_name=btrim(p_account_name),status=v_status,updated_at=clock_timestamp() WHERE id=a.id;
 RETURN jsonb_build_object('status',v_status,'account_id',a.id);
END; $$;

CREATE FUNCTION private.dva_read_account_657(p_business_id uuid,p_customer_id uuid,p_phone text) RETURNS jsonb
LANGUAGE plpgsql SECURITY DEFINER SET search_path='' AS $$
DECLARE a public.customer_virtual_accounts%ROWTYPE;
BEGIN
 IF NOT private.dva_phone_matches_657(p_customer_id,p_phone) OR NOT private.dva_eligible_657(p_business_id,p_customer_id) THEN
  RETURN jsonb_build_object('status','ineligible');
 END IF;
 SELECT * INTO a FROM public.customer_virtual_accounts WHERE business_id=p_business_id AND customer_id=p_customer_id;
 IF NOT FOUND THEN RETURN jsonb_build_object('status','missing'); END IF;
 IF a.status <> 'active' OR NOT EXISTS(SELECT 1 FROM private.virtual_account_seed_snapshots WHERE account_id=a.id AND verified_phone=p_phone) THEN
   RETURN jsonb_build_object('status',a.status,'account_id',a.id);
 END IF;
 IF EXISTS(SELECT 1 FROM public.dva_consents WHERE business_id=p_business_id AND customer_id=p_customer_id AND action='withdraw') THEN
   RETURN jsonb_build_object('status','paused','account_id',a.id);
 END IF;
 RETURN jsonb_build_object('status','active','account_id',a.id,'account_number',a.account_number,'account_name',a.account_name,'bank_slug',a.bank_slug);
END; $$;

-- Withdrawal remains available while rollout is off; this records the customer's
-- instruction and fences display/activation without claiming provider deactivation.
CREATE FUNCTION private.dva_withdraw_657(p_business_id uuid,p_customer_id uuid,p_phone text,
 p_consent_version text,p_consent_hash text,p_message_id text) RETURNS jsonb
LANGUAGE plpgsql SECURITY DEFINER SET search_path='' AS $$
DECLARE a public.customer_virtual_accounts%ROWTYPE;
BEGIN
 PERFORM 1 FROM private.dva_rollout_657 WHERE singleton FOR UPDATE;
 IF NOT private.dva_phone_matches_657(p_customer_id,p_phone) THEN RETURN jsonb_build_object('status','ineligible'); END IF;
 SELECT * INTO a FROM public.customer_virtual_accounts WHERE business_id=p_business_id AND customer_id=p_customer_id FOR UPDATE;
 IF NOT FOUND THEN RETURN jsonb_build_object('status','missing'); END IF;
 IF NOT EXISTS(SELECT 1 FROM private.virtual_account_seed_snapshots WHERE account_id=a.id AND verified_phone=p_phone) THEN RETURN jsonb_build_object('status','ineligible'); END IF;
 IF EXISTS(SELECT 1 FROM public.dva_consents WHERE business_id=p_business_id AND customer_id=p_customer_id AND action='withdraw') THEN
   RETURN jsonb_build_object('status','withdrawn');
 END IF;
 IF p_consent_version IS NULL OR length(btrim(p_consent_version)) NOT BETWEEN 1 AND 80 OR p_consent_version ~ '[[:cntrl:]]'
    OR p_consent_hash IS NULL OR p_consent_hash !~ '^[0-9a-f]{64}$'
    OR p_message_id IS NULL OR length(btrim(p_message_id)) NOT BETWEEN 1 AND 500 OR p_message_id ~ '[[:cntrl:]]'
    OR EXISTS(SELECT 1 FROM public.dva_consents WHERE inbound_message_id=p_message_id) THEN RETURN jsonb_build_object('status','invalid'); END IF;
 INSERT INTO public.dva_consents(business_id,customer_id,action,wording_version,wording_hash,phone,inbound_message_id)
 VALUES(p_business_id,p_customer_id,'withdraw',p_consent_version,p_consent_hash,p_phone,p_message_id);
 UPDATE public.customer_virtual_accounts SET status='paused',updated_at=clock_timestamp()
 WHERE id=a.id AND status IN ('pending','active');
 RETURN jsonb_build_object('status','withdrawn');
END; $$;

-- Read-only recovery authority for a pending or paused account even after
-- rollout is disabled. Separately fence the one irreversible provider create
-- dispatch after the provider customer is recorded.
CREATE FUNCTION private.dva_reconcile_identity_657(p_business_id uuid,p_customer_id uuid,p_phone text,p_account_id uuid)
RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path='' AS $$
DECLARE a public.customer_virtual_accounts%ROWTYPE; seed private.virtual_account_seed_snapshots%ROWTYPE; v_email text;
BEGIN
 IF NOT private.dva_phone_matches_657(p_customer_id,p_phone) THEN RETURN jsonb_build_object('status','unavailable'); END IF;
 SELECT * INTO a FROM public.customer_virtual_accounts WHERE id=p_account_id AND business_id=p_business_id AND customer_id=p_customer_id;
 IF NOT FOUND OR a.status NOT IN ('pending','paused') THEN RETURN jsonb_build_object('status','unavailable'); END IF;
 SELECT * INTO seed FROM private.virtual_account_seed_snapshots WHERE account_id=a.id AND verified_phone=p_phone;
 IF NOT FOUND THEN RETURN jsonb_build_object('status','unavailable'); END IF;
 SELECT verified_email INTO v_email FROM private.dva_customer_allocations_657 WHERE customer_id=p_customer_id AND business_id=p_business_id;
 RETURN jsonb_build_object('status',a.status,'account_id',a.id,'email',v_email,'phone',seed.verified_phone,
  'first_name',seed.seed_first_name,'last_name',seed.seed_last_name,'provider_domain',a.provider_domain,
  'provider_integration_id',a.provider_integration_id,'bank_slug',a.bank_slug,'paystack_customer_code',a.paystack_customer_code,
  'provider_create_started_at',a.provider_create_started_at);
END; $$;

CREATE FUNCTION private.dva_claim_provider_create_657(p_business_id uuid,p_customer_id uuid,p_account_id uuid,p_phone text)
RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path='' AS $$
DECLARE a public.customer_virtual_accounts%ROWTYPE; r private.dva_rollout_657%ROWTYPE;
BEGIN
 IF NOT private.dva_eligible_657(p_business_id,p_customer_id) OR NOT private.dva_phone_matches_657(p_customer_id,p_phone) THEN RETURN jsonb_build_object('status','unavailable'); END IF;
 SELECT * INTO a FROM public.customer_virtual_accounts WHERE id=p_account_id AND business_id=p_business_id AND customer_id=p_customer_id FOR UPDATE;
 IF NOT FOUND OR a.status<>'pending' OR a.paystack_customer_code IS NULL OR a.provider_create_started_at IS NOT NULL
    OR NOT EXISTS(SELECT 1 FROM private.virtual_account_seed_snapshots WHERE account_id=a.id AND verified_phone=p_phone)
    OR EXISTS(SELECT 1 FROM public.dva_consents WHERE customer_id=p_customer_id AND business_id=p_business_id AND action='withdraw')
 THEN RETURN jsonb_build_object('status','unavailable'); END IF;
 SELECT * INTO r FROM private.dva_rollout_657 WHERE singleton;
 IF a.provider_domain IS DISTINCT FROM r.provider_domain OR a.provider_integration_id IS DISTINCT FROM r.provider_integration_id THEN
  RETURN jsonb_build_object('status','unavailable');
 END IF;
 UPDATE public.customer_virtual_accounts SET provider_create_started_at=clock_timestamp(),updated_at=clock_timestamp() WHERE id=a.id;
 RETURN jsonb_build_object('status','claimed','account_id',a.id);
END; $$;

-- Privileges are explicit for every entry point and helper.
CREATE FUNCTION public.svc_dva_eligibility(p_business_id uuid,p_customer_id uuid) RETURNS jsonb
LANGUAGE sql SECURITY INVOKER SET search_path='' AS $$ SELECT private.dva_eligibility_657(p_business_id,p_customer_id) $$;
CREATE FUNCTION public.svc_dva_issue_email_challenge(p_business_id uuid,p_customer_id uuid,p_phone text,p_email text,p_code_hash text)
RETURNS jsonb LANGUAGE sql SECURITY INVOKER SET search_path='' AS $$
 SELECT private.dva_issue_email_challenge_657(p_business_id,p_customer_id,p_phone,p_email,p_code_hash) $$;
CREATE FUNCTION public.svc_dva_verify_email_challenge(p_business_id uuid,p_customer_id uuid,p_phone text,p_challenge_id uuid,p_code_hash text)
RETURNS jsonb LANGUAGE sql SECURITY INVOKER SET search_path='' AS $$
 SELECT private.dva_verify_email_challenge_657(p_business_id,p_customer_id,p_phone,p_challenge_id,p_code_hash) $$;
CREATE FUNCTION public.svc_dva_begin(p_business_id uuid,p_customer_id uuid,p_phone text,p_challenge_id uuid,
 p_first_name text,p_last_name text,p_consent_version text,p_consent_hash text,p_message_id text)
RETURNS jsonb LANGUAGE sql SECURITY INVOKER SET search_path='' AS $$
 SELECT private.dva_begin_657(p_business_id,p_customer_id,p_phone,p_challenge_id,p_first_name,p_last_name,p_consent_version,p_consent_hash,p_message_id) $$;
CREATE FUNCTION public.svc_dva_record_customer(p_business_id uuid,p_customer_id uuid,p_account_id uuid,
 p_customer_code text,p_provider_email text,p_provider_phone text) RETURNS jsonb LANGUAGE sql SECURITY INVOKER SET search_path='' AS $$
 SELECT private.dva_record_customer_657(p_business_id,p_customer_id,p_account_id,p_customer_code,p_provider_email,p_provider_phone) $$;
CREATE FUNCTION public.svc_dva_record_assignment(p_business_id uuid,p_customer_id uuid,p_account_id uuid,p_provider_domain text,
 p_provider_integration_id bigint,p_paystack_customer_code text,p_paystack_account_id bigint,p_account_number text,p_bank_slug text,p_account_name text)
RETURNS jsonb LANGUAGE sql SECURITY INVOKER SET search_path='' AS $$
 SELECT private.dva_record_assignment_657(p_business_id,p_customer_id,p_account_id,p_provider_domain,p_provider_integration_id,
  p_paystack_customer_code,p_paystack_account_id,p_account_number,p_bank_slug,p_account_name) $$;
CREATE FUNCTION public.svc_dva_read_account(p_business_id uuid,p_customer_id uuid,p_phone text)
RETURNS jsonb LANGUAGE sql SECURITY INVOKER SET search_path='' AS $$ SELECT private.dva_read_account_657(p_business_id,p_customer_id,p_phone) $$;
CREATE FUNCTION public.svc_dva_withdraw(p_business_id uuid,p_customer_id uuid,p_phone text,p_consent_version text,p_consent_hash text,p_message_id text)
RETURNS jsonb LANGUAGE sql SECURITY INVOKER SET search_path='' AS $$
 SELECT private.dva_withdraw_657(p_business_id,p_customer_id,p_phone,p_consent_version,p_consent_hash,p_message_id) $$;

CREATE FUNCTION public.svc_dva_reconcile_identity(p_business_id uuid,p_customer_id uuid,p_phone text,p_account_id uuid)
RETURNS jsonb LANGUAGE sql SECURITY INVOKER SET search_path='' AS $$
 SELECT private.dva_reconcile_identity_657(p_business_id,p_customer_id,p_phone,p_account_id) $$;
CREATE FUNCTION public.svc_dva_claim_provider_create(p_business_id uuid,p_customer_id uuid,p_account_id uuid,p_phone text)
RETURNS jsonb LANGUAGE sql SECURITY INVOKER SET search_path='' AS $$
 SELECT private.dva_claim_provider_create_657(p_business_id,p_customer_id,p_account_id,p_phone) $$;

ALTER FUNCTION private.dva_eligible_657(uuid,uuid) OWNER TO postgres;
REVOKE ALL ON FUNCTION private.dva_eligible_657(uuid,uuid) FROM PUBLIC,anon,authenticated,service_role;
ALTER FUNCTION private.dva_phone_matches_657(uuid,text) OWNER TO postgres;
REVOKE ALL ON FUNCTION private.dva_phone_matches_657(uuid,text) FROM PUBLIC,anon,authenticated,service_role;
ALTER FUNCTION private.dva_eligibility_657(uuid,uuid) OWNER TO postgres;
REVOKE ALL ON FUNCTION private.dva_eligibility_657(uuid,uuid) FROM PUBLIC,anon,authenticated,service_role;
GRANT EXECUTE ON FUNCTION private.dva_eligibility_657(uuid,uuid) TO service_role;
ALTER FUNCTION public.svc_dva_eligibility(uuid,uuid) OWNER TO postgres;
REVOKE ALL ON FUNCTION public.svc_dva_eligibility(uuid,uuid) FROM PUBLIC,anon,authenticated,service_role;
GRANT EXECUTE ON FUNCTION public.svc_dva_eligibility(uuid,uuid) TO service_role;
ALTER FUNCTION private.dva_issue_email_challenge_657(uuid,uuid,text,text,text) OWNER TO postgres;
REVOKE ALL ON FUNCTION private.dva_issue_email_challenge_657(uuid,uuid,text,text,text) FROM PUBLIC,anon,authenticated,service_role;
GRANT EXECUTE ON FUNCTION private.dva_issue_email_challenge_657(uuid,uuid,text,text,text) TO service_role;
ALTER FUNCTION public.svc_dva_issue_email_challenge(uuid,uuid,text,text,text) OWNER TO postgres;
REVOKE ALL ON FUNCTION public.svc_dva_issue_email_challenge(uuid,uuid,text,text,text) FROM PUBLIC,anon,authenticated,service_role;
GRANT EXECUTE ON FUNCTION public.svc_dva_issue_email_challenge(uuid,uuid,text,text,text) TO service_role;
ALTER FUNCTION private.dva_verify_email_challenge_657(uuid,uuid,text,uuid,text) OWNER TO postgres;
REVOKE ALL ON FUNCTION private.dva_verify_email_challenge_657(uuid,uuid,text,uuid,text) FROM PUBLIC,anon,authenticated,service_role;
GRANT EXECUTE ON FUNCTION private.dva_verify_email_challenge_657(uuid,uuid,text,uuid,text) TO service_role;
ALTER FUNCTION public.svc_dva_verify_email_challenge(uuid,uuid,text,uuid,text) OWNER TO postgres;
REVOKE ALL ON FUNCTION public.svc_dva_verify_email_challenge(uuid,uuid,text,uuid,text) FROM PUBLIC,anon,authenticated,service_role;
GRANT EXECUTE ON FUNCTION public.svc_dva_verify_email_challenge(uuid,uuid,text,uuid,text) TO service_role;
ALTER FUNCTION private.dva_begin_657(uuid,uuid,text,uuid,text,text,text,text,text) OWNER TO postgres;
REVOKE ALL ON FUNCTION private.dva_begin_657(uuid,uuid,text,uuid,text,text,text,text,text) FROM PUBLIC,anon,authenticated,service_role;
GRANT EXECUTE ON FUNCTION private.dva_begin_657(uuid,uuid,text,uuid,text,text,text,text,text) TO service_role;
ALTER FUNCTION public.svc_dva_begin(uuid,uuid,text,uuid,text,text,text,text,text) OWNER TO postgres;
REVOKE ALL ON FUNCTION public.svc_dva_begin(uuid,uuid,text,uuid,text,text,text,text,text) FROM PUBLIC,anon,authenticated,service_role;
GRANT EXECUTE ON FUNCTION public.svc_dva_begin(uuid,uuid,text,uuid,text,text,text,text,text) TO service_role;
ALTER FUNCTION private.dva_record_customer_657(uuid,uuid,uuid,text,text,text) OWNER TO postgres;
REVOKE ALL ON FUNCTION private.dva_record_customer_657(uuid,uuid,uuid,text,text,text) FROM PUBLIC,anon,authenticated,service_role;
GRANT EXECUTE ON FUNCTION private.dva_record_customer_657(uuid,uuid,uuid,text,text,text) TO service_role;
ALTER FUNCTION public.svc_dva_record_customer(uuid,uuid,uuid,text,text,text) OWNER TO postgres;
REVOKE ALL ON FUNCTION public.svc_dva_record_customer(uuid,uuid,uuid,text,text,text) FROM PUBLIC,anon,authenticated,service_role;
GRANT EXECUTE ON FUNCTION public.svc_dva_record_customer(uuid,uuid,uuid,text,text,text) TO service_role;
ALTER FUNCTION private.dva_record_assignment_657(uuid,uuid,uuid,text,bigint,text,bigint,text,text,text) OWNER TO postgres;
REVOKE ALL ON FUNCTION private.dva_record_assignment_657(uuid,uuid,uuid,text,bigint,text,bigint,text,text,text) FROM PUBLIC,anon,authenticated,service_role;
GRANT EXECUTE ON FUNCTION private.dva_record_assignment_657(uuid,uuid,uuid,text,bigint,text,bigint,text,text,text) TO service_role;
ALTER FUNCTION public.svc_dva_record_assignment(uuid,uuid,uuid,text,bigint,text,bigint,text,text,text) OWNER TO postgres;
REVOKE ALL ON FUNCTION public.svc_dva_record_assignment(uuid,uuid,uuid,text,bigint,text,bigint,text,text,text) FROM PUBLIC,anon,authenticated,service_role;
GRANT EXECUTE ON FUNCTION public.svc_dva_record_assignment(uuid,uuid,uuid,text,bigint,text,bigint,text,text,text) TO service_role;
ALTER FUNCTION private.dva_read_account_657(uuid,uuid,text) OWNER TO postgres;
REVOKE ALL ON FUNCTION private.dva_read_account_657(uuid,uuid,text) FROM PUBLIC,anon,authenticated,service_role;
GRANT EXECUTE ON FUNCTION private.dva_read_account_657(uuid,uuid,text) TO service_role;
ALTER FUNCTION public.svc_dva_read_account(uuid,uuid,text) OWNER TO postgres;
REVOKE ALL ON FUNCTION public.svc_dva_read_account(uuid,uuid,text) FROM PUBLIC,anon,authenticated,service_role;
GRANT EXECUTE ON FUNCTION public.svc_dva_read_account(uuid,uuid,text) TO service_role;
ALTER FUNCTION private.dva_withdraw_657(uuid,uuid,text,text,text,text) OWNER TO postgres;
REVOKE ALL ON FUNCTION private.dva_withdraw_657(uuid,uuid,text,text,text,text) FROM PUBLIC,anon,authenticated,service_role;
GRANT EXECUTE ON FUNCTION private.dva_withdraw_657(uuid,uuid,text,text,text,text) TO service_role;
ALTER FUNCTION public.svc_dva_withdraw(uuid,uuid,text,text,text,text) OWNER TO postgres;
REVOKE ALL ON FUNCTION public.svc_dva_withdraw(uuid,uuid,text,text,text,text) FROM PUBLIC,anon,authenticated,service_role;
GRANT EXECUTE ON FUNCTION public.svc_dva_withdraw(uuid,uuid,text,text,text,text) TO service_role;

ALTER FUNCTION private.dva_reconcile_identity_657(uuid,uuid,text,uuid) OWNER TO postgres;
REVOKE ALL ON FUNCTION private.dva_reconcile_identity_657(uuid,uuid,text,uuid) FROM PUBLIC,anon,authenticated,service_role;
GRANT EXECUTE ON FUNCTION private.dva_reconcile_identity_657(uuid,uuid,text,uuid) TO service_role;
ALTER FUNCTION public.svc_dva_reconcile_identity(uuid,uuid,text,uuid) OWNER TO postgres;
REVOKE ALL ON FUNCTION public.svc_dva_reconcile_identity(uuid,uuid,text,uuid) FROM PUBLIC,anon,authenticated,service_role;
GRANT EXECUTE ON FUNCTION public.svc_dva_reconcile_identity(uuid,uuid,text,uuid) TO service_role;
ALTER FUNCTION private.dva_claim_provider_create_657(uuid,uuid,uuid,text) OWNER TO postgres;
REVOKE ALL ON FUNCTION private.dva_claim_provider_create_657(uuid,uuid,uuid,text) FROM PUBLIC,anon,authenticated,service_role;
GRANT EXECUTE ON FUNCTION private.dva_claim_provider_create_657(uuid,uuid,uuid,text) TO service_role;
ALTER FUNCTION public.svc_dva_claim_provider_create(uuid,uuid,uuid,text) OWNER TO postgres;
REVOKE ALL ON FUNCTION public.svc_dva_claim_provider_create(uuid,uuid,uuid,text) FROM PUBLIC,anon,authenticated,service_role;
GRANT EXECUTE ON FUNCTION public.svc_dva_claim_provider_create(uuid,uuid,uuid,text) TO service_role;

DO $verify$
DECLARE table_name regclass; role_name text; fn regprocedure;
BEGIN
 IF NOT EXISTS(SELECT 1 FROM private.dva_rollout_657 WHERE singleton AND NOT enabled AND NOT provider_certified
       AND provider_domain IS NULL AND provider_integration_id IS NULL) THEN
   RAISE EXCEPTION 'M657 must install inactive';
 END IF;
 FOREACH table_name IN ARRAY ARRAY['private.dva_rollout_657'::regclass,'private.dva_shop_enrollment_657'::regclass,
  'private.dva_customer_allocations_657'::regclass,'private.dva_email_challenges_657'::regclass,'public.dva_consents'::regclass,
  'public.customer_virtual_accounts'::regclass,'private.virtual_account_seed_snapshots'::regclass] LOOP
  IF NOT EXISTS(SELECT 1 FROM pg_catalog.pg_class WHERE oid=table_name AND relrowsecurity AND relowner='postgres'::regrole) THEN
    RAISE EXCEPTION 'M657 RLS/ownership mismatch: %',table_name;
  END IF;
  FOREACH role_name IN ARRAY ARRAY['anon','authenticated','service_role'] LOOP
   IF has_table_privilege(role_name,table_name,'SELECT,INSERT,UPDATE,DELETE,TRUNCATE,REFERENCES,TRIGGER') THEN
     RAISE EXCEPTION 'M657 raw table grant: % %',table_name,role_name;
   END IF;
  END LOOP;
 END LOOP;
 FOR fn IN SELECT p.oid::regprocedure FROM pg_catalog.pg_proc p JOIN pg_catalog.pg_namespace n ON n.oid=p.pronamespace
   WHERE (n.nspname='private' AND p.proname LIKE 'dva%657') OR (n.nspname='public' AND p.proname LIKE 'svc_dva_%') LOOP
  IF has_function_privilege('anon',fn,'EXECUTE') OR has_function_privilege('authenticated',fn,'EXECUTE') THEN
    RAISE EXCEPTION 'M657 browser function grant: %',fn;
  END IF;
 END LOOP;
END; $verify$;
COMMIT;
