## 2026-12-14 — Waaiio Delivery PR-5b: desk alerts, stop conditions, reconciliation and Owner report (M618), switched off

- **What changed:**
  - Desk alerts: each Waaiio Delivery job event raises one alert on the desk. It goes by WhatsApp (template `waaiio_delivery_desk_alert`, not yet submitted to Meta) to opted-in, confirmed admins on call for that city, from Waaiio's own number. A release shows on the desk and in the email only, never on WhatsApp (Owner decision 2026-12-14, option B: WhatsApp is for problems only).
  - Email: alert backups and the daily Owner report go only to the address an admin sets on the desk page. There is no default recipient: with no address set, nothing is emailed, and stops are still recorded and shown.
  - Stop conditions: the desk can stop the pilot (SC2/SC7/SC8). The per-minute desk timer stops it on too many claims, refunds or no-rider orders (SC4/SC5/SC6), or on a daily money check mismatch (SC1). While a stop is open, no new quote offers Waaiio Delivery; live jobs finish. Restarting needs an admin, a step-up code and a reference to the Owner's OK.
  - Report a problem (customer): after "delivered", inside the customer's 24-hour window only, one follow-up "Anything wrong with order {ref}?" with a [Report a problem] button. The list (Not delivered, Damaged, Wrong item, Something else) records one claim task and alerts the desk.
  - Admin: alert-number opt-in with a one-time code; report email, time and time zone (step-up).
- **Files:**
  - `supabase/migrations/618_waaiio_delivery_alerts_stops.sql` and `docs/ops/618-waaiio-delivery-alerts-stops-rollback.sql`.
  - `lib/waaiio-delivery/desk-alerts.ts`, `lib/waaiio-delivery/stops.ts`, `lib/waaiio-delivery/jobs/{copy,inbound,sender}.ts`.
  - `app/api/cron/waaiio-delivery-desk/route.ts` with `vercel.json`, `app/api/admin/waaiio-delivery/control/route.ts`, `app/api/admin/step-up/prepare/route.ts`, `lib/admin-step-up.ts`, `app/api/webhook/meta-cloud/route.ts` (list replies for `wdc:`).
  - `admin/src/components/WaaiioDeliveryControls.tsx` and `admin/src/pages/WaaiioDeliveryDesk.tsx`.
  - Tests (`waaiio-delivery-618.pg`, `waaiio-delivery-desk-cron`, `waaiio-delivery-desk-alerts`, `waaiio-delivery-jobs-inbound`), the CI step, the M617 rollback chains, the catalog delta and `docs/MIGRATION_REGISTRY.md`.
  - Switch off (follows PR-5a's wind-down, Owner default awaiting decision): the desk timer keeps running and a customer's report is still recorded, so jobs that already exist keep reaching the desk and the money is still reconciled.
- **What it affects:** Waaiio Delivery only, behind `waaiio_delivery_enabled` (off). Shops' own riders are unchanged.
- **What could break:**
  - Waaiio Delivery quotes stop while a stop condition is open (by design).
  - Rolling M617 back now needs M618 rolled back first.
  - The pool outbox now sends claimed rows oldest first.
