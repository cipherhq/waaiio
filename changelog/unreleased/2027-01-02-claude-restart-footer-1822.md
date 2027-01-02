## 2027-01-02 — Typed "restart" after a chat ends, and the menu footer language on page 2 and later (#1822)

- **What changed:**
  - **(a)** With no chat open, a typed restart word ("restart", "start over", or the translations in `inbound-command-normalization`) now does what "menu" does: back to the customer's business, or the list of businesses they used before. Before, it searched the directory for "restart" ("No exact match for 'restart'"), although the footer says "menu (restart)".
  - **(b)** The navigation footer on lists and buttons sent after a step change, or re-sent after a failed answer, now uses the customer's language. Before, it was always English: page 1 of the Pidgin menu said "exit (comot)" and page 2 said "exit (leave)". This affected every non-English customer.
- **Files:**
  - `lib/bot/bot.service.ts`: the stale next-steps branch also takes the restart words.
  - `lib/bot/flows/executor.ts`: `sendMessages` has an optional `footerSession`, used only for the footer's language. The 7 sends that pass no session (so their already-localized prompts are not translated again) now pass the session for the footer.
- **Affects:** only the footer text, and only typed restart words when no chat is open. Prompt translation is unchanged: those sends still make no LLM translate call (tested).
- **Could break:** nothing else reads `footerSession`. An English customer's footer is unchanged (tested).
- **Tests:**
  - `lib/bot/flows/__tests__/footer-language-1822.test.ts` (7): step change, pages 2 and 3, the wrong-answer re-prompt, the choice prompt, no translate call, and English unchanged. 4 fail without the fix.
  - `lib/__tests__/stale-next-steps-button.test.ts` (+4 restart cases, which fail without the fix).
