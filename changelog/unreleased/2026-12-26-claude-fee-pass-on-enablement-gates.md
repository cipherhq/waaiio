## 2026-12-26 — The passed-on payment fee stays with Waaiio on every split route (pre-enablement gates G1, G1b, G2, G3)

Still switched off everywhere: no country is open, so every figure below is unchanged for every
payment taken today. These are the gates the lane recorded as hard blockers before any country is
opened, cleared in one PR.

**What changed**

- `lib/payments/charge-saved.ts` — a merchant-subaccount split took `transaction_charge` = Waaiio's
  fee on the sale, so the subaccount received the remainder of the **charge**, line included. It now
  takes the fee and the line, and the subaccount keeps the sale net of the fee, exactly as before any
  line existed (G1). The own-account (BYO) shape already subtracted the fee from the sale rather than
  the charge, so it needed no change; it now says so, and a test guards it against the plausible
  wrong fix.
- `lib/payments/charge-saved.ts` — a retry of the same reference compared the stored amount with the
  caller's sale figure. On a charge that carried a line those differ, and the retry refused with
  "Amount mismatch" instead of reconciling. It now compares against the row's own two figures, the
  sale plus the line it stored (G2). It refused rather than charged, so nothing was ever mischarged.
- `lib/shop/web-bank-card.ts` — the same leak on the managed web-shop card path, on **both** Paystack
  shapes and on Stripe's application fee: the merchant keeps the sale net of the fee on every one,
  and Waaiio keeps its fee and the line (G1b). The sale comes from the order total the status payload
  carries, which prepare verified before it would accept a line, so with no line every figure is
  arithmetically what it was. The Stripe route was not in the recorded gate; it is the same defect in
  the same function and would have made the gate false, so it is fixed and asserted here.
- `changelog/unreleased/2026-12-26-claude-fee-pass-on-saved-cards.md` — the 6d fragment said the line
  "lands with Waaiio" without qualification. True for the routes an opened country uses, not for the
  subaccount routes above. Scoped (G3).
- Tests — `lib/shop/web-bank-card.test.ts` and
  `lib/payments/__tests__/customer-fee-saved-card.test.ts` gain provider-call-level cases: the figure
  in the outgoing provider request on each split shape, with and without a line. A branch in the
  saved-card suite that only ran when a subaccount was present asserted nothing, because that
  fixture's route never has one, and its comment read `transaction_charge` backwards; it is now the
  no-split control it actually was, and the split shapes are asserted on real subaccount routes.

**What it affects**

Only how a charge that carries a passed-on payment fee is divided between Waaiio and the merchant.
No country has the feature on, and no opened country routes through a subaccount split, so no live
payment changes. Waaiio's own fee, the amount the customer is charged, and every stored figure are
untouched.

**What could break**

A wrong figure here would divide money wrongly the moment a country opened, which is why every case
is asserted at the provider call rather than at the stored row. Of the three merchant-subaccount call
sites in `charge-saved.ts`, only the pinned (v1) one can carry a line today: the v0 fallback never
sets one, and a shop that charges tax is refused a line by the writer. The other two carry the same
term defensively, and no test can distinguish them while that holds.
