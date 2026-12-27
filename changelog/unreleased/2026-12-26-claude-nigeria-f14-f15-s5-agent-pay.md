## 2026-12-26 — Agent pay foundation (F14/F15/S5, inert)

Adds the database foundation for agent pay: a referral agent earns a fixed per-paying-shop-per-month
commission (a country setting, two bands over a 24-month clock), accrued monthly, paid out by an admin with
step-up, and reversed when a subscription is cancel-refunded. Inert until an Owner enables a country — no
agent, no enabled country and no ledger row exist, so nothing accrues or pays, and the refund path keeps
its current behaviour.

**What changed**
- `supabase/migrations/712_agent_commission.sql` — new:
  - Service-only tables (RLS default-deny, service_role read only, no direct writes): `public.agents`,
    `public.business_agents` (shop↔agent link + 24-month clock anchor; a later agent change does not reset
    the clock), `public.agent_commission_settings` (per-country band amounts + switch + term; no country
    seeded here), `public.agent_commission_ledger` (one idempotent row per shop per paid month; copies
    payment facts so it survives business deletion), `public.agent_payouts`.
  - `agent_private` schema with SECURITY DEFINER functions (`search_path=''`, service_role-only):
    `accrue_agent_commission` (monthly, idempotent; band 1 in clock months 2–12, band 2 in 13–24 only when
    the agent meets the paying-shop threshold that month, nothing in month 1 or past the term; only success
    upgrade/renewal charges that cover the month; prepaid releases month by month), `generate_agent_payout`
    (snapshots the unpaid balance into one approved payout), `mark_agent_payout_paid` (CAS approved→paid,
    requires step-up + transfer reference). Public SECURITY INVOKER wrappers for each.
  - In-place rewrite of `subscription_private.complete_subscription_cancel_refund` (M710's function): on a
    successful refund it now reverses, in the SAME transaction, the agent commission for the refunded months
    of the refunded payment (the last `months_refunded` months of that payment's coverage, scoped to that
    charge so an earlier charge or a used month is never touched), and records their sum in
    `reseller_reversal_minor` (was a documented no-op); accrual likewise never earns a refunded month. All
    other behaviour, the signature and the idempotent replay are unchanged.
  - Adds the `agent_payout_mark_paid` admin step-up action (drift-guards the live M710 action set first).
- `docs/ops/712-agent-commission-rollback.sql` — reverses M712 to the exact M710 state. Runs BEFORE M710's
  own rollback (in-place-rewrite ordering): restores M710's function body first, then drops the agent
  objects, then restores the M710 step-up action CHECK.
- `supabase/catalog-deltas/712_agent_commission.json` — oracle-generated catalog delta (PG17).
- `lib/agents/commission.ts` — typed service-role wrappers over the three public RPCs. No caller yet.
- `lib/__tests__/agent-commission-db.test.ts` — disposable-PostgreSQL proof of the catalog contract, the
  accrual bands/clock/eligibility/idempotency, the payout CAS, and the refund reversal. Synthetic amounts.

**What it affects / could break**
- `complete_subscription_cancel_refund` is rewritten in place; the existing admin subscription-refund route
  calls it unchanged. With no agent ledger rows it reverses nothing, so the refund path is behaviour-
  preserving until agent pay is enabled. Regression covered by the M710 and M712 db tests.
- The admin step-up action CHECK gains one action; the drift guard fails closed if the live set has drifted
  from M710's.
- No Nigeria (or any) figure is in this change; band amounts are settings added at enablement.

**Follow-up (not in this PR)**: the monthly accrual cron, admin agent-management + payout UI (F14/F2/F9),
and per-country enablement. Agent-payout activation stays an Owner gate.
