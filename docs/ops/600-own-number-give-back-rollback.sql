-- Rollback of M600 (own number: give back the "has moved" slot when Meta does not accept the send). NOT a migration:
-- copy into a new, reviewed migration with its own number, catalog delta and Owner approval. Tested by
-- lib/__tests__/own-number-give-back-600.pg.test.ts.
--
-- READ FIRST: roll back the app release first; without these functions a left number's "has moved" reply is not
-- sent at all (the app refuses when the slot cannot be taken). Counters keep their hits; nothing else changes.
BEGIN;

DROP FUNCTION public.own_number_give_back(text, timestamptz, interval);
DROP FUNCTION private.own_number_give_back(text, timestamptz, interval);
DROP FUNCTION public.own_number_take_hit(text, integer, interval);

COMMIT;
