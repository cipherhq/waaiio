## 2026-11-30 — Own number, slice S2a: the owner confirms their email

- **What changed:** a signed-in shop owner can ask for a 6-digit code at their account email and enter it. Only then is `own_number_notice_prove` called (M565), with the email the code went to and the id of the sending row. New `app/api/account/notice-email/route.ts` (state, send, verify), `lib/channels/own-number-notice.ts`, `components/whatsapp/NoticeEmailStep.tsx`.
- **No migration.** The existing one-time codes are reused (`lib/otp-challenge.ts`, M246 and M423) on their own channel `own_notice`: only a keyed hash is kept, bound to the owner id and exact email (trimmed, lower case), 5 minutes, 5 tries, used once in one conditional update. `verifyOtpChallenge` now also returns the row id. Codes only, no links, so mail scanners have nothing to open.
- **Limits** (`own_number_take`, keys hold only the owner id): 3 codes per 10 minutes and 10 a day; 10 tries per 10 minutes and 30 a day. A limit that cannot be read refuses.
- **Off by default:** the route answers 503 unless `ENABLE_OWN_NUMBER_CONNECT` is exactly `true`. It does not need the connect mode (the mode cannot open for one shop before its owner has an address) and does not read the broad channel switch.
- **Screen:** on the WhatsApp connect page only, inside the part that opens with the switch; the Facebook choice appears after the email is confirmed. Settings gets nothing: r5 and Owner decisions ask on the connect page. Any failed read keeps the choice hidden.
- **Changed account email:** `own_number_notice_sync` runs on confirm, when the connect page is opened, after a sign-in link (`/auth/callback`, sends nothing, never blocks the sign-in) and daily in `api/cron/cleanup`. The old address is emailed, and `own_number_notice_old_told` is called only when the provider returned a message id. A failure is reported and tried again the next day.
- **Cleanup:** the daily cleanup job removes codes that expired over an hour ago.
- **Placeholder and unconfirmed accounts:** `@phone.waaiio.com` gets no code. Supabase's "confirmed" mark is not read; the code is the proof.
- **Not changed:** migrations, connect routes, connect mode, bot, payments, fees, charging, HOLD_FLAGS.
- **Tests:** `own-number-notice-email-db.test.ts` (real handlers on real PostgreSQL, 47, step in the PostgreSQL 17 catalog-oracle CI job, exact count, zero skips), `own-number-notice-email.test.ts` (callers, sign-in link, daily job), `own-number-connect-page.test.tsx` (rendered). `auth-callback-437.test.ts` source patterns follow the new `{ data, error }`.
- **What could break:** M565 must be applied before this is released, or the daily cleanup reports a failure each day (the rest of the job still runs). A sign-in link makes one more database call.

### For later slices
- The connect mode row is not read yet. `one_shop` needs the owner's address first, but the step shows only once connecting is available: the slice that reads the row must show it earlier for that shop (Owner question).
- Connect and refresh emails, the server check of `notice_email_required` at connect, and the sign-up step are not here.
