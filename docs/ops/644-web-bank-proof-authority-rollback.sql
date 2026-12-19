-- #1201 M644 is reversible only before any durable proof/credential/provider use.
-- A later app must be removed first; never cascade away historical evidence.
BEGIN;
DO $m644_rollback_empty$
BEGIN
  IF EXISTS (SELECT 1 FROM public.web_order_tenders) OR EXISTS (SELECT 1 FROM storage.objects WHERE bucket_id='web-bank-proof')
    OR EXISTS (SELECT 1 FROM private.web_bank_credentials_644) OR
    EXISTS (SELECT 1 FROM private.web_bank_uploads_644) OR
    EXISTS (SELECT 1 FROM private.web_bank_proofs_644) OR
    EXISTS (SELECT 1 FROM private.web_bank_proof_notifications_644) OR
    EXISTS (SELECT 1 FROM private.web_bank_resolutions_644) OR
    EXISTS (SELECT 1 FROM private.web_bank_fulfillments_644) OR
    EXISTS (SELECT 1 FROM private.web_bank_proof_views_644) OR
    EXISTS (SELECT 1 FROM private.web_bank_late_funds_644) OR
    EXISTS (SELECT 1 FROM private.web_card_provider_bindings_644) OR
    EXISTS (SELECT 1 FROM private.web_card_provider_references_644) OR
    EXISTS (SELECT 1 FROM private.web_card_terminal_observations_644)
  THEN RAISE EXCEPTION 'M644 rollback refused: durable managed authority exists'; END IF;
  IF EXISTS (SELECT 1 FROM pg_catalog.pg_proc p JOIN pg_catalog.pg_namespace n ON n.oid=p.pronamespace
    WHERE n.nspname='private' AND (p.proname LIKE 'web_bank_%_644' OR p.proname LIKE 'web_card_%_644')
      AND (has_function_privilege('service_role',p.oid,'EXECUTE') OR has_function_privilege('authenticated',p.oid,'EXECUTE')
        OR has_function_privilege('anon',p.oid,'EXECUTE'))) THEN
    RAISE EXCEPTION 'M644 rollback refused: later admission authority exists';
  END IF;
  IF EXISTS (SELECT 1 FROM pg_catalog.pg_proc p JOIN pg_catalog.pg_namespace n ON n.oid=p.pronamespace
    WHERE n.nspname IN ('public','private','accounting_private','subscription_private')
      AND p.prosrc ~ 'web_(bank|card)_[a-z_]+_644'
      AND NOT (n.nspname='private' AND (p.proname LIKE 'web_bank_%_644' OR p.proname LIKE 'web_card_%_644'
        OR p.proname IN ('web_tender_payment_guard_640','web_tender_bound_payment_640',
          'web_tender_dispatch_card_640','web_tender_terminal_card_640')))
      AND NOT (n.nspname='public' AND p.proname='guard_fee_policy_immutability'))
  THEN RAISE EXCEPTION 'M644 rollback refused: later dependent function exists'; END IF;
END $m644_rollback_empty$;
DO $m644_rollback_before$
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
END $m644_rollback_before$;

DO $m644_fee_rollback_before$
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
END $m644_fee_rollback_before$;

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
      RAISE EXCEPTION 'Invalid provider_init_state transition: % → %', OLD.provider_init_state, NEW.provider_init_state;
    END IF;
  END IF;

  RETURN NEW;
