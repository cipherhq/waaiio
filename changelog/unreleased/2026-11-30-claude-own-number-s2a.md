## 2026-11-30 — Own number, slice S2a: the owner confirms their email

- **What changed:** a signed-in shop owner can ask for a 6-digit code at their account email and enter it. Only then is `own_number_notice_prove` called (M565), with the email the code went to and the id of the sending row. New `app/api/account/notice-email/route.ts` (state, send, verify), `lib/channels/own-number-notice.ts`, `components/whatsapp/NoticeEmailStep.tsx`.
- **No migration.** The existing one-time codes are reused (`lib/otp-challenge.ts`, M246 and M423) on their own channel `own_notice`: only a keyed hash is kept, bound to the owner id and exact email (trimmed, lower case), 5 minutes, 5 tries, used once in one conditional update. `verifyOtpChallenge` now also returns the row id. Codes only, no links, so mail scanners have nothing to open.
- **Limits** (`own_number_take`, keys hold only the owner id): 3 codes per 10 minutes and 10 a day; 10 tries per 10 minutes and 30 a day. A limit that cannot be read refuses.
- **Off by default:** the route answers 503 unless `ENABLE_OWN_NUMBER_CONNECT` is exactly `true`. It does not need the connect mode (the mode cannot open for one shop before its owner has an address) and does not read the broad channel switch.
- **Screen:** on the WhatsApp connect page only. Under "Coming soon" whenever the env switch is on (`connection-status` adds `email_step`), with the Facebook choice still hidden; and above the Facebook choice once connecting is available, which appears only after the email is confirmed. Nothing new with the env switch off. Settings gets nothing: r5 and Owner decisions ask on the connect page. Any failed read keeps the Facebook choice hidden.
- **Changed account email:** `own_number_notice_sync` runs on confirm, when the connect page is opened, after a sign-in link (`/auth/callback`, only with the env switch on, waits one second at most, sends nothing, never fails the sign-in) and daily in `api/cron/cleanup`. The old address is emailed, and `own_number_notice_old_told` is called only when the provider returned a message id. A failure is reported and tried again the next day. The daily run starts at a random owner and wraps around, gives up on one email after 8 seconds and one owner after 10, stops inside 40 seconds, and reports once. A send given up on may still arrive; it is sent again the next day.
- **Cleanup:** the daily cleanup job removes codes that expired over an hour ago.
- **Placeholder and unconfirmed accounts:** `@phone.waaiio.com` gets no code. Supabase's "confirmed" mark is not read; the code is the proof.
- **Not changed:** migrations, connect routes, connect mode, bot, payments, fees, charging, HOLD_FLAGS.
- **Tests:** `own-number-notice-email-db.test.ts` (real handlers on real PostgreSQL, 49, step in the PostgreSQL 17 catalog-oracle CI job, exact count, zero skips), `own-number-notice-email.test.ts` (callers, sign-in link, daily job), `own-number-connect-page.test.tsx` (rendered). `auth-callback-437.test.ts` source patterns follow the new `{ data, error }`.
- **Apply order:** M564, then M565, before this is released. Without M565 the daily cleanup reports one failure a day (the rest of the job still runs) and the route answers 503; the sign-in link is not affected while the env switch is off.
- **What could break:** with the env switch on, a sign-in link makes one more database call (one second at most).
- **Words:** all sentences in the words file approved by the Owner, 2026-11-30. Corrections to that file: it said "not pushed" (PR #1215 is pushed); sentence 17 ("Only the shop owner can do this.") is a route answer the page shows only if a send is refused, a refused read shows sentence 10; "Unauthorized" (the answer used across the app) can show if the session ends while the page is open, and was missing from the list.

### Deviations
1. The route needs only the env switch, not the connect mode: the database refuses `one_shop` until that owner has an address.
2. If storing fails after the code was used, the route tries once more with the same id, then asks for a new code (S1b: the same id may be tried again).
3. A finished email change has no certain moment in the app, so the sync runs on the sign-in link if it reaches `/auth/callback`, on opening the connect page, and daily.
4. `auth-callback-437.test.ts`: two source patterns expect `{ data, error }`.
5. The sign-up step (S1b step 4), connect emails and the server check at connect are not in this slice.
6. Old rows in the limits table are not removed: `service_role` has no DELETE. The keys hold no email or phone.

### Questions and answers (Owner, 2026-11-30)
1. **How does the test shop's owner confirm before the test?** Show the step under "Coming soon" whenever the env switch is on. Done here.
2. **Owners who sign in with WhatsApp only** may not be able to add an email in Settings (it asks for a password, and Supabase may ask the placeholder mailbox to approve): to be checked on staging later.
3. **An old address the provider always refuses** never starts the 7 days: a support path before opening; not decided here.
4. **Draft sentences:** all approved.

### Not changed on purpose
- The Settings email change still sends no return address. Pointing its link at `/auth/callback` is not safe: with approval by both mailboxes the first link carries no code, and a link opened in another browser cannot finish the code exchange. Both would show "Invalid confirmation link" at `/login` although the change worked. The page and the daily job cover it.

### For later slices
- Connect and refresh emails, the server check of `notice_email_required` at connect, and the sign-up step.
