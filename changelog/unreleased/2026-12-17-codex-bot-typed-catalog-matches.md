## 2026-12-17 — Accept typed names in WhatsApp product and service pickers (#1417)

- Customers can type an exact product or booking service name. A partial or misspelled name can bring up to three eligible choices from the current business, and the customer chooses before continuing.
- The ordering and scheduling flows reuse current stock, sale-day and service eligibility checks. A suggestion stays on the current step, and a later choice is checked again.
- Tests cover exact matches, close suggestions, ambiguous names, business isolation, availability changes, and the guarded send.
- Class quick rebooking still opens the saved class's session picker. Punctuation around a service name in a booking request is accepted, and punctuation inside a name is preserved.
