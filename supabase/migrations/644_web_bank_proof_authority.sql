-- #1201 managed web bank proof and provider terminal authority, inert migration B.
-- The compatible authenticated application, provider verification and live acceptance follow separately.
BEGIN;

DO $m644_before$
DECLARE v record; p pg_catalog.pg_proc%ROWTYPE;
BEGIN
  FOR v IN SELECT * FROM (VALUES
    ('private.web_tender_transfer_guard_640()',ARRAY['3effa16a1d211c62ebc3c312ae499c204222c6243555ab98d663a80dd9a39106','8688fce9890dbe8ac8d7a49e1308a1f60e5530977a3af93881ecc09c822dfadf']::text[]),
    ('private.web_tender_stock_guard_640()',ARRAY['9836754048d0b3ea0c0aa520e83a6910fd252fff5b40efdc8cc1e0a524702322','767c519f528256ab6476170418ada46375e3c363e2d02f93a42054dd8bea817f']::text[]),
    ('private.web_tender_order_guard_640()',ARRAY['f68e0963a6a6960c2233e850f3d2b328d812388683e05f486b577b61dc95109e','863957171dafc7f3094dc3374240f12b73e8e40835c1d6549c9b3a60e6d169cd']::text[]),
    ('private.web_tender_payment_guard_640()',ARRAY['9a0e2cd7a88e6cd213a08a945e0beb0ed2a2d0b3610132bae22bd22d408d84ed','5ffba566a715e87ef9ee4213cadf9927ccbe2c644617b4841f9846c086004ce6']::text[]),
    ('private.web_tender_bound_payment_640()',ARRAY['4da2837bf4dc95fbb5a9c91a5a1be2e4ac2af43314d360fa8d6616b40a817c46','15a27377f369ff9381cff2379b80a98d8cd0083b2c3ae92e9e2604c12c7a23c8']::text[]),
    ('private.web_tender_dispatch_card_640(uuid,uuid,integer,uuid)',ARRAY['fa7528cc727d587bf584af7e715a694a04de5bb02bfc212bc2f3fa09b1713b34','a6371fd6ac56c06d4bcc651b17a8cd4df2a5a5bac4136cd9d13e6cdfae5d9c57']::text[]),
    ('private.web_tender_terminal_card_640(uuid,uuid,integer,uuid)',ARRAY['2ecda1cae43af137f8bdeebb74754312a095460e4c112a25113f7b03e1eb579c','9a942dc13de5866d297da233368e12b93991192362bd882ad61608fab4a7e6b2']::text[]),
    ('public.confirm_order_transfer_atomic(uuid,uuid,uuid,uuid,boolean)',ARRAY['cc980d76b4f913be0752cd6a631e2fcbfb2969d48035d26d000831acafb10824','76e5d7962b9498843949e07963f71774a01be5ec615e4bd6db96a715d48214ae']::text[]),
    ('public.reject_order_transfer_atomic(uuid,uuid,uuid,text)',ARRAY['d82aa381938fadce437d7b516c07af5ae3f521380f8cb14b6ebc9d0ebdaa7bef','8d8808cf85488ff66c0b966b92f343d362af6117fd4cab729d984c8a9949ca32']::text[]),
    ('public.apply_order_stock_once(uuid,uuid,boolean)',ARRAY['53430561fc2bff8cf91d378c9ec651d8608e8f74e6b3ad84f6c7e57d42ba88e5','9e7a0e21e76bd0211f644696db7c0cabef51ad7ce5f852aa23348cae8e60e77d']::text[]),
    ('public.approve_paid_order(uuid,uuid,uuid)',ARRAY['4618468267dce352427fa6bca3da7671e0b94bb0a5f8edb3335e2797c8b24f4f','9e29af30e4b366e966109ae5fbf82327b8f93f859345af919f1fea8c468f1257']::text[]),
    ('public.reject_paid_order(uuid,uuid,uuid,text)',ARRAY['b5c9b7f990cd5dc4a520458cd238809ac91686ac71694fc3cbb8757b6a89c79e','ce7ae159faab36c176ad8a555d3172cbf739fb10dbe17c29526b24626e2d03d5']::text[])
  ) AS x(signature,hashes) LOOP
    SELECT * INTO STRICT p FROM pg_catalog.pg_proc WHERE oid=v.signature::regprocedure;
    IF NOT (pg_catalog.encode(pg_catalog.sha256(pg_catalog.convert_to(p.prosrc,'UTF8')),'hex')=ANY(v.hashes))
      OR NOT p.prosecdef OR p.proowner<>'postgres'::regrole
      OR p.proconfig IS DISTINCT FROM (CASE WHEN v.signature LIKE 'public.%' THEN ARRAY['search_path=public'] ELSE ARRAY['search_path=""'] END)
      OR p.provolatile<>'v' OR p.proparallel<>'u' OR p.proisstrict OR p.proleakproof
      OR pg_catalog.has_function_privilege('anon',p.oid,'EXECUTE')
      OR pg_catalog.has_function_privilege('authenticated',p.oid,'EXECUTE')
      OR pg_catalog.has_function_privilege('service_role',p.oid,'EXECUTE') IS DISTINCT FROM (v.signature LIKE 'public.%')
      OR EXISTS (SELECT 1 FROM pg_catalog.aclexplode(COALESCE(p.proacl,pg_catalog.acldefault('f',p.proowner))) a
        WHERE (a.grantee<>p.proowner AND (v.signature NOT LIKE 'public.%' OR a.grantee<>'service_role'::regrole)) OR a.is_grantable)
    THEN RAISE EXCEPTION 'M644 authority drift: %',v.signature; END IF;
  END LOOP;
END $m644_before$;

DO $m644_fee_before$
DECLARE p pg_catalog.pg_proc%ROWTYPE;
BEGIN
  SELECT * INTO STRICT p FROM pg_catalog.pg_proc WHERE oid='public.guard_fee_policy_immutability()'::regprocedure;
  IF pg_catalog.encode(pg_catalog.sha256(pg_catalog.convert_to(p.prosrc,'UTF8')),'hex') NOT IN ('597dbfa325184436066cb423465971a3b4d4aecfb402480c588d536b9f6ef15d','bbb6c80b4a34c1cce46d7d8b79704de5b5e67813e51d3790fa004d72270e5489')
    OR p.prosecdef OR p.proowner<>'postgres'::regrole OR p.proconfig IS NOT NULL
    OR (SELECT pg_catalog.jsonb_agg(pg_catalog.to_jsonb(a) ORDER BY a.grantor,a.grantee,a.privilege_type,a.is_grantable)
        FROM pg_catalog.aclexplode(COALESCE(p.proacl,pg_catalog.acldefault('f',p.proowner))) a)
       IS DISTINCT FROM (SELECT pg_catalog.jsonb_agg(pg_catalog.to_jsonb(a) ORDER BY a.grantor,a.grantee,a.privilege_type,a.is_grantable)
        FROM pg_catalog.aclexplode(pg_catalog.acldefault('f',p.proowner)) a)
    OR p.provolatile<>'v' OR p.proparallel<>'u' OR p.proisstrict OR p.proleakproof
  THEN RAISE EXCEPTION 'M644 fee policy invoker drift'; END IF;
END $m644_fee_before$;


ALTER TABLE private.web_tender_write_marks_640 DROP CONSTRAINT IF EXISTS web_tender_write_marks_640_purpose_check;
ALTER TABLE private.web_tender_write_marks_640 ADD CONSTRAINT web_tender_write_marks_640_purpose_check
  CHECK (purpose IN ('offer','close','card_payment','card_winner','proof','bank_winner','merchant_reject','bank_approve','bank_paid_reject'));

CREATE TABLE IF NOT EXISTS private.web_bank_credentials_644 (
  digest text PRIMARY KEY CHECK (digest ~ '^[0-9a-f]{64}$'),
  business_id uuid NOT NULL,
  order_id uuid NOT NULL,
  token_id uuid NOT NULL UNIQUE REFERENCES public.web_checkout_tokens(id) ON DELETE RESTRICT,
  customer_user_id uuid NOT NULL,
  issued_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  revoked_at timestamptz,
  FOREIGN KEY (business_id,order_id) REFERENCES public.web_order_tenders(business_id,order_id) ON DELETE RESTRICT
);
CREATE UNIQUE INDEX IF NOT EXISTS web_bank_active_credential_644
  ON private.web_bank_credentials_644(order_id) WHERE revoked_at IS NULL;

CREATE TABLE IF NOT EXISTS private.web_bank_uploads_644 (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  request_id uuid NOT NULL,
  business_id uuid NOT NULL,
  order_id uuid NOT NULL,
  offer_id uuid NOT NULL,
  customer_user_id uuid NOT NULL,
  sender_hash text NOT NULL CHECK (sender_hash ~ '^[0-9a-f]{64}$'),
  object_path text NOT NULL UNIQUE,
  mime_type text NOT NULL CHECK (mime_type IN ('image/jpeg','image/png','image/webp','image/heic')),
  byte_count integer NOT NULL CHECK (byte_count BETWEEN 1 AND 10485760),
  created_at timestamptz NOT NULL,
  expires_at timestamptz NOT NULL CHECK (expires_at > created_at AND expires_at <= created_at+interval '15 minutes'),
  validation_lease uuid,
  validation_until timestamptz,
  accepted_at timestamptz,
  CHECK ((validation_lease IS NULL) = (validation_until IS NULL)),
  CHECK (validation_until IS NULL OR validation_until <= expires_at),
  FOREIGN KEY (business_id,order_id,offer_id) REFERENCES public.web_order_bank_offers(business_id,order_id,id) ON DELETE RESTRICT,
  UNIQUE (business_id,order_id,offer_id,request_id),
  UNIQUE (business_id,order_id,offer_id,id)
);
CREATE INDEX IF NOT EXISTS web_bank_upload_quota_644 ON private.web_bank_uploads_644(business_id,created_at);

CREATE TABLE IF NOT EXISTS private.web_bank_proofs_644 (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  business_id uuid NOT NULL,
  order_id uuid NOT NULL,
  offer_id uuid NOT NULL UNIQUE,
  customer_user_id uuid NOT NULL,
  request_id uuid NOT NULL,
  typed_reference text,
  upload_id uuid UNIQUE,
  object_id uuid UNIQUE,
  object_version text,
  content_digest text,
  accepted_at timestamptz NOT NULL,
  CHECK (
    (typed_reference IS NOT NULL AND char_length(typed_reference) BETWEEN 1 AND 128
      AND upload_id IS NULL AND object_id IS NULL AND object_version IS NULL AND content_digest IS NULL)
    OR (typed_reference IS NULL AND upload_id IS NOT NULL AND object_id IS NOT NULL
      AND object_version IS NOT NULL AND char_length(object_version) BETWEEN 1 AND 128
      AND content_digest IS NOT NULL AND content_digest ~ '^[0-9a-f]{64}$')
  ),
  FOREIGN KEY (business_id,order_id,offer_id) REFERENCES public.web_order_bank_offers(business_id,order_id,id) ON DELETE RESTRICT,
  FOREIGN KEY (business_id,order_id,offer_id,upload_id) REFERENCES private.web_bank_uploads_644(business_id,order_id,offer_id,id) ON DELETE RESTRICT,
  UNIQUE (business_id,order_id,offer_id,id)
);
ALTER TABLE public.web_order_bank_offers DROP CONSTRAINT IF EXISTS web_bank_offers_no_proof_640;
ALTER TABLE public.web_order_bank_offers DROP CONSTRAINT IF EXISTS web_bank_offers_proof_644;
ALTER TABLE public.web_order_bank_offers ADD CONSTRAINT web_bank_offers_proof_644
  FOREIGN KEY (business_id,order_id,id,accepted_proof_id)
  REFERENCES private.web_bank_proofs_644(business_id,order_id,offer_id,id) ON DELETE RESTRICT;

CREATE TABLE IF NOT EXISTS private.web_bank_proof_notifications_644 (
  proof_id uuid PRIMARY KEY REFERENCES private.web_bank_proofs_644(id) ON DELETE RESTRICT,
  created_at timestamptz NOT NULL
);
CREATE TABLE IF NOT EXISTS private.web_bank_resolutions_644 (
  proof_id uuid PRIMARY KEY REFERENCES private.web_bank_proofs_644(id) ON DELETE RESTRICT,
  business_id uuid NOT NULL,
  order_id uuid NOT NULL,
  offer_id uuid NOT NULL,
  owner_id uuid NOT NULL,
  request_id uuid NOT NULL,
  action text NOT NULL CHECK (action IN ('confirm','reject')),
  approved boolean,
  rejection_reason text,
  payment_id uuid UNIQUE REFERENCES public.payments(id) ON DELETE RESTRICT,
  resolved_at timestamptz NOT NULL,
  CHECK ((action='confirm' AND approved IS NOT NULL AND rejection_reason IS NULL AND payment_id IS NOT NULL)
      OR (action='reject' AND approved IS NULL AND rejection_reason IS NOT NULL AND payment_id IS NULL)),
  FOREIGN KEY (business_id,order_id,offer_id,proof_id) REFERENCES private.web_bank_proofs_644(business_id,order_id,offer_id,id) ON DELETE RESTRICT
);
-- The original proof resolution is immutable. A separate final decision records
-- the merchant's explicit fulfillment approval or direct refund obligation.
CREATE TABLE IF NOT EXISTS private.web_bank_fulfillments_644 (
  proof_id uuid PRIMARY KEY REFERENCES private.web_bank_resolutions_644(proof_id) ON DELETE RESTRICT,
  business_id uuid NOT NULL,
  order_id uuid NOT NULL UNIQUE,
  offer_id uuid NOT NULL,
  payment_id uuid NOT NULL UNIQUE REFERENCES public.payments(id) ON DELETE RESTRICT,
  owner_id uuid NOT NULL,
  request_id uuid NOT NULL,
  action text NOT NULL CHECK(action IN ('approve','reject')),
  rejection_reason text,
  refund_id uuid UNIQUE REFERENCES public.refunds(id) ON DELETE RESTRICT,
  decided_at timestamptz NOT NULL,
  CHECK ((action='approve' AND rejection_reason IS NULL AND refund_id IS NULL)
      OR (action='reject' AND rejection_reason IS NOT NULL AND refund_id IS NOT NULL)),
  FOREIGN KEY (business_id,order_id,offer_id,proof_id)
    REFERENCES private.web_bank_proofs_644(business_id,order_id,offer_id,id) ON DELETE RESTRICT
);
CREATE TABLE IF NOT EXISTS private.web_bank_proof_views_644 (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  proof_id uuid NOT NULL REFERENCES private.web_bank_proofs_644(id) ON DELETE RESTRICT,
  owner_id uuid NOT NULL,
  viewed_at timestamptz NOT NULL DEFAULT clock_timestamp()
);
CREATE TABLE IF NOT EXISTS private.web_bank_late_funds_644 (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  business_id uuid NOT NULL,
  order_id uuid NOT NULL,
  offer_id uuid NOT NULL,
  owner_id uuid NOT NULL,
  request_id uuid NOT NULL,
  disposition text NOT NULL CHECK (disposition IN ('received','returned')),
  amount_minor bigint NOT NULL CHECK (amount_minor > 0),
  evidence_reference text NOT NULL CHECK (char_length(evidence_reference) BETWEEN 1 AND 128),
  received_id uuid REFERENCES private.web_bank_late_funds_644(id) ON DELETE RESTRICT,
  occurred_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  CHECK ((disposition='received') = (received_id IS NULL)),
  FOREIGN KEY (business_id,order_id,offer_id) REFERENCES public.web_order_bank_offers(business_id,order_id,id) ON DELETE RESTRICT,
  UNIQUE (offer_id,request_id),
  UNIQUE (offer_id,disposition,evidence_reference)
);
CREATE INDEX IF NOT EXISTS web_bank_late_return_644 ON private.web_bank_late_funds_644(received_id);

-- The adapter binds a non-secret, provider-authenticated account identity before dispatch.
-- The durable response reference (Paystack request reference or Stripe Checkout session)
-- is distinct from the durable request/idempotency reference.
CREATE TABLE IF NOT EXISTS private.web_card_provider_bindings_644 (
  attempt_id uuid PRIMARY KEY REFERENCES public.web_order_card_attempts(id) ON DELETE RESTRICT,
  business_id uuid NOT NULL,
  order_id uuid NOT NULL,
  payment_id uuid NOT NULL UNIQUE REFERENCES public.payments(id) ON DELETE RESTRICT,
  gateway text NOT NULL CHECK (gateway IN ('stripe','paystack')),
  intent_reference text NOT NULL,
  account_identity text NOT NULL CHECK (char_length(account_identity) BETWEEN 1 AND 160),
  payment_origin text NOT NULL CHECK (payment_origin IN ('platform','connect','byo')),
  provider_connection_id uuid,
  payout_destination text,
  amount numeric(20,2) NOT NULL CHECK (amount > 0),
  currency text NOT NULL,
  created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  FOREIGN KEY (business_id,order_id,attempt_id) REFERENCES public.web_order_card_attempts(business_id,order_id,id) ON DELETE RESTRICT
);
CREATE TABLE IF NOT EXISTS private.web_card_provider_references_644 (
  attempt_id uuid PRIMARY KEY REFERENCES private.web_card_provider_bindings_644(attempt_id) ON DELETE RESTRICT,
  gateway text NOT NULL CHECK (gateway IN ('stripe','paystack')),
  account_identity text NOT NULL,
  provider_reference text NOT NULL CHECK (char_length(provider_reference) BETWEEN 1 AND 200),
  recorded_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  UNIQUE(gateway,account_identity,provider_reference)
);
CREATE TABLE IF NOT EXISTS private.web_card_terminal_observations_644 (
  attempt_id uuid PRIMARY KEY REFERENCES private.web_card_provider_references_644(attempt_id) ON DELETE RESTRICT,
  evidence_id uuid NOT NULL UNIQUE,
  result text NOT NULL CHECK (result IN ('failed','abandoned','expired')),
  response_digest text NOT NULL CHECK (response_digest ~ '^[0-9a-f]{64}$'),
  observed_at timestamptz NOT NULL,
  recorded_at timestamptz NOT NULL DEFAULT clock_timestamp()
);

DO $tables$
DECLARE name text;
BEGIN
  FOREACH name IN ARRAY ARRAY['web_bank_credentials_644','web_bank_uploads_644','web_bank_proofs_644',
    'web_bank_proof_notifications_644','web_bank_resolutions_644','web_bank_fulfillments_644','web_bank_proof_views_644','web_bank_late_funds_644',
    'web_card_provider_bindings_644','web_card_provider_references_644','web_card_terminal_observations_644']
  LOOP
    EXECUTE format('ALTER TABLE private.%I ENABLE ROW LEVEL SECURITY', name);
    EXECUTE format('REVOKE ALL ON TABLE private.%I FROM PUBLIC,anon,authenticated,service_role', name);
  END LOOP;
END $tables$;

INSERT INTO storage.buckets(id,name,public) VALUES ('web-bank-proof','web-bank-proof',false)
  ON CONFLICT(id) DO NOTHING;
DO $bucket$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM storage.buckets WHERE id='web-bank-proof' AND name='web-bank-proof' AND public IS FALSE) THEN
    RAISE EXCEPTION 'M644 requires a private dedicated proof bucket';
  END IF;
  IF EXISTS (SELECT 1 FROM information_schema.columns WHERE table_schema='storage' AND table_name='buckets' AND column_name='file_size_limit')
      AND EXISTS (SELECT 1 FROM information_schema.columns WHERE table_schema='storage' AND table_name='buckets' AND column_name='allowed_mime_types') THEN
    EXECUTE 'UPDATE storage.buckets SET file_size_limit=10485760, allowed_mime_types=ARRAY[''image/jpeg'',''image/png'',''image/webp'',''image/heic''] WHERE id=''web-bank-proof''';
  END IF;
END $bucket$;
DROP POLICY IF EXISTS "Web bank proof browser isolation" ON storage.objects;
CREATE POLICY "Web bank proof browser isolation" ON storage.objects AS RESTRICTIVE FOR ALL TO anon,authenticated
  USING (bucket_id <> 'web-bank-proof') WITH CHECK (bucket_id <> 'web-bank-proof');
DROP POLICY IF EXISTS "Web bank proof service access" ON storage.objects;
CREATE POLICY "Web bank proof service access" ON storage.objects FOR ALL TO service_role
  USING (bucket_id='web-bank-proof') WITH CHECK (bucket_id='web-bank-proof');

