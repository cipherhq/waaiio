## 2026-12-10 — Own number: connect again after leaving, with the emailed code (switched off)

- **What changed:** a shop that left its own WhatsApp number can now connect one again (the same number or a new one). Before, the connect page refused it with "Your number can't be connected here" (M565 `step_up_required`). The existing M596 functions are now wired in. The Facebook sign-in sets the number up at Meta and stores a ready "again" attempt (`own_number_start_again`). The owner then confirms an emailed code (action `connect_again`, the S7b code box), and the number is connected in one database transaction (`own_number_connect_again`). The owner gets the usual connect email, and the same steps as after a first connect run (paid allowance, WhatsApp business profile, message templates), now one shared function `readyConnectedNumber` in new `lib/channels/after-connect.ts` that both paths call (coordinator decision 2026-12-10). The confirming route also checks the environment switch, so turning it off stops an attempt in flight. C7: the shop's own left number is registered with its stored PIN. A reload while the attempt waits shows the code step again.
- **Files:**
  - `lib/channels/own-number-connect.ts` (new step `again`)
  - `app/api/auth/facebook/callback/route.ts` (`startAgain`, `pinForAgain`; `afterFirstConnect` calls the shared steps)
  - new `lib/channels/after-connect.ts` (`readyConnectedNumber`)
  - new `lib/channels/own-number-again.ts` (`finishAgain`)
  - new `app/api/whatsapp/own-number-again/route.ts`
  - `app/api/whatsapp/connection-status/route.ts` (`available` for step `again`; candidate `again`)
  - `app/dashboard/whatsapp/connect/page.tsx` (code step)
  - `lib/own-number-setup-words.ts` (`CONNECT_AGAIN_WORDS`)
  - tests: `lib/__tests__/own-number-connect-routes-db.test.ts` (9 new cases × 2 databases; CI count 306 → 324), new `lib/__tests__/own-number-connect-again-page.test.tsx`
- **Affects:** only shops that left an own number, and only while the own-number switch is on for them. With the switch off (as now on production), nothing changes: they are still refused `mode_off`. No migration.
- **What could break:** the database refuses theft, a missing notice email and similar only after the one-use Meta sign-in has been used. An abandoned attempt blocks new tries for 15 minutes, until the clean-up job ends it. A first connect, a refresh and a change of number go through the same callback, so they are covered by the existing tests, which still pass.
