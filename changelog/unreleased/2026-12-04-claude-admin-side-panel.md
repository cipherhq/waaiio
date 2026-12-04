## 2026-12-04 — Side panel and plain-word status tags (admin redesign step 5, PR-4b-2, F12, F13)

- **Decisions (2026-12-04):**
  - **Owner, Q1:** "Approve all (Recommended)". The plain-word list below is used exactly as approved.
  - **Owner, Q3:** "Tags only for now (Recommended)". Payouts gets plain tags only. Its money buttons stay in the table, and its panel comes with step 6.
  - **Coordinator, Q2 and Q4:** split 4b; the panel is full width on phones.
- **What changed:**
  - **F13 side panel.** On Accounts, Customers, Bookings, Orders and Payments, a row opens its details in a panel on the right, and the list stays on screen. The panel is full width on phones.
    - Esc, ✕ ("Close panel") or Close shuts it.
    - Keyboard focus moves into the panel and stays there (Tab wraps), then returns to the row on close.
    - Rows open with Enter or Space as well as a click (S8).
    - When a dialog or overlay is open on top of the panel (the step-up code, Customers' suspend confirmation, the idle warning), Esc is left to that dialog. Tab from inside the panel moves into it, so it can always be reached and finished from the keyboard.
    - With nothing on top, Esc closes the panel even after focus moved outside it (another row clicked), and focus returns to the last row used.
    - While open, the panel keeps keyboard focus: `aria-modal`, as S8 asks. The list stays visible beside it.
    - The panel content and every action and its gate are unchanged.
  - **F12 plain words**, on those five pages plus Payouts. Customers' history uses the words for each record's own kind (booking, order or payment). Any value not on the list shows as before: underscores as spaces, first letter capital.

    | Kind | Raw value → shown |
    |---|---|
    | Payments | success → Paid · pending → Waiting for payment · failed → Failed · refunded → Refunded |
    | Bookings | pending → Waiting to confirm · confirmed → Confirmed · in_progress → In progress · completed → Done · no_show → Didn't show up · cancelled → Cancelled |
    | Stays | the Bookings words, plus seated → Seated · checked_in → Checked in · checked_out → Checked out |
    | Orders | draft → Draft · pending → New · paid_pending_approval → Paid, waiting for approval · confirmed → Confirmed · processing → Being prepared · ready → Ready · shipped → Sent · delivered → Delivered · cancelled → Cancelled |
    | Accounts | active → Active · pending → Waiting for approval · suspended → Suspended |
    | Payouts | pending → Waiting · held → On hold · review_required → Needs review · approved → Approved, not yet paid · processing → Being paid · paid → Paid · rejected → Rejected · failed → Failed |
  - **Files:**
    - `admin/src/components/SidePanel.tsx` (new), `admin/src/lib/plainStatus.ts` (new);
    - `admin/src/components/StatusBadge.tsx`, which gains an optional `label`; pages that don't pass one are unchanged;
    - the Accounts, Customers, Bookings, Orders, Payments and Payouts pages.
- **Not changed:**
  - The other pages keep `DetailModal` and the raw status words.
  - Customers' suspend confirmation stays a dialog.
  - No data, route, server, database, permission or money change.
- **Tests:**
  - `admin/src/__tests__/side-panel-tags-f12-f13.test.tsx` (13) covers:
    - the exact approved word list, and the fallback for unlisted values;
    - the panel: the list stays; focus moves in; Tab and Shift+Tab wrap; Esc, ✕ and Close close it; focus returns to the row; keys in a dialog on top are left to that dialog; Esc after focus moved outside; full width on phones;
    - Bookings: plain tags for bookings and stays; Enter opens the panel next to the still-visible list; Esc returns focus to the row;
    - Orders: plain tags; Space opens the panel.
  - `customers-email-block.test.tsx` (+2, real Customers page):
    - from the panel, Tab moves into the suspend confirmation, and Esc does not close the panel underneath;
    - the history shows a booking's word ("Waiting to confirm") and a payment's ("Paid"), never payment words for a booking.
  - `payouts-late-errors.test.tsx` (+1): Payouts shows "Waiting" and "Approved, not yet paid", the money buttons stay in the table, and there is no panel.
  - Updated older tests:
    - `businesses-save-truth`: the row now reads "Waiting for approval" or "Active".
    - `part-paid-display`: a cancelled order row now has two "Cancelled" tags, the status tag and the payment tag.
    - `accounts-staff-f29`: finds the panel by its dialog role.
- **Could break:** pages or tests outside the admin app that rely on the old modal markup or the raw status words on these six pages. Inside the admin app, all the related suites pass.
