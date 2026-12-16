## 2026-12-16 — Waaiio Delivery manual rider payments: hold the automatic payout while waiting, lock before confirming, one bank reference whatever its case, real dates only

**What changed (Owner "Fix it next", follow-up to #1400 / M631):**
- **Hold.** While a manual rider payment waits for confirmation, the automatic payout (M624) for that earning, and for any adjustment of it, is never sent. `private.wdp_due` skips it, and `private.wdp_evaluate` answers `manual_pending` without changing the payout. Confirming closes the payout as before (`paid_manually`). Cancelling lets the payout carry on from where it was. There is nothing to restore, because nothing was changed.
- **Confirm race.** Record and confirm now lock the base earnings and every correction of them (`FOR UPDATE`, id order, new `private.wdmp_lock_earnings`) before re-checking. They take these locks **before** the payout lock `private.wdp_lock()`, in the same order a correction already uses (`wdr_adjust_earning` and the desk's `cancel_pay` lock the earning row, then the M624 trigger takes `wdp_lock`). So everything locks in one order: earnings, then `wdp_lock`, then payouts.
  - When a confirmation and a correction or two-person hold touch the same earning at the same time, whichever comes second waits for the first, and nothing deadlocks.
  - If the correction or hold finished first, the confirmation sees it and refuses (`changed_since_recorded` or the hold's reason).
  - If the correction or hold comes after, it is written once the confirmation has finished, under the existing M624/M617 rules.
  - The payouts closed are exactly the ones re-checked.
  - `private.wdmp_decide` is replaced for this, and `private.wdmp_lock_payouts` is left as M631 wrote it. `private.wdmp_reverse` is not replaced, because it never locks an earning.
  - This makes M631's header claim true. M631's file can't be edited, because merged migrations are immutable.
- **Bank reference.** A reference is unique whatever its letter case: `TRF-1` and `trf-1` are the same transfer. The unique index is now on `lower(bank_reference)`. The answer is still `duplicate_reference`, with the same staff words.
- **Date.** The admin route refuses an impossible date paid (for example `2026-02-30`) with the usual "Invalid request" (400), before any database call.
- No new staff or rider words.

**Files:**
- New: `supabase/migrations/635_waaiio_delivery_manual_pay_hold.sql`, `docs/ops/635-waaiio-delivery-manual-pay-hold-rollback.sql`, `supabase/catalog-deltas/635_waaiio_delivery_manual_pay_hold.json`, `lib/__tests__/waaiio-delivery-635.pg.test.ts` (20 tests, real PostgreSQL, new CI step with a rollback proof; includes the real `svc_wdr_adjust_earning` and desk `cancel_pay` racing confirm and record, which deadlocked with the first version).
- Changed:
  - `app/api/admin/waaiio-delivery/manual-payments/route.ts` (real calendar date);
  - `lib/__tests__/waaiio-delivery-manual-payments.test.ts` (+1 test, 13);
  - `lib/__tests__/waaiio-delivery-631.pg.test.ts`: one case now expects the hold, and forces the open transfer so it still checks confirm's re-check; still 24 tests;
  - `lib/__tests__/waaiio-delivery-619.pg.test.ts` and `lib/__tests__/rider-dispatch-599.pg.test.ts`: the M635 rollback goes first in their rollback chains;
  - `.github/workflows/ci.yml`:
    - the M635 step;
    - M635 rollback first, and re-applied after M631, in the M598, M603, M604, M605, M609, M617, M619, M624 and M631 rollback proofs;
    - both exclude lists;
  - `docs/MIGRATION_REGISTRY.md`.

**Affects:** Waaiio Delivery rider payouts only: manual payments (admin) and the M624 automatic payout worker, which is switched off. Merchant payouts, payments, fees and refunds are not touched, so the custody policy is unchanged.

**What could break:**
- An automatic payout waits for as long as a recorded payment stays unconfirmed. It isn't shown as parked. The M624 stop probe still lists it after 24 hours, as for any unpaid payout.
- A correction or a hold on an earning briefly waits while that earning's payment is being recorded or confirmed, and the other way round. Nothing deadlocks, because every path locks in the same order.
- The migration stops if two live payments already share a bank reference in different case. None can exist before release, because M631 is not applied anywhere yet.
