## 2026-12-24 — Per-country platform fee resolver (inert)

Adds a shared per-country override for the Waaiio platform fee percentage, wired through every fee
path at payment start and completion. **Inert on merge**: the override returns no value until a
`country_fee` configuration value is set, so every existing route keeps its current fee exactly.
No per-country value is written for any live business here; activation is a separate, authorized
configuration change.

**What changed**

- `supabase/migrations/689_country_fee_per_country.sql` — new `country_fee` config key with its
  validators and a shared SQL resolver (`private.country_fee_for_country`); threads the key through
  the config-snapshot writers and the `fee_basis` validator, and the resolver into the pinned-
  snapshot merchant-tax reader (`public.bind_merchant_tax_fee_980`). Mirrors the inert, attribute-
  preserving, idempotent pattern of M687. **`private.web_bank_fee_647` is intentionally NOT threaded**
  (Owner decision via coordinator 2026-12-25): it belongs to the inert, unreleased managed-web-bank
  facade and is protected by M647's exact-reapply catalog-immutability guard; its per-country fee is
  deferred to that subsystem's own future activation migration. No live impact (the facade is
  inert; the live direct-bank-transfer path is 0%-by-design via the threaded `getPlatformFees`).
- `supabase/migrations/690_country_fee_recurring_finalisers.sql` — threads the resolver into the
  three recurring-subscription finalisers (`finalize_token/stripe/paystack_recurring_charge`):
  the business country is added to each fee lookup and the resolved percentage is applied when set.
- `docs/ops/689-country-fee-rollback.sql` — rollback for M689 (reverses the five config-writer
  rewrites, the two `validate_fee_basis` additions and the `bind_merchant_tax_fee_980` threading, and
  drops the three helpers), mirroring the M598/M687 rollback style. Wired into the existing
  rollback/reapply proofs that reapply a migration M689 also rewrites: `ci-verify-m598-*` (rolls M689
  back first and reapplies it last, so M598's writer anchors resolve), and
  `ci-waaiio-delivery-603/604/605/609` (reapply M689 last so `validate_fee_basis`, reverted by their
  M609 reapply, matches the oracle). M690's finalisers are reapplied by no full-catalog proof, so they
  need no wiring.
- `lib/payments/calculateFee.ts`, `lib/getPlatformFees.ts`, `lib/platformSettings.ts` — the shared
  TS resolver `resolveCountryFee`, the `country_fee` config shape, and `country` on the fee basis.
- `lib/bot/flows/shared/payment.ts`, `lib/payments/charge-saved.ts`,
  `lib/payments/resolve-stripe-routing.ts`, `lib/payments/process-success.ts` — pin the business
  country on the fee basis at initiation and pass it on the v0 completion path.

**What it affects**

- The platform fee **percentage** only. The flat component, the micro-transaction guard, and the
  per-business custom-fee override are unchanged. Precedence is custom > country > category > tier,
  identical across the TS and SQL paths.
- Both custody routes (merchant-connected and Waaiio-owned) and the `direct_split` no-fee-row
  behaviour are unchanged.

**What could break**

- Nothing while inert — proven by unit tests (`lib/payments/__tests__/country-fee.test.ts`),
  the fee/payment regression suites, and a full-replay PostgreSQL 17 DB test
  (`lib/__tests__/country-fee-db.test.ts`, 13 tests) covering catalog wiring, resolver semantics,
  inertness, functional override on the Stripe recurring finaliser, and migration idempotency.
- Setting a `country_fee` value (a later, authorized step) changes the fee for the named countries
  and tiers on every route. Fee-path reviewers should re-verify both custody routes at activation.
