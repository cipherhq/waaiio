## 2026-12-31 — Conversation tester: reviewer A's slice-4 notes (#1665)

**What changed**
- `scripts/bot-convo-tester/chats.ts`, c15 (Pidgin order with a bank transfer):
  - The "reference received" reply goes through the AI translator, so on staging its wording can be Pidgin. The chat now checks what translation keeps (the shop name and the bot's WA- reference), not the English sentence.
  - The chat now ends by re-entering QA Kitchen and checking that its menu speaks Pidgin with the same ids.
- `scripts/qa-shops/seed.ts`:
  - QA Kitchen's language row is written on its natural key (one row per business). A row the shop already has is kept, and the seed report says when it lacks a language the chats need, instead of the seed failing on the unique key.
  - The shop phones move to 0171–0174 and the stylist's to 0175, off every chat, group and canary number. Before, 0101–0104 and 0112 were chats c01–c04's and c12's own numbers, so a message sent to a shop or its staff could have been read as a chat's reply. Compare-and-set updates move the phones on an already-seeded staging.
- Tests:
  - `chat-set.test.ts` gains a check that no shop or staff phone is a customer number.
  - `seed-db.test.ts` gains tests for the phone moves and for a pre-existing language row (7 → 9 tests; the CI count is updated).

**What it affects**
Test tooling only. Staging data changes only when the Owner runs the updated seed.

**What could break**
- The seed report can now include a language warning line.
- Anything that expected the QA shops on 0101–0104 would need the new numbers. Nothing in the repository does.
