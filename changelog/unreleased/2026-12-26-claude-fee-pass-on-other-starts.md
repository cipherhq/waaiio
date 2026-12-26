## 2026-12-26 — Pass-on payment fee: the kinds that are never charged, and one settings version per payment

The two substantive findings both reviewers surfaced on slice 6a (#1599), fixed on the merged code
before the remaining payment starts are wired. Still inert: no country carries an allowed reading.

**What changed**

- `lib/payments/customerFeeWriter.ts`: the kinds that never carry a line are now decided in one
  place, from the payment's own `transaction_category` and a `isRepeat` flag, instead of each
  caller passing a bare `eligibleKind`.
  - **Giving is excluded (F24).** The Owner's answer to Q11 makes a gift opt-in with the default
    **No**: a donor must be asked, once, after choosing the amount, and only a clear yes adds the
    fee. Nothing asks a donor yet — that question is a surface, built in a later slice — so until it
    exists the default answer stands and no gift is charged.
  - **Repeat payments are excluded (F27).** A subscription, recurring giving or an automatic charge
    never carries a line, and the repeat amount stays the goods amount.
  - Both gates refuse before the first query, so an excluded payment costs nothing at all.
- `lib/payments/customerFeeWriter.ts` + `lib/bot/flows/shared/payment.ts`: a caller may now pass the
  versioned settings row it has ALREADY read, and the writer returns the version it used. The
  payment starter compares that against the version it pins its own fee policy to, and drops the
  line (telling staff) if they differ. Before this the two read "the latest effective version" a
  moment apart, so a version becoming effective in between could leave the line pinned against one
  version and the fee basis against another. `customerFeeVersionAgrees` states the rule once and is
  tested: unknown on either side is not agreement, which is the fail-closed direction.
- `lib/__tests__/customer-fee-writer.test.ts`: 26 → 34 cases, and its header no longer points at a
  file that does not exist (a reviewer nit from 6a).
- `.github/workflows/ci.yml`: the writer step's exact count follows, 26 → 34.

**What this also closed**

The giving gate was not only a fairness rule. Of the legacy inserts in the payment starter, the
campaign (giving) one was the single path where the provider could have been asked for the sale
plus a line while the row it wrote stored only the sale — the tax and Waaiio Delivery inserts were
already on kinds the writer refuses. With giving excluded, every legacy insert in that file is on a
path that can no longer produce a line. Inert either way today, because no country is open.

**What could break, and what holds it**

If the category list stops excluding giving, donors are charged a fee nobody asked them about.
Measured: emptying the list fails 2 of the 34 cases; dropping the repeat gate fails 2; ignoring a
caller's settings version fails 2.

Figures in the tests are invented. No country price or plan rate appears.
