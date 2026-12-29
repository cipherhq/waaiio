## 2026-12-29 — Agent link refusal wording (Owner choice)

- **What changed:** an admin who tries to link a shop to a different agent now sees "This shop was already linked to another agent. A shop can’t change agent." The old message was "This shop already belongs to another agent. A shop can’t change agent." The Owner chose "use the already linked wording". Files: `lib/agents/admin.ts` (the `shop_has_agent` message) and `lib/__tests__/agent-pay-admin-routes.test.ts`.
- **What it affects:** only the text of the 409 the admin agent link route returns. The code (`shop_has_agent`), the status and the database refusal (M716) are unchanged, so there is no migration.
- **What could break:** nothing else shows this text.
