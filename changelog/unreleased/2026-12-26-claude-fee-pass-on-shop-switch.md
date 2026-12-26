## 2026-12-26 — The shop's own switch for passing the payment fee on (M706)

Third slice of the approved pass-on payment fee build (F1, F2, F3, F4, F7, F53, B5, B7, B8, S10,
S24, and the server half of S30). It ships switched off and reaching nobody: no country carries an
"allowed" reading, so the route can only ever answer "locked", and a test in the migration's proof
pins that rather than leaving it a belief.

**What changed**

- `supabase/migrations/706_customer_fee_shop_switch.sql` — new. Two tables, one writer:
  - `public.customer_fee_shop_settings`, one row per shop: on or off, who ticked the statement,
    when, and which version of it. A database check makes "on with no recorded tick" impossible.
  - `public.customer_fee_shop_changes`, one row per change, append-only.
  - `private.customer_fee_set_shop_switch` writes both in one step, and its public `svc_` wrapper
    is what the server calls. Granted to `service_role` only, as every sibling is.
- `docs/ops/706-customer-fee-shop-switch-rollback.sql` — new. Drops only what M706 created.
- `app/api/businesses/[id]/customer-fee/route.ts` — new. GET answers the settings section; PUT
  turns the fee on or off. Checks login, ownership, the country, the money route and the shop's
  tax setting. Turning it off is never blocked.
- `lib/payments/customerFeeShop.ts` — new. The statement and its version, the money-route mapping,
  the currency conversion factors, and the worked example.
- `lib/business-metadata/merge.ts` — one key added to the owner-writable list, for the dashboard
  notice the owner can close.
- `.github/workflows/ci.yml`, `scripts/ci-main-app-tests.sh` — the new database proof gets its own
  step with a hard count, and is excluded from the main suite like every other `-db.test.ts`.
- Tests: `lib/__tests__/customer-fee-shop-switch-db.test.ts` (19, real PostgreSQL 17 on the full
  replay), `lib/payments/__tests__/customer-fee-shop.test.ts` (15) and
  `lib/__tests__/customer-fee-shop-route.test.ts` (10, the real handler).

**What it affects**

Nothing that runs today. The tables are empty, the route is reachable but can only refuse, and no
payment path reads any of it yet. Reuses the merchant tax-settings table and route shape, and
M628's change-history table.

**What could break, and what was done about it**

- **The owner's browser writing the switch directly.** The table this one is modelled on grants
  `authenticated` INSERT and UPDATE, which would make the API's country, route and tax checks
  optional. This table grants the owner SELECT on its own row and nothing else.
- **A rewritten history.** No role Waaiio connects as may update or delete a history row,
  `service_role` included; only the table's own owner could, and nothing connects as the owner.
  The claim is made in exactly that form rather than claiming more than PostgreSQL allows.
- **Where those two guarantees are actually enforced.** The migration's own check reads the grants
  moments after it sets them, so it catches a mistake in that file and nothing more — it cannot
  catch a later migration widening them, because an applied migration never runs again and its
  repair step would restore the grant first. The invariant is held by
  `lib/__tests__/customer-fee-shop-switch-db.test.ts`, which asserts it against the final
  cumulative state after the whole chain has replayed: after the full replay, no role but the
  table's owner holds write on the history table, and none of the public roles holds anything but
  read on the settings table. Review on PR #1589 proved the migration check succeeds on a widened
  grant and that two database tests fail on it, so the attribution was corrected here, in the
  migration header and in the PR body.
- **A test that could be deleted without anyone noticing.** The handler suite rides the main test
  job, so removing or renaming the file would have left CI green — which is how a comment citing a
  file that did not exist survived two pushes. `.github/workflows/ci.yml` now runs it as its own
  step behind a bare `test -f` and an exact count with no skips, the way the M706 database proof is
  gated. Raised by review on PR #1589.
- **Recorded, not fixed here.** `service_role` holds table writes the design does not need, and
  the writer is atomic per call rather than forcing every path through it, so a future path could
  change the switch without a history row. Both tables are empty and the feature is inert, and
  narrowing grants is better done when there is something to narrow around: this is a decision for
  the slice that first writes a real row.
- **The major/minor unit boundary.** `calculateFee` works in whole currency units and the pass-on
  calculator in the smallest unit; a missed conversion would be a hundred-fold money error that
  nothing downstream would notice. The conversion happens in one function, the factor comes from
  the currency rather than a constant, an unknown currency is refused instead of assumed, and a
  test pins a real conversion end to end.
- **A guessed figure.** `calculateFee` throws when it cannot resolve a plan rate. The call site
  catches it and the switch locks, so a shop is never shown a number it would act on.
- **Letting a non-Paystack country through.** `classifyBusinessPaymentCredential` says how a
  shop's account is arranged, not who processes its money, so a shop with no credentials of its
  own classifies the same way in every country. The route now resolves the country's own
  processor first and refuses anything but Paystack, which v1 is limited to — the same order and
  the same authority as `isSharedPlatformPaystackCompatible`. Raised by review on PR #1589; no
  country is open, so nothing was ever let through.
