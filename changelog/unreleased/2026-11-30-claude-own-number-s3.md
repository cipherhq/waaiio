## 2026-11-30 — Own number, slice S3: keys, resolver, health, blocked page, key job

- **No migration.** Uses `own_number_health`, `own_number_take` and `own_number_notice_addresses` (M565). Without M565 (production today) the health parts do nothing and report nothing. Not tied to the env switch or the database mode: a connected shop is checked while the switch is off; with no own number the daily job makes one read more.
- **One key helper** (`lib/channels/channel-key.ts`). Own number = a dedicated `embedded_signup` row: its own encrypted key or nothing, strict in every environment; never the platform key, never the stored text. Shared, `waaiio_hosted` and older rows send exactly as before. Four readers that handed the stored text to Meta now use it: templates GET, templates/provision, catalog/sync, cron/catalog-sync. The fifth (`chat-timeout`) is an edge function: S5. An unreadable key answers the routes' existing error words.
- **Resolver.** A `transfer` shop with no usable own channel resolves to nothing and is logged; `null`, `coexist`, `own_phone` keep their fallback (r5). An own number without a usable key is nothing for sending; messages still come in (STOP is recorded) and its sender refuses every send. A dedicated row without a shop is refused in both directions. `resolveByChannelIdForBusiness` refuses another shop's dedicated row even if this shop's record points to it. If the shop cannot be read, nothing (before: an arbitrary shared number). These answers are not cached.
- **Sending on an own number** reads `is_active` and the key once more right before each message: left, erased or unreadable = refused, a reservation is released. Shared and `waaiio_hosted` sends: the same 10 statements as before (test); own number: 11.
- **Health.** Daily, in `refresh-meta-tokens`, every own number (pages of 100, random order, at most 60 seconds of asking; what is not reached is reported): number readable with its own key, Meta's number status, Waaiio still subscribed. Only a clear no blocks (key ended, permission gone, account locked, banned, deleted, disconnected or migrated number, Waaiio removed, key missing or unreadable). A timeout, limit, 5xx, payment problem or odd answer changes nothing. Also: three different customers in 24 hours failing on the same key with a permanent code (10, 190, 200-299, 368, 131005, 131031, 131045, 133010), counted in the database. Nothing is moved; `is_active` and `connection_status` are not written.
- **Safety limit (Owner, 2026-12-01).** Meta is asked about all numbers first. If it looks like Waaiio's fault, nothing is written and no owner is emailed that day; support@waaiio.com gets one email with counts and reason codes. Counted: numbers not blocked before, with a clear answer. The rule: two or more failing and at least half of them; or more than 3 and more than a quarter; or two with a key we cannot read; or Meta refusing our app (codes 3, 101) for two; or our encryption setting broken. Half catches an outage with few shops, where a share of a quarter would be one shop; a quarter catches it with many. A wrong hold costs a day's delay and Waaiio is told; a wrong block closes a shop's link. Failing live sends: at most 3 shops in 24 hours; the fourth takes back the send-failure marks of the last 24 hours (not blocks the daily check found itself) and tells Waaiio, once a day.
- **Cleared by** a key refresh (M565) or the next daily check that finds it working. A block from failing sends also needs Meta's `CONNECTED` and 20 quiet hours (BC3).
- **Races.** Every health write is conditional on the row as read and on the stored key the finding used, checked before and after writing.
- **Key job.** Never touches own numbers. Other rows are written only if active, still not an own number, key still there, and neither time column moved (the key itself is not put in the request address). Calls to Meta have an 8 second limit. Keys ending first go first; renewal starts nothing new after 120 seconds and reports what it skipped, so the check always gets its time (the job may run 300 seconds). Without the app secret the job still answers 500 and reports it, but own numbers are checked; without the app id nothing runs, as before.
- **Emails** (approved by the Owner 2026-12-01; a shop that Reconnect would refuse, not active or messaging paused, reads "Please contact Waaiio support." instead of the Reconnect sentence): blocked (owner and Waaiio), key ending at 14, 7 and 1 days (owner). Once each, marked after the provider accepted, else tried the next day.
- **`/m/<CODE>`**, its action, campaign and giving links, and so every QR code: Waaiio page "{Shop}'s WhatsApp isn't working right now. Please try again later." while an own number is blocked (503, no-store, no number shown). Unreadable or not judged: opens the number. The dashboard's direct link is empty while blocked.
- **Not changed:** bot, shared chat, payments, fees, payouts, both custody routes, message charging and stamping, `meta-cloud.ts`, connect routes, migrations.
- **Tests:** `own-number-health-db.test.ts` (real handlers on real PostgreSQL, with and without M565, 142) and `own-number-keys.test.ts` (95): one CI step, exact count 237, zero skips. 108 single-change mutations. Changed expectations: `channel-authority.test.ts` (assigned foreign number now refused), `permanent-merchant-links.test.ts` (two selected columns).
- **What could break:** shops counted below. An own-number key is no longer renewed by the job: its owner must Reconnect (S2) before it ends.

### Before release (Owner-approved production counts, not run)
1. Active shops by `wa_method` with no active channel behind either pointer and no active dedicated row; `transfer` ones now resolve to nothing.
2. Active dedicated rows by `connection_method`: null key; key not in three parts; `embedded_signup` with an end time in the past, within 14 days, or null.
3. Dedicated active rows with no shop (inbound now refused).
4. Shops whose pointer is another shop's dedicated row.
5. `embedded_signup` rows that do not decrypt (needs the app key; a one-off script on the server).
6. Phone ids used by more than one active row.

### Deviations
1. "Skip retired rows": the app has no read on `own_number_retirements`; a retired row is inactive and an own number, and the job and the send check skip both.
2. Only failures Meta answers at once are counted. Later failures arrive by webhook and are not (r5: unverified).
3. "14, 7, 1" are steps: a missed day is caught up; the email says the real number of days.
4. An end time in the past does not block on its own; Meta's answer does.
5. `restricted`, `flagged` and rate-limited numbers are not blocked: they still send.
6. Waaiio's alert goes to support@waaiio.com (Owner, 2026-12-01) and to failure reports.

7. Release Gate rule CH-001 still reads "country shared → any shared"; that no longer holds for `transfer` shops (r5, section 7). CTO to update the wording; not edited here.

### For later slices
- S2b: same words in the shared reply. S4: places that hand out the number directly (directory, check-in, property, RSVP, join-event, form link, payment-success, partner events) and the owner card. S5: `chat-timeout`. S6: receipts under a pass. S7: after leaving, a warm server's cached own number refuses to send for up to 5 minutes; drop it once.
- Rollback after any shop has connected: do not revert this slice (the old job overwrites merchant keys, the old resolver falls back to the platform key). Fix forward, or move those shops to shared first (BC2).
