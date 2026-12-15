## 2026-12-15 — Admin onboarding: "Activate my account" link works

**What was wrong:** an owner invited through Shops → Onboard Customer clicked "Activate my account" and landed on /login with "Invalid confirmation link".
- The email carried Supabase's `generateLink().properties.action_link`, a `/auth/v1/verify` link.
- For a link generated on the server (no PKCE), Supabase redirects with the session in the URL fragment (`#access_token=…`).
- Our `/auth/callback` runs on the server and never sees a fragment. With no `code` and no `token_hash` it always took the "Invalid confirmation link" branch.
- Supabase documents this under Email Templates → "Redirecting the user to a server-side endpoint".

**What changed:**
- New `lib/onboarding/activation-link.ts` builds `<app>/auth/callback?token_hash=<hashed_token>&type=<invite|recovery>&next=%2Factivate`.
- `app/api/admin/onboarding/route.ts` (create, invite) and `app/api/admin/onboarding/[id]/route.ts` (retry, invite; resend, recovery) now email that link and need `hashed_token` instead of `action_link`.
- The callback already verifies `token_hash` + `type` with `verifyOtp`, which sets the session cookie, and the open-redirect guard still allows `next=/activate`. The callback is unchanged.

**Tests:**
- New `lib/__tests__/admin-onboarding-activation-link.test.ts` covers create, retry and resend, and refuses to send when there is no hashed token.
- New activation-link cases in `lib/__tests__/auth-callback-route-437.test.ts`.
- The generateLink stubs in 5 existing tests now include `hashed_token`.

**What could break:**
- Activation emails sent before this deploy still carry the old broken link. Those owners need a resend.
- The `generateLink` `redirectTo` is kept, so the Supabase redirect allow-list is unchanged.
- `lib/auth/one-time-signin.ts` already verifies the hashed token on the server and is not affected.
