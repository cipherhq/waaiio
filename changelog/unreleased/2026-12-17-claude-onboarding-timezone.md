## 2026-12-17 — New businesses get their time zone from the country (US/Canada pick one)

**Bug:** Admin "Onboard Customer" created every business with `timezone = 'Africa/Lagos'`, even in the UK (seen on BLISSLASER, Manchester, fixed by hand). Self-serve Get Started had the same gap: both use `provisionPendingBusiness`, which never set `timezone`, so the column default (Africa/Lagos) applied. Bookings, reminders and slot times read `businesses.timezone`, so UK times were an hour off in winter.

**What changed (Owner decision 2026-12-17: the US and Canada pick from a list):**
- New `shared/business-timezones.ts`: NG → Africa/Lagos, GH → Africa/Accra, GB → Europe/London are set automatically. The US (Eastern, Central, Mountain, Arizona, Pacific, Alaska, Hawaii) and Canada (Newfoundland, Atlantic, Eastern, Central, Saskatchewan, Mountain, Pacific) need one zone from their list. Other countries keep the column default, as before.
- `lib/onboarding/provision-business.ts`: resolves the zone before anything is written and stores it on the new business. A missing or wrong US/Canada zone is refused with 400 ("Choose the business time zone" / "The time zone does not match the business country").
- `lib/onboarding/admin-assisted.ts`: the admin request carries `timezone` and is checked during validation, so a missing US/Canada zone is refused before the invite user is created.
- `app/api/onboarding/register/route.ts`: passes the Get Started `timezone` through.
- UI: a required "Time zone" dropdown appears for US/Canada only, on Admin Onboard Customer (Business & country page; shown on the review card) and on Get Started's Details step. Changing the admin country clears the choice.

**Affects:** new businesses only. Existing businesses are unchanged (the four production shops are already correct). No migration.

**What could break:** a retry of an older failed admin onboarding for a US/Canada business has no stored zone and is now refused; cancel it and start again. A Get Started draft does not remember the zone, so a restored US/Canada draft asks for it again.

**Tests:** `lib/__tests__/onboarding-timezone.test.ts` (real admin create route + `provisionPendingBusiness`: GB → Europe/London, NG → Africa/Lagos, US/CA chosen zones stored, missing/wrong zone 400 before any invite user or business), `app/api/onboarding/__tests__/register-short.test.ts` (zone passed through), `app/get-started/steps/__tests__/details-timezone.test.tsx` (rendered Get Started picker), `admin/src/__tests__/customer-onboarding-timezone.test.tsx` (rendered admin picker and payload).
