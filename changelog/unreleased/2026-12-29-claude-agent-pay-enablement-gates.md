## 2026-12-29 — Agent pay enablement gates (M716, #1614)

- **What changed:** migration `supabase/migrations/716_agent_pay_enablement_gates.sql` (rollback `docs/ops/716-agent-pay-enablement-gates-rollback.sql`) and the admin Agents page close the eight #1614 "enablement gates for agent pay". Agent pay stays off. No country is seeded or enabled.
  - **1. Reversal re-check.** A refund reversal re-checks each ledger row's newest version, so a row that a payout generation took at the same moment is never reversed.
  - **2. Accrual and refunds in order.** Accrual and refund completion now wait for each other on the refunded payment. A refund that completes first means that month is never accrued. An accrual that runs first is reversed by the refund.
  - **3. Accrual count (B2).** Accrual reports the rows it actually wrote.
  - **4. Column name (B3).** `subscription_refunds.reseller_reversal_minor` is renamed `agent_reversal_minor`. It has only ever held the agent-commission reversed total.
  - **5. Earnings after the link (Owner decision 2026-12-29, "yes, only months after the link").** An agent earns only for a month that ended after the shop was linked to them.
  - **6. Payout paths.** M712's ungated public `generate_agent_payout` / `mark_agent_payout_paid` wrappers are dropped, along with their unused TypeScript callers in `lib/agents/commission.ts`. The only payout paths are the step-up-gated admin functions.
  - **7. Keyboard access.** On `admin/src/pages/Agents.tsx` the agent opens from a real button, so it works from the keyboard (WCAG 2.1.1).
  - **8. Term label.** The shop's "N of …" label uses the country's `term_months` (now returned by `admin_agent_detail`).
  - Three functions are rewritten in place, each guarded on its exact live body: `accrue_agent_commission` (M715), `complete_subscription_cancel_refund` (M712) and `admin_agent_detail` (M715).
- **Why:** #1614 says every gate must be fixed before any country gets an `agent_commission_settings` row (Owner: "before switching it on for Nigeria fix that too").
- **What it affects:**
  - Agent accrual, subscription refund completion and the admin agent detail. All are inert until a country is enabled.
  - The column rename has no app reader.
  - Tests: new `lib/__tests__/agent-pay-gates-db.test.ts` (13, with a CI step). `agent-commission-db`, `subscription-cancel-refund-db` and `agent-pay-admin-715-db` are updated for the column name, link dates and rollback order.
- **What could break:**
  - Running M715's or M712's rollback without first running M716's. The order is M716, then M715, then M712.
  - A future caller of the dropped public payout wrappers. It must use the admin step-up functions instead.
