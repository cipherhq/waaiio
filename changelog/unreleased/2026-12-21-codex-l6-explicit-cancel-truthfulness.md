## 2026-12-21 — Confirm explicit WhatsApp order cancellation before ending checkout

- Verify the current order and private customer session, respect existing payment holds, and acknowledge cancellation only after the existing order cancellation authority succeeds.
- Reuse the same outcome handling for the order cancellation button, payment-step cancellation and saved-card cancellation. Keep the checkout available on uncertain or refused cancellation and avoid issuing another payment prompt in that turn.
- Preserve established payment, settlement, stock and cancellation automation operations. Existing payment-link warnings are shown when earlier link exposure is possible.
- Tests cover all three entry points, ownership and session changes, existing payment-review authority, malformed or refused cancellation, link warnings, and existing checkout regressions.
