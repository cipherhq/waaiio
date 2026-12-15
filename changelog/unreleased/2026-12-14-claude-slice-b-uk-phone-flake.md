## 2026-12-14 — Rider dispatch slice B test: fix the flaky UK phone number

- **What changed:** the invite-links test case in `lib/__tests__/rider-dispatch-slice-b-routes.pg.test.ts` built a UK number as `44791` + `Date.now() % 1e7`. Through the riders route's validator (`normaliseRiderPhone` → `canonicalRiderPhone`, libphonenumber-js), `+44 7911 3xx…` to `+44 7911 6xx…` and `+44 7911 9xx…` are not valid numbers, so about 5% of runs got 400 `invalid_phone` instead of 200 (seen on PR #1361 and PR #1362). It now uses `447912` + `Date.now() % 1e6`, which is valid for every clock value (checked exhaustively). The Nigerian `phone()` helper was checked too and is valid for every clock value, so it is unchanged.
- **Files:** `lib/__tests__/rider-dispatch-slice-b-routes.pg.test.ts` (one line) only. No product code, no validator change.
- **Affects:** the CI step "Rider dispatch slice B: shop routes and booking isolation"; it stays pinned at 19 passed, 0 skipped. Every assertion is unchanged, including the trunk-0 → canonical E.164 check.
- **What could break:** nothing; test data only.
