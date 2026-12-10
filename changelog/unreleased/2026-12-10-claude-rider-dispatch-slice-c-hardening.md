## 2026-12-10 — Rider dispatch slice C hardening: outbox sends each message once, narrower guard exemption, switched off

**What changed:**
- `lib/rider-dispatch/outbox.ts` (S8, sent once):
  - A runner starts a row only while its claim has at least 30 seconds of lease left. It gives back the rows it won't start, and their attempt is returned.
  - A row is completed only if the claim is still this runner's. The claim is identified by the row's `attempts`, which each claim raises by one. This is one conditional `UPDATE` on `delivery_outbox` with the same outcome as M599 `dispatch_outbox_complete`.
  - The drain itself reads `rider_dispatch_enabled`, whoever calls it.
  - Errors from `svc_dispatch_record_send` are handled. The call is tried twice, then logged. A message that is already out is never sent again. A failed "offer failed" record makes the row run again.
- `lib/rider-dispatch/inbound.ts`:
  - The webhook's daily-limit exemption for typed rider words and four digits now uses the handler's own claim rules on the inbound number (r9.1 S14). A `riders` row alone no longer exempts a message.
  - S-W11e and S-W17b name the rider's live job. They now come from that job's shop, or from Waaiio, and never from another shop's number.
- `app/api/webhook/meta-cloud/route.ts`:
  - The inbound channel id is passed to the pre-check.
  - Rider dispatch template taps are read only while the switch is on.
- `app/api/cron/rider-dispatch/route.ts`:
  - Failed job and shift ticks are logged.
  - Check-ins get at most a third of the run.
- `lib/rider-dispatch/customer-updates.ts`: `queueCheckIns` pages through every live job, 200 at a time, inside a time budget.
- `lib/rider-dispatch/ready.ts`: if the batch read of jobs fails, each order is asked on its own, so one failed read no longer holds back the whole batch's "ready for pickup" text.
- Tests:
  - new `rider-routing-order.test.ts`: the real `BotService.handleMessage` hook order, and a customer message unchanged with dispatch on vs off.
  - new `rider-dispatch-slice-c-hardening.test.ts`.
  - The slice C handler and PostgreSQL tests are extended. The PostgreSQL file goes from 13 to 19 tests, and its CI pin is updated.

**What it affects:** nothing while `rider_dispatch_enabled` is off. While it's on: the outbox sender, the timer, the Ready routes' dispatch step, and the webhook's guard exemption for rider messages.

**What could break:**
- A drain that runs past 30 seconds of its claim now gives rows back instead of sending them. They go out on the next drain, usually the next minute's timer.
- An offer whose message id can't be stored still goes out once, but taps on it are refused until it times out (logged).
- No migration. Template provisioning while the switch is off is unchanged on purpose, because the templates need Meta approval before go-live.
