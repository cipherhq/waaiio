-- ═══════════════════════════════════════════════════════
-- Migration 620: was a shop's reply to customer feedback sent?
-- (Owner 2026-12-14: "yes, start a fix task for each broken page"; feedback-reply fix)
--
-- Why: the Feedback page saved the shop's reply in business_response and never sent it to the customer.
-- The reply is now sent on WhatsApp through the shop's channel by POST /api/feedback/reply, and the shop
-- must see whether it went. A row with business_response but no status is a reply saved before this fix:
-- it was never sent.
--
-- What it changes:
--   * public.customer_feedback.response_status text: 'sending' (claimed by one request, send under way),
--     'sent' (WhatsApp accepted it) or 'not_sent'; NULL = no reply sent through the route yet;
--   * public.customer_feedback.response_failure text: why it was not sent (the app's codes, below); NULL otherwise;
--   * public.customer_feedback.response_status_at timestamptz: when response_status was last set;
--   * customer_feedback_response_status_valid and customer_feedback_response_failure_valid: the two CHECKs;
--   * no new function, no grant, RLS, policy or trigger change. The columns follow the table's existing rules,
--     like every other customer_feedback column. Only the service-role route writes them.
--
-- Existing rows get NULL in all three columns: nothing changes for them.
--
-- Must be applied BEFORE the app that reads or writes these columns (the Feedback page and
-- /api/feedback/reply): PostgREST refuses an unknown column.
-- Idempotent: a re-run adds nothing.
-- No BEGIN/COMMIT: applied as one whole-file statement.
-- Rollback: docs/ops/620-feedback-reply-status-rollback.sql.
-- ═══════════════════════════════════════════════════════

ALTER TABLE public.customer_feedback
  ADD COLUMN IF NOT EXISTS response_status text,
  ADD COLUMN IF NOT EXISTS response_failure text,
  ADD COLUMN IF NOT EXISTS response_status_at timestamptz;

DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint
    WHERE conrelid = 'public.customer_feedback'::regclass
      AND conname = 'customer_feedback_response_status_valid'
  ) THEN
    ALTER TABLE public.customer_feedback
      ADD CONSTRAINT customer_feedback_response_status_valid
      CHECK (response_status IS NULL OR response_status IN ('sending', 'sent', 'not_sent'));
  END IF;

  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint
    WHERE conrelid = 'public.customer_feedback'::regclass
      AND conname = 'customer_feedback_response_failure_valid'
  ) THEN
    ALTER TABLE public.customer_feedback
      ADD CONSTRAINT customer_feedback_response_failure_valid
      CHECK (response_failure IS NULL OR response_failure IN (
        'not_permitted', 'no_channel', 'window_closed', 'not_messaged_yet', 'reply_limit', 'send_failed'
      ));
  END IF;
END $$;
