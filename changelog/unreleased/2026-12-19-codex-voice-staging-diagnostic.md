## 2026-12-19 — Add staging-only voice diagnostic outcomes

- Identify the admitted WhatsApp voice attempt stage using fixed outcome codes and validated HTTP statuses, only on the explicitly identified staging deployment.
- Files: `lib/bot/voice-diagnostics.ts`, `lib/bot/dedicated-voice.ts`, `lib/bot/transcription.ts`, and the existing provider and signed-webhook voice regression tests.
- Affects staging runtime diagnostic logs. Existing media limits, provider calls, admissions, settlement, private chat retention, customer replies and production logs remain unchanged. Diagnostic output excludes customer content, credentials, transport identifiers and provider error bodies; staging deployment identity must match for any outcome to be logged.
