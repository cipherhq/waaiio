## 2026-12-19 — Keep long service lists reachable in WhatsApp

- Reuse the existing WhatsApp list paging for services/classes, appointments, staff, service add-ons, payment categories and property pickers (including legacy service listings). More and Previous redisplay the current step; selecting a row continues the existing journey.
- Show the configured starting price for variable-price services and appointments.
- Affected files: bot booking and service-picker flows, localized copy, shared list paging and behavioral catalog tests. Regression risk: paging state, typed names, staff/add-on selection and repeat bookings.
