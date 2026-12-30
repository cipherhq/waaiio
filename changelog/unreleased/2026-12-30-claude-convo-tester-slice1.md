## 2026-12-30 — Conversation tester slice 1: runner core (inert)

- **What changed:** first slice of the WhatsApp conversation tester (#1665 r7). Nothing runs it yet: no workflow and no app route call this code.
  - `lib/bot-capture/reserved-range.ts`: one normaliser and range check for the fictional numbers +1 202 555 0100–0199. The tester owns 0100–0189 and the live robot owns 0190–0199. It matches the normalised value exactly. The capture switch and read-back in later slices will use the same module.
  - `scripts/bot-convo-tester/`:
    - `payload.ts` builds and signs one customer message (text, button tap, list-row pick) the way Meta delivers it.
    - `match.ts` matches button and list-row IDs exactly and wording loosely, and checks the "Powered by Waaiio" footer.
    - `guards.ts` limits runs to the staging target, the exact deployed SHA, the four QA shops and fixed reserved customer numbers. It reuses `scripts/robot/target-guard.ts` and `scripts/qa-shops/shops.ts`.
    - `runner.ts` handles fixed chat order, "exit" reset, settle and timeout, blocked dependants, and seeded items found by ID across list pages.
    - `report.ts` builds the run summary, the reserved-numbers-only artifact and the issue title. It sends at most one Owner alert through the existing robot-alert contract and `postAlert`; canary runs send none.
- **What it affects:** nothing at runtime. No production path, migration, workflow or secret is changed.
- **What could break:** nothing today. The later capture switch must use `inCaptureRange` from this module so the tester and the server agree on which numbers are captured.
