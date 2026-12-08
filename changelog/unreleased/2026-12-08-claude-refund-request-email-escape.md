## 2026-12-08 — Escape user text in the refund request email

**What changed:** The "New Refund Request" email to the shop owner (`lib/bot/handlers/refund-request.ts`) now HTML-escapes the customer's name, the amount text and the reason with `esc()` from `lib/email/templates.ts`, so they appear exactly as typed, as plain text. The wording is the same. New rendered test: `lib/bot/__tests__/refund-request-email-escape.test.ts`.

**What it affects:** Only that one email. The dashboard notification, the customer's WhatsApp messages and the merchant alert are unchanged.

**What could break:** Nothing expected. A name or reason containing `&`, `<`, `>` or quotes now shows those characters as typed instead of being read as HTML.