END;
$$ LANGUAGE plpgsql;
CREATE OR REPLACE FUNCTION private.web_tender_transfer_guard_640()
RETURNS trigger LANGUAGE plpgsql SECURITY DEFINER SET search_path = ''
AS $$
DECLARE v_order uuid;
BEGIN
  IF TG_OP <> 'INSERT' THEN
    SELECT order_id INTO v_order FROM public.web_order_tenders WHERE order_id = OLD.order_id;
    IF FOUND THEN
      PERFORM private.web_tender_require_rc_640();
      IF NOT private.web_tender_marked_640(v_order, ARRAY['offer','close','card_winner']) THEN
        RAISE EXCEPTION 'managed_web_transfer_requires_authority' USING ERRCODE = '42501';
      END IF;
      IF TG_OP = 'DELETE' THEN RAISE EXCEPTION 'managed_web_transfer_history' USING ERRCODE = '42501'; END IF;
      IF NEW.order_id IS DISTINCT FROM OLD.order_id OR NEW.business_id IS DISTINCT FROM OLD.business_id
         OR NEW.reference_code IS DISTINCT FROM OLD.reference_code OR NEW.expected_amount IS DISTINCT FROM OLD.expected_amount
         OR NEW.currency IS DISTINCT FROM OLD.currency OR NEW.expires_at IS DISTINCT FROM OLD.expires_at THEN
        RAISE EXCEPTION 'managed_web_transfer_identity' USING ERRCODE = '42501';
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
      IF NOT private.web_tender_marked_640(v_order, ARRAY['offer','close','card_winner']) THEN
        RAISE EXCEPTION 'managed_web_stock_requires_authority' USING ERRCODE = '42501';
      END IF;
      IF TG_OP = 'DELETE' THEN RETURN OLD; END IF;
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
    IF NOT private.web_tender_marked_640(OLD.id, ARRAY['close','card_winner']) THEN
      RAISE EXCEPTION 'managed_web_order_requires_authority' USING ERRCODE = '42501';
    END IF;
  END IF;
  IF NEW.payment_id IS DISTINCT FROM OLD.payment_id THEN
    PERFORM private.web_tender_require_rc_640();
    IF NEW.payment_id IS DISTINCT FROM v_tender.winner_payment_id OR NEW.payment_id IS NULL
       OR NOT private.web_tender_marked_640(OLD.id, ARRAY['card_winner']) THEN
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
  SELECT * INTO v_attempt FROM public.web_order_card_attempts WHERE payment_id = OLD.id AND order_id = v_order;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'managed_web_payment_requires_attempt' USING ERRCODE = '42501';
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
BEGIN
  v_tender:=private.web_tender_lock_640(p_business_id,p_order_id,p_revision);
  IF v_tender.order_id IS NULL OR v_tender.state<>'open' OR v_tender.method<>'card'
      OR v_tender.card_deadline<=clock_timestamp() THEN RETURN false; END IF;
  SELECT * INTO v_attempt FROM public.web_order_card_attempts WHERE id=p_attempt_id AND order_id=p_order_id
     AND revision=p_revision AND state='pre_dispatch' AND payment_id IS NOT NULL FOR UPDATE;
  IF NOT FOUND THEN RETURN false; END IF;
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
    IF v_attempt.payment_id IS NULL OR v_payment.tax_allocation IS NULL OR v_payment.status<>'failed'
       OR v_payment.gateway_status NOT IN ('provider_terminal_failed','provider_terminal_abandoned','provider_terminal_expired')
       OR NOT EXISTS (SELECT 1 FROM public.merchant_tax_payment_ledger
           WHERE payment_id=v_payment.id AND business_id=p_business_id AND entity_kind='order' AND entity_id=p_order_id
             AND intent_reference=v_attempt.intent_reference AND released_at IS NOT NULL AND release_reason='provider_declined') THEN
      RETURN false;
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

  -- M640 is intentionally inert: only the later accepted-proof authority can
  -- confirm a managed web transfer, regardless of legacy own-number holds.
  IF EXISTS (SELECT 1 FROM public.web_order_tenders WHERE order_id=p_order_id) THEN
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
  UPDATE payments SET status = 'failed', gateway_status = 'bank_transfer_won'
  WHERE (order_id = p_order_id OR metadata->>'order_id' = p_order_id::text)
    AND status = 'pending';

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

  IF EXISTS (SELECT 1 FROM public.web_order_tenders WHERE order_id=p_order_id) THEN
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
  UPDATE payments
  SET status = 'failed', gateway_status = 'transfer_rejected'
  WHERE (order_id = p_order_id OR metadata->>'order_id' = p_order_id::text)
    AND status = 'pending';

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
  INSERT INTO refunds (
    payment_id, business_id, amount, reason, status, gateway,
    refund_type, initiated_by, initiated_by_role
  ) VALUES (
    v_payment.id, p_business_id,
    v_payment.amount::numeric,
    p_reason, 'merchant_obligation', 'direct',
    'full', p_rejected_by, 'business'
  );

  RETURN jsonb_build_object(
    'rejected', true, 'stock_restored', v_count,
    'promo_released', (v_order.promo_code_id IS NOT NULL),
    'refund_obligation', true, 'payment_id', v_payment.id
  );
