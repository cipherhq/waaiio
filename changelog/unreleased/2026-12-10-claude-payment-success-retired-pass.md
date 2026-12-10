## 2026-12-10 — Payment page: Return to WhatsApp opens a left own number during its 30-day receipt window (M610)

- **What changed:** for a WhatsApp payment that started on an own number the shop has since left, the payment-success page now shows the "Return to WhatsApp" button for that number while its 30-day receipt window is open. Before, the page required the number to be active, so it showed only "Please return to your WhatsApp conversation manually." even though the receipt had just arrived from that number. Owner decision 2026-12-10 (S9 staging test §28, option A): the customer lands in the same chat that got the receipt.
- **Why a migration:** leaving clears the channel's `phone_number` (M596) and keeps the digits only in `own_number_retirements`, which no app role can read. New M610 adds `private.own_number_pass_digits` (SECURITY DEFINER, `search_path ''`) and its `public.svc_own_number_pass_digits` wrapper (SECURITY INVOKER), EXECUTE for service_role only. They return the digits only while M593's pass is `'open'` for that channel and shop, and NULL otherwise. No table, grant or existing function changes.
- **Files:**
  - `supabase/migrations/610_own_number_pass_digits.sql`
  - `docs/ops/610-own-number-pass-digits-rollback.sql`
  - `supabase/catalog-deltas/610_own_number_pass_digits.json`
  - `docs/MIGRATION_REGISTRY.md`
  - `app/payment-success/page.tsx`: one call for a same-shop inactive origin channel. A read error is logged as a page warning, not a receipt error.
  - `lib/__tests__/payment-success-left-number-pass.test.tsx`: rendered page on the real post-leave row shape, with `phone_number` NULL.
  - `lib/__tests__/own-number-pass-digits-610.pg.test.ts`: real PostgreSQL, a real M596 leave, grants, open, closed, none, another shop, NULL inputs, rollback.
  - `.github/workflows/ci.yml`: its own step, with exactly 9 tests passed.
- **Affects:** only WhatsApp-origin payments whose origin channel is inactive and belongs to the payment's shop. Active numbers, shared numbers, web payments and the cross-tenant guard are unchanged. No money, fee, payout or custody change. Release order: apply M610 before the app.
- **Could break:** nothing outside that case. Without M610, or once the window is closed, the number is another shop's, or the answer can't be read, the page fails closed exactly as before.
