## 2026-12-26 — The managed web-shop card charge carries the passed-on payment fee (6c)

**What changed.** The managed web-shop card checkout can now charge the sale plus the passed-on
payment fee and store both. It is **off in every country**: no country carries an "allowed" reading
and no shop can be switched on, so the writer always answers "no line", no line is ever passed, and
every figure is exactly what it was. Approved requirements: issue #1608 revision r5.

**Files.**
- `supabase/migrations/711_customer_fee_web_shop_card.sql` (new): three prepare functions rewritten
  in place — the inner M647 prepare gains the line, the goods figure it was computed for and the
  config version it was pinned against; the M651 caller passes them through; the public wrapper takes
  them from the application. The superseded overloads are dropped, asserted over `pg_proc`.
- `docs/ops/711-customer-fee-web-shop-card-rollback.sql` (new): restores the M647/M651 definitions
  exactly as they stand at `6f9e948ac`. **It must run before M651's own rollback**, which grants
  EXECUTE on the seven-argument prepare pair this migration drops.
- `lib/shop/web-bank-card.ts`: reads the order total, asks `resolveCustomerFeeForPayment` for the
  line, and passes it with that total and the config version into prepare. No split figure changed.
- `lib/__tests__/customer-fee-web-shop-card-711.pg.test.ts` (new, 10 tests) and
  `lib/shop/__tests__/customer-fee-web-shop-card.test.ts` (new, 6 tests).
- `.github/workflows/ci.yml`: a full-replay PostgreSQL job for the new suite, a counted gate for the
  handler suite, and M711's rollback added ahead of M651's in the five jobs that roll that slice back.

**What it affects.** Only the managed web-shop card path. The database stores one computed total in
three places — the card attempt, the M644 provider binding and `payments.amount` — because
`web_tender_payment_guard_640` refuses a payment INSERT whose amount is not the claimed attempt's,
and bind, dispatch, context and the terminal observation each compare the same figure. Waaiio's own
fee still answers to the sale alone, so the provider split arrangement is untouched. A taxable order
carries no line and keeps today's figures. The legacy (v0) fee policy can never carry one.

**What could break.** Any later in-place rewrite of these three functions must roll back after M711,
not before, or M651's rollback will fail on a missing function — that is why the five jobs above
changed. A line is accepted only when the goods figure the application passed is the order total the
database reads and the config version matches the one the payment pins; anything else stores the sale
alone, which is a silent refusal by design (fail closed) and is reported by the application's own
failure path, not by the database.

**Still required before any country opens:** the pre-enablement gate PR (G1/G1b/G2/G3), including the
split distribution at `lib/shop/web-bank-card.ts:210-211`, which this change deliberately leaves alone.
