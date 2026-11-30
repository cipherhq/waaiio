-- M564: who pays Meta for a WhatsApp message (own-number plan r5, section 5, slice S1 "M1 payer").
--
-- A merchant who connects their own Meta account pays Meta for their messages, so Waaiio must not
-- also take messaging credit for them (Owner decision O3). The database decides this from the channel
-- the message was really sent on. Nothing in the app can choose it.
--
-- §1. message_send_attempts.payer: NULL = Waaiio pays Meta and today's charging applies (gate off, no
--     config, every older row, and every row that is not an own-number send). 'merchant' = the
--     merchant's Meta account pays; such a row can never be reserved or charged (CHECK).
-- §2. Guard triggers: payer is always NULL at insert; only the owner of check_or_authorize_send can
--     set it; once set, payer, channel_id and phone_number_id never change. WHEN clauses keep the
--     guard function off every ordinary write.
-- §3. check_or_authorize_send: one new block, reached only with the gate ON and the attempt still
--     pending_authorization, business-scoped, not SMS and stamped with a channel_id that is a
--     dedicated row. Every other attempt reaches the unchanged M371 statements:
--       - dedicated row of another (or no) shop, or a different phone id: denied channel_mismatch;
--       - dedicated + embedded_signup + own key + same shop + same phone id: payer 'merchant', no charge;
--       - any other dedicated row (waaiio_hosted, null method, no key, no phone id): as today.
--
-- DB-002: M371 is the only earlier definition and no ALTER FUNCTION touched it; SECURITY DEFINER,
-- search_path = '' and the ACL are repeated. No digest()/extension call (DB-001, DB-006 do not apply).
-- No GRANT, REVOKE, RLS or policy change on message_send_attempts. authorize_message_send, settlement,
-- prices, payments, payouts and fees are unchanged.
--
-- Live as soon as it is applied, for every paid send. The app does not need to change first: until it
-- stamps channel_id, no attempt reaches the new block.
-- ROLLBACK: docs/ops/564-message-attempt-payer-rollback.sql, as a reviewed migration. Read its header first.
BEGIN;

-- §1
ALTER TABLE public.message_send_attempts ADD COLUMN IF NOT EXISTS payer text;
ALTER TABLE public.message_send_attempts DROP CONSTRAINT IF EXISTS message_send_attempts_payer_check;
ALTER TABLE public.message_send_attempts ADD CONSTRAINT message_send_attempts_payer_check
  CHECK (payer IS NULL OR (payer = 'merchant' AND financial_disposition = 'pending_authorization'));
COMMENT ON COLUMN public.message_send_attempts.payer IS
  'NULL = Waaiio pays Meta (normal charging). merchant = sent on the shop''s own Meta account, never charged. Set only by check_or_authorize_send (M564).';

-- §2
CREATE OR REPLACE FUNCTION private.message_attempt_payer_guard() RETURNS trigger
LANGUAGE plpgsql SECURITY INVOKER SET search_path = '' AS $$
BEGIN
  IF TG_OP = 'INSERT' THEN
    NEW.payer := NULL;
    RETURN NEW;
  END IF;

  IF OLD.payer IS NOT NULL THEN
    IF NEW.payer IS DISTINCT FROM OLD.payer
       OR NEW.channel_id IS DISTINCT FROM OLD.channel_id
       OR NEW.phone_number_id IS DISTINCT FROM OLD.phone_number_id THEN
      RAISE EXCEPTION 'message attempt payer and channel cannot change once the payer is set' USING ERRCODE = '42501';
    END IF;
    RETURN NEW;
  END IF;

  -- Inside check_or_authorize_send (SECURITY DEFINER) current_user is that function's owner.
  IF current_user IS DISTINCT FROM (
    SELECT pg_catalog.pg_get_userbyid(p.proowner) FROM pg_catalog.pg_proc p
     WHERE p.oid = pg_catalog.to_regprocedure('public.check_or_authorize_send(uuid)')
  ) THEN
    RAISE EXCEPTION 'message attempt payer is set by the billing check only' USING ERRCODE = '42501';
  END IF;
  RETURN NEW;
