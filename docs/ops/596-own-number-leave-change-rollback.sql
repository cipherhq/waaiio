-- Rollback of M596 (own number: leave, change, connect again, left-number lookup, daily key erase). NOT a migration: copy into a
-- new, reviewed migration with its own number, catalog delta and Owner approval. Tested by
-- lib/__tests__/own-number-leave-change-596.pg.test.ts.
--
-- READ FIRST: roll back the app release first; without these functions the leave and change screens, the webhook
-- answer from a left number and the daily key erase stop. Numbers already left stay left: their records in
-- own_number_retirements and the audit rows stay, the shop stays on the shared number, and keys not yet erased
-- stay until erased by hand. Run it before the rollbacks of M568 and M565.
BEGIN;

DROP FUNCTION public.own_number_counters_clean();
DROP FUNCTION public.own_number_erase_key(uuid, text);
DROP FUNCTION public.own_number_keys_to_erase(integer);
DROP FUNCTION public.own_number_retired_number(text);
DROP FUNCTION public.own_number_connect_again(uuid, uuid, uuid, uuid, uuid);
DROP FUNCTION public.own_number_start_again(uuid, uuid, text, text, text, text, timestamptz, text, text);
DROP FUNCTION private.own_number_again_refusal(uuid, uuid);
DROP FUNCTION public.own_number_change(uuid, uuid, uuid, uuid, uuid);
DROP FUNCTION public.own_number_start_change(uuid, uuid, text, text, text, text, timestamptz, text, text);
DROP FUNCTION public.own_number_leave(uuid, uuid, uuid, uuid, uuid);
DROP FUNCTION private.own_number_way_out(uuid, text, text, text, boolean);
DROP FUNCTION private.own_number_retire(uuid, uuid, text, text, boolean, uuid);
DROP FUNCTION private.own_number_shared_target(text);

COMMIT;
