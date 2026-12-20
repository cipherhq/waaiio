## 2026-12-19 — Service categories for WhatsApp bookings

- Add a merchant's optional service category using the existing product category field, with category assignment, editing and clearing. M657 adds nullable service category metadata.
- Show eligible service groups in WhatsApp before individual services when more than one populated group exists. Customers can navigate paged categories and services, return to the category list, and select by name or the displayed position. Unassigned services are grouped under Other services.
- Affected: Services dashboard, shared category field and service payload, scheduling/class service picker, localized copy, scoped catalog snapshot state and related migration/CI tests. Public booking and directory presentation, existing service selection without categories and downstream booking/payment authority are preserved.
- Regression risk: stale catalog selections, grouped numeric input, language switches, shared business or capability changes, merchant branch overrides, category save validation and migration-before-app ordering.
