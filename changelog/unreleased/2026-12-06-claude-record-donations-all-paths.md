## 2026-12-06 — Record donations from all payment paths (M589)

- **Decision:** the Owner, 2026-12-06, "Yes, fix both". A bank-transfer donation that the merchant confirms counts toward the campaign straight away. M589 was reserved by the coordinator.
- **What changed:**
  - **Bot donations with fee policy v1:** `initializePayment` now creates the `campaign_donations` record for every campaign payment on the v1 path, before the provider is called, using `ensure_campaign_donation_intent_for_payment` (M400). Before, only the web donate route did this, so a bot v1 donation had no donation record to apply when it was paid. If the record cannot be created, no checkout link is sent. The fee-policy-off path is unchanged.
  - **Bank-transfer donations (M589):** `confirm_nonorder_transfer_atomic` is re-declared from M532 with two additions:
    - the campaign must belong to the confirming shop (`campaign_mismatch`);
    - the donation record is created and applied once (`apply_campaign_donation`), so the campaign total and donor count move once, in the same transaction.
    - A drift guard replaces only the exact M532 definition. A verify block checks the ACL (service_role only), SECURITY DEFINER, search_path and the campaign handling.
- **Not changed:** the 0% bank-transfer fee row; booking, reservation and invoice transfer branches; the web donate route and saved-card adapters; fee amounts; both custody routes (merchant-connected split and Waaiio-held).
- **Files:** `lib/bot/flows/shared/payment.ts`, `supabase/migrations/589_bank_transfer_campaign_donations.sql`, `lib/bot/flows/shared/__tests__/payment-bot-donation-record.test.ts`, `lib/__tests__/campaign-donations-589-db.test.ts`, `.github/workflows/ci.yml` (new dedicated-database step; the DB test is excluded from the plain unit run).
- **What could break:** a bot campaign checkout with fee policy v1 now stops, with no link sent, if the donation record cannot be written. A bank-transfer confirmation for a campaign now fails as a whole (nothing is confirmed) if the donation cannot be recorded or applied.
