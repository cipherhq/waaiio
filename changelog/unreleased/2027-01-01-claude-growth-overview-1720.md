## 2027-01-01 — Growth overview counts contacts properly and shows an error when a read fails (#1720)

**Owner decision (2027-01-01, option A, "Count them properly"):** WhatsApp Eligible = contacts whose latest WhatsApp-marketing consent is granted and unexpired (the `verifyConsent` rule) and who are not opted out. Need Consent = every other contact who is not opted out. Credits = `getBalance().available`. Recent activity = the latest imports and campaigns. A failed read shows an error state, never zeros.

**What changed:**
- `app/dashboard/growth/page.tsx`: the overview used to filter `growth_contacts` on `eligibility` and `has_consent`, read `growth_credits.balance` and read a `growth_activity` table. None of these exist (migration 241), so those counters always showed 0. It now counts Eligible and Need Consent from `customer_consents` and active `messaging_opt_outs` (`resubscribed_at IS NULL`, as in `eligibility-service`), matching phones by digits. Credits use `getBalance().available`, and Recent activity lists the latest `growth_imports` and `growth_campaigns`. Any failed read shows "Failed to load" with a Try again button instead of the counters.
- `app/dashboard/growth/campaigns/page.tsx`: the credits figure uses `getBalance().available` instead of the missing `growth_credits.balance`. If that read fails, the figure keeps its last value; this page has no error state yet (follow-up #1776).
- `lib/growth/credit-service.ts`: `getBalance` now throws when its credits or campaign-reservation read fails, instead of treating the failure as 0 credits. At this change it had no callers outside its own test (Graphify and grep at 52a22ec57a), so only the two growth pages above are affected.

**Tests:** new `lib/__tests__/growth-overview-1720.test.tsx` renders the overview against a stub database that refuses unknown tables and columns, as PostgREST does (9 cases, all failing on the old page). `lib/growth/__tests__/credit-service.test.ts` adds two cases for `getBalance` throwing on a failed read.

**Affects:** the merchant Growth overview and the Campaigns page's credits figure. No schema, bot or money change; credits are only read.

**What could break:** a business with many contacts now loads their phones, consents and opt-outs to count them (paged 1,000 at a time). The Opted Out card is unchanged. Follow-up #1776 covers the Contacts page and the Campaigns page's other missing columns.
