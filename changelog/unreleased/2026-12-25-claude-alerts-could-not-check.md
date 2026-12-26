## 2026-12-25 — Dashboard alerts say "couldn't check" instead of a false all-clear

Owner decision 2026-12-25 ("say we couldn't check"), raised independently by both
reviewers of #1574 and #1582. When the owner's shop lookup failed, the alerts route
answered an empty list, and the dashboard showed a clean all-clear on the one surface
whose job is to raise attention — a cancelled paid booking, a refund owed, a payment on
a closed link. The mark-as-read path was worse: it answered "No business found", which
is a false statement about the shop rather than about the check.

**What changed**

- `app/api/dashboard/alerts/route.ts` — a fourth `BusinessScope` outcome, `unavailable`,
  returned where the lookup error was previously only logged (#1582). GET and PATCH both
  answer `503 { error: 'could_not_check' }`. 503 rather than the catch block's 500
  because the check failed rather than the route, and the client keeps polling. The
  other three outcomes answer exactly what they answered before, asserted in tests.
- `components/dashboard/NotificationBell.tsx` — the dropdown says "Couldn't check just
  now / We'll try again in a moment." in place of "No new notifications". A mark-as-read
  the server refused no longer clears the list; it says "Couldn't save that just now.
  We'll try again."
- `components/dashboard/AlertBanner.tsx` — renders the could-not-check state. The Owner
  chose the banner as well as the bell, with the tradeoff stated that it is the most
  visible surface. Neutral grey, not the red or amber of a real alert. It also gained the
  `res.ok` check it never had: an error body used to flow into `data.alerts || []` and
  become a reassuring empty banner. Dismiss is guarded the same way as the bell.
- `app/dashboard/alerts/page.tsx` — the empty state says "Couldn't check just now"
  instead of "No alerts found / You're all caught up." Mark-as-read guarded likewise.
- Tests: `lib/__tests__/dashboard-alerts-selected-shop.test.ts` (18, from 12) and a new
  `components/dashboard/__tests__/alerts-could-not-check.test.tsx` (9).

**What it affects**

Every alert surface except the two badges. Wording is approved Owner text, in English, as
plain literals beside the strings already there: the dashboard's own `lib/dashboard-i18n.ts`
has two locales and six keys, and every call site invokes `t()` with no locale argument, so
it always resolves to English — there is nothing here to translate and no key to add. The
eight-language catalog in `lib/bot/languages.ts` is the bot's WhatsApp system and does not
apply to the dashboard. Translations follow separately (Owner: "English first").

**What could break**

The bell badge and the sidebar nav badge (`hooks/useAlertUnreadCount.ts`,
`components/dashboard/Sidebar.tsx:660`) are deliberately NOT changed — what a badge shows on
a failed check is a separate Owner question still open, so today's behaviour is pinned by
test rather than altered. A client reading the alerts endpoint and treating any non-200 as
"no alerts" would now see a 503 it did not see before; the four in-repo callers all handle
it. The banner is the loudest surface in the product, so the ordinary cases are pinned by
test: signed out, no shop, and no alerts each raise nothing at all.
