## 2026-12-31 — Message style tidy-up after review

**What changed:** This PR has two small reviewer follow-ups from #1749 and #1750.

- The platform-number copies of "Something went wrong on our end. Send *Hi* to start over." in `lib/bot/bot.service.ts` (7 places, sent with `sendPlatformText`) now use the same approved style as the `sendText` copies: `⚠️ Something went wrong on our end.` with `👉 Send *Hi* to start over.` on its own line. The words are unchanged.
- The inert `_v2` template guard test (`lib/__tests__/template-v2-definitions.test.ts`) now scans every top-level folder and root file, including `admin/`, `hooks/`, `shared/` and `middleware.ts`. It also covers `.jsx`, `.cjs`, `.mts` and `.cts` files, and its word check also strips flag (regional-indicator) emoji.

**Files:** `lib/bot/bot.service.ts`, `lib/__tests__/template-v2-definitions.test.ts`, and the mirrored string in `lib/bot/__tests__/session-resilience.test.ts`.

**What could break:** any code or test that matches the old plain wording exactly. `git grep` finds no runtime matcher. Nothing else changes.
