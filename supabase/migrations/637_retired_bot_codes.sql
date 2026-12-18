-- ══════════════════════════════════════════════════════════
-- 637: Retired bot-code store and every-role trigger
--
-- S9 (bot code stability), Q7 A (bot code in link), C4.
--
-- From the first genuine-check batch, a business's bot_code must not change.
-- Every non-NULL bot code linked to a genuine-check batch is kept in
-- retired_bot_codes and never reissued, even after the business is deleted.
-- The trigger applies to every role, including service_role (unlike the
-- 508/561 guard, which lets service_role through).
-- ══════════════════════════════════════════════════════════

BEGIN;
SET LOCAL lock_timeout = '5s';

-- Prevent batch/identity writes while installing the guards and backfilling.
LOCK TABLE public.businesses, public.genuine_upload_batches IN SHARE ROW EXCLUSIVE MODE;

-- ── 1. Retired bot-codes store ──
CREATE TABLE IF NOT EXISTS public.retired_bot_codes (
  bot_code text PRIMARY KEY CHECK (bot_code = upper(bot_code)),
  business_id uuid REFERENCES public.businesses(id) ON DELETE SET NULL,
  retired_at timestamptz NOT NULL DEFAULT now()
);
ALTER TABLE public.retired_bot_codes ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON TABLE public.retired_bot_codes FROM PUBLIC, anon, authenticated, service_role;
GRANT SELECT ON TABLE public.retired_bot_codes TO service_role;
COMMENT ON TABLE public.retired_bot_codes IS
  'M637: bot codes permanently reserved for genuine check (S9). ON DELETE SET NULL preserves the reservation after business deletion.';

-- ── 2. Guard: freeze bot_code after the first batch and prevent reuse of retired codes ──
CREATE OR REPLACE FUNCTION private.trg_guard_genuine_bot_code()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE v_code text;
BEGIN
  IF TG_OP = 'UPDATE' THEN
    IF NEW.bot_code IS NOT DISTINCT FROM OLD.bot_code THEN
      RETURN NEW;
    END IF;
    -- Lock-then-check requires fresh READ COMMITTED statement snapshots.
    IF pg_catalog.current_setting('transaction_isolation') <> 'read committed' THEN
      RAISE EXCEPTION 'This operation requires READ COMMITTED isolation' USING ERRCODE = '25001';
    END IF;
    -- UPDATE already holds the business row lock. The batch trigger takes
    -- the same lock before using any code lock, keeping the lock order stable.
    IF EXISTS (SELECT 1 FROM public.genuine_upload_batches WHERE business_id = OLD.id) THEN
      RAISE EXCEPTION 'bot_code cannot change after the first genuine-check batch'
        USING ERRCODE = '23514';
    END IF;
  ELSIF NEW.bot_code IS NOT NULL AND pg_catalog.current_setting('transaction_isolation') <> 'read committed' THEN
    RAISE EXCEPTION 'This operation requires READ COMMITTED isolation' USING ERRCODE = '25001';
  END IF;

  -- Reserve one canonical code at a time. A NULL code claims nothing.
  v_code := upper(NEW.bot_code);
  IF v_code IS NOT NULL THEN
    PERFORM pg_catalog.pg_advisory_xact_lock(pg_catalog.hashtextextended('waaiio:genuine-bot-code:' || v_code, 0));
    IF EXISTS (SELECT 1 FROM public.retired_bot_codes WHERE bot_code = v_code) THEN
      RAISE EXCEPTION 'Bot code is already taken. Please choose a different one.'
        USING ERRCODE = '23514';
    END IF;
  END IF;
  RETURN NEW;
END;
$$;

REVOKE ALL ON FUNCTION private.trg_guard_genuine_bot_code() FROM PUBLIC, anon, authenticated, service_role;

DROP TRIGGER IF EXISTS trg_guard_genuine_bot_code ON public.businesses;
CREATE TRIGGER trg_guard_genuine_bot_code
  BEFORE INSERT OR UPDATE ON public.businesses
  FOR EACH ROW
  EXECUTE FUNCTION private.trg_guard_genuine_bot_code();

-- ── 3. C4: retire the current bot_code on first batch ──
CREATE OR REPLACE FUNCTION private.trg_retire_bot_code_on_batch()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE v_code text;
BEGIN
  IF pg_catalog.current_setting('transaction_isolation') <> 'read committed' THEN
    RAISE EXCEPTION 'This operation requires READ COMMITTED isolation' USING ERRCODE = '25001';
  END IF;
  -- Lock the business before any reservation. UPDATE of bot_code is serialized
  -- on this same row, and the first batch freezes it even when no items exist.
  SELECT upper(b.bot_code) INTO v_code FROM public.businesses b
    WHERE b.id = NEW.business_id FOR UPDATE;
  IF v_code IS NOT NULL THEN
    -- Do not reserve a code while another live business holds a case variant.
    -- This lock is also acquired by the business guard, after its own row lock.
    PERFORM pg_catalog.pg_advisory_xact_lock(pg_catalog.hashtextextended('waaiio:genuine-bot-code:' || v_code, 0));
    IF EXISTS (SELECT 1 FROM public.businesses b
      WHERE b.id <> NEW.business_id AND upper(b.bot_code) = v_code) THEN
      RAISE EXCEPTION 'Bot code is already taken. Please choose a different one.'
        USING ERRCODE = '23514';
    END IF;
    INSERT INTO public.retired_bot_codes (bot_code, business_id)
      VALUES (v_code, NEW.business_id)
      ON CONFLICT (bot_code) DO NOTHING;
    IF NOT EXISTS (SELECT 1 FROM public.retired_bot_codes
                   WHERE bot_code = v_code AND business_id = NEW.business_id) THEN
      RAISE EXCEPTION 'Bot code is already taken. Please choose a different one.'
        USING ERRCODE = '23514';
    END IF;
  END IF;
  RETURN NEW;
