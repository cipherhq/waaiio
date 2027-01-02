## 2027-01-01 — A Cancel earlier in the chat no longer ends or reuses a later booking (#1791)

**What changed:**
- Cancelling at the booking summary, at the booking step or at the saved-card prompt still returns the customer to the business menu. The session is now reset the way the menu button resets it (`repeatSessionData`: customer identity, channel, language and business context are kept). So it no longer keeps:
  - the cancel flag (`_action = 'cancel'`). A later class booking used to end at the session pick with only the footer, and a later service booking at the date pick with "No problem!";
  - the cancelled booking's `booking_id` / `reference_code` and its payment and transfer references. Without the flag, a later booking in the same chat would have reused the cancelled booking and set up payment against it (Reviewer B, B1). The next booking is now always a new booking row.
- Cancel at the saved-card prompt, and Cancel on the booking summary when the booking already exists (the customer went Back from payment), now run the same guarded cancel as Cancel at the payment step: the pending booking is cancelled ("❌ Booking cancelled.") before the session is reset, so it isn't left pending with nothing pointing to it. If payment already confirmed the booking, nothing is cancelled and payment confirmation replies (as at the payment step).
- That cancel no longer says "Booking cancelled" when it didn't happen: it says "cancelled" only when the booking now reads cancelled or no longer exists (the re-read uses `maybeSingle`, so a deleted booking isn't mistaken for a read error). If the update or the re-read fails, or the booking is pending or in any other status, the customer gets the existing "⚠️ Something went wrong while cancelling. Please try again or type *exit* to leave." (`nav.cancel_retry`), stays on the same step, and the booking reference is kept so Cancel can be tried again.
- As a guard, picking a real class session also clears any leftover cancel flag. The "Exit" button on the session pick still ends the flow.

**Files:**
- `lib/bot/flows/scheduling.flow.ts`: `confirmation.validate` and `.next`, `create_booking.validate` (cancel branch) and `.next`, `saved_card_prompt.validate` and `.next`, and `select_class_session.validate`
- `lib/__tests__/stale-cancel-action-1791.test.ts` (new, 7 tests)
- `lib/__tests__/stale-cancel-rebook-1791.test.ts` (new, 25 tests: Cancel at the booking step, saved-card prompt or summary cancels the pending booking; a failed cancel is not reported as done; a summary Cancel before any booking exists touches nothing; then rebook a class, a service and a table with no offer; each creates a new booking, and no payment runs against the cancelled one)

**What it affects:** the scheduling / class / table-reservation bot flow after a Cancel. Cancel still cancels a pending booking and goes back to the menu, as before.

**What could break:** a step that relied on booking or service choices surviving a Cancel → menu trip. After the menu, the customer picks again, as after the menu button.