END; $$;
DROP TRIGGER web_bank_storage_guard_644 ON storage.objects;
DROP POLICY "Web bank proof browser isolation" ON storage.objects;
DROP POLICY "Web bank proof service access" ON storage.objects;
DELETE FROM storage.buckets WHERE id='web-bank-proof';
ALTER TABLE public.web_order_bank_offers DROP CONSTRAINT web_bank_offers_proof_644;
ALTER TABLE public.web_order_bank_offers ADD CONSTRAINT web_bank_offers_no_proof_640 CHECK (accepted_proof_id IS NULL);
ALTER TABLE private.web_tender_write_marks_640 DROP CONSTRAINT web_tender_write_marks_640_purpose_check;
ALTER TABLE private.web_tender_write_marks_640 ADD CONSTRAINT web_tender_write_marks_640_purpose_check
  CHECK (purpose IN ('offer','close','card_payment','card_winner'));
DROP FUNCTION private.web_bank_fulfill_644(uuid,uuid,uuid,uuid,uuid,uuid,text,text);
DROP FUNCTION private.web_card_terminal_observe_644(uuid,uuid,integer,uuid,uuid,text,text,text,text,numeric,text,uuid,text,timestamptz,text);
DROP FUNCTION private.web_card_bind_reference_644(uuid,uuid,integer,uuid,uuid,text,text,text,text);
DROP FUNCTION private.web_card_bind_account_644(uuid,uuid,integer,uuid,uuid,text,text,uuid,text);
DROP FUNCTION private.web_bank_late_disposition_644(uuid,uuid,uuid,uuid,uuid,text,bigint,text,uuid);
DROP FUNCTION private.web_bank_proof_view_644(uuid,uuid,uuid,uuid,uuid);
DROP FUNCTION private.web_bank_resolve_644(uuid,uuid,integer,uuid,uuid,uuid,uuid,text,boolean,text);
DROP FUNCTION private.web_bank_proof_accept_644(uuid,uuid,integer,uuid,uuid,text,uuid,text,uuid,uuid,uuid,text,text,text,integer);
DROP FUNCTION private.web_bank_upload_lease_644(uuid,uuid,integer,uuid,uuid,text,uuid,uuid);
DROP FUNCTION private.web_bank_upload_admit_644(uuid,uuid,integer,uuid,uuid,text,uuid,text,text,integer);
DROP FUNCTION private.web_bank_lock_offer_644(uuid,uuid,integer,uuid);
DROP FUNCTION private.web_bank_receipt_644(uuid,uuid,uuid,text,uuid);
DROP FUNCTION private.web_bank_credential_valid_644(uuid,uuid,uuid,text);
DROP FUNCTION private.web_bank_credential_issue_644(uuid,uuid,uuid,uuid,text,boolean);
DROP FUNCTION private.web_bank_storage_guard_644();
DROP TABLE private.web_card_terminal_observations_644;
DROP TABLE private.web_card_provider_references_644;
DROP TABLE private.web_card_provider_bindings_644;
DROP TABLE private.web_bank_late_funds_644;
DROP TABLE private.web_bank_proof_views_644;
DROP TABLE private.web_bank_fulfillments_644;
DROP TABLE private.web_bank_resolutions_644;
DROP TABLE private.web_bank_proof_notifications_644;
DROP TABLE private.web_bank_proofs_644;
DROP TABLE private.web_bank_uploads_644;
DROP TABLE private.web_bank_credentials_644;
DO $m644_rollback_after$
DECLARE v record; p pg_catalog.pg_proc%ROWTYPE;
BEGIN
  FOR v IN SELECT * FROM (VALUES
    ('private.web_tender_transfer_guard_640()',ARRAY['3effa16a1d211c62ebc3c312ae499c204222c6243555ab98d663a80dd9a39106']::text[]),
    ('private.web_tender_stock_guard_640()',ARRAY['9836754048d0b3ea0c0aa520e83a6910fd252fff5b40efdc8cc1e0a524702322']::text[]),
    ('private.web_tender_order_guard_640()',ARRAY['f68e0963a6a6960c2233e850f3d2b328d812388683e05f486b577b61dc95109e']::text[]),
    ('private.web_tender_payment_guard_640()',ARRAY['9a0e2cd7a88e6cd213a08a945e0beb0ed2a2d0b3610132bae22bd22d408d84ed']::text[]),
    ('private.web_tender_bound_payment_640()',ARRAY['4da2837bf4dc95fbb5a9c91a5a1be2e4ac2af43314d360fa8d6616b40a817c46']::text[]),
    ('private.web_tender_dispatch_card_640(uuid,uuid,integer,uuid)',ARRAY['fa7528cc727d587bf584af7e715a694a04de5bb02bfc212bc2f3fa09b1713b34']::text[]),
    ('private.web_tender_terminal_card_640(uuid,uuid,integer,uuid)',ARRAY['2ecda1cae43af137f8bdeebb74754312a095460e4c112a25113f7b03e1eb579c']::text[]),
    ('public.confirm_order_transfer_atomic(uuid,uuid,uuid,uuid,boolean)',ARRAY['cc980d76b4f913be0752cd6a631e2fcbfb2969d48035d26d000831acafb10824']::text[]),
    ('public.reject_order_transfer_atomic(uuid,uuid,uuid,text)',ARRAY['d82aa381938fadce437d7b516c07af5ae3f521380f8cb14b6ebc9d0ebdaa7bef']::text[]),
    ('public.apply_order_stock_once(uuid,uuid,boolean)',ARRAY['53430561fc2bff8cf91d378c9ec651d8608e8f74e6b3ad84f6c7e57d42ba88e5']::text[]),
    ('public.approve_paid_order(uuid,uuid,uuid)',ARRAY['4618468267dce352427fa6bca3da7671e0b94bb0a5f8edb3335e2797c8b24f4f']::text[]),
    ('public.reject_paid_order(uuid,uuid,uuid,text)',ARRAY['b5c9b7f990cd5dc4a520458cd238809ac91686ac71694fc3cbb8757b6a89c79e']::text[])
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
END $m644_rollback_after$;
DO $m644_fee_rollback_after$
DECLARE p pg_catalog.pg_proc%ROWTYPE;
BEGIN
  SELECT * INTO STRICT p FROM pg_catalog.pg_proc WHERE oid='public.guard_fee_policy_immutability()'::regprocedure;
  IF pg_catalog.encode(pg_catalog.sha256(pg_catalog.convert_to(p.prosrc,'UTF8')),'hex') NOT IN ('597dbfa325184436066cb423465971a3b4d4aecfb402480c588d536b9f6ef15d')
    OR p.prosecdef OR p.proowner<>'postgres'::regrole OR p.proconfig IS NOT NULL
    OR (SELECT pg_catalog.jsonb_agg(pg_catalog.to_jsonb(a) ORDER BY a.grantor,a.grantee,a.privilege_type,a.is_grantable)
        FROM pg_catalog.aclexplode(COALESCE(p.proacl,pg_catalog.acldefault('f',p.proowner))) a)
       IS DISTINCT FROM (SELECT pg_catalog.jsonb_agg(pg_catalog.to_jsonb(a) ORDER BY a.grantor,a.grantee,a.privilege_type,a.is_grantable)
        FROM pg_catalog.aclexplode(pg_catalog.acldefault('f',p.proowner)) a)
    OR p.provolatile<>'v' OR p.proparallel<>'u' OR p.proisstrict OR p.proleakproof
  THEN RAISE EXCEPTION 'M644 fee policy invoker drift'; END IF;
END $m644_fee_rollback_after$;

COMMIT;
