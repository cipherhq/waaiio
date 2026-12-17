-- M636: Web Shop Step 2 — checkout tokens, channel constraint, order events, verify/place-order functions
-- Issue #1201 | Requirements: webshop-step2-requirements-r4.md

-- ────────────────────────────────────────────────────────────────────────────
-- 1. web_checkout_tokens — phone (and optional email) verification for web orders
-- ────────────────────────────────────────────────────────────────────────────
CREATE TABLE IF NOT EXISTS public.web_checkout_tokens (
  id               UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  business_id      UUID NOT NULL REFERENCES public.businesses(id) ON DELETE CASCADE,
  phone_e164       VARCHAR(20) NOT NULL,
  phone_verified   BOOLEAN NOT NULL DEFAULT false,
  name_first       VARCHAR(100) NOT NULL,
  name_last        VARCHAR(100) NOT NULL,
  email            VARCHAR(255),
  email_verified   BOOLEAN NOT NULL DEFAULT false,
  code_hash        TEXT NOT NULL,
  attempts         SMALLINT NOT NULL DEFAULT 0,
  email_code_hash  TEXT,
  email_attempts   SMALLINT NOT NULL DEFAULT 0,
  expires_at       TIMESTAMPTZ NOT NULL,
  used_at          TIMESTAMPTZ,
  order_id         UUID REFERENCES public.orders(id) ON DELETE SET NULL,
  created_at       TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

ALTER TABLE public.web_checkout_tokens ENABLE ROW LEVEL SECURITY;

CREATE INDEX idx_web_checkout_tokens_rate_limit
  ON public.web_checkout_tokens (phone_e164, business_id, created_at);

CREATE INDEX idx_web_checkout_tokens_phone_created
  ON public.web_checkout_tokens (phone_e164, created_at);

CREATE UNIQUE INDEX idx_web_checkout_tokens_order
  ON public.web_checkout_tokens (order_id) WHERE order_id IS NOT NULL;

COMMENT ON TABLE public.web_checkout_tokens IS
  'Phone verification tokens for web shop checkout (WS-I2 through WS-I9). Service-role only.';

-- ────────────────────────────────────────────────────────────────────────────
-- 2. orders.channel CHECK constraint (new rows only; existing rows are not re-read)
-- ────────────────────────────────────────────────────────────────────────────
DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint
     WHERE conname = 'orders_channel_check'
       AND conrelid = 'public.orders'::regclass
  ) THEN
    ALTER TABLE public.orders
      ADD CONSTRAINT orders_channel_check CHECK (channel IN ('whatsapp', 'web')) NOT VALID;
  END IF;
END$$;

