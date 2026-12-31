-- ════════════════════════════════════════════════════════════════════════════
-- Rollback for Migration 720 — bot capture store (#1665 slice 2).
--
-- 720 is PURELY ADDITIVE (one table in the existing `private` schema, two
-- functions and two public wrappers; no existing object is changed), so the
-- rollback drops them in reverse dependency order. Nothing to restore.
--
-- Unset WHATSAPP_CAPTURE_STAGING on staging (or deploy an app version without
-- the capture switch) before or with this rollback: with the store gone, a
-- captured send fails closed (it is never sent to Meta). Captured rows are lost;
-- they are only test replies to fictional numbers.
-- ════════════════════════════════════════════════════════════════════════════

BEGIN;

DROP FUNCTION IF EXISTS public.read_bot_captures(text, bigint, timestamptz);
DROP FUNCTION IF EXISTS public.record_bot_capture(text, text, text, text, text, text, jsonb, jsonb, text, text, uuid);
DROP FUNCTION IF EXISTS private.read_bot_captures(text, bigint, timestamptz);
DROP FUNCTION IF EXISTS private.record_bot_capture(text, text, text, text, text, text, jsonb, jsonb, text, text, uuid);
DROP TABLE IF EXISTS private.bot_captures;

COMMIT;
