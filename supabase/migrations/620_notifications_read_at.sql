-- ═══════════════════════════════════════════════════════
-- Migration 620: notifications.read_at, the merchant's read state on the dashboard Notifications page
--
-- Why: the page used notifications.status as its read state. status is the DELIVERY state
-- (notification_status enum: queued, sent, delivered, failed) and almost every row is written as
-- 'delivered', so almost every notification showed as already read. "Mark as read" wrote
-- status = 'read', which is not an enum value, and owners have no UPDATE policy on the table, so the
-- write never landed. The table had no column for "the merchant has seen this".
--
-- What it changes:
--   * public.notifications.read_at timestamptz: when the merchant read it; NULL = unread.
--   * no new function, no grant, RLS, policy, index or trigger change. Owners keep SELECT only;
--     the app marks rows read through POST /api/notifications/mark-read (owner check, service role,
--     scoped to the business).
--
-- Existing rows get NULL: they show as unread until the merchant opens them or presses "Mark all as read".
-- status keeps its meaning (delivery) and is not touched: the broadcasts history counts sent/failed from it.
--
-- Must be applied BEFORE the app: the page filters on read_at and the route writes it, and PostgREST
-- refuses an unknown column.
-- Idempotent: a re-run adds nothing.
-- No BEGIN/COMMIT: applied as one whole-file statement.
-- Rollback: docs/ops/620-notifications-read-at-rollback.sql.
-- ═══════════════════════════════════════════════════════

ALTER TABLE public.notifications
  ADD COLUMN IF NOT EXISTS read_at timestamptz;
