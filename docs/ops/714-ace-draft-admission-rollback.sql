-- ════════════════════════════════════════════════════════════════════════════
-- Rollback for Migration 714 — Ace drafts admission, finish/release and usage log.
--
-- 714 is PURELY ADDITIVE (one new table and three new functions; no existing
-- object is rewritten; M669's consume_ace_setup_request is untouched), so the
-- rollback drops them in reverse dependency order. Nothing to restore.
--
-- Deploy the app version without Ace drafts (whose setup chat and photo reader
-- call M669 again) before or with this rollback. Counts already in
-- ai_usage.ace_setup_count stay as they are, so a shop's current month is kept.
-- ════════════════════════════════════════════════════════════════════════════

BEGIN;

DROP FUNCTION IF EXISTS public.release_ace_request(uuid, uuid, text, integer, integer);
DROP FUNCTION IF EXISTS public.finish_ace_request(uuid, uuid, integer, integer);
DROP FUNCTION IF EXISTS public.admit_ace_request(uuid, integer, text, text);
DROP TABLE IF EXISTS public.ace_draft_log;

COMMIT;
