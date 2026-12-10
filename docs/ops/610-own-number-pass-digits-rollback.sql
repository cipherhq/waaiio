-- Rollback of M610 (own-number pass digits). NOT a migration: copy into a new, reviewed migration with its
-- own number, catalog delta and Owner approval. Tested by lib/__tests__/own-number-pass-digits-610.pg.test.ts.
--
-- READ FIRST:
--   * Revert the app first: app/payment-success/page.tsx calls svc_own_number_pass_digits. Without the
--     function the page fails closed (manual "return to your WhatsApp conversation" message), as before M610.
--   * M593 (own_number_pass, svc_own_number_pass) and own_number_retirements are untouched.
BEGIN;

DROP FUNCTION IF EXISTS public.svc_own_number_pass_digits(uuid, uuid);
DROP FUNCTION IF EXISTS private.own_number_pass_digits(uuid, uuid);

COMMIT;
