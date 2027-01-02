## 2027-01-02 — View Options / See Options opens the business's options menu, not the "Welcome back" suggestion (#1820)

- **What changed:** a tap on the business-named View Options button (`menu:<business>` or `pc_options:<business>`, sent on the after-booking and other next-steps menus) now opens that business's options menu for a returning customer. Before, the re-entry it caused fell into the returning-customer block and answered "Welcome back! … again?" instead (found in the staging retest, 2027-01-01).
- **Files:** `lib/bot/bot.service.ts`. A per-message flag is set when the tap is parsed. It forces the capability menu (the CAS-004 `forceCapabilityMenu` path) and skips the returning-customer suggestion for that message only. `BotService` is created once per inbound message, so the flag never carries over.
- **Affects:** only these two tapped ids. A typed "Hi" or "menu" still gets the welcome-back suggestion (tested).
- **Could break:** nothing else reads the flag. One thing is unchanged and tracked as a follow-up: an old `pc_options:<business>` tap on a chat still sitting at the options step answers "Something went wrong", as it did before this change.
- **Tests:** `lib/__tests__/view-options-reentry-1820.test.ts` (6; 3 fail without the fix).