CREATE OR REPLACE FUNCTION private.web_bank_storage_guard_644()
RETURNS trigger LANGUAGE plpgsql SECURITY DEFINER SET search_path='' AS $$
DECLARE v_upload private.web_bank_uploads_644%ROWTYPE;
BEGIN
  IF TG_OP<>'INSERT' AND OLD.bucket_id='web-bank-proof' THEN
    -- Accepted evidence and admitted immutable uploads cannot be overwritten or
    -- deleted. Orphan cleanup requires a subsequent reviewed authority.
    RAISE EXCEPTION 'web_bank_proof_storage_immutable' USING ERRCODE='42501';
  END IF;
  IF TG_OP<>'DELETE' AND NEW.bucket_id='web-bank-proof' THEN
    PERFORM private.web_tender_require_rc_640();
    SELECT * INTO v_upload FROM private.web_bank_uploads_644 WHERE object_path=NEW.name FOR UPDATE;
    IF TG_OP<>'INSERT' OR NOT FOUND OR v_upload.expires_at<=clock_timestamp() OR v_upload.accepted_at IS NOT NULL
      OR EXISTS (SELECT 1 FROM storage.objects o WHERE o.bucket_id='web-bank-proof' AND o.name=NEW.name)
    THEN RAISE EXCEPTION 'web_bank_proof_storage_not_admitted' USING ERRCODE='42501'; END IF;
  END IF;
  IF TG_OP='DELETE' THEN RETURN OLD; END IF;
  RETURN NEW;
END;
$$;
DROP TRIGGER IF EXISTS web_bank_storage_guard_644 ON storage.objects;
CREATE TRIGGER web_bank_storage_guard_644 BEFORE INSERT OR UPDATE OR DELETE ON storage.objects
  FOR EACH ROW EXECUTE FUNCTION private.web_bank_storage_guard_644();

-- Credential input is a SHA-256 digest of a high-entropy server-created receipt
-- credential. A fresh OTP token is consumed independently of the old checkout.
CREATE OR REPLACE FUNCTION private.web_bank_credential_issue_644(p_business uuid,p_order uuid,p_customer uuid,
  p_token uuid,p_digest text,p_recovery boolean)
RETURNS boolean LANGUAGE plpgsql SECURITY DEFINER SET search_path='' AS $$
DECLARE v_token public.web_checkout_tokens%ROWTYPE; v_tender public.web_order_tenders%ROWTYPE;
  v_existing private.web_bank_credentials_644%ROWTYPE; v_now timestamptz;
BEGIN
  PERFORM private.web_tender_require_rc_640();
  IF p_digest IS NULL OR p_digest !~ '^[0-9a-f]{64}$' OR p_recovery IS NULL THEN RETURN false; END IF;
  SELECT * INTO v_token FROM public.web_checkout_tokens WHERE id=p_token AND business_id=p_business FOR UPDATE;
  IF NOT FOUND OR NOT v_token.phone_verified OR v_token.order_id IS NOT NULL THEN RETURN false; END IF;
  PERFORM accounting_private.accounting_business_lock(p_business);
  PERFORM id FROM public.orders WHERE id=p_order AND business_id=p_business AND channel='web' FOR UPDATE;
  IF NOT FOUND THEN RETURN false; END IF;
  SELECT * INTO v_tender FROM public.web_order_tenders WHERE order_id=p_order AND business_id=p_business FOR UPDATE;
  IF NOT FOUND OR v_tender.customer_user_id IS DISTINCT FROM p_customer
     OR v_tender.verified_phone IS DISTINCT FROM v_token.phone_e164 THEN RETURN false; END IF;
  SELECT * INTO v_existing FROM private.web_bank_credentials_644 WHERE token_id=p_token;
  IF FOUND THEN
    RETURN v_existing.digest=p_digest AND v_existing.business_id=p_business AND v_existing.order_id=p_order
      AND v_existing.customer_user_id=p_customer AND v_existing.revoked_at IS NULL;
  END IF;
  v_now:=clock_timestamp();
  IF v_token.expires_at<=v_now THEN RETURN false; END IF;
  IF p_recovery THEN
    IF v_token.used_at IS NOT NULL OR p_token=v_tender.original_token_id THEN RETURN false; END IF;
    UPDATE public.web_checkout_tokens SET used_at=v_now WHERE id=p_token AND used_at IS NULL AND order_id IS NULL;
    IF NOT FOUND THEN RAISE EXCEPTION 'web_bank_recovery_token_race'; END IF;
    UPDATE private.web_bank_credentials_644 SET revoked_at=v_now WHERE order_id=p_order AND revoked_at IS NULL;
  ELSE
    IF p_token IS DISTINCT FROM v_tender.original_token_id OR v_token.used_at IS DISTINCT FROM v_tender.consumed_at
      OR EXISTS (SELECT 1 FROM private.web_bank_credentials_644 WHERE order_id=p_order) THEN RETURN false; END IF;
  END IF;
  INSERT INTO private.web_bank_credentials_644(digest,business_id,order_id,token_id,customer_user_id,issued_at)
    VALUES(p_digest,p_business,p_order,p_token,p_customer,v_now);
  RETURN true;
END;
$$;

CREATE OR REPLACE FUNCTION private.web_bank_credential_valid_644(p_business uuid,p_order uuid,p_customer uuid,p_digest text)
RETURNS boolean LANGUAGE sql STABLE SECURITY DEFINER SET search_path='' AS $$
  SELECT EXISTS (SELECT 1 FROM private.web_bank_credentials_644 c
    WHERE c.digest=p_digest AND c.business_id=p_business AND c.order_id=p_order
      AND c.customer_user_id=p_customer AND c.revoked_at IS NULL);
$$;

CREATE OR REPLACE FUNCTION private.web_bank_receipt_644(p_business uuid,p_order uuid,p_customer uuid,p_digest text,p_offer uuid)
RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path='' AS $$
DECLARE v_offer public.web_order_bank_offers%ROWTYPE;
BEGIN
  IF NOT private.web_bank_credential_valid_644(p_business,p_order,p_customer,p_digest) THEN RETURN NULL; END IF;
  SELECT * INTO v_offer FROM public.web_order_bank_offers WHERE id=p_offer AND business_id=p_business AND order_id=p_order;
  IF NOT FOUND THEN RETURN NULL; END IF;
  RETURN jsonb_build_object('offer_id',v_offer.id,'reference',v_offer.reference_code,'state',v_offer.state,
    'currency',v_offer.currency,'amount_minor',v_offer.expected_amount,'bank_name',v_offer.bank_name,
    'account_number',v_offer.account_number,'account_name',v_offer.account_name,'expires_at',v_offer.expires_at,
    'accepted_proof_id',v_offer.accepted_proof_id);
END;
$$;

-- The locked current-offer check deliberately does not revalidate today's market
-- eligibility. Historical instructions retain their original deadline and ownership.
CREATE OR REPLACE FUNCTION private.web_bank_lock_offer_644(p_business uuid,p_order uuid,p_revision integer,p_offer uuid)
RETURNS public.web_order_bank_offers LANGUAGE plpgsql SECURITY DEFINER SET search_path='' AS $$
DECLARE v_tender public.web_order_tenders%ROWTYPE; v_offer public.web_order_bank_offers%ROWTYPE;
  v_transfer public.pending_transfers%ROWTYPE; v_marker public.order_stock_applications%ROWTYPE;
BEGIN
  v_tender:=private.web_tender_lock_640(p_business,p_order,p_revision);
  IF v_tender.order_id IS NULL OR v_tender.state<>'open' OR v_tender.method<>'bank_transfer'
    OR NOT EXISTS (SELECT 1 FROM public.orders WHERE id=p_order AND status='pending' AND payment_id IS NULL) THEN RETURN NULL; END IF;
  SELECT * INTO v_offer FROM public.web_order_bank_offers WHERE id=p_offer AND business_id=p_business
    AND order_id=p_order AND revision=p_revision AND state='open' FOR UPDATE;
  IF NOT FOUND OR v_offer.expires_at IS DISTINCT FROM v_tender.bank_deadline THEN RETURN NULL; END IF;
  SELECT * INTO v_transfer FROM public.pending_transfers WHERE id=v_offer.transfer_id AND business_id=p_business
    AND order_id=p_order FOR UPDATE;
  IF NOT FOUND OR v_transfer.status<>'pending' OR v_transfer.expected_amount IS DISTINCT FROM v_offer.expected_amount
    OR v_transfer.currency IS DISTINCT FROM v_offer.currency OR v_transfer.reference_code IS DISTINCT FROM v_offer.reference_code
    OR v_transfer.expires_at IS DISTINCT FROM v_offer.expires_at THEN RETURN NULL; END IF;
  PERFORM id FROM public.pending_transfers WHERE order_id=p_order ORDER BY id FOR UPDATE;
  IF EXISTS (SELECT 1 FROM public.pending_transfers WHERE order_id=p_order AND id<>v_transfer.id AND status='pending') THEN RETURN NULL; END IF;
  SELECT * INTO v_marker FROM public.order_stock_applications WHERE order_id=p_order FOR UPDATE;
  IF NOT FOUND OR v_marker.reservation_class<>'bank_transfer' OR v_marker.payment_id IS NOT NULL
    OR v_marker.expires_at IS DISTINCT FROM v_offer.expires_at THEN RETURN NULL; END IF;
  PERFORM id FROM public.payments WHERE order_id=p_order OR metadata->>'order_id'=p_order::text ORDER BY id FOR UPDATE;
  IF EXISTS (SELECT 1 FROM public.web_order_card_attempts WHERE order_id=p_order AND state<>'terminal')
    OR EXISTS (SELECT 1 FROM public.payments WHERE (order_id=p_order OR metadata->>'order_id'=p_order::text)
       AND (status<>'failed' OR finalization_processing_at IS NOT NULL OR finalization_completed_at IS NOT NULL)) THEN RETURN NULL; END IF;
  RETURN v_offer;
END;
$$;

-- Upload quotas are a proposed conservative technical starting point, subject
-- to the compatible app review. Typed reference proof remains available.
CREATE OR REPLACE FUNCTION private.web_bank_upload_admit_644(p_business uuid,p_order uuid,p_revision integer,p_offer uuid,
  p_customer uuid,p_digest text,p_request uuid,p_sender_hash text,p_mime text,p_bytes integer)
RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,extensions AS $$
DECLARE v_offer public.web_order_bank_offers%ROWTYPE; v_upload private.web_bank_uploads_644%ROWTYPE;
  v_id uuid; v_now timestamptz;
BEGIN
  v_offer:=private.web_bank_lock_offer_644(p_business,p_order,p_revision,p_offer);
  IF v_offer.id IS NULL OR v_offer.accepted_proof_id IS NOT NULL OR p_request IS NULL
    OR NOT private.web_bank_credential_valid_644(p_business,p_order,p_customer,p_digest)
    OR p_sender_hash IS NULL OR p_sender_hash !~ '^[0-9a-f]{64}$'
    OR p_mime IS NULL OR p_mime NOT IN ('image/jpeg','image/png','image/webp','image/heic')
    OR p_bytes IS NULL OR p_bytes NOT BETWEEN 1 AND 10485760 THEN RETURN NULL; END IF;
  v_now:=clock_timestamp();
  IF v_now>=v_offer.expires_at THEN RETURN NULL; END IF;
  SELECT * INTO v_upload FROM private.web_bank_uploads_644 WHERE offer_id=p_offer AND request_id=p_request FOR UPDATE;
  IF FOUND THEN
    IF v_upload.customer_user_id IS DISTINCT FROM p_customer OR v_upload.sender_hash IS DISTINCT FROM p_sender_hash
      OR v_upload.mime_type IS DISTINCT FROM p_mime OR v_upload.byte_count IS DISTINCT FROM p_bytes
      OR v_upload.expires_at<=v_now OR v_upload.accepted_at IS NOT NULL THEN RETURN NULL; END IF;
  ELSE
    IF (SELECT count(*) FROM private.web_bank_uploads_644 WHERE order_id=p_order)>=6
      OR (SELECT count(*) FROM private.web_bank_uploads_644 WHERE offer_id=p_offer)>=3
      OR (SELECT count(*) FROM private.web_bank_uploads_644 WHERE business_id=p_business AND created_at>v_now-interval '1 hour')>=200
      OR (SELECT count(*) FROM private.web_bank_uploads_644 WHERE business_id=p_business AND customer_user_id=p_customer AND created_at>v_now-interval '1 hour')>=6
      OR (SELECT count(*) FROM private.web_bank_uploads_644 WHERE business_id=p_business AND sender_hash=p_sender_hash AND created_at>v_now-interval '1 hour')>=20 THEN RETURN NULL; END IF;
    v_id:=pg_catalog.gen_random_uuid();
    INSERT INTO private.web_bank_uploads_644(id,request_id,business_id,order_id,offer_id,customer_user_id,sender_hash,
      object_path,mime_type,byte_count,created_at,expires_at)
      VALUES(v_id,p_request,p_business,p_order,p_offer,p_customer,p_sender_hash,
        p_business::text||'/'||p_order::text||'/'||p_offer::text||'/'||v_id::text,
        p_mime,p_bytes,v_now,least(v_now+interval '15 minutes',v_offer.expires_at))
      RETURNING * INTO v_upload;
  END IF;
  RETURN jsonb_build_object('upload_id',v_upload.id,'path',v_upload.object_path,'expires_at',v_upload.expires_at);
END;
$$;

-- A leased object can be fetched and validated outside the database transaction.
-- This records no payment, and an in-flight validation never extends the offer.
CREATE OR REPLACE FUNCTION private.web_bank_upload_lease_644(p_business uuid,p_order uuid,p_revision integer,p_offer uuid,
  p_customer uuid,p_digest text,p_upload uuid,p_lease uuid)
RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path='' AS $$
DECLARE v_offer public.web_order_bank_offers%ROWTYPE; v_upload private.web_bank_uploads_644%ROWTYPE; v_now timestamptz;
BEGIN
  v_offer:=private.web_bank_lock_offer_644(p_business,p_order,p_revision,p_offer);
  IF v_offer.id IS NULL OR v_offer.accepted_proof_id IS NOT NULL OR p_lease IS NULL
    OR NOT private.web_bank_credential_valid_644(p_business,p_order,p_customer,p_digest) THEN RETURN NULL; END IF;
  SELECT * INTO v_upload FROM private.web_bank_uploads_644 WHERE id=p_upload AND business_id=p_business
    AND order_id=p_order AND offer_id=p_offer AND customer_user_id=p_customer FOR UPDATE;
  IF NOT FOUND OR v_upload.accepted_at IS NOT NULL THEN RETURN NULL; END IF;
  v_now:=clock_timestamp();
  IF v_now>=v_upload.expires_at OR v_now>=v_offer.expires_at THEN RETURN NULL; END IF;
  IF v_upload.validation_until>v_now AND v_upload.validation_lease IS DISTINCT FROM p_lease THEN RETURN NULL; END IF;
  IF NOT EXISTS (SELECT 1 FROM storage.objects WHERE bucket_id='web-bank-proof' AND name=v_upload.object_path) THEN RETURN NULL; END IF;
  IF v_upload.validation_lease IS DISTINCT FROM p_lease OR v_upload.validation_until<=v_now THEN
    UPDATE private.web_bank_uploads_644 SET validation_lease=p_lease,validation_until=least(v_now+interval '5 minutes',v_upload.expires_at)
      WHERE id=p_upload RETURNING * INTO v_upload;
  END IF;
  RETURN jsonb_build_object('path',v_upload.object_path,'expires_at',v_upload.validation_until);
END;
$$;

CREATE OR REPLACE FUNCTION private.web_bank_proof_accept_644(p_business uuid,p_order uuid,p_revision integer,p_offer uuid,
  p_customer uuid,p_digest text,p_request uuid,p_reference text,p_upload uuid,p_lease uuid,p_object uuid,p_version text,
  p_content_digest text,p_actual_mime text,p_actual_bytes integer)
RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path='' AS $$
DECLARE v_tender public.web_order_tenders%ROWTYPE; v_offer public.web_order_bank_offers%ROWTYPE;
  v_proof private.web_bank_proofs_644%ROWTYPE; v_upload private.web_bank_uploads_644%ROWTYPE;
  v_object jsonb; v_now timestamptz; v_reference text;
BEGIN
  PERFORM private.web_tender_require_rc_640();
  IF p_request IS NULL THEN RETURN NULL; END IF;
  PERFORM accounting_private.accounting_business_lock(p_business);
  PERFORM id FROM public.orders WHERE id=p_order AND business_id=p_business AND channel='web' FOR UPDATE;
  IF NOT FOUND THEN RETURN NULL; END IF;
  SELECT * INTO v_tender FROM public.web_order_tenders WHERE order_id=p_order AND business_id=p_business FOR UPDATE;
  IF NOT FOUND OR NOT private.web_bank_credential_valid_644(p_business,p_order,p_customer,p_digest) THEN RETURN NULL; END IF;
  SELECT * INTO v_offer FROM public.web_order_bank_offers WHERE id=p_offer AND order_id=p_order AND business_id=p_business
    AND revision=p_revision FOR UPDATE;
  IF NOT FOUND THEN RETURN NULL; END IF;
  v_reference:=NULLIF(btrim(p_reference),'');
  IF v_offer.accepted_proof_id IS NOT NULL THEN
    SELECT * INTO STRICT v_proof FROM private.web_bank_proofs_644 WHERE id=v_offer.accepted_proof_id;
    IF v_proof.customer_user_id IS DISTINCT FROM p_customer OR v_proof.request_id IS DISTINCT FROM p_request
      OR v_proof.typed_reference IS DISTINCT FROM v_reference OR v_proof.upload_id IS DISTINCT FROM p_upload
      OR v_proof.object_id IS DISTINCT FROM p_object OR v_proof.object_version IS DISTINCT FROM p_version
      OR v_proof.content_digest IS DISTINCT FROM p_content_digest THEN RETURN NULL; END IF;
    IF p_upload IS NOT NULL AND NOT EXISTS (SELECT 1 FROM private.web_bank_uploads_644 u WHERE u.id=p_upload
      AND u.mime_type=p_actual_mime AND u.byte_count=p_actual_bytes AND u.validation_lease=p_lease) THEN RETURN NULL; END IF;
    IF p_upload IS NULL AND (p_lease IS NOT NULL OR p_actual_mime IS NOT NULL OR p_actual_bytes IS NOT NULL) THEN RETURN NULL; END IF;
    RETURN jsonb_build_object('proof_id',v_proof.id,'accepted_at',v_proof.accepted_at);
  END IF;
  v_offer:=private.web_bank_lock_offer_644(p_business,p_order,p_revision,p_offer);
  IF v_offer.id IS NULL THEN RETURN NULL; END IF;
  IF v_reference IS NOT NULL THEN
    IF char_length(v_reference)>128 OR v_reference ~ '[[:cntrl:]]' OR p_upload IS NOT NULL OR p_lease IS NOT NULL
      OR p_object IS NOT NULL OR p_version IS NOT NULL OR p_content_digest IS NOT NULL
      OR p_actual_mime IS NOT NULL OR p_actual_bytes IS NOT NULL THEN RETURN NULL; END IF;
  ELSE
    IF p_upload IS NULL OR p_lease IS NULL OR p_object IS NULL OR p_version IS NULL OR char_length(p_version) NOT BETWEEN 1 AND 128
      OR p_content_digest IS NULL OR p_content_digest !~ '^[0-9a-f]{64}$' THEN RETURN NULL; END IF;
    SELECT * INTO v_upload FROM private.web_bank_uploads_644 WHERE id=p_upload AND business_id=p_business
      AND order_id=p_order AND offer_id=p_offer AND customer_user_id=p_customer FOR UPDATE;
    IF NOT FOUND OR v_upload.accepted_at IS NOT NULL OR v_upload.validation_lease IS DISTINCT FROM p_lease
      OR v_upload.mime_type IS DISTINCT FROM p_actual_mime OR v_upload.byte_count IS DISTINCT FROM p_actual_bytes THEN RETURN NULL; END IF;
    -- Supabase's actual object metadata/version, plus trusted decoder-verified
    -- content digest, are mandatory. A replay stub lacking these fields fails closed.
    SELECT to_jsonb(o) INTO v_object FROM storage.objects o WHERE o.id=p_object AND o.bucket_id='web-bank-proof'
      AND o.name=v_upload.object_path FOR SHARE;
    IF NOT FOUND OR v_object->>'version' IS DISTINCT FROM p_version OR
      v_object->'metadata'->>'size' IS DISTINCT FROM p_actual_bytes::text OR
      v_object->'metadata'->>'mimetype' IS DISTINCT FROM p_actual_mime THEN RETURN NULL; END IF;
  END IF;
  v_now:=clock_timestamp();
  IF v_now>=v_offer.expires_at OR (p_upload IS NOT NULL AND
      (v_upload.expires_at<=v_now OR v_upload.validation_until<=v_now)) THEN RETURN NULL; END IF;
  IF EXISTS (SELECT 1 FROM public.pending_transfers WHERE id=v_offer.transfer_id
    AND (proof_submitted_at IS NOT NULL OR proof_protected IS TRUE OR proof_image_url IS NOT NULL OR proof_text IS NOT NULL)) THEN RETURN NULL; END IF;
  INSERT INTO private.web_bank_proofs_644(business_id,order_id,offer_id,customer_user_id,request_id,
    typed_reference,upload_id,object_id,object_version,content_digest,accepted_at)
    VALUES(p_business,p_order,p_offer,p_customer,p_request,v_reference,p_upload,p_object,p_version,p_content_digest,v_now)
    RETURNING * INTO v_proof;
  UPDATE public.web_order_bank_offers SET accepted_proof_id=v_proof.id WHERE id=p_offer AND accepted_proof_id IS NULL;
  IF NOT FOUND THEN RAISE EXCEPTION 'web_bank_proof_offer_race'; END IF;
  IF p_upload IS NOT NULL THEN
    UPDATE private.web_bank_uploads_644 SET accepted_at=v_now WHERE id=p_upload AND accepted_at IS NULL;
    IF NOT FOUND THEN RAISE EXCEPTION 'web_bank_proof_upload_race'; END IF;
  END IF;
  INSERT INTO private.web_tender_write_marks_640 VALUES(txid_current(),p_order,'proof');
  UPDATE public.pending_transfers SET proof_submitted_at=v_now,proof_protected=true
    WHERE id=v_offer.transfer_id AND status='pending' AND proof_submitted_at IS NULL;
  IF NOT FOUND THEN RAISE EXCEPTION 'web_bank_proof_transfer_race'; END IF;
  INSERT INTO private.web_bank_proof_notifications_644(proof_id,created_at) VALUES(v_proof.id,v_now);
  DELETE FROM private.web_tender_write_marks_640 WHERE txid=txid_current() AND order_id=p_order AND purpose='proof';
  RETURN jsonb_build_object('proof_id',v_proof.id,'accepted_at',v_proof.accepted_at);
