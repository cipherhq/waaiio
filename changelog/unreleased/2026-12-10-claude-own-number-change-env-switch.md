## 2026-12-10 — Own number: a change of number cannot finish once the environment switch is off

- **What changed:** finishing a change of number (S7c, `POST /api/whatsapp/own-number-change` step `finish`) now also checks the environment switch (`ownNumberOpenFor`). Before, only the database mode was checked when finishing, so an already-confirmed code could finish a change after `ENABLE_OWN_NUMBER_CONNECT` was turned off. Cancelling a change is still allowed with the switch off. This is the same gap Codex found on #1329 (connect again); the coordinator asked for it as its own PR.
- **Files:** `app/api/whatsapp/own-number-change/route.ts`; test `lib/__tests__/own-number-s7c-change-db.test.ts` (1 new case; CI count 21 → 22, `.github/workflows/ci.yml`).
- **Affects:** only shops with a change of number waiting for its code. With the switch off they get the usual "coming soon" refusal, nothing changes, and the code is not used up.
- **What could break:** nothing else reads this route. No migration.
