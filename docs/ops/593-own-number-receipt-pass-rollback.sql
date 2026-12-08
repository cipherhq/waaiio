-- Rollback of M593 (own-number receipt pass). NOT a migration: copy into a new, reviewed migration with its
-- own number, catalog delta and Owner approval. Tested by lib/__tests__/own-number-receipt-pass-593.pg.test.ts.
--
-- READ FIRST:
--   * Revert the app part first: the resolver and sender call svc_own_number_pass. The app from before S6a
--     never calls it, so it works with or without these functions.
--   * Once any shop has left or changed its own number (S7) and is inside its 30-day window, reverting means
--     receipts for payments started on the left number are no longer sent and those payments are retried by
--     the hourly reconciliation without end (review B BC2(c)). Fix forward instead while any window is open.
BEGIN;

DROP FUNCTION IF EXISTS public.svc_own_number_pass(uuid, uuid);
DROP FUNCTION IF EXISTS private.own_number_pass(uuid, uuid);

COMMIT;
