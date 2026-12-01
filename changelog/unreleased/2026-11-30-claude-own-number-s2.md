## 2026-11-30 — Own number, slice S2: connect and refresh routes, page and emails

- **What changed:** `discover` and `callback` now use the M565 functions (`own_number_precheck`, `_start_attempt`, `_connect`, `_refresh`, `_take`). **Off by default:** a first connect needs `ENABLE_OWN_NUMBER_CONNECT` exactly `true` and the database mode open for that shop; a missing, unknown, unreadable or ended mode is off. The old broad switch is no longer read by `callback`.
- **No migration.** Needs M564 and M565 applied before release.
- **Order (C1 to C5):** origin, sign-in, owner, shop and switch, limits; only then is the one-use Meta sign-in used. Then Meta is read, the attempt is stored (number free, digits only, encrypted key and PIN), the number is registered, the app is subscribed and read back, the number is still listed, then connect. Attempt steps are conditional on the status before.
- **PIN and key (C7, C8):** a failed or stopped attempt of the same shop and phone id gives its PIN to the next one. "Registered" is recorded before the Meta call, so a crash or timeout keeps the PIN; a definite no erases it; a wrong PIN is erased everywhere for that shop and phone id. A failed attempt loses its key at once. `registerPhoneNumber` keeps Meta's code, never its text.
- **Safe answers (C9, C14):** one table of codes and words (`lib/channels/own-number-connect.ts`); a unique violation becomes `number_in_use`; nothing from Meta or the database reaches the browser, the attempt row or the log. Limit words only on Meta's own limit codes. Meta publishes no code for the weekly limit, so no weekly words exist.
- **Limits (C10):** 5 sign-ins and 5 confirms a minute per owner, 10 starts (and 10 refreshes) a day per shop, 3 registrations a day per number (keyed hash). All by `own_number_take`; unreadable refuses. The older per-address guard stays in front.
- **Refresh:** a shop with its own number may always renew its Meta key (env and mode off too, r5 section 3). Only the same account id, phone id and digits; otherwise the new key is dropped and nothing is stored. No profile, templates, allowance or invite. Registers again only when Meta says the number is not registered, with the stored PIN.
- **Emails (C13):** to the proved address, and to the account email if different. An `own_number_notice_due` audit row is written **before** the database connects or refreshes; if it cannot be written, nothing is changed. The daily job decides from the database whether an unsettled one took effect (connect: the attempt is gone and the number exists; refresh: the stored key is the new one): yes is emailed, no is closed, unclear is reported each day. Each accepted address has its own row, so a refused address does not repeat the other; a `closed` row ends it. At most 4 sends per address and notice, also when the audit table fails; a failed record is reported. No email address, full number or key in the audit.
- **Sending right:** `discover` keeps only Meta accounts for which the key has `whatsapp_business_messaging`; otherwise `meta_no_messaging` and nothing is stored, so a key that cannot send never replaces one that can.
- **Status and page:** `connection-status` adds `refresh`, `refusal`, and for an attempt `own`, `attempt`, `retry_at`; a read that fails answers 503 (an unreadable mode row is "off"; an unreadable pre-check is 503 with the env on and "off" with it off, so the app works before M565). A connected shop that is paused or not active sees why. Switching shop starts the page over. The page has a state for each case; a failed status shows "Something went wrong" instead of "Coming soon". "Connect a Different Number" and the coexistence card are gone (change is S7; two choices only, O1, O7).
- **Events:** `whatsapp.connect_completed` and `connect_failed` are sent again (first connect only).
- **Closed:** nothing but `own_number_connect` promotes an own-number attempt. `add-number/finish` stays on the old switch and refuses an attempt that has an M565 side row.
- **Daily clean-up** (`cron/cleanup`, together with the notice check, 15 and 20 second limits): keys of ended and failed attempts, PINs of Embedded Signup attempts 30 days after the failure, ended Meta sign-ins. Open attempts without a side row are counted and reported, never changed. They run beside the older steps, so an error there no longer skips them.
- **Not changed:** migrations, promote, bot, shared chat, payments, fees, payouts, custody, charging, HOLD_FLAGS, the two-step routes.
- **Tests:** `own-number-connect-routes-db.test.ts` (real handlers, real PostgreSQL, 288, production-like and staging-like promote bodies, Meta stubbed at fetch; step in the PostgreSQL 17 catalog-oracle CI job, exact count, zero skips; includes the database tests the S1b review asked for), `own-number-connect-gate.test.ts`, `own-number-connect-page.test.tsx`. The old callback tests in `channel-candidate-routes.test.ts` are replaced by the first file.
- **What could break:** with the switch off, a connected Embedded Signup shop now sees "Reconnect" (r5: always). `callback` no longer answers `STEP_UP_REQUIRED`. `connection-status` makes one more database call.

- **Words:** all approved by the Owner, 2026-11-30, exactly as drafted (words file). No sentence was added by the review fixes.

### Before release
- M564 and M565 applied.
- **Count active `embedded_signup` rows on production (also rows with a null key or no shop) before release; if any exist, S3 (refresh-meta-tokens must skip own numbers) ships first.** Refresh is live at release with both switches off and has no overall stop, only suspension per shop.
- Count old open attempts: each is reported every day until cleared.

### Deviations (review A and B of PR #1217)
1. Counters (`own_number_counters`) are not cleaned: the app has no DELETE right (M565), so it needs a migration. Keys hold owner ids, shop ids and keyed hashes only. A: next migration.
2. Weekly-limit words are not written (no known Meta code). A: right.
3. Refresh works with env and mode off (r5: always). A: code right, release wording added above. Owner: yes, Reconnect shows for existing own-number shops.
4. "10 starts a day" counts Meta sign-ins (`discover`), so an abandoned one counts; refresh has its own 10. A: stricter, accepted.
5. The daily job erases keys on every failed Embedded Signup attempt, old ones included. A: accepted; PIN clean-up is now limited to Embedded Signup too.
6. Email records are in `admin_audit_logs`, because the app cannot read `own_number_audit` and no other table exists without a migration.
7. "Connect a Different Number" and the coexistence card are gone from the page. B: the coexistence readiness route stays.
8. The older per-address guard stays in front of the database limits.
9. The mocked callback tests are removed or adapted. B: each has a live replacement.
10. The email proof at sign-up (S1b list, step 4) is not built; owners are asked on the connect page. Listed below.
11. No test for the row lock in `own_number_notice_prove` (S1b review B): the later UPDATE waits anyway.
12. `escapeHtml` of the sign-in pause notice and `within` of the notice email are exported and reused. A: accepted.

### Questions and answers
1. Draft words: Owner approved all, 2026-11-30.
2. Reconnect with the switch off: Owner yes; A: do not change the code, state the release condition (above).
3. Counter clean-up in the next migration: A yes.
4. S3 order: before any real connect, and before release if a production count finds an active own row.
5. Real Meta (open, live test): `subscribed_apps` read-back, register codes and PIN reuse, `platform_type`, accounts listed for the messaging right, v4 configuration and key life. Unknown shapes refuse.

### For later slices
- S2b: shared chat. S3: refresh-meta-tokens, daily Meta check. S7: leave, change, connect again (today refused with support words).
- Sign-up email step; counter clean-up migration.
