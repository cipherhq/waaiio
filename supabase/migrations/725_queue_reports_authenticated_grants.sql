-- 725: Queue and Document Share — authenticated grants for dashboard surfaces (#1715)
--
-- Root cause (#1715, same class as #478/#496 and M417): queue_entries and
-- customer_reports (M018) have owner RLS policies but no table-level GRANT for
-- the authenticated role. Staging has no ALTER DEFAULT PRIVILEGES coverage, so
-- the merchant's own reads and writes are refused and the pages show no data.
--
-- Grants ONLY the privileges used by confirmed code paths that run as the
-- signed-in merchant (browser createClient(), or server createClient() with the
-- session cookie). Routes that use the service role need nothing here:
-- /api/queue/call-next, /api/queue/update, /api/queue/toggle-pause and
-- /api/reports/send.
--
-- Does NOT grant UPDATE, TRUNCATE, TRIGGER or REFERENCES.
-- Does NOT grant to anon or PUBLIC.
-- Does NOT change RLS policies: both tables keep their M018 owner policies
-- (FOR ALL, USING and WITH CHECK business_id IN the owner's businesses), which
-- scope every command granted below to the merchant's own businesses.
-- Idempotent: GRANT is a no-op if the privilege already exists (production's
-- default privileges already give these).

-- ══════════════════════════════════════════════════════════════
-- queue_entries: app/dashboard/queue/page.tsx
--   SELECT: today's list and the waiting count for a walk-in's estimate
--   INSERT: "+ Walk-in"
-- RLS: "Business owners can manage their queue" (M018)
-- ══════════════════════════════════════════════════════════════
GRANT SELECT, INSERT ON public.queue_entries TO authenticated;

-- ══════════════════════════════════════════════════════════════
-- customer_reports:
--   SELECT: app/dashboard/reports/page.tsx (document list);
--           app/api/reports/upload (INSERT ... RETURNING id);
--           app/api/reports/delete (reads the row before deleting it)
--   INSERT: app/api/reports/upload (document record, session-cookie client)
--   DELETE: app/api/reports/delete (session-cookie client)
-- RLS: "Business owners can manage their reports" (M018)
-- ══════════════════════════════════════════════════════════════
GRANT SELECT, INSERT, DELETE ON public.customer_reports TO authenticated;

-- ══════════════════════════════════════════════════════════════
-- next_queue_number(uuid): app/dashboard/queue/page.tsx ("+ Walk-in")
-- Belt-and-braces: no migration has revoked EXECUTE from PUBLIC, so the
-- signed-in role can already call it. It is SECURITY INVOKER and reads
-- queue_entries, which the SELECT grant above covers.
-- ══════════════════════════════════════════════════════════════
GRANT EXECUTE ON FUNCTION public.next_queue_number(uuid) TO authenticated;
