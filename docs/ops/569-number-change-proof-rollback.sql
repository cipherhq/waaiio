-- Rollback of M569 (inbound proof of a number change). NOT a migration: copy into a new, reviewed migration
-- with its own number, catalog delta and Owner approval. Tested by lib/__tests__/number-change-proof-569-db.test.ts.
--
-- READ FIRST: roll back the app release that calls these and any later migration that uses them (the change
-- itself) first; without them a waiting change can never become ready, and its owner starts again. No data is
-- lost. Run it before the rollback of M565.
BEGIN;

DROP FUNCTION public.number_change_returns(uuid, uuid, uuid);
DROP FUNCTION public.number_change_ready(uuid, uuid, uuid);
DROP FUNCTION public.number_change_message_seen(text, text, timestamptz);
DROP FUNCTION private.number_change_open(uuid);

COMMIT;
