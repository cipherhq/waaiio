## 2026-12-19 — Show Verify code generation progress beside the Generate button

- Merchants receive immediate generation feedback and the exact admitted batch's queued, processing, completed code count or failure status beside the Generate codes button. The UI permits another admission after the initial request completes and stops showing late results from a different product or business.
- Files: `components/genuine/VerifyManager.tsx` and `lib/genuine/__tests__/merchant-ui.test.tsx`.
- Affects the merchant and team Verify generation experience. Progress follows the existing authorized batch page and exact status reads without changing cursor pagination or the server, capacity, idempotency, upload, and retry rules. Regression tests cover delayed requests, actual terminal counts, failures, displaced rows, concurrent later admissions, scope switches, denied status and uncertain admission retries.
