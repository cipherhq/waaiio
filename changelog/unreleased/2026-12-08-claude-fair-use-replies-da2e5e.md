## 2026-12-08 — Fair-use limit on WhatsApp replies: database, billing check and sender (M598)

**What changed:** Meta now charges for service replies past 1,000 a number a month, so shops on a number Waaiio pays Meta for (shared or Waaiio-hosted) get a number of free replies a month per plan (requirements r4.2, Owner "build approved" 2026-12-08). This PR is the engine; nothing is counted or charged until an admin saves the `reply_fair_use` setting and an extra-reply price.
- **Database (M598, `supabase/migrations/598_fair_use_replies.sql`):**
  - `check_or_authorize_send` counts each `service` reply of a business-scoped attempt with payer NULL: exempt (receipts, "I've paid", refunds, security, bills, delivery updates; paying customers up to 30 a day), included (up to the plan's free replies, or the trial total for a Free shop in trial, plus any admin top-up), or over the limit (priced from credit at the country's extra-reply price, or a lower per-shop price). With no credit, a transaction in progress or a staff reply uses up to the month's grace replies; anything else is refused with `reply_limit_no_credit`. The first month (`soft_until`) only counts.
  - A released reply gives its count back in the month it was counted (`settle_message_cost`).
  - New `authorize_message_send` overload with a price class; the 3-arg form is a wrapper with exactly today's pricing.
  - Admin functions: top-up (at most 600, this month only), per-shop price (same or lower, with an end date), each with step-up and an audit row; Meta pricing record; notice claims.
- **App:**
  - The sender stamps `billing_purpose` and `flow_active` on each attempt (`lib/channels/message-sender.ts`, `lib/channels/attempt-recording.ts`), from a call-site purpose or one session read per inbound message (`lib/messaging/reply-turn.ts`, installed in both webhooks).
  - Purposes set at the receipt, ticket, bill, staff-chat and refund-notice call sites (source allowlist test).
  - A refused reply sends no crash reply; the customer gets one free notice a day: "{Shop} can't reply on WhatsApp right now. Please try again later or contact them directly." (Q6 draft, final words at review).
  - The status webhook stores Meta's `pricing` after settlement (admin view only).
  - Step-up actions `reply_topup`, `reply_rate_set`, `reply_rate_remove`.
- **Tests:** `lib/__tests__/fair-use-replies-598-db.test.ts` (real PostgreSQL, 58, CI catalog-oracle job, plus a rollback proof), `lib/__tests__/fair-use-replies-598-handlers.test.ts` (sender, turn facts, notice, allowlist, webhook). Rollback: `docs/ops/598-fair-use-replies-rollback.sql`.
- **Existing tests updated for the new behaviour (no assertion removed):** `own-number-payer-564-db` strips the later M598 block when comparing with M371, re-runs M598 after re-running M564, and compares a service reply without the M598 stamp (it also requires the stamp when authorized); `step-up-refund-actions` reads the action list from M598; `lane01-outbound-delivery-status` and `refund-request-reject-notify` expect the new `billingPurpose` on the bill and refund-notice sends.

**What it affects:** every business-scoped `service` WhatsApp send (one extra locked row per send, and one session read per inbound message per shop). Marketing, utility, authentication and SMS prices, own-number shops (payer merchant), the M536 daily limit, payments, fees and payouts are unchanged.

**What could break:** a shop over its free replies with no credit stops getting new-chat replies once an admin saves the setting and the soft month ends (by design). A missing or malformed setting never refuses or charges: every reply counts as included and an admin alert is raised. Not in this PR (later PRs): dashboard card and banners, 80%/100% emails, admin views and forms, public pricing wording.
