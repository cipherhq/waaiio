## 2026-12-08 — Website shows Ghana as "Coming soon", not "Live"

**What changed:** The Ghana launch is paused (Owner 2026-11-18), and on 2026-12-08 the Owner chose "Say 'Coming soon'" for the public website. Wording only:
- `app/(marketing)/about/page.tsx`: the Ghana country card says "Coming soon" with a plain amber dot instead of the green pulsing "Live" dot; "Live in 4 countries, with Ghana coming soon"; "Paystack for Africa (Nigeria; Ghana coming soon)"; the countries counter and the closing line say 4. Nigeria, the US, the UK and Canada still say "Live".
- `app/(marketing)/page.tsx`: the home payments FAQ (and its Google FAQ data) says "Paystack (Nigeria; Ghana coming soon)".
- `app/(marketing)/features/page.tsx`: the Paystack card says "Nigeria; Ghana coming soon", and "5 payment gateways covering 4 countries, with Ghana coming soon".
- `app/(marketing)/help/HelpClient.tsx`: the payment methods answer starts "In Nigeria: bank transfer and card payments via Paystack (Ghana coming soon)."
- `app/(marketing)/blog/posts.ts`: the church giving post says "Paystack for Nigeria, with Ghana coming soon".
- `app/opengraph-image.tsx`: the share image says "4 countries" and shows "Ghana (coming soon)".
- `app/(marketing)/reseller-setup/SetupWizard.tsx`: the partner setup form's country picker no longer offers Ghana (Owner 2026-12-08: "Leave legal, hide Ghana in form (Recommended)"). Only the `COUNTRY_OPTIONS` list changed. The default stays United States. Legal pages are unchanged on purpose.
- `app/get-started/OnboardingWizard.tsx`: the sign-up side panel title says "Join businesses across 4 countries, with Ghana coming soon" instead of "5 countries". Test: `app/get-started/steps/__tests__/short-signup.test.tsx` (signed-out case).
- `app/dashboard/reseller/accounts/page.tsx`: the reseller dashboard's add/edit account country picker no longer offers Ghana (Owner 2026-12-08: "Yes, hide it there too (Recommended)"). Only the local `COUNTRY_OPTIONS` list changed. The default stays United States, and the API is unchanged.
- `lib/email/templates.ts`: the welcome email sent at sign-up says "across 16 industries in 4 countries, with Ghana coming soon" instead of "5 countries".

New rendered test: `lib/__tests__/ghana-coming-soon-marketing.test.tsx` (about, home, features, help, the blog text, the welcome email, the partner setup country picker and the reseller dashboard country picker).

**What it affects:** Public marketing text, the welcome email text the partner setup country list and the reseller dashboard country list. A partner can no longer pick Ghana for a client account in either form. No payment, sign-up, country or database logic changed. `/llms.txt` and `/pricing` already follow the active countries in the database, so they are unchanged.

**What could break:** Nothing functional. At the Ghana launch, these lines must be switched back to "Live" (and the share image, the sign-up panel, the welcome email and the counts to 5), and Ghana must be added back to both partner country lists. A partner editing an existing Ghana account sees the first listed country in the picker, but the saved country stays GH unless the partner changes it.
