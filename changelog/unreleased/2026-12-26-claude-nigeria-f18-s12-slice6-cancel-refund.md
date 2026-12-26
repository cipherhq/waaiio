## 2026-12-26 — Subscription cancel-refund foundation (F18/S12 slice 6, inert)

Adds the inert foundation for refunding the unused whole months when a shop cancels a prepaid
quarter/year subscription mid-term. Nothing is switched on: quarter/year purchase is still refused
until a country's billing intervals are enabled (slice 5 gate, off by default), so no refund request
can be produced in production yet. Enablement, merge and release stay separate Owner gates.

**What changed**
- `supabase/migrations/710_subscription_cancel_refund.sql` (new):
  - Extends the admin step-up action CHECK with `subscription_cancel_refund` (reuses the existing admin
    step-up mechanism; guarded against drift from the prior cumulative list before the re-ADD).
  - New table `public.subscription_refunds` — the refund record and its audit trail (admin actor,
    step-up id, provider refund id/status, months refunded, amount). RLS default-deny; a shop owner
    reads only its own business's rows; service_role reads; rows are written only by the RPCs below.
  - Two `subscription_private` SECURITY DEFINER RPCs (search_path pinned, service_role-only) behind
    public SECURITY INVOKER wrappers: `open_subscription_cancel_refund_request` (merchant cancel —
    opens a pending request, moves no money, prorates the unused WHOLE calendar months from signup,
    refuses past the provider 180-day window, idempotent by operation_id) and
    `complete_subscription_cancel_refund` (admin step-up — records the provider refund outcome,
    idempotent, replay-safe).
- `lib/payments/subscription-expected-price.ts`: extracts the shared country→plan→price→discount
  resolution (no behaviour change to `resolveExpectedPlanPrice`) and adds `resolveDiscountedMonthlyRate`
  plus the pure `discountedMonthlyMajor` — the floored discounted monthly rate used for proration, which
  can never over-refund (rate × whole months ≤ the term total charged).
- `app/api/subscriptions/cancel/route.ts`: after a successful downgrade, opens a cancel-refund request
  for a prepaid quarter/year charge. Inert and non-blocking — never fires in production yet, and a
  failure here never undoes the downgrade (the existing downgrade-only behaviour is unchanged).
- `app/api/admin/subscriptions/[id]/refund/route.ts` (new): admin approves a pending request with a
  single-use step-up; the provider refund runs against the original charge on Waaiio's own platform
  account (never a bank transfer), and only on provider success is the request marked refunded.
- `supabase/catalog-deltas/710_subscription_cancel_refund.json`: the oracle-generated PostgreSQL 17
  catalog delta for migration 710 (release-gate V3).
- `docs/ops/710-subscription-cancel-refund-rollback.sql`: the rollback runbook — drops the new objects
  and restores the step-up action CHECK to its M688 definition (validated on disposable PostgreSQL).
- CI wiring: a dedicated PostgreSQL-17 full-replay step runs the cancel-refund DB test (14, zero skips),
  the test is excluded from the blanket Main App run like every other `-db` test, and M688's rollback
  proof now excludes M710 (M710 rewrites the same step-up CHECK), mirroring how M682's proof excludes M688.

**What it affects / could break**
- `subscription-expected-price.ts` is imported by the onboarding subscribe/verify routes and both
  payment webhooks; the refactor is behaviour-preserving and covered by the existing pricing tests.
- The step-up action CHECK is redefined; the migration asserts every prior action is preserved and the
  literal count is unchanged before and after.
- `public.subscription_refunds` is a new public table; reports that sum `subscription_payments`
  (M592/M594 plan revenue) are deliberately untouched, so plan-revenue figures keep their exact meaning.

**Tests**
- `lib/__tests__/subscription-cancel-refund-db.test.ts` (new, disposable PostgreSQL): catalog contract,
  proration formula, 180-day window, eligibility/authorization, idempotency, and the completion state
  machine — synthetic amounts only, asserting the formula and state machine, never a country's figures.
- `lib/__tests__/subscription-interval-pricing.test.ts`: adds the `discountedMonthlyMajor` formula and a
  no-over-refund property check.
