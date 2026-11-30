-- Rollback of M565 (own-number objects). NOT a migration: copy into a new, reviewed migration with its
-- own number, catalog delta and Owner approval. Tested by lib/__tests__/own-number-objects-565-db.test.ts.
--
-- READ FIRST (r5 review B, BC2):
--   * Safe only before any shop connects its own number. It refuses when the mode is not off, when any
--     shop has connected, or when a retirement or an open attempt exists: it would delete the audit, the
--     30-day number block and the notice addresses. Then fix forward, or first move those shops to the
--     shared number with the support way out.
--   * Roll back any later migration and app release that uses these objects first (M3 reads the audit).
--   * The proved notice addresses are deleted: every owner must prove an email again. The first one then
--     needs no wait, so do not roll back once owners have proved theirs unless the Owner accepts that.
--   * Dropping the tables takes ACCESS EXCLUSIVE on auth.users and whatsapp_channel_candidates (their
--     foreign keys): sign-ins wait. Run it at a quiet time.
--   * To stop new connects, the mode is enough: SELECT private.own_number_set_mode('off', '<operator>', '<reason>');
BEGIN;

-- No connect or start can slip in between the check and the drop.
LOCK TABLE public.own_number_connect_mode, public.own_number_attempts, public.own_number_retirements,
  public.own_number_audit IN ACCESS EXCLUSIVE MODE;

DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM public.own_number_connect_mode WHERE mode <> 'off')
     OR EXISTS (SELECT 1 FROM public.own_number_audit WHERE action IN ('connect', 'refresh'))
     OR EXISTS (SELECT 1 FROM public.own_number_retirements)
     OR EXISTS (SELECT 1 FROM public.own_number_attempts a JOIN public.whatsapp_channel_candidates c ON c.id = a.attempt_id
                 WHERE c.status IN ('pending', 'validating', 'ready')) THEN
    RAISE EXCEPTION 'M565 rollback refused: own numbers are in use or the mode is not off';
  END IF;
END $$;

DROP FUNCTION public.own_number_notice_old_told(uuid, text);
DROP FUNCTION public.own_number_notice_sync(uuid);
DROP FUNCTION public.own_number_notice_prove(uuid, text, text, uuid);
DROP FUNCTION public.own_number_take(text, integer, interval);
DROP FUNCTION public.own_number_refresh(uuid, uuid, uuid, text, text, text, text, text, timestamptz);
DROP FUNCTION public.own_number_connect(uuid, uuid, uuid, uuid);
DROP FUNCTION public.own_number_start_attempt(uuid, uuid, text, text, text, text, timestamptz, text, text);
DROP FUNCTION public.own_number_precheck(uuid, uuid);
DROP FUNCTION private.own_number_set_mode(text, text, text, uuid, timestamptz);
DROP FUNCTION private.own_number_number_refusal(uuid, text, text);
DROP FUNCTION private.own_number_shop_refusal(uuid, uuid);
DROP FUNCTION private.own_number_usable_email(uuid);
DROP FUNCTION private.own_number_mode_allows(uuid);
DROP TABLE public.own_number_counters, public.own_number_notice_addresses, public.own_number_notice_proofs, public.own_number_health,
  public.own_number_audit, public.own_number_retirements, public.own_number_attempts, public.own_number_connect_mode;

COMMIT;
