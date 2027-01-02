## 2027-01-02 — A first-time customer with an unfinished chat gets the Owner's line, not "selection changed" (#1811)

**What changed:**
- `lib/bot/bot.service.ts`: a customer may have no shop selected on the shared number yet (a fresh platform entry, version 0). When the shared number then refuses the shop only because of that customer's own unfinished chat with it, they now get the Owner-approved line from #1799 (decision 2027-01-01): "You have an unfinished chat with this business. Please finish it on the business's own WhatsApp number, or try again later." Before, they got "Your business selection changed. Please send the business code again." The same check as #1799 decides it (`unfinishedChatBlocksSelection`). Every other cause of a version-0 refusal keeps the neutral guidance as before. The line is now one constant, `UNFINISHED_CHAT_LINE`, used by both branches.
- `unfinishedChatBlocksSelection` also requires the chat to be this customer's (`whatsapp_number`), as the select function (M493) matches it (Reviewer B's optional hardening on #1799).
- `lib/payments/stale-button-parser.ts`: the JSDoc for `parseStalePaymentButton` is back above that function (it had ended up above `PAYMENT_WAITING_STEPS`). Comment only.

**Tests:** 4 new real-PostgreSQL cases in `lib/__tests__/own-number-shared-bot-db.test.ts`. Two cover a first-time customer whose chat is held by a linked booking or an open staff chat: each gets the exact line, and both fail without the change. Two test the check directly: an unstamped chat holding only linked work is true, and another customer's chat is false. The existing first-time tests for other causes (a shop off the shared number) still get the neutral guidance. The CI count for that suite goes from 677 to 681.

**What it affects:** Only the reply in that one refusal case on the shared number. No session, selection or data behaviour changes.

**What could break:** Nothing expected. A refusal for any other cause still gets the same reply as before. English only, like the rest of this platform path.
