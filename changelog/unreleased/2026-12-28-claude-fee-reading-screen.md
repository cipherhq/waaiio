## 2026-12-28 — Admin: the screen that records and signs a country's payment fee reading

**What changed**
- Countries page (admin only) has a new "Payment fee paid by customers" section. A full admin can record or re-sign a country's reading (verdict, date read, rules read, reason, writer, document name, review date, whether bank transfer may be called fee-free) and set the country's settings: open or closed, the gateway's standard local-card price, the rounding unit, the example sale, and which money routes are open. It also shows the emergency stop and "Review due" once a review date passes.
- **The signer is no longer typed.** A new or changed reading must name the admin saving it (their own email, read on the server from the verified session) and be dated today (UTC); the save is refused otherwise, before the step-up code is spent. The admin's user id is kept by the database on every save (`platform_settings.updated_by`, `platform_config_versions.created_by`). A reading carried forward unchanged keeps its signature, so any admin can still close a country or a route, change a price or press the emergency stop.
- Saving goes through the existing commercial settings route and step-up, pinned to the version the check was made on, and needs a reason for the change.
- The TypeScript copy of the settings check moved to `shared/customer-fee-config.ts` (the server module re-exports it) and is no longer looser than the database: unknown keys, more than three decimals on the percentage, impossible calendar dates and arrays in place of objects are now refused, as the database refuses them. A database test compares the two over the same values.

**Files**
- `admin/src/components/CustomerFeeCountriesPanel.tsx`, `admin/src/pages/Countries.tsx`
- `app/api/admin/platform-settings/commercial/route.ts`
- `shared/customer-fee-config.ts`, `lib/payments/customerFeeSettings.ts`
- Tests: `admin/src/__tests__/customer-fee-countries-panel.test.tsx`, `lib/__tests__/commercial-route-customer-fee.test.ts`, `lib/payments/__tests__/customer-fee-signer.test.ts`, `lib/__tests__/customer-fee-settings-db.test.ts` (one new case; the CI count goes from 24 to 25)

**Affects**
- Admin only. No reading is recorded and no country is opened by this change: the payment fee line stays 0 for every customer. Other commercial settings save exactly as before.

**What could break**
- A `customer_fee` save that names someone other than the saving admin as signer, or another day as the signing date, is now refused with a 400 (`signer_mismatch`). A save with no reason is refused.
- A value the database already refused is now refused earlier, by the route, with the same wording.
