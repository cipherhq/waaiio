## 2026-12-24 — Waaiio Delivery PR-5b: desk alerts, stop conditions, daily reconciliation, Owner report, customer "Report a problem"

Reconstructs the PR-5b delivery-desk operations layer fresh on current `main` (the old PR #1372 was stale: its migration 617 is already merged and its own migration sat far below the release lock). Only the genuinely 5b-new content is added; nothing from the merged PR-5a (M617) or the merged PR-6/manual-pay work is touched.

**What changed**

- **Migration `supabase/migrations/688_waaiio_delivery_alerts_stops.sql`** (new, renumbered from the old 618; above the highest merged 686). Adds seven deny-all RLS tables (`waaiio_delivery_alert_numbers`, `_desk_alerts`, `_alert_sends`, `_stops`, `_reconciliations`, `_owner_reports`, `_report_settings`), the `private.wda_*` / `wds_*` / `wdo_*` SECURITY DEFINER functions with their `public.svc_*` SECURITY INVOKER wrappers, the customer `wdo_customer_report` / `wdo_report_offer_queue` functions, job-event and outbox triggers, and restates `wd_quote_context` to add a `paused` blocker. The step-up `action_type` CHECK is rebuilt from the current (M682) list plus `delivery_stop_clear` and `delivery_report_settings` — no existing step-up action is dropped.
- **Rollback `docs/ops/688-waaiio-delivery-alerts-stops-rollback.sql`** (new). Refuses while a stop is open; otherwise drops the seven tables and functions, restores `wd_quote_context` to its M603 body, restores the action CHECK to the pre-688 (M682) list, and deletes unsent `wd_customer_report_offer` outbox rows. Run before any rollback of M617.
- **Catalog delta `supabase/catalog-deltas/688_waaiio_delivery_alerts_stops.json`** (oracle-generated).
- **Desk alerts / timer** — `lib/waaiio-delivery/desk-alerts.ts` (new): `runDeskTimer` runs stop checks every minute, reconciliation once a day, WhatsApp desk alerts (template only; a release sends nothing until wording is approved), the email backup (only to the address the DB returns), and the daily Owner report. `lib/waaiio-delivery/stops.ts` (new): stop-code helpers and report-settings step-up params.
- **Cron** — `app/api/cron/waaiio-delivery-desk/route.ts` (new, per-minute); registered in `vercel.json`. Runs even while the delivery switch is off so existing jobs still reconcile.
- **Admin desk** — `app/api/admin/waaiio-delivery/control/route.ts` (new: stops/clear, alert-number opt-in, report settings) and `admin/src/components/WaaiioDeliveryControls.tsx` (new), mounted on `WaaiioDeliveryDesk.tsx`.
- **Customer "Report a problem"** (Owner decision 2026-12-14, option A) — after the "delivered" message, inside the 24-hour window, one `[Report a problem]` button on the shop's number; the reply opens a list of report kinds. Wired through `lib/waaiio-delivery/jobs/{copy,inbound,sender}.ts` and the `wdc:` list-reply branch in `app/api/webhook/meta-cloud/route.ts`.
- **Step-up** — `lib/admin-step-up.ts` and `app/api/admin/step-up/prepare/route.ts` gain `delivery_stop_clear` and `delivery_report_settings`.

**Affected paths:** the delivery desk, the delivery outbox/customer-update sender, the admin step-up authorization list, the meta-cloud webhook's delivery branch, and the Vercel cron manifest.

**What could break:** the step-up `action_type` CHECK is replaced — it was rebuilt from the current list so every existing action remains valid; the rollback restores exactly that list. The webhook change widens the `wdc:` branch to also accept `list` replies; button replies are unchanged. `wd_quote_context` is restated additively (adds the `paused` blocker); the migration pins its M603 body first.

**Tests:** `lib/__tests__/waaiio-delivery-688.pg.test.ts` (real-PG, full replay, includes the rollback-exact and re-apply proof), plus `waaiio-delivery-desk-alerts.test.ts`, `waaiio-delivery-desk-cron.test.ts` and `waaiio-delivery-report-offer.test.ts`. CI runs the pg suite and a rollback redo-chain catalog proof via `scripts/ci-waaiio-delivery-688.sh`.
