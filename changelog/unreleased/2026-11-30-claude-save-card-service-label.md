## 2026-11-30 — Save Card offer is a free service reply, not marketing

- **Owner decision, 2026-11-30**: change only the Save Card message's label, applying the 2026-11-16 rule (#1075) that plain, non-template replies are free.
- **Cause.** The Save/Replace card offer after a Paystack payment was sent as `marketing` (#722). It was priced at the marketing rate, so a business without messaging credit had it refused before sending, and the customer saw no offer and no next-steps menu.
- **Change.** `lib/payments/saved-card-offer.ts`: the offer's `messageCategory` goes from `marketing` to `service`. Nothing else changes: offer eligibility, buttons, PIN, retries, fees and payment routing are untouched.
- **Affects.** The category is only read by the messaging price lookup. Campaigns, templates, invites and SMS keep their own categories and prices. The unused stand-alone recurring offer message is unchanged.
- **Tests.** `lib/__tests__/p0-saved-card-offer-behavioral.test.ts` asserts `service` for both Save and Replace; comment updated in `post-payment-message-category-721.test.ts`.
- **What could break.** The offer costs whatever the configured service rate is, so it is free only where that rate is 0. A send refused for another reason (for example suspended messaging) still holds the follow-up, as before.
