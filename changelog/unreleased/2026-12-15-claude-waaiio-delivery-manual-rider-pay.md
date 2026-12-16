## 2026-12-15 — Waaiio Delivery: record rider payments made by hand (M631)

**What changed:**
- Owner decision (2026-12-15): riders are mostly paid by hand, by a bank transfer outside Waaiio, and the payment is recorded afterwards. Automatic payouts (M624) stay off. Waaiio sends no money in this change (no Paystack call).
- New admin section on the Waaiio Delivery Riders page: "Rider payments (by bank transfer)", for admin and finance only.
  - Staff pick a rider and see each earning: what it owes (net of corrections), what is already paid (automatic payout or confirmed transfer), what is waiting for confirmation, and what is still unpaid.
  - A payment covers whole ticked earnings, always paid in full: an amount lower than they owe is refused. Owner decision (Q1 = B, 2026-12-15): a higher amount is allowed only with a reason (3 to 300 characters). The extra is stored on its own, with no earning behind it, and the confirmer sees it with the reason ("₦31,500 more than earned. Reason: …"), in the list and in the step-up box; their step-up is bound to that extra amount. A reversal undoes the whole payment, extra included.
  - Staff record the amount, bank reference, date paid and an optional note, with a step-up. The payment shows "Waiting for confirmation" until a different staff member confirms it, also with a step-up. The person who recorded it cannot confirm it. Either person can cancel it with a reason before it is confirmed. Only confirmed payments count as paid.
  - A recorded payment is never changed. A mistake is fixed by recording a reversal, which a different person confirms in the same way.
- Refused: an earning whose automatic payout is sending or has an unknown result, an earning on hold by the desk (M617), a non-naira earning, a bank reference already used, and an earning that changed between recording and confirming.
- Confirming closes that earning's M624 payout rows as `paid_manually`, so they can never be sent automatically. Confirming a reversal reopens them as `waiting_check` (`manual_reversed`).
- MY PAY shows the rider's last 5 confirmed transfers: "Bank transfers:" then "• ₦3,500 paid by bank transfer, Ref ABC123, 14 Dec." A payout line closed this way reads "paid by bank transfer". The Owner approved this wording on 2026-12-15.
- Every record, confirm, cancel and reversal is in the admin audit log, with who and when.
- M624's stop probe (SC3, "not paid 24 hours after it was earned") no longer lists a payout paid by bank transfer. `private.wdp_stop_probe` is re-created with only that change; the rollback restores M624's text.

**Files:**
- New: `supabase/migrations/631_waaiio_delivery_manual_rider_payments.sql`, `docs/ops/631-waaiio-delivery-manual-rider-payments-rollback.sql`, `supabase/catalog-deltas/631_waaiio_delivery_manual_rider_payments.json`, `app/api/admin/waaiio-delivery/manual-payments/route.ts`, `lib/waaiio-delivery/payouts/manual-step-up.ts`, `admin/src/components/WaaiioDeliveryManualPayments.tsx`.
- Changed: `admin/src/pages/WaaiioDeliveryRiders.tsx`, `lib/waaiio-delivery/payouts/copy.ts`, `lib/waaiio-delivery/riders/whatsapp.ts`, `docs/MIGRATION_REGISTRY.md`, `.github/workflows/ci.yml`.
- Tests: `lib/__tests__/waaiio-delivery-631.pg.test.ts` (real PostgreSQL, full replay, new CI step), `lib/__tests__/waaiio-delivery-manual-payments.test.ts`, `admin/src/__tests__/waaiio-delivery-manual-payments-admin.test.tsx`. The 599 and 619 rollback tests and the CI rollback chains now roll 631 back before 624.

**Affects:** Waaiio Delivery rider pay (admin and the MY PAY WhatsApp reply). The M624 payout status and reason checks are widened, by one new value each, and its stop probe is re-created. No merchant payment, fee or payout route changes.

**What could break:**
- M631 must be applied after M624. Its rollback is refused once any manual payment exists or any payout is `paid_manually` or `manual_reversed`.
- If `svc_wdmp_statement` fails, MY PAY is still sent without the transfers (the failure is logged).
