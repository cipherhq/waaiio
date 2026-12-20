## 2026-12-20 — Make active flow navigation visible and fix queue commands

- Reuse the approved business-main-menu navigation in PR #1458. The shared Custom Flow engine now shows a Back and Cancel instruction in active menu and question footers, and on text-only search, date and retry prompts. The builder live and interactive previews show the same guidance.
- Existing merchant choices, the three-button and ten-row limits, saved answers, and the existing meaning of Back and Cancel are preserved. Main menu leaves the flow for the business menu; Back starts the flow again; Cancel closes it. Tests preserve answer and routing behavior and cover full menus and typed exit.

- `lib/bot/flows/executor.ts` now adds the existing localized navigation hint to known safe pre-transaction text prompts, preserving interactive options, merchant-authored copy, and payment-sensitive prompts.
- Queue name entry uses the existing Back history handler in `lib/bot/handlers/escape-hatches.ts`. The queue flow and its scoped BotService input routing accept an explicit Leave queue action; ordinary Exit and Leave remain conversation navigation. Focused tests cover the existing queue mutation scope, ordinary exits, and saved-name behavior.
