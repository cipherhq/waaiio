## 2026-12-19 — Fix Verify QR export links on staging

- Verify printer CSV exports generated on the explicitly identified staging deployment now use the staging merchant verification URL. Production URLs retain their permanent canonical hostname.
- Files: `lib/genuine/links.ts`, `lib/__tests__/verify-merchant-links.test.ts`, `lib/genuine/__tests__/worker.test.ts`.
- Affects QR exports generated after the correction. Existing exports retain their original bytes. An incorrect staging deployment identity would continue generating production-host links. Tests cover the trusted staging identity, production and unset environment, conflicting identities, alternate configured origins and exact CSV content.
