## 2026-12-28 — Payment fee admin screen: say so when the security check cannot start

**What changed**
- On the admin "Payment fee by country" screen, if the security check (step-up) cannot start, the error now shows on the panel. Before, it was dropped and Save looked as if it did nothing. Nothing is saved in that case, as before. Follows a review comment on #1630, which merged before the fix was pushed.

**Files**
- `admin/src/components/CustomerFeeCountriesPanel.tsx`
- `admin/src/__tests__/customer-fee-countries-panel.test.tsx` (new case)

**Affects**
- Admin staff only, on that screen.

**What could break**
- Nothing expected: errors after the code is entered are still shown in the code dialog, and save errors as before.
