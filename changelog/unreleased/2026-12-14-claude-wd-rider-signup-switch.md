## 2026-12-14 — Waaiio Delivery: a separate "rider sign-up only" switch (M619), ships off

Owner decision 2026-12-14 ("Separate sign-up switch"): rider sign-up can open before customers can order.

**What changed:**
- `supabase/migrations/619_waaiio_delivery_rider_signup_switch.sql`:
  - New operational setting `waaiio_delivery_rider_signup_enabled`. It ships **false**, with the same rule as the main switch (`true_is_looser`): turning it on needs a reason, the Owner's OK and a step-up, and every change is audited.
  - `private.wd_setting_problem` accepts the new key as a true/false value. Every other key is unchanged.
  - `private.wdr_platform_on()` is now true when **either** switch is on. It is read only by the rider sign-up and bank-change functions (`wdr_open_app`, `wdr_start`, `wdr_whatsapp_state`, `wdr_member_step`, `wdr_bank_change_start`).
  - Rollback: `docs/ops/619-waaiio-delivery-rider-signup-switch-rollback.sql`.
- `lib/waaiio-delivery/riders/whatsapp.ts`: the WhatsApp rider handler (RIDER JOIN, BANK) listens when either switch is on.
- `lib/waaiio-delivery/step-up-params.ts`: the new key is in the admin's setting list.
- `admin/src/pages/WaaiioDelivery.tsx`: the header shows "Rider sign-up only (customers can't order yet)" when only the sign-up switch is on. The new setting appears in the settings table next to the main switch, with its description.
- Tests: new real-PostgreSQL test `lib/__tests__/waaiio-delivery-619.pg.test.ts` (own CI step, pinned count, 0 skips); the handler test covers both switches; the M603 settings test lists the new key; the M598/M603/M605 rollback proofs roll M619 back first and reapply it last.

**What it affects:** nothing until the Owner turns the new switch on. With it on and the main switch off, riders can apply with RIDER JOIN, admins can approve them and riders can change their bank account. Customer checkout, quotes, delivery payments, jobs, offers and earnings still need `waaiio_delivery_enabled` and stay off.

**What could break:** if the sign-up switch is turned on with no published rider terms, RIDER JOIN still answers "not open", as today; with Lagos inactive, a rider can start but stops at the city question (no active city to pick). Rolling back M619 while the switch is on closes sign-up again (revert the app first).
