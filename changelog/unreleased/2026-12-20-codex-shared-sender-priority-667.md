## 2026-12-20 — Preferred shared WhatsApp number for new allocations (#1476)

- M667 adds operator-controlled shared routing priority (default 100), retaining existing merchant assignments. New first assignments and authorized leave-to-shared use the eligible active Meta sender for the merchant's country, then priority, then the stable channel ID. Ghana retains its existing country-first Nigerian fallback. The migration makes no sender configuration or assignment changes.
- Existing shared senders keep priority 100. After compatible schema and application releases, a separately authorized operation may configure the verified new Nigerian sender at priority 0. Until then the existing sender remains the default. [Activation and rollback procedure](docs/ops/667-shared-sender-priority.md).
- Evidence: exact M667 function and grant guards, full PostgreSQL replay and 16 migration tests, plus ordinary M507/M508 and own-number lifecycle regressions.
