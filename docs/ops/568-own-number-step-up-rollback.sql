-- Rollback of M568 (own-number emailed codes). NOT a migration: copy into a new, reviewed migration with its
-- own number, catalog delta and Owner approval. Tested by lib/__tests__/own-number-step-up-568-db.test.ts.
--
-- READ FIRST: roll back the app release and any later migration that uses these functions (connect again,
-- change, leave) first; without them those actions refuse. Codes waiting to be used are lost: the owner asks
-- for a new one. The audit records stay. Run it before the rollback of M565.
BEGIN;

DROP FUNCTION public.own_number_step_up_confirm(uuid, uuid, uuid, uuid, text, text);
DROP FUNCTION public.own_number_step_up_sent(uuid, uuid);
DROP FUNCTION public.own_number_step_up_start(uuid, uuid, uuid, uuid, text, uuid, text);
DROP FUNCTION private.own_number_step_up_consume(uuid, uuid, uuid, uuid, text, uuid);
DROP FUNCTION private.own_number_step_up_state(uuid, uuid, uuid, text, uuid);
DROP TABLE public.own_number_step_ups;

COMMIT;
