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
  payment amount>0 or a completed `messaging_topup_purchases`; `pause_at = effective + months`),
  `due_dormancy_owner_notices` and `record_dormancy_notice` (F16 owner-email support — see below);
  an inert, service-only `public.starter_dormancy_notices` guard table (RLS default-deny, REVOKE
  ALL, service_role SELECT only; writes only via the DEFINER recorder); public SECURITY INVOKER
  wrappers; and a §7 contract DO block that fails closed on any DEFINER/INVOKER/search_path/grant/RLS
  drift. Purely additive — no existing object is rewritten.
- `lib/bot/quiet-shop.ts` (new): `gateQuietShop(db, businessId, from, sender)` — the inbound
  bot-only gate. Mirrors `gateSuspendedCustomer`: fails open on a read error; on pause sends the
  one approved pointer (`waaiio.com/m/<bot_code>`) rate-limited to once per 24h per (shop, customer)
  via `record_dormancy_notice`.
- `lib/bot/flows/executor.ts`: one guard line at the top of `execute()` (the single serve
  chokepoint all flow/menu/greeting paths funnel through), before any serving — paused shops serve
  nothing and return.
- `lib/__tests__/starter-dormancy-db.test.ts` (new, 12 tests): catalog contract + the pause clock
  (2-month boundary, payment/top-up reset, paid-plan never paused, country-off, M505 anchor) + the
  F16 notice state machine. Real PostgreSQL on the full replay; synthetic country 'ZZ', no real
  pricing. Added as a dedicated `catalog-oracle` CI step (12 passed, 0 skipped gate) and excluded
  from the unit job in `scripts/ci-main-app-tests.sh`.
- `supabase/catalog-deltas/713_starter_dormancy_pause.json` (oracle-generated).

**Affects / could break**
- Adds one lightweight `is_starter_dormant` RPC per `execute()` on the bot hot path. The SQL
  short-circuits immediately when dormancy is off for the country (production today), so no shop is
  ever paused and the added cost is a single fast round-trip.
- Does NOT touch `lib/shop/shop-eligibility.ts`, `lib/shop/public-shop.ts` or the web-checkout gate:
  the web shop and share links stay live for a bot-paused shop by design.
- F16 owner warning emails (7-day + on-day) are NOT wired here — only their DB support
  (`due_dormancy_owner_notices` + the guard, both tested). The cron fold and owner-facing email copy
  are the next slice (copy pending Owner sign-off).
