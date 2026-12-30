## 2026-12-30 — Live app robot, slice 3b: J2 salon booking on staging, QA-shop seed, inbox reader

- **What changed:**
  - **J2** (#1666 r5 F3): a customer books QA Salon's deposit service on staging, proves the email with the code Waaiio sends (read from the Owner's inbox, this run's own `+run<id>` address), pays the deposit with Stripe's published test card, and the merchant sees the deposit paid. Before the first write J2 checks the exact staging origin, the deployed build (release identity, exact SHA, staging database) and that the shop is QA Salon by id and name. Requests to production Waaiio are aborted and fail the run.
  - **Workflow.** A J2 job in the `live-robot` environment, installed without install scripts. Its four secrets are referenced by name on the run step only. The report covers J2 and J3 and names the staging build.
  - **Inbox reader** on `imapflow` 2.15.1 (dev dependency, pinned exactly), used only by the robot. It connects only to an IMAP host on the fixed in-code list `ROBOT_INBOX_ALLOWED_HOSTS`, which stays empty, so J2 fails closed, until the Owner's provider is added in a reviewed PR. It reads envelopes from Waaiio's sender to this run's address, read-only, and logs out on every path.
  - **QA-shop seed** (#1665 S8): `scripts/qa-shops/seed.ts` creates QA Kitchen, QA Salon, QA Boutique and QA Lounge on staging the way sign-up does. Pro and Premium come from one seeded `subscriptions` row each (Owner decision 2026-12-30). All four start on the Waaiio-owned route; no connected account is faked.
  - **Target guard:** the four QA shops have fixed ids; J1 and J2 refuse every other shop.
- **Files:**
  - Robot: `e2e/robot/salon-booking.spec.ts`, `scripts/robot/inbox.ts`, `scripts/robot/staging-journey-guard.ts`, `scripts/robot/target-guard.ts`, `.github/workflows/live-robot.yml`, `package.json`, `package-lock.json`.
  - Seed: `scripts/qa-shops/shops.ts`, `scripts/qa-shops/seed.ts`.
  - Tests: `scripts/robot/__tests__/inbox.test.ts`, `scripts/robot/__tests__/staging-journey-guard.test.ts`, `scripts/robot/__tests__/target-guard.test.ts`, `scripts/robot/__tests__/workflow.test.ts`, `scripts/qa-shops/__tests__/seed-guard.test.ts`, `scripts/qa-shops/__tests__/seed-db.test.ts`.
  - CI: `.github/workflows/ci.yml` (new step "QA-shop seed (full replay, PG17)"), `scripts/ci-main-app-tests.sh`.
  - Runbook: `docs/runbooks/robot-alert-rollout.md` (steps 5–8 reordered so the shops and J2's secrets come before the first manual run, and section 5).
- **Affects:** nothing runs until the Owner says yes: creating the QA shops on staging, J2's secrets, and the next manual run. The app's own code is unchanged.
- **What could break:** a change to the booking page, the merchant bookings list, or Stripe's hosted checkout fields can make J2 fail and alert. Fix the spec, not the guard.
