## 2026-11-28 — Stronger sign-in protection, slice 3: Waaiio sign-in route, pause and notices (#1175)

**What changed:**
- New route `/api/auth/sign-in` for merchant email sign-in (`/login`) and admin sign-in (admin site `/login`). It runs these steps in order:
  1. checks the sign-in bot pass itself, with the sign-in widget's secret (fail closed);
  2. checks the account's pause;
  3. signs in with a single-purpose Supabase client, using the secret API key and the person's address from Vercel's trusted header in `Sb-Forwarded-For`;
  4. counts wrong passwords.
- **Pause:** 5 wrong passwords within 15 minutes pause password sign-in for that account for 15 minutes, and the page shows W2.
  - One notice goes out per pause: W5 by email, or W11 on WhatsApp (template `waaiio_signin_paused`) for accounts with no real email.
  - A failed notice send is retried by the next attempt during the pause, at most 3 times per pause.
  - An email with no account gets no notice.
  - 20 wrong passwords from one address within 15 minutes give W6 for that address for 15 minutes. Supabase's own rate-limit answer is also shown as W6.
- **Store:** pause state is kept only in the shared store, under keyed hashes. A brief store outage lets sign-in continue without the pause and alerts Sentry.
- **Reset:** a successful password reset ends the pause, through `/api/auth/sign-in/clear-pause` (C4).
- **Modes:**
  - Merchant mode accepts JSON from the main-site origin only and writes the session into cookies.
  - Admin mode accepts allow-listed admin origins only (no localhost in production), sets no main-site cookie, and returns the session. The admin two-step and passkey steps then run unchanged.
  - Every response is no-store.
- **Pages:** both sign-in pages show the bot check (new `components/auth/SignInBotCheck.tsx`, plus its admin twin). The button stays disabled until the check passes. A failed check (including one that fails on its first try) or an expired one shows W1. A check that does not load, or a fresh pass that does not arrive within 10 seconds of a submit, shows W9 with "Try again".
- **Code limits from slice 1:** their store keys become keyed hashes once `SUPABASE_SECRET_KEY` exists.

**Route mode** is on only when all of these settings exist on that environment:
- `NEXT_PUBLIC_SIGNIN_TURNSTILE_SITE_KEY` (and `VITE_SIGNIN_TURNSTILE_SITE_KEY` for the admin build);
- `SIGNIN_TURNSTILE_SECRET_KEY`;
- `SUPABASE_SECRET_KEY`;
- the Upstash store.

These are #1175 §3.1 steps 2, 3 and 4. Until they all exist, both pages keep today's direct sign-in. `SIGNIN_CAPTCHA_FORWARD=true` turns on the S5 fallback, which forwards a second pass to Supabase.

**Files:**
- New: `app/api/auth/sign-in/route.ts`, `app/api/auth/sign-in/clear-pause/route.ts`, `lib/auth/{signin-config,signin-pause,signin-pause-notice,password-signin,signin-messages}.ts`, `components/auth/SignInBotCheck.tsx`, `admin/src/lib/signinRoute.ts`, `admin/src/components/SignInBotCheck.tsx`.
- Changed: `app/(auth)/login/page.tsx`, `app/(auth)/reset-password/page.tsx`, `admin/src/pages/Login.tsx`, `app/form/[token]/TurnstileWidget.tsx` (optional `action` prop, default unchanged), `lib/onboarding/auth-user.ts` (adds `findAuthUserByEmail`), `lib/brute-force.ts`, `.env.example`, `admin/.env.example`.
- Tests: `signin-route-pause`, `signin-route-origin`, `pause-clear-route`, `pause-notify`, `signin-captcha-ui`, `admin/src/__tests__/login-captcha-ui`, plus helper `lib/__tests__/helpers/fake-upstash.ts`.

**Affects:** merchant email sign-in and admin sign-in, once route mode is on. WhatsApp-code sign-in, sign-up, forgot password, activation, claim-credit, the Settings re-check and payouts move in slice 4. Customers, payments, webhooks, cron and WhatsApp routing are not affected.

**What could break:**
- Whether Supabase skips its own bot check for requests made with the secret key, and whether it accepts `Sb-Forwarded-For`, are UNVERIFIED. Both are checked on staging before §3.1 step 7.
- The W11 template must be approved (step 5) before WhatsApp pause notices can be delivered.