END;
$$;

-- Only the current actual business owner can resolve a timely proof. The future
-- app authenticates that actor and must not expose this private function directly.
CREATE OR REPLACE FUNCTION private.web_bank_resolve_644(p_business uuid,p_order uuid,p_revision integer,p_offer uuid,
  p_proof uuid,p_owner uuid,p_request uuid,p_action text,p_approve boolean,p_reason text)
RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path='' AS $$
DECLARE v_tender public.web_order_tenders%ROWTYPE; v_offer public.web_order_bank_offers%ROWTYPE;
  v_proof private.web_bank_proofs_644%ROWTYPE; v_resolution private.web_bank_resolutions_644%ROWTYPE;
  v_owner uuid; v_result jsonb; v_payment uuid; v_now timestamptz; v_purpose text; v_reason text;
BEGIN
  PERFORM private.web_tender_require_rc_640();
  IF p_request IS NULL OR p_owner IS NULL OR p_action IS NULL OR p_action NOT IN ('confirm','reject') THEN RETURN NULL; END IF;
  v_reason:=NULLIF(btrim(p_reason),'');
  IF (p_action='confirm' AND (p_approve IS NULL OR v_reason IS NOT NULL)) OR
    (p_action='reject' AND (p_approve IS NOT NULL OR v_reason IS NULL OR char_length(v_reason)>256 OR v_reason ~ '[[:cntrl:]]')) THEN RETURN NULL; END IF;
  PERFORM accounting_private.accounting_business_lock(p_business);
  SELECT owner_id INTO v_owner FROM public.businesses WHERE id=p_business FOR SHARE;
  IF NOT FOUND OR v_owner IS DISTINCT FROM p_owner THEN RETURN NULL; END IF;
  PERFORM id FROM public.orders WHERE id=p_order AND business_id=p_business AND channel='web' FOR UPDATE;
  IF NOT FOUND THEN RETURN NULL; END IF;
  SELECT * INTO v_tender FROM public.web_order_tenders WHERE order_id=p_order AND business_id=p_business FOR UPDATE;
  IF NOT FOUND THEN RETURN NULL; END IF;
  SELECT * INTO v_offer FROM public.web_order_bank_offers WHERE id=p_offer AND order_id=p_order AND business_id=p_business
    AND revision=p_revision AND accepted_proof_id=p_proof FOR UPDATE;
  IF NOT FOUND THEN RETURN NULL; END IF;
  SELECT * INTO v_proof FROM private.web_bank_proofs_644 WHERE id=p_proof AND business_id=p_business
    AND order_id=p_order AND offer_id=p_offer;
  IF NOT FOUND OR v_proof.accepted_at>=v_offer.expires_at THEN RETURN NULL; END IF;
  SELECT * INTO v_resolution FROM private.web_bank_resolutions_644 WHERE proof_id=p_proof;
  IF FOUND THEN
    IF v_resolution.owner_id IS DISTINCT FROM p_owner OR v_resolution.request_id IS DISTINCT FROM p_request
      OR v_resolution.action IS DISTINCT FROM p_action OR v_resolution.approved IS DISTINCT FROM p_approve
      OR v_resolution.rejection_reason IS DISTINCT FROM v_reason THEN RETURN NULL; END IF;
    RETURN jsonb_build_object('resolution',v_resolution.action,'proof_id',p_proof,'payment_id',v_resolution.payment_id,
      'approved',v_resolution.approved,'resolved_at',v_resolution.resolved_at);
  END IF;
  v_offer:=private.web_bank_lock_offer_644(p_business,p_order,p_revision,p_offer);
  IF v_offer.id IS NULL OR NOT EXISTS (SELECT 1 FROM public.pending_transfers WHERE id=v_offer.transfer_id AND
    proof_protected IS TRUE AND proof_submitted_at=v_proof.accepted_at) THEN RETURN NULL; END IF;
  v_now:=clock_timestamp();
  v_purpose:=CASE WHEN p_action='confirm' THEN 'bank_winner' ELSE 'merchant_reject' END;
  INSERT INTO private.web_tender_write_marks_640 VALUES(txid_current(),p_order,v_purpose);
  IF p_action='confirm' THEN
    v_result:=public.confirm_order_transfer_atomic(v_offer.transfer_id,p_order,p_business,p_owner,p_approve);
    IF (v_result->>'confirmed')::boolean IS DISTINCT FROM TRUE THEN
      RAISE EXCEPTION 'web_bank_canonical_confirm_refused:%',v_result->>'reason';
    END IF;
    v_payment:=(v_result->>'payment_id')::uuid;
    UPDATE public.web_order_tenders SET state='bank_paid',winner_payment_id=v_payment
      WHERE order_id=p_order AND state='open' AND method='bank_transfer' AND winner_payment_id IS NULL;
    IF NOT FOUND THEN RAISE EXCEPTION 'web_bank_tender_winner_race'; END IF;
    UPDATE public.orders SET payment_id=v_payment WHERE id=p_order AND payment_id IS NULL;
    IF NOT FOUND THEN RAISE EXCEPTION 'web_bank_order_winner_race'; END IF;
  ELSE
    v_result:=public.reject_order_transfer_atomic(v_offer.transfer_id,p_order,p_business,v_reason);
    IF (v_result->>'rejected')::boolean IS DISTINCT FROM TRUE THEN
      RAISE EXCEPTION 'web_bank_canonical_reject_refused:%',v_result->>'reason';
    END IF;
    UPDATE public.web_order_tenders SET state='cancelled' WHERE order_id=p_order AND state='open' AND winner_payment_id IS NULL;
    IF NOT FOUND THEN RAISE EXCEPTION 'web_bank_tender_reject_race'; END IF;
  END IF;
  UPDATE public.web_order_bank_offers SET state=CASE WHEN p_action='confirm' THEN 'confirmed' ELSE 'rejected' END,
    closed_at=v_now WHERE id=p_offer AND state='open' AND accepted_proof_id=p_proof;
  IF NOT FOUND THEN RAISE EXCEPTION 'web_bank_offer_resolution_race'; END IF;
  INSERT INTO private.web_bank_resolutions_644(proof_id,business_id,order_id,offer_id,owner_id,request_id,
    action,approved,rejection_reason,payment_id,resolved_at)
    VALUES(p_proof,p_business,p_order,p_offer,p_owner,p_request,p_action,p_approve,v_reason,v_payment,v_now);
  DELETE FROM private.web_tender_write_marks_640 WHERE txid=txid_current() AND order_id=p_order AND purpose=v_purpose;
  RETURN jsonb_build_object('resolution',p_action,'proof_id',p_proof,'payment_id',v_payment,
    'approved',p_approve,'resolved_at',v_now);
END;
$$;

CREATE OR REPLACE FUNCTION private.web_bank_proof_view_644(p_business uuid,p_order uuid,p_offer uuid,p_proof uuid,p_owner uuid)
RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path='' AS $$
DECLARE v_proof private.web_bank_proofs_644%ROWTYPE; v_upload private.web_bank_uploads_644%ROWTYPE;
BEGIN
  PERFORM private.web_tender_require_rc_640();
  PERFORM id FROM public.businesses WHERE id=p_business AND owner_id=p_owner FOR SHARE;
  IF NOT FOUND THEN RETURN NULL; END IF;
  SELECT * INTO v_proof FROM private.web_bank_proofs_644 WHERE id=p_proof AND business_id=p_business
    AND order_id=p_order AND offer_id=p_offer;
  IF NOT FOUND THEN RETURN NULL; END IF;
  IF v_proof.upload_id IS NOT NULL THEN
    SELECT * INTO STRICT v_upload FROM private.web_bank_uploads_644 WHERE id=v_proof.upload_id;
  END IF;
  INSERT INTO private.web_bank_proof_views_644(proof_id,owner_id) VALUES(p_proof,p_owner);
  RETURN jsonb_build_object('proof_id',v_proof.id,'accepted_at',v_proof.accepted_at,'reference',v_proof.typed_reference,
    'path',v_upload.object_path,'object_id',v_proof.object_id,'version',v_proof.object_version,'mime_type',v_upload.mime_type,
    'bytes',v_upload.byte_count,'content_digest',v_proof.content_digest);
END;
$$;

-- Record externally verified money that arrived on a closed offer, without
-- creating any provider payment, refund, fee, stock or payout mutation.
CREATE OR REPLACE FUNCTION private.web_bank_late_disposition_644(p_business uuid,p_order uuid,p_offer uuid,p_owner uuid,
  p_request uuid,p_disposition text,p_amount bigint,p_reference text,p_received uuid)
RETURNS uuid LANGUAGE plpgsql SECURITY DEFINER SET search_path='' AS $$
DECLARE v_existing private.web_bank_late_funds_644%ROWTYPE; v_received private.web_bank_late_funds_644%ROWTYPE;
  v_ref text; v_id uuid;
BEGIN
  PERFORM private.web_tender_require_rc_640();
  v_ref:=NULLIF(btrim(p_reference),'');
  IF p_request IS NULL OR p_disposition IS NULL OR p_disposition NOT IN ('received','returned') OR
    p_amount IS NULL OR p_amount<=0 OR v_ref IS NULL OR char_length(v_ref)>128 OR v_ref ~ '[[:cntrl:]]' OR
    ((p_disposition='received') IS DISTINCT FROM (p_received IS NULL)) THEN RETURN NULL; END IF;
  PERFORM accounting_private.accounting_business_lock(p_business);
  PERFORM id FROM public.businesses WHERE id=p_business AND owner_id=p_owner FOR SHARE;
  IF NOT FOUND THEN RETURN NULL; END IF;
  PERFORM id FROM public.orders WHERE id=p_order AND business_id=p_business AND channel='web' FOR UPDATE;
  IF NOT FOUND THEN RETURN NULL; END IF;
  PERFORM order_id FROM public.web_order_tenders WHERE order_id=p_order AND business_id=p_business FOR UPDATE;
  PERFORM id FROM public.web_order_bank_offers WHERE id=p_offer AND business_id=p_business AND order_id=p_order
    AND state IN ('switched','cancelled','expired','rejected') FOR UPDATE;
  IF NOT FOUND THEN RETURN NULL; END IF;
  SELECT * INTO v_existing FROM private.web_bank_late_funds_644 WHERE offer_id=p_offer AND request_id=p_request;
  IF FOUND THEN
    IF v_existing.owner_id=p_owner AND v_existing.disposition=p_disposition AND v_existing.amount_minor=p_amount
      AND v_existing.evidence_reference=v_ref AND v_existing.received_id IS NOT DISTINCT FROM p_received THEN RETURN v_existing.id; END IF;
    RETURN NULL;
  END IF;
  IF p_received IS NOT NULL THEN
    SELECT * INTO v_received FROM private.web_bank_late_funds_644 WHERE id=p_received AND business_id=p_business
      AND order_id=p_order AND offer_id=p_offer AND disposition='received' FOR UPDATE;
    IF NOT FOUND OR p_amount>v_received.amount_minor-(SELECT COALESCE(sum(amount_minor),0)
      FROM private.web_bank_late_funds_644 WHERE received_id=p_received) THEN RETURN NULL; END IF;
  END IF;
  INSERT INTO private.web_bank_late_funds_644(business_id,order_id,offer_id,owner_id,request_id,disposition,
    amount_minor,evidence_reference,received_id)
    VALUES(p_business,p_order,p_offer,p_owner,p_request,p_disposition,p_amount,v_ref,p_received)
    ON CONFLICT (offer_id,disposition,evidence_reference) DO NOTHING RETURNING id INTO v_id;
  RETURN v_id;
END;
$$;

CREATE OR REPLACE FUNCTION private.web_card_bind_account_644(p_business uuid,p_order uuid,p_revision integer,p_attempt uuid,
  p_payment uuid,p_account text,p_origin text,p_connection uuid,p_destination text)
RETURNS boolean LANGUAGE plpgsql SECURITY DEFINER SET search_path='' AS $$
DECLARE v_tender public.web_order_tenders%ROWTYPE; v_attempt public.web_order_card_attempts%ROWTYPE;
  v_payment public.payments%ROWTYPE; v_binding private.web_card_provider_bindings_644%ROWTYPE;
  v_credential public.business_payment_credentials%ROWTYPE;
BEGIN
  v_tender:=private.web_tender_lock_640(p_business,p_order,p_revision);
  IF v_tender.order_id IS NULL OR v_tender.state<>'open' OR v_tender.method<>'card' OR
    p_account IS NULL OR char_length(p_account) NOT BETWEEN 1 AND 160 OR p_account ~ '[[:cntrl:]]' OR
    p_origin IS NULL OR p_origin NOT IN ('platform','connect','byo') THEN RETURN false; END IF;
  SELECT * INTO v_attempt FROM public.web_order_card_attempts WHERE id=p_attempt AND order_id=p_order AND revision=p_revision
    AND payment_id=p_payment FOR UPDATE;
  IF NOT FOUND OR v_attempt.state<>'pre_dispatch' THEN RETURN false; END IF;
  PERFORM id FROM public.pending_transfers WHERE order_id=p_order ORDER BY id FOR UPDATE;
  PERFORM id FROM public.order_stock_applications WHERE order_id=p_order FOR UPDATE;
  SELECT * INTO v_payment FROM public.payments WHERE id=p_payment FOR UPDATE;
  IF NOT FOUND OR v_payment.gateway_reference IS DISTINCT FROM v_attempt.intent_reference
    OR v_payment.status<>'pending' OR v_payment.provider_init_state IS DISTINCT FROM 'pre_dispatch'
    OR v_payment.finalization_processing_at IS NOT NULL OR v_payment.finalization_completed_at IS NOT NULL
    OR v_payment.metadata->>'payment_origin' IS DISTINCT FROM p_origin
    OR v_payment.metadata->>'provider_connection_id' IS DISTINCT FROM p_connection::text
    OR v_payment.metadata->>'provider_account_id' IS DISTINCT FROM p_destination THEN RETURN false; END IF;
  IF p_connection IS NOT NULL THEN
    SELECT * INTO v_credential FROM public.business_payment_credentials
      WHERE id=p_connection AND business_id=p_business AND gateway=v_attempt.gateway AND is_active IS TRUE AND verified_at IS NOT NULL FOR SHARE;
    IF NOT FOUND THEN RETURN false; END IF;
  ELSIF p_origin IN ('connect','byo') THEN RETURN false;
  END IF;
  IF p_origin='connect' AND (v_credential.connect_account_id IS DISTINCT FROM p_account
    OR v_credential.platform_subaccount_code IS NOT NULL
    OR v_payment.metadata->>'connect_account_id' IS DISTINCT FROM p_account) THEN RETURN false; END IF;
  IF p_origin='byo' AND (v_credential.platform_subaccount_code IS NULL OR v_credential.secret_key IS NULL) THEN RETURN false; END IF;
  IF p_origin='platform' THEN
    IF v_payment.metadata->>'connect_account_id' IS NOT NULL THEN RETURN false; END IF;
    IF p_connection IS NOT NULL THEN
      -- The existing routing classifier prioritizes a platform subaccount with
      -- no own key, including legacy credential rows bearing a connect locator.
      IF v_attempt.gateway<>'paystack' OR v_credential.secret_key IS NOT NULL
        OR v_credential.platform_subaccount_code IS NULL
        OR v_credential.platform_subaccount_code IS DISTINCT FROM p_destination THEN RETURN false; END IF;
    ELSIF p_destination IS NOT NULL AND NOT (
      EXISTS (SELECT 1 FROM public.business_payment_credentials c WHERE c.business_id=p_business
        AND c.gateway=v_attempt.gateway AND c.is_active IS TRUE AND c.verified_at IS NOT NULL
        AND c.secret_key IS NULL AND c.platform_subaccount_code=p_destination AND v_attempt.gateway='paystack')
      OR EXISTS (SELECT 1 FROM public.payout_accounts a JOIN public.businesses b ON b.id=a.business_id
        WHERE a.business_id=p_business AND a.is_active IS TRUE AND b.payout_mode='direct_split'
          AND COALESCE(a.gateway,'paystack')=v_attempt.gateway
          AND ((v_attempt.gateway='paystack' AND a.subaccount_code=p_destination)
            OR (v_attempt.gateway='stripe' AND a.stripe_account_id=p_destination)))
    ) THEN RETURN false; END IF;
    IF p_connection IS NULL AND p_destination IS NULL AND (
      EXISTS (SELECT 1 FROM public.business_payment_credentials c WHERE c.business_id=p_business
        AND c.gateway=v_attempt.gateway AND c.is_active IS TRUE AND c.verified_at IS NOT NULL)
      OR EXISTS (SELECT 1 FROM public.payout_accounts a JOIN public.businesses b ON b.id=a.business_id
        WHERE a.business_id=p_business AND a.is_active IS TRUE AND b.payout_mode='direct_split'
          AND COALESCE(a.gateway,'paystack')=v_attempt.gateway
          AND ((v_attempt.gateway='paystack' AND a.subaccount_code IS NOT NULL)
            OR (v_attempt.gateway='stripe' AND a.stripe_account_id IS NOT NULL)))
    ) THEN RETURN false; END IF;
    IF v_payment.metadata->>'provider_split'='paystack_subaccount' AND
      (v_attempt.gateway<>'paystack' OR p_destination IS NULL) THEN RETURN false; END IF;
  END IF;
  SELECT * INTO v_binding FROM private.web_card_provider_bindings_644 WHERE attempt_id=p_attempt;
  IF FOUND THEN
    RETURN v_binding.payment_id=p_payment AND v_binding.account_identity=p_account AND v_binding.payment_origin=p_origin
      AND v_binding.provider_connection_id IS NOT DISTINCT FROM p_connection
      AND v_binding.payout_destination IS NOT DISTINCT FROM p_destination;
  END IF;
  INSERT INTO private.web_card_provider_bindings_644(attempt_id,business_id,order_id,payment_id,gateway,intent_reference,
    account_identity,payment_origin,provider_connection_id,payout_destination,amount,currency)
    VALUES(p_attempt,p_business,p_order,p_payment,v_attempt.gateway,v_attempt.intent_reference,p_account,p_origin,
      p_connection,p_destination,v_attempt.amount,v_attempt.currency);
  RETURN true;
