-- M636: Web Shop Step 2 — checkout tokens, channel constraint, order events, verify/consume functions
-- Issue #1201 | Requirements: webshop-step2-requirements-r4.md

-- ────────────────────────────────────────────────────────────────────────────
-- 1. web_checkout_tokens — phone verification for web orders
-- ────────────────────────────────────────────────────────────────────────────
CREATE TABLE IF NOT EXISTS public.web_checkout_tokens (
  id              UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  business_id     UUID NOT NULL REFERENCES public.businesses(id),
  phone_e164      VARCHAR(20) NOT NULL,
  phone_verified  BOOLEAN NOT NULL DEFAULT false,
  name_first      VARCHAR(100),
  name_last       VARCHAR(100),
  email           VARCHAR(255),
  email_verified  BOOLEAN NOT NULL DEFAULT false,
  code_hash       TEXT NOT NULL,
  attempts        SMALLINT NOT NULL DEFAULT 0,
  expires_at      TIMESTAMPTZ NOT NULL,
  used_at         TIMESTAMPTZ,
  created_at      TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

ALTER TABLE public.web_checkout_tokens ENABLE ROW LEVEL SECURITY;

CREATE INDEX idx_web_checkout_tokens_rate_limit
  ON public.web_checkout_tokens (phone_e164, business_id, created_at);

CREATE INDEX idx_web_checkout_tokens_expires
  ON public.web_checkout_tokens (expires_at)
  WHERE used_at IS NULL AND phone_verified = false;

COMMENT ON TABLE public.web_checkout_tokens IS
  'Phone verification tokens for web shop checkout (WS-I2 through WS-I6). Service-role only.';

-- ────────────────────────────────────────────────────────────────────────────
-- 2. orders.channel CHECK constraint
-- ────────────────────────────────────────────────────────────────────────────
DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint WHERE conname = 'orders_channel_check'
  ) THEN
    ALTER TABLE public.orders
      ADD CONSTRAINT orders_channel_check CHECK (channel IN ('whatsapp', 'web'));
  END IF;
END$$;

-- ────────────────────────────────────────────────────────────────────────────
-- 3. web_order_events — audit log for web order lifecycle
-- ────────────────────────────────────────────────────────────────────────────
CREATE TABLE IF NOT EXISTS public.web_order_events (
  id          UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  order_id    UUID NOT NULL REFERENCES public.orders(id),
  type        VARCHAR(50) NOT NULL,
  metadata    JSONB DEFAULT '{}',
  created_at  TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

ALTER TABLE public.web_order_events ENABLE ROW LEVEL SECURITY;

CREATE INDEX idx_web_order_events_order
  ON public.web_order_events (order_id, created_at);

COMMENT ON TABLE public.web_order_events IS
  'Audit log for web order lifecycle events (auto_cancel, stock_restored, late_payment_detected).';

-- ────────────────────────────────────────────────────────────────────────────
-- 4. svc_web_checkout_verify — validate a verification code
--    SECURITY DEFINER in private schema (DB-001/DB-002)
-- ────────────────────────────────────────────────────────────────────────────
CREATE OR REPLACE FUNCTION private.svc_web_checkout_verify(
  p_token_id  UUID,
  p_code_hash TEXT
)
RETURNS JSONB
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
  v_token RECORD;
BEGIN
  SELECT id, code_hash, attempts, expires_at, phone_verified, used_at
    INTO v_token
    FROM public.web_checkout_tokens
   WHERE id = p_token_id
   FOR UPDATE;

  IF NOT FOUND THEN
    RETURN jsonb_build_object('error', 'token_not_found');
  END IF;

  IF v_token.used_at IS NOT NULL THEN
    RETURN jsonb_build_object('error', 'token_already_used');
  END IF;

  IF v_token.expires_at < NOW() THEN
    RETURN jsonb_build_object('error', 'token_expired');
  END IF;

  IF v_token.phone_verified THEN
    RETURN jsonb_build_object('error', 'already_verified');
  END IF;

  IF v_token.attempts >= 5 THEN
    RETURN jsonb_build_object('error', 'max_attempts', 'attempts_remaining', 0);
  END IF;

  IF v_token.code_hash = p_code_hash THEN
    UPDATE public.web_checkout_tokens
       SET phone_verified = true
     WHERE id = p_token_id;

    RETURN jsonb_build_object('verified', true, 'token_id', p_token_id);
  ELSE
    UPDATE public.web_checkout_tokens
       SET attempts = attempts + 1
     WHERE id = p_token_id;

    RETURN jsonb_build_object(
      'verified', false,
      'attempts_remaining', 5 - (v_token.attempts + 1)
    );
  END IF;
END;
$$;

COMMENT ON FUNCTION private.svc_web_checkout_verify(UUID, TEXT) IS
  'Validates a web checkout phone verification code. Returns verified status or error. WS-I4.';

-- ────────────────────────────────────────────────────────────────────────────
-- 5. svc_web_checkout_consume — consume a verified token for order creation
--    SECURITY DEFINER in private schema (DB-001/DB-002)
-- ────────────────────────────────────────────────────────────────────────────
CREATE OR REPLACE FUNCTION private.svc_web_checkout_consume(
  p_token_id UUID
)
RETURNS JSONB
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
  v_token RECORD;
BEGIN
  SELECT id, phone_e164, phone_verified, name_first, name_last,
         email, email_verified, expires_at, used_at, business_id
    INTO v_token
    FROM public.web_checkout_tokens
   WHERE id = p_token_id
   FOR UPDATE;

  IF NOT FOUND THEN
    RETURN jsonb_build_object('error', 'token_not_found');
  END IF;

  IF v_token.used_at IS NOT NULL THEN
    RETURN jsonb_build_object('error', 'token_already_used');
  END IF;

  IF v_token.expires_at < NOW() THEN
    RETURN jsonb_build_object('error', 'token_expired');
  END IF;

  IF NOT v_token.phone_verified THEN
    RETURN jsonb_build_object('error', 'not_verified');
  END IF;

  UPDATE public.web_checkout_tokens
     SET used_at = NOW()
   WHERE id = p_token_id;

  RETURN jsonb_build_object(
    'phone',       v_token.phone_e164,
    'name_first',  v_token.name_first,
    'name_last',   v_token.name_last,
    'email',       v_token.email,
    'email_verified', v_token.email_verified,
    'business_id', v_token.business_id
  );
END;
$$;

COMMENT ON FUNCTION private.svc_web_checkout_consume(UUID) IS
  'Consumes a verified checkout token, returning customer details for order creation. Single-use. WS-I6/I9.';

-- ────────────────────────────────────────────────────────────────────────────
-- 6. Grant execute to service_role only
-- ────────────────────────────────────────────────────────────────────────────
REVOKE ALL ON FUNCTION private.svc_web_checkout_verify(UUID, TEXT) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION private.svc_web_checkout_verify(UUID, TEXT) TO service_role;

REVOKE ALL ON FUNCTION private.svc_web_checkout_consume(UUID) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION private.svc_web_checkout_consume(UUID) TO service_role;
