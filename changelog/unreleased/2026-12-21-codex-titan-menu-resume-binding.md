## 2026-12-21 — Titan account menu navigation

- Restore the My Account menu when a customer leaves the private account-number interaction by binding its already-verified merchant before the normal guarded flow resumes (`lib/bot/bot.service.ts`). Regression coverage checks Back, Cancel, invalid drafts, ordinary exit and stale or unauthorized replies. The existing session, sender authorization and private-draft guards remain in effect.
