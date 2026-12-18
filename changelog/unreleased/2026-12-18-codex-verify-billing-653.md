## 2026-12-18 — Waaiio Verify dedicated reply billing (#1383)

- Exempts authorized Verify service replies from ordinary messaging allowance, credit and customer daily limits while preserving existing financial and messaging safeguards.
- Requires a business-scoped service attempt and a current enabled Verify rollout for admission, with no change to the default-off feature state.
- Adds a service-only read-only rollout readiness hint for the Verify routing integration.
- Fences final provider dispatch with the rollout state and compensates the exact unused attempt when dispatch authorization cannot be confirmed.