END;
$$;

-- Reference must come from a provider-authenticated response associated with the
-- original durable intent. A timeout or ambiguous response cannot produce this
-- binding. Store the exact identity independently of mutable payment metadata.
CREATE OR REPLACE FUNCTION private.web_card_bind_reference_644(p_business uuid,p_order uuid,p_revision integer,p_attempt uuid,
  p_payment uuid,p_gateway text,p_account text,p_intent text,p_reference text)
RETURNS boolean LANGUAGE plpgsql SECURITY DEFINER SET search_path='' AS $$
DECLARE v_tender public.web_order_tenders%ROWTYPE; v_attempt public.web_order_card_attempts%ROWTYPE;
  v_binding private.web_card_provider_bindings_644%ROWTYPE; v_reference private.web_card_provider_references_644%ROWTYPE;
  v_payment public.payments%ROWTYPE;
BEGIN
  v_tender:=private.web_tender_lock_640(p_business,p_order,p_revision);
  IF v_tender.order_id IS NULL OR v_tender.state<>'open' OR v_tender.method<>'card' THEN RETURN false; END IF;
  SELECT * INTO v_attempt FROM public.web_order_card_attempts WHERE id=p_attempt AND order_id=p_order AND revision=p_revision
    AND payment_id=p_payment FOR UPDATE;
  IF NOT FOUND OR v_attempt.state<>'dispatched' THEN RETURN false; END IF;
  PERFORM id FROM public.pending_transfers WHERE order_id=p_order ORDER BY id FOR UPDATE;
  PERFORM id FROM public.order_stock_applications WHERE order_id=p_order FOR UPDATE;
  SELECT * INTO v_payment FROM public.payments WHERE id=p_payment FOR UPDATE;
  IF NOT FOUND OR v_payment.status NOT IN ('pending','failed') OR v_payment.finalization_processing_at IS NOT NULL
    OR v_payment.finalization_completed_at IS NOT NULL THEN RETURN false; END IF;
  SELECT * INTO v_binding FROM private.web_card_provider_bindings_644 WHERE attempt_id=p_attempt;
  IF NOT FOUND OR v_binding.payment_id IS DISTINCT FROM p_payment OR v_binding.gateway IS DISTINCT FROM p_gateway
    OR v_binding.account_identity IS DISTINCT FROM p_account OR v_binding.intent_reference IS DISTINCT FROM p_intent
    OR p_reference IS NULL OR char_length(p_reference) NOT BETWEEN 1 AND 200
    OR (p_gateway='paystack' AND p_reference IS DISTINCT FROM p_intent)
    OR (p_gateway='stripe' AND p_reference !~ '^cs_[A-Za-z0-9_]+$') THEN RETURN false; END IF;
  SELECT * INTO v_reference FROM private.web_card_provider_references_644 WHERE attempt_id=p_attempt;
  IF FOUND THEN RETURN v_reference.provider_reference=p_reference; END IF;
  IF v_payment.gateway_reference IS DISTINCT FROM p_intent AND v_payment.gateway_reference IS DISTINCT FROM p_reference THEN RETURN false; END IF;
  INSERT INTO private.web_card_provider_references_644(attempt_id,gateway,account_identity,provider_reference)
    VALUES(p_attempt,p_gateway,p_account,p_reference) ON CONFLICT(gateway,account_identity,provider_reference) DO NOTHING;
  IF NOT FOUND THEN RETURN false; END IF;
  -- The verified reference can replace the local request reference once, while
  -- the original intent remains immutable in the attempt and binding records.
  INSERT INTO private.web_tender_write_marks_640 VALUES(txid_current(),p_order,'card_payment');
  UPDATE public.payments SET gateway_reference=p_reference WHERE id=p_payment;
  IF NOT FOUND THEN RAISE EXCEPTION 'web_card_provider_reference_race'; END IF;
  DELETE FROM private.web_tender_write_marks_640 WHERE txid=txid_current() AND order_id=p_order AND purpose='card_payment';
  RETURN true;
END;
$$;

-- ONLY a future trusted provider adapter may call this owner-only observation
-- authority, after authenticated account/reference/amount/currency verification.
-- The database does not infer provider truth from a label or a browser claim.
CREATE OR REPLACE FUNCTION private.web_card_terminal_observe_644(p_business uuid,p_order uuid,p_revision integer,p_attempt uuid,
  p_payment uuid,p_gateway text,p_account text,p_intent text,p_reference text,p_amount numeric,p_currency text,
  p_evidence uuid,p_result text,p_observed timestamptz,p_response_digest text)
RETURNS boolean LANGUAGE plpgsql SECURITY DEFINER SET search_path='' AS $$
DECLARE v_tender public.web_order_tenders%ROWTYPE; v_attempt public.web_order_card_attempts%ROWTYPE;
  v_binding private.web_card_provider_bindings_644%ROWTYPE; v_reference private.web_card_provider_references_644%ROWTYPE;
  v_payment public.payments%ROWTYPE; v_existing private.web_card_terminal_observations_644%ROWTYPE;
BEGIN
  v_tender:=private.web_tender_lock_640(p_business,p_order,p_revision);
  IF v_tender.order_id IS NULL OR v_tender.method<>'card' OR p_evidence IS NULL OR p_observed IS NULL
    OR p_response_digest IS NULL OR p_response_digest !~ '^[0-9a-f]{64}$'
    OR p_result IS NULL OR NOT ((p_gateway='paystack' AND p_result IN ('failed','abandoned')) OR
      (p_gateway='stripe' AND p_result='expired')) THEN RETURN false; END IF;
  SELECT * INTO v_attempt FROM public.web_order_card_attempts WHERE id=p_attempt AND order_id=p_order AND revision=p_revision
    AND payment_id=p_payment FOR UPDATE;
  IF NOT FOUND OR v_attempt.state NOT IN ('dispatched','terminal') OR p_observed<v_attempt.dispatched_at
    OR p_observed>clock_timestamp() THEN RETURN false; END IF;
  PERFORM id FROM public.pending_transfers WHERE order_id=p_order ORDER BY id FOR UPDATE;
  PERFORM id FROM public.order_stock_applications WHERE order_id=p_order FOR UPDATE;
  SELECT * INTO v_payment FROM public.payments WHERE id=p_payment FOR UPDATE;
  IF NOT FOUND OR v_payment.status NOT IN ('pending','failed') OR v_payment.finalization_processing_at IS NOT NULL
    OR v_payment.finalization_completed_at IS NOT NULL OR v_payment.tax_allocation IS NOT NULL THEN RETURN false; END IF;
  SELECT * INTO v_binding FROM private.web_card_provider_bindings_644 WHERE attempt_id=p_attempt;
  SELECT * INTO v_reference FROM private.web_card_provider_references_644 WHERE attempt_id=p_attempt;
  IF v_binding.attempt_id IS NULL OR v_reference.attempt_id IS NULL OR v_binding.gateway IS DISTINCT FROM p_gateway
    OR v_binding.account_identity IS DISTINCT FROM p_account OR v_binding.intent_reference IS DISTINCT FROM p_intent
    OR v_binding.amount IS DISTINCT FROM p_amount OR v_binding.currency IS DISTINCT FROM p_currency
    OR v_reference.provider_reference IS DISTINCT FROM p_reference OR v_payment.gateway_reference IS DISTINCT FROM p_reference THEN RETURN false; END IF;
  SELECT * INTO v_existing FROM private.web_card_terminal_observations_644 WHERE attempt_id=p_attempt;
  IF FOUND THEN
    RETURN v_attempt.state='terminal' AND v_existing.evidence_id=p_evidence AND v_existing.result=p_result
      AND v_existing.response_digest=p_response_digest AND v_existing.observed_at=p_observed;
  END IF;
  IF v_attempt.state<>'dispatched' OR v_tender.state<>'open' THEN RETURN false; END IF;
  INSERT INTO private.web_card_terminal_observations_644(attempt_id,evidence_id,result,response_digest,observed_at)
    VALUES(p_attempt,p_evidence,p_result,p_response_digest,p_observed);
  UPDATE public.payments SET status='failed',gateway_status='provider_terminal_'||p_result WHERE id=p_payment;
  IF NOT FOUND THEN RAISE EXCEPTION 'web_card_terminal_payment_race'; END IF;
  IF NOT private.web_tender_terminal_card_640(p_business,p_order,p_revision,p_attempt) THEN
    RAISE EXCEPTION 'web_card_terminal_authority_refused';
  END IF;
  RETURN true;
END;
$$;

-- Explicit fulfillment follows a payment-only proof resolution. This private
-- entry point preserves the direct payment winner even if the merchant rejects
-- fulfillment and must refund the external bank transfer.
CREATE OR REPLACE FUNCTION private.web_bank_fulfill_644(p_business uuid,p_order uuid,p_offer uuid,p_proof uuid,
  p_owner uuid,p_request uuid,p_action text,p_reason text)
RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path='' AS $$
DECLARE v_tender public.web_order_tenders%ROWTYPE; v_offer public.web_order_bank_offers%ROWTYPE;
  v_order public.orders%ROWTYPE; v_transfer public.pending_transfers%ROWTYPE;
  v_initial private.web_bank_resolutions_644%ROWTYPE; v_final private.web_bank_fulfillments_644%ROWTYPE;
  v_marker public.order_stock_applications%ROWTYPE; v_payment public.payments%ROWTYPE;
  v_refund public.refunds%ROWTYPE; v_result jsonb; v_reserved jsonb; v_refund_id uuid;
  v_reason text; v_purpose text; v_now timestamptz;
BEGIN
  PERFORM private.web_tender_require_rc_640();
  v_reason:=NULLIF(btrim(p_reason),'');
  IF p_owner IS NULL OR p_request IS NULL OR p_action IS NULL OR p_action NOT IN ('approve','reject')
    OR (p_action='approve' AND v_reason IS NOT NULL)
    OR (p_action='reject' AND (v_reason IS NULL OR char_length(v_reason)>256 OR v_reason ~ '[[:cntrl:]]')) THEN RETURN NULL; END IF;
  PERFORM accounting_private.accounting_business_lock(p_business);
  PERFORM id FROM public.businesses WHERE id=p_business AND owner_id=p_owner FOR SHARE;
  IF NOT FOUND THEN RETURN NULL; END IF;
  SELECT * INTO v_order FROM public.orders WHERE id=p_order AND business_id=p_business AND channel='web' FOR UPDATE;
  IF NOT FOUND THEN RETURN NULL; END IF;
  SELECT * INTO v_tender FROM public.web_order_tenders WHERE order_id=p_order AND business_id=p_business
    AND state='bank_paid' AND method='bank_transfer' FOR UPDATE;
  IF NOT FOUND OR v_tender.winner_payment_id IS NULL OR v_order.payment_id IS DISTINCT FROM v_tender.winner_payment_id THEN RETURN NULL; END IF;
  SELECT * INTO v_offer FROM public.web_order_bank_offers WHERE id=p_offer AND business_id=p_business
    AND order_id=p_order AND revision=v_tender.revision AND state='confirmed' AND accepted_proof_id=p_proof FOR UPDATE;
  IF NOT FOUND OR v_offer.expires_at IS DISTINCT FROM v_tender.bank_deadline THEN RETURN NULL; END IF;
  SELECT * INTO v_transfer FROM public.pending_transfers WHERE id=v_offer.transfer_id AND business_id=p_business
    AND order_id=p_order AND status='confirmed' FOR UPDATE;
  IF NOT FOUND OR v_transfer.expires_at IS DISTINCT FROM v_offer.expires_at OR
    v_transfer.reference_code IS DISTINCT FROM v_offer.reference_code OR v_transfer.expected_amount IS DISTINCT FROM v_offer.expected_amount
    OR v_transfer.currency IS DISTINCT FROM v_offer.currency OR v_transfer.proof_protected IS NOT TRUE
    OR NOT EXISTS (SELECT 1 FROM private.web_bank_proofs_644 p WHERE p.id=p_proof AND p.business_id=p_business
      AND p.order_id=p_order AND p.offer_id=p_offer AND p.accepted_at=v_transfer.proof_submitted_at
      AND p.accepted_at<v_offer.expires_at) THEN RETURN NULL; END IF;
  SELECT * INTO v_initial FROM private.web_bank_resolutions_644 WHERE proof_id=p_proof AND business_id=p_business
    AND order_id=p_order AND offer_id=p_offer AND action='confirm' AND approved IS FALSE AND payment_id=v_tender.winner_payment_id;
  IF NOT FOUND THEN RETURN NULL; END IF;
  SELECT * INTO v_final FROM private.web_bank_fulfillments_644 WHERE proof_id=p_proof;
  IF FOUND THEN
    IF v_final.owner_id IS DISTINCT FROM p_owner OR v_final.request_id IS DISTINCT FROM p_request
      OR v_final.action IS DISTINCT FROM p_action OR v_final.rejection_reason IS DISTINCT FROM v_reason THEN RETURN NULL; END IF;
    RETURN jsonb_build_object('action',v_final.action,'payment_id',v_final.payment_id,'refund_id',v_final.refund_id,
      'decided_at',v_final.decided_at);
  END IF;
  IF v_order.status<>'paid_pending_approval' THEN RETURN NULL; END IF;
  SELECT * INTO v_marker FROM public.order_stock_applications WHERE order_id=p_order FOR UPDATE;
  IF NOT FOUND OR v_marker.reservation_class<>'committed' OR v_marker.payment_id IS DISTINCT FROM v_tender.winner_payment_id
    OR v_marker.expires_at IS NOT NULL THEN RETURN NULL; END IF;
  SELECT * INTO v_payment FROM public.payments WHERE id=v_tender.winner_payment_id AND business_id=p_business AND order_id=p_order FOR UPDATE;
  IF NOT FOUND OR v_payment.gateway<>'direct' OR v_payment.payment_method<>'bank_transfer' OR v_payment.status<>'success'
    OR v_payment.gateway_status IS DISTINCT FROM 'merchant_confirmed' OR v_payment.gateway_fee IS DISTINCT FROM 0
    OR v_payment.gateway_reference IS DISTINCT FROM 'transfer:'||v_offer.reference_code
    OR v_payment.amount*100 IS DISTINCT FROM v_offer.expected_amount::numeric OR v_payment.currency IS DISTINCT FROM v_offer.currency
    OR v_payment.metadata->>'_direct_transfer' IS DISTINCT FROM 'true'
    OR v_payment.metadata->>'pending_transfer_id' IS DISTINCT FROM v_offer.transfer_id::text
    OR v_payment.metadata->>'transfer_reference' IS DISTINCT FROM v_offer.reference_code THEN RETURN NULL; END IF;
  PERFORM id FROM public.refunds WHERE payment_id=v_payment.id ORDER BY id FOR UPDATE;
  IF EXISTS (SELECT 1 FROM public.refunds WHERE payment_id=v_payment.id AND status<>'failed') THEN RETURN NULL; END IF;
  v_now:=clock_timestamp();
  v_purpose:=CASE WHEN p_action='approve' THEN 'bank_approve' ELSE 'bank_paid_reject' END;
  INSERT INTO private.web_tender_write_marks_640 VALUES(txid_current(),p_order,v_purpose);
  IF p_action='approve' THEN
    v_result:=public.approve_paid_order(p_order,p_business,p_owner);
    IF (v_result->>'approved')::boolean IS DISTINCT FROM TRUE OR (v_result->>'payment_id')::uuid IS DISTINCT FROM v_payment.id THEN
      RAISE EXCEPTION 'web_bank_canonical_approval_refused';
    END IF;
  ELSE
    IF v_payment.tax_allocation IS NOT NULL THEN
      -- M532 owns full-line tax allocation and its ledger. Its newly reserved
      -- direct refund is converted to the existing non-provider obligation in
      -- this transaction; no pending direct refund is visible to a dispatcher.
      v_reserved:=public.reserve_merchant_tax_refund_980(v_payment.id,p_business,v_payment.amount,
        jsonb_build_object('mode','full'),p_request,v_reason,p_owner,'business');
      IF (v_reserved->>'taxable')::boolean IS DISTINCT FROM TRUE OR (v_reserved->>'zero_value')::boolean IS DISTINCT FROM FALSE
        OR (v_reserved->>'reused')::boolean IS DISTINCT FROM FALSE OR v_reserved->>'refund_id' IS NULL
        OR (v_reserved->'allocation'->>'grossAmount')::numeric IS DISTINCT FROM v_payment.amount*100
        OR (v_reserved->'allocation'->>'taxAmount')::numeric IS DISTINCT FROM (v_payment.tax_allocation->>'taxAmount')::numeric
        OR (v_reserved->'allocation'->>'netAmount')::numeric IS DISTINCT FROM (v_payment.tax_allocation->>'netAmount')::numeric
      THEN RAISE EXCEPTION 'web_bank_tax_refund_reservation_refused'; END IF;
      v_refund_id:=(v_reserved->>'refund_id')::uuid;
      UPDATE public.refunds SET status='merchant_obligation',is_direct_split=false
        WHERE id=v_refund_id AND business_id=p_business AND payment_id=v_payment.id AND amount=v_payment.amount
          AND gateway='direct' AND refund_type='full' AND status='pending' AND initiated_by=p_owner
          AND initiated_by_role='business' AND provider_refund_id IS NULL AND dispatched_at IS NULL
          AND recovery_token IS NULL AND recovery_claimed_at IS NULL AND connect_account_id IS NULL AND provider_connection_id IS NULL
          AND tax_allocation=v_reserved->'allocation';
      IF NOT FOUND THEN RAISE EXCEPTION 'web_bank_tax_refund_obligation_refused'; END IF;
    END IF;
    v_result:=public.reject_paid_order(p_order,p_business,p_owner,v_reason);
    IF (v_result->>'rejected')::boolean IS DISTINCT FROM TRUE OR (v_result->>'payment_id')::uuid IS DISTINCT FROM v_payment.id
      OR (v_result->>'refund_obligation')::boolean IS DISTINCT FROM TRUE THEN RAISE EXCEPTION 'web_bank_canonical_paid_rejection_refused'; END IF;
    SELECT * INTO v_refund FROM public.refunds WHERE payment_id=v_payment.id AND business_id=p_business
      AND status='merchant_obligation' AND gateway='direct' AND amount=v_payment.amount AND refund_type='full'
      AND initiated_by=p_owner AND initiated_by_role='business' AND is_direct_split IS FALSE
      AND provider_refund_id IS NULL AND dispatched_at IS NULL AND recovery_token IS NULL
      AND recovery_claimed_at IS NULL AND connect_account_id IS NULL AND provider_connection_id IS NULL;
    IF NOT FOUND OR (v_refund_id IS NOT NULL AND v_refund.id IS DISTINCT FROM v_refund_id) THEN
      RAISE EXCEPTION 'web_bank_paid_rejection_obligation_missing';
    END IF;
    v_refund_id:=v_refund.id;
  END IF;
  INSERT INTO private.web_bank_fulfillments_644(proof_id,business_id,order_id,offer_id,payment_id,owner_id,request_id,
    action,rejection_reason,refund_id,decided_at)
    VALUES(p_proof,p_business,p_order,p_offer,v_payment.id,p_owner,p_request,p_action,v_reason,v_refund_id,v_now);
  DELETE FROM private.web_tender_write_marks_640 WHERE txid=txid_current() AND order_id=p_order AND purpose=v_purpose;
  RETURN jsonb_build_object('action',p_action,'payment_id',v_payment.id,'refund_id',v_refund_id,'decided_at',v_now);
END;
$$;

