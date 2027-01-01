## 2027-01-01 — Payment Requests history loads again (#1717)

**What changed:** `app/dashboard/payment-request/page.tsx`. The history list reads bookings with their payments. bookings and payments are linked both ways (`payments.booking_id` and `bookings.payment_id`, both from migration 001), so the unnamed `payments(...)` embed was ambiguous and the database refused it. The list always showed "No payment requests yet". The embed now names the link, `payments!payments_reservation_id_fkey`: the `payments.booking_id` constraint, which kept its name when 002 renamed reservations to bookings. The Payments page already uses it. A failed read now shows "Failed to load payments" (the wording the merchant Payments page already uses) with a Try again button (the Forms page pattern), instead of the empty state. If a refresh fails after the list has loaded (the page refreshes on realtime payment updates and after a send), the list stays on screen under the error. Only the latest load may update the page, so an older failed load can't override a newer successful one.

**Tests:** new `lib/__tests__/payment-request-history-1717.test.tsx` renders the page with a stub database that refuses the unnamed embed, as PostgREST does. 5 cases: sent requests show; a failed read shows the error; a failed refresh keeps the loaded list; an older failed load finishing last does not override a newer success; no requests still shows the empty state.

**Affects:** only the merchant Payment Requests page's history list. Sending is unchanged. No schema or money change.

**What could break:** nothing expected; rows keep the same `payments` array shape.
