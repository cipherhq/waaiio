## 2026-12-21 — Ordinary refund recovery reliability

- Keep refund recovery attempts scoped to their existing merchant, payment, provider and original replay window. Preserve the original provider idempotency key while recording the current attempt's result safely and retaining existing payout, approval, fee and reconciliation authority.
- Verify recovered Stripe and PayPal payment references before sending and preserve uncertain results for reconciliation. Extend the existing real PostgreSQL and adapter tests for concurrency, expiry, result identity and legacy compatibility.
