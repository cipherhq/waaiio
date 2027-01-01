## 2027-01-01 — Campaign donation: the first "I've Sent Transfer" tap now asks for the receipt (#1714)

**What was wrong:**
- On WhatsApp, a donor paying a campaign donation by bank transfer had to tap "I've Sent Transfer" twice before the bot asked for the receipt or reference. Online "I've Paid" had the same first-tap problem.
- The donation payment step's prompt moved the chat to the "await payment" step with its own `bot_sessions` write. The executor then saved the chat with its in-memory step right after the prompt, which overwrote that write.
- So the first tap was used up by the payment step, which accepts any answer and only moves on.

**What changed (`lib/bot/flows/crowdfunding.flow.ts`):**
- The three direct `current_step` writes in `donation_payment`'s prompt are gone. The prompt sets a one-shot flag (`_donation_await_next`) at the same three points.
- The step's new `nextAfterPrompt` moves the chat to `await_donation_payment` and clears the flag. This is the executor's ACC-008 mechanism, as in ordering (`process_order`) and ticketing (`process_tickets`).
- The saved-card offer, the PIN wait and failure messages still keep the donor on `donation_payment`.
- **New test:** `lib/bot/flows/__tests__/crowdfunding-transfer-first-tap-1714.test.ts`.

**What it affects:** WhatsApp campaign donations by bank transfer or online link. The first button tap is now handled by the await step: it asks for proof or checks the payment.

**Unchanged:** `executor.ts`, the shared bank-transfer helpers, the await step's own handling, and payments, fees and amounts.

**What could break:** nothing expected. Only the moment of the step change moves, from the prompt's own write to the executor's save of the same step.
