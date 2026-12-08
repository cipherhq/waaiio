## 2026-12-08 — Admin Finance page reads money from one server sum (item 2 PR-2)

**What changed:** The admin Finance page (`admin/src/pages/Finance.tsx`) no longer downloads every payment, fee, payout and refund row and adds them up in the browser. It now calls `GET /api/admin/finance` (M594 `admin_finance_money`, merged in #1293) for the chosen dates and country. Every amount is shown in the money's own currency, and money with no recorded currency is shown as "Currency not recorded" instead of being guessed from the shop's country. The page opens on the last 12 months; "Clear all" still shows all dates. Labels now say what is counted: provider refunds only (refunds settled by the shop or by an admin are not included), "Outstanding (pending, approved or being sent)", and the monthly table's "Gross − refunds − fees" column with a note that each amount is counted in its own month (wording and the 12-month default approved by the Owner, option A "Approve all", 2026-12-08; counting held and review_required payouts in Outstanding: Owner "Not now", today's definition kept).

**Files:** `admin/src/pages/Finance.tsx`, `admin/src/__tests__/finance-596-reconciliation.test.tsx`.

**What it affects:** Admin Finance page only (admin and finance roles). The shop and plan counts, the "Owed now" summary (N10) and the Payouts page are unchanged. No SQL, no money movement, no change to either payment route.

**What could break:** If `/api/admin/finance` fails or returns a malformed answer, the page shows the existing error banner and no figures (it never shows a partial total). Changing the date or country now makes one server call each time instead of filtering in the browser.
