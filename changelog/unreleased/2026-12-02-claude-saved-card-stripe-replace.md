## 2026-12-02 — Saved cards: Stripe "Replace card"

- **What changed (Owner decision, 2026-12-01):** a Stripe "Replace card" offer for the customer's saved Stripe card now replaces it. The existing Waaiio PIN is checked first (wrong tries count and lock the card, as for Paystack); the saved card stays unchanged until the PIN is right. The card is then updated in place (PIN kept, credential version raised), the old Stripe card is queued for detaching by the provider clean-up worker, and the existing "Card updated" confirmation is sent. No new customer wording: the Paystack replacement texts are reused.
- **Review follow-up (PR review):** the PIN chat is taken before the card changes, so a "cancel" that went through first leaves the card as it was, and a later "cancel" finds no PIN question. If the card was changed but the offer could not be recorded, the PIN question is put back ("Something went wrong. Please try again."), and the next right PIN records the offer and confirms without changing the card again.
- **Files:** `lib/bot/handlers/saved-cards.ts`.
- **Unchanged:** Stripe saving when no other Stripe card is saved, Paystack saving and replacing, PIN rules and storage, payment custody and routing, "I've Paid", no migration.
- **Tests:** `lib/__tests__/saved-card-prompt-routing-db.test.ts` case 6 and two follow-up cases (real PostgreSQL); the CI step now expects 22 tests.
- **Could break:** a Stripe replace offer whose new card belongs to a different Stripe customer is refused with the existing "type *remove card* first" text instead of saving a second card.
