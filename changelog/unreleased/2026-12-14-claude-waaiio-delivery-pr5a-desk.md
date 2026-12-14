## 2026-12-14 — Waaiio Delivery PR-5a: job lifecycle and dispatch desk (M617), switched off

- **What changed:** Waaiio Delivery jobs (`pool_order`) now have one state machine in the private schema (M617). It covers:
  - job creation on a paid Waaiio Delivery order, with the "ready" timer and the 30-minute release rule;
  - desk offers and the rider's Accept or No thanks on WhatsApp from Waaiio's own number;
  - courier booking, and pickup and delivery codes with lock-outs;
  - the customer's no-rider choice (pick up myself or get my fee back), with the default applied when the customer can't be asked;
  - automatic delivery-fee refunds;
  - rider earnings on delivered, cancel and goods-back;
  - lost or damaged claims, recorded only. Shop compensation waits for an Owner decision, marked by a TODO hook.

  Other parts of this change:
  - A new admin page, **Delivery desk** (`/waaiio-delivery/desk`), lists desk tasks and live jobs. Outcome and money actions need a step-up (new type `delivery_desk_action`).
  - A one-minute cron, `/api/cron/waaiio-delivery-jobs`, runs the timers, the refunds and the pool outbox.
  - The order-status routes return the W-D24 refusal for Waaiio-delivered orders.
  - The webhook routes pool rider taps and codes on shared numbers, and customer no-rider taps on any number.
- **Files:**
  - `supabase/migrations/617_waaiio_delivery_desk.sql` and its catalog delta, plus `docs/ops/617-waaiio-delivery-desk-rollback.sql`;
  - `lib/waaiio-delivery/jobs/*` and `lib/waaiio-delivery/desk-step-up.ts`;
  - `app/api/admin/waaiio-delivery/desk/route.ts` and `app/api/cron/waaiio-delivery-jobs/route.ts`;
  - `app/api/webhook/meta-cloud/route.ts`, `app/api/orders/{update-status,bulk-update-status,tracking}/route.ts` and `lib/auth/platform-whatsapp.ts` (`sendPlatformMessage`);
  - the step-up action lists, `vercel.json`, and the admin desk page, route, menu and permission;
  - `.github/workflows/ci.yml`: a new M617 real-PG step, 617 in the rollback chains, and exclusions from the main and P0 runs;
  - `docs/MIGRATION_REGISTRY.md`.
- **What it affects:** Waaiio Delivery jobs only. Everything stays behind the platform switch `waaiio_delivery_enabled`, which is off.
  - Shops' own riders (rider dispatch step 1) behave the same. Regression tests compare the step-1 functions with their pre-617 copies, pinned by md5.
  - Templates `waaiio_delivery_no_rider` and `waaiio_delivery_refund` are in code only and have not been submitted to Meta.
- **What could break:**
  - The step-1 functions that now hand `pool_order` jobs to the new state machine: `dispatch_reconcile`, the shop's job controls, the rider's Accept, the pickup hand-over and the outbox claim.
  - The orders status guard on Waaiio-delivered orders.
  - The webhook's early routing of `wdj:`/`wdc:` taps and 4-digit codes on shared numbers. Codes are skipped while a card PIN is awaited.
