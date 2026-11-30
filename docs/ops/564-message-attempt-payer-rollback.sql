-- Rollback of M564 (own-number payer). NOT a migration: copy into a new, reviewed migration with its
-- own number, catalog delta and Owner approval. Tested by lib/__tests__/own-number-payer-564-db.test.ts.
--
-- READ FIRST (r5 review B, BC2):
--   * Safe only before any shop connects its own number (no dedicated embedded_signup row with its
--     own key). After that it makes those shops pay Waaiio for messages Meta already bills to them.
--     Then either forward-fix, or first move those shops to the shared number with the support way
--     out, and only then roll back.
--   * The payer column and its CHECK stay, but the guard triggers go. A row marked 'merchant' cannot
--     be reserved while it stays marked; after the rollback service_role can clear payer, and such a
--     row can then be reserved and charged.
--   * Reverting only the app (so it stops stamping channel_id) while M564 stays also charges
--     own-number shops again once any has connected: a missing channel id means Waaiio charges.
--   * Before any shop connects, the app release that stamps channel_id may stay: M371 ignores it.
BEGIN;

DROP TRIGGER IF EXISTS trg_message_attempt_payer_insert ON public.message_send_attempts;
DROP TRIGGER IF EXISTS trg_message_attempt_payer_update ON public.message_send_attempts;
DROP FUNCTION IF EXISTS private.message_attempt_payer_guard();

-- M371 body, unchanged.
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

COMMIT;
