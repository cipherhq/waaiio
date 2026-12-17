## 2026-12-17 — Release lock: staging sequence corrections after M617–M635

- **What changed:** `scripts/release-v3/lock.json` records four staging measured corrections (eighth case) for the IDENTITY sequences of `waaiio_delivery_job_events` (M617) and `delivery_float_ledger`, `rider_payout_events`, `rider_payout_log` (M624), plus the observed full-catalog totals for both environments after M617–M635 (`measured_corrections_2026_12_17`). `docs/RELEASE_V3_GATE.md` describes the case; `scripts/__tests__/release-v3-admission.test.ts` checks the new entries.
- **Why:** release prepare run 49981608901 stopped because staging creates these sequences under its own default privileges (postgres only), which the PG17 replay does not model. Production equals the prediction. Same cause as M599's `delivery_outbox_id_seq` (seventh case).
- **What it affects:** only the Release V3 gate's catalog comparison. No database, app or bot behaviour changes; identity inserts need no sequence rights.
- **What could break:** nothing at runtime. A wrong digest would make prepare fail closed, not pass.