CREATE OR REPLACE FUNCTION private.web_tender_transfer_guard_640()
RETURNS trigger LANGUAGE plpgsql SECURITY DEFINER SET search_path = ''
AS $$
DECLARE v_order uuid;
BEGIN
  IF TG_OP <> 'INSERT' THEN
    SELECT order_id INTO v_order FROM public.web_order_tenders WHERE order_id = OLD.order_id;
    IF FOUND THEN
      PERFORM private.web_tender_require_rc_640();
      IF NOT private.web_tender_marked_640(v_order, ARRAY['offer','close','card_winner','proof','bank_winner','merchant_reject']) THEN
        RAISE EXCEPTION 'managed_web_transfer_requires_authority' USING ERRCODE = '42501';
      END IF;
      IF TG_OP = 'DELETE' THEN RAISE EXCEPTION 'managed_web_transfer_history' USING ERRCODE = '42501'; END IF;
      IF NEW.order_id IS DISTINCT FROM OLD.order_id OR NEW.business_id IS DISTINCT FROM OLD.business_id
         OR NEW.reference_code IS DISTINCT FROM OLD.reference_code OR NEW.expected_amount IS DISTINCT FROM OLD.expected_amount
         OR NEW.currency IS DISTINCT FROM OLD.currency OR NEW.expires_at IS DISTINCT FROM OLD.expires_at THEN
        RAISE EXCEPTION 'managed_web_transfer_identity' USING ERRCODE = '42501';
      END IF;
      IF OLD.proof_submitted_at IS NOT NULL AND
         (NEW.proof_submitted_at IS DISTINCT FROM OLD.proof_submitted_at OR NEW.proof_protected IS DISTINCT FROM OLD.proof_protected) THEN
        RAISE EXCEPTION 'managed_web_proof_immutable' USING ERRCODE='42501';
      END IF;
      RETURN NEW;
    END IF;
  END IF;
  IF TG_OP <> 'DELETE' AND EXISTS (SELECT 1 FROM public.web_order_tenders WHERE order_id = NEW.order_id) THEN
    PERFORM private.web_tender_require_rc_640();
    IF TG_OP <> 'INSERT' OR NOT private.web_tender_marked_640(NEW.order_id, ARRAY['offer']) THEN
      RAISE EXCEPTION 'managed_web_transfer_requires_authority' USING ERRCODE = '42501';
    END IF;
  END IF;
  IF TG_OP = 'DELETE' THEN RETURN OLD; END IF;
  RETURN NEW;
END;
$$;

CREATE OR REPLACE FUNCTION private.web_tender_stock_guard_640()
RETURNS trigger LANGUAGE plpgsql SECURITY DEFINER SET search_path = ''
AS $$
DECLARE v_order uuid;
BEGIN
  IF TG_OP <> 'INSERT' THEN
    SELECT order_id INTO v_order FROM public.web_order_tenders WHERE order_id = OLD.order_id;
    IF FOUND THEN
      PERFORM private.web_tender_require_rc_640();
      IF NOT private.web_tender_marked_640(v_order, ARRAY['offer','close','card_winner','bank_winner','merchant_reject','bank_paid_reject']) THEN
        RAISE EXCEPTION 'managed_web_stock_requires_authority' USING ERRCODE = '42501';
      END IF;
      IF TG_OP='DELETE' THEN
        IF OLD.reservation_class='committed' AND EXISTS (
          SELECT 1 FROM public.web_order_tenders t WHERE t.order_id=v_order AND t.state='bank_paid')
          AND NOT private.web_tender_marked_640(v_order,ARRAY['bank_paid_reject']) THEN
          RAISE EXCEPTION 'managed_web_paid_stock_requires_authority' USING ERRCODE='42501';
        END IF;
        RETURN OLD;
      END IF;
      IF private.web_tender_marked_640(v_order,ARRAY['bank_paid_reject']) THEN
        RAISE EXCEPTION 'managed_web_paid_stock_delete_only' USING ERRCODE='42501';
      END IF;
      IF NEW.order_id IS DISTINCT FROM OLD.order_id THEN
        RAISE EXCEPTION 'managed_web_stock_identity' USING ERRCODE = '42501';
      END IF;
      RETURN NEW;
    END IF;
  END IF;
  IF TG_OP <> 'DELETE' AND EXISTS (SELECT 1 FROM public.web_order_tenders WHERE order_id = NEW.order_id) THEN
    PERFORM private.web_tender_require_rc_640();
    RAISE EXCEPTION 'managed_web_stock_requires_authority' USING ERRCODE = '42501';
  END IF;
  IF TG_OP = 'DELETE' THEN RETURN OLD; END IF;
  RETURN NEW;
END;
$$;

CREATE OR REPLACE FUNCTION private.web_tender_order_guard_640()
RETURNS trigger LANGUAGE plpgsql SECURITY DEFINER SET search_path = ''
AS $$
DECLARE v_tender public.web_order_tenders%ROWTYPE;
BEGIN
  SELECT * INTO v_tender FROM public.web_order_tenders WHERE order_id = OLD.id;
  IF NOT FOUND THEN RETURN NEW; END IF;
  IF NEW.id IS DISTINCT FROM OLD.id OR NEW.business_id IS DISTINCT FROM OLD.business_id
     OR NEW.channel IS DISTINCT FROM OLD.channel OR NEW.user_id IS DISTINCT FROM OLD.user_id
     OR NEW.delivery_phone IS DISTINCT FROM OLD.delivery_phone OR NEW.total_amount IS DISTINCT FROM OLD.total_amount
     OR NEW.tax_snapshot IS DISTINCT FROM OLD.tax_snapshot OR NEW.balance_amount IS DISTINCT FROM OLD.balance_amount THEN
    RAISE EXCEPTION 'managed_web_order_identity' USING ERRCODE = '42501';
  END IF;
  IF NEW.status IS DISTINCT FROM OLD.status AND
      (OLD.status = 'pending' OR NEW.status = 'pending') THEN
    PERFORM private.web_tender_require_rc_640();
    IF NOT private.web_tender_marked_640(OLD.id, ARRAY['close','card_winner','bank_winner','merchant_reject']) THEN
      RAISE EXCEPTION 'managed_web_order_requires_authority' USING ERRCODE = '42501';
    END IF;
  END IF;
  IF v_tender.state='bank_paid' AND NEW.status IS DISTINCT FROM OLD.status AND
      (OLD.status='paid_pending_approval' OR NEW.status='paid_pending_approval') THEN
    PERFORM private.web_tender_require_rc_640();
    IF OLD.status<>'paid_pending_approval' OR NOT (
      (NEW.status='confirmed' AND private.web_tender_marked_640(OLD.id,ARRAY['bank_approve']))
      OR (NEW.status='cancelled' AND private.web_tender_marked_640(OLD.id,ARRAY['bank_paid_reject']))
    ) THEN RAISE EXCEPTION 'managed_web_fulfillment_requires_authority' USING ERRCODE='42501'; END IF;
  END IF;
  IF NEW.payment_id IS DISTINCT FROM OLD.payment_id THEN
    PERFORM private.web_tender_require_rc_640();
    IF NEW.payment_id IS DISTINCT FROM v_tender.winner_payment_id OR NEW.payment_id IS NULL
       OR NOT private.web_tender_marked_640(OLD.id, ARRAY['card_winner','bank_winner']) THEN
      RAISE EXCEPTION 'managed_web_payment_link_requires_winner' USING ERRCODE = '42501';
    END IF;
  END IF;
  RETURN NEW;
END;
$$;

CREATE OR REPLACE FUNCTION private.web_tender_payment_guard_640()
RETURNS trigger LANGUAGE plpgsql SECURITY DEFINER SET search_path = ''
AS $$
DECLARE v_order uuid; v_old_order uuid; v_attempt public.web_order_card_attempts%ROWTYPE;
BEGIN
  IF TG_OP <> 'INSERT' THEN
    v_old_order := private.web_tender_payment_order_640(OLD.order_id, OLD.metadata);
  END IF;
  IF TG_OP <> 'DELETE' THEN
    v_order := private.web_tender_payment_order_640(NEW.order_id, NEW.metadata);
  END IF;
  IF v_order IS NULL AND v_old_order IS NULL THEN
    IF TG_OP = 'DELETE' THEN RETURN OLD; END IF;
    RETURN NEW;
  END IF;
  PERFORM private.web_tender_require_rc_640();
  IF TG_OP = 'DELETE' THEN RAISE EXCEPTION 'managed_web_payment_history' USING ERRCODE = '42501'; END IF;
  IF TG_OP = 'INSERT' THEN
    IF NEW.gateway='direct' THEN
      IF NOT private.web_tender_marked_640(v_order,ARRAY['bank_winner'])
        OR NEW.order_id IS DISTINCT FROM v_order OR NEW.payment_method IS DISTINCT FROM 'bank_transfer'
        OR NEW.metadata->>'_direct_transfer' IS DISTINCT FROM 'true'
        OR NOT EXISTS (SELECT 1 FROM public.web_order_bank_offers o JOIN public.web_order_tenders t ON t.order_id=o.order_id
          JOIN private.web_bank_proofs_644 proof ON proof.id=o.accepted_proof_id
          WHERE o.order_id=v_order AND o.business_id=NEW.business_id AND o.revision=t.revision
            AND t.method='bank_transfer' AND t.state='open' AND o.state='open'
            AND o.transfer_id::text=NEW.metadata->>'pending_transfer_id'
            AND o.reference_code=NEW.metadata->>'transfer_reference'
            AND NEW.gateway_reference='transfer:'||o.reference_code
            AND NEW.amount*100=o.expected_amount AND NEW.currency=o.currency
            AND proof.accepted_at<o.expires_at
        ) OR NOT ((NEW.status='success' AND NEW.tax_allocation IS NULL AND NEW.gateway_fee=0)
          OR (NEW.status='pending' AND NEW.provider_init_state='pre_dispatch' AND NEW.tax_allocation IS NOT NULL))
      THEN RAISE EXCEPTION 'managed_web_direct_requires_proof' USING ERRCODE='42501'; END IF;
      RETURN NEW;
    END IF;
    IF NEW.status <> 'pending' OR NEW.provider_init_state IS DISTINCT FROM 'pre_dispatch'
       OR NOT private.web_tender_marked_640(v_order, ARRAY['card_payment']) OR NOT EXISTS (
         SELECT 1 FROM public.web_order_card_attempts a JOIN public.web_order_tenders t ON t.order_id = a.order_id
         WHERE a.order_id = v_order AND a.business_id = NEW.business_id AND a.revision = t.revision
           AND t.method = 'card' AND t.state = 'open' AND a.state = 'pre_dispatch' AND a.payment_id IS NULL
           AND a.gateway = NEW.gateway AND a.intent_reference = NEW.gateway_reference
           AND a.amount = NEW.amount AND a.currency = NEW.currency
       ) THEN
      RAISE EXCEPTION 'managed_web_payment_requires_attempt' USING ERRCODE = '42501';
    END IF;
    RETURN NEW;
  END IF;
  IF v_order IS DISTINCT FROM v_old_order OR NEW.id IS DISTINCT FROM OLD.id
     OR NEW.business_id IS DISTINCT FROM OLD.business_id OR NEW.gateway IS DISTINCT FROM OLD.gateway
     OR NEW.currency IS DISTINCT FROM OLD.currency OR NEW.amount IS DISTINCT FROM OLD.amount THEN
    RAISE EXCEPTION 'managed_web_payment_identity' USING ERRCODE = '42501';
  END IF;
  IF OLD.gateway='direct' THEN
    IF NEW.gateway_reference IS DISTINCT FROM OLD.gateway_reference
       OR NEW.payment_method IS DISTINCT FROM OLD.payment_method
       OR NEW.metadata->>'_direct_transfer' IS DISTINCT FROM OLD.metadata->>'_direct_transfer'
       OR NEW.metadata->>'pending_transfer_id' IS DISTINCT FROM OLD.metadata->>'pending_transfer_id'
       OR NEW.metadata->>'transfer_reference' IS DISTINCT FROM OLD.metadata->>'transfer_reference' THEN
      RAISE EXCEPTION 'managed_web_direct_identity' USING ERRCODE='42501';
    END IF;
    IF private.web_tender_marked_640(v_order,ARRAY['bank_winner']) THEN RETURN NEW; END IF;
    IF NOT EXISTS (SELECT 1 FROM public.web_order_tenders t WHERE t.order_id=v_order
      AND t.state='bank_paid' AND t.winner_payment_id=OLD.id)
      OR NEW.status NOT IN ('success','refunded') OR NEW.gateway_fee IS DISTINCT FROM OLD.gateway_fee
      OR NEW.provider_init_state IS DISTINCT FROM OLD.provider_init_state THEN
      RAISE EXCEPTION 'managed_web_direct_requires_winner' USING ERRCODE='42501';
    END IF;
    RETURN NEW;
  END IF;
  SELECT * INTO v_attempt FROM public.web_order_card_attempts WHERE payment_id = OLD.id AND order_id = v_order;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'managed_web_payment_requires_attempt' USING ERRCODE = '42501';
  END IF;
  IF EXISTS (SELECT 1 FROM private.web_card_provider_bindings_644 b WHERE b.attempt_id=v_attempt.id) THEN
    IF NEW.metadata->>'payment_origin' IS DISTINCT FROM OLD.metadata->>'payment_origin'
      OR NEW.metadata->>'provider_connection_id' IS DISTINCT FROM OLD.metadata->>'provider_connection_id'
      OR NEW.metadata->>'provider_account_id' IS DISTINCT FROM OLD.metadata->>'provider_account_id'
      OR NEW.metadata->>'connect_account_id' IS DISTINCT FROM OLD.metadata->>'connect_account_id'
      OR NEW.metadata->'provider_split' IS DISTINCT FROM OLD.metadata->'provider_split'
      OR NEW.metadata->'byo' IS DISTINCT FROM OLD.metadata->'byo'
      OR NEW.metadata->'connect' IS DISTINCT FROM OLD.metadata->'connect'
      OR NEW.metadata->'byo_business_id' IS DISTINCT FROM OLD.metadata->'byo_business_id' THEN
      RAISE EXCEPTION 'managed_web_provider_account_immutable' USING ERRCODE='42501';
    END IF;
    IF NEW.gateway_reference IS DISTINCT FROM OLD.gateway_reference AND NOT (
      private.web_tender_marked_640(v_order,ARRAY['card_payment']) AND EXISTS (
        SELECT 1 FROM private.web_card_provider_references_644 r WHERE r.attempt_id=v_attempt.id
          AND r.provider_reference=NEW.gateway_reference
      )) THEN RAISE EXCEPTION 'managed_web_provider_reference_immutable' USING ERRCODE='42501'; END IF;
  END IF;
  IF NEW.provider_init_state IS DISTINCT FROM OLD.provider_init_state
     AND NEW.provider_init_state = 'dispatched'
     AND NOT private.web_tender_marked_640(v_order, ARRAY['card_payment']) THEN
    RAISE EXCEPTION 'managed_web_payment_dispatch_requires_claim' USING ERRCODE = '42501';
  END IF;
  RETURN NEW;
END;
$$;

CREATE OR REPLACE FUNCTION private.web_tender_bound_payment_640()
RETURNS trigger LANGUAGE plpgsql SECURITY DEFINER SET search_path = ''
AS $$
DECLARE v_order uuid;
BEGIN
  v_order:=private.web_tender_payment_order_640(NEW.order_id,NEW.metadata);
  IF v_order IS NOT NULL AND NEW.gateway='direct' THEN
    IF NOT EXISTS (SELECT 1 FROM public.web_order_tenders t
      JOIN private.web_bank_resolutions_644 r ON r.order_id=t.order_id AND r.payment_id=t.winner_payment_id
      WHERE t.order_id=v_order AND t.winner_payment_id=NEW.id AND t.state='bank_paid' AND r.action='confirm')
    THEN RAISE EXCEPTION 'managed_web_unbound_bank_payment'; END IF;
    RETURN NULL;
  END IF;
  IF v_order IS NOT NULL AND NOT EXISTS(SELECT 1 FROM public.web_order_card_attempts WHERE order_id=v_order AND payment_id=NEW.id) THEN
    RAISE EXCEPTION 'managed_web_unbound_card_payment';
  END IF;
  RETURN NULL;
END;
$$;

CREATE OR REPLACE FUNCTION private.web_tender_dispatch_card_640(p_business_id uuid,p_order_id uuid,p_revision integer,p_attempt_id uuid)
RETURNS boolean LANGUAGE plpgsql SECURITY DEFINER SET search_path = ''
AS $$
DECLARE v_tender public.web_order_tenders%ROWTYPE; v_attempt public.web_order_card_attempts%ROWTYPE;
  v_marker public.order_stock_applications%ROWTYPE; v_market public.countries%ROWTYPE;
  v_binding private.web_card_provider_bindings_644%ROWTYPE;
BEGIN
  v_tender:=private.web_tender_lock_640(p_business_id,p_order_id,p_revision);
  IF v_tender.order_id IS NULL OR v_tender.state<>'open' OR v_tender.method<>'card'
      OR v_tender.card_deadline<=clock_timestamp() THEN RETURN false; END IF;
  SELECT * INTO v_attempt FROM public.web_order_card_attempts WHERE id=p_attempt_id AND order_id=p_order_id
     AND revision=p_revision AND state='pre_dispatch' AND payment_id IS NOT NULL FOR UPDATE;
  IF NOT FOUND THEN RETURN false; END IF;
  SELECT * INTO v_binding FROM private.web_card_provider_bindings_644 WHERE attempt_id=v_attempt.id
    AND payment_id=v_attempt.payment_id;
  IF NOT FOUND OR NOT private.web_card_bind_account_644(p_business_id,p_order_id,p_revision,p_attempt_id,
    v_attempt.payment_id,v_binding.account_identity,v_binding.payment_origin,v_binding.provider_connection_id,
    v_binding.payout_destination) THEN RETURN false; END IF;
  v_market:=private.web_tender_market_640(p_business_id);
  IF v_market.code IS NULL OR v_attempt.gateway IS DISTINCT FROM v_market.payment_gateway
      OR v_attempt.currency IS DISTINCT FROM v_market.currency_code THEN RETURN false; END IF;
  PERFORM id FROM public.pending_transfers WHERE order_id=p_order_id FOR UPDATE;
  SELECT * INTO v_marker FROM public.order_stock_applications WHERE order_id=p_order_id FOR UPDATE;
  IF NOT FOUND OR v_marker.reservation_class<>'instant' OR v_marker.expires_at IS DISTINCT FROM v_tender.card_deadline
      OR v_marker.expires_at<=clock_timestamp() THEN RETURN false; END IF;
  INSERT INTO private.web_tender_write_marks_640 VALUES(txid_current(),p_order_id,'card_payment');
  UPDATE public.payments SET provider_init_state='dispatched' WHERE id=v_attempt.payment_id
    AND business_id=p_business_id AND order_id=p_order_id AND status='pending' AND provider_init_state='pre_dispatch'
    AND finalization_processing_at IS NULL AND finalization_completed_at IS NULL;
  IF NOT FOUND THEN
    DELETE FROM private.web_tender_write_marks_640 WHERE txid=txid_current() AND order_id=p_order_id AND purpose='card_payment';
    RETURN false;
  END IF;
  UPDATE public.web_order_card_attempts SET state='dispatched',dispatched_at=clock_timestamp() WHERE id=p_attempt_id;
  INSERT INTO public.web_order_tender_events(business_id,order_id,revision,event_type,attempt_id)
    VALUES(p_business_id,p_order_id,p_revision,'card_dispatched',p_attempt_id);
  DELETE FROM private.web_tender_write_marks_640 WHERE txid=txid_current() AND order_id=p_order_id AND purpose='card_payment';
  RETURN true;
END;
$$;

CREATE OR REPLACE FUNCTION private.web_tender_terminal_card_640(p_business_id uuid,p_order_id uuid,p_revision integer,p_attempt_id uuid)
RETURNS boolean LANGUAGE plpgsql SECURITY DEFINER SET search_path = ''
AS $$
DECLARE v_tender public.web_order_tenders%ROWTYPE; v_attempt public.web_order_card_attempts%ROWTYPE;
  v_payment public.payments%ROWTYPE; v_reason text;
