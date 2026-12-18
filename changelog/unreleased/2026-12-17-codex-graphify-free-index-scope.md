## 2026-12-17 — Reduce hosted Graphify test indexing (#1421)

- Add an explicit 779-file test-only ignore list to help the hosted graph fit its free node limit.
- Retain production source, migrations, SQL, current key tests, and normal CI execution.
- Confirm the actual published graph revision and size after merging; the estimated reduction is not the hosted count.
