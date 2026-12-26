## 2026-12-26 — Legal pages name delivery riders, and Terms match the Delivery page

The Owner approved every sentence exactly as written (2026-12-26).

- **What changed:**
  - Privacy Policy, section 4: a new paragraph says what a delivery rider receives to complete a delivery (the customer's first name, phone number, delivery address, order items and any order note). Section 1.2 now lists the delivery address.
  - Data Processing Agreement, section 2: the same, as a line in the list of what we process, and "delivery addresses" among the contact information.
  - Terms, "Deliveries and riders", points 2 and 4: Waaiio Delivery riders are now described "where that service is offered", because the Delivery page says it is not offered yet.
- **Files:** `app/(marketing)/privacy/page.tsx`, `app/(marketing)/dpa/page.tsx`, `app/(marketing)/terms/page.tsx`.
- **Tests:** new `lib/__tests__/rider-disclosure-legal.test.tsx`; `lib/__tests__/terms-deliveries-riders.test.tsx` holds the new Terms wording.
- **What it affects:** the words on these three public pages only. The "Last updated" dates are not changed here; the release sets them.
- **What could break:** nothing in the app. Riders are named in a sentence, not in the service provider or sub-processor tables, and a test keeps it that way. If what a rider is sent changes (`lib/rider-dispatch/`), these sentences must change too.