BEGIN
  v_tender:=private.web_tender_lock_640(p_business_id,p_order_id,p_revision);
  IF v_tender.order_id IS NULL OR v_tender.state<>'open' OR v_tender.method<>'card' THEN RETURN false; END IF;
  SELECT * INTO v_attempt FROM public.web_order_card_attempts WHERE id=p_attempt_id AND order_id=p_order_id
      AND revision=p_revision FOR UPDATE;
  IF NOT FOUND OR v_attempt.state='won' THEN RETURN false; END IF;
  IF v_attempt.state='terminal' THEN RETURN true; END IF;
  PERFORM id FROM public.pending_transfers WHERE order_id=p_order_id FOR UPDATE;
  PERFORM id FROM public.order_stock_applications WHERE order_id=p_order_id FOR UPDATE;
  IF v_attempt.payment_id IS NOT NULL THEN
    SELECT * INTO v_payment FROM public.payments WHERE id=v_attempt.payment_id FOR UPDATE;
    IF NOT FOUND OR v_payment.status IN ('success','refunded') OR v_payment.finalization_processing_at IS NOT NULL
        OR v_payment.finalization_completed_at IS NOT NULL THEN RETURN false; END IF;
  END IF;
  IF v_attempt.state='pre_dispatch' THEN
    IF v_attempt.payment_id IS NOT NULL THEN
      IF v_payment.provider_init_state IS DISTINCT FROM 'pre_dispatch' THEN RETURN false; END IF;
      IF v_payment.tax_allocation IS NOT NULL THEN
        IF NOT public.release_merchant_tax_payment_980(v_payment.id,'not_dispatched',NULL) THEN RETURN false; END IF;
      ELSE
        UPDATE public.payments SET status='failed',gateway_status='not_dispatched' WHERE id=v_payment.id;
        IF NOT FOUND THEN RAISE EXCEPTION 'managed_web_payment_release_failed'; END IF;
      END IF;
    END IF;
    v_reason:='not_dispatched';
  ELSE
    IF v_attempt.payment_id IS NULL OR v_payment.status<>'failed'
      OR v_payment.gateway_status NOT IN ('provider_terminal_failed','provider_terminal_abandoned','provider_terminal_expired') THEN
      RETURN false;
    END IF;
    IF v_payment.tax_allocation IS NOT NULL THEN
      IF NOT EXISTS (SELECT 1 FROM public.merchant_tax_payment_ledger
          WHERE payment_id=v_payment.id AND business_id=p_business_id AND entity_kind='order' AND entity_id=p_order_id
            AND intent_reference=v_attempt.intent_reference AND released_at IS NOT NULL AND release_reason='provider_declined') THEN RETURN false; END IF;
    ELSE
      IF NOT EXISTS (SELECT 1 FROM private.web_card_terminal_observations_644 o
        JOIN private.web_card_provider_references_644 r USING(attempt_id)
        JOIN private.web_card_provider_bindings_644 b USING(attempt_id)
        WHERE o.attempt_id=v_attempt.id AND b.payment_id=v_payment.id AND b.business_id=p_business_id
          AND b.order_id=p_order_id AND b.gateway=v_attempt.gateway AND b.intent_reference=v_attempt.intent_reference
          AND b.amount=v_attempt.amount AND b.currency=v_attempt.currency
          AND r.provider_reference=v_payment.gateway_reference AND r.gateway=b.gateway AND r.account_identity=b.account_identity
          AND v_payment.gateway_status='provider_terminal_'||o.result) THEN RETURN false; END IF;
    END IF;
    v_reason:=v_payment.gateway_status;
  END IF;
  UPDATE public.web_order_card_attempts SET state='terminal',terminal_at=clock_timestamp(),terminal_reason=v_reason WHERE id=p_attempt_id;
  INSERT INTO public.web_order_tender_events(business_id,order_id,revision,event_type,attempt_id)
    VALUES(p_business_id,p_order_id,p_revision,'card_terminal',p_attempt_id);
  RETURN true;
END;
$$;

CREATE OR REPLACE FUNCTION public.confirm_order_transfer_atomic(p_transfer_id uuid, p_order_id uuid, p_business_id uuid, p_confirmed_by uuid, p_approve_fulfillment boolean)
 RETURNS jsonb
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public'
AS $function$
DECLARE
  v_order RECORD;
  v_transfer RECORD;
  v_marker RECORD;
  v_has_payment BOOLEAN;
  v_new_payment_id UUID;
  v_now TIMESTAMPTZ := NOW();
  v_tax_source jsonb;
