## 2026-12-14 — Waaiio Delivery PR-6: instant rider payouts, payout float and daily cap (M624), switched off

- **What changed:** Each rider earning (delivered job, cancelled trip, desk correction) now makes exactly one payout (M624). A one-minute cron sends it as one Paystack transfer from the separate rider-payout Paystack account:
  - Every send first checks, under one database lock: the main switch `waaiio_delivery_enabled` (never the rider sign-up switch), desk checks (a new rider's first jobs, the rider's own daily limit, the two-person hold on phone-confirmed jobs, a positive correction), the bank account (none, or a new account in its 48-hour hold), the largest single transfer, the **₦1,000,000 daily cap for all riders together** (Owner 2026-12-14; changeable by the Owner from admin), the float ledger and the live Paystack balance.
  - Past the cap (amounts sent, not fees; Lagos midnight to midnight; a failed or reversed transfer gives its amount back), a payout waits until a second admin releases it with step-up (Owner Q1 = B). The release may go over the cap, is refused to an admin involved in the job or who created or adjusted the earning, and is audited with the amount and the day's running total. Reaching the cap never pauses orders.
  - Fails closed: no key, no balance reading, switch off, float short or cap reached means nothing is sent and the payout waits.
  - Exactly once: one open attempt per payout, a reference per attempt (`rdrpay_<payout>_<n>`), `paid` only on `transfer.success`, an unclear answer is verified by reference and never re-sent blindly; retries after 5 and 30 minutes, then the desk takes over.
  - A reversal credits the float back and sends the payout to a desk check. A negative correction is never clawed back.
  - The float: two admins (record, then a different admin approves) with step-up and the bank reference; each send reserves amount + fee; a failure releases it.
  - Rider messages W-D67, W-D67a and W-D68, each sent once; **MY PAY** on WhatsApp shows the rider's own pay this week and the bank in force (last 4 digits only).
  - New admin page **Rider payouts** (`/waaiio-delivery/payouts`): float, today against the cap, payouts waiting for a person ("Checked, send it" / "Try again" / "Release over the cap", each with step-up, never by an admin involved in the job), top-ups.
  - The Paystack transfer webhook sends events signed with the rider-payout key to the rider handler; merchant payouts are unchanged.
- **Files:**
  - `supabase/migrations/624_waaiio_delivery_rider_payouts.sql`, its catalog delta, `docs/ops/624-waaiio-delivery-rider-payouts-rollback.sql`;
  - `lib/waaiio-delivery/payouts/*`, `lib/waaiio-delivery/riders/whatsapp.ts` (MY PAY);
  - `app/api/cron/waaiio-delivery-payouts/route.ts`, `app/api/admin/waaiio-delivery/payouts/route.ts`, `app/api/webhooks/paystack-transfer/route.ts`, `vercel.json`;
  - `admin/src/pages/WaaiioDeliveryPayouts.tsx` with its route, nav entry and permission;
  - tests, CI step and rollback chains, `docs/MIGRATION_REGISTRY.md`.
- **What it affects:** nothing while `waaiio_delivery_enabled` is false or `PAYSTACK_RIDER_PAYOUT_SECRET_KEY` is unset. The merchant payment custody policy is unchanged.
- **What could break:** a rider earning insert now also inserts a payout row (same transaction); M603/M609/M617 rollbacks must roll back M624 first; M624 restates `private.wd_setting_problem`, so a later migration that restates it must keep the four payout keys.
