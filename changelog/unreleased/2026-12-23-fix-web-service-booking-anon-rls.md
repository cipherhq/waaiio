## 2026-12-23 — Public booking page can list a merchant's services again

**What changed.** Migration `679_services_anon_policy_scope.sql` scopes both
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
- `supabase/migrations/679_services_anon_policy_scope.sql` (new)
- `supabase/catalog-deltas/679_services_anon_policy_scope.json` (new, generated
  by the PostgreSQL 17 catalog oracle)
- `lib/__tests__/service-booking-anon-679.pg.test.ts` (new, 9 tests, runs in the
  isolated-PG job, which gives it its own database)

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
owner read/update still works. The test fails if the migration is a no-op *and*
if only the owner policy is scoped.

**Related, not fixed here.** `public.products` carries the same pattern; every
public shop page reads products through the service client, so no customer-facing
path hits it today.
