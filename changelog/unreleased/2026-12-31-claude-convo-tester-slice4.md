## 2026-12-31 — Conversation tester: the twenty chats and the in-process harness (#1665 slice 4, inert)

**What changed**
- `scripts/bot-convo-tester/chats.ts` (new): the twenty chat scripts c01–c20 in fixed order, with the three shared-number groups (G1 c05→c19, G2 c06→c07, G3 c10→c11). They cover shopping, appointments, reservations, payments, language, escape words, a returning customer and switching shops on the shared number. Seeded items are picked by their QA-seed id. Dates are picked by prefix and open time slots by pattern, never fixed values. Every chat that completes a transaction checks the completion menu and its "Powered by Waaiio" footer for the shop's plan.
- `scripts/bot-convo-tester/transport.ts` (new): the HTTP transport. Signed webhook POSTs carry the customer messages, and the capture read-back reads the replies.
- `runner.ts`, `match.ts`, `types.ts`, `report.ts`:
  - a pay step (the provider's test card, success or decline);
  - taps by id prefix or pattern;
  - an `ifOffered` tap (for the returning-customer "browse menu" button);
  - `forbid` phrases;
  - header matching;
  - skipping a number's earlier captures before a chat starts, so a grouped chat never reads its predecessor's replies.
- `scripts/qa-shops/seed.ts` (Owner decision 2026-12-31, option A):
  - QA Lounge moves to the business plan;
  - QA Kitchen gets Pidgin as one of its growth-plan extra languages;
  - QA Quick Trim's price becomes 0;
  - QA Boutique gets one payment category, "QA Payment", with a synthetic amount.

  A new compare-and-set update step brings an already-seeded staging to this plan. It changes a value only while the value still holds the earlier seed's, so a value someone set by hand is left alone. The file also exports its id tables (`KIND`, `SHOP_NO`), so the chats use the seed's own ids. Running the updated seed on staging stays an Owner gate.
- `scripts/qa-shops/__tests__/`: the seed tests now cover the new plan and the update step (the seed DB test goes from 6 to 7 tests; its CI count is updated).
- `lib/bot/__tests__/convo-tester-chats-db.test.ts` (new): runs all twenty chats against the real app in process, on a disposable PostgreSQL with the QA-shop seed:
  - every message goes through the real Meta webhook route;
  - every reply goes through the real capture store and read-back route;
  - every payment goes through the real Paystack or Stripe webhook route with a signed event.

  The payment providers' APIs, Supabase Auth and Storage are stand-ins. The test asserts that nothing else leaves the process except read receipts.
- CI: a new step in the catalog-oracle job runs it (exact count, zero skips). It is excluded from the main unit run.

**What it affects**
Nothing at runtime, and no staging data until the Owner runs the updated seed. The tester stays off: the capture switch, the read-back tokens and M720 on staging are all Owner-gated.

**What could break**
- The harness pins bot wording by key phrase and button ids. A wording or id change in a covered flow fails it; that is intended.
- Chat c09 is pinned at a bot defect found here: a second "back" in table reservation goes forward. The pin fails once the defect is fixed, and then c09 moves back to the passing list.
