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
| 4 | Create the GitHub environment `live-robot` and add the live robot's token to it (section 4) | | |
| 5 | Create the four QA shops on staging with `scripts/qa-shops/seed.ts --apply` (section 5) | | |
| 6 | Put the inbox provider's IMAP host on `ROBOT_INBOX_ALLOWED_HOSTS` in a reviewed PR, then add J2's staging login and inbox secrets to `live-robot` (section 5) | | |
| 7 | First manual run of `Live app robot` (J2 on staging and J3 on production, both run every time); post J3's non-GET request list on #1666 | | |
| 8 | Switch on the daily timer: repository variable `LIVE_ROBOT_SCHEDULE_ON` = `true` | | |

**Do not dispatch the workflow before steps 4–6 are done.** Every run runs every journey (F1). J2 has no shops or
secrets before steps 5 and 6, so it fails closed and a real failure alert goes out, using one of the 3 alerts per 24
hours.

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
  reported to Sentry. A timed-out check can lose that gap's WhatsApp warning (the gap may already be claimed when
  the send is cut off), so a `robot_stopped.timeout` event in Sentry means: look at the robot's runs yourself.
- Sends are recorded at platform scope, so no business is charged.

## 4. GitHub (live robot)

- **First** create the environment `live-robot` and set its deployment branches to `main` only. **Only then** add the
  secret `ROBOT_ALERT_TOKEN_LIVE_ROBOT` (the same value as the Vercel production variable). Only the workflow's report
  job names this environment; the J3 job holds no secret.
- Repository variable `LIVE_ROBOT_SCHEDULE_ON`: while it is anything but `true`, the 05:00 UTC timer does nothing. Manual
  runs always run. **Undo:** set it to `false`.
- After the first manual run (step 7), post on #1666 the names (not values) of the `live-robot` environment's secrets and its
  branch rule, and the "J3 non-GET requests" list from the run's summary page (method, origin and path only; any
  label not in that safe form is counted, not shown). Any request found there is
  reviewed and added to `PRODUCTION_WRITE_ALLOWLIST` with a reason, or fixed. The list is expected to stay empty.

## 5. Staging QA shops and J2 (salon booking)

- **QA shops (staging only).** Dry run first: `npx tsx scripts/qa-shops/seed.ts` prints the plan and writes nothing.
  Then, with the staging Supabase URL, the staging service key and one owner email and password per shop
  (`QA_<KITCHEN|SALON|BOUTIQUE|LOUNGE>_OWNER_EMAIL` / `_PASSWORD`, Owner-controlled addresses), run it with `--apply`.
  It refuses production and any database without the staging shared number, never overwrites a row, and can be run
  again safely. QA Kitchen is Pro and QA Salon Premium by one seeded `subscriptions` row each (Owner decision
  2026-12-30). All four start on the Waaiio-owned payment route. QA Boutique becomes merchant-connected only after the
  Owner connects a Stripe test account through staging's own connect flow.
- **Inbox host (fixed in code).** J2 connects only to a host on `ROBOT_INBOX_ALLOWED_HOSTS` in
  `scripts/robot/inbox.ts`. The list is empty until the Owner names the inbox provider and a reviewed PR adds its IMAP
  host (for example `imap.gmail.com`). Until then J2 fails closed. The repository variable `ROBOT_INBOX_HOST` must
  then be that same host.
- **J2 secrets** in the `live-robot` environment: `ROBOT_QA_SALON_EMAIL` and `ROBOT_QA_SALON_PASSWORD` (QA Salon's
  staging owner login), and `ROBOT_INBOX_USER` and `ROBOT_INBOX_APP_PASSWORD` for the Owner's inbox (Q6 = A). An app
  password is a full mail credential for that mailbox: it can usually read **and send** mail, and it is not limited
  to reading. The robot itself only opens INBOX read-only, reads envelopes and logs out. The password lives only in
  the `live-robot` environment and reaches only J2's run step. Each run books with its own `+run<id>` address on
  that inbox. **Undo:** revoke the app password with the provider and delete the secrets. J2 then fails closed and
  the run alerts.
