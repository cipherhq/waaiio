## 2026-12-14 — Release lock: re-certify the 2026-12-14 merchant redeploy

- **What changed:** The `recertified` entry in the release lock now names release deploy run 48834340480 at `113d1977`. It records the production merchant deployment that serves today: a same-SHA Vercel redeploy made at 11:31 UTC on 2026-12-14 to pick up the own-number settings. The admin deployment is unchanged. This entry replaces the one for release deploy run 44568946884, which no longer applied.
- **Files:** `scripts/release-v3/lock.json`, `scripts/__tests__/release-v3-admission.test.ts`, `docs/RELEASE_V3_GATE.md`.
- **What it affects:** Only the certified baseline in the next Release V3 prepare. There is no app, database or setting change.
- **What could break:** A wrong value makes prepare stop (fail closed). The `recertified` entry stops applying once a newer release deploys.
