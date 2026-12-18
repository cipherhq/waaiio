## 2026-12-17 — Keep old WhatsApp directory taps out of merchant flows (#1415)

- `lib/bot/bot.service.ts` keeps a repeat tap for the open business in the current conversation. Other expired directory taps use the existing directory guidance. Valid results still pass the current picker and eligibility checks.
- The change applies to directory button and list taps on shared numbers. `lib/bot/__tests__/directory-flow.test.ts` covers a valid selection, a repeat tap, and an expired selection with and without another merchant conversation open.
