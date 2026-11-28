## 2026-11-28 — Stronger sign-in protection, slice 4: bot check and route on the remaining sign-in paths (#1175)

**What changed (route mode only, i.e. once #1175 §3.1 steps 2, 3 and 4 exist):**

- **Sign-up** (`/get-started`): one press now makes two checked calls, and each gets its own fresh pass without the person doing anything (F1).
  - The existing-account check goes through `/api/auth/sign-in`, so it counts toward a pause (F8).
  - Supabase sign-up gets the second pass as `captchaToken`.
  - On staging, the sign-in after the staging account is created goes through the route with the second pass.
- **Forgot password:** the reset request sends its pass as `captchaToken`.
- **WhatsApp-code request:** `/api/auth/otp/send` requires a sign-in pass before a code is sent (Q1 A). This covers the login phone tab, claim-credit and the Settings change-password code.
- **WhatsApp-code sign-in** (`/api/auth/otp/verify`): no temporary password any more. The account is signed in with a server-issued one-time sign-in (admin magic-link token, verified on the cookie client, C1 A). A password pause does not stop it (F5), and the account's own password is left as it is. The signed-in account must be the one the confirmed-phone rule selected (otherwise it is signed out and refused). An account's email is used only when it is confirmed; otherwise the account moves to its phone email as before, and a failed move stops the sign-in.
- **Password re-checks** (F4):
  - These go through the shared helper: the Settings re-check box (new route mode `recheck`), payout set-up and disconnect, and Settings change-password with the current password.
  - The pass, the pause and the count all apply.
  - No new session is kept, so the current session and its two-step level are unchanged (S9).
  - They are refused with W2 during a pause.
- **Activation:** the page shows the check, and `/api/onboarding/activate-admin-invite` verifies the pass.
- **W6** is now "Too many attempts. Please wait a few minutes and try again." (Owner, 2026-11-28).
- A notice-retry counter left without an expiry gets one.

**Before route mode** every path keeps today's behaviour, including the WhatsApp-code temporary password.

**Files:**
- New: `lib/auth/{password-recheck,one-time-signin,signin-bot-pass}.ts`, `components/auth/{useSigninRouteMode.ts,BotPasses.tsx}`.
- Changed pages: `app/(auth)/login/page.tsx`, `app/(auth)/forgot-password/page.tsx`, `app/activate/page.tsx`, `app/get-started/OnboardingWizard.tsx`, `app/get-started/steps/{StepAuth.tsx,types.ts}`, `app/dashboard/claim-credit/page.tsx`, `app/dashboard/payouts/page.tsx`, `app/dashboard/settings/tabs/AccountTab.tsx`, `components/dashboard/ReAuthModal.tsx`.
- Changed routes: `app/api/auth/sign-in/route.ts`, `app/api/auth/otp/send/route.ts`, `app/api/auth/otp/verify/route.ts`, `app/api/payouts/{setup,disconnect}/route.ts`, `app/api/account/password/route.ts`, `app/api/onboarding/activate-admin-invite/route.ts`.
- Changed helpers: `lib/auth/{password-signin,signin-pause,signin-messages}.ts`.
- New tests: `signup-captcha-two-calls`, `otp-verify-captcha`, `payout-reauth-captcha`, `reauth-aal-keep`, `signin-other-pages-ui`, `auth-captcha-callsites`, plus helper `lib/__tests__/helpers/fake-turnstile.ts`.
- Existing tests: rate-limit mocks gained `getSharedRedis` (the routes now ask it whether route mode is on).

**Affects:** merchant sign-up, password reset requests, WhatsApp-code sign-in and code requests, claim-credit, activation, the Settings re-check and change-password, and payout set-up and disconnect, all in route mode. Customer pages, payments, webhooks and cron are not affected.

**What could break:** `generateLink` and `verifyOtp` with a magic-link token on the cookie client is UNVERIFIED on staging. It must be checked there before §3.1 step 7, alongside Supabase skipping its own check for the secret key.
