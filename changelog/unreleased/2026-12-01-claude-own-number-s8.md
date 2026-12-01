## 2026-12-01 — Own number, slice S8 (separable part): a message to the new number proves a change (M569)

- **What changed:** migration 569 adds `number_change_open` (private), `number_change_message_seen` and `number_change_ready`; `lib/channels/number-change-proof.ts`; the owner's status route `app/api/whatsapp/number-change/route.ts`; the waiting screen `components/whatsapp/NumberChangeProof.tsx` for S7. `lib/channels/inbound-receipts.ts`: the test for "a real message from a customer" became its own function; the receipt rule is unchanged.
- **Not wired yet.** The Meta webhook does not call it (#1219 edits that file), nothing starts a change (S7), and no page shows the screen. Applying M569 changes nothing for any shop.
- **Counts only:** a real message from a person (not a status update, system notice, or the number itself), sent after the attempt began, to a Meta phone id and account of exactly one open attempt, of kind `change`, on a number that is free for that shop (the M565 rule). First connect and connect again never get a time. 24 hours, whatever end is stored. An owner transfer ends it.
- **Written:** `own_number_attempts.inbound_seen_at`, once. No sender, message id, text, receipt, session, audit or reply. No app role can write it directly.
- **Ready** only after that time, for the owner who started it, while open.
- **For the wiring:** in the webhook's "no channel found" branch, so a number in use costs no extra read. The webhook makes a new resolver for each delivery, so its 5-minute cache does not hold a changed number back.
- **For S7:** start the attempt with a 24-hour end; check kind, `inbound_seen_at` and `private.number_change_open` inside the change; cancel through `failAttempt`.
- **Not changed:** existing tables, functions, policies and grants, the webhook, resolver, bot, payments, fees, payouts, custody, HOLD_FLAGS.
- **Tests:** `number-change-proof-569-db.test.ts` (real functions, route, webhook and clean-up on real PostgreSQL, 115, own step in the PostgreSQL 17 catalog-oracle CI job, exact count, zero skips), `number-change-proof.test.tsx` (24).
- **Names:** `number_change_*`, not `own_number_*`, because the M565 rollback test counts that prefix and S7b edits that test. Roll back M569 before M565.
- **Apply order:** after M565, before the release that calls it. Not applied anywhere. Rollback: `docs/ops/569-number-change-proof-rollback.sql`. The catalog delta was made on PostgreSQL 16; the PostgreSQL 17 oracle decides.
- **Registry:** 569's entry in `docs/MIGRATION_REGISTRY.md` is still to be added, since #1219 edits the same lines.
- **What could break:** nothing for a shop without an own number. Until M569 is applied, the route answers 503 only for a shop with an open change, and there are none.
