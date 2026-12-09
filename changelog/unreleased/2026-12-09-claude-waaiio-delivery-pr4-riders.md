## 2026-12-09 — Waaiio Delivery PR-4: pool riders, sign-up, approval, bank changes and earnings ledger (M605), switched off

**What changed:**
- `supabase/migrations/605_waaiio_delivery_riders.sql`: the database part, described in full in `docs/MIGRATION_REGISTRY.md` (605).
  - Six new tables: pool status, rider terms, applications, documents, payout accounts and an earnings ledger.
  - A private `rider-documents` bucket.
  - 22 checked functions with their service wrappers.
  - Two new admin step-up actions.
  - ID number, NIN and bank account are stored only as their last 4 digits plus a keyed HMAC.
- Rollback: `docs/ops/605-waaiio-delivery-riders-rollback.sql`.
- `lib/waaiio-delivery/riders/`:
  - identity checks and the name match;
  - Paystack bank list, resolve account and transfer recipient, using `PAYSTACK_RIDER_PAYOUT_SECRET_KEY` and failing closed without it;
  - photo checks and storage, retention, step-up parameters and wording;
  - the WhatsApp handler for RIDER JOIN, its answers and photos, BANK, and YES/NO.
- `app/api/webhook/meta-cloud/route.ts`: on Waaiio's shared numbers only, a rider message goes to that handler before the bot. While `waaiio_delivery_enabled` is off, the only cost is one cached setting read.
- New admin route `app/api/admin/waaiio-delivery/riders/route.ts`.
  - Admin + operations: desk sign-up, photos, NIN check, approve / ask for more / reject, pause / suspend / remove.
  - Admin + finance: bank change decision and earning correction, both with a step-up.
  - Admin only: rider terms, with a step-up.
- Rider notices after a saved decision: approved (W-D62), rejected, ask for more, and bank change approved or rejected. They are sent from Waaiio's platform number by the new `sendPlatformText` in `lib/auth/platform-whatsapp.ts` (platform scope; Waaiio pays). Plain messages arrive only inside WhatsApp's 24-hour window, so the admin page tells the desk to call the rider when one fails.
- `app/api/cron/data-retention/route.ts`: deletes rider photos when they are due. That is 30 days after a rejected or abandoned sign-up or after the photo was replaced, and 12 months after a rider is removed.
- `lib/admin-step-up.ts` and `app/api/admin/step-up/prepare/route.ts`: the two new step-up actions.
- Admin app:
  - new page `admin/src/pages/WaaiioDeliveryRiders.tsx`, "Delivery riders" under Sales & bookings;
  - `permissions.ts`, `navMap.ts` and `routes.tsx` updated;
  - the pinned menu test now counts 64 pages.
- CI (`.github/workflows/ci.yml`):
  - a new M605 step with 29 pinned tests and a rollback proof;
  - the M598 and M603 rollback proofs now roll M605 back first and reapply it last;
  - the new pg test is excluded from the plain unit run.
- `lib/__tests__/rider-dispatch-599.pg.test.ts`: its rollback test rolls back M605 first.

**What it affects:** nothing for any shop, customer or rider until the Owner switches `waaiio_delivery_enabled` on and rider terms are published. Earnings are recorded only; no payout exists (PR-6).

**What could break:**
- The webhook now calls one more handler for shared-number messages. It is wrapped in try/catch, skipped for audio and when time is short, and it answers only RIDER JOIN, BANK, YES/NO to a waiting bank change, or a rider with an open sign-up.
- Rolling back M603 now requires rolling back M605 first.
