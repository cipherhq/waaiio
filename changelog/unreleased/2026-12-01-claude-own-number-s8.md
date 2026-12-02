## 2026-12-02 — Own number, slice S8 (separable part): a message to the new number proves a change (M569)

- **What changed:** migration 569 adds `number_change_open` (private), `number_change_message_seen`, `number_change_ready` and `number_change_returns`; `lib/channels/number-change-proof.ts`; the owner's status route `app/api/whatsapp/number-change/route.ts`; the waiting screen `components/whatsapp/NumberChangeProof.tsx` for S7. `lib/channels/inbound-receipts.ts`: the test for "a real message from a customer" became its own function; the receipt rule is unchanged.
- **Wired into the Meta webhook** (`app/api/webhook/meta-cloud/route.ts`, after #1219 merged): only in the "no channel found" branch, after the signature check; it notes the time and the webhook carries on as before. Nothing starts a change yet (S7) and no page shows the screen, so applying M569 changes nothing for any shop.
- **Counts only:** a real message from a person (not a status update, system notice, or the number itself), sent after the attempt began, to a Meta phone id and account of exactly one open attempt, of kind `change`, on a number that is free for that shop (the M565 rule). First connect and connect again never get a time. 24 hours, whatever end is stored. An owner transfer ends it.
- **Written:** `own_number_attempts.inbound_seen_at`, once. No sender, message id, text, receipt, session, audit or reply. No app role can write it directly.
- **Going back to a number this shop left** (allowed within 30 days, Owner 2026-12-01): any customer’s message counts. The sender then gets the "has moved" reply once S6/S7 are wired, so the server says `returning` and the screen hides “The person who sent it won’t get a reply.”
- **Waits for S7 (Owner 2026-12-01):** a cancelled or expired change is unlinked at Meta if nothing else of the shop uses that account. Until the daily clean-up, up to a day, an ended attempt keeps its key: accepted.
- **Ready** only after that time, for the owner who started it, while open.
- **For the wiring:** in the webhook's "no channel found" branch, so a number in use costs no extra read. The webhook makes a new resolver for each delivery, so its 5-minute cache does not hold a changed number back.
- **For S7:** start the attempt with a 24-hour end; check kind, `inbound_seen_at` and `private.number_change_open` inside the change; cancel through `failAttempt`.
- **Not changed:** existing tables, functions, policies and grants, the resolver, bot, payments, fees, payouts, custody, HOLD_FLAGS.
- **Tests:** `number-change-proof-569-db.test.ts` (real functions, route, webhook and clean-up on real PostgreSQL, 123, own step in the PostgreSQL 17 catalog-oracle CI job, exact count, zero skips), `number-change-proof.test.tsx` (26).
- **Names:** `number_change_*`, not `own_number_*`, because the M565 rollback test counts that prefix and S7b edits that test. Roll back M569 before M565.
- **Apply order:** after M565, before the release that calls it. Not applied anywhere. Rollback: `docs/ops/569-number-change-proof-rollback.sql`. The catalog delta was made on PostgreSQL 16; the PostgreSQL 17 oracle decides.
- **Registry:** 569's entry added to `docs/MIGRATION_REGISTRY.md` after #1219 merged.
- **What could break:** nothing for a shop without an own number. Until M569 is applied, the route answers 503 only for a shop with an open change, and there are none.
