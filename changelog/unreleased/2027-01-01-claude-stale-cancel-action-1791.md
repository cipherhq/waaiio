## 2027-01-01 — A Cancel earlier in the chat no longer ends a later booking (#1791)

**What changed:**
- Cancelling at the booking summary, at the booking step or at the saved-card prompt still returns the customer to the business menu. It no longer leaves the cancel flag (`_action = 'cancel'`) in the session.
- Before this fix, a later class booking in the same chat ended at the session pick with only the footer, and a later service booking ended at the date pick with "No problem!".
- As a guard, picking a real class session also clears any leftover cancel flag. The "Exit" button on the session pick still ends the flow.

**Files:**
- `lib/bot/flows/scheduling.flow.ts`: `confirmation.next`, `create_booking.next`, `saved_card_prompt.next` and `select_class_session.validate`
- `lib/__tests__/stale-cancel-action-1791.test.ts` (new, 7 tests)

**What it affects:** the scheduling / class-booking bot flow after a Cancel. Cancel still goes back to the menu, as before.

**What could break:** nothing reads `_action` after a return to the menu, so dropping it there only removes the stale value. A step that newly relied on the flag surviving a trip to the menu would need its own key.
