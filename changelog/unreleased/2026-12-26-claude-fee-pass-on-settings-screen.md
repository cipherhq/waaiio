## 2026-12-26 — Pass-on payment fee: the Settings section and the dashboard notice

Slice 4 of the Owner-approved "pass the payment fee on to its customer" feature. The shop-facing
screen for the switch M706 created, and the dashboard notice that offers to turn it on. Still off in
every country, so nothing a shop or customer sees changes.

**What changed**

- `components/dashboard/settings/CustomerFeeSettings.tsx` (new): Settings → Payments → "Payment
  fee". The state in the approved words, the help text, the worked example at this shop's own plan
  rate, the reason it cannot be turned on, the statement to tick, and one switch. Every figure comes
  from the server; the screen works nothing out.
- `components/dashboard/CustomerFeeNotice.tsx` (new): the "payment fee is off" notice at the top of
  the dashboard, with "Turn it on" and "Not now". Never shown to staff viewing a shop.
- `app/api/businesses/[id]/customer-fee/route.ts`: the answer now carries the currency and the
  number of minor units per major, and the own-account warning.
- `lib/payments/customerFeeShop.ts`: the approved words for the switch, the help text, the two state
  sentences, the paused sentence, the own-account warning and the notice.
- `app/dashboard/settings/page.tsx`, `app/dashboard/page.tsx`: the two components placed, and a
  third part name so the notice's button can open the section already unfolded.
- `lib/__tests__/customer-fee-settings-screen.test.tsx` (new): both components rendered for real.
- `lib/__tests__/dashboard-card-labels-899.test.tsx`,
  `lib/__tests__/dashboard-no-deletion-banner-887.test.tsx`: `useDashboard` added to each suite's
  DashboardProvider mock.

**What could break, and what was done about it**

- **Twelve existing overview tests, and they did break.** Putting the notice on the dashboard made
  the page read the dashboard context, and two long-standing suites mock that provider without
  exporting it, so the page threw and rendered empty: eleven failures in the card-labels suite and
  one in the no-deletion-banner suite. Review on PR #1591 found it and attributed it precisely. The
  export is added to both mocks, the way an earlier merged change fixed the same gap
  (`business-metadata-tab-saves.test.tsx:41`). The property to hold: adding a component to the
  overview must leave every existing overview suite still rendering the page.
- **A dismissal that never saved.** "Not now" was written by hand as a PUT with no shop id, to a
  route that exports only POST and takes the shop id from the body, and the failure was swallowed —
  so the notice came back forever, on every device, and the metadata key added for it was
  unreachable. It now goes through `saveBusinessMetadata()`, the repository's own helper, written
  for exactly this. The test was rewritten to assert what the route accepts rather than what this
  component sends: the first version mirrored the caller against a stub that accepts anything, so it
  passed while the feature was broken. Both raised by review on PR #1591.
- **A section shown in a country that was never open.** A settings read that failed returned
  "we could not check this just now" with the section visible, where F4 says a closed country sees
  nothing at all — and with no country open anywhere, that path was every shop's. A read that
  leaves the country's state unknown now shows nothing. Proved as behaviour by a reviewer's render
  probe, not by reading.
- **Two tests that could not fail.** Both asserted that something was absent without first waiting
  for the answer to arrive, so they passed during the loading phase whatever the component did;
  deleting the line each was meant to test left them green. Every absence assertion now waits for
  the load and names what must not be there. Each test in this slice was then run against the
  unfixed code and seen to fail first: seven mutations, seven failures, and the suite green when
  each was restored.
- **Two contradictory sentences about the same money.** A shop with the fee on that then turns tax
  on would have seen "On. Your customers pay the fee." beside the tax refusal. The approved paused
  sentence is implemented instead. Unreachable today; implemented rather than left.
- **A screen reader meeting a dead control.** The disabled switch now points at its own refusal
  reason, the section takes focus when the notice sends the owner to it rather than only scrolling,
  and "Not now" moves focus to the page's main landmark instead of dropping it.

**Known deviations, recorded rather than hidden**

- The approved ledger names `customer-fee-notice.test.tsx` and `customer-fee-settings-route.test.ts`
  where this slice has `customer-fee-settings-screen.test.tsx` and `customer-fee-shop-route.test.ts`.
  The coverage is equivalent; only the file names differ.
- "We could not check this just now. Please try again.", shown when the fetch itself fails, is not
  approved wording. It is recorded for the Owner rather than replaced with another invented line.
