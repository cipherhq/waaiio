## 2026-12-08 — Own number S6b: 7-day hold on bank transfers made before a number change (M595)

**What changed.** When a shop connects its own WhatsApp number (and, from S7, when it leaves or changes it), a bank transfer the customer started before that change is no longer ended by a timer until 7 days after the first such change (Owner Card A: "keep 7 days but add notes so business can tell when things will go away"). The date never moves. Staff can confirm or reject the transfer throughout. The 24-hour proof deadline, proof protection and "already paid" checks are unchanged and still win.
- M595 adds one rule in the database (`private.own_number_transfer_hold_until`) and helpers (held list, a locked expiry for non-order transfers, one audit row `own_number_transfer_held` per transfer), with `svc_` wrappers for service_role only.
- `cancel_stale_order_atomic` is restated in place with M479's attributes and ACL. The only addition is one check after proof protection and the paid gate, which returns `own_number_hold`. A drift guard is included.
- **HIGH RISK — M595 now touches a money function.** `confirm_order_transfer_atomic` (5-argument, M532) is restated in place (CTO option A). Its only change is one extra pass condition on the 24-hour expiry gate: a transfer held under S6b (read from the same server-side hold record as the page note, never from the caller) can still be confirmed until the hold ends. `deadline_mismatch` and every other check are byte-identical; same signature, owner, SECURITY DEFINER, `search_path` and grants; M532 drift guard; rollback restores the M532 body. A held order confirmed after 24 h writes the same payment and fee as an in-time confirm (proved on both custody routes, with double-confirm and cross-business cases). Reviewers should treat this PR as a money change.
- `expire-transfers` expires a non-order transfer through `svc_own_number_expire_transfer`: one locked step that re-checks it is still pending and not held. Bookings are cancelled and customers told only when that step really expired the transfer.
- `cleanup` (48 h) skips bookings whose transfer is held, both for the cancel and the ticket restore. It cancels only the bookings it read and checked, in batches of 100.
- The ordering flow treats `own_number_hold` like `bank_transfer_not_expired`: the customer's order is reused.
- The staff list API adds `held_until`. The Pending Transfers page shows "Until {date}" (the shop's time zone, with its zone name), the approved label and the approved note.

**Files.**
- Migration and ops: `supabase/migrations/595_own_number_transfer_hold.sql`, `supabase/catalog-deltas/595_own_number_transfer_hold.json`, `docs/ops/595-own-number-transfer-hold-rollback.sql`, `docs/MIGRATION_REGISTRY.md`.
- App: `app/api/cron/expire-transfers/route.ts`, `app/api/cron/cleanup/route.ts`, `lib/bot/flows/ordering.flow.ts`, `app/api/dashboard/pending-transfers/route.ts`, `app/dashboard/payments/pending/page.tsx`.
- Docs: `docs/contracts/736-capability-e2e-contract.md`.
- Tests: three new suites, three updated tests (two source tests; the M565 rollback test now runs M595's rollback first, like M593/M583/M568), and `ci.yml`.

**Affects.** Only shops with an own-number connect or retirement after a transfer was made. Connect is switched off and no retirement exists until S7, so nothing changes live until then. For every other shop the timers answer exactly as before (proved against the M479 body). No amount, fee, payout, refund, payer or custody change: a held confirm produces exactly the in-time payment and fee.

**Could break.**
- A held order keeps its stock reserved for up to 7 days.
- If the held list cannot be read, the 48 h booking cleanup cancels nothing that night.
- A connect that commits in the milliseconds between the cleanup's held check and its cancel can still cancel that booking (accepted, CTO).
- Reverting after the first connect ends every held transfer at the next cron run. Forward-fix instead (see the rollback file).
