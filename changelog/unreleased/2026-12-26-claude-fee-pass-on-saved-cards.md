## 2026-12-26 — A saved-card payment carries the passed-on payment fee (6d)

Switched off everywhere, as the whole feature is: no country is open, so nothing about any
existing payment changes until an Owner opens one.

**What changed**

`lib/payments/charge-saved.ts` asks the shared writer (`lib/payments/customerFeeWriter.ts`,
unchanged) for the line on the pinned (v1) path, charges the customer the sale plus the line, and
stores that same total in `payments.amount` with the line in `customer_fee_amount` and in the pinned
`fee_basis`. Waaiio's own fee still answers to the sale alone.

On the routes an opened country would actually use, where Waaiio holds the whole charge and pays the
merchant afterwards, the merchant keeps what it always kept and the line lands with Waaiio. On a
merchant-subaccount route it did **not**, until the pre-enablement gate PR that follows this one
corrected the split figure; that route is closed in every country, so no payment was ever divided
that way (G1).

Two things this path does differently from the payment-link route, deliberately:

- **No re-check, because there is no window.** It hands the writer the settings version it has
  already read for the fee policy, so the line and the pinned policy are the same settings by
  construction. The payment-link route cannot do that, which is why that route carries a
  version-moved guard and this one does not.
- **A Waaiio Delivery order asks for no line at all** (F6): its total already carries the delivery
  and Waaiio's own fee is on the goods only, so a line on top would charge the delivery twice.

**What it affects**

Only the customer-initiated saved-card charge. Automatic charges do not come through here at all:
recurring retries run through `lib/payments/paystack-recurring.ts` from
`app/api/cron/retry-failed-charges/route.ts`, which imports only the split resolvers from this
module — so F27's exclusion of automatic payments holds by construction, not by a flag.

**What could break, and what would catch it**

The risk is the two amounts disagreeing: the provider asked for one figure while the row stores
another. Completion refuses a payment whose provider amount does not match the stored one
(`lib/payments/webhook-handler.ts:104-108`), so a disagreement strands a customer's payment rather
than quietly taking the wrong money. `lib/payments/__tests__/customer-fee-saved-card.test.ts`
(9 tests, 0 skipped, its own CI gate) runs the real `chargeSavedCard` against the fixture the
own-account saved-card suite already uses. Five mutations were measured to fail it: storing the sale
while charging the total; charging the sale while storing the total; dropping the line from the
pinned basis while keeping the money right; letting a delivery order take a line; and pinning the
line to a different settings version than the fee policy.

**Also in this PR**

`lib/__tests__/acc-198-promo-routing-db.test.ts`: the activation-race case's title still said the
loser "gets keyword_conflict" after that case was widened to accept either correct refusal. Title
only — no assertion, fixture or behaviour touched.
