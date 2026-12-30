## 2026-12-30 — Live app robot, slice 3a: daily robot workflow (J3 production pages), reporter and shared helpers; slice 2 review fixes

- **What changed:**
  - **Workflow.** New `.github/workflows/live-robot.yml` (#1666 r5), daily at 05:00 UTC plus manual. The 05:00 UTC timer stays off until the repository variable `LIVE_ROBOT_SCHEDULE_ON` is `true`. This slice runs J3 only: it opens Waaiio's own production pages (home, pricing, sign-in, directory) and the health check, read-only. A request guard aborts any non-GET request to a Waaiio host; its allowlist is empty.
  - **First-run evidence (F11).** J3 writes every non-GET request the public pages send, as method, origin and path only, to a file. The workflow prints them in the run's summary page under "J3 non-GET requests". A label not in that strict form is counted, not shown, so no query, fragment or personal value can reach the page. Every robot job installs without install scripts.
  - **Reporter.** A reporter sends one report per run to the alert route. A run where everything passed sends a heartbeat, which never sends a WhatsApp. A run with any failure sends one alert naming every failing check. A pass on the single retry counts as passed. Only check ids and pass/fail leave the test job; the raw Playwright report is deleted, never uploaded.
  - **Shared helpers** for the conversation tester (#1665): the published test cards, given out only after the checkout is proven to be in test mode (live keys are refused), and the robot's reserved phone slice +1 202 555 0190–0199.
  - **Slice 2 review fixes:**
    - The "robot stopped" check reports its failures to Sentry, does nothing while the live robot's token is unset, and the business-health job waits at most 10 seconds for it.
    - `hasBearerSecret` treats a whitespace-only secret as unset.
    - The route is now listed in the API route inventory.
    - The runbook wording matches the code.
- **Files:**
  - Workflow and robot: `.github/workflows/live-robot.yml`, `e2e/robot/playwright.robot.config.ts`, `e2e/robot/production-pages.spec.ts`, `scripts/robot/report.ts`, `scripts/robot/report-run.ts`, `scripts/robot/production-guard.ts`, `scripts/robot/phone.ts`, `scripts/robot/test-cards.ts`.
  - Tests: `scripts/robot/__tests__/report.test.ts`, `scripts/robot/__tests__/guards.test.ts`, `scripts/robot/__tests__/workflow.test.ts`.
  - Review fixes: `lib/robot-alert/stopped-check.ts` (and its test), `app/api/cron/business-health/route.ts`, `lib/cron-auth.ts`, `app/api/internal/robot-alert/__tests__/route.test.ts`, `docs/audit/cap-001/api-routes.json`, `docs/audit/cap-001/manifest.json`, `docs/runbooks/robot-alert-rollout.md`.
- **Affects:**
  - Nothing runs until the Owner says yes to each runbook step: the `live-robot` environment and its secret, the first manual run, then the timer.
  - Any cron or internal route whose secret is only whitespace now refuses every call, where before a matching all-space bearer would pass.
- **What could break:** if a production public page starts sending a POST to a Waaiio host (for example page analytics), J3 fails and an alert is sent. Review the request and allowlist it with a reason, or fix it.