BEGIN
  PERFORM accounting_private.accounting_business_lock(p_business_id);
  -- 1. Lock order (consistent: order → transfer → marker)
  SELECT id, status, business_id, total_amount, promo_code_id
  INTO v_order FROM orders WHERE id = p_order_id FOR UPDATE;

  IF NOT FOUND THEN RETURN '{"confirmed":false,"reason":"order_not_found"}'::jsonb; END IF;
  IF v_order.status = 'confirmed' THEN RETURN '{"confirmed":false,"reason":"already_confirmed"}'::jsonb; END IF;
  IF v_order.status != 'pending' THEN RETURN jsonb_build_object('confirmed', false, 'reason', v_order.status); END IF;
  IF v_order.business_id != p_business_id THEN RETURN '{"confirmed":false,"reason":"business_mismatch"}'::jsonb; END IF;

  -- Managed web confirmation is allowed solely inside M644's private
  -- exact accepted-proof and owner-authorized transaction.
  IF EXISTS (SELECT 1 FROM public.web_order_tenders WHERE order_id=p_order_id)
    AND NOT private.web_tender_marked_640(p_order_id,ARRAY['bank_winner']) THEN
    RETURN '{"confirmed":false,"reason":"managed_web_authority_required"}'::jsonb;
  END IF;

  -- 2. Lock transfer
  SELECT id, order_id, business_id, expected_amount, currency, reference_code,
         status, expires_at, metadata, customer_phone, customer_name,
         proof_submitted_at, proof_protected
  INTO v_transfer FROM pending_transfers WHERE id = p_transfer_id FOR UPDATE;

  IF NOT FOUND THEN RETURN '{"confirmed":false,"reason":"transfer_not_found"}'::jsonb; END IF;
  IF v_transfer.status = 'confirmed' THEN RETURN '{"confirmed":false,"reason":"transfer_already_confirmed"}'::jsonb; END IF;
  IF v_transfer.status != 'pending' THEN RETURN jsonb_build_object('confirmed', false, 'reason', 'transfer_' || v_transfer.status); END IF;
  IF v_transfer.order_id != p_order_id THEN RETURN '{"confirmed":false,"reason":"transfer_order_mismatch"}'::jsonb; END IF;
  IF v_transfer.business_id != p_business_id THEN RETURN '{"confirmed":false,"reason":"transfer_business_mismatch"}'::jsonb; END IF;

  -- 3. Lock marker
  SELECT id, reservation_class, expires_at, payment_id
  INTO v_marker FROM order_stock_applications WHERE order_id = p_order_id FOR UPDATE;

  IF NOT FOUND THEN RETURN '{"confirmed":false,"reason":"no_stock_marker"}'::jsonb; END IF;
  IF v_marker.reservation_class != 'bank_transfer' THEN
    RETURN jsonb_build_object('confirmed', false, 'reason', 'marker_class_' || v_marker.reservation_class);
  END IF;

  -- Expiry gate: allow if (a) not expired, OR (b) proof-protected with timely proof
  IF v_transfer.proof_protected
     AND v_transfer.proof_submitted_at IS NOT NULL
     AND v_transfer.proof_submitted_at <= v_transfer.expires_at THEN
    -- Proof was submitted before original deadline (DB timestamps).
    -- Original deadlines are preserved — NOT nullified or extended.
    -- Marker and transfer expires_at remain at their original values.
    -- Merchant can confirm because timely proof was submitted.
    -- Additional validation: marker and transfer deadlines must still match.
    IF v_marker.expires_at IS NULL OR v_transfer.expires_at IS NULL
       OR v_marker.expires_at != v_transfer.expires_at THEN
      RETURN '{"confirmed":false,"reason":"deadline_mismatch"}'::jsonb;
    END IF;
    -- Skip the expires_at <= NOW() check (proof-protected)
  ELSE
    -- Standard M394 expiry checks (unchanged)
    IF v_marker.expires_at IS NULL OR v_transfer.expires_at IS NULL
       OR v_marker.expires_at != v_transfer.expires_at THEN
      RETURN '{"confirmed":false,"reason":"deadline_mismatch"}'::jsonb;
    END IF;
    -- M595: a transfer held by the own-number 7-day hold (read from the server-side hold record, never from
    -- the caller) passes this gate until the hold ends (Owner Card A, #736 §5.4).
    IF v_marker.expires_at <= v_now
       AND NOT COALESCE((SELECT h.until > v_now AND h.until > v_transfer.expires_at
                           FROM (SELECT private.own_number_transfer_hold_until(pt.business_id, pt.created_at) AS until
                                   FROM pending_transfers pt WHERE pt.id = v_transfer.id) h), false) THEN
      RETURN '{"confirmed":false,"reason":"reservation_expired"}'::jsonb;
    END IF;
  END IF;

  IF v_marker.payment_id IS NOT NULL THEN
    RETURN '{"confirmed":false,"reason":"marker_has_payment"}'::jsonb;
  END IF;

  -- 4. Payment conflict fence (unchanged from M394)
  PERFORM id FROM payments
  WHERE (order_id = p_order_id OR metadata->>'order_id' = p_order_id::text)
  FOR UPDATE;

  SELECT EXISTS (
    SELECT 1 FROM payments
    WHERE (order_id = p_order_id OR metadata->>'order_id' = p_order_id::text)
      AND (status = 'success'
        OR (finalization_processing_at IS NOT NULL
            AND finalization_processing_at > v_now - INTERVAL '5 minutes'))
  ) INTO v_has_payment;

  IF v_has_payment THEN
    RETURN '{"confirmed":false,"reason":"online_payment_won"}'::jsonb;
  END IF;

  -- 5. Amount validation (unchanged from M394)
  IF v_transfer.expected_amount != ROUND(v_order.total_amount * 100) THEN
    RETURN '{"confirmed":false,"reason":"amount_mismatch"}'::jsonb;
  END IF;

  -- 6. Fail-closed: reject non-representable fractional amounts
  v_tax_source:=private.tax_980_source(jsonb_build_object('order_id',p_order_id,'business_id',p_business_id),true);
  IF v_tax_source IS NULL AND v_transfer.expected_amount % 100 != 0 THEN
    RETURN '{"confirmed":false,"reason":"fractional_amount_unsupported"}'::jsonb;
  END IF;

  -- ── Winner mutations (atomic, unchanged from M394) ──

  -- 7. Void pending online payments
  IF NOT private.web_tender_marked_640(p_order_id,ARRAY['bank_winner']) THEN
    UPDATE payments SET status = 'failed', gateway_status = 'bank_transfer_won'
    WHERE (order_id = p_order_id OR metadata->>'order_id' = p_order_id::text)
      AND status = 'pending';
  END IF;

  -- 8. Insert direct payment (major units, matching M394)
  IF v_tax_source IS NOT NULL THEN
    v_new_payment_id:=private.record_direct_tax_payment_980(jsonb_build_object(
      'business_id',p_business_id,'order_id',p_order_id,'amount',v_order.total_amount,'currency',v_transfer.currency,
      'gateway','direct','payment_method','bank_transfer','gateway_reference','transfer:'||v_transfer.reference_code,
      'metadata',jsonb_build_object('pending_transfer_id',p_transfer_id,'confirmed_by',p_confirmed_by,
        'customer_phone',v_transfer.customer_phone,'customer_name',v_transfer.customer_name,
        'transfer_reference',v_transfer.reference_code,'_direct_transfer',true)));
  ELSE
  INSERT INTO payments (
    business_id, amount, currency, status, payment_method, gateway,
    gateway_reference, gateway_status, order_id, paid_at,
    payment_authority_version, gateway_fee, fee_policy_version,
    metadata
  ) VALUES (
    p_business_id, v_order.total_amount, v_transfer.currency,
    'success', 'bank_transfer', 'direct',
    'transfer:' || v_transfer.reference_code, 'merchant_confirmed',
    p_order_id, v_now, 1, 0, 0,
    jsonb_build_object(
      'pending_transfer_id', p_transfer_id,
      'confirmed_by', p_confirmed_by,
      'customer_phone', v_transfer.customer_phone,
      'customer_name', v_transfer.customer_name,
      'transfer_reference', v_transfer.reference_code,
      '_direct_transfer', true
    )
  ) RETURNING id INTO v_new_payment_id;
  END IF;

  -- 9. Commit marker
  UPDATE order_stock_applications
  SET reservation_class = 'committed', expires_at = NULL, payment_id = v_new_payment_id
  WHERE order_id = p_order_id;

  -- 10. Confirm transfer
  UPDATE pending_transfers SET status = 'confirmed', confirmed_by = p_confirmed_by, confirmed_at = v_now
  WHERE id = p_transfer_id;

  -- 11. Order status: conditional on approval
  IF p_approve_fulfillment THEN
    UPDATE orders SET status = 'confirmed', updated_at = v_now
    WHERE id = p_order_id;
  ELSE
    UPDATE orders SET status = 'paid_pending_approval', updated_at = v_now
    WHERE id = p_order_id;
  END IF;

  -- 12. Finalize promo (payment-time effect regardless of approval)
  IF v_order.promo_code_id IS NOT NULL THEN
    UPDATE promo_reservations SET state = 'finalized'
    WHERE order_id = p_order_id AND state = 'reserved';
    IF FOUND THEN
      UPDATE promo_codes SET current_uses = current_uses + 1
      WHERE id = v_order.promo_code_id;
    END IF;
  END IF;

  RETURN jsonb_build_object(
    'confirmed', true,
    'order_total', v_order.total_amount,
    'payment_id', v_new_payment_id,
    'currency', v_transfer.currency,
    'reference_code', v_transfer.reference_code,
    'approved', p_approve_fulfillment
  );
END; $function$;

CREATE OR REPLACE FUNCTION public.reject_order_transfer_atomic(
  p_transfer_id UUID,
  p_order_id UUID,
  p_business_id UUID,
  p_reason TEXT DEFAULT 'merchant_rejected'
) RETURNS JSONB
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_order RECORD;
  v_transfer RECORD;
  v_marker RECORD;
  v_has_payment BOOLEAN := false;
  v_item RECORD;
  v_count INTEGER := 0;
BEGIN
  -- 1. Lock order FOR UPDATE
  SELECT id, status, business_id, promo_code_id, quote_request_id
  INTO v_order FROM orders WHERE id = p_order_id FOR UPDATE;

  IF NOT FOUND THEN
    RETURN jsonb_build_object('rejected', false, 'reason', 'order_not_found');
  END IF;
  IF v_order.status != 'pending' THEN
    RETURN jsonb_build_object('rejected', false, 'reason', v_order.status);
  END IF;
  IF v_order.business_id != p_business_id THEN
    RETURN jsonb_build_object('rejected', false, 'reason', 'business_mismatch');
  END IF;

  IF EXISTS (SELECT 1 FROM public.web_order_tenders WHERE order_id=p_order_id)
    AND NOT private.web_tender_marked_640(p_order_id,ARRAY['merchant_reject']) THEN
    RETURN '{"rejected":false,"reason":"managed_web_authority_required"}'::jsonb;
  END IF;

  -- 2. Lock transfer
  SELECT id, order_id, business_id, status, expires_at
  INTO v_transfer
  FROM pending_transfers
  WHERE id = p_transfer_id
  FOR UPDATE;

  IF NOT FOUND THEN
    RETURN jsonb_build_object('rejected', false, 'reason', 'transfer_not_found');
  END IF;
  IF v_transfer.status != 'pending' THEN
    RETURN jsonb_build_object('rejected', false, 'reason', 'transfer_' || v_transfer.status);
  END IF;
  IF v_transfer.order_id != p_order_id THEN
    RETURN jsonb_build_object('rejected', false, 'reason', 'transfer_order_mismatch');
  END IF;
  -- R28/B8: Exact business binding
  IF v_transfer.business_id != p_business_id THEN
    RETURN jsonb_build_object('rejected', false, 'reason', 'transfer_business_mismatch');
  END IF;

  -- 3. Lock marker
  SELECT id, reservation_class, expires_at, payment_id
  INTO v_marker
  FROM order_stock_applications
  WHERE order_id = p_order_id
  FOR UPDATE;

  -- Marker validation for bank_transfer class
  IF FOUND THEN
    IF v_marker.reservation_class = 'committed' THEN
      RETURN jsonb_build_object('rejected', false, 'reason', 'committed_not_rejectable');
    END IF;
    IF v_marker.reservation_class = 'instant' THEN
      RETURN jsonb_build_object('rejected', false, 'reason', 'instant_not_rejectable');
    END IF;
    IF v_marker.reservation_class = 'prepayment' THEN
      RETURN jsonb_build_object('rejected', false, 'reason', 'prepayment_not_rejectable');
    END IF;
    -- bank_transfer: verify deadline matches transfer
    IF v_marker.reservation_class = 'bank_transfer' THEN
      IF v_marker.expires_at IS NULL OR v_transfer.expires_at IS NULL
         OR v_marker.expires_at != v_transfer.expires_at THEN
        RETURN jsonb_build_object('rejected', false, 'reason', 'deadline_mismatch');
      END IF;
    END IF;
  END IF;
  -- If no marker found (legacy): proceed with cancel, no stock restore

  -- 4. Lock ALL linked payment rows + payment fence
  PERFORM id FROM payments
  WHERE (order_id = p_order_id OR metadata->>'order_id' = p_order_id::text)
  FOR UPDATE;

  SELECT EXISTS (
    SELECT 1 FROM payments
    WHERE (order_id = p_order_id OR metadata->>'order_id' = p_order_id::text)
      AND (
        status = 'success'
        OR (finalization_processing_at IS NOT NULL
            AND finalization_processing_at > NOW() - INTERVAL '5 minutes')
      )
  ) INTO v_has_payment;

  IF v_has_payment THEN
    RETURN jsonb_build_object('rejected', false, 'reason', 'has_successful_payment');
  END IF;

  -- ── Rejection mutations ──

  -- 5. Reject the target transfer
  UPDATE pending_transfers
  SET status = 'rejected', rejected_reason = p_reason
  WHERE id = p_transfer_id;

  -- 6. Cancel other pending order transfers
  UPDATE pending_transfers SET status = 'cancelled'
  WHERE order_id = p_order_id AND status = 'pending' AND id != p_transfer_id;

  -- 7. Void pending online payment attempts
  IF NOT private.web_tender_marked_640(p_order_id,ARRAY['merchant_reject']) THEN
    UPDATE payments
    SET status = 'failed', gateway_status = 'transfer_rejected'
    WHERE (order_id = p_order_id OR metadata->>'order_id' = p_order_id::text)
      AND status = 'pending';
  END IF;

  -- 8. Restore stock if marker exists (exact M392 pattern)
  -- Re-read marker presence (FOUND may have been clobbered by payment UPDATE above)
  PERFORM id FROM order_stock_applications WHERE order_id = p_order_id;
  IF FOUND THEN
    FOR v_item IN
      SELECT oi.product_id, oi.variant_id, oi.quantity
      FROM order_items oi
      WHERE oi.order_id = p_order_id
      ORDER BY oi.product_id, oi.variant_id NULLS FIRST
    LOOP
      IF v_item.variant_id IS NOT NULL THEN
        UPDATE product_variants
        SET stock_quantity = COALESCE(stock_quantity, 0) + v_item.quantity
        WHERE id = v_item.variant_id AND stock_quantity IS NOT NULL;
      ELSIF v_item.product_id IS NOT NULL THEN
        UPDATE products
        SET stock_quantity = COALESCE(stock_quantity, 0) + v_item.quantity
        WHERE id = v_item.product_id
          AND track_inventory = true
          AND stock_quantity IS NOT NULL;
      END IF;
      v_count := v_count + 1;
    END LOOP;

    DELETE FROM order_stock_applications WHERE order_id = p_order_id;
  END IF;

  -- 9. Release promo (canonical reserved+finalized semantics)
  IF v_order.promo_code_id IS NOT NULL THEN
    DELETE FROM promo_reservations
    WHERE order_id = p_order_id AND state = 'reserved';

    IF EXISTS (SELECT 1 FROM promo_reservations WHERE order_id = p_order_id AND state = 'finalized') THEN
      UPDATE promo_codes SET current_uses = GREATEST(current_uses - 1, 0)
      WHERE id = v_order.promo_code_id;
      DELETE FROM promo_reservations WHERE order_id = p_order_id AND state = 'finalized';
    END IF;
  END IF;

  -- 10. Cancel order
  UPDATE orders SET status = 'cancelled', updated_at = NOW() WHERE id = p_order_id;

  -- 11. Quote reversion if applicable
  IF v_order.quote_request_id IS NOT NULL THEN
    UPDATE quote_requests
    SET status = 'quoted', order_id = NULL, responded_at = NULL
    WHERE id = v_order.quote_request_id
      AND status = 'accepted';
  END IF;

  RETURN jsonb_build_object(
    'rejected', true,
    'reason', p_reason,
    'stock_restored', v_count > 0,
    'items_restored', v_count
  );
END;
$$;

CREATE OR REPLACE FUNCTION public.apply_order_stock_once(
  p_order_id UUID,
  p_payment_id UUID DEFAULT NULL,
  p_validate_sufficient BOOLEAN DEFAULT false
) RETURNS JSONB
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_order RECORD;
  v_existing RECORD;
  v_item RECORD;
  v_product RECORD;
  v_variant RECORD;
  v_count INTEGER := 0;
  v_out_of_stock TEXT[] := '{}';
  v_managed_business uuid;
  v_managed boolean := false;
BEGIN
  SELECT business_id INTO v_managed_business FROM public.web_order_tenders WHERE order_id=p_order_id;
  IF FOUND THEN
    PERFORM private.web_tender_require_rc_640();
    PERFORM accounting_private.accounting_business_lock(v_managed_business);
    v_managed:=true;
  END IF;
  -- 1. Lock order row (serializes all stock operations for this order)
  SELECT id, status, payment_id, payment_due
  INTO v_order FROM orders WHERE id = p_order_id FOR UPDATE;

  IF NOT FOUND THEN
    RETURN jsonb_build_object('applied', false, 'reason', 'order_not_found');
  END IF;

  -- 2. Reject cancelled orders (cleanup already restored stock)
  IF v_order.status = 'cancelled' THEN
    RETURN jsonb_build_object('applied', false, 'reason', 'order_cancelled');
  END IF;

  -- M400: fail closed on an established canonical payment BEFORE any stock,
  -- marker, transfer, or order-state mutation. Returning JSON does not roll
  -- back prior statements, so this check must be early.
  IF p_payment_id IS NOT NULL
     AND v_order.payment_id IS NOT NULL
     AND v_order.payment_id != p_payment_id THEN
    RETURN jsonb_build_object('applied', false, 'reason', 'payment_link_conflict');
  END IF;

  -- 3. Validate payment->order relationship AND payment success when payment_id is supplied.
  IF p_payment_id IS NOT NULL THEN
    PERFORM id FROM payments
    WHERE id = p_payment_id
      AND (order_id = p_order_id OR metadata->>'order_id' = p_order_id::text);
    IF NOT FOUND THEN
      RETURN jsonb_build_object('applied', false, 'reason', 'payment_order_mismatch');
    END IF;
    PERFORM id FROM payments
    WHERE id = p_payment_id AND status = 'success';
    IF NOT FOUND THEN
      RETURN jsonb_build_object('applied', false, 'reason', 'payment_not_successful');
    END IF;
  END IF;

  -- M606 (pay on delivery, PS4): an unpaid pay-on-delivery order may leave 'pending' only with a
  -- successful payment of this order (checked just above). Without one, the status guard refuses.
  IF p_payment_id IS NOT NULL AND v_order.payment_due IS NOT NULL AND v_order.status = 'pending' THEN
    PERFORM private.pod_allow_status_change_606(p_order_id);
  END IF;

  IF v_managed AND EXISTS (SELECT 1 FROM public.web_order_tenders t WHERE t.order_id=p_order_id AND t.state='bank_paid') THEN
    IF EXISTS (SELECT 1 FROM public.web_order_tenders t JOIN public.order_stock_applications m ON m.order_id=t.order_id
      WHERE t.order_id=p_order_id AND t.winner_payment_id=p_payment_id AND m.payment_id=p_payment_id
        AND m.reservation_class='committed' AND v_order.payment_id=p_payment_id) THEN
      RETURN jsonb_build_object('applied',true,'already_applied',true,'order_confirmed',v_order.status='confirmed');
    END IF;
    RETURN jsonb_build_object('applied',false,'reason','managed_web_authority_required');
  END IF;
  IF v_managed AND NOT private.web_tender_card_winner_640(p_order_id,p_payment_id) THEN
    RETURN jsonb_build_object('applied',false,'reason','managed_web_authority_required');
  END IF;

  -- 4. Check order-level marker
  SELECT id, reservation_class, expires_at, payment_id
  INTO v_existing
  FROM order_stock_applications
  WHERE order_id = p_order_id
  FOR UPDATE;

  IF FOUND THEN
    IF v_existing.reservation_class = 'committed' THEN
      IF p_payment_id IS NOT NULL AND v_existing.payment_id = p_payment_id THEN
        -- Idempotent replay: same payment committed again
        -- M400: Payment-link convergence — repair NULL orders.payment_id
        IF p_payment_id IS NOT NULL THEN
          UPDATE orders SET payment_id = p_payment_id, updated_at = NOW()
          WHERE id = p_order_id AND (payment_id IS NULL OR payment_id = p_payment_id);
          -- Verify convergence: if a DIFFERENT payment already won, fail closed
          PERFORM id FROM orders WHERE id = p_order_id
            AND payment_id IS NOT NULL AND payment_id != p_payment_id;
          IF FOUND THEN
            RETURN jsonb_build_object('applied', false, 'reason', 'payment_link_conflict');
          END IF;
        END IF;
        IF v_managed THEN
          DELETE FROM private.web_tender_write_marks_640 WHERE txid=txid_current() AND order_id=p_order_id AND purpose='card_winner';
        END IF;
        RETURN jsonb_build_object('applied', true, 'already_applied', true,
          'order_confirmed', true);
      ELSIF p_payment_id IS NOT NULL AND v_existing.payment_id IS NOT NULL
            AND v_existing.payment_id != p_payment_id THEN
        RETURN jsonb_build_object('applied', false, 'reason', 'payment_conflict');
      ELSIF p_payment_id IS NULL THEN
        RETURN jsonb_build_object('applied', false, 'reason', 'committed_no_winner');
      ELSE
        RETURN jsonb_build_object('applied', false, 'reason', 'committed_no_winner');
      END IF;
    ELSE
      -- Non-committed marker (instant, bank_transfer, prepayment)
      IF p_payment_id IS NOT NULL THEN
        IF v_existing.payment_id IS NOT NULL AND v_existing.payment_id != p_payment_id THEN
          RETURN jsonb_build_object('applied', false, 'reason', 'payment_conflict');
        END IF;

        UPDATE order_stock_applications
        SET reservation_class = 'committed', expires_at = NULL, payment_id = p_payment_id
        WHERE order_id = p_order_id;

        UPDATE pending_transfers SET status = 'cancelled'
        WHERE order_id = p_order_id AND status = 'pending';

        IF v_order.status = 'pending' THEN
          UPDATE orders SET status = 'confirmed', updated_at = NOW()
          WHERE id = p_order_id AND status = 'pending';
        END IF;

        -- M400: Payment-link convergence — set orders.payment_id
        IF p_payment_id IS NOT NULL THEN
          UPDATE orders SET payment_id = p_payment_id, updated_at = NOW()
          WHERE id = p_order_id AND (payment_id IS NULL OR payment_id = p_payment_id);
          -- Verify convergence: if a DIFFERENT payment already won, fail closed
          PERFORM id FROM orders WHERE id = p_order_id
            AND payment_id IS NOT NULL AND payment_id != p_payment_id;
          IF FOUND THEN
            RETURN jsonb_build_object('applied', false, 'reason', 'payment_link_conflict');
          END IF;
        END IF;

        IF v_managed THEN
          DELETE FROM private.web_tender_write_marks_640 WHERE txid=txid_current() AND order_id=p_order_id AND purpose='card_winner';
        END IF;
        RETURN jsonb_build_object('applied', true, 'already_applied', true,
          'order_confirmed', true);
      ELSE
        IF v_order.status = 'pending' THEN
          UPDATE orders SET status = 'confirmed', updated_at = NOW()
          WHERE id = p_order_id AND status = 'pending';
          RETURN jsonb_build_object('applied', true, 'already_applied', true,
            'order_confirmed', true);
        END IF;
        RETURN jsonb_build_object('applied', true, 'already_applied', true,
          'order_confirmed', false);
      END IF;
    END IF;
  END IF;

  -- 5. Lock inventory deterministically + validate + decrement
  FOR v_item IN
    SELECT oi.product_id, oi.variant_id, oi.quantity
    FROM order_items oi
    WHERE oi.order_id = p_order_id
    ORDER BY oi.product_id, oi.variant_id NULLS FIRST
  LOOP
    IF v_item.variant_id IS NOT NULL THEN
      SELECT pv.id, pv.stock_quantity
      INTO v_variant
      FROM product_variants pv
      WHERE pv.id = v_item.variant_id
      FOR UPDATE;

      IF FOUND AND v_variant.stock_quantity IS NOT NULL THEN
        IF p_validate_sufficient AND v_variant.stock_quantity < v_item.quantity THEN
          v_out_of_stock := array_append(v_out_of_stock,
            COALESCE((SELECT name FROM products WHERE id = v_item.product_id), 'Unknown'));
        ELSE
          UPDATE product_variants
          SET stock_quantity = GREATEST(0, stock_quantity - v_item.quantity)
          WHERE id = v_item.variant_id;
        END IF;
      END IF;
    ELSIF v_item.product_id IS NOT NULL THEN
      SELECT p.id, p.stock_quantity, p.track_inventory, p.name
      INTO v_product
      FROM products p
      WHERE p.id = v_item.product_id
      FOR UPDATE;

      IF FOUND AND v_product.track_inventory AND v_product.stock_quantity IS NOT NULL THEN
        IF p_validate_sufficient AND v_product.stock_quantity < v_item.quantity THEN
          v_out_of_stock := array_append(v_out_of_stock, COALESCE(v_product.name, 'Unknown'));
        ELSE
          UPDATE products
          SET stock_quantity = GREATEST(0, stock_quantity - v_item.quantity)
          WHERE id = v_item.product_id;
        END IF;
      END IF;
    END IF;

    v_count := v_count + 1;
  END LOOP;

  -- 6. If stock validation was requested and items are out of stock, roll back
  IF p_validate_sufficient AND array_length(v_out_of_stock, 1) > 0 THEN
    RAISE EXCEPTION 'insufficient_stock:%', array_to_string(v_out_of_stock, ',');
  END IF;

  -- 7. Insert order-level marker
  IF p_payment_id IS NOT NULL THEN
    INSERT INTO order_stock_applications (order_id, payment_id, item_count, reservation_class, expires_at)
    VALUES (p_order_id, p_payment_id, v_count, 'committed', NULL);

    UPDATE pending_transfers SET status = 'cancelled'
    WHERE order_id = p_order_id AND status = 'pending';
  ELSE
    INSERT INTO order_stock_applications (order_id, payment_id, item_count)
    VALUES (p_order_id, p_payment_id, v_count);
  END IF;

  -- 8. Confirm order + set payment_id when payment-confirmed
  IF p_payment_id IS NOT NULL AND v_order.status = 'pending' THEN
    UPDATE orders SET status = 'confirmed', updated_at = NOW()
    WHERE id = p_order_id AND status = 'pending';
  END IF;

  -- M400: Payment-link convergence — set orders.payment_id for fresh winner
  IF p_payment_id IS NOT NULL THEN
    UPDATE orders SET payment_id = p_payment_id, updated_at = NOW()
    WHERE id = p_order_id AND (payment_id IS NULL OR payment_id = p_payment_id);
    -- Verify convergence: if a DIFFERENT payment already won, fail closed
    PERFORM id FROM orders WHERE id = p_order_id
      AND payment_id IS NOT NULL AND payment_id != p_payment_id;
    IF FOUND THEN
      RETURN jsonb_build_object('applied', false, 'reason', 'payment_link_conflict');
    END IF;
  END IF;

  RETURN jsonb_build_object('applied', true, 'already_applied', false, 'items', v_count,
    'order_confirmed', (p_payment_id IS NOT NULL AND v_order.status = 'pending'));
END;
$$;

CREATE OR REPLACE FUNCTION public.approve_paid_order(
  p_order_id UUID,
  p_business_id UUID,
  p_approved_by UUID
) RETURNS JSONB
LANGUAGE plpgsql SECURITY DEFINER SET search_path = public
AS $$
DECLARE v_order RECORD; v_payment RECORD; v_now TIMESTAMPTZ := NOW();
BEGIN
  SELECT id, status, business_id INTO v_order
  FROM orders WHERE id = p_order_id FOR UPDATE;

  IF NOT FOUND THEN RETURN '{"approved":false,"reason":"not_found"}'::jsonb; END IF;
  IF v_order.business_id != p_business_id THEN RETURN '{"approved":false,"reason":"business_mismatch"}'::jsonb; END IF;
  IF v_order.status != 'paid_pending_approval' THEN
    RETURN jsonb_build_object('approved', false, 'reason', 'status_' || v_order.status);
  END IF;

  IF EXISTS (SELECT 1 FROM public.web_order_tenders WHERE order_id=p_order_id)
    AND NOT private.web_tender_marked_640(p_order_id,ARRAY['bank_approve']) THEN
    RETURN '{"approved":false,"reason":"managed_web_authority_required"}'::jsonb;
  END IF;

  -- Verify successful direct payment exists
  SELECT id INTO v_payment FROM payments
  WHERE order_id = p_order_id AND business_id = p_business_id
    AND gateway = 'direct' AND status = 'success'
    AND (metadata->>'_direct_transfer')::boolean = true
  LIMIT 1;
  IF NOT FOUND THEN RETURN '{"approved":false,"reason":"no_verified_payment"}'::jsonb; END IF;

  -- Verify committed stock marker with matching payment
  IF NOT EXISTS (
    SELECT 1 FROM order_stock_applications
    WHERE order_id = p_order_id AND reservation_class = 'committed'
      AND payment_id = v_payment.id
  ) THEN RETURN '{"approved":false,"reason":"no_committed_stock"}'::jsonb; END IF;

  UPDATE orders SET status = 'confirmed', updated_at = v_now
  WHERE id = p_order_id AND status = 'paid_pending_approval';

  RETURN jsonb_build_object('approved', true, 'order_id', p_order_id, 'payment_id', v_payment.id);
END; $$;

CREATE OR REPLACE FUNCTION public.reject_paid_order(
  p_order_id UUID,
  p_business_id UUID,
  p_rejected_by UUID,
  p_reason TEXT DEFAULT 'merchant_rejected'
) RETURNS JSONB
LANGUAGE plpgsql SECURITY DEFINER SET search_path = public
AS $$
DECLARE
  v_order RECORD; v_payment RECORD; v_item RECORD;
  v_count INTEGER := 0; v_now TIMESTAMPTZ := NOW();
BEGIN
  SELECT id, status, business_id, promo_code_id INTO v_order
  FROM orders WHERE id = p_order_id FOR UPDATE;

  IF NOT FOUND THEN RETURN '{"rejected":false,"reason":"not_found"}'::jsonb; END IF;
  IF v_order.business_id != p_business_id THEN RETURN '{"rejected":false,"reason":"business_mismatch"}'::jsonb; END IF;
  IF v_order.status != 'paid_pending_approval' THEN
    RETURN jsonb_build_object('rejected', false, 'reason', 'status_' || v_order.status);
  END IF;

  IF EXISTS (SELECT 1 FROM public.web_order_tenders WHERE order_id=p_order_id)
    AND NOT private.web_tender_marked_640(p_order_id,ARRAY['bank_paid_reject']) THEN
    RETURN '{"rejected":false,"reason":"managed_web_authority_required"}'::jsonb;
  END IF;

  -- Find the successful direct payment
  SELECT id, amount, currency INTO v_payment FROM payments
  WHERE order_id = p_order_id AND business_id = p_business_id
    AND gateway = 'direct' AND status = 'success'
    AND (metadata->>'_direct_transfer')::boolean = true
  LIMIT 1;
  IF NOT FOUND THEN RETURN '{"rejected":false,"reason":"no_direct_payment"}'::jsonb; END IF;

  -- Cancel order
  UPDATE orders SET status = 'cancelled', updated_at = v_now
  WHERE id = p_order_id AND status = 'paid_pending_approval';

  -- Restore inventory (same pattern as cancel_stale_order_atomic)
  FOR v_item IN
    SELECT oi.product_id, oi.variant_id, oi.quantity FROM order_items oi
    WHERE oi.order_id = p_order_id ORDER BY oi.product_id, oi.variant_id NULLS FIRST
  LOOP
    IF v_item.variant_id IS NOT NULL THEN
      UPDATE product_variants SET stock_quantity = COALESCE(stock_quantity, 0) + v_item.quantity
      WHERE id = v_item.variant_id AND stock_quantity IS NOT NULL;
    ELSIF v_item.product_id IS NOT NULL THEN
      UPDATE products SET stock_quantity = COALESCE(stock_quantity, 0) + v_item.quantity
      WHERE id = v_item.product_id AND track_inventory = true AND stock_quantity IS NOT NULL;
    END IF;
    v_count := v_count + 1;
  END LOOP;

  -- Remove stock marker
  DELETE FROM order_stock_applications WHERE order_id = p_order_id;

  -- Release promo (undo finalization from confirm step 12)
  IF v_order.promo_code_id IS NOT NULL THEN
    UPDATE promo_reservations SET state = 'released'
    WHERE order_id = p_order_id AND state = 'finalized';
    IF FOUND THEN
      UPDATE promo_codes SET current_uses = GREATEST(0, current_uses - 1)
      WHERE id = v_order.promo_code_id;
    END IF;
  END IF;

  -- Record merchant refund obligation (Option X: existing refunds ledger)
  -- Lifetime unique index prevents duplicates across all obligation states.
  -- Status 'merchant_obligation' is never claimed by claim_refund_dispatch (only 'pending').
  IF private.web_tender_marked_640(p_order_id,ARRAY['bank_paid_reject']) AND EXISTS (
      SELECT 1 FROM public.payments p WHERE p.id=v_payment.id AND p.tax_allocation IS NOT NULL) THEN
    -- M644 already reserved and converted the exact canonical M532 refund
    -- inside this locked transaction. Never insert a second raw obligation.
    IF NOT EXISTS (SELECT 1 FROM public.refunds r JOIN public.merchant_tax_refund_ledger l ON l.refund_id=r.id
      WHERE r.payment_id=v_payment.id AND r.business_id=p_business_id AND r.amount=v_payment.amount
        AND r.gateway='direct' AND r.status='merchant_obligation' AND r.refund_type='full'
        AND r.initiated_by=p_rejected_by AND r.initiated_by_role='business' AND r.reason=p_reason
        AND r.is_direct_split IS FALSE AND r.provider_refund_id IS NULL AND r.dispatched_at IS NULL
        AND l.payment_id=r.payment_id AND l.business_id=r.business_id AND l.allocation=r.tax_allocation) THEN
      RAISE EXCEPTION 'managed_web_tax_obligation_missing';
    END IF;
  ELSE
    INSERT INTO refunds (
      payment_id, business_id, amount, reason, status, gateway,
      refund_type, initiated_by, initiated_by_role
    ) VALUES (
      v_payment.id, p_business_id,
      v_payment.amount::numeric,
      p_reason, 'merchant_obligation', 'direct',
      'full', p_rejected_by, 'business'
    );
  END IF;

  RETURN jsonb_build_object(
    'rejected', true, 'stock_restored', v_count,
    'promo_released', (v_order.promo_code_id IS NOT NULL),
    'refund_obligation', true, 'payment_id', v_payment.id
  );
END; $$;

CREATE OR REPLACE FUNCTION public.guard_fee_policy_immutability()
RETURNS TRIGGER AS $$
BEGIN
  -- fee_policy_version is immutable for ALL rows after creation
  IF OLD.fee_policy_version IS DISTINCT FROM NEW.fee_policy_version THEN
    RAISE EXCEPTION 'fee_policy_version is immutable after creation';
  END IF;

  -- For v1 rows: full fee-authority binding is immutable
  IF OLD.fee_policy_version >= 1 THEN
    IF NEW.config_version_id IS DISTINCT FROM OLD.config_version_id THEN
      RAISE EXCEPTION 'config_version_id is immutable for fee-policy-active payments';
    END IF;
    IF NEW.transaction_category IS DISTINCT FROM OLD.transaction_category THEN
      RAISE EXCEPTION 'transaction_category is immutable for fee-policy-active payments';
    END IF;
    IF NEW.fee_basis IS DISTINCT FROM OLD.fee_basis THEN
      RAISE EXCEPTION 'fee_basis is immutable for fee-policy-active payments';
    END IF;
    IF NEW.amount IS DISTINCT FROM OLD.amount THEN
      RAISE EXCEPTION 'amount is immutable for fee-policy-active payments';
    END IF;
    IF NEW.currency IS DISTINCT FROM OLD.currency THEN
      RAISE EXCEPTION 'currency is immutable for fee-policy-active payments';
    END IF;
  END IF;

  -- v0 rows cannot acquire a config_version_id after creation
  IF OLD.fee_policy_version = 0 AND OLD.config_version_id IS NULL
     AND NEW.config_version_id IS NOT NULL THEN
    RAISE EXCEPTION 'v0 payments cannot acquire config_version_id';
  END IF;

  -- provider_init_state exact forward graph:
  -- NULL → pre_dispatch → dispatched → provider_confirmed (or NULL unchanged)
  -- Any other transition is rejected.
  -- Uses explicit NULL-safe branching to avoid SQL three-valued logic fall-through
  -- where nullable OLD.x = 'value' yields NULL instead of FALSE.
  IF OLD.provider_init_state IS DISTINCT FROM NEW.provider_init_state THEN
    IF    OLD.provider_init_state IS NULL          AND NEW.provider_init_state = 'pre_dispatch'      THEN NULL; -- allowed
    ELSIF OLD.provider_init_state = 'pre_dispatch' AND NEW.provider_init_state = 'dispatched'        THEN NULL; -- allowed
    ELSIF OLD.provider_init_state = 'dispatched'   AND NEW.provider_init_state = 'provider_confirmed' THEN NULL; -- allowed
    ELSE
      -- M644 direct merchant receipt has no provider dispatch. Only the exact
      -- owner-only accepted-proof transaction may complete the M532 tax ledger.
      IF current_user='postgres' THEN
        IF OLD.provider_init_state='pre_dispatch' AND NEW.provider_init_state='provider_confirmed'
          AND OLD.status='pending' AND NEW.status='success' AND NEW.gateway_status='merchant_confirmed'
          AND OLD.gateway='direct' AND NEW.gateway='direct'
          AND OLD.payment_method='bank_transfer' AND NEW.payment_method='bank_transfer'
          AND OLD.id=NEW.id AND OLD.business_id=NEW.business_id AND OLD.order_id=NEW.order_id
          AND OLD.gateway_reference=NEW.gateway_reference AND OLD.amount=NEW.amount AND OLD.currency=NEW.currency
          AND OLD.metadata->>'_direct_transfer'='true' AND NEW.metadata->>'_direct_transfer'='true'
          AND OLD.metadata->>'pending_transfer_id'=NEW.metadata->>'pending_transfer_id'
          AND OLD.metadata->>'transfer_reference'=NEW.metadata->>'transfer_reference'
          AND OLD.tax_allocation IS NOT NULL AND NEW.tax_allocation=OLD.tax_allocation
          AND OLD.tax_fee_basis IS NOT NULL AND NEW.tax_fee_basis=OLD.tax_fee_basis
          AND NEW.fee_basis IS NOT DISTINCT FROM OLD.fee_basis
          AND OLD.tax_fee_basis->'feeTotal'='0'::jsonb AND OLD.tax_fee_basis->'totalMinor'='0'::jsonb
          AND NEW.gateway_fee=0 AND NEW.paid_at IS NOT NULL
          AND private.web_tender_marked_640(OLD.order_id,ARRAY['bank_winner'])
          AND EXISTS (
            SELECT 1 FROM public.merchant_tax_payment_ledger l
            JOIN public.web_order_tenders t ON t.order_id=l.entity_id AND t.business_id=l.business_id
            JOIN public.web_order_bank_offers o ON o.order_id=t.order_id AND o.business_id=t.business_id AND o.revision=t.revision
            JOIN private.web_bank_proofs_644 proof ON proof.id=o.accepted_proof_id AND proof.offer_id=o.id
              AND proof.business_id=o.business_id AND proof.order_id=o.order_id
            JOIN public.pending_transfers pt ON pt.id=o.transfer_id AND pt.order_id=o.order_id AND pt.business_id=o.business_id
            WHERE l.payment_id=OLD.id AND l.business_id=OLD.business_id AND l.entity_kind='order'
              AND l.entity_id=OLD.order_id AND l.allocation=OLD.tax_allocation AND l.fee_basis=OLD.tax_fee_basis
              AND l.intent_reference=OLD.gateway_reference AND l.released_at IS NULL
              AND t.method='bank_transfer' AND t.state='open' AND t.winner_payment_id IS NULL AND o.state='open'
              AND o.expires_at=t.bank_deadline AND proof.accepted_at<o.expires_at
              AND pt.status='pending' AND pt.proof_protected IS TRUE AND pt.proof_submitted_at=proof.accepted_at
              AND pt.expires_at=o.expires_at AND pt.reference_code=o.reference_code AND pt.expected_amount=o.expected_amount
              AND pt.currency=o.currency AND o.transfer_id::text=OLD.metadata->>'pending_transfer_id'
              AND o.reference_code=OLD.metadata->>'transfer_reference' AND OLD.gateway_reference='transfer:'||o.reference_code
              AND o.expected_amount=OLD.amount*100 AND o.currency=OLD.currency
          ) THEN
          RETURN NEW;
        END IF;
      END IF;
      RAISE EXCEPTION 'Invalid provider_init_state transition: % → %', OLD.provider_init_state, NEW.provider_init_state;
    END IF;
  END IF;

  RETURN NEW;
END;
$$ LANGUAGE plpgsql;

ALTER FUNCTION private.web_bank_storage_guard_644() OWNER TO postgres;
REVOKE ALL ON FUNCTION private.web_bank_storage_guard_644() FROM PUBLIC,anon,authenticated,service_role;
ALTER FUNCTION private.web_bank_credential_issue_644(uuid,uuid,uuid,uuid,text,boolean) OWNER TO postgres;
REVOKE ALL ON FUNCTION private.web_bank_credential_issue_644(uuid,uuid,uuid,uuid,text,boolean) FROM PUBLIC,anon,authenticated,service_role;
ALTER FUNCTION private.web_bank_credential_valid_644(uuid,uuid,uuid,text) OWNER TO postgres;
REVOKE ALL ON FUNCTION private.web_bank_credential_valid_644(uuid,uuid,uuid,text) FROM PUBLIC,anon,authenticated,service_role;
ALTER FUNCTION private.web_bank_receipt_644(uuid,uuid,uuid,text,uuid) OWNER TO postgres;
REVOKE ALL ON FUNCTION private.web_bank_receipt_644(uuid,uuid,uuid,text,uuid) FROM PUBLIC,anon,authenticated,service_role;
ALTER FUNCTION private.web_bank_lock_offer_644(uuid,uuid,integer,uuid) OWNER TO postgres;
REVOKE ALL ON FUNCTION private.web_bank_lock_offer_644(uuid,uuid,integer,uuid) FROM PUBLIC,anon,authenticated,service_role;
ALTER FUNCTION private.web_bank_upload_admit_644(uuid,uuid,integer,uuid,uuid,text,uuid,text,text,integer) OWNER TO postgres;
REVOKE ALL ON FUNCTION private.web_bank_upload_admit_644(uuid,uuid,integer,uuid,uuid,text,uuid,text,text,integer) FROM PUBLIC,anon,authenticated,service_role;
ALTER FUNCTION private.web_bank_upload_lease_644(uuid,uuid,integer,uuid,uuid,text,uuid,uuid) OWNER TO postgres;
REVOKE ALL ON FUNCTION private.web_bank_upload_lease_644(uuid,uuid,integer,uuid,uuid,text,uuid,uuid) FROM PUBLIC,anon,authenticated,service_role;
ALTER FUNCTION private.web_bank_proof_accept_644(uuid,uuid,integer,uuid,uuid,text,uuid,text,uuid,uuid,uuid,text,text,text,integer) OWNER TO postgres;
REVOKE ALL ON FUNCTION private.web_bank_proof_accept_644(uuid,uuid,integer,uuid,uuid,text,uuid,text,uuid,uuid,uuid,text,text,text,integer) FROM PUBLIC,anon,authenticated,service_role;
ALTER FUNCTION private.web_bank_resolve_644(uuid,uuid,integer,uuid,uuid,uuid,uuid,text,boolean,text) OWNER TO postgres;
REVOKE ALL ON FUNCTION private.web_bank_resolve_644(uuid,uuid,integer,uuid,uuid,uuid,uuid,text,boolean,text) FROM PUBLIC,anon,authenticated,service_role;
ALTER FUNCTION private.web_bank_proof_view_644(uuid,uuid,uuid,uuid,uuid) OWNER TO postgres;
REVOKE ALL ON FUNCTION private.web_bank_proof_view_644(uuid,uuid,uuid,uuid,uuid) FROM PUBLIC,anon,authenticated,service_role;
ALTER FUNCTION private.web_bank_late_disposition_644(uuid,uuid,uuid,uuid,uuid,text,bigint,text,uuid) OWNER TO postgres;
REVOKE ALL ON FUNCTION private.web_bank_late_disposition_644(uuid,uuid,uuid,uuid,uuid,text,bigint,text,uuid) FROM PUBLIC,anon,authenticated,service_role;
ALTER FUNCTION private.web_card_bind_account_644(uuid,uuid,integer,uuid,uuid,text,text,uuid,text) OWNER TO postgres;
REVOKE ALL ON FUNCTION private.web_card_bind_account_644(uuid,uuid,integer,uuid,uuid,text,text,uuid,text) FROM PUBLIC,anon,authenticated,service_role;
ALTER FUNCTION private.web_card_bind_reference_644(uuid,uuid,integer,uuid,uuid,text,text,text,text) OWNER TO postgres;
REVOKE ALL ON FUNCTION private.web_card_bind_reference_644(uuid,uuid,integer,uuid,uuid,text,text,text,text) FROM PUBLIC,anon,authenticated,service_role;
ALTER FUNCTION private.web_card_terminal_observe_644(uuid,uuid,integer,uuid,uuid,text,text,text,text,numeric,text,uuid,text,timestamptz,text) OWNER TO postgres;
REVOKE ALL ON FUNCTION private.web_card_terminal_observe_644(uuid,uuid,integer,uuid,uuid,text,text,text,text,numeric,text,uuid,text,timestamptz,text) FROM PUBLIC,anon,authenticated,service_role;
ALTER FUNCTION private.web_bank_fulfill_644(uuid,uuid,uuid,uuid,uuid,uuid,text,text) OWNER TO postgres;
REVOKE ALL ON FUNCTION private.web_bank_fulfill_644(uuid,uuid,uuid,uuid,uuid,uuid,text,text) FROM PUBLIC,anon,authenticated,service_role;

DO $m644_after$
DECLARE v record; p pg_catalog.pg_proc%ROWTYPE;
BEGIN
  FOR v IN SELECT * FROM (VALUES
    ('private.web_tender_transfer_guard_640()',ARRAY['8688fce9890dbe8ac8d7a49e1308a1f60e5530977a3af93881ecc09c822dfadf']::text[]),
    ('private.web_tender_stock_guard_640()',ARRAY['767c519f528256ab6476170418ada46375e3c363e2d02f93a42054dd8bea817f']::text[]),
    ('private.web_tender_order_guard_640()',ARRAY['863957171dafc7f3094dc3374240f12b73e8e40835c1d6549c9b3a60e6d169cd']::text[]),
    ('private.web_tender_payment_guard_640()',ARRAY['5ffba566a715e87ef9ee4213cadf9927ccbe2c644617b4841f9846c086004ce6']::text[]),
    ('private.web_tender_bound_payment_640()',ARRAY['15a27377f369ff9381cff2379b80a98d8cd0083b2c3ae92e9e2604c12c7a23c8']::text[]),
    ('private.web_tender_dispatch_card_640(uuid,uuid,integer,uuid)',ARRAY['a6371fd6ac56c06d4bcc651b17a8cd4df2a5a5bac4136cd9d13e6cdfae5d9c57']::text[]),
    ('private.web_tender_terminal_card_640(uuid,uuid,integer,uuid)',ARRAY['9a942dc13de5866d297da233368e12b93991192362bd882ad61608fab4a7e6b2']::text[]),
    ('public.confirm_order_transfer_atomic(uuid,uuid,uuid,uuid,boolean)',ARRAY['76e5d7962b9498843949e07963f71774a01be5ec615e4bd6db96a715d48214ae']::text[]),
    ('public.reject_order_transfer_atomic(uuid,uuid,uuid,text)',ARRAY['8d8808cf85488ff66c0b966b92f343d362af6117fd4cab729d984c8a9949ca32']::text[]),
    ('public.apply_order_stock_once(uuid,uuid,boolean)',ARRAY['9e7a0e21e76bd0211f644696db7c0cabef51ad7ce5f852aa23348cae8e60e77d']::text[]),
    ('public.approve_paid_order(uuid,uuid,uuid)',ARRAY['9e29af30e4b366e966109ae5fbf82327b8f93f859345af919f1fea8c468f1257']::text[]),
    ('public.reject_paid_order(uuid,uuid,uuid,text)',ARRAY['ce7ae159faab36c176ad8a555d3172cbf739fb10dbe17c29526b24626e2d03d5']::text[])
  ) AS x(signature,hashes) LOOP
    SELECT * INTO STRICT p FROM pg_catalog.pg_proc WHERE oid=v.signature::regprocedure;
    IF NOT (pg_catalog.encode(pg_catalog.sha256(pg_catalog.convert_to(p.prosrc,'UTF8')),'hex')=ANY(v.hashes))
      OR NOT p.prosecdef OR p.proowner<>'postgres'::regrole
      OR p.proconfig IS DISTINCT FROM (CASE WHEN v.signature LIKE 'public.%' THEN ARRAY['search_path=public'] ELSE ARRAY['search_path=""'] END)
      OR p.provolatile<>'v' OR p.proparallel<>'u' OR p.proisstrict OR p.proleakproof
      OR pg_catalog.has_function_privilege('anon',p.oid,'EXECUTE')
      OR pg_catalog.has_function_privilege('authenticated',p.oid,'EXECUTE')
      OR pg_catalog.has_function_privilege('service_role',p.oid,'EXECUTE') IS DISTINCT FROM (v.signature LIKE 'public.%')
      OR EXISTS (SELECT 1 FROM pg_catalog.aclexplode(COALESCE(p.proacl,pg_catalog.acldefault('f',p.proowner))) a
        WHERE (a.grantee<>p.proowner AND (v.signature NOT LIKE 'public.%' OR a.grantee<>'service_role'::regrole)) OR a.is_grantable)
    THEN RAISE EXCEPTION 'M644 authority drift: %',v.signature; END IF;
  END LOOP;
END $m644_after$;
DO $m644_fee_after$
DECLARE p pg_catalog.pg_proc%ROWTYPE;
BEGIN
  SELECT * INTO STRICT p FROM pg_catalog.pg_proc WHERE oid='public.guard_fee_policy_immutability()'::regprocedure;
  IF pg_catalog.encode(pg_catalog.sha256(pg_catalog.convert_to(p.prosrc,'UTF8')),'hex') NOT IN ('bbb6c80b4a34c1cce46d7d8b79704de5b5e67813e51d3790fa004d72270e5489')
    OR p.prosecdef OR p.proowner<>'postgres'::regrole OR p.proconfig IS NOT NULL
    OR (SELECT pg_catalog.jsonb_agg(pg_catalog.to_jsonb(a) ORDER BY a.grantor,a.grantee,a.privilege_type,a.is_grantable)
        FROM pg_catalog.aclexplode(COALESCE(p.proacl,pg_catalog.acldefault('f',p.proowner))) a)
       IS DISTINCT FROM (SELECT pg_catalog.jsonb_agg(pg_catalog.to_jsonb(a) ORDER BY a.grantor,a.grantee,a.privilege_type,a.is_grantable)
        FROM pg_catalog.aclexplode(pg_catalog.acldefault('f',p.proowner)) a)
    OR p.provolatile<>'v' OR p.proparallel<>'u' OR p.proisstrict OR p.proleakproof
  THEN RAISE EXCEPTION 'M644 fee policy invoker drift'; END IF;
END $m644_fee_after$;

DO $m644_private$
DECLARE p record; v_expected_path text[];
BEGIN
  IF pg_catalog.has_schema_privilege('anon','extensions','CREATE')
    OR pg_catalog.has_schema_privilege('authenticated','extensions','CREATE')
    OR pg_catalog.has_schema_privilege('service_role','extensions','CREATE')
    OR EXISTS (SELECT 1 FROM pg_namespace n,LATERAL aclexplode(COALESCE(n.nspacl,acldefault('n',n.nspowner))) a
      WHERE n.nspname='extensions' AND a.grantee=0 AND a.privilege_type='CREATE')
  THEN RAISE EXCEPTION 'M644 extensions schema must not be app-writable'; END IF;
  FOR p IN SELECT q.oid,q.proname,q.proconfig,q.prosecdef,q.proowner
    FROM pg_catalog.pg_proc q JOIN pg_catalog.pg_namespace n ON n.oid=q.pronamespace
    WHERE n.nspname='private' AND (q.proname LIKE 'web_bank_%_644' OR q.proname LIKE 'web_card_%_644')
  LOOP
    v_expected_path:=CASE WHEN p.proname='web_bank_upload_admit_644'
      THEN ARRAY['search_path=pg_catalog, extensions']::text[] ELSE ARRAY['search_path=""']::text[] END;
    IF NOT p.prosecdef OR p.proowner<>'postgres'::regrole OR p.proconfig IS DISTINCT FROM v_expected_path
      OR pg_catalog.has_function_privilege('anon',p.oid,'EXECUTE')
      OR pg_catalog.has_function_privilege('authenticated',p.oid,'EXECUTE')
      OR pg_catalog.has_function_privilege('service_role',p.oid,'EXECUTE')
      OR EXISTS (SELECT 1 FROM pg_catalog.aclexplode(COALESCE((SELECT proacl FROM pg_proc WHERE oid=p.oid),
        pg_catalog.acldefault('f',p.proowner))) a WHERE a.grantee<>p.proowner OR a.is_grantable)
    THEN RAISE EXCEPTION 'M644 unexpected admission or authority attributes: %',p.proname; END IF;
  END LOOP;
END $m644_private$;
DO $m644_storage$
DECLARE t record; r text;
BEGIN
  FOR t IN SELECT c.oid,c.relname,c.relrowsecurity FROM pg_class c JOIN pg_namespace n ON n.oid=c.relnamespace
    WHERE n.nspname='private' AND c.relkind='r' AND (c.relname LIKE 'web_bank_%_644' OR c.relname LIKE 'web_card_%_644')
  LOOP
    IF NOT t.relrowsecurity THEN RAISE EXCEPTION 'M644 private table RLS missing: %',t.relname; END IF;
    FOREACH r IN ARRAY ARRAY['anon','authenticated','service_role'] LOOP
      IF has_table_privilege(r,t.oid,'SELECT,INSERT,UPDATE,DELETE,TRUNCATE,REFERENCES,TRIGGER') THEN
        RAISE EXCEPTION 'M644 private table grant drift: %',t.relname;
      END IF;
    END LOOP;
  END LOOP;
  IF NOT EXISTS (SELECT 1 FROM pg_class WHERE oid='storage.objects'::regclass AND relrowsecurity)
    OR NOT EXISTS (SELECT 1 FROM pg_trigger WHERE tgrelid='storage.objects'::regclass
      AND tgname='web_bank_storage_guard_644' AND tgfoid='private.web_bank_storage_guard_644()'::regprocedure AND tgenabled='O')
    OR NOT EXISTS (SELECT 1 FROM pg_policies WHERE schemaname='storage' AND tablename='objects'
      AND policyname='Web bank proof browser isolation' AND permissive='RESTRICTIVE'
      AND roles @> ARRAY['anon','authenticated']::name[] AND cmd='ALL')
    OR NOT EXISTS (SELECT 1 FROM storage.buckets WHERE id='web-bank-proof' AND public IS FALSE)
  THEN RAISE EXCEPTION 'M644 private proof storage drift'; END IF;
END $m644_storage$;
COMMIT;
