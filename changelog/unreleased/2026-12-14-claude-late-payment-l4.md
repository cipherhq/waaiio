## 2026-12-14 — Late payment part 4 (L4): tell the customer, close by hand, block reopening

Late payment requirements r6.1 part L4 (Owner approved the start on 2026-12-14 and the words, Q10b, Q8b = A and Q13 = A, on 2026-12-13). Builds on L1 (M601), L2 (M607) and L3 (M616). It moves no money and changes neither custody route nor any fee (the 2026-12-03 fee decision stands: no fee where Waaiio holds the funds). It carries one additive migration (M622), which is **not** applied to staging or production here; release sequences that step.

**What changed**

- **M622 (`supabase/migrations/622_late_payment_tell_and_close.sql`).**
  - Reopen guard (S25/F23): a trigger on `public.orders` refuses to move a cancelled order out of `cancelled` while it has an open late or payment-review case (SQLSTATE `WA622`). It applies to every writer. Internal review never blocks.
  - New private SECURITY DEFINER writers behind `public.svc_*` invoker wrappers, with EXECUTE for `service_role` only. The late tables stay SELECT-only.
    - `late_payment_acknowledge` (F38).
    - `late_payment_hand_close` (F32): per-custody rules. Own and split accounts need the shop's reference and date for "money returned". Waaiio-held and internal review allow "no action" only in L4. Unknown custody is refused until corrected.
    - `late_payment_reclassify` (S6a): review → late. It is refused while the payment counts as a sale (coordinator card 2 = A).
    - `late_payment_correct_custody` (F36): unknown → known only.
    - The customer notice claim and stamp (F16/S11): claimed once, retried once, and never for a case older than 24 hours.
  - The three admin actions consume a step-up that is bound to the admin, session, action, case and exact values. Each writes one history event and one admin audit row.
  - Adds the columns `late_payment_events.evidence_date` and `late_payments.customer_notice_attempts`.
  - Restates the step-up action CHECK with the three new actions.
  - Rollback: `docs/ops/622-late-payment-tell-and-close-rollback.sql`.
- **Customer notice (F16), held.** `lib/payments/late-payment-customer-notice.ts` sends LW2/LW2r on WhatsApp and email.
  - WhatsApp goes on the channel the customer paid from (Q8b = A). Customers who sent STOP get no WhatsApp and the shop gets LW10o instead (Q13 = A). No generated alias emails.
  - The email subject is "About your payment for order {ref}" (Owner choice B).
  - **The notice is not sent yet:** `CUSTOMER_NOTICE_APPROVED = false` until the Owner approves the Pidgin, Yoruba and Igbo translations (card 1). While held, nothing is claimed, and the cron sweep leaves out the customer clause.
- **"I've Paid" (F18).** `lib/payments/late-payment-ive-paid.ts`, `lib/bot/flows/ordering.flow.ts` and `lib/payments/stale-payment-recovery.ts` answer LW5 or LW18 for an order payment held by a case. They never say "Payment confirmed" or "Get New Link".
- **Return page (LW3d).** `app/payment-success/page.tsx` and `lib/payments/payment-success-helpers.ts` show "This payment has been settled." once the case is resolved.
- **Shop side.**
  - New order panel: `components/dashboard/orders/LatePaymentPanel.tsx` with `app/api/orders/[id]/late-payment/route.ts`, offering Acknowledge (F38) and showing LU6 when the case is closed by hand.
  - The order routes (`update-status`, `bulk-update-status`, `tracking`, `request-balance`) now return 409 with LW13/LW13r when the reopen guard refuses.
  - The orders page shows that error and no longer falls back to a browser write.
- **Admin side.** `app/api/admin/late-payments/[id]/route.ts`, `lib/payments/late-payment-admin.ts` and `admin/src/components/LatePaymentActions.tsx` add hand-close, review → late, custody correction and acknowledge, with step-up. The list shows the evidence date.

**Review round 1 fixes (reviewers A and B, CHANGES_REQUESTED on `4e3d6bf2`)**

- The shop panel no longer shows the custody sentence ("Please refund it in your Paystack dashboard…") once a case is closed by hand or refunded. It shows only the status: LU6 "Closed by hand", or "Refunded" (r6.1 F30). Files: `app/api/orders/[id]/late-payment/route.ts`, `components/dashboard/orders/LatePaymentPanel.tsx`.
- "I've Paid" on a resolved case answers with LW3d's words ("This payment has been settled. If you have a question, contact *{biz}*."). It no longer loops back to "still verifying… Tap *I've Paid*".
- An order payment linked only through `metadata.order_id` gets LW5/LW18, as Stage 1 links it (`lib/payments/stale-payment-recovery.ts`, `lib/payments/late-payment-ive-paid.ts`).
- M622 `private.late_payment_reclassify` locks the order row first (order → payment → record, like Stage 1), so a staff reopen and a reclassify are serialised. The catalog delta was regenerated.
- The admin route refuses impossible refund dates (e.g. 2026-02-30) with a 400.
- The orders page keeps main's 409 fallback text.
- `docs/MIGRATION_REGISTRY.md` records the 622 reservation.
- The shop's Acknowledge error stays on screen (no reload after a failure).
- Admin custody options and the step-up description use admin words: "Shop's own account", "Split payment", "Waaiio holds it", never the shop's "Held by you" labels or the raw code (Owner 2026-12-15). File: `admin/src/components/LatePaymentActions.tsx`.
- New tests: the LW3d return page and tab; the tracking route's LW13/LW13r refusal; the cron filter with the customer notice switched on (`lib/__tests__/late-payment-cron-query-approved.test.ts`, added to the pinned L2 step, 66 → 68); the closed-state panel text; impossible dates; the reclassify/reopen race on real PostgreSQL (hand-close step, 26 → 28); exact `customer: 'n/a'` assertions.

**What it affects**: the order status routes and the orders page, the WhatsApp "I've Paid" answer, the payment return page, the admin Late payments page and the reconciliation cron. Ordinary orders, both custody routes, fees, refunds and payouts are unchanged.

**What could break**:
- A shop or the app can no longer reopen a cancelled order while a late or payment-review case is open. This is by design; the order routes answer 409 with the approved words.
- Bulk status updates now skip such orders and list them as refused.
- The orders page no longer silently writes status from the browser when the API fails; it shows the error.
