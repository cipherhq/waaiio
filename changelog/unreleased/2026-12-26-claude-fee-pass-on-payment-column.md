## 2026-12-26 — Where a passed-on payment fee is stored on the payment (M709)

Slice 5 of "pass the payment fee on to its customer" (approved requirements S1 and S2). Database
only, and inert: no country carries an allowed reading and no shop can be switched on, so nothing
writes either the column or the key, and every check added here is a no-op for every payment that
exists or can be made today.

**What changed**

- `supabase/migrations/709_customer_fee_payment_column.sql`
  - `payments.customer_fee_amount`, `numeric(12,2)`, with a CHECK that it is empty, or above 0 and
    below the amount charged (S1). `payments.amount` is untouched and stays the FULL amount charged,
    so every provider comparison against it still matches.
  - `public.validate_fee_basis()` accepts `customer_fee_amount` as one more optional key, checked as
    a positive number (S2). The column and the key had to ship together: the function refuses every
    unknown key, so a writer could otherwise never pin both.
  - `private.customer_fee_payment_guard()` and its trigger: the figure is set once, when the payment
    is made, and never edited — neither the column nor its fee-basis copy — and at creation the two
    must agree or neither may be there.
- `docs/ops/709-customer-fee-payment-column-rollback.sql` — the reversal, attribute-preserving and
  idempotent, proved exact on a full replay.
- `lib/__tests__/customer-fee-column-db.test.ts` — 24 tests on real PostgreSQL 17 against the
  replayed chain; throws rather than skips when `TEST_DATABASE_URL` is missing. Its own CI step
  asserts 24 passed and 0 skipped.
- `scripts/ci-waaiio-delivery-603/604/605/609.sh` and
  `scripts/ci-verify-m598-fair-use-reply-limits.sh` — M709 reapplied last in each redo, and rolled
  back first in the one before-chain that rolls M689 back.

**Why the function is rewritten in place rather than replaced**

M376 created `validate_fee_basis`, M609 replaced it whole, and M689 rewrote it in place to add its
`country` key. Restating the function from any earlier text would silently drop a later key, so M709
uses M689's attribute-preserving, marker-guarded, exactly-once rewrite. Two tests exist for exactly
this: M689's `country` key and M609's `waaiio_delivery_amount` key must both still pass the
allowlist after M709. A whole-function replacement would fail one or the other.

**What could break, and the one thing an operator must know**

The rollbacks must run highest number first. M689's rollback strips its own entry by matching the
exact text it appended; M709 appends its entry directly after that text, so while M709 is applied
M689's strip no longer matches and its rollback stops with "validate_fee_basis still has M689 text
after strip". Measured both ways on a full replay: M709 then M689 returns the function to exactly
the form M609 left it in; M689 then M709 is refused outright. Nothing is silently corrupted either
way — but only one order completes, which is why the before-chain of the one proof that rolls M689
back now rolls M709 back first.

Dropping the column destroys anything stored in it. Nothing can write it yet, so on any database
this rollback can reach every value is empty; the file says how to check before running it anywhere
that is not.

**Next to the corrected M689 rollback doc**

The M689 rollback correction (merged the same day) is comment-only: its executable SQL is
unchanged, so the ordering measured above was re-run against the corrected file and came out the
same. That file now warns that running it at all is unsafe while M690 is applied, because M690 has
no rollback script. The M709 file points at that warning and says plainly that its own ordering rule
says WHEN to run M689's rollback relative to it, not that anyone should run it: M709 reverses on its
own, and reversing M709 never requires reversing M689.

**One test on an already-merged slice had to be re-aimed, and why that is not a weakening**

`lib/__tests__/customer-fee-settings-db.test.ts` (M703) asserted that no function named
`validate_fee_basis` carries the text `customer_fee`. That is a final-state query over the whole
chain, not a query about M703, so M709 — which teaches that function the key, exactly as S2 requires
— turned it red. CI caught it; it was reproduced locally before anything was changed.

The rule the line stood for is unchanged and is now asserted directly: strip M709's two additions
(its allowlist entry and its positive-number check) and nothing about the pass-on fee may be left in
the function. The tax-binder half of the assertion is untouched.

Proved by mutation rather than asserted: with a stray `customer_fee` mention added anywhere else in
the function, the suite fails (1 failed / 23 passed); on the real chain it passes 24/24; and on a
chain built **without** M709 it still passes 24/24, so it is not tied to M709 being applied. The
suite's CI gate still expects 24 passed, 0 skipped, and was not edited.

**Recorded**

- The approved acceptance ledger names `lib/__tests__/customer-fee-column.pg.test.ts`; this slice
  ships `lib/__tests__/customer-fee-column-db.test.ts`. The `-db` suffix is the stricter of the two
  conventions here: it gets its own CI step with an exact count, and it throws rather than skips
  without a database. Same coverage, different name, consistent with slices 2 and 3.