END;
$$;
REVOKE ALL ON FUNCTION private.message_attempt_payer_guard() FROM PUBLIC, anon, authenticated, service_role;

DROP TRIGGER IF EXISTS trg_message_attempt_payer_insert ON public.message_send_attempts;
CREATE TRIGGER trg_message_attempt_payer_insert
  BEFORE INSERT ON public.message_send_attempts FOR EACH ROW
  WHEN (NEW.payer IS NOT NULL)
  EXECUTE FUNCTION private.message_attempt_payer_guard();

DROP TRIGGER IF EXISTS trg_message_attempt_payer_update ON public.message_send_attempts;
CREATE TRIGGER trg_message_attempt_payer_update
  BEFORE UPDATE ON public.message_send_attempts FOR EACH ROW
  WHEN (OLD.payer IS NOT NULL OR NEW.payer IS NOT NULL)
  EXECUTE FUNCTION private.message_attempt_payer_guard();

-- §3. M371 body; the only addition is the block between the M564 markers.
CREATE OR REPLACE FUNCTION public.check_or_authorize_send(p_attempt_id UUID)
RETURNS JSONB
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
  v_decision_time TIMESTAMPTZ;
  v_config RECORD;
  v_gate_value JSONB;
  v_auth_result JSONB;
  v_attempt RECORD;
  v_channel RECORD;
BEGIN
  -- Capture single decision timestamp
  v_decision_time := clock_timestamp();

  -- Resolve effective config at decision time
  SELECT id, config_snapshot INTO v_config
    FROM public.platform_config_versions
    WHERE effective_from <= v_decision_time
    ORDER BY effective_from DESC
    LIMIT 1;

  -- No config at all (pre-bootstrap) → gate OFF
  IF v_config.id IS NULL THEN
    RETURN jsonb_build_object(
      'enforcement_required', false,
      'reason', 'no_config_version',
      'decision_time', v_decision_time::TEXT
    );
  END IF;

  -- Read the gate key
  v_gate_value := v_config.config_snapshot -> 'messaging_financial_gate';

  -- Key missing (pre-gate config) → gate OFF
  IF v_gate_value IS NULL THEN
    RETURN jsonb_build_object(
      'enforcement_required', false,
      'reason', 'gate_key_absent',
      'decision_time', v_decision_time::TEXT,
      'config_version_id', v_config.id::TEXT
    );
  END IF;

  -- Validate gate value type
  IF jsonb_typeof(v_gate_value) <> 'boolean' THEN
    -- Malformed: fail closed
    RETURN jsonb_build_object(
      'authorized', false,
      'reason', 'invalid_gate_config',
      'decision_time', v_decision_time::TEXT,
      'config_version_id', v_config.id::TEXT
    );
  END IF;

  -- Gate explicitly OFF (false)
  IF v_gate_value = 'false'::JSONB THEN
    RETURN jsonb_build_object(
      'enforcement_required', false,
      'reason', 'gate_off',
      'decision_time', v_decision_time::TEXT,
      'config_version_id', v_config.id::TEXT
    );
  END IF;

  -- M564 begin: own-number payer. Same row lock authorize_message_send takes next.
  SELECT attempt_scope, business_id, channel_id, phone_number_id, message_category, financial_disposition, payer
    INTO v_attempt
    FROM public.message_send_attempts
    WHERE id = p_attempt_id
    FOR UPDATE;

  IF v_attempt.payer IS NULL
     AND v_attempt.financial_disposition = 'pending_authorization'
     AND v_attempt.attempt_scope = 'business'
     AND v_attempt.business_id IS NOT NULL
     AND v_attempt.channel_id IS NOT NULL
     AND v_attempt.message_category IS DISTINCT FROM 'sms' THEN
    SELECT business_id, phone_number_id, connection_method, meta_access_token
      INTO v_channel
      FROM public.whatsapp_channels
      WHERE id = v_attempt.channel_id AND channel_type = 'dedicated';

    IF FOUND THEN
      IF v_channel.business_id IS DISTINCT FROM v_attempt.business_id
         OR (v_attempt.phone_number_id IS NOT NULL
             AND v_channel.phone_number_id IS DISTINCT FROM v_attempt.phone_number_id) THEN
        RETURN jsonb_build_object(
          'authorized', false,
          'reason', 'channel_mismatch',
          'decision_time', v_decision_time::TEXT,
          'config_version_id', v_config.id::TEXT
        );
      END IF;

      -- Without its own key the sender falls back to Waaiio's Meta key, so Waaiio pays.
      IF v_channel.connection_method = 'embedded_signup'
         AND btrim(coalesce(v_channel.meta_access_token, '')) <> ''
         AND v_channel.phone_number_id = v_attempt.phone_number_id THEN
        UPDATE public.message_send_attempts SET payer = 'merchant' WHERE id = p_attempt_id;
        v_attempt.payer := 'merchant';
      END IF;
    END IF;
  END IF;

  -- Payer is decided once: a repeated call must never turn it into a charge.
  IF v_attempt.payer = 'merchant' THEN
    RETURN jsonb_build_object(
      'enforcement_required', false,
      'reason', 'merchant_account',
      'decision_time', v_decision_time::TEXT,
      'config_version_id', v_config.id::TEXT
    );
  END IF;
  -- M564 end

  -- Gate ON (true): delegate to authorize_message_send (3-arg overload)
  -- Pass pre-resolved config_id and decision_time to avoid re-resolution drift
  v_auth_result := public.authorize_message_send(p_attempt_id, v_config.id, v_decision_time);

  -- Augment result with decision metadata
  RETURN v_auth_result || jsonb_build_object(
    'decision_time', v_decision_time::TEXT,
    'config_version_id', v_config.id::TEXT
  );
