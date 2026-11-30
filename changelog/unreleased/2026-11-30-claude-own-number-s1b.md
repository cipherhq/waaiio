## 2026-11-30 — Own number, slice S1b: database records and the connect and refresh functions

- **What changed:** M565 (`565_own_number_objects.sql`) adds the own-number switch row (`off`, `one_shop` with a shop and an end time of at most 2 hours, `everyone`; starts `off`), the attempt side table, the number block and audit, the health record, the notice address, the limits counter, and `own_number_connect` / `own_number_refresh`. Nothing in the app calls them yet.
- **Connect:** locks shop, attempt, number, channel and switch row, re-checks everything, then calls the existing `promote_channel_candidate`. A refused promote rolls everything back, and so does a switch window or attempt that ended while promote waited. First connect only.
- **Refresh:** new Meta key for the same connected number. Not stopped by the switch, and never needs a notice address. Never overwrites a key that was refreshed or erased since, or a retired row.
- **Owner decision 2026-11-30:** a shop owner with no confirmed notice address cannot connect. Precheck, start and connect refuse with `notice_email_required`. App text, in S2: "Add and confirm an email first, so we can tell you if your number changes."
- **Notice address:** only a confirmed account email that is not the phone-code placeholder (`@phone.waaiio.com`, any case), at sign-up, in the one-off fill and in later changes. A later change waits 7 days after the old address was told; a different change starts the wait again.
- **Switch:** `everyone` is refused until the fill has run; `one_shop` is refused until that shop's owner has an address; `off` needs neither.
- **Not changed:** `promote_channel_candidate`, `whatsapp_channels` and its constraints, the columns, grants and policies of every other table, HOLD_FLAGS, the old broad flag, app routes, screens, messages, charging, payments, fees, payouts, both custody routes. No M430 or M496 dependency.
- **Apply order:** M564, then M565, staging then production, straight after merge (a merged but unapplied migration stops every release). The current app works unchanged with it.
- **Lock at apply:** the two foreign keys briefly take SHARE ROW EXCLUSIVE on `auth.users` and `whatsapp_channel_candidates`; sign-ins that write wait. Apply at a quiet time. The rollback takes ACCESS EXCLUSIVE on both.
- **Notice fill (Owner OK each time):** `SELECT private.own_number_notice_backfill();` before the switch opens, and **a second run just after the release** that fills addresses at sign-up, for owners who signed up in between. Check recent account email changes before each run. It never overwrites.
- **Rollback:** `docs/ops/565-own-number-objects-rollback.sql` (refuses once a shop has connected).
- **Tests:** `lib/__tests__/own-number-objects-565-db.test.ts` (real PostgreSQL, 412 tests: the suite runs on a database without M430 and on one with M430 and staging's promote body; step in the PostgreSQL 17 catalog-oracle CI job, exact count, zero skips).
- **What could break:** nothing with the switch off, apart from the short wait at apply. Later code must keep the lock order (shop, attempt, number, channel, switch row).

### Deviations from r5 (both reviewers accept; schema placement and the smaller set still need CTO sign-off)

1. **Smaller M2.** Not here: step-ups, factor-seen, overrides, alert keys, reply-dedup table (`own_number_take` can serve it), retire, leave, change and way-out functions and the way-out catalog assertion. r5 said three migrations; there will be more, and each stops releases until applied. Reviewers: accept.
2. **First connect only.** Connecting again and changing answer `step_up_required`; any step-up id is refused. Reviewers: accept; the later migration must repeat `search_path` and security (DB-002).
3. **`one_shop` lasts at most 2 hours**, not 3 (review B, BC1). Reviewers: accept.
4. **Any other row with the same digits or Meta phone id blocks, active or not**, at start and at connect (r5's in-lock rule said active rows). A retired, inactive row is governed by its 30-day block. Reviewers: accept; include such rows in the count before opening.
5. **Refresh also needs the same Meta account id** (review A condition 1); it does not need the shop's pointer or change `connection_status`, and it clears a blocked mark (BC3). Reviewers: accept; S3's check must mark it again.
6. **Notice address:** the 7 days start when the old address was told; the app may fill only accounts under a day old; no address is written to the audit. Reviewers: accept with the placeholder fix, made here.
7. **Refusals are raised as `own_number:<code>`**; precheck returns a result. Reviewers: no objection; S2 must also map the raw unique error (23505) of a row written at the same moment and must not log its detail (C9).

Changed since review by Owner decision: r5 C13 allowed a first connect without a notice address; it is now refused.

### Open questions and answers

1. **Old stuck attempts with no side row** answer `attempt_in_progress` for ever. Reviewers: no change here. Count them before opening and clear with Owner OK; S2 handles them, and needs a job that erases the key of an expired attempt nobody restarts.
2. **Should `everyone` wait for the notice fill?** Yes; done here, without requiring zero missing owners.
3. **C8's 30-day PIN deletion has no job.** S2 or S3, no migration needed, before opening. Also remove old counter rows and use keys that do not hold a phone number.

### For later slices (listed, not built)

- S2/S7: how an owner with an older account gets an address (first email added later, first shop later, shop transferred to them). Until then they see `notice_email_required`. The decision makes this needed before opening, not only before leave and change.
- S2: call the sign-up fill only after the email is confirmed and within the account's first day; run the notice check on every account email change and daily, recording "old address told" only after the provider accepted the email; erase the key when failing an attempt; record `registered` with the Meta call; accept only digits as Meta phone and account ids; a source test that only the wrapper calls promote.
- S7: take the same number locks when retiring.
