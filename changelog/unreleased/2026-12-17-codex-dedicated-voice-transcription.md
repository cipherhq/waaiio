## 2026-12-17 — Dedicated WhatsApp voice transcription and private chat audio (#1414)

- **What changed:** eligible dedicated and own-number voice notes use the approved speech-to-text provider, an atomic per-message admission and usage ledger (M639), and the existing merchant-scoped bot text journeys. Unsupported or unreadable audio receives guidance, and authorized human chat keeps private playable recordings under the agreed retention policy.
- **Files:** Meta webhook, transcription/voice adapter, BotService, private audio retention and cron, M639 migration, release and privacy documentation, and dedicated webhook, quota, voice input and chat tests.
- **What it affects:** dedicated voice messages and private chat audio retention; the shared-number transcription change follows dedicated staging certification. Existing ordinary typed, interactive and protected payment/consent flows retain their input requirements.
- **What could break:** unsupported recording types or unavailable transport/provider credentials receive a safe fallback. The new ledger, environment-specific provider configuration, migration and dedicated staging evidence are required before enabling the feature.
