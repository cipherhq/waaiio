-- Rollback of M683 (flip private.reply_fair_use_release_ready to true). NOT a migration:
-- copy into a new, reviewed migration with its own number, catalog delta and Owner
-- approval if a revert is needed.
--
-- READ FIRST: before running, confirm no `platform_config_versions` snapshot carries a
-- `reply_fair_use` key. If one does, revert that snapshot first (M416 history) or the
-- counter will keep reading its saved settings after this rollback. The gate only
-- controls whether a new save is accepted; existing saves stay active until rewritten.
-- Replies are still counted (M653:252-282 is unchanged), but with M683 reverted a new
-- save is refused, so limits cannot be changed from the admin.
--
-- This rollback restores M598's shipped body ` SELECT false `. Attributes unchanged.

BEGIN;

CREATE OR REPLACE FUNCTION private.reply_fair_use_release_ready() RETURNS boolean
LANGUAGE sql STABLE SECURITY INVOKER SET search_path = '' AS $$ SELECT false $$;

DO $M683_rollback_verify$
BEGIN
  IF (SELECT private.reply_fair_use_release_ready()) IS DISTINCT FROM false THEN
    RAISE EXCEPTION 'M683 rollback: gate did not revert to false';
  END IF;
  IF (SELECT md5(prosrc) FROM pg_proc
      WHERE oid = 'private.reply_fair_use_release_ready()'::regprocedure)
     IS DISTINCT FROM '3ae94a39ba9f187cd82a90200bb15269' THEN
    RAISE EXCEPTION 'M683 rollback: body md5 did not revert to the M598-shipped value';
  END IF;
END
$M683_rollback_verify$;

COMMIT;
