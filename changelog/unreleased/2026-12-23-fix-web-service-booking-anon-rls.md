## 2026-12-23 — Public booking page can list a merchant's services again

**What changed.** Migration `680_services_anon_policy_scope.sql` scopes both
`public`-role RLS policies on `public.services` — `"Owners manage own services"`
and `"admin_select_services"` — to the `authenticated` role. Their expressions
are unchanged.

**Why.** Both policies applied to role `public`, which includes `anon`, and each
forced an anonymous request to touch something it has no privilege for:

- `"Owners manage own services"` subqueries `public.businesses`, ungranted to
  `anon` since `293_fix_production_table_exposure.sql`; evaluating the
  `businesses` policies then reaches `"Resellers view sub-businesses"`, which
  reads `public.resellers`, granted to `authenticated` only by `373`.
- `"admin_select_services"` calls `public.is_admin()`. That function is
  `SECURITY DEFINER`, but `SECURITY DEFINER` governs what the function *body*
  may read — it does not waive the caller's `EXECUTE` privilege, which `374` and
  `439` revoke from `anon`. PostgreSQL checks `EXECUTE` during expression
  initialization, so permissive-policy OR short-circuiting does not avoid it.

Every anonymous `SELECT` on `services` therefore aborted with `42501`. Fixing
only the first moves the error from `permission denied for table resellers` to
`permission denied for function is_admin`; both had to be scoped.

**Files.**
- `supabase/migrations/680_services_anon_policy_scope.sql` (new)
- `supabase/catalog-deltas/680_services_anon_policy_scope.json` (new, generated
  by the PostgreSQL 17 catalog oracle)
- `lib/__tests__/service-booking-anon-680-db.test.ts` (new, 10 tests)
- `.github/workflows/ci.yml` (one step in `migration-shard-a` runs that file)
- `scripts/ci-main-app-tests.sh` (excludes it from the no-database job, as every
  other `*-db.test.ts` is excluded)
- `lib/__tests__/service-categories-migration.pg.test.ts` (one assertion
  re-pinned, deliberately — see below)

**Two existing assertions changed, and why.** `service-categories-migration.pg.test.ts`
pinned `expect(beforeAnon).toEqual({ code: '42501' })` — it recorded, as a fixed
value, that an anonymous read of `public.services` fails. That is the defect
this migration removes, so the pin had to move: it now expects the same rows an
authenticated caller sees. The invariant that test actually guards is unchanged
and still asserted on the next line — migration 657 must not alter anonymous
access. The new value is commented in place, naming M680 as the reason.

The same file also expected an anonymous `UPDATE` to be rejected with 42501.
Pre-M680 it aborted because evaluating the policies was itself denied; with
both scoped to `authenticated` no policy matches an anonymous `UPDATE`, so RLS
behaves normally and the statement affects no rows. The assertion now expects
`rowCount` 0. The property it guards is unchanged — an anonymous caller still
cannot alter a service, and the test re-reads the row to prove it. The
anonymous `INSERT` in the same test still raises 42501 (new row violates
row-level security), verified on a disposable PostgreSQL, and is untouched.

**Where the test runs, and why.** In `migration-shard-a`, against the fully
migrated `waaiio_test`. Not in the isolated-PG job: that job clones each
`*.pg.test.ts` file a database made from `security_acl_test`, which has no
migrations applied — no `public.services`, no `public.resellers`, no
`public.is_admin()`. This suite turns on the *real* ACL of the real
`is_admin()`, which `374` and `439` revoke from `anon`; a hand-built stand-in
could get that wrong, which is exactly how an earlier draft of the test passed
while the defect was still live. `waaiio_test` is shared by around forty later
steps in that job, so every fixture, grant and policy change the suite makes is
inside a `BEGIN … ROLLBACK`, and its final test fingerprints the policies,
grants and rows to prove the database is left exactly as it was found.

**What it affects.** Two anonymous pages that read services and swallow the
error into an empty list: the public booking page `app/b/[slug]/page.tsx`
(anonymous server client) and `app/recurring/[slug]/page.tsx` (anonymous browser
client). Both showed an empty list for every merchant. Dashboard pages run as
`authenticated`; `app/api/bookings/public/*` and `app/api/directory` use the
service client, which bypasses RLS, so neither was affected.

**What could break.** Any caller relying on either policy being evaluated for
`anon`. Neither could grant an anonymous visitor anything: `auth.uid()` is NULL
for them and `is_admin()` can never be true. `service_role` bypasses RLS.
Verified on a fully-migrated disposable PostgreSQL, with production's real
`is_admin` ACL, that an anonymous read returns active services, still excludes
inactive ones, still cannot read `businesses` or `resellers`, still cannot
execute `is_admin()`, and cannot insert, update or delete a service; and that
owner read/update still works. The suite fails if the migration is a no-op, and fails if only the owner
policy is scoped — the half-fix an earlier round mistook for the fix.

**Related, not fixed here.** `public.products` carries the same pattern; every
public shop page reads products through the service client, so no customer-facing
path hits it today.
