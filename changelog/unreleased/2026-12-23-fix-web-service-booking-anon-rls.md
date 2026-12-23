## 2026-12-23 — Public booking page can list a merchant's services again

**What changed.** Migration `679_reseller_policy_anon_safe.sql` scopes the
"Owners manage own services" RLS policy on `public.services` to the
`authenticated` role instead of `public`.

**Why.** The policy applied to `public`, which includes `anon`, and its
expression subqueries `public.businesses`. Anonymous visitors have no grant on
`businesses`, and evaluating the businesses policies reaches
"Resellers view sub-businesses", which reads `public.resellers` — also
ungranted to `anon`. Every anonymous `SELECT` on `services` therefore aborted
with `42501`. `app/b/[slug]/page.tsx` reads services with the anonymous server
client and treats the error as an empty result, so the public booking page
showed "No services available at this time" for every merchant, regardless of
how many active services they had. Migration 373 fixed the same defect for
`authenticated` only.

**Files.**
- `supabase/migrations/679_reseller_policy_anon_safe.sql` (new)
- `lib/__tests__/service-booking-anon-679.pg.test.ts` (new, 7 tests)
- `.github/workflows/ci.yml` — new step in job `migration-shard-a`

**What it affects.** The public booking page `/b/<slug>`. Owners keep identical
`USING` and `WITH CHECK` expressions; the only change is the role the policy
applies to. Anonymous visitors could never satisfy `owner_id = auth.uid()`
(`auth.uid()` is NULL for them), so no authorization boundary moves.

**What could break.** Any caller that relied on the owner policy being
evaluated for the `anon` role. None exists: the policy could not match a row
for an anonymous request. `service_role` bypasses RLS and is unaffected.
Verified on disposable PostgreSQL that an anonymous read returns active
services, still excludes inactive ones, still cannot read `businesses` or
`resellers`, and that owner and non-owner write boundaries are unchanged.

**Related, not fixed here.** `public.products` carries the same pattern, but
every public shop page reads products through the service client, so no
customer-facing path hits it today.
