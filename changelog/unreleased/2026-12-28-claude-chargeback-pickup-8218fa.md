## 2026-12-28 — Provider refunds and chargebacks on sales Waaiio holds are picked up automatically, with an admin screen to resolve them

**What changed**
- When Stripe (`charge.refunded`, `charge.dispute.created`) or Paystack (`refund.processed`, `charge.dispute.create`) reports a refund or chargeback on a sale Waaiio holds, the webhook now records it through the existing report function (M572/M609). The shop's part is held back from its payout until staff resolve it. A sale paid through the shop's own connected provider is not held: the report function answers "not held" and nothing is written, so both custody routes work as before.
- Top-up refunds and disputes keep their own path, and it still runs first. Paystack refunds and disputes are now de-duplicated on their own key (`paystack-<event>-<id>`) instead of the sale's reference. The Paystack top-up refund code moved, unchanged, into a helper the new route calls.
- One email goes to dispute@waaiio.com when an event is first held, or when one needs manual handling. A redelivered event sends nothing. The address is a single constant (`DISPUTE_ALERT_ADDRESS`).
- Dispute outcomes (`charge.dispute.closed`, `charge.dispute.resolve`) are logged only.
- New admin page **Money › Provider refunds & disputes** (full admins only). It lists events (Open by default), flags a possible double (F13), and offers **Record refund** (only once staff confirm the provider took the money) and **Close — not a refund**. Each action needs a fresh step-up, which the database consumes. Taxed sales can only be closed here.
- While an event is open on a payment, a new refund on it is refused (merchant, admin and the refund preview), and approving a waiting refund on it is refused. Decline still works. New wording: "The refund could not be checked right now. Please try again." appears when that check cannot run.

**Files**
- `lib/payments/outside-refund-pickup.ts`, `lib/payments/outside-refund-guard.ts`, `lib/payments/outside-refund-admin.ts` (new)
- `app/api/payments/stripe-webhook/route.ts`, `app/api/payments/webhook/route.ts`
- `app/api/admin/outside-refunds/route.ts`, `app/api/admin/outside-refunds/[id]/record/route.ts`, `app/api/admin/outside-refunds/[id]/close/route.ts` (new)
- `app/api/admin/refunds/[id]/decide/route.ts`, `app/api/payments/refund/preview/route.ts`, `lib/payments/refund-handler.ts`, `components/dashboard/RefundModal.tsx`
- `lib/payments/stripe.ts` (`stripeReadList`), `lib/payments/refund-approval-notify.ts` (`DISPUTE_ALERT_ADDRESS`)
- `admin/src/pages/ProviderRefunds.tsx` (new), `admin/src/routes.tsx`, `admin/src/lib/navMap.ts`, `admin/src/lib/permissions.ts`
- Tests: `lib/payments/__tests__/outside-refund-pickup.test.ts`, `lib/__tests__/chargeback-pickup-webhooks.test.ts`, `lib/__tests__/outside-refunds-admin-routes.test.ts`, `admin/src/__tests__/provider-refunds-admin.test.tsx` (new); `lib/__tests__/outside-refunds.pg.test.ts` (+5 real-PostgreSQL cases, CI count 12 → 17); handler, preview, modal and nav tests updated
- No migration.

**Affects**
- Stripe and Paystack webhooks for refund and dispute events, payouts of shops with an open event, the shop's own refund and its preview, waiting-refund approval, the admin menu (one more Money page).

**What could break**
- Every refund now reads `outside_refund_events` first, and a failed read refuses the refund. A test fake that cannot answer that table refuses refunds too: add the table, returning no rows.
- A provider event Waaiio cannot match to a sale is logged and acknowledged, not retried. A temporary database or Stripe read error answers 500, so the provider sends the event again.
- Before go-live: provider dashboard webhook subscriptions for the new events, and Sentry alert rules on the `payment_webhook` `*.outside_refund_*` failures (deploy steps S8).
