## 2027-01-02 — Price request: the what's-next menu follows at once (#1819)

**What changed:** After "📋 Price Request Submitted!" the bot stopped. The post-completion menu (Order again / My orders / View options, with the Powered-by footer) only came after the customer sent another message, because the executor shows it only when a step's `next()` returns null. A step can now declare `completesFlow(ctx)`. When it returns true after the step's prompt has been sent, the executor shows the same existing menu at once through `showPostCompletionMenu`: the session moves to `post_completion`, is not deactivated, and the step's `next()` is never run. The price-request step returns true only when its request was saved (`_quote_request_id`, cleared at the start of each attempt). A failed save sends the error and no menu. No new wording.

**Files:** `lib/bot/flows/types.ts` (optional `completesFlow`), `lib/bot/flows/executor.ts` (`advanceToStep`, one line after the prompt send), `lib/bot/flows/ordering.flow.ts` (`submit_quote_request`). New test `lib/bot/flows/__tests__/price-request-menu-1819.test.ts`.

**Unchanged:** Every step without `completesFlow` (the only flagged step is the price request). The normal completion path in `execute()`.

**What could break:** A step that sets `completesFlow` but expects its `next()` to run on the following message; none exists today.
