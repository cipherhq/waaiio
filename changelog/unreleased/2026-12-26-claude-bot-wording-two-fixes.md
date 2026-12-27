## 2026-12-26 — Two bot wording fixes: "Browse our our catalog" and a summary that said "Confirmed" before the customer confirmed

Two customer-facing wording bugs found while working on the website, each fixed where the duplication
or the claim actually came from.

**"Browse our our catalog:"** — `ordering.flow.ts:647` fills `ordering.welcome`'s `{noun}` with
`ordering.our_catalog`, whose value already carries the possessive in every language ("Our Catalog",
"Our Products", "Àwọn Ọjà Wa", "Ngwaahịa Anyị", "Kundin Kayayyakinmu"), while each template added one
of its own. So all eight language blocks doubled it, not only English: "Wo àwọn ọjà wa wa:",
"Lelee ngwaahịa anyị anyị:", "Bincika kundin kayayyakinmu ɗinmu:". The possessive is gone from the
template in `lib/bot/flows/flow-localization.ts`; the noun, which is also the list's title and is
pinned by tests, is untouched. `{noun}` belongs to that one key and has **two** callers, both updated:
`ordering.flow.ts:647` already passed the possessive-bearing noun, and
`components/marketing/practice-chats.ts:134` passed a literal `'catalog'`, which with the corrected
template would have read "Browse catalog:" and diverged from the bot. A review caught that; the first
version of this entry said one caller, because the search for callers was scoped to `lib/` and `app/`
and never looked in `components/`. A parity row in `lib/__tests__/practice-chat.test.tsx` now pins the
rendered body, so the two cannot drift apart again.

**"Appointment Confirmed Summary" before confirming** — the `confirmation` step of
`lib/bot/flows/scheduling.flow.ts` titled its summary with `labels.receiptTitle`
("Appointment Confirmed", "Booking Confirmed", "Session Confirmed"), and sent it in the same message
as the confirm question and button. The title now uses a new `entityTitle()` helper in
`lib/categoryConfig.ts`, which title-cases the same labels record's `entityName`: "Appointment
Summary", "Session Summary", "Consultation Summary". This matches the reservation flow's existing
`confirm.reservation_summary` ("Reservation Summary"). The real post-booking lines
(`scheduling.flow.ts:4260`, `:4302`) keep `receiptTitle` and still read "Appointment Confirmed!".
`components/marketing/practice-chats.ts` composes the same line and moved with it, as
`lib/__tests__/practice-chat.test.tsx` requires.

**Affects:** the ordering catalog opening in all eight bot languages, and the booking confirmation
summary for every scheduling category (the reservation, ordering and payment flows have their own
summaries and are untouched).

**Could break:** a test pinning the old strings — four were updated, and the two in
`slice-561g-pcm-ordering-remediation.test.ts` now render the noun the flow really passes instead of a
bare one no caller uses. Nothing reads `entityName` for a title elsewhere; three dashboard pages
capitalise `entityNamePlural` inline and were deliberately left alone.
