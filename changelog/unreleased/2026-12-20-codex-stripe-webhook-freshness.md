## 2026-12-20 — Stripe webhook signature validation

- Reuse a shared delivery-signature verifier across Stripe payment and transfer handlers, preserving each handler's configured secret and payment processing behavior.
- Verify signed delivery freshness and preserve valid provider retries with focused route regression tests.
