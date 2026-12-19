## 2026-12-19 — Correct rider hand-over privacy test's opaque identifier assertion

- The real PostgreSQL rider hand-over route test now checks the exact allowed response structure and rejects the fixture payment amount as a numerical or string value at any nesting level. It still rejects private address and phone substrings, while permitting valid opaque UUIDs containing the digits of the fixture amount.
- File: `lib/__tests__/rider-dispatch-slice-b-routes.pg.test.ts`.
- Affects test evidence for the F98 rider hand-over response privacy contract. The existing job field allowlist, grants, hand-over authorization, payment fixture and customer-data rejection assertions are retained; the application and database migrations are unchanged.
