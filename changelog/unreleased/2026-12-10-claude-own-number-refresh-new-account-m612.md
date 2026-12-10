## 2026-12-10 — M612: Reconnect accepts the same own number under a new Meta account (migration only, not applied)

**What changed:**
- New `supabase/migrations/612_own_number_refresh_new_account.sql` (#1336 r9, Owner-approved 2026-12-10):
  - `public.own_number_refresh` (M565) is replaced with the same signature, attributes and grants. The phone id and digits must still match. A different `waba_id` is now accepted only when it is 1–64 digits, no other business's number uses it (active, or left and still in its window) and no other business is connecting it. The new account is stored, and the `refresh` audit row records from/to. The same-account path is unchanged. A move takes a transaction advisory lock on the new account id first, so two shops moving onto the same account at once cannot both succeed.
  - `native_form_publications` gets `auto_retried_at` and `claimed_at`, for the form republish retry and support's Finish tool (app PR to follow).
  - New `private.own_number_moves` and its `public.svc_own_number_moves` wrapper: service_role only, VOLATILE, bounded to 31 days and 200 rows, oldest first. They return no tokens, digits or emails. `own_number_audit` stays closed to every app role.
- `supabase/catalog-deltas/612_own_number_refresh_new_account.json`: the PostgreSQL 17 catalog effect.
- `docs/ops/612-own-number-refresh-new-account-rollback.sql`: drops the new objects and restores M565's function (revert the app first).
- `docs/MIGRATION_REGISTRY.md`: the 612 reservation.
- New `lib/__tests__/own-number-refresh-new-account-612.pg.test.ts` (17 tests: final state, refresh paths and refusals, the leave code across a move, the moves read, both single-attempt guards under concurrency, re-apply and rollback). It runs as its own pinned CI step and is excluded from the generic runs.

**What it affects:** only the own-number Reconnect function, the form publications table's two new columns, and two new read-only functions. The current app always passes the stored `waba_id`, so it behaves as before until the app PR lands.

**What could break:** a shop whose Reconnect now succeeds under a new account still has its forms, templates and catalog on the old account until the app PR republishes them. Do not deploy an app that passes a new `waba_id` before M612 is applied. M612 needs the Owner's OK for each environment.
