## 2027-01-02 — Growth Contacts and Campaigns lists load; Create and Send hidden (#1776)

**What changed:**
- **`lib/growth/contact-consent-state.ts`** (new). It holds the one consent rule from the Growth overview (Owner decision #1720, option A), so every page uses the same rule:
  - **Has Consent:** the phone's latest WhatsApp-marketing consent is granted and unexpired, and the phone is not opted out.
  - **Needs Consent:** any other contact that is not opted out.
  - **Opted Out:** an active WhatsApp or all-channel opt-out.

  It also has `readAllPages` and `loadConsentIndex`.
- **`app/dashboard/growth/page.tsx`**: uses the helper. No behaviour change; the #1720 tests pass unchanged.
- **`app/dashboard/growth/contacts/page.tsx`**: it read and filtered `has_consent` and `opted_out`, which `growth_contacts` doesn't have, so the list failed.
  - Search and sort still run on the server.
  - Every matching contact is read and classified by the shared rule, then filtered and paged on the page.
  - A failed read shows "Failed to load" with Try again, not an empty list.
  - The search runs once typing pauses (300 ms), and the consent index is read once per business and reused across search and sort changes. Try again reads it afresh.
- **`app/dashboard/growth/campaigns/page.tsx`**: it read `recipient_count` and `sent/delivered/converted_count`, which don't exist.
  - Recipients is now `total_recipients`.
  - Sent, Delivered and Converted are counted from `growth_campaign_recipients` (`sent_at`, `delivered_at`, `converted_at`).
  - A failed list read shows "Failed to load" with Try again.
  - A failed credits read shows "Failed to load" in place of the figure, never a stale or zero value.
- **Owner decision 2027-01-02:** Create Campaign and Send are hidden until real sending is built (#1849). They sit behind `CAMPAIGN_SENDING_BUILT = false`. The empty state keeps its title with no create prompt, and the backend is untouched.
- **Tests adjusted** for the changes above:
  - `own-number-setup-part-b` now looks for the Campaigns heading, and checks that Create Campaign is absent;
  - `table-sort-pages` adds the `id` tiebreak to the default order, and its fake client gains `.in()` and empty consent and opt-out tables.

**Tests:** new `lib/__tests__/growth-contacts-campaigns-1776.test.tsx` (15 cases: the first 14 fail on the old pages, and the search-read case fails on the first head of this PR). It uses the #1720 schema-strict fake database.

**Affects:** the merchant Growth Contacts and Campaigns pages, and the Growth overview (refactor only).

**What could break:**
- A business with very many contacts now reads all of them for the Contacts page, in 1,000-row pages, as the overview already does.
- None of these tables has an explicit `authenticated` grant in the migrations (the same gap as #1715). If staging lacks default privileges, these reads show "Failed to load" rather than an empty list. I didn't check staging, because database reads need approval.
