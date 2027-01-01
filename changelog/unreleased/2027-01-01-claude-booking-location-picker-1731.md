## 2027-01-01 — Bot bookings ask multi-location customers which location (#1731)

**Problem:** the Scheduling flow's location step (`select_location`, built as the first step, before the service) never ran. Every route started Scheduling at `select_service`. Customers of businesses with two or more active locations were never asked where, and their bookings were saved with no location (`bookings.location_id` null).

**What changed:**
- `lib/bot/handlers/flow-routing.ts`: `getFirstStep('scheduling')`, `capabilityToFirstStep('scheduling')` and `capabilityToFirstStep('multi_location')` now return `select_location`.
- `lib/bot/flows/capability-selection.flow.ts`: `getFirstStepForCapability('scheduling')` now returns `select_location`.
- `docs/contracts/736-capability-e2e-contract.md`: row 1 (scheduling) entry step updated to match.
- No change to the location step itself. With 0 or 1 active locations it still skips itself (and fills in the one location), and the executor runs that check on every entry, so those businesses see no new step. With 2 or more, the customer picks a location, then the service. The chosen location is saved on the booking (`p_location_id`), which already worked.
- Tests: new `lib/__tests__/booking-location-step-1731.test.ts` covers:
  - the routing helpers;
  - the skip with 0 or 1 locations and the auto-fill;
  - asking with 2 locations;
  - entry through the real FlowExecutor;
  - the location reaching the booking function;
  - table reservation and class booking unchanged.

  Five existing assertions that pinned `select_service` as Scheduling's first step now expect `select_location`.

**Affects:** the start of Scheduling bookings from the menu, deep links, keyword starts and mid-flow reroutes. Unchanged: table reservations (`select_table`) and class bookings (`select_service`, because a class session carries its own location). Quick rebook still starts at `select_service` (set in `bot.service.ts`); it is a follow-up.

**Could break:** "back" from the service step for a 2+ location business now returns to the location list. Merchant step overrides keyed on `select_location` would now apply.
