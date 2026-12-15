## 2026-12-14 — Help banners on every merchant dashboard page, with a test that keeps it that way

- **What changed:** 33 merchant dashboard pages that had no help banner now show one (`PageHelp`). Each banner says in plain words what the page is for and what to do first. Every claim was checked against what the page's code actually does, and no banner describes something unbuilt, switched off, or not working. Seven non-obvious numbers and fields got a short `Tooltip`:
  - Price requests: conversion rate
  - Waitlist: conversion rate
  - WhatsApp usage: handoff rate and quality rating
  - Volume discounts: max quantity
  - Referrals: reward amount
  - Session packages: valid-for days
  
  This follows the Owner's 2026-12-14 request that all pages, especially new ones, have tooltips and a help guide. It is PR 1 of 2; the first-login tour follows separately.
- **New test:** `lib/__tests__/dashboard-page-help-coverage.test.tsx` renders every `app/dashboard/**/page.tsx` inside the real `DashboardProvider`, with Supabase and the network stubbed. It fails if a page shows no `PageHelp` and is not on its explicit exclusion list, where each entry carries a reason. A new page without a banner now fails CI.
  - Excluded, with reasons in the test:
    - the overview (it already has the checklist and up to eight status banners)
    - claim-credit and events/scan (single-task and scanner screens)
    - help (it is the help page)
    - impersonate (admin redirect)
    - integrations (currently not working end to end; recorded as a separate finding)
    - Site Pages (admin-only)
    - whatsapp/connect (an own-number setup flow that explains each step in place)
- **Files:**
  - 33 `app/dashboard/**/page.tsx` files: a banner and its import; seven also get a tooltip.
  - `components/dashboard/delivery/RidersSection.tsx`: a new optional `banner` prop, rendered only once riders are confirmed available, so the riders banner never flashes before the redirect away.
  - `lib/__tests__/dashboard-page-help-coverage.test.tsx` (new).
- **Review fixes (wording approved through the coordinator, Owner 2026-12-15):** the Rules example now says "send a message when a booking is made, or tag a customer when a payment comes in" (a Payment Received rule cannot send a message today). Payout history says "the amount due to you after fees", since not every record is paid. The Sequences example uses "one day later", a delay the page offers. The Handoff Rate tooltip counts only conversations with a person right now, because resolving a handoff clears it. The Notifications banner describes the alerts and updates that page actually lists.
- **Affects:** what merchants see at the top of those pages. Banners can be dismissed per page and per browser, as before (`waaiio_page_help_dismissed_<pageKey>` in localStorage). No data, API, bot or money behaviour changes.
- **What could break:** layout spacing near the page headings only. The test renders every page, so a page that starts crashing on empty data would fail it. Fixtures for the few pages that only show their main view with data live at the top of the test.
