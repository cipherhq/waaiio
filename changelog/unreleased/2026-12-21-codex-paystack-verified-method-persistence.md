## 2026-12-21 — Preserve verified Paystack payment methods

- Retain the actual verified Paystack payment channel on ordinary payments, including online shop transfers and callbacks that arrive before a webhook.
- Preserve existing recorded methods, financial routing, settlement, and order confirmation. Missing method evidence stays unknown.
- Regression coverage includes both callback orders, metadata-only failure recovery, concurrent verification, and existing merchant payment routes.
