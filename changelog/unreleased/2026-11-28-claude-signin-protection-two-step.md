## 2026-11-28 — Stronger sign-in protection, slice 5a: sign-in recovery for admins and merchants (#1175)

**What changed:**
- **M560** (`supabase/migrations/560_admin_step_up_signin_actions.sql`, CHECK only, same shape as M553) adds the step-up actions `signin_pause_clear`, `mfa_factor_remove` and `two_step_rollout`. No table, column, function, grant or RLS change. Applying it to staging or production needs separate Owner approval, before this app code is deployed.
- **Merchant "Lost your phone?"** (`/login/lost-phone`, W17; F17, D2 A):
  - A signed-in merchant with an authenticator sends a request.
  - Waaiio sends a WhatsApp code (W15, the authentication template) to the business's registered phone, and a one-time link (W16, 30 minutes) to a real, confirmed account email.
  - The merchant types the code on the page. The link page (`/two-step/confirm`) only shows the "Yes, remove it" button; the press confirms it.
  - Requests live in the shared store for 24 hours, and the link is stored only as a hash.
  - The merchant can send the request again ("Send a new code and link"). The new request replaces the old one, so the old code and link stop working.
  - The code and the link are each confirmed with their own one-time store key, so confirming one never undoes the other, and the link works once even if pressed twice.
  - Waaiio admin accounts cannot use this page.
- **Admin "Sign-in help" page** (admin site `/signin-help`, admin role only):
  - Clear a merchant's or another admin's sign-in pause (F16, W14).
  - Remove a lost authenticator (F17, W13). This works only when the WhatsApp code and the email link are both confirmed. A merchant with no email needs the code, plus the admin's call to the registered number and a recent-activity confirmation (Q16).
  - Each action needs a fresh step-up bound to the operation. Removing an authenticator always needs an authenticator code.
  - Removing an authenticator is refused for any Waaiio admin account (F17 covers merchants only).
  - If a notice cannot be sent, the change still stands and the admin is told to tell the owner themselves.
  - The audit record is written before the change and stores only that the checks were done. The owner is notified. An admin can never act on their own account.
  - After removal, the two-step reminder comes back so the merchant sets two-step up again.
- **Shared WhatsApp sender:** `lib/auth/platform-whatsapp.ts` now sends both the sign-in pause notice and these notices from the platform number (Waaiio pays, platform scope).

**Files:**
- New:
  - `supabase/migrations/560_admin_step_up_signin_actions.sql`
  - `lib/auth/{two-step-recovery,recovery-messages,platform-whatsapp}.ts`
  - `app/api/auth/two-step-recovery/route.ts`, `app/api/admin/signin-recovery/route.ts`
  - `app/(auth)/login/lost-phone/page.tsx`, `app/(auth)/two-step/confirm/page.tsx`
  - `admin/src/pages/SigninRecovery.tsx`
- Changed:
  - `lib/admin-step-up.ts`, `app/api/admin/step-up/prepare/route.ts`, `lib/admin-passkey.ts`
  - `lib/auth/signin-pause-notice.ts`
  - `admin/src/{routes.tsx,lib/permissions.ts,components/AdminSidebar.tsx}`
  - `lib/admin-auth.ts` (exports `isPlatformAdminRole`)
  - `docs/MIGRATION_REGISTRY.md`, `.github/workflows/ci.yml` (new PG test), `supabase/catalog-deltas/560_admin_step_up_signin_actions.json` (from the PostgreSQL 17 oracle)
- Tests:
  - `lib/__tests__/admin-step-up-signin-actions-560.pg.test.ts`
  - `lib/__tests__/admin-signin-recovery.test.ts`
  - `lib/__tests__/lost-phone-ui.test.tsx`
  - `admin/src/__tests__/signin-recovery-ui.test.tsx`
  - helper `fake-upstash` (sets, string values)

**Affects:** admins (a new page) and merchants who have lost an authenticator. The two-step code step itself is not asked for yet; that is slice 5b, which stays off until the Owner sets the start date. Payments, webhooks, cron and customer pages are not affected.

**Owner steps:**
- Apply M560: staging first, then production, each separately approved.
- Approve the WhatsApp templates `waaiio_signin_pause_cleared` (W14) and `waaiio_two_step_removed` (W13), each with one date parameter (§3.1 step 5).
- Approve the new wording listed in the PR.

**What could break:** if M560 is not applied, the new step-up actions are refused by the database, so these admin actions fail closed. Recovery requests need the shared store (§3.1 step 3).
