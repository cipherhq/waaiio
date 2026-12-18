## 2026-12-18 — Shared-number voice notes (#1414)

- **What changed:** customers who have explicitly selected a merchant on the shared WhatsApp number can use voice for ordinary booking, ordering, reservations and eligible chat. The same approved provider and usage limits apply to dedicated and shared notes. Pending shop selections and card PIN questions require typed input without sending audio for transcription.
- **Files:** Meta webhook, BotService shared voice routing, voice adapter, existing flow/chat dispatch guards, M643 admission and rollback, and named database and behavioral tests.
- **Release:** apply reviewed M643 through the existing migration gate before enabling its application paths. Actual dedicated and shared WhatsApp voice certification requires the Owner's separately approved release test.