END;
$$;

REVOKE ALL ON FUNCTION public.check_or_authorize_send(UUID) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.check_or_authorize_send(UUID) TO service_role;

-- ── Verification ──
DO $$
DECLARE
  v_fn RECORD;
  v_role TEXT;
BEGIN
  SELECT prosecdef, proconfig, prosrc INTO v_fn FROM pg_proc
   WHERE oid = 'public.check_or_authorize_send(uuid)'::regprocedure;
  IF NOT v_fn.prosecdef OR v_fn.proconfig IS DISTINCT FROM ARRAY['search_path=""']
     OR v_fn.prosrc NOT LIKE '%M564 begin%' THEN
    RAISE EXCEPTION 'M564: check_or_authorize_send is wrong (definer %, config %)', v_fn.prosecdef, v_fn.proconfig;
  END IF;
  FOREACH v_role IN ARRAY ARRAY['anon', 'authenticated'] LOOP
    IF has_function_privilege(v_role, 'public.check_or_authorize_send(uuid)', 'EXECUTE') THEN
      RAISE EXCEPTION 'M564: % can execute check_or_authorize_send', v_role;
    END IF;
  END LOOP;
  IF NOT has_function_privilege('service_role', 'public.check_or_authorize_send(uuid)', 'EXECUTE') THEN
    RAISE EXCEPTION 'M564: service_role lost check_or_authorize_send';
  END IF;
  IF has_function_privilege('service_role', 'private.message_attempt_payer_guard()', 'EXECUTE')
     OR (SELECT prosecdef FROM pg_proc WHERE oid = 'private.message_attempt_payer_guard()'::regprocedure) THEN
    RAISE EXCEPTION 'M564: payer guard must be SECURITY INVOKER with no app-role EXECUTE';
  END IF;
  IF (SELECT count(*) FROM pg_trigger WHERE tgrelid = 'public.message_send_attempts'::regclass
        AND tgname IN ('trg_message_attempt_payer_insert', 'trg_message_attempt_payer_update') AND tgenabled = 'O') <> 2 THEN
    RAISE EXCEPTION 'M564: payer guard triggers missing or disabled';
  END IF;
END $$;

COMMIT;
