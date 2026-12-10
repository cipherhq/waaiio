## 2026-12-10 — Own number: connect page says how Meta's window ends

- **What changed:** under the "Connect with Facebook" button, the connect page now says: "When Facebook shows Finish, press it. The window will close and you'll come back here to choose your number." The line hides once the number is being chosen. It also stays hidden on Reconnect, where no chooser follows, and when Meta isn't configured, where the button is disabled. The Owner approved the wording on 2026-12-10, during the S9 staging test.
- **Why:** Meta's sign-up window has no "Return to Waaiio" button, and we can't change Meta's window. In the S9 test the Owner wasn't sure how to get back to Waaiio.
- **Files:** `lib/own-number-setup-words.ts` (new `finishHint`), `app/dashboard/whatsapp/connect/page.tsx` (one line), `lib/__tests__/own-number-connect-page.test.tsx` (one test).
- **Affects:** only the Facebook panel on `/dashboard/whatsapp/connect`. Nothing else changes, and own-number connecting is still switched off in production.
- **What could break:** nothing functional. The change is words only.
