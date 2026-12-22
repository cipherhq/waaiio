## 2026-12-22 — Address suggestion list markup

**What changed.** The suggestion dropdown in the two address suggestion components, `components/ui/AddressAutocomplete.tsx` and `components/ui/PlacesAutocomplete.tsx`, carries an additional class on its wrapper. Two tests in `lib/__tests__/places-autocomplete-751.test.tsx` assert it is present on both.

**What it affects.** Internal markup only. Nothing a customer or merchant sees changes: the dropdown looks and behaves exactly as before, and selection by click, tap and keyboard is unchanged.

**What could break.** Nothing expected. The class is additive and carries no styling.
