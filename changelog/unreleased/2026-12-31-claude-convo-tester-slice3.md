## 2026-12-31 — Conversation tester slice 3: capture read-back endpoint (staging only, inert)

- **What changed:** the third slice of the WhatsApp conversation tester (#1665 r7 S5). It adds a new route, `app/api/internal/bot-captures/route.ts`, which the two staging robots use to read back the bot replies the capture switch stored (M720). It checks in this order:
  - **Staging only (404 otherwise):** the server must be the staging project, using the same hard-coded Supabase-ref check as the capture switch, now exported as `isStagingServer()` from `lib/bot-capture/capture-switch.ts`. This is decided before any token is checked.
  - **Both tokens configured (503 otherwise):** `BOT_CAPTURE_READ_TOKEN_CONVO_TESTER` and `BOT_CAPTURE_READ_TOKEN_LIVE_ROBOT` must both be set and must differ, or the endpoint refuses to serve.
  - **A valid token (401 otherwise):** the token is compared in constant time.
  - **The robot's own numbers (403 otherwise):** each token reads only its robot's numbers, 0100–0189 for the convo tester and 0190–0199 for the live robot.
  - **The request:** a POST body names one number, which is normalised once and matched exactly. It can also give `since` and `after_id`, and the response is at most 200 rows.
- **What it affects:** nothing changes until M720 is applied to staging and both read tokens are set there, which are Owner gates. On production the route always answers 404.
- **What could break:** if the read tokens are missing or equal on staging, the robots get 503 and cannot read their replies. If M720 is missing, they also get 503.
