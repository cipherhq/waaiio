## 2026-12-03 — Release gate: recover a merchant-before-admin partial deploy, readable failures, read retries

- **What:** after a release deploy stops between the merchant and the admin, a reviewed lock entry `recertified_partial` can now certify "merchant at the failed release's target, admin on the last record". Prepare accepts it only after re-reading the failed gate run, its packet and every production deployment since the last release. It then releases from the older SHA with the full lane and review records required. New module `scripts/release-v3/partial.mjs`; `certifiedBaseline` and `prepare` in `scripts/release-gate-v3.mjs`; lock shape in `scripts/release-v3/admission.mjs`; `acceptPacket` gains an expiry-skip option used only for that evidence.
- **Diagnostics:** phase markers, plus a redacted, bounded report for any non-gate error (`scripts/release-v3/diagnostics.mjs`), replacing the single generic line. If the report itself fails, the gate falls back to that line.
- **Read retries:** GET reads in `vercelClient`/`githubClient` retry network-level exceptions only (3 attempts, 1 s/2 s); HTTP statuses, body parsing, POSTs and the CLI are never retried.
- **Lock:** `scripts/release-v3/lock.json` adds the entry for deploy run 47127766917 (after record run 46894745505).
- **Docs:** `docs/RELEASE_V3_GATE.md` "Recovery", "Read retries", "Diagnostics".
- **Tests:** `scripts/__tests__/release-v3-partial.test.ts`, `scripts/__tests__/release-v3-diagnostics.test.ts`, new end-to-end cases in `scripts/__tests__/release-v3-gate.test.ts`.
- **Could break:** a later release-deploy dispatch makes the entry stale (fails closed; replace the entry). The evidence packet artifact expires about 7 days after its prepare run.
