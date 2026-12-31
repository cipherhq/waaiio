-- ════════════════════════════════════════════════════════════════════════════
-- Migration 720: bot capture store (#1665 r7, WhatsApp conversation tester, slice 2).
--
-- Requirements: S5 (captured bot replies stored with run id, recipient, business
-- id when known, sequence, time, message type, text, header, footer, button
-- ids/titles, list-row ids/titles/descriptions and media; read back for one
-- recipient, optionally since a timestamp; a non-public schema, RLS on, no anon/authenticated
-- access, service role only; rows older than 7 days purged; ships inert ahead
-- of the app), S2 (only the reserved fictional range +1 202 555 0100–0199 can
-- ever be stored: CHECK on the exact normalised form).
--
-- PURELY ADDITIVE and INERT: one table, two functions and their service_role-only
-- public wrappers. No existing object is changed. Rows are only written by the
-- staging capture switch (lib/bot-capture/capture-switch.ts), which never captures
-- on any project but staging and is off unless WHATSAPP_CAPTURE_STAGING=on.
-- No phone number other than a reserved fictional one, and no secret, is stored.
--
-- §1 Schema check: existing `private` (service_role USAGE only).
-- §2 private.bot_captures (id = per-store sequence used as the read cursor).
-- §3 record_bot_capture(...): validate, purge > 7 days, insert, return id.
-- §4 read_bot_captures(recipient, after_id, since): one recipient's rows after a cursor
--    and, optionally, at or after a timestamp.
-- §5 Public SECURITY INVOKER wrappers for .rpc(), service_role only.
-- §6 Contract verification (DB-002: SECURITY INVOKER + search_path=''; DB-003: RLS).
-- ════════════════════════════════════════════════════════════════════════════

BEGIN;
SET LOCAL lock_timeout = '5s';

-- ════════════════════════════════════════════════════════════════════════════
-- §1. Schema: the existing app schema `private` (read by the Release V3 catalog gate).
-- ════════════════════════════════════════════════════════════════════════════
DO $$
BEGIN
  IF has_schema_privilege('anon', 'private', 'USAGE')
     OR has_schema_privilege('authenticated', 'private', 'USAGE')
     OR NOT has_schema_privilege('service_role', 'private', 'USAGE') THEN
    RAISE EXCEPTION 'M720 requires schema private with USAGE for service_role only';
  END IF;
END;
$$;

-- ════════════════════════════════════════════════════════════════════════════
-- §2. One row per captured send.
-- ════════════════════════════════════════════════════════════════════════════
CREATE TABLE private.bot_captures (
  id              bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  captured_at     timestamptz NOT NULL DEFAULT pg_catalog.clock_timestamp() CHECK (pg_catalog.isfinite(captured_at)),
  recipient       text NOT NULL CHECK (recipient ~ '^\+1202555(01[0-9][0-9])$'),
  phone_number_id text NOT NULL CHECK (phone_number_id ~ '^[0-9]{1,30}$'),
  message_type    text NOT NULL CHECK (message_type IN ('text', 'buttons', 'list', 'image', 'document', 'audio', 'template', 'other')),
  text            text CHECK (text IS NULL OR pg_catalog.length(text) <= 8192),
  header          text CHECK (header IS NULL OR pg_catalog.length(header) <= 1024),
  footer          text CHECK (footer IS NULL OR pg_catalog.length(footer) <= 1024),
  buttons         jsonb CHECK (buttons IS NULL OR pg_catalog.jsonb_typeof(buttons) = 'array'),
  rows            jsonb CHECK (rows IS NULL OR pg_catalog.jsonb_typeof(rows) = 'array'),
  media_url       text CHECK (media_url IS NULL OR pg_catalog.length(media_url) <= 2048),
  -- The tester run that caused the send (from the signed inbound message id), when known.
  run_id          text CHECK (run_id IS NULL OR run_id ~ '^[A-Za-z0-9_-]{1,64}$'),
  -- The business the sender was bound to, when known. A label only: no foreign key, so a
  -- capture never blocks deleting a business, and the row is purged within 7 days anyway.
  business_id     uuid
);
CREATE INDEX bot_captures_recipient_id ON private.bot_captures (recipient, id);
CREATE INDEX bot_captures_captured_at ON private.bot_captures (captured_at);

ALTER TABLE private.bot_captures ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON TABLE private.bot_captures FROM PUBLIC, anon, authenticated, service_role;
GRANT SELECT, INSERT, DELETE ON TABLE private.bot_captures TO service_role;

-- ════════════════════════════════════════════════════════════════════════════
-- §3. Write: validates, purges rows older than 7 days, stores one capture.
-- ════════════════════════════════════════════════════════════════════════════
CREATE FUNCTION private.record_bot_capture(
  p_recipient text,
  p_phone_number_id text,
  p_message_type text,
  p_text text,
  p_header text,
  p_footer text,
  p_buttons jsonb,
  p_rows jsonb,
  p_media_url text,
  p_run_id text,
  p_business_id uuid
)
RETURNS bigint
LANGUAGE plpgsql
SECURITY INVOKER
SET search_path = ''
AS $$
DECLARE
  v_id bigint;
BEGIN
  IF p_recipient IS NULL OR p_recipient !~ '^\+1202555(01[0-9][0-9])$' THEN
    RAISE EXCEPTION 'Capture recipient is outside the reserved range' USING ERRCODE = '22023';
  END IF;

  DELETE FROM private.bot_captures
   WHERE captured_at < pg_catalog.clock_timestamp() - interval '7 days';

  INSERT INTO private.bot_captures (recipient, phone_number_id, message_type, text, header, footer, buttons, rows, media_url, run_id, business_id)
  VALUES (p_recipient, p_phone_number_id, p_message_type, p_text, p_header, p_footer, p_buttons, p_rows, p_media_url, p_run_id, p_business_id)
  RETURNING id INTO v_id;

  RETURN v_id;
END;
$$;

-- ════════════════════════════════════════════════════════════════════════════
-- §4. Read: one exact recipient, rows after a cursor and (optionally) captured at or
--     after p_since, oldest first, at most 200. No pattern match, no list parameter
--     (S5: exact normalised match only).
-- ════════════════════════════════════════════════════════════════════════════
CREATE FUNCTION private.read_bot_captures(p_recipient text, p_after_id bigint, p_since timestamptz)
RETURNS TABLE (
  id bigint,
  captured_at timestamptz,
  run_id text,
  business_id uuid,
  message_type text,
  text text,
  header text,
  footer text,
  buttons jsonb,
  rows jsonb,
  media_url text
)
LANGUAGE sql
STABLE
SECURITY INVOKER
SET search_path = ''
AS $$
  SELECT c.id, c.captured_at, c.run_id, c.business_id, c.message_type, c.text, c.header, c.footer, c.buttons, c.rows, c.media_url
    FROM private.bot_captures c
   WHERE c.recipient = p_recipient
     AND c.id > COALESCE(p_after_id, 0)
     AND (p_since IS NULL OR c.captured_at >= p_since)
   ORDER BY c.id
   LIMIT 200;
$$;

REVOKE ALL ON FUNCTION private.record_bot_capture(text, text, text, text, text, text, jsonb, jsonb, text, text, uuid) FROM PUBLIC, anon, authenticated, service_role;
REVOKE ALL ON FUNCTION private.read_bot_captures(text, bigint, timestamptz) FROM PUBLIC, anon, authenticated, service_role;
GRANT EXECUTE ON FUNCTION private.record_bot_capture(text, text, text, text, text, text, jsonb, jsonb, text, text, uuid) TO service_role;
GRANT EXECUTE ON FUNCTION private.read_bot_captures(text, bigint, timestamptz) TO service_role;

-- ════════════════════════════════════════════════════════════════════════════
-- §5. Public wrappers so the server client can call them with .rpc().
--     SECURITY INVOKER: they run as service_role and add no privilege.
-- ════════════════════════════════════════════════════════════════════════════
CREATE FUNCTION public.record_bot_capture(
  p_recipient text,
  p_phone_number_id text,
  p_message_type text,
  p_text text,
  p_header text,
  p_footer text,
  p_buttons jsonb,
  p_rows jsonb,
  p_media_url text,
  p_run_id text,
  p_business_id uuid
)
RETURNS bigint LANGUAGE sql SECURITY INVOKER SET search_path = '' AS $$
  SELECT private.record_bot_capture(p_recipient, p_phone_number_id, p_message_type, p_text, p_header, p_footer, p_buttons, p_rows, p_media_url, p_run_id, p_business_id);
$$;

CREATE FUNCTION public.read_bot_captures(p_recipient text, p_after_id bigint, p_since timestamptz)
RETURNS TABLE (
  id bigint,
  captured_at timestamptz,
  run_id text,
  business_id uuid,
  message_type text,
  text text,
  header text,
  footer text,
  buttons jsonb,
  rows jsonb,
  media_url text
)
LANGUAGE sql STABLE SECURITY INVOKER SET search_path = '' AS $$
  SELECT * FROM private.read_bot_captures(p_recipient, p_after_id, p_since);
$$;

REVOKE ALL ON FUNCTION public.record_bot_capture(text, text, text, text, text, text, jsonb, jsonb, text, text, uuid) FROM PUBLIC, anon, authenticated, service_role;
REVOKE ALL ON FUNCTION public.read_bot_captures(text, bigint, timestamptz) FROM PUBLIC, anon, authenticated, service_role;
GRANT EXECUTE ON FUNCTION public.record_bot_capture(text, text, text, text, text, text, jsonb, jsonb, text, text, uuid) TO service_role;
GRANT EXECUTE ON FUNCTION public.read_bot_captures(text, bigint, timestamptz) TO service_role;

-- ════════════════════════════════════════════════════════════════════════════
-- §6. Contract verification.
-- ════════════════════════════════════════════════════════════════════════════
DO $$
DECLARE
  v_fn text;
BEGIN
  FOREACH v_fn IN ARRAY ARRAY[
    'private.record_bot_capture(text,text,text,text,text,text,jsonb,jsonb,text,text,uuid)',
    'private.read_bot_captures(text,bigint,timestamptz)',
    'public.record_bot_capture(text,text,text,text,text,text,jsonb,jsonb,text,text,uuid)',
    'public.read_bot_captures(text,bigint,timestamptz)'
  ] LOOP
    IF has_function_privilege('anon', v_fn, 'EXECUTE')
       OR has_function_privilege('authenticated', v_fn, 'EXECUTE')
       OR NOT has_function_privilege('service_role', v_fn, 'EXECUTE') THEN
      RAISE EXCEPTION 'M720: unexpected grants on %', v_fn;
    END IF;
    IF EXISTS (
      SELECT 1 FROM pg_catalog.pg_proc
       WHERE oid = v_fn::regprocedure
         AND (prosecdef OR proconfig IS DISTINCT FROM ARRAY['search_path=""'])
    ) THEN
      RAISE EXCEPTION 'M720: % must be SECURITY INVOKER with search_path=''''', v_fn;
    END IF;
  END LOOP;

  IF NOT (SELECT relrowsecurity FROM pg_catalog.pg_class WHERE oid = 'private.bot_captures'::regclass) THEN
    RAISE EXCEPTION 'M720: RLS must be on for private.bot_captures';
  END IF;
  IF EXISTS (SELECT 1 FROM pg_catalog.pg_policy WHERE polrelid = 'private.bot_captures'::regclass) THEN
    RAISE EXCEPTION 'M720: private.bot_captures must have no policies';
  END IF;
  IF has_table_privilege('anon', 'private.bot_captures', 'SELECT,INSERT,UPDATE,DELETE,TRUNCATE,REFERENCES,TRIGGER')
     OR has_table_privilege('authenticated', 'private.bot_captures', 'SELECT,INSERT,UPDATE,DELETE,TRUNCATE,REFERENCES,TRIGGER') THEN
    RAISE EXCEPTION 'M720: app roles must have no privilege on private.bot_captures';
  END IF;
END;
$$;

COMMIT;
