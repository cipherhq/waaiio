-- M683: Unlock fair-use reply settings for the Nigeria pricing build.
--
-- Nigeria pricing requirements doc §4 step 1 (r25 at
-- ~/Documents/Waaiio-work/requirements-nigeria-pricing-build.md, two independent reviewer
-- approvals on r24, Owner approval on r25 2026-12-23).
--
-- M598 shipped `private.reply_fair_use_release_ready()` returning false, which refuses
-- the `reply_fair_use` settings save (M598:871-874). Replies are already counted without
-- settings wherever the messaging gate is on (M653:252-282), but no one is charged while
-- the save is refused. This migration flips the gate to true so an admin can save
-- `reply_fair_use` via the existing `svc_save_commercial_config` route; the FIRST save
-- must carry either `counting_starts_at` at the start of a UTC month or a `soft_until`
-- past month-end, so no shop starts over the limit (operational, enforced at save time by
-- the Owner-approved checklist; no code change here).
--
-- Attributes and ACL are unchanged (SECURITY INVOKER, LANGUAGE sql, STABLE,
-- SET search_path = ''). No table, grant, trigger, view or policy change. The function
-- lives in the `private` schema and has no app-role EXECUTE, matching M598's shape.
-- Idempotent: accepts either the pre- or post-flip body on re-run (drift pin below).
--
-- DB-001/DB-002/DB-006: not affected (no SECURITY DEFINER change, no extension dependency,
-- no step-up action list).

DO $M683$
BEGIN
  -- Drift pin: this migration only runs against the known M598 body. Either the pre-flip
  -- state (SELECT false, md5 3ae94a39ba9f187cd82a90200bb15269) or the post-flip state
  -- (SELECT true, md5 f7754db18b4915afa6efd55215665840) is accepted for a clean re-run.
  IF (SELECT md5(prosrc) FROM pg_proc
      WHERE oid = 'private.reply_fair_use_release_ready()'::regprocedure)
     NOT IN ('3ae94a39ba9f187cd82a90200bb15269', 'f7754db18b4915afa6efd55215665840') THEN
    RAISE EXCEPTION 'M683: private.reply_fair_use_release_ready() has drifted from the M598 body; refusing to apply';
  END IF;

  -- Confirm attributes match M598 before we replace. SECURITY INVOKER, LANGUAGE sql,
  -- STABLE (provolatile='s'), SET search_path = '' (stored as `search_path=""` in proconfig;
  -- see M598:1246, M602:657, M418:368 comment).
  IF NOT EXISTS (
    SELECT 1 FROM pg_proc p
    WHERE p.oid = 'private.reply_fair_use_release_ready()'::regprocedure
      AND p.prosecdef = false
      AND p.prolang = (SELECT oid FROM pg_language WHERE lanname = 'sql')
      AND p.provolatile = 's'
      AND 'search_path=""'::text = ANY(COALESCE(p.proconfig, ARRAY[]::text[]))
  ) THEN
    RAISE EXCEPTION 'M683: private.reply_fair_use_release_ready() attributes have drifted from M598; refusing to apply';
  END IF;
END
$M683$;

-- Flip to true. Same attributes as M598:309.
CREATE OR REPLACE FUNCTION private.reply_fair_use_release_ready() RETURNS boolean
LANGUAGE sql STABLE SECURITY INVOKER SET search_path = '' AS $$ SELECT true $$;

-- Verify the flip.
DO $M683_verify$
BEGIN
  IF (SELECT private.reply_fair_use_release_ready()) IS DISTINCT FROM true THEN
    RAISE EXCEPTION 'M683: private.reply_fair_use_release_ready() still returns % after flip',
      private.reply_fair_use_release_ready();
  END IF;

  IF (SELECT md5(prosrc) FROM pg_proc
      WHERE oid = 'private.reply_fair_use_release_ready()'::regprocedure)
     IS DISTINCT FROM 'f7754db18b4915afa6efd55215665840' THEN
    RAISE EXCEPTION 'M683: post-flip body md5 drift';
  END IF;

  -- Attributes preserved. proconfig stores `SET search_path = ''` as `search_path=""`.
  IF NOT EXISTS (
    SELECT 1 FROM pg_proc p
    WHERE p.oid = 'private.reply_fair_use_release_ready()'::regprocedure
      AND p.prosecdef = false
      AND p.prolang = (SELECT oid FROM pg_language WHERE lanname = 'sql')
      AND p.provolatile = 's'
      AND 'search_path=""'::text = ANY(COALESCE(p.proconfig, ARRAY[]::text[]))
  ) THEN
    RAISE EXCEPTION 'M683: attributes changed after replace';
  END IF;
END
$M683_verify$;
