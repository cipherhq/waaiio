## 2026-12-25 — Own-number health tests: unique bot_code per fixture shop

- **What changed:** the fixture shop's `bot_code` now takes 18 hex characters of its random UUID instead of 8.
- **Files:** `lib/__tests__/own-number-health-db.test.ts`.
- **Affects:** tests only. No assertion, test count or product code changed.
- **Why:** the suite makes about 820 shops in one database, and two once shared the 8 characters, failing CI on an unrelated PR with `restaurants_bot_code_key`.
- **Could break:** nothing expected. The code is 20 characters, inside the column's limit of 30.
