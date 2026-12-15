-- Rollback of M620 (notifications.read_at). NOT a migration: copy into a new, reviewed migration with its
-- own number, catalog delta and Owner approval. Tested by lib/__tests__/notifications-read-at-620.pg.test.ts.
--
-- READ FIRST:
--   * Revert the app first: the dashboard Notifications page filters on read_at and
--     POST /api/notifications/mark-read writes it, and PostgREST refuses an unknown column.
--   * Dropping the column loses which notifications merchants have read. Nothing else reads it.
BEGIN;

ALTER TABLE public.notifications DROP COLUMN IF EXISTS read_at;

COMMIT;
