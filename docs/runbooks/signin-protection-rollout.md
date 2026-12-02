# Runbook: stronger sign-in protection rollout (#1175)

The staging run sheet for the Owner setting steps in #1175 §3.1 (acceptance ledger B5). Each step is done on **staging first**, checked, and signed off before the same step on production. Every production step is a separate Owner approval. An undo always switches the setting off before any code rollback (B5).

The code ships as R1: slices 1–5 (#1177, #1178, #1181, #1184, #1188 and the slice 5b PR). Every slice is dormant until its settings exist, so merging and deploying the code changes nothing for merchants until the steps below.

## Before anything: migrations M560 and M561

Apply each to staging, then to production, each with its own Owner OK, **before** any deploy that contains #1188 or the slice 5b PR (#1189):
- **M560** (`560_admin_step_up_signin_actions.sql`) adds the admin step-up actions used by the Sign-in help page. Without it those actions are refused (they fail closed).
- **M561** (`561_business_phone_changed_at.sql`) adds `businesses.phone_changed_at` and the trigger that stamps it when the business phone changes. Without it the Sign-in help list answers "unavailable" and removing an authenticator fails without changing anything. Existing businesses show "Phone change date not known" until their phone next changes.

Check on staging after applying M561: change a test business's phone in Settings and confirm it saves, and that the Sign-in help page then shows the new date.

## Sign-off sheet

| Step | Staging done (date, by) | Staging checks passed | Production approved (Owner, date) | Production done |
|---|---|---|---|---|
| M560 migration | | | | |
| M561 migration | | | | |
| 1 Sign-in widget | | | | |
| 2 Site-key variables | | | | |
| 3 Shared store | | | | |
| 4 Supabase secret key, address forwarding, widget secret | | | | |
| 5 WhatsApp templates and Flow | | | | |
| 6 Deploy R1 | | | | |
| 7 Supabase bot check on | | | | |
| 8 Password rules | | | | |
| 9 Firewall rules (log, then enforce) | | | | |
| 10 Bot protection (log, then challenge) | | | | |
| 11 Two-step rollout | | | | |

## Steps

### 1–2. Sign-in widget and site key
- Choose the sign-in widget, and note which site key and secret belong together. Staging uses its own widget or Cloudflare's test keys.
- Add `NEXT_PUBLIC_SIGNIN_TURNSTILE_SITE_KEY` to the main and admin Vercel projects (and the staging projects), then redeploy.
- **Undo:** delete the variable.

### 3. Shared store (Upstash)
- Connect the store to Vercel `waaiio` and staging, then redeploy.
- When the store first comes online, the sign-in code limits move from each server's memory to the shared store. Counts in progress reset once at that moment. This is expected.
- **Undo:** before R1, disconnect. After R1, only after R1 is rolled back.

### 4. Supabase secret key, address forwarding and widget secret
- Create a Supabase secret API key for the sign-in route. Add it as `SUPABASE_SECRET_KEY` (server-only, never `NEXT_PUBLIC_`).
- Switch on IP address forwarding.
- Add the widget secret as `SIGNIN_TURNSTILE_SECRET_KEY` (server-only).
- Route mode turns on only when the site key, the widget secret, the Supabase secret key and the shared store are all present.
- Pause keys are keyed hashes made with `SUPABASE_SECRET_KEY`. **Rotating that key clears every live sign-in pause.** Plan a rotation for a quiet time.
- **Undo:** before R1, revoke the key and switch forwarding off. After R1, only in this order: step 7 off, then roll back R1, then undo step 4 or 3.

### 5. WhatsApp templates (Meta) and the onboarding Flow
Submit on Waaiio's platform number. Each template is a utility template in English, unless noted:

| Template | Wording | Parameter |
|---|---|---|
| `waaiio_signin_paused` | W11 | none |
| `waaiio_two_step_notice` | W12 | the start date |
| `waaiio_two_step_removed` | W13 | the date |
| `waaiio_signin_pause_cleared` | W14 | the date |
| `waaiio_login_otp` (existing, authentication) | W15 | the code |

- Republish the onboarding Flow with the password-length check.
- **Undo:** delete the template, or revert the Flow.

### 6. Deploy R1
- Only after steps 3, 4 and 5 are done on that environment.
- **Undo:** if step 7 is on, turn it off first, then roll back R1. Roll back R1 before undoing steps 3 or 4.

### 7. Supabase bot check (Authentication > Bot and Abuse Protection)
Before switching on, confirm no other app signs in to this Supabase project.

Staging checks before production. Record each result in the sign-off sheet:
- [ ] Merchant password sign-in, admin sign-in, sign-up (new email, and existing email with the right password), password reset, activation.
- [ ] WhatsApp-code sign-in: the one-time sign-in link path (`generateLink` then `verifyOtp`) works with the switch on.
- [ ] Sign-up and reset send a `captchaToken` and Supabase accepts it.
- [ ] Whether Supabase skips its own check for requests made with the secret key. If it does **not** skip it, set `SIGNIN_CAPTCHA_FORWARD=true` (the page then gets a second pass and the route forwards it) before production.
- [ ] Supabase sees each person's own address (`Sb-Forwarded-For`): two test addresses are limited separately.
- [ ] A payout change and the Settings password re-check.
- [ ] Someone who left a sign-in page open from before R1 gets "something went wrong"; reloading fixes it.

Notes for support:
- The address-level limit also counts new-email sign-up checks, so several sign-ups from one office address count toward it.
- With `SIGNIN_CAPTCHA_FORWARD=true`, the Settings "Send code" button waits for two passes but uses only one.
- Middleware already limits sign-in requests (`/api/auth/*`) per address per minute. That limit comes before the route's own limits.

**Undo:** turn the switch off. Sign-in works again at once.

### 8. Password rules (Authentication > Passwords)
- Set the minimum length and turn on leaked-password protection. Leave character classes empty.
- Only after R1 shows the rule on every form.
- **Undo:** lower the setting.

### 9–10. Vercel Firewall and Bot Protection
- Add the rules in log-only mode, with the exclusions in `lib/security/firewall-exclusions.ts`: webhooks, callbacks, cron and admin-site calls.
- After 7 days of logs that catch no real users, enforce (or challenge).
- **Undo:** delete the rule, or set it back to log.

### 11. Two-step rollout (admin site > Sign-in help > Two-step rollout)
- Only after R1 is live and the step-5 templates `waaiio_two_step_notice` and `waaiio_two_step_removed` are approved.
- Press **Send notice and set start date**. A fresh step-up is asked for (action `two_step_rollout`).
  - Every merchant with an authenticator gets W12 by email and WhatsApp.
  - The start date is then set to 12:00 UTC, 7 days later.
  - The result shows how many merchants were told and how many could not be reached.
- Pressing it again later tells only merchants not yet told about that date. It never moves the date.
- If nobody could be reached (email and WhatsApp both failed for every merchant), the start date is **not** set, and the page says so. Fix the sender settings, then press it again.
- If the result says some merchants "were told but not recorded", a later press tells them again. Avoid pressing it again unless needed.
- If the first press fails before the start date is saved and is pressed again on a later day, the new date can differ from the one already sent. Clear and re-run only when needed, and expect those merchants to get a second notice.
- Each business owner is read one by one, 10 at a time, because the admin user list does not include authenticators. With many merchants this takes longer; one press handles today's numbers.
- From the start date, those merchants are asked for their authenticator code after a password or WhatsApp-code sign-in. Merchants who turn on two-step later are asked at once. Merchants without two-step see no change, apart from the dismissible Settings reminder (W8).
- "Lost your phone?" on the code step leads to the lost-phone request, which an admin finishes on the same page (5a).
- The start date can only be changed on this page. The general platform settings screen refuses it.
- **Undo:** press **Clear start date** (step-up again). The code step turns off within 30 seconds on every server.
- If the settings database cannot be read, a server keeps the last value it knew. A server that never read it asks for the code (it fails closed). This can happen even before a start date is set, during an outage; merchants with an authenticator can still pass with their code.
- Support note: a merchant with an authenticator who is signed in but has not yet entered the code cannot use other Waaiio pages that call the API in the same browser (for example testing their own booking or pay link) until they enter the code or sign out.
- Each "Remove two-step" request on the Sign-in help page shows when the business phone last changed. Within 7 days (`PHONE_CHANGE_WARNING_DAYS`), a request with no email also needs "Did a fresh identity check after the phone change".

Staging checks:
- [ ] A test merchant with an authenticator gets W12 by email and WhatsApp, once.
- [ ] Before the start date: no code step. Then wait for the start date, or (with a separate Owner OK for a staging database change) set `two_step_start_date` in the staging `platform_settings` to a past time, and check:
  - [ ] after a password sign-in and after a WhatsApp-code sign-in, the code step shows W10;
  - [ ] the right code opens the dashboard, and any dashboard API call before it is refused;
  - [ ] "Lost your phone?" works.
- [ ] A merchant without an authenticator is unaffected and sees W8. Dismissed, W8 stays hidden.
- [ ] Webhooks, cron and WhatsApp messages are unaffected (they carry no merchant session).
