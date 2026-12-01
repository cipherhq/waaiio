## 2026-11-30 — Own number, slice S2: connect and refresh routes, page and emails

- **What changed:** `discover` and `callback` now use the M565 functions (`own_number_precheck`, `_start_attempt`, `_connect`, `_refresh`, `_take`). **Off by default:** a first connect needs `ENABLE_OWN_NUMBER_CONNECT` exactly `true` and the database mode open for that shop; a missing, unknown, unreadable or ended mode is off. The old broad switch is no longer read by `callback`.
- **No migration.** Needs M564 and M565 applied before release.
- **Order (C1 to C5):** origin, sign-in, owner, shop and switch, limits; only then is the one-use Meta sign-in used. Then Meta is read, the attempt is stored (number free, digits only, encrypted key and PIN), the number is registered, the app is subscribed and read back, the number is still listed, then connect. Attempt steps are conditional on the status before.
- **PIN and key (C7, C8):** a failed or stopped attempt of the same shop and phone id gives its PIN to the next one. "Registered" is recorded before the Meta call, so a crash or timeout keeps the PIN; a definite no erases it; a wrong PIN is erased everywhere for that shop and phone id. A failed attempt loses its key at once. `registerPhoneNumber` keeps Meta's code, never its text.
- **Safe answers (C9, C14):** one table of codes and words (`lib/channels/own-number-connect.ts`); a unique violation becomes `number_in_use`; nothing from Meta or the database reaches the browser, the attempt row or the log. Limit words only on Meta's own limit codes. Meta publishes no code for the weekly limit, so no weekly words exist.
- **Limits (C10):** 5 sign-ins and 5 confirms a minute per owner, 10 starts (and 10 refreshes) a day per shop, 3 registrations a day per number (keyed hash). All by `own_number_take`; unreadable refuses. The older per-address guard stays in front.
- **Refresh:** a shop with its own number may always renew its Meta key (env and mode off too, r5 section 3). Only the same account id, phone id and digits; otherwise the new key is dropped and nothing is stored. No profile, templates, allowance or invite. Registers again only when Meta says the number is not registered, with the stored PIN.
- **Emails (C13):** to the proved address, and to the account email if different. An `own_number_notice_due` audit row is written first and `own_number_notice_sent` after the provider accepted all; the daily job tries what is missing for 7 days. No email address or full number in the audit.
- **Status and page:** `connection-status` adds `refresh`, `refusal`, and for an attempt `own`, `attempt`, `retry_at`; a read that fails answers 503. The page has a state for each case; a failed status shows "Something went wrong" instead of "Coming soon". "Connect a Different Number" and the coexistence card are gone (change is S7; two choices only, O1, O7).
- **Events:** `whatsapp.connect_completed` and `connect_failed` are sent again (first connect only).
- **Closed:** nothing but `own_number_connect` promotes an own-number attempt. `add-number/finish` stays on the old switch and refuses an attempt that has an M565 side row.
- **Daily clean-up** (`cron/cleanup`, together with the notice check, 15 and 20 second limits): keys of ended and failed attempts, PINs 30 days after the failure, ended Meta sign-ins. Open attempts without a side row are counted and reported, never changed.
- **Not changed:** migrations, promote, bot, shared chat, payments, fees, payouts, custody, charging, HOLD_FLAGS, the two-step routes.
- **Tests:** `own-number-connect-routes-db.test.ts` (real handlers, real PostgreSQL, 230, production-like and staging-like promote bodies, Meta stubbed at fetch; step in the PostgreSQL 17 catalog-oracle CI job, exact count, zero skips; includes the database tests the S1b review asked for), `own-number-connect-gate.test.ts`, `own-number-connect-page.test.tsx`. The old callback tests in `channel-candidate-routes.test.ts` are replaced by the first file.
- **What could break:** with the switch off, a connected Embedded Signup shop now sees "Reconnect" (r5: always). `callback` no longer answers `STEP_UP_REQUIRED`. `connection-status` makes one more database call.

### Deviations
1. Counters (`own_number_counters`) are not cleaned: the app has no DELETE right (M565), so it needs a migration. Keys hold owner ids, shop ids and a keyed hash only. Add it to the next own-number migration.
2. Weekly-limit words are not written (no known Meta code).
3. The daily job erases keys on every failed Embedded Signup attempt, old ones included.
4. "10 starts a day" counts Meta sign-ins (`discover`), so an abandoned one counts.
5. `escapeHtml` of the sign-in pause notice and `within` of the notice email are exported and reused.

### For later slices
- S2b: shared chat. S3: refresh-meta-tokens must skip own numbers **before any real connect**; daily Meta check. S7: leave, change, connect again (today refused with support words).
- Before opening: count old open attempts and inactive rows; words file approval.