END;
$$;

REVOKE ALL ON FUNCTION private.trg_retire_bot_code_on_batch() FROM PUBLIC, anon, authenticated, service_role;

DROP TRIGGER IF EXISTS trg_retire_bot_code_on_batch ON public.genuine_upload_batches;
CREATE TRIGGER trg_retire_bot_code_on_batch
  BEFORE INSERT ON public.genuine_upload_batches
  FOR EACH ROW
  EXECUTE FUNCTION private.trg_retire_bot_code_on_batch();

-- ── 4. Backfill existing batches, preserving all reservations on replay ──
INSERT INTO public.retired_bot_codes (bot_code, business_id)
SELECT DISTINCT upper(b.bot_code), b.id
  FROM public.businesses b
  WHERE b.bot_code IS NOT NULL AND EXISTS (
    SELECT 1 FROM public.genuine_upload_batches WHERE business_id = b.id
  )
ON CONFLICT (bot_code) DO NOTHING;

-- If historical case variants belong to distinct businesses, do not silently
-- select a winner. Fail closed until the existing data is resolved explicitly.
DO $m637_backfill_check$
BEGIN
  IF EXISTS (
    SELECT 1 FROM public.businesses b
    WHERE b.bot_code IS NOT NULL
      AND EXISTS (SELECT 1 FROM public.genuine_upload_batches WHERE business_id = b.id)
      AND (
        NOT EXISTS (SELECT 1 FROM public.retired_bot_codes r
          WHERE r.bot_code = upper(b.bot_code) AND r.business_id = b.id)
        OR EXISTS (SELECT 1 FROM public.businesses rival
          WHERE rival.id <> b.id AND upper(rival.bot_code) = upper(b.bot_code))
      )
  ) THEN
    RAISE EXCEPTION 'M637: existing genuine-check batches have conflicting retired bot codes';
  END IF;
END $m637_backfill_check$;

-- ── 5. Self-verification ──
DO $$
DECLARE v_priv text; v_func regprocedure;
BEGIN
  IF NOT (SELECT relrowsecurity FROM pg_class WHERE oid = 'public.retired_bot_codes'::regclass)
     OR EXISTS (SELECT 1 FROM pg_policy WHERE polrelid = 'public.retired_bot_codes'::regclass) THEN
    RAISE EXCEPTION 'M637 verify: RLS differs from required state';
  END IF;
  IF EXISTS (SELECT 1 FROM pg_class c, aclexplode(c.relacl) a
             WHERE c.oid = 'public.retired_bot_codes'::regclass AND a.grantee = 0) THEN
    RAISE EXCEPTION 'M637 verify: public table grant';
  END IF;
  FOREACH v_priv IN ARRAY ARRAY['SELECT','INSERT','UPDATE','DELETE','TRUNCATE','REFERENCES','TRIGGER','MAINTAIN'] LOOP
    IF v_priv = 'MAINTAIN' AND current_setting('server_version_num')::int < 170000 THEN CONTINUE; END IF;
    IF has_table_privilege('anon','public.retired_bot_codes',v_priv)
       OR has_table_privilege('authenticated','public.retired_bot_codes',v_priv)
       OR has_table_privilege('service_role','public.retired_bot_codes',v_priv) <> (v_priv = 'SELECT') THEN
      RAISE EXCEPTION 'M637 verify: unexpected table grant for %', v_priv;
    END IF;
  END LOOP;
  FOREACH v_func IN ARRAY ARRAY['private.trg_guard_genuine_bot_code()'::regprocedure,
    'private.trg_retire_bot_code_on_batch()'::regprocedure] LOOP
    IF NOT EXISTS (SELECT 1 FROM pg_proc WHERE oid = v_func AND prosecdef AND proconfig = ARRAY['search_path=""'])
       OR EXISTS (SELECT 1 FROM pg_proc f, aclexplode(f.proacl) a WHERE f.oid = v_func AND a.grantee = 0)
       OR has_function_privilege('anon',v_func,'EXECUTE')
       OR has_function_privilege('authenticated',v_func,'EXECUTE')
       OR has_function_privilege('service_role',v_func,'EXECUTE') THEN
      RAISE EXCEPTION 'M637 verify: unexpected attributes or grants for %',v_func;
    END IF;
  END LOOP;
  IF NOT EXISTS (
    SELECT 1 FROM pg_class c JOIN pg_namespace n ON c.relnamespace = n.oid
     WHERE n.nspname = 'public' AND c.relname = 'retired_bot_codes'
  ) THEN
    RAISE EXCEPTION '637: retired_bot_codes table is missing';
  END IF;
  IF NOT EXISTS (
    SELECT 1 FROM pg_trigger t
    JOIN pg_class c ON t.tgrelid = c.oid
    JOIN pg_namespace n ON c.relnamespace = n.oid
     WHERE n.nspname = 'public' AND c.relname = 'businesses'
       AND t.tgname = 'trg_guard_genuine_bot_code'
  ) THEN
    RAISE EXCEPTION '637: trg_guard_genuine_bot_code is missing on businesses';
  END IF;
  IF NOT EXISTS (
    SELECT 1 FROM pg_trigger t
    JOIN pg_class c ON t.tgrelid = c.oid
    JOIN pg_namespace n ON c.relnamespace = n.oid
     WHERE n.nspname = 'public' AND c.relname = 'genuine_upload_batches'
       AND t.tgname = 'trg_retire_bot_code_on_batch'
  ) THEN
    RAISE EXCEPTION '637: trg_retire_bot_code_on_batch is missing on genuine_upload_batches';
  END IF;
END;
$$;

COMMIT;
