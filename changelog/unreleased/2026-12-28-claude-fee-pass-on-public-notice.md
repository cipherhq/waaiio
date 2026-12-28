## 2026-12-28 — Payment fee: tell a country's shops before it opens (switched off, nothing sent)

**What changed**
- New admin panel "Tell shops before a country opens" on the Countries page. "Check" lists the active shops in a country and where each stands (to be told, told, to retry, started with no result) and sends nothing. "Send" needs a full admin and a security code bound to that country and opening date. It sends each shop not yet told one email and one dashboard alert with the approved notice, and retries only known failures.
- The server refuses to send until the public pages carry the payment fee words (`CUSTOMER_FEE_PUBLIC_FROM`, unset by default), and refuses an opening less than 30 days away.
- Each shop gets a "started" record before anything is sent. If that record cannot be saved, nothing is sent and the run stops. A start with no result is listed for staff and never sent again by itself. Nobody is told twice. No migration: it uses the existing `notifications` and `alerts` tables and the existing `admin_broadcast` security check.

**Files**
- `lib/payments/customerFeeNotice.ts`, `lib/payments/customerFeePublic.ts` (new)
- `app/api/admin/customer-fee/notice/route.ts` (new)
- `admin/src/components/CustomerFeeNoticePanel.tsx` (new), `admin/src/pages/Countries.tsx` (mounts it)
- `lib/__tests__/customer-fee-announcement.pg.test.ts`, `admin/src/__tests__/customer-fee-notice-panel.test.tsx` (new)

**Affects**
- Admin staff only. Shops get nothing until an admin sends, and sending is refused while the public words are off.

**What could break**
- Nothing expected: no existing screen, table or route changes. Two admins sending for the same country at the same moment could each send one shop's notice; the panel is admin-only and the run is manual.
