-- Rollback for migration 717 (subscriptions.metadata + 'reconciliation_required' webhook status).
--
-- Restores the pre-717 state: drops subscriptions.metadata and restores M362's status CHECK.
--
-- Preflight, so no data is lost silently:
--   * refuses while any processed_webhook_events row has status 'reconciliation_required' (the
--     restored CHECK could not be added over it). Those rows are parked payment evidence; resolve
--     or export them deliberately first.
--   * refuses while any subscriptions row has non-empty metadata (it holds Paystack email_tokens
--     the cancel paths use). Export them first if the rollback is really wanted.

BEGIN;
SET LOCAL lock_timeout = '5s';

DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM public.processed_webhook_events WHERE status = 'reconciliation_required') THEN
    RAISE EXCEPTION 'M717 rollback: processed_webhook_events rows with status reconciliation_required exist';
  END IF;
  IF EXISTS (SELECT 1 FROM public.subscriptions WHERE metadata IS DISTINCT FROM '{}'::jsonb) THEN
    RAISE EXCEPTION 'M717 rollback: subscriptions rows with non-empty metadata exist';
  END IF;
END $$;

ALTER TABLE public.processed_webhook_events DROP CONSTRAINT processed_webhook_events_status_check;
ALTER TABLE public.processed_webhook_events ADD CONSTRAINT processed_webhook_events_status_check
  CHECK (status IN ('received', 'processing', 'completed', 'failed'));

ALTER TABLE public.subscriptions DROP COLUMN metadata;

COMMIT;
