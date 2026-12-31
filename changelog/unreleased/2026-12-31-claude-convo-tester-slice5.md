## 2026-12-31 — Conversation tester: the staging workflow and the hosted test checkout (#1665 slice 5, inert)

**What changed**
- `.github/workflows/bot-convo-tester.yml` (new). The workflow is started by hand only (`staging_url`, `deployment_sha`, `canary`), and only one run happens at a time. The automatic run after each staging deploy comes in its own PR after three hand-started runs.
  - The chats job may run for 20 minutes. It takes its three secrets from the `bot-convo-tester` environment, has a read-only token and installs dependencies with no install scripts. Before it starts, a guard refuses every variable on Staging QA's dangerous-secrets list, plus the live robot's tokens.
  - A separate issue job, with no environment and no secret, opens one issue per failing run, or notes the run on the open issue for the same build. A canary run never opens an issue.
- `scripts/bot-convo-tester/run.ts` (new) is the command the workflow runs.
  - Before the first message it refuses a non-staging target, a deployed build that is not the input SHA, and a missing key, token or phone number id. It also refuses any chat whose shop is not a QA shop or whose customer number is outside the reserved range.
  - It then runs the chats and writes the summary and the transcript artifact. A failing real run gets the issue title and at most one Owner WhatsApp alert. The exit code is 0 only for a passing run.
- `scripts/bot-convo-tester/checkout.ts` (new) pays a chat's link on the provider's hosted test checkout.
  - It uses only the published test cards, and only after it has proven test mode: Stripe by the `cs_test_` session, Paystack by a `pk_test_` key in Paystack's own traffic.
  - A declined card must show Stripe's decline message.
  - Requests to production Waaiio fail the payment, and other hosts can be read but never written to.
- `scripts/bot-convo-tester/chats.ts`: the canary chat c00. It runs only in a canary run and expects a button the bot never sends, so it must fail at step 1.
- `scripts/bot-convo-tester/report.ts`: the summary lists the turns a staging run skipped because they run in process only (c12's checkout expiry).
- Tests:
  - `lib/__tests__/bot-convo-tester-workflow-contract.test.ts` (7 tests);
  - `scripts/bot-convo-tester/__tests__/run.test.ts` (8 tests);
  - `scripts/bot-convo-tester/__tests__/payment-mode.test.ts` (9 tests);
  - one new canary test in `chat-set.test.ts`;
  - one new canary test in the in-process harness, which passes against the real bot. The harness CI count goes from 24 to 25.

**What it affects**
Test tooling only. Nothing runs until the Owner creates the `bot-convo-tester` environment and its secrets and starts a run. The capture switch stays off on staging until #1667.

**What could break**
- Paystack's hosted checkout fields are found by their labels. They have not been tried on a real Paystack page yet, so the first staging run may need a selector fix for c02. A failure there shows as a failed payment for c02; it is never a live charge, because test mode is proven first.
