## 2026-11-29 — Paid WhatsApp merchant alerts, slice 2: merchant screens, notices and one switch for everyone (#1193 r5, Q18)

**What changed:**
- **Settings → WhatsApp alerts** (new `components/dashboard/WhatsAppAlertsCard.tsx`, used by `app/dashboard/settings/tabs/FeaturesTab.tsx`): replaces the old free switch and "Free tier: 50/month" copy. Shows the exact live price (W14, W1), the not-charged note while billing is off (W15) and the agreement tick (W2). The switch only works after the tick, and a double click sends one request. Once on, it shows W18 and this month's alerts, the amount charged, the balance and a Top up link (W9/F13). It also has the price-rise confirm banner (W16), the price-drop note (W17), the confirm banner for merchants who had the old WhatsApp setting on (W12), STOP status (W10), the confirmation link for a typed number, and "not available" (W13). Settings no longer writes `whatsapp_config.notify_whatsapp_*` from the browser.
- **Team recipients** (`components/dashboard/MerchantNotificationRecipients.tsx`): adding a staff WhatsApp number needs the W2b tick at the exact price, a number that replied STOP shows W10, and the owner's own number is managed in the card above. `RECIPIENT_FIELDS` adds `stopped_at`, `is_owner`.
- **Settings → Notifications** (`NotificationsTab.tsx`, `lib/bot/flows/shared/notifications.ts`): new "Subscriptions and Memberships" switch (F11).
- **One-time notices** (new `lib/merchant-notifications/alert-notices.ts`): a dashboard alert and an email, once per episode, for each of these:
  - balance ran out (W4)
  - spending limit reached (W4b)
  - number now a bot number (W11)
  - price rise (W16)
  - old WhatsApp setting needs confirming (W12, on the first owner alert)

  Raised from `lib/merchant-notifications/delivery.ts` and `lib/bot/flows/shared/notify-owner.ts`. Simultaneous refusals create one notice (deterministic `alerts.id`).
- **Owner welcome** (`lib/bot/merchant-alert-optin.ts`): the owner confirming their own number through the link gets W3; staff replies unchanged.
- **Low balance** (`lib/messaging/low-balance-alerts.ts`): with WhatsApp alerts on, the warning says alerts use this balance (W5) and the estimate uses the utility rate (F21).
- **M563** (`supabase/migrations/563_merchant_alerts_pause_all.sql`, Q18 = A): switching WhatsApp alerts off now stops every number of the business (owner and staff), keeps them listed with their agreements, and the owner's own tick switches them back on (a business with staff numbers only uses "Turn WhatsApp alerts back on for your team", route action `resume`). New `merchant_alert_settings` table; `svc_merchant_alerts_off`, `svc_record_merchant_alert_agreement` and `svc_fence_merchant_alert` re-stated in full. Registry: `docs/MIGRATION_REGISTRY.md`.
- **Agreement route** (`app/api/settings/whatsapp-alerts/route.ts`): GET also returns pause state, price change, this month's stats (charged total paged past the 1,000-row API limit), the number of active WhatsApp numbers, the old-setting banner state and the proven sign-in phone; POST adds `resume`.
- **Tests:**
  - `app/dashboard/settings/tabs/__tests__/whatsapp-alerts-cost-notice.test.tsx` (rendered UI)
  - `lib/__tests__/merchant-alert-notices-1193.test.ts`
  - `lib/__tests__/merchant-alerts-563-db.test.ts` (real PostgreSQL, new CI step in Migration shard B)
  - updated: `merchant-alerts-562-db.test.ts`, `merchant-notifications-811.test.tsx`, `alert-number-validation.test.ts`

**What it affects:** Settings (Features and Notifications tabs), team recipients, the success step's recipients panel, owner alert delivery notices, the owner link-confirmation reply and low-balance warnings. No payment, fee, payout, refund or settlement change; `authorize_message_send` unchanged.

**What could break:**
- Switching WhatsApp alerts off now pauses staff numbers too (Q18).
- A staff WhatsApp number cannot be added without the tick.
- The old `notify_whatsapp_*` columns are no longer written by Settings.
- M563 must be applied before this code is deployed.
- Slice 1 and slice 2 must be released together.
