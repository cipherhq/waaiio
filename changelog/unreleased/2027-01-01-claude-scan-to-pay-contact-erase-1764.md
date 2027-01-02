## 2027-01-01 — Customer delete clears Scan to Pay contact details (#1764)

**Owner decisions:** 2027-01-01, "Clear on request" (recorded on #1764), and 2027-01-01, "Ask to wait" (recorded on #1780).

**What changed:** when a shop deletes a customer, the customer's name, phone and email are also removed from that shop's Scan to Pay payments. Matching is by the exact phone digits, with at most one leading "+" removed; there is no partial match. Amounts, references, status, gateway fields, every other metadata key and the fee records stay, and so do the payout and revenue figures. Nothing is cleared automatically over time.

**Files:**
- `supabase/migrations/722_scan_to_pay_contact_erase.sql` (new): `public.svc_erase_scan_to_pay_contacts(uuid, text)`. It is SECURITY INVOKER with an empty search_path, service_role only, and removes the three keys in one UPDATE. Rollback: `docs/ops/722-scan-to-pay-contact-erase-rollback.sql`.
- `app/api/customers/delete/route.ts`: calls it after bookings, adds a `scan_to_pay_payments` count, and returns 500 if it fails.
- Tests:
  - `lib/__tests__/scan-to-pay-contact-erase-722-db.test.ts` (real PostgreSQL, its own CI step, 17 tests: 6 for the erase, 6 for the route's wait check (including paging past the row cap and the claim lease) and 5 for M722's own locked re-check, including a concurrent confirmation and a payment created mid-delete);
  - `lib/__tests__/customer-delete-order-fields.test.ts` (route, 9 new tests);
  - `lib/__tests__/scan-to-pay-fee-settlement-db.test.ts` (1 new test: erase a pending payment, then finalize it; critical success and one fee row; CI count 26 to 27).
- Also `.github/workflows/ci.yml` and `scripts/ci-main-app-tests.sh`.

**Ask to wait:** while one of this customer's Scan to Pay payments at the shop is still being confirmed (no `confirmation_sent_at` and no terminal reason, and either a confirmation manifest or a confirmation claim under 5 minutes old), the delete is refused before anything changes. The message is: "A payment from this customer is still being confirmed. Try again in a few minutes." Clearing the email at that moment would break the confirmation's retries. The route checks first (`lib/customers/scan-to-pay-in-flight.ts`, new). M722 then locks the customer's matching payment rows, re-checks the same rule, refuses with nothing changed, and erases only the rows it locked (a payment created during the delete is left for the next one), so a confirmation can't start between the check and the erase. The erase is now the route's first write. It reads in pages, so none of the customer's payments is missed. A phone that is more than formatting around 6 to 15 digits skips the Scan to Pay steps, because it can't match a stored phone.

**What it affects:** the customer delete action on the dashboard Customers page.

**What could break:**
- Until M722 is applied, the delete action returns a 500 at this step. The earlier steps will already have run, and the action is safe to retry. So apply M722 before deploying the route.
- A pending Scan to Pay payment that is cleared and later succeeds sends no emailed receipt, because the receipt goes only to the typed `customer_email`. The owner's detail shows no customer name. Finalization, the fee, the M721 shop alert and the confirmation do not need the cleared keys (`payment_link_id` stays).
