## 2026-12-31 — "my points" keeps the shop chat, so Redeem Reward works (#1739)

**What changed:** Typing "my points" (or loyalty, rewards) inside a shop's open chat now moves that same chat session to the loyalty menu, as My Account already does. Before, it closed the session and opened a new one. On the shared number the new one had no link to the conversation, so the next tap (Redeem Reward) found no session and the reply was refused. View History now also finds points saved with or without the leading "+" on the phone number, as the loyalty menu already did.

**Files:** `lib/bot/handlers/global-queries.ts` (loyalty branch), `lib/bot/flows/loyalty.flow.ts` (`loyalty_history` phone lookup), `lib/__tests__/loyalty-shared-session-1739.test.ts` (new), `lib/bot/flows/__tests__/loyalty.flow.test.ts` (its query mock gains `.in()`).

**Affects:** the "my points" shortcut when a shop's chat is open. With no shop chat open, behaviour is unchanged (a new loyalty session for the shop where the customer has points). No new bot messages; the "no loyalty program" reply is the existing wording.

**Could break:** a loyalty menu opened from a shop chat now keeps that chat's other session data (cart, channel keys). The loyalty steps read only `loyalty_business_id` and the loyalty ids they set themselves.
