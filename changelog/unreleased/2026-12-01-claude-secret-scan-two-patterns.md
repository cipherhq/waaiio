## 2026-12-01 — The secret scan no longer stops on fingerprints and short sample keys, and knows more Stripe keys

- **What:** the secret scan has 23 patterns instead of 20. Two are more exact: a Twilio account ID is matched when it stands alone, in any letter case (a longer hexadecimal text, a fingerprint, is not one), and a payment test key from 20 characters after its prefix, underscores included. Three are new: Stripe restricted live keys (`rk_live`), restricted test keys (`rk_test`, from 20 characters) and organisation keys (`sk_org`, from 20 characters). Owner approved, 2026-12-01.
- **Unchanged:** `sk_live` keys, every other pattern, the exemptions, and how the scan reads a change.
- **Files:** `.husky/pre-commit`, `lib/__tests__/secret-scan-hook.test.ts`, `lib/__tests__/secret-scanner-migration-json.test.ts`.
- **What could break:** of the last 200 changes on main, 12 would be reported instead of 44. Every line that is no longer reported holds only a fingerprint or a short sample key. The new patterns report nothing in the tree or in those changes.
