## 2026-12-28 — Payment fee: public pages and telling shops before a country opens (switched off, nothing sent)

**What changed**
- Public words about shops passing the payment fee to customers, approved by the Owner on 2026-12-28 as written. They show only from the date in the new server setting `CUSTOMER_FEE_PUBLIC_FROM` (unset by default, so every page reads exactly as today). From that date: one sentence is added to "Are there any hidden fees?" (public Help, Pricing) and "What are the fees?" (dashboard Help); public Help gets a new customer question "Why does my total include fees?"; the Terms get section 5.5 (5.6 when the own-number section shows) "Payment fee paid by customers"; the Refund policy gets a paragraph in section 3; llms.txt gets a Pricing line; and the Terms and Refund policy "Last updated" read the switch date. Client pages read the switch from a new public `GET /api/customer-fee/public-words` (`{ from }`, no-store, rate-limited).
- New admin panel "Tell shops before a country opens" on the Countries page. "Check" lists the active shops in a country and where each stands (to be told, told, to retry, started with no result) and sends nothing. "Send" needs a full admin and a security code bound to that country and opening date. It sends each shop not yet told one email and one dashboard alert with the approved notice, and retries only known failures.
- The server refuses to send until the public pages carry the payment fee words (`CUSTOMER_FEE_PUBLIC_FROM`, unset by default), and refuses an opening less than 30 days away.
- Each shop gets a "started" record before anything is sent. If that record cannot be saved, nothing is sent and the run stops. A start with no result is listed for staff and never sent again by itself. Nobody is told twice. No migration: it uses the existing `notifications` and `alerts` tables and the existing `admin_broadcast` security check.

**Files**
- `lib/payments/customerFeeNotice.ts`, `lib/payments/customerFeePublic.ts`, `lib/payments/customerFeePublicWords.ts` (new)
- `app/api/customer-fee/public-words/route.ts`, `hooks/useCustomerFeePublicFrom.ts` (new)
- `app/(marketing)/help/{page,questions}.tsx`, `app/(marketing)/pricing/page.tsx`, `app/dashboard/help/page.tsx`, `app/(marketing)/terms/page.tsx`, `app/(marketing)/refund-policy/page.tsx` (now rendered on each request), `app/llms.txt/{content,route}.ts`
- `app/api/admin/customer-fee/notice/route.ts` (new)
- `admin/src/components/CustomerFeeNoticePanel.tsx` (new), `admin/src/pages/Countries.tsx` (mounts it)
- `lib/__tests__/customer-fee-announcement.pg.test.ts`, `lib/__tests__/customer-fee-public-wording.test.tsx`, `admin/src/__tests__/customer-fee-notice-panel.test.tsx` (new); `lib/__tests__/marketing-country-pricing.test.tsx` stubs the new hook, as it does the other word hooks

**Affects**
- Admin staff only, until staff set the switch date. Shops get nothing until an admin sends, and sending is refused while the public words are off.
- The Refund policy page is now rendered on each request instead of once at build, so it can read the switch.

**What could break**
- Nothing expected: no existing screen, table or route changes. (Corrected 2026-12-28: as first merged, two sends for the same country at the same moment could each tell the same shops, once per run, not only one shop. The follow-up `claude/fee-notice-review-followups` closes that.)
