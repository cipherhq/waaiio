## 2026-11-29 — Clear page when a payment link does not open

- **What changed (`app/payment-success/page.tsx`):** `/payment-success?error=link-expired` now says "This payment link is no longer available" with "If you've already paid, please don't pay again. Check your WhatsApp chat, or ask there for help or a new link." (Owner-approved wording, 2026-11-29). It has no tick, no WhatsApp link, and its title no longer says the payment succeeded.
- A return that carries a reference is always handled as a payment return, even if `error` is also present.
- **Not changed:** every other visit to the page, the white-label footer rule, confirmation on return, webhooks. No migration.
- **Tests:** `lib/__tests__/payment-link-unavailable-page.test.tsx`.
- **What could break:** nothing known.
