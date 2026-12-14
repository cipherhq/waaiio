-- Rollback of M621 (feedback reply send status). NOT a migration: copy into a new, reviewed migration with its
-- own number, catalog delta and Owner approval. Tested by lib/__tests__/feedback-reply-status-621.pg.test.ts.
--
-- READ FIRST:
--   * Revert the app first: the Feedback page and /api/feedback/reply name these columns, and PostgREST refuses
--     an unknown column, so dropping them under the new app breaks the Feedback page.
--   * Dropping the columns loses the record of which replies were sent. business_response itself is kept.
BEGIN;

ALTER TABLE public.customer_feedback DROP CONSTRAINT IF EXISTS customer_feedback_response_failure_valid;
ALTER TABLE public.customer_feedback DROP CONSTRAINT IF EXISTS customer_feedback_response_status_valid;
ALTER TABLE public.customer_feedback DROP COLUMN IF EXISTS response_status_at;
ALTER TABLE public.customer_feedback DROP COLUMN IF EXISTS response_failure;
ALTER TABLE public.customer_feedback DROP COLUMN IF EXISTS response_status;

COMMIT;
