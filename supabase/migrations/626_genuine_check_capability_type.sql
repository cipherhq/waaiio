-- ═══════════════════════════════════════════════════════
-- Migration 626: capability_type gains 'genuine_check' (Waaiio Verify, phase 1: genuine product check)
-- (Requirements #1383 r7, approved by both reviewers; Owner approval of the B and F lines 2026-12-15;
-- Q1 A: a Waaiio admin switches genuine check on per business, so it is stored as a business capability.)
--
-- Why: genuine check is switched on per business by a Waaiio admin (F1, F24). Capabilities are stored in
-- business_capabilities.capability, typed by the capability_type enum (M008), so the enum needs the value
-- before any business can have it. Requirement S11 asks for the ADD VALUE in its own migration file
-- (as M332 did for promo_verification), separate from the genuine-check tables and functions.
--
-- What it changes:
--   * capability_type gets one new label, 'genuine_check', added at the end. Nothing else.
--
-- Additive and inert: no row is written, and no business has the capability until the app (a later PR,
-- shipped switched off) and a Waaiio admin turn it on. No table, column, function, grant, policy, trigger
-- or data change. Existing labels and their order are unchanged.
-- Must be applied BEFORE the app that stores or reads 'genuine_check'.
-- Idempotent: ADD VALUE IF NOT EXISTS; a re-run changes nothing (the self-check at the end must pass each time).
-- No BEGIN/COMMIT: applied as one whole-file statement. The new label is only added here, never used, so it
-- is valid inside that statement's transaction.
-- Rollback: docs/ops/626-genuine-check-capability-type-rollback.sql (PostgreSQL cannot drop an enum label).
-- ═══════════════════════════════════════════════════════

ALTER TYPE public.capability_type ADD VALUE IF NOT EXISTS 'genuine_check';

DO $m626_verify$
BEGIN
  IF (SELECT count(*) FROM pg_enum
       WHERE enumtypid = 'public.capability_type'::regtype AND enumlabel = 'genuine_check') <> 1 THEN
    RAISE EXCEPTION 'M626 verify: capability_type has no genuine_check label';
  END IF;
END $m626_verify$;
