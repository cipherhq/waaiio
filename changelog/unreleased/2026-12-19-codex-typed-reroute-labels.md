## 2026-12-19 — Accept typed flow-switch confirmation labels

- Changed `lib/bot/flows/executor.ts` to recognize the displayed localized affirmative label during a pending flow-switch confirmation, alongside the existing button and bare affirmative inputs.
- Updated `lib/bot/__tests__/slice-559-executor-reroute.test.ts` to cover the displayed labels, existing confirmation paths, and recovery behavior.
- Affects customer flow transitions in the WhatsApp bot. The regression surface is localized affirmative handling and the existing pending-switch transition. Capability revalidation and session write safeguards are unchanged.
