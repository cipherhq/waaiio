-- ══════════════════════════════════════════════════════════
-- 629: Retired bot-code store and every-role trigger
--
-- S9 (bot code stability), Q7 A (bot code in link), C4.
--
-- While a business has genuine_item_codes rows its bot_code must not change.
-- A bot code that was ever linked to genuine item codes is kept in
-- retired_bot_codes and never reissued, even after the business is deleted.
-- The trigger applies to every role, including service_role (unlike the
-- 508/561 guard, which lets service_role through).
-- ══════════════════════════════════════════════════════════

-- ── 1. Retired bot-codes store ──
CREATE TABLE IF NOT EXISTS public.retired_bot_codes (
  bot_code text PRIMARY KEY,
  business_id uuid REFERENCES public.businesses(id) ON DELETE SET NULL,
  retired_at timestamptz NOT NULL DEFAULT now()
);
ALTER TABLE public.retired_bot_codes ENABLE ROW LEVEL SECURITY;
COMMENT ON TABLE public.retired_bot_codes IS
  'M629: bot codes permanently reserved for genuine check (S9). ON DELETE SET NULL preserves the reservation after business deletion.';

-- ── 2. Guard: prevent bot_code changes when item codes exist, prevent reuse of retired codes ──
CREATE FUNCTION private.trg_guard_genuine_bot_code()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
  v_has_codes boolean;
  v_retired   boolean;
BEGIN
  -- INSERT: check the new bot_code is not retired
  IF TG_OP = 'INSERT' THEN
    SELECT EXISTS (
      SELECT 1 FROM public.retired_bot_codes WHERE bot_code = NEW.bot_code
    ) INTO v_retired;
    IF v_retired THEN
      RAISE EXCEPTION 'bot_code is reserved by a former genuine-check business'
        USING ERRCODE = '23514';
    END IF;
    RETURN NEW;
  END IF;

  -- UPDATE: only act when bot_code is changing
  IF NEW.bot_code IS NOT DISTINCT FROM OLD.bot_code THEN
    RETURN NEW;
  END IF;

  -- Block change when the business has genuine item codes
  SELECT EXISTS (
    SELECT 1 FROM public.genuine_item_codes WHERE business_id = OLD.id LIMIT 1
  ) INTO v_has_codes;
  IF v_has_codes THEN
    RAISE EXCEPTION 'bot_code cannot change while genuine item codes exist'
      USING ERRCODE = '23514';
  END IF;

  -- Block change to a retired code
  SELECT EXISTS (
    SELECT 1 FROM public.retired_bot_codes WHERE bot_code = NEW.bot_code
  ) INTO v_retired;
  IF v_retired THEN
    RAISE EXCEPTION 'bot_code is reserved by a former genuine-check business'
      USING ERRCODE = '23514';
  END IF;

  RETURN NEW;
END;
$$;

REVOKE ALL ON FUNCTION private.trg_guard_genuine_bot_code() FROM PUBLIC;
REVOKE ALL ON FUNCTION private.trg_guard_genuine_bot_code() FROM anon;
REVOKE ALL ON FUNCTION private.trg_guard_genuine_bot_code() FROM authenticated;

DROP TRIGGER IF EXISTS trg_guard_genuine_bot_code ON public.businesses;
CREATE TRIGGER trg_guard_genuine_bot_code
  BEFORE INSERT OR UPDATE ON public.businesses
  FOR EACH ROW
  EXECUTE FUNCTION private.trg_guard_genuine_bot_code();

-- ── 3. C4: retire the current bot_code on first batch ──
CREATE FUNCTION private.trg_retire_bot_code_on_batch()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
BEGIN
  INSERT INTO public.retired_bot_codes (bot_code, business_id)
    SELECT b.bot_code, b.id
      FROM public.businesses b
     WHERE b.id = NEW.business_id
  ON CONFLICT (bot_code) DO NOTHING;
  RETURN NEW;
END;
$$;

REVOKE ALL ON FUNCTION private.trg_retire_bot_code_on_batch() FROM PUBLIC;
REVOKE ALL ON FUNCTION private.trg_retire_bot_code_on_batch() FROM anon;
REVOKE ALL ON FUNCTION private.trg_retire_bot_code_on_batch() FROM authenticated;

DROP TRIGGER IF EXISTS trg_retire_bot_code_on_batch ON public.genuine_upload_batches;
CREATE TRIGGER trg_retire_bot_code_on_batch
  AFTER INSERT ON public.genuine_upload_batches
  FOR EACH ROW
  EXECUTE FUNCTION private.trg_retire_bot_code_on_batch();

-- ── 4. Self-verification ──
DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_class c JOIN pg_namespace n ON c.relnamespace = n.oid
     WHERE n.nspname = 'public' AND c.relname = 'retired_bot_codes'
  ) THEN
    RAISE EXCEPTION '629: retired_bot_codes table is missing';
  END IF;
  IF NOT EXISTS (
    SELECT 1 FROM pg_trigger t
    JOIN pg_class c ON t.tgrelid = c.oid
    JOIN pg_namespace n ON c.relnamespace = n.oid
     WHERE n.nspname = 'public' AND c.relname = 'businesses'
       AND t.tgname = 'trg_guard_genuine_bot_code'
  ) THEN
    RAISE EXCEPTION '629: trg_guard_genuine_bot_code is missing on businesses';
  END IF;
  IF NOT EXISTS (
    SELECT 1 FROM pg_trigger t
    JOIN pg_class c ON t.tgrelid = c.oid
    JOIN pg_namespace n ON c.relnamespace = n.oid
     WHERE n.nspname = 'public' AND c.relname = 'genuine_upload_batches'
       AND t.tgname = 'trg_retire_bot_code_on_batch'
  ) THEN
    RAISE EXCEPTION '629: trg_retire_bot_code_on_batch is missing on genuine_upload_batches';
  END IF;
END;
$$;
