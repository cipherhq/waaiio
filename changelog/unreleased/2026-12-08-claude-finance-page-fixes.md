## 2026-12-08 — Admin Finance page: reviewer follow-ups from #1294

**What changed:** In `admin/src/pages/Finance.tsx`:
- **Filters on the error screen:** the date and country filters now stay visible there, so an admin can change them instead of being stuck with only "Retry".
- **Start date after end date:** the page stops this before sending any request, and shows "The start date is after the end date. Change one of the dates to see figures."
- **Unreadable dates:** a date the browser accepts but cannot read (a year past 275760) now shows the error banner instead of leaving "Updating…" on screen forever.
- **Monthly table:** it shows every month in the chosen window; the old cap of 24 rows is gone.
- **Empty cards:** a money card with no money shows "—" instead of "₦0".
- **"Currency not recorded":** it is capitalised the same way everywhere on the page.
- **Screen readers:** the country and date inputs have labels, and "Updating…" is announced.

The #1294 changelog line now records the Owner's approval of the wording and the "Not now" decision on Outstanding.

**Files:**
- `admin/src/pages/Finance.tsx`
- `admin/src/__tests__/finance-596-reconciliation.test.tsx`
- `changelog/unreleased/2026-12-08-claude-finance-page.md`

**What it affects:** only the admin Finance page. No SQL, no route change, no money movement.

**What could break:** when the shop list cannot be read, the country menu still lists the chosen country so the menu shows it truthfully. "Retry" no longer shows the full-page spinner; it shows "Updating…" next to the button.

**Known gaps (recorded, not fixed here):**
- MRR/ARR and the plan sections still treat a subscription with no currency as NGN.
- The businesses and subscriptions reads are unpaged, so shop counts, tier shares and MRR/ARR undercount past 1,000 rows.
