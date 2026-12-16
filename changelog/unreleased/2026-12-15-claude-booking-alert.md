## 2026-12-15 — Rich confirmed-booking alert for shops

**What changed:** confirmed bookings and appointments (`event` `appointment`/`booking` from `bookings`) now use a new UTILITY template, `waaiio_booking_alert_v1`, with the Owner-approved layout: shop, reference, customer first name, service, date and time, and payment words. The delivery code chooses between the order and booking templates through one path. Cancelled and rescheduled booking alerts are not included; the Owner chose to do those later as a separate change.

**Files:**
- `lib/merchant-notifications/booking-alert.ts` (new: definition, value builders, loader)
- `lib/merchant-notifications/delivery.ts` (picks the rich template for orders or bookings)
- `lib/merchant-notifications/types.ts` (template name, added to `MERCHANT_ALERT_TEMPLATE_NAMES` so charged counts include it)
- `lib/merchant-notifications/order-alert.ts` (`oneLine` exported)
- contract `docs/contracts/811-merchant-notifications.md`
- tests `lib/__tests__/merchant-booking-alert.test.ts`, `app/api/settings/__tests__/alert-number-validation.test.ts` (F13 includes the new name)

**Affects:** shop WhatsApp alerts for confirmed bookings, and only once the template is approved on the sending Meta account. Until then, v1 is sent exactly as before. Reservations, payments and orders are unchanged. No database change.

**What could break:**
- A booking that can't be read sends v1, as before.
- If only the booking template is approved and the booking read fails, the alert stays pending (the same behaviour as orders).
- `bookings.date` and `bookings.time` are formatted as stored, without a timezone shift.
