## 2026-12-01 — Release lock: measured corrections for M566 table permissions

- **What changed:** one measured correction per environment in `scripts/release-v3/lock.json`, for `table:public.customer_subscriptions` (M566). The lock also records the read-only readings of both environments after M564–M566 (`lock.observed.measured_corrections_2026_12_01`). `docs/RELEASE_V3_GATE.md` adds the "Fifth case", and `scripts/__tests__/release-v3-admission.test.ts` checks the new entries and the new reading.
- **Why:** M566 takes away browser writes and leaves the SELECT grants already on the table, which the replay does not model (same cause as M549 and M558). In both databases browser roles can only read the table, under RLS. With the corrections, production (7395 objects, `366da3d0…`) and staging (7416, `dda447d0…`) equal the lock plus reviewed deltas through M566 exactly.
- **What it affects:** only Release V3 prepare admission. No schema, data or app change.
- **What could break:** nothing at runtime. A later lock re-bootstrap past M566 drops these entries, and a correction naming a migration that is not admitted fails closed.
