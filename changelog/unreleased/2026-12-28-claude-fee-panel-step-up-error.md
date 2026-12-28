## 2026-12-28 — Payment fee admin screen: review follow-ups and "any full admin signs"

**What changed**
- On the admin "Payment fee by country" screen, if the security check (step-up) cannot start, the error now shows on the panel. Before, it was dropped and Save looked as if it did nothing. Nothing is saved in that case, as before. Follows a review comment on #1630, which merged before the fix was pushed.
- Wording, per the Owner's decision of 2026-12-28 ("Any full admin"): the panel now says a full admin signs a reading in their own name and the screen records who and when, in place of "Only the Owner signs a reading" and "signed off by the Owner". The signer rule itself is unchanged.
- Accessibility: Edit buttons are named by country, the empty header cell is labelled, focus moves into the editor when it opens, the emergency-stop reason is asked in the panel instead of a browser prompt, and the price heading no longer puts the percentage under "minor units".
- CI now checks the settings route, signer and panel suites by exact count with no skips.
- `customerFeeSettings.ts`: `ISO_DATE` is declared before it is used (no behaviour change).

**Files**
- `admin/src/components/CustomerFeeCountriesPanel.tsx`
- `admin/src/__tests__/customer-fee-countries-panel.test.tsx` (new cases)
- `lib/payments/customerFeeSettings.ts`
- `.github/workflows/ci.yml` (three guard steps)

**Affects**
- Admin staff only, on that screen.

**What could break**
- A test or tool that looks for an Edit button named just "Edit" on this panel now finds "Edit <country>".
- The emergency stop now needs the reason typed into the panel; a script that answered the browser prompt no longer applies.
