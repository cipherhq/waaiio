## 2026-12-29 — Release lock: measured correction after M714–M718 (tenth case)

- **What changed:** the production measured correction for `guard_commercial_settings()` now names M718 with its new prediction; the staging correction for it is removed because staging now equals the prediction. Records the 2026-12-29 read-only catalog readings (production 12844 objects, staging 12865).
- **Files:** `scripts/release-v3/lock.json`, `scripts/__tests__/release-v3-admission.test.ts`, `docs/RELEASE_V3_GATE.md`.
- **Affects:** Release V3 prepare only. It unblocks prepare run 52640957527, which stopped on the stale M705 prediction after M714–M718 were applied to production.
- **What could break:** nothing at runtime. A wrong digest would make prepare stop again (fail closed); every other catalog object must still match exactly.
