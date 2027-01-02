## 2027-01-02 — Class-full "No thanks" goes to the menu; the branch step fails closed (#1779)

**What changed:**
- #1779 (Owner decision 2027-01-01): tapping "No thanks" on the class-full waitlist offer used to say "❌ Booking cancelled" although nothing was booked. When no booking exists, `create_booking.validate` now goes straight to the business menu with no text line (one message instead of two). A real pending booking still gets "Booking cancelled", with the #1791 guarded cancel unchanged.
- #1787 review finding (Graphify): if `select_location`'s count of active branches failed, the error was ignored and read as "no branches", so the step was skipped and the booking could go on without a branch. A failed count now shows the step instead of skipping it. If the branch list read then fails too, the customer sees the generic "something went wrong" message instead of "no locations", and the flow stays on the branch step. The single-branch auto-select read (`count === 1`) is unchanged.

**Files:**
- `lib/bot/flows/scheduling.flow.ts` (the `select_location` skipIf and prompt; the `create_booking.validate` cancel branch)
- `lib/__tests__/class-full-waitlist-tap.test.ts` (2 tests)
- `lib/__tests__/booking-location-step-1731.test.ts` (2 tests)

**What it affects:** the class-full decline wording, and booking entry for multi-branch businesses when the branch lookup fails.

**What could break:** nothing else reaches create_booking's `go_back` without a booking: its other Cancel buttons appear only after `booking_id` is set. The confirmation and saved-card Cancel buttons delegate with `cancel_booking` and only when a booking exists.