-- ────────────────────────────────────────────────────────────────────────────
-- 3. web_order_events — audit log for web order lifecycle
-- ────────────────────────────────────────────────────────────────────────────
CREATE TABLE IF NOT EXISTS public.web_order_events (
  id          UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  order_id    UUID NOT NULL REFERENCES public.orders(id) ON DELETE CASCADE,
  type        VARCHAR(50) NOT NULL,
  metadata    JSONB NOT NULL DEFAULT '{}',
  created_at  TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

ALTER TABLE public.web_order_events ENABLE ROW LEVEL SECURITY;

CREATE INDEX idx_web_order_events_order
  ON public.web_order_events (order_id, created_at);

COMMENT ON TABLE public.web_order_events IS
  'Audit log for web order lifecycle events (checkout_created, customer_cancel, auto_cancel, late_payment_detected).';

-- Least privilege, matching phone_otp_challenges (M246).
REVOKE ALL ON TABLE public.web_checkout_tokens, public.web_order_events FROM PUBLIC, anon, authenticated;
REVOKE ALL ON TABLE public.web_checkout_tokens, public.web_order_events FROM service_role;
GRANT SELECT, INSERT ON TABLE public.web_checkout_tokens TO service_role;
GRANT SELECT, INSERT ON TABLE public.web_order_events TO service_role;

-- ────────────────────────────────────────────────────────────────────────────
-- 4. private.web_checkout_verify — check the WhatsApp code (5 tries, then dead)
-- ────────────────────────────────────────────────────────────────────────────
CREATE OR REPLACE FUNCTION private.web_checkout_verify(
  p_token_id  UUID,
  p_phone     TEXT,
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
  SELECT id, phone_e164, code_hash, attempts, expires_at, phone_verified, used_at
    INTO v_token
    FROM public.web_checkout_tokens
   WHERE id = p_token_id
   FOR UPDATE;

  IF NOT FOUND OR v_token.phone_e164 IS DISTINCT FROM p_phone THEN
    RETURN jsonb_build_object('error', 'token_not_found');
  END IF;
  IF v_token.used_at IS NOT NULL THEN
    RETURN jsonb_build_object('error', 'token_already_used');
  END IF;
  IF v_token.phone_verified THEN
    RETURN jsonb_build_object('verified', true, 'token_id', p_token_id);
  END IF;
  IF v_token.expires_at < NOW() THEN
    RETURN jsonb_build_object('error', 'token_expired');
  END IF;
  IF v_token.attempts >= 5 THEN
    RETURN jsonb_build_object('error', 'max_attempts', 'attempts_remaining', 0);
  END IF;

  IF v_token.code_hash = p_code_hash THEN
    -- WS-I8: a verified phone stays usable for checkout for 15 minutes.
    UPDATE public.web_checkout_tokens
       SET phone_verified = true,
           expires_at = NOW() + INTERVAL '15 minutes'
     WHERE id = p_token_id;
    RETURN jsonb_build_object('verified', true, 'token_id', p_token_id);
  END IF;

  UPDATE public.web_checkout_tokens
     SET attempts = attempts + 1
   WHERE id = p_token_id;

  IF v_token.attempts + 1 >= 5 THEN
    RETURN jsonb_build_object('error', 'max_attempts', 'attempts_remaining', 0);
  END IF;
  RETURN jsonb_build_object('verified', false, 'attempts_remaining', 5 - (v_token.attempts + 1));
END;
$$;

-- ────────────────────────────────────────────────────────────────────────────
-- 5. private.web_checkout_verify_email — check the optional email code (WS-I7)
-- ────────────────────────────────────────────────────────────────────────────
CREATE OR REPLACE FUNCTION private.web_checkout_verify_email(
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
  SELECT id, email, email_code_hash, email_attempts, email_verified, expires_at, used_at
    INTO v_token
    FROM public.web_checkout_tokens
   WHERE id = p_token_id
   FOR UPDATE;

  IF NOT FOUND OR v_token.email IS NULL OR v_token.email_code_hash IS NULL THEN
    RETURN jsonb_build_object('error', 'token_not_found');
  END IF;
  IF v_token.used_at IS NOT NULL THEN
    RETURN jsonb_build_object('error', 'token_already_used');
  END IF;
  IF v_token.email_verified THEN
    RETURN jsonb_build_object('verified', true);
  END IF;
  IF v_token.expires_at < NOW() THEN
    RETURN jsonb_build_object('error', 'token_expired');
  END IF;
  IF v_token.email_attempts >= 5 THEN
    RETURN jsonb_build_object('error', 'max_attempts', 'attempts_remaining', 0);
  END IF;

  IF v_token.email_code_hash = p_code_hash THEN
    UPDATE public.web_checkout_tokens SET email_verified = true WHERE id = p_token_id;
    RETURN jsonb_build_object('verified', true);
  END IF;

  UPDATE public.web_checkout_tokens SET email_attempts = email_attempts + 1 WHERE id = p_token_id;
  IF v_token.email_attempts + 1 >= 5 THEN
    RETURN jsonb_build_object('error', 'max_attempts', 'attempts_remaining', 0);
  END IF;
  RETURN jsonb_build_object('verified', false, 'attempts_remaining', 5 - (v_token.email_attempts + 1));
END;
$$;

-- ────────────────────────────────────────────────────────────────────────────
-- 5b. private.web_checkout_issue_token — WS-I4 send budget, checked and reserved in
--     one transaction. A per-phone lock serialises concurrent requests, so the
--     limits (3 per phone per shop and 6 per phone across shops per 15 minutes,
--     15 per phone per day) hold under overlap. Each token is one paid code send.
-- ────────────────────────────────────────────────────────────────────────────
CREATE OR REPLACE FUNCTION private.web_checkout_issue_token(
  p_business_id     UUID,
  p_phone           TEXT,
  p_name_first      TEXT,
  p_name_last       TEXT,
  p_email           TEXT,
  p_code_hash       TEXT,
  p_email_code_hash TEXT,
  p_expires_at      TIMESTAMPTZ
)
RETURNS JSONB
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
  v_id UUID;
BEGIN
  PERFORM pg_catalog.pg_advisory_xact_lock(pg_catalog.hashtextextended('web_checkout_send:' || p_phone, 0));

  IF (SELECT count(*) FROM public.web_checkout_tokens
       WHERE phone_e164 = p_phone AND business_id = p_business_id
         AND created_at >= NOW() - INTERVAL '15 minutes') >= 3
     OR (SELECT count(*) FROM public.web_checkout_tokens
          WHERE phone_e164 = p_phone AND created_at >= NOW() - INTERVAL '15 minutes') >= 6
     OR (SELECT count(*) FROM public.web_checkout_tokens
          WHERE phone_e164 = p_phone AND created_at >= NOW() - INTERVAL '24 hours') >= 15 THEN
    RETURN jsonb_build_object('error', 'too_many');
  END IF;

  INSERT INTO public.web_checkout_tokens
    (business_id, phone_e164, name_first, name_last, email, code_hash, email_code_hash, expires_at)
  VALUES
    (p_business_id, p_phone, p_name_first, p_name_last, p_email, p_code_hash, p_email_code_hash, p_expires_at)
  RETURNING id INTO v_id;

  RETURN jsonb_build_object('token_id', v_id);
END;
$$;

-- ────────────────────────────────────────────────────────────────────────────
-- 6. private.web_checkout_place_order — one transaction for:
--    token check, unpaid-order caps (WS-O3/O4), customer profile (WS-I6),
--    order creation (create_order_atomic), then token use (WS-I8).
--    Any failure leaves the token unused so the customer can retry.
-- ────────────────────────────────────────────────────────────────────────────
CREATE OR REPLACE FUNCTION private.web_checkout_place_order(
  p_token_id    UUID,
  p_business_id UUID,
  p_user_id     UUID,
  p_order       JSONB
)
RETURNS JSONB
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
  v_token     RECORD;
  v_existing  UUID;
  v_open      INTEGER;
  v_result    JSONB;
  v_order_id  UUID;
  v_ref       TEXT;
  v_name      TEXT;
  v_total     NUMERIC := (p_order->>'total_amount')::numeric;
BEGIN
  SELECT id, business_id, phone_e164, phone_verified, name_first, name_last,
         email, email_verified, expires_at, used_at, order_id
    INTO v_token
    FROM public.web_checkout_tokens
   WHERE id = p_token_id
   FOR UPDATE;

  IF NOT FOUND OR v_token.business_id IS DISTINCT FROM p_business_id THEN
    RETURN jsonb_build_object('error', 'token_not_found');
  END IF;

  -- A repeated submit of the same token returns the order it already made.
  IF v_token.used_at IS NOT NULL THEN
    IF v_token.order_id IS NOT NULL THEN
      SELECT reference_code INTO v_ref FROM public.orders WHERE id = v_token.order_id;
      RETURN jsonb_build_object('replay', true, 'order_id', v_token.order_id, 'reference_code', v_ref);
    END IF;
    RETURN jsonb_build_object('error', 'token_already_used');
  END IF;
  IF NOT v_token.phone_verified THEN
    RETURN jsonb_build_object('error', 'not_verified');
  END IF;
  IF v_token.expires_at < NOW() THEN
    RETURN jsonb_build_object('error', 'token_expired');
  END IF;
  IF v_total IS NULL OR v_total <= 0 THEN
    RETURN jsonb_build_object('error', 'invalid_total');
  END IF;

  -- Serialise web checkouts per business so both caps hold under concurrency.
  PERFORM pg_advisory_xact_lock(hashtextextended('web_checkout:' || p_business_id::text, 0));

  SELECT id INTO v_existing
    FROM public.orders
   WHERE business_id = p_business_id
     AND channel = 'web'
     AND status = 'pending'
     AND delivery_phone = v_token.phone_e164
   ORDER BY created_at DESC
   LIMIT 1;
  IF v_existing IS NOT NULL THEN
    RETURN jsonb_build_object('error', 'unpaid_order_exists', 'order_id', v_existing);
  END IF;

  SELECT count(*) INTO v_open
    FROM public.orders
   WHERE business_id = p_business_id
     AND channel = 'web'
     AND status = 'pending';
  IF v_open >= 10 THEN
    RETURN jsonb_build_object('error', 'shop_busy');
  END IF;

  -- WS-SEC6: a promo code once per verified phone (same rule as the bot), under the lock.
  IF NULLIF(p_order->>'promo_code_id', '') IS NOT NULL AND EXISTS (
    SELECT 1 FROM public.orders
     WHERE business_id = p_business_id
       AND delivery_phone = v_token.phone_e164
       AND promo_code_id = (p_order->>'promo_code_id')::uuid
       AND status <> 'cancelled'
  ) THEN
    RETURN jsonb_build_object('error', 'promo_already_used');
  END IF;

  -- WS-I6: link by phone; create with name (and only a confirmed email).
  v_name := btrim(v_token.name_first || ' ' || v_token.name_last);
  INSERT INTO public.customer_profiles (business_id, phone, name, email)
  VALUES (p_business_id, v_token.phone_e164, v_name,
          CASE WHEN v_token.email_verified THEN v_token.email END)
  ON CONFLICT (business_id, phone) DO NOTHING;

  v_result := public.create_order_atomic(
    p_bot_session_id        => NULL,
    p_business_id           => p_business_id,
    p_user_id               => p_user_id,
    p_status                => 'pending',
    p_delivery_address      => NULLIF(p_order->>'delivery_address', ''),
    p_delivery_phone        => v_token.phone_e164,
    p_total_amount          => v_total,
    p_discount_amount       => COALESCE((p_order->>'discount_amount')::numeric, 0),
    p_shipping_cost         => COALESCE((p_order->>'shipping_cost')::numeric, 0),
    p_promo_code_id         => NULLIF(p_order->>'promo_code_id', '')::uuid,
    p_channel               => 'web',
    p_notes                 => NULLIF(p_order->>'notes', ''),
    p_delivery_zone_id      => NULLIF(p_order->>'delivery_zone_id', '')::uuid,
    p_delivery_zone_name    => NULLIF(p_order->>'delivery_zone_name', ''),
    p_addons_total          => COALESCE((p_order->>'addons_total')::numeric, 0),
    p_volume_discount_amount=> COALESCE((p_order->>'volume_discount_amount')::numeric, 0),
    p_items                 => COALESCE(p_order->'items', '[]'::jsonb),
    p_validate_products     => true,
    p_expected_total        => v_total,
    p_expected_tax_snapshot => NULLIF(p_order->'tax_snapshot', 'null'::jsonb),
    p_preview               => false
  );

  IF v_result ? 'error' THEN
    RETURN v_result;
  END IF;

  v_order_id := (v_result->>'order_id')::uuid;

  -- orders has no metadata column: the customer's name and (unconfirmed or
  -- confirmed) email stay on this token row, linked to the order (WS-I7).
  UPDATE public.web_checkout_tokens
     SET used_at = NOW(), order_id = v_order_id
   WHERE id = p_token_id;

  INSERT INTO public.web_order_events (order_id, type, metadata)
  VALUES (v_order_id, 'checkout_created', jsonb_build_object('token_id', p_token_id));

  RETURN v_result;
END;
$$;

REVOKE ALL ON FUNCTION private.web_checkout_issue_token(UUID, TEXT, TEXT, TEXT, TEXT, TEXT, TEXT, TIMESTAMPTZ),
  private.web_checkout_verify(UUID, TEXT, TEXT),
  private.web_checkout_verify_email(UUID, TEXT),
  private.web_checkout_place_order(UUID, UUID, UUID, JSONB)
  FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION private.web_checkout_issue_token(UUID, TEXT, TEXT, TEXT, TEXT, TEXT, TEXT, TIMESTAMPTZ),
  private.web_checkout_verify(UUID, TEXT, TEXT),
  private.web_checkout_verify_email(UUID, TEXT),
  private.web_checkout_place_order(UUID, UUID, UUID, JSONB)
  TO service_role;

-- ────────────────────────────────────────────────────────────────────────────
-- 7. Public service-role entry points (private schema is not exposed by the API)
-- ────────────────────────────────────────────────────────────────────────────
CREATE OR REPLACE FUNCTION public.svc_web_checkout_issue_token(p_business_id uuid, p_phone text, p_name_first text, p_name_last text, p_email text, p_code_hash text, p_email_code_hash text, p_expires_at timestamptz) RETURNS jsonb
LANGUAGE sql SECURITY INVOKER SET search_path TO 'public', 'pg_temp'
AS $function$ SELECT private.web_checkout_issue_token(p_business_id, p_phone, p_name_first, p_name_last, p_email, p_code_hash, p_email_code_hash, p_expires_at) $function$;

CREATE OR REPLACE FUNCTION public.svc_web_checkout_verify(p_token_id uuid, p_phone text, p_code_hash text) RETURNS jsonb
LANGUAGE sql SECURITY INVOKER SET search_path TO 'public', 'pg_temp'
AS $function$ SELECT private.web_checkout_verify(p_token_id, p_phone, p_code_hash) $function$;

CREATE OR REPLACE FUNCTION public.svc_web_checkout_verify_email(p_token_id uuid, p_code_hash text) RETURNS jsonb
LANGUAGE sql SECURITY INVOKER SET search_path TO 'public', 'pg_temp'
AS $function$ SELECT private.web_checkout_verify_email(p_token_id, p_code_hash) $function$;

CREATE OR REPLACE FUNCTION public.svc_web_checkout_place_order(p_token_id uuid, p_business_id uuid, p_user_id uuid, p_order jsonb) RETURNS jsonb
LANGUAGE sql SECURITY INVOKER SET search_path TO 'public', 'pg_temp'
AS $function$ SELECT private.web_checkout_place_order(p_token_id, p_business_id, p_user_id, p_order) $function$;

REVOKE ALL ON FUNCTION public.svc_web_checkout_issue_token(uuid, text, text, text, text, text, text, timestamptz),
  public.svc_web_checkout_verify(uuid, text, text),
  public.svc_web_checkout_verify_email(uuid, text),
  public.svc_web_checkout_place_order(uuid, uuid, uuid, jsonb)
  FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.svc_web_checkout_issue_token(uuid, text, text, text, text, text, text, timestamptz),
  public.svc_web_checkout_verify(uuid, text, text),
  public.svc_web_checkout_verify_email(uuid, text),
  public.svc_web_checkout_place_order(uuid, uuid, uuid, jsonb)
  TO service_role;
