## 2026-12-26 — The Payment fee section and its dashboard notice

Fourth slice of the approved pass-on payment fee build (F1, F2, F3, F4, F7, F56, S30). It is the
screen for the switch M706 added, and it reaches nobody for the same reason: no country carries an
"allowed" reading, so the server answers "not available" and the section renders nothing at all.

**What changed**

- `components/dashboard/settings/CustomerFeeSettings.tsx` — new. Settings → Payments → "Payment
  fee": what the switch is doing now, the help text, a worked example at this shop's own plan
  rate, the statement to tick, and one button each way. A closed country renders nothing; any
  other refusal shows its reason and leaves turning it off available.
- `components/dashboard/CustomerFeeNotice.tsx` — new. The small notice at the top of the dashboard
  home. "Turn it on" opens the section and switches nothing by itself; "Not now" closes it for
  good on every device, and for now if that cannot be saved.
- `app/dashboard/settings/page.tsx`, `app/dashboard/page.tsx` — each renders its new component.
- `lib/payments/customerFeeShop.ts` — the rest of the approved shop wording (switch label, help
  text, the two state lines, the own-account warning, the save-failure line, the notice) now lives
  beside the statement and the lock text.
- `app/api/businesses/[id]/customer-fee/route.ts` — the GET answer now carries the example's
  currency and its minor-unit factor, and the own-account warning where it applies.
- `lib/__tests__/customer-fee-settings-screen.test.tsx` — new, 15 tests.
- `lib/__tests__/customer-fee-shop-route.test.ts` — three more handler tests, for the units the
  answer carries and the own-account warning (13 in all on this branch).

**What it affects**

Two dashboard pages gain one component each. Neither can appear until a country is opened, which
needs a signed reading the Owner has not given for anywhere. No payment path is touched.

**What could break, and what was done about it**

- **A figure read in the wrong units.** The example is in the smallest unit and the screen shows
  major units. Rather than let the browser decide the factor, the server sends it with the
  figures, and a test renders the same example in a currency with one unit per major to prove the
  screen follows what it is told rather than assuming a hundredth.
- **Words nobody approved.** Every line the shop sees is a constant in `customerFeeShop.ts`, and
  the tests assert against those constants, so a reworded screen fails rather than ships.
- **A save that did not happen.** A failed turn-on leaves the switch showing off and says the
  approved sentence; a failed "Not now" closes the notice for this visit only.
- **Staff seeing an owner's decision.** The notice asks the server nothing and renders nothing
  while staff are viewing the shop, which a test checks by counting the fetches.
