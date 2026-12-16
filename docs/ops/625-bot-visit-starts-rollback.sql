-- Rollback of M625 (bot_visit_starts, visit-trigger conversation starts). NOT a migration: copy into a new,
-- reviewed migration with its own number, catalog delta and Owner approval. Tested by
-- lib/__tests__/bot-visit-starts-625.pg.test.ts.
--
-- READ FIRST:
--   * Revert the app first: the bot calls svc_claim_bot_visit_start for shops with a visit trigger.
--     Without the function the call fails and the app fails closed (no First/Return Visit, no After Signup),
--     so the bot itself keeps working, but those automations stop.
--   * Dropping the table loses each customer's last conversation start; after a re-apply, every customer's
--     next new session counts as a start once.
BEGIN;

DROP FUNCTION IF EXISTS public.svc_claim_bot_visit_start(uuid, text);
DROP FUNCTION IF EXISTS private.claim_bot_visit_start(uuid, text);
DROP TABLE IF EXISTS public.bot_visit_starts;

COMMIT;
