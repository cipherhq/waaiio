## 2026-12-10 — Rider dispatch slice D: rider web page, platform sign-in link, outbox deadline fix (switched off)

**What changed:**
- Slice C follow-ups (#1332 review):
  - `lib/rider-dispatch/outbox.ts`: a drain stops starting rows at the earlier of the lease deadline and the caller's own time budget (P2-1). This applies to the cron and to `drainSoon`.
  - `lib/rider-dispatch/outbox.ts`: a failed switch read is logged. A shop alert's `dashboard_only` reason is saved on the row. A comment notes that (id, attempts) is a fence, not a unique token.
  - `lib/rider-dispatch/server.ts`: a failed switch read in `riderDispatchOn` is logged.
  - `app/api/cron/rider-dispatch/route.ts`: the drain gets what is left of the run's budget, with no 5-second floor.
- Rider web (r9.1 F53–F57, F68, S23):
  - New `app/rider/page.tsx` and `components/rider/RiderWeb.tsx`: the page at waaiio.com/rider. It shows wording S-W60 – S-W75, in English only.
  - New `app/api/rider/login`, `login/status`, `session` and `action` routes.
  - New `lib/rider-dispatch/web.ts`, `web-http.ts` and `web-copy.ts`.
  - The rider signs in with a code sent to Waaiio's shared WhatsApp number and a Yes tap. The session lasts 12 hours, in a `__Host-` cookie, and no Supabase user is created.
  - Every database step goes through the M599 `svc_rider_web_*` and rider action functions. No migration.
- Platform sign-in link (X6): new `app/m/rider.login/[country]/[code]/route.ts`. It opens Waaiio's shared number for the country, pre-filled with `RIDER LOGIN <code>`.
- WhatsApp side:
  - `lib/rider-dispatch/inbound.ts`, `ids.ts` and `whatsapp-copy.ts`: `RIDER LOGIN <code>` on a shared number, the Yes/No prompt (S-W54) and Sign out all devices.
  - `outbox.ts`: sends the `rider_web_signed_in` outbox kind (S-W53).
- CI (`.github/workflows/ci.yml`):
  - New pinned step for `rider-web-session.pg.test.ts` (17 passed, 0 skipped), excluded from the generic runs.
  - The slice C pin goes from 19 to 21.
- Tests:
  - `rider-web-session.pg.test.ts` (real PostgreSQL) and `rider-web-ui.test.tsx` (rendered) are new.
  - `rider-dispatch-template-tap-webhook.test.ts` (webhook, switch off and on) is new.
  - Two new cases in `rider-dispatch-slice-c.pg.test.ts`.

**What it affects:** Nothing while `rider_dispatch_enabled` is off. With the switch off:
- every rider route answers 404;
- `/rider` is not found;
- `RIDER LOGIN` is left to the normal bot.

**What could break:**
- The drain now starts fewer rows when the caller's budget is short. Rows it does not start are released, with their attempt returned, for the next run.
- Rider web pages are English only for now; pcm, yo and ig are not built yet.
