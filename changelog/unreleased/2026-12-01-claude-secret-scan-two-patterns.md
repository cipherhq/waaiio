## 2026-12-01 — The secret scan no longer stops on fingerprints and short sample keys

- **What:** two of the 20 patterns of the secret scan are more exact. A Twilio account ID is matched when it stands alone, in any letter case; a longer hexadecimal text (a fingerprint) is not one. A payment test key is matched from 20 characters after its prefix, underscores and restricted (`rk`) test keys included. Owner approved, 2026-12-01.
- **Unchanged:** live keys, every other pattern, the exemptions, and how the scan reads a change.
- **Files:** `.husky/pre-commit`, `lib/__tests__/secret-scan-hook.test.ts`, `lib/__tests__/secret-scanner-migration-json.test.ts`.
- **What could break:** of the last 200 changes on main, 12 would be reported instead of 44. Every line that is no longer reported holds only a fingerprint or a short sample key.
