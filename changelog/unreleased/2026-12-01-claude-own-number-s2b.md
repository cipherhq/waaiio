## 2026-12-01 — Own number, slice S2b: the shared number and chats after a shop connects

- **What changed (M567, `567_shared_conversation_after_connect.sql`):** `get_shared_conversation` also returns the chat that was going on when the shop connected its own number: same session, sender, shop and shared number as today's rule, the shop's latest `own_number_audit` 'connect' row made from that same shared number, started before it, for at most 24 hours after it. The answer gains `moved`. `select_shared_conversation` is not changed, so no new chat can be bound. Attributes, owner and grants are M493's (checked in the file and against both release locks).
- **Reply on the shared number (`lib/channels/own-number-moved.ts`, `lib/bot/bot.service.ts`):** a shop whose own number is connected gets one fixed text: "*{Shop}* now has its own WhatsApp number. Message them here: {link}" (Owner-approved, O15; the permanent `/m/<CODE>` link, no wa.me). If that number is blocked (`own_number_health`) or not connected: "{Shop}'s WhatsApp isn't working right now. Please try again later." Checked as soon as a shop is known and before any session is made: code, capability and giving links, connect/switch, name, directory and suggestion picks, past shops, View Options / My orders, go back, waitlist yes, starting over inside the 24 hours, and a connect that happens while the message is handled. The "Your business selection changed" loop and its leftover sessions are gone for these shops.
- **Always Waaiio's message:** platform scope, set immediately before the send; never billed to the shop, never refused by its credit, its suspension or the customer's daily limit.
- **At most once per customer and shop in any 24 hours** (`own_number_take`; the key is an HMAC, no phone stored; taken before the send; refuses on error). A second time is silent and logged. Blocked phones are silent, suspended shops keep today's text, suspended customers get only the neutral reply.
- **Old buttons and lists** of the shop this customer last chose on that number get the same reply; Waaiio's own directory, picker and STOP buttons do not.
- **One chat, two numbers:** on a shop's own number, a chat that started on another number is ended and a new one starts there. Only dedicated numbers, only when both numbers are recorded and differ. A saved-card or waitlist button on the shared number never touches the chat on the own number.
- **STOP, START:** unchanged on both numbers (tested).
- **Not changed:** payments, fees, payouts, refunds, both custody routes, confirmation files, resolver, charging functions, connect routes, `select_shared_conversation`, HOLD_FLAGS. Nothing for leave, change or retirement.
- **Mode off:** M567 finds nothing without a connect row. A message about a shop on a shared number makes exactly the calls it made before (counted on main and here, ten steps). The reply also answers for a shop that already has a working dedicated number today (any connection method), which got the loop before. The session rule acts on every dedicated number when a chat's recorded number differs.
- **Apply order:** M564, M565, then M567, staging then production, straight after merge, before this app code. M567 refuses to run without M565. The current app works unchanged with it (it ignores `moved`).
- **Rollback:** `docs/ops/567-shared-conversation-after-connect-rollback.sql` (M493 body). After any shop has connected, do not revert the app part: fix forward, or first move those shops to the shared number with the support way out.
- **Tests:** `shared-conversation-after-connect-567-db.test.ts` (102, real PostgreSQL, with and without M430), `own-number-shared-bot-db.test.ts` (65, the real signed webhook, channel lookup, bot, sender and `own_number_connect` on real PostgreSQL); both are steps in the PostgreSQL 17 catalog-oracle CI job with exact counts and zero skips. The second fails 38 of its tests on the code before this change. Helper `helpers/pg-supabase.ts`.
- **What could break:** a dedicated-number customer whose open chat carries another number's id starts over once. `findReturningCustomerBusinesses` rows now carry `wa_method`.

### Deviations from r5

1. M3's admin action list is not here (it comes with the override, S7b).
2. The blocked text is also used when the own number is not active or not connected, not only when its health row says blocked: the link would not open a working number.
3. The moved and blocked texts share one 24-hour limit.
4. `get_shared_conversation` returns `moved`, so an old button needs no extra read; r5 did not name it.
5. "Menu" in a 24-hour chat restarts it like "Hi", so it also ends that chat with the reply.

### Known and not changed here

- A shop off the shared number with no dedicated number of its own (legacy) still gets "Your business selection changed": no approved words.
- A follow-up consent tap (`txupdates_`) of a moved shop on the shared number is ignored without a reply (its own channel lookup refuses, as before); RSVP, quote and ticket taps act as before.
- `own_number_counters` rows are not deleted yet: needs a job before opening to everyone.
