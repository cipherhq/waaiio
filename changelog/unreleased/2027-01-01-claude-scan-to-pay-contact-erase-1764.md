## 2027-01-01 — Customer delete clears Scan to Pay contact details (#1764)

**Owner decision:** 2027-01-01, "Clear on request" (recorded on #1764).

**What changed:** when a shop deletes a customer, the customer's name, phone and email are also removed from that shop's Scan to Pay payments. Matching is by the exact phone digits, with at most one leading "+" removed; there is no partial match. Amounts, references, status, gateway fields, every other metadata key and the fee records stay, and so do the payout and revenue figures. Nothing is cleared automatically over time.

**Files:**
- `supabase/migrations/722_scan_to_pay_contact_erase.sql` (new): `public.svc_erase_scan_to_pay_contacts(uuid, text)`. It is SECURITY INVOKER with an empty search_path, service_role only, and removes the three keys in one UPDATE. Rollback: `docs/ops/722-scan-to-pay-contact-erase-rollback.sql`.
- `app/api/customers/delete/route.ts`: calls it after bookings, adds a `scan_to_pay_payments` count, and returns 500 if it fails.
- Tests:
  - `lib/__tests__/scan-to-pay-contact-erase-722-db.test.ts` (real PostgreSQL, its own CI step, 6 tests);
  - `lib/__tests__/customer-delete-order-fields.test.ts` (route, 3 new tests);
  - `lib/__tests__/scan-to-pay-fee-settlement-db.test.ts` (1 new test: erase a pending payment, then finalize it; critical success and one fee row; CI count 26 to 27).
- Also `.github/workflows/ci.yml` and `scripts/ci-main-app-tests.sh`.

**What it affects:** the customer delete action on the dashboard Customers page.

**What could break:**
- Until M722 is applied, the delete action returns a 500 at this step. The earlier steps will already have run, and the action is safe to retry. So apply M722 before deploying the route.
- A pending Scan to Pay payment that is cleared and later succeeds sends no emailed receipt, because the receipt goes only to the typed `customer_email`. The owner's detail shows no customer name. Finalization, the fee, the M721 shop alert and the confirmation do not need the cleared keys (`payment_link_id` stays).
