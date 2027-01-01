## 2026-12-31 — Emoji-style `_v2` WhatsApp template definitions (inert)

**What changed:** This adds `lib/channels/template-v2-definitions.ts`, which holds emoji-style `_v2` bodies for the 17 customer-facing Meta templates from the message-style audit (category B). It also adds `chooseTemplateVersion()`, which returns the v2 name only when that WhatsApp account's inventory shows the v2 APPROVED in the same language, and the v1 name otherwise.

Each v2 keeps its v1's language, category, header, footer, buttons, placeholders and words; only the body layout changes. Footers are copied unchanged and the order-status sentence is kept in full, because those Owner questions are still open.

**Files:** `lib/channels/template-v2-definitions.ts` and `lib/__tests__/template-v2-definitions.test.ts`.

**What it affects:** nothing at runtime. No app, provisioning or script file imports the module, and no provisioning list contains a v2 name, so nothing is submitted to Meta on connect. Both points are enforced by tests. Each template is wired to `chooseTemplateVersion()` in its own later PR, after Meta approves its v2 on a separate Owner approval.

**What could break:** nothing today. When a template is wired later, any matcher that checks the exact approved body must accept the v2 body as well, for example `titan-dva/ready-notice.ts` `matchesTemplate`.
