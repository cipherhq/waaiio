## 2026-11-28 — Stronger sign-in protection, slice 5b: two-step code step, reminder and rollout (#1175)

**What changed:**
- **Two-step code step (F11, S9, W10):** from the start date, a merchant with a verified authenticator app whose session is below aal2 is asked for the 6-digit code before the dashboard opens. This applies after a password sign-in and after a WhatsApp-code sign-in.
  - Dashboard pages redirect to `/login/two-step` (new page, with a "Lost your phone?" link and Sign Out).
  - `/api` requests answer 403 `two_step_required`. The same check runs again in `authenticateRequest`.
  - The only exempt routes are the sign-in, code, session-record and lost-phone routes, listed in one constant (`lib/auth/two-step-gate.ts`). A catalog test checks it against every route under `app/api`.
  - Requests with no signed-in user (webhooks, cron, WhatsApp, customers) are never affected. Admin-site behaviour is unchanged.
- **Start date (S21):** read from `platform_settings.two_step_start_date` with the service client, cached for 30 seconds.
  - An absent key means off.
  - A failed read keeps the last known value; with none known, the code step is on (fails closed).
  - Only the new admin rollout route can set or clear it; the general settings route refuses the key.
- **Rollout job (S21, W12):** on the admin Sign-in help page, "Send notice and set start date" (fresh step-up, `two_step_rollout`) sends W12 by email and WhatsApp to every merchant with an authenticator.
  - It then sets the start date to 12:00 UTC, 7 days later.
  - Each business owner is read with `getUserById`, because the admin user list carries no factors.
  - One audit row per merchant (`two_step_notice_sent`) records who was told, so a rerun tells nobody twice and never moves the date.
  - If nobody could be reached, the start date is not set.
  - "Clear start date" turns the code step off.
- **W8 reminder (F12):** merchants without two-step see a dismissible dashboard reminder linking to Settings > Account. The dismissal is stored in `user_metadata` as a UI preference only (D4); a test checks nothing else reads it.
- **Phone-only password change (D5):** in route mode, an account with no email changes its password with a WhatsApp code only. The server refuses the current-password path, and Settings shows only the code option.
- **Pause screen (Owner, 2026-11-28):** under the W2 message on `/login`, two new buttons:
  - "Reset my password" opens `/forgot-password` with the email filled in. It is passed in session storage, never the URL.
  - "Sign in with a WhatsApp code" switches to the phone tab.
- **M561** (`supabase/migrations/561_business_phone_changed_at.sql`) adds `businesses.phone_changed_at`, set by a plain BEFORE UPDATE OF phone trigger only when the phone really changes, never on INSERT. Existing rows stay NULL ("not known"). The M508 column guard is restated with the new column, so no client can set it, and the stamp trigger fires after the guard. No grant, policy or RLS change. Applying it to staging or production needs separate Owner approval, before any deploy of #1188 or this slice.
- **Admin phone-change warning (Owner 2026-11-28, CTO option A):** each lost-authenticator request on the Sign-in help page shows when the business phone last changed, or "not known".
  - Within `PHONE_CHANGE_WARNING_DAYS` (7, to be confirmed with the Owner), it shows a warning.
  - A no-email request then also needs "Did a fresh identity check after the phone change". The server enforces it, the step-up binds it, and the audit stores it as a boolean.
- **Admin page accessibility:** each "Remove two-step" button is described by its row's account.
- **Runbook:** `docs/runbooks/signin-protection-rollout.md`, the staging run sheet and undo order for §3.1 steps 1–11 (B5).

**Files:**
- New:
  - `supabase/migrations/561_business_phone_changed_at.sql`
  - `lib/auth/{two-step-gate,two-step-messages,two-step-reminder,two-step-rollout,reset-email-handoff}.ts`
  - `app/(auth)/login/two-step/page.tsx`
  - `app/api/admin/two-step-rollout/route.ts`
  - `components/dashboard/TwoStepReminder.tsx`
  - `docs/runbooks/signin-protection-rollout.md`
- Changed:
  - `middleware.ts`, `lib/api-auth.ts`, `lib/platformSettings.ts`
  - `app/api/admin/platform-settings/route.ts`
  - `app/(auth)/login/page.tsx`, `app/(auth)/forgot-password/page.tsx`
  - `app/api/account/password/route.ts`, `app/dashboard/settings/tabs/AccountTab.tsx`
  - `app/dashboard/layout.tsx`
  - `admin/src/pages/SigninRecovery.tsx`, `app/api/admin/signin-recovery/route.ts`, `lib/auth/two-step-recovery.ts`
  - `docs/MIGRATION_REGISTRY.md`, `.github/workflows/ci.yml` (new PG test)
- Tests:
  - New: `business-phone-changed-at-561.pg`, `merchant-aal-gates`, `merchant-mfa-signin`, `mfa-rollout-notice`, `mfa-reminder-ui`, `phone-only-password-ui`.
  - Extended: `admin-signin-recovery`, `account-password-route`, admin `signin-recovery-ui`, and the `auth-captcha-callsites` and `customer-block-inventory` catalogs.

**Affects:** merchants with an authenticator app, only from the start date set at §3.1 step 11. Merchants without one see the W8 reminder. One migration (M561), which needs no data change. Payments, webhooks, cron and customer pages are not affected.

**What could break:**
- If M561 is not applied, the Sign-in help list cannot read `phone_changed_at` and answers "unavailable", and removing an authenticator fails without changing anything.
- A merchant with an authenticator who has lost it cannot open the dashboard after the start date until an admin finishes their lost-phone request (5a).
- If the settings database is unreachable on a server that never read the start date, that server asks merchants with an authenticator for the code (fail closed).
