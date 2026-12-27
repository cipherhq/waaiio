## 2026-12-27 — Free-plan subscription write resets billing_interval to 'month'

**What changed.** The onboarding verify route's free-tier subscription upsert now sets
`billing_interval: 'month'` explicitly.

- `app/api/onboarding/verify/route.ts`: the free-tier branch builds its `subscriptions` upsert keyed on
  `business_id` (`onConflict: 'business_id'`). It did not include `billing_interval`, so a business that
  previously held a paid quarter/year subscription kept that stale interval on its now-free, active row.
  Added `billing_interval: 'month'` so a free-plan write always resets to the column default.
- `lib/__tests__/onboarding-verify-plan-price.test.ts`: added a case asserting a free `POST` upserts
  `plan: 'free', status: 'active', gateway: null, billing_interval: 'month'` and records no payment
  evidence.
- `lib/onboarding/__tests__/catalog-lifecycle-schema.ts`: the reduced disposable-PG `subscriptions`
  fixture (built from M002, before M172 added the column) now includes `billing_interval text DEFAULT
  'month'`, matching the real schema the route writes to. Without it the free upsert failed in that
  fixture with `column "billing_interval" ... does not exist`.

**Why.** A free plan has no billing cadence; a lingering `quarter`/`year` value on a free row is wrong and
would mislead any interval-gated logic. Pre-enablement gate for the Nigeria pricing activation (quarter/
year cadences are being opened). The owner-downgrade RPC (M505) already cancels the prior rows rather than
writing a free active row, and the provider-neutral reset path (M378) already forces `'month'`; this was
the one free-plan write that did not.

**Affects.** The free-tier onboarding/verify path only. Paid upserts (which set `billing_interval` from the
verified interval) and monthly free writes are unchanged — for a fresh free onboarding the column default
is already `'month'`, so this only changes the re-onboard-from-paid case. No migration; no schema change.

**What could break.** Nothing expected: `'month'` is the column default and is always allowed by the
`chk_billing_interval` CHECK. The added field is on an upsert that already runs on this path.
