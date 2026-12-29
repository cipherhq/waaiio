-- ════════════════════════════════════════════════════════════════════════════
-- Migration 717: subscriptions.metadata column + webhook reconciliation status.
--
-- Two schema gaps found while building PR #1656 (Paystack renewals). Both pre-exist this change.
--
-- 1. public.subscriptions has no `metadata` column in any migration, yet the code reads it:
--    the owner downgrade route (app/api/subscriptions/cancel) selects it to find the Paystack
--    email_token, and M505's complete_owner_subscription_downgrade compares it in its snapshot.
--    On a schema built from the migrations, that select fails, and the downgrade answers 503.
--    Added as jsonb NOT NULL DEFAULT '{}' (the shape every reader and M505 expect). If a
--    database already has the column, it must be jsonb, or this refuses (no silent retype).
--
-- 2. processed_webhook_events.status CHECK (M232, restated by M362) allows only received /
--    processing / completed / failed, but the Paystack webhook parks unresolved charges as
--    'reconciliation_required', and the retry-failed-charges cron reads that status. Those park
--    writes were refused by the constraint, so parked events were never stored. The CHECK now
--    also allows 'reconciliation_required'. Guarded on the exact final-state definition (M362);
--    any other definition stops the migration.
--
-- No data is changed. No function, grant or policy is changed (the new column takes the
-- table's existing grants and RLS: a shop owner reads only their own subscription row).
-- Rollback: docs/ops/717-subscription-metadata-and-reconciliation-status-rollback.sql
-- ════════════════════════════════════════════════════════════════════════════

BEGIN;
SET LOCAL lock_timeout = '5s';

-- 1. subscriptions.metadata
DO $$
DECLARE
  v_type text;
BEGIN
  SELECT format_type(a.atttypid, a.atttypmod) INTO v_type
    FROM pg_catalog.pg_attribute a
   WHERE a.attrelid = 'public.subscriptions'::regclass AND a.attname = 'metadata' AND NOT a.attisdropped;
  IF v_type IS NULL THEN
    ALTER TABLE public.subscriptions ADD COLUMN metadata jsonb NOT NULL DEFAULT '{}'::jsonb;
  ELSIF v_type <> 'jsonb' THEN
    RAISE EXCEPTION 'M717: public.subscriptions.metadata exists with type %, expected jsonb', v_type;
  END IF;
END $$;

-- 2. processed_webhook_events.status allows 'reconciliation_required'
DO $$
DECLARE
  v_def text;
  c_old CONSTANT text := 'CHECK ((status = ANY (ARRAY[''received''::text, ''processing''::text, ''completed''::text, ''failed''::text])))';
  c_new CONSTANT text := 'CHECK ((status = ANY (ARRAY[''received''::text, ''processing''::text, ''completed''::text, ''failed''::text, ''reconciliation_required''::text])))';
BEGIN
  SELECT pg_catalog.pg_get_constraintdef(c.oid) INTO v_def
    FROM pg_catalog.pg_constraint c
   WHERE c.conrelid = 'public.processed_webhook_events'::regclass
     AND c.conname = 'processed_webhook_events_status_check';
  IF v_def = c_new THEN
    RETURN;  -- already applied
  ELSIF v_def IS DISTINCT FROM c_old THEN
    RAISE EXCEPTION 'M717: processed_webhook_events_status_check is %, expected the M362 definition', coalesce(v_def, '<missing>');
  END IF;
  ALTER TABLE public.processed_webhook_events DROP CONSTRAINT processed_webhook_events_status_check;
  ALTER TABLE public.processed_webhook_events ADD CONSTRAINT processed_webhook_events_status_check
    CHECK (status IN ('received', 'processing', 'completed', 'failed', 'reconciliation_required'));
END $$;

COMMIT;
