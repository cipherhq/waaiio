## 2026-12-27 — Starter quiet-shop WhatsApp-bot pause (F19), inert

Nigeria launch F19 (Owner-approved master r26 F19 + Q10, 2026-12-23). A Starter (free) shop
that records no successful payment and buys no messaging credit for the country's dormancy
window (a country setting, default off) has its **WhatsApp bot** paused: an inbound customer
message gets one neutral reply pointing to the shop's free web link, and no flow/menu/greeting
is served. The online shop, share links and the merchant dashboard are untouched. Paying plans
are never paused. INERT: the pause is computed, and no country value is set here, so every shop
resolves to not-paused until the Owner switches dormancy on per country (like M686).

**What changed**
- `supabase/migrations/713_starter_dormancy_pause.sql` (new): `starter_dormancy_private` schema
  with SECURITY DEFINER (`search_path=''`, service_role-only) functions — `country_dormancy_setting`
  (reads the active commercial config's `starter_dormancy` key, by-country shallow-merge over the
  global, default off; mirrors M686), `is_starter_dormant` (computes the pause: anchor =
  greatest(sign-up, latest successful `downgrade` receipt [M505]); clock resets on a success
  subscription payment amount>0, a completed `messaging_topup_purchases`, OR a successful
  customer-order `payments` row amount>0 (Owner 2026-12-27: customer orders count as activity —
  a free shop actively selling is not paused); `pause_at = effective + months`),
  `due_dormancy_owner_notices` and `record_dormancy_notice` (F16 owner-email support — see below);
  an inert, service-only `public.starter_dormancy_notices` guard table (RLS default-deny, REVOKE
  ALL, service_role SELECT only; writes only via the DEFINER recorder); public SECURITY INVOKER
  wrappers; and a §7 contract DO block that fails closed on any DEFINER/INVOKER/search_path/grant/RLS
  drift. Purely additive — no existing object is rewritten.
- `lib/bot/quiet-shop.ts` (new): `gateQuietShop(db, businessId, from, sender, { countryCode, tier })`
  — the inbound bot-only gate. Mirrors `gateSuspendedCustomer`: fails open on a read error; on pause
  sends the one approved pointer to the free **web storefront** (`waaiio.com/s/<slug>`, resolving the
  shop's `slug`) rate-limited to once per 24h per (shop, customer) via `record_dormancy_notice`.
  (Owner 2026-12-27: corrected from `waaiio.com/m/<code>`, which is the WhatsApp order deep-link and
  would loop a paused-bot customer back to the paused bot.) When the shop has no slug the pointer
  falls back to the approved sentence with the link clause removed — no dead `/s/` URL, no invented
  copy (Reviewer A, 2026-12-27).
- `lib/bot/flows/executor.ts`: one guard line at the top of `execute()` — the single serve chokepoint
  all flow/menu/greeting/RSVP/DVA paths funnel through — before any serving; paused shops serve
  nothing and return. (Reviewer A confirmed `execute()` is the correct single chokepoint for F19
  "serving"; the few replies outside it — mid-flow restart-confirm buttons, the card-PIN step —
  require the customer to already be mid-flow and are not F19 serving, so need no gate.) The gate is passed the `country_code` and `subscription_tier` already loaded on
  the serve path so the common (paying / dormancy-off) case adds no per-step counted DB call.
- `lib/__tests__/starter-dormancy-db.test.ts` (new, 15 tests): catalog contract + the pause clock
  (2-month boundary, payment/top-up/customer-order reset, active-orders-never-paused,
  failed/zero/soft-deleted order ignored, paid-plan never paused, country-off, M505 anchor) + the
  F16 notice state machine. Real PostgreSQL on the full replay; synthetic country 'ZZ', no real
  pricing. Added as a dedicated `catalog-oracle` CI step (15 passed, 0 skipped gate) and excluded
  from the unit job in `scripts/ci-main-app-tests.sh`.
- `lib/bot/__tests__/quiet-shop.test.ts` (new, 3 tests): locks the paused-reply copy to
  `waaiio.com/s/<slug>` (never `/m/` or `wa.me`) and the generic fallback.
- `supabase/catalog-deltas/713_starter_dormancy_pause.json` (oracle-generated).

**Affects / could break**
- Bot hot path: the gate adds **no per-step counted DB call** while dormancy is off (production
  today). A paying shop returns in-memory on the `tier` already loaded; a free shop reads only
  `platform_config_versions` (a process-wide cache table, off the per-step read budget) and calls
  `is_starter_dormant` only where dormancy is actually switched on for the shop's country.
- The clock now also reads the `payments` table (successful customer-order payments, amount>0, live
  rows). Scoped to the shop's `business_id`, `status='success'` (payment_status enum — never
  `'completed'`), and `deleted_at IS NULL`; it only ever moves the reset later (more activity →
  less likely to pause), so it cannot cause a shop to pause that would not have before.
- Does NOT touch `lib/shop/shop-eligibility.ts`, `lib/shop/public-shop.ts` or the web-checkout gate:
  the web shop and share links stay live for a bot-paused shop by design.
- F16 owner warning emails (7-day + on-day) are NOT wired here — only their DB support
  (`due_dormancy_owner_notices` + the guard, both tested). The cron fold and owner-facing email copy
  are the next slice (copy pending Owner sign-off).
