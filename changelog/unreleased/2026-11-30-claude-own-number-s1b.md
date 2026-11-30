## 2026-11-30 — Own number, slice S1b: database records and the connect and refresh functions

- **What changed:** M565 (`565_own_number_objects.sql`) adds the own-number switch row (`off`, `one_shop` with a shop and an end time of at most 2 hours, `everyone`; starts `off`), the attempt side table, the number block and audit, the health record, the notice address and its proofs, the limits counter, and `own_number_connect` / `own_number_refresh`. Nothing in the app calls them yet.
- **Connect:** locks shop, attempt, number, channel and switch row, re-checks everything, then calls the existing `promote_channel_candidate`. A refused promote rolls everything back, and so does a switch window or attempt that ended while promote waited. First connect only.
- **Refresh:** new Meta key for the same connected number. Not stopped by the switch, and never needs a notice address. Never overwrites a key that was refreshed or erased since, or a retired row.
- **Owner decisions 2026-11-30:** (1) a shop owner with no notice address cannot connect; precheck, start and connect refuse with `notice_email_required`. App text, in S2: "Add and confirm an email first, so we can tell you if your number changes." (2) An address counts only if Waaiio proved it: the owner entered a code or opened a link that Waaiio sent to exactly that email. Supabase's "confirmed" mark is not proof. (3) The first address is stored at once. The 7-day wait for changing a stored address stays.
- **Proof:** `own_number_notice_prove(owner, email, 'code' or 'link', proof id)`. The email must be the account email now (case and outer spaces ignored) and not the phone-code placeholder (`@phone.waaiio.com`). Each proof id counts once; the same call again changes nothing. No code is stored, and no email goes to the audit or the proof list. Nothing is filled from existing accounts: **every existing owner confirms an email once before connecting.**
- **Changing it:** a new account email must be proved first, then the old address is told, then 7 days. A different email starts over with its own proof and its own 7 days.
- **Switch:** `one_shop` is refused until that shop's owner has an address. `everyone` and `off` need none (every connect checks its own owner).
- **Not changed:** `promote_channel_candidate`, `whatsapp_channels` and its constraints, the columns, grants and policies of every other table, HOLD_FLAGS, the old broad flag, app routes, screens, messages, charging, payments, fees, payouts, both custody routes. No M430 or M496 dependency.
- **Apply order:** M564, then M565, staging then production, straight after merge (a merged but unapplied migration stops every release). The current app works unchanged with it.
- **Lock at apply:** the foreign keys briefly take SHARE ROW EXCLUSIVE on `auth.users` and `whatsapp_channel_candidates`; sign-ins that write wait. Apply at a quiet time. The rollback takes ACCESS EXCLUSIVE on both.
- **Rollback:** `docs/ops/565-own-number-objects-rollback.sql` (refuses once a shop has connected; it deletes proved addresses).
- **Tests:** `lib/__tests__/own-number-objects-565-db.test.ts` (real PostgreSQL, 440 tests: the suite runs on a database without M430 and on one with M430 and staging's promote body; step in the PostgreSQL 17 catalog-oracle CI job, exact count, zero skips).
- **What could break:** nothing with the switch off, apart from the short wait at apply. Later code must keep the lock order (shop, attempt, number, channel, switch row).

### Deviations from r5

Reviewer notes below are from the reviews of earlier heads (A: accepted at `cb914fcb6`; B: accepted except item 6 and changes requested at `cb914fcb6`, because "confirmed" is not proof). This head needs a new review of item 6. Schema placement and the smaller set still need CTO sign-off.

1. **Smaller M2.** Not here: step-ups, factor-seen, overrides, alert keys, reply-dedup table (`own_number_take` can serve it), retire, leave, change and way-out functions and the way-out catalog assertion. r5 said three migrations; there will be more, and each stops releases until applied. Reviewers: accept.
2. **First connect only.** Connecting again and changing answer `step_up_required`; any step-up id is refused. Reviewers: accept; the later migration must repeat `search_path` and security (DB-002).
3. **`one_shop` lasts at most 2 hours**, not 3 (review B, BC1). Reviewers: accept.
4. **Any other row with the same digits or Meta phone id blocks, active or not**, at start and at connect (r5's in-lock rule said active rows). A retired, inactive row is governed by its 30-day block. Reviewers: accept; include such rows in the count before opening.
5. **Refresh also needs the same Meta account id** (review A condition 1); it does not need the shop's pointer or change `connection_status`, and it clears a blocked mark (BC3). Reviewers: accept; S3's check must mark it again.
6. **Notice address:** r5 C13 filled it from the account email; now only a proof stores it, there is no fill, and a first connect without one is refused (Owner decisions above; r5 allowed it with a support alert). The 7 days start when the old address was told; the new address must be proved before that. Reviewer B asked for proof (option A); not reviewed yet in this form.
7. **Refusals are raised as `own_number:<code>`**; precheck returns a result. Reviewers: no objection; S2 must also map the raw unique error (23505) of a row written at the same moment and must not log its detail (C9).

### Open questions and answers

1. **Old stuck attempts with no side row** answer `attempt_in_progress` for ever. Reviewers: no change here. Count them before opening and clear with Owner OK; S2 handles them, and needs a job that erases the key of an expired attempt nobody restarts.
2. **Should `everyone` wait for the notice fill?** The reviewers said yes. There is no fill any more, so this falls away: each connect needs that owner's proved address.
3. **C8's 30-day PIN deletion has no job.** S2 or S3, no migration needed, before opening. Also remove old counter rows and use keys that do not hold a phone number.

### For later slices (listed, not built)

- **S2 must build the proof (before opening):**
  1. Send: for a signed-in shop owner, a one-time code or link to their current account email, from a server route. Keep only a hash of it, with owner, exact email (trimmed, lower case), expiry, tries left and used time. Short life, few tries, limits by `own_number_take` on keys that hold no email or phone.
  2. Check: same signed-in owner, not expired, not used, mark it used in one conditional update. A link must be opened by that signed-in owner and confirmed with a button, so mail scanners cannot use it.
  3. Then call `own_number_notice_prove(owner, the email the code was sent to, 'code' or 'link', the sending row's id)`. If the call fails, the same id may be tried again.
  4. Sign-up: the same step for new merchants who give an email (email stays optional); without it they can use Waaiio and are asked on the connect page. Existing owners, owners whose account has no email, and owners who take over a shop do the same step there once.
  5. Email change: run `own_number_notice_sync` after every account email change and daily. `prove_new`: ask for proof. `tell_old`: email the old address, then call `own_number_notice_old_told` only after the provider accepted it. Emails created by the app as already confirmed, and emails typed in WhatsApp, are never proof.
  6. Show the text above for `notice_email_required`; connect emails go to the stored address, and to the account email if different.
- S2: erase the key when failing an attempt; record `registered` with the Meta call; accept only digits as Meta phone and account ids; a source test that only the wrapper calls promote, and that only the checked route calls `own_number_notice_prove`.
- S7: take the same number locks when retiring.
