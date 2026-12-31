## 2026-12-30 — Conversation tester slice 2: staging capture switch and store (M720, inert)

- **What changed:** second slice of the WhatsApp conversation tester (#1665 r7). It ships switched off.
  - `supabase/migrations/720_bot_capture_store.sql`: a new table `private.bot_captures` with RLS on and no policies. It accepts only recipients in +1 202 555 0100–0199. Two SECURITY INVOKER functions, `record_bot_capture` and `read_bot_captures`, have public wrappers that only `service_role` can run. A write purges rows older than 7 days. Each row also stores the tester run id and the business id when they are known. A read returns one exact recipient, after a cursor and optionally since a timestamp, 200 rows at most. The rollback is `docs/ops/720-bot-capture-store-rollback.sql`.
  - `lib/bot-capture/capture-switch.ts` and `lib/channels/meta-cloud.ts` (`callApi`): a `/messages` send is stored instead of being sent to Meta only when all three of these hold:
    - the recipient is in the reserved range;
    - `WHATSAPP_CAPTURE_STAGING` is exactly `on`;
    - the server's own Supabase ref is the staging ref.
    Anything else goes to Meta as before. A production server that has the variable set logs an error and raises one Sentry alert.
    A captured template keeps what the customer would read: its name in `header`, its body values in `text` (so a login code can be read back), its header text values in `footer` and its button values in `buttons`.
  - `lib/bot-capture/capture-context.ts`: request-scoped labels for a captured send (Owner decision on #1700). The webhook (`app/api/webhook/meta-cloud/route.ts`) takes the run id from the tester's signed inbound message id (`wamid.convo-tester.<runId>.<random>`) for each message. `MetaCloudSender` adds the business it is bound to around each provider call. Only the capture switch reads them.
  - `lib/supabase/project-refs.ts`: the staging and production refs now live in one module. `e2e/fixtures/staging-guard.ts` re-exports them.
  - `lib/channels/message-sender.ts`: a captured send releases its message reservation at once. It is never charged.
  - `lib/channels/delivery-wait.ts`: a captured id is never waited on.
  - `scripts/bot-convo-tester/report.ts` takes reviewer notes from slice 1:
    - a canary counts as caught only at step 1 or later and never on a runner error;
    - the artifact redacts string values only;
    - numbers written with spaces or dashes are redacted too;
    - a normal run that contains c00 sends no alert and says why.
  - The CI job "Catalog oracle" has a new step that runs the M720 DB test.
- **What it affects:** with the variable unset (every environment today), nothing changes. Every send goes to Meta exactly as before. M720 is not applied anywhere yet.
- **What could break:** if M720 is missing on staging while the switch is on, a captured send fails and is never sent to Meta. Raw-`fetch` senders (ten edge functions and two app paths) are not captured. A reserved number that reaches one of them is refused by Meta.
