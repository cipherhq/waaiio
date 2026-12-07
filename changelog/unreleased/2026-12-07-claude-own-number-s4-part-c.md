## 2026-12-07 — Own number S4 part C: no monthly conversation limit on a shop's own number

**What changed.** A shop on its own WhatsApp number has no monthly conversation limit, and conversations counted while a shop was on its own number never count toward the limit, even after it leaves the number in the same month (Owner, points 15 and 24).
- Migration M583 (`supabase/migrations/583_own_number_conversation_count.sql`): adds `conversation_usage.own_number_conversation_count` (NOT NULL DEFAULT 0) and replaces `increment_message_usage` (same signature) so the database decides "own number" at counting time from the shop's live row (M564 rule; retired rows excluded). `SECURITY DEFINER`, `search_path ''` and the service_role-only ACL are restated (DB-002). Rollback: `docs/ops/583-own-number-conversation-count-rollback.sql`.
- `lib/bot/conversation-guard.ts`: used = total minus own. Over the limit, a shop on its own number (read from its live row with `usesOwnNumber`) is allowed; a failed read keeps the limit and never reaches the allow-on-error answer.
- Billing and WhatsApp usage pages: own-number shops see their count and "No monthly conversation limit on your own number." with no limit, bar or "approaching" line; credit words C34 and C36 (`lib/own-number-words.ts`). Shared shops see the limit on total minus own (same as today when they never had an own number).
- Admin Conversation Usage: an own-number shop shows "Own number" and no over-limit flag; the percent uses total minus own.

**What it affects.** Every limit caller (bot replies, broadcasts, contracts, invoices, polls, surveys, forms, booking and event reminders, scheduled form sends, sequences) through the one guard. Other limits, messaging credit, fees, payouts and charging are unchanged.

**What could break.** The app reads the new column, so M583 must be applied before this app is deployed; before that, the column read fails and the count reads as 0. The admin "Own number" label cannot see the row's key (not readable by admin sessions), so a keyless own row would be labelled own while the limit check still limits it. The admin "Est. Meta cost" still includes own-number conversations.

**Tests.** `lib/__tests__/own-number-conversation-count-583.pg.test.ts` (real PostgreSQL 17, named CI step), `own-number-conversation-limit.test.ts`, `own-number-limit-callers-*.test.ts` (11 callers), `own-number-usage-screens.test.tsx`, `admin/src/__tests__/conversation-usage-own-number.test.tsx`.
