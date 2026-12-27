-- ════════════════════════════════════════════════════════════════════════════
-- Rollback for Migration 713 — Starter quiet-shop pause (F19/F16).
--
-- 713 is PURELY ADDITIVE (a new private schema, a new service-only table, new
-- functions + wrappers; no existing object is rewritten), so rollback is a clean
-- drop in reverse dependency order. Nothing to restore.
--
-- Safe while inert (no starter_dormancy config set): no shop is paused, no notice
-- row exists, and the bot gate (lib/bot/quiet-shop.ts) fails open when the wrapper
-- is gone — so dropping these never pauses a shop. Deploy the app change that
-- removes the gate call alongside or before this rollback.
-- ════════════════════════════════════════════════════════════════════════════

BEGIN;

-- §1. Public SECURITY INVOKER wrappers.
DROP FUNCTION IF EXISTS public.is_starter_dormant(uuid, timestamptz);
DROP FUNCTION IF EXISTS public.due_dormancy_owner_notices(timestamptz);
DROP FUNCTION IF EXISTS public.record_dormancy_notice(uuid, text, text, date, interval, timestamptz);

-- §2. Private SECURITY DEFINER functions.
DROP FUNCTION IF EXISTS starter_dormancy_private.is_starter_dormant(uuid, timestamptz);
DROP FUNCTION IF EXISTS starter_dormancy_private.due_dormancy_owner_notices(timestamptz);
DROP FUNCTION IF EXISTS starter_dormancy_private.record_dormancy_notice(uuid, text, text, date, interval, timestamptz);
DROP FUNCTION IF EXISTS starter_dormancy_private.country_dormancy_setting(text, timestamptz);

-- §3. Notice guard table.
DROP TABLE IF EXISTS public.starter_dormancy_notices;

-- §4. Private schema (now empty).
DROP SCHEMA IF EXISTS starter_dormancy_private;

COMMIT;
