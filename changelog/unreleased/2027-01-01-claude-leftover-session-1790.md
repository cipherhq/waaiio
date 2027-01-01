## 2027-01-01 — A leftover shop chat the shared number cannot select no longer leaves the customer stuck (#1790)

**What changed:**
- `lib/bot/bot.service.ts`: when a customer opens a shop on the shared number and a live chat with that shop already exists, the bot checks whether that chat carries a channel stamp. A live chat with no stamp at all can never be selected on the shared number, so resuming it left the customer stuck. Such a chat is now freed (a conditional delete that still requires it to be live and unstamped at delete time) and a new, stamped chat is started, but only when nothing is linked to it: no order, booking or reservation, no active custom flow, and no unresolved (open or pending) staff chat. A chat stamped with another number is a real chat there and is never ended here.
- A chat that does have linked work or an open staff chat is resumed as before. When the shared number then refuses the selection and nothing else moved the customer's selection during that message, the bot now sends the existing neutral guidance ("Your business selection changed. Please send the business code again.") instead of no reply. When another message did move the selection, it stays silent as before.
- `lib/bot/handlers/account-session-rotation.ts`: the existing "nothing linked" check is exported as `sessionHasNoLinkedWork`, as a pure move. Its only existing caller, `retireLegacyUnboundAccountSession`, behaves exactly as before.

**Tests:** 5 new real-PostgreSQL cases in `lib/__tests__/own-number-shared-bot-db.test.ts` (unstamped and nothing linked: freed and a new stamped chat; stamped with another number: kept; another shop's unstamped chat untouched; an unresolved staff chat keeps the chat; a linked booking keeps the chat, and a customer whose selection is another shop gets the guidance instead of silence). The CI count for that suite goes from 636 to 641.

**What it affects:** Only the business-scoped session-collision path on the shared number, and only for a live chat with no channel stamp. Stamped chats, own-number chats and expired or inactive rows follow the same path as before.

**What could break:** A chat with linked work but no stamp is still resumed, so that customer gets the guidance instead of silence but can still end up at the same point. The follow-up is to stamp on resume, or hand off to the linked work.
