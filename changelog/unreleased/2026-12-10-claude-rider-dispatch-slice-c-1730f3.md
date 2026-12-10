## 2026-12-10 — Rider dispatch step 1, slice C: WhatsApp rider handler, outbox sender, timer and customer delivery updates, switched off

**What changed:**
- New `lib/rider-dispatch/` modules (no migration; everything runs through the M599 `svc_*` wrappers):
  - `inbound.ts`: the WhatsApp handler. It covers rider words (On duty, Off duty, Leave), `rdr:` / `rdr_inv:` / `rdr_cu:` button taps, RIDER JOIN <code>, the four-digit delivery code (a card PIN step always wins), and the owner's ADD RIDER conversation. It also has the rider part of STOP.
  - `outbox.ts`: sends what `delivery_outbox` holds to riders. Taps are recorded through `svc_dispatch_record_send`.
  - `customer-updates.ts`: delivery updates to customers. This is the only file allowed to bill as `delivery_update`.
  - `ids.ts`, `whatsapp-copy.ts`, `recipients.ts`, `job-view.ts`, `localize.ts`, `time.ts`, `ready.ts`: support code for the modules above.
- New `app/api/cron/rider-dispatch/route.ts`, run every minute through `vercel.json`. It ticks due jobs and shifts, queues the customer check-in, and drains the outbox.
- `lib/bot/bot.service.ts`: two hooks.
  - The rider handler runs after `txupdates_` and before the updates opt-in tap.
  - The rider STOP step runs after the existing STOP reply.
  - Neither runs for internal calls.
- `app/api/webhook/meta-cloud/route.ts` and `lib/messaging/customer-message-guard.ts`:
  - Messages the rider handler claims are not limited by the customer reply guard.
  - Rider invite and Track template buttons are now read.
- `app/api/orders/update-status/route.ts` and `bulk-update-status/route.ts` (F39): when an order is marked Ready, dispatch runs first. An order with a dispatch job gets no "ready for pickup" text.
- `app/api/delivery/orders/[orderId]/route.ts` and `app/api/handover/route.ts`: after a successful action, the queued messages are sent at once.
- `lib/channels/provision-templates.ts`: three utility templates, `rider_invite`, `delivery_on_the_way` and `delivery_completed`.
- Tests:
  - `lib/__tests__/rider-dispatch-slice-c-handler.test.ts` (unit).
  - `lib/__tests__/rider-dispatch-slice-c.pg.test.ts` (real PostgreSQL), with its own CI step: 13 tests, 0 skipped.
  - The fair-use allowlist test now lists `delivery_update`.

**What it affects:** Nothing while `rider_dispatch_enabled` is off.
- Each entry point reads the setting first. The bot path keeps the answer for 30 seconds.
- The timer returns `{enabled:false}`.

**What could break:**
- The two bot hooks, if the switch read or the rider lookup ever throws. Both are caught, and the bot then carries on unchanged.
- F39 suppression on Ready. It only applies when the switch is on.
