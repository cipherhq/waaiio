## 2026-12-15 — Rules and sequences: STOP is respected, sequences send from the shop's own number (#1396)

**What changed:**
- A customer who replied STOP to a shop gets no more automated Rules or sequence messages from that shop. Rules actions that message the customer or enroll them in a sequence (`send_message`, `send_template`, `enroll_sequence`) are refused, in chat and from the sealed queue. A sequence enrollment for that customer is cancelled. The Sequences page shows its badge as "Stopped — replied STOP".
- Sequence steps are now sent by a new app cron, `/api/cron/process-sequences`. It runs every 5 minutes, takes 50 rows, and has a 45-second budget. It uses the same Rules sender, so steps go out from the shop's own connected number when it has one, and otherwise from its shared number.
  - Each step is a free service reply (`messageCategory: 'service'`) and is sent only inside the 24-hour window.
  - A step outside the window is skipped, and the sequence moves on. The skip is recorded in `context._skipped_steps` and shown on the Sequences page in the Owner-approved words: a "Skipped" column, plus the explanation line when anything was skipped.
- A step is sent at most once. Each row is claimed with a conditional update and a `_sending_step` marker. A step that may already have gone out is never resent.
- Sequence-ownership filter: a row whose sequence belongs to another shop is cancelled and sends nothing. `enrollInSequence` also checks the sequence belongs to the shop.
- A customer enrolled twice, under `234…` and `+234…`, keeps only the earliest row; the other is cancelled. New enrollments store the phone as digits only.
- Every proactive Rules message now carries `messageCategory: 'service'`. **Proactive Rules messages that were refused before (`missing_message_category`) will now be delivered inside the 24-hour window**, counted as free replies under the M598 allowance.
- The Supabase edge function `process-sequences` is retired and now does nothing.

**Files:**
- New: `app/api/cron/process-sequences/route.ts`, `lib/bot/automation/opt-out-state.ts`, `lib/bot/automation/sequence-display.ts`.
- Changed: `lib/bot/automation/proactive-sender.ts`, `rules-engine.ts`, `sealed-rule-actions.ts`, `sequence-service.ts`, `supabase/functions/process-sequences/index.ts`, `vercel.json`, `app/dashboard/sequences/page.tsx`.
- Tests: `lib/__tests__/process-sequences-cron-1396.test.ts`, `lib/__tests__/process-sequences-1396-db.test.ts` (real PostgreSQL, new CI step) and `lib/bot/automation/__tests__/sequences-page-skipped-1396.test.tsx`, `lib/__tests__/process-success-rule-category-1396.test.ts`, plus updates to the Rules, sealed, wiring, edge-inventory, suspension and 527 parity tests.
- CI: `.github/workflows/ci.yml`.

**Affects:** Rules automation, sequences, the Sequences dashboard page, and WhatsApp reply counting. There is no migration and no payment change.

**Release order (hard step, Owner Q5):** before the app deploy, unschedule the Supabase `process-sequences` job (or deploy the retired edge function). Then deploy the app, whose Vercel cron takes over. If both run at once, the old function's sends are not covered by the new claim.

**What could break:**
- If the server role cannot read `messaging_opt_outs`, every Rules message and sequence step is held (this fails closed). On Supabase that right comes from the platform's default privileges.
- Sequence steps for customers who have not written in the last 24 hours are now skipped, not sent.
- At-most-once means a step can be missed, never sent twice. A run that stops after claiming a row, a send that may have reached Meta (a timeout, or Meta accepted it but saving its id failed), or a retry whose release write still fails after its one retry: in each case the next run skips that step (recorded as `possibly_sent`).
- Enrollments created before this change in the `+234…` form still work: every lookup matches both forms.
