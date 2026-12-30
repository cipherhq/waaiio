# Robot WhatsApp alerts: switch-on runbook (#1666 r5, shared with #1665)

The alert route (`POST /api/internal/robot-alert`) and the daily "robot stopped" check (inside the existing
`/api/cron/business-health` job) are built but **off**. They stay off until every step below is done, in this order.
Each step needs its own Owner OK through the coordinator. Nothing here runs on staging: staging and preview never get
these variables, so there the route always refuses and the check does nothing.

| Step | What | Owner OK | Done (date, by) |
|---|---|---|---|
| 1 | Apply M719 to production (`supabase/migrations/719_robot_alert_state.sql`, exact file) | | |
| 2 | Submit the two templates below on Waaiio's platform number; wait for Meta approval | | |
| 3 | Add the production variables below in Vercel, then redeploy | | |
| 4 | Add the matching robot tokens as GitHub Actions secrets (slice 3 workflows) | | |

## 1. Migration

Apply M719 only. Its rollback is `docs/ops/719-robot-alert-state-rollback.sql`. Until step 3 nothing calls it.

## 2. WhatsApp templates (Meta)

Submit on Waaiio's platform number. Both are utility templates in English (`en`). The wording is the Owner's approved
wording (Q5, option A) and must match `ROBOT_ALERT_TEMPLATES` in `lib/robot-alert/contract.ts` exactly.

| Template | Wording | Sample parameters |
|---|---|---|
| `waaiio_robot_failed` | Waaiio test robot: {{1}}. {{2}} of {{3}} checks failed on {{4}}. Report: {{5}} | Daily app robot · 2 · 14 · staging build 1a2b3c4 · a GitHub Actions run link |
| `waaiio_robot_stopped` | Waaiio test robot: {{1}} has not run since {{2}}. Please check GitHub Actions. | Daily app robot · 29 Dec 2026, 05:04 UTC |

There is no all-clear message. **Undo:** delete the templates.

## 3. Production variables (Vercel, production only)

| Variable | Meaning |
|---|---|
| `ROBOT_ALERT_WHATSAPP_TO` | The Owner's WhatsApp number that receives the alerts |
| `ROBOT_ALERT_TOKEN_LIVE_ROBOT` | Bearer token the live app robot sends |
| `ROBOT_ALERT_TOKEN_CONVO_TESTER` | Bearer token the conversation tester sends |

A token that is unset, empty or only spaces switches that robot's alerts off: the route refuses its reports, and for
the live robot the daily "stopped" check does nothing either. Without `ROBOT_ALERT_WHATSAPP_TO` the route refuses
every call and the daily check does nothing. **Undo:** remove the variables and redeploy.

## What the switch-on changes

- Each failed report sends at most one WhatsApp, and at most 3 per robot per rolling 24 hours. Reports are not
  matched by run: re-running a failed workflow reports again, and that send counts toward the same cap of 3.
- If the live robot has not reported for more than 30 hours, the daily business-health job sends one "stopped"
  warning for that gap. The check waits at most 10 seconds, then the job carries on; a failure or a timeout is
  reported to Sentry.
- Sends are recorded at platform scope, so no business is charged.
