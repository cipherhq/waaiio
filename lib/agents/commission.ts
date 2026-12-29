/**
 * Agent pay (F14/F15/S5) — server-side service wrappers over the M712 public RPCs.
 *
 * These are the typed callers for the agent-commission SQL functions. They run with the service-role
 * client (the RPCs are granted to service_role only; the real authority lives in the SECURITY DEFINER
 * functions in the agent_private schema). The daily caller is runAgentCommissionMonth (M715), run from the
 * existing subscription-expiry cron; the admin screen writes through /api/admin/agents (lib/agents/admin.ts).
 * Until the Owner enables a country in agent_commission_settings, accrual writes no rows.
 *
 * Money is never computed in TypeScript here — the band amounts, clock and reversal all live in SQL. These
 * wrappers only pass identifiers through and surface the function's JSON result.
 */
import { createServiceClient } from '@/lib/supabase/service';

export interface AgentPayoutGenerateResult {
  created: boolean;
  reason?: string;
  payoutId?: string;
  netAmountMinor?: number;
}

export interface AgentPayoutPaidResult {
  success: boolean;
  reason?: string;
  replayed?: boolean;
  payoutId?: string;
}

/**
 * Lay down the month's agent-commission ledger rows (idempotent per shop per month). Run on the 1st of the
 * month by the accrual job. `asOf` defaults to today (server computes the month just ended). Returns the
 * number of ledger rows written.
 */
export async function accrueAgentCommission(asOf?: string): Promise<number> {
  const service = createServiceClient();
  const { data, error } = await service.rpc('accrue_agent_commission', asOf ? { p_as_of: asOf } : {});
  if (error) throw new Error(`accrue_agent_commission failed: ${error.message}`);
  return Number(data ?? 0);
}

export interface AgentCommissionMonthResult {
  anchorsStamped: number;
  accrued: number;
}

/**
 * The daily caller (M715): stamp the 24-month clock anchor, once, on active shop links that have none yet
 * (the shop's first paid subscription), then run the accrual for the month just ended. Idempotent, so a
 * daily run catches a late payment and a retry is harmless. Writes nothing while no country is enabled.
 */
export async function runAgentCommissionMonth(asOf?: string): Promise<AgentCommissionMonthResult> {
  const service = createServiceClient();
  const { data, error } = await service.rpc('run_agent_commission_month', asOf ? { p_as_of: asOf } : {});
  if (error) throw new Error(`run_agent_commission_month failed: ${error.message}`);
  const r = (data ?? {}) as Record<string, unknown>;
  return { anchorsStamped: Number(r.anchors_stamped ?? 0), accrued: Number(r.accrued ?? 0) };
}

/**
 * Snapshot an agent's currently payable balance (all unpaid, non-reversed ledger rows for the currency)
 * into a new 'approved' payout, whose amount is the exact sum of those rows.
 */
export async function generateAgentPayout(agentId: string, currency: string): Promise<AgentPayoutGenerateResult> {
  const service = createServiceClient();
  const { data, error } = await service.rpc('generate_agent_payout', { p_agent_id: agentId, p_currency: currency });
  if (error) throw new Error(`generate_agent_payout failed: ${error.message}`);
  const r = (data ?? {}) as Record<string, unknown>;
  return {
    created: Boolean(r.created),
    reason: r.reason as string | undefined,
    payoutId: r.payout_id as string | undefined,
    netAmountMinor: r.net_amount_minor != null ? Number(r.net_amount_minor) : undefined,
  };
}

/**
 * Mark an approved agent payout paid (CAS approved→paid) once it has actually been sent. Requires the
 * single-use step-up authorization and the external transfer reference. Approval alone is never "paid".
 */
export async function markAgentPayoutPaid(args: {
  payoutId: string;
  actorId: string;
  stepUpId: string;
  transferReference: string;
}): Promise<AgentPayoutPaidResult> {
  const service = createServiceClient();
  const { data, error } = await service.rpc('mark_agent_payout_paid', {
    p_payout_id: args.payoutId,
    p_actor_id: args.actorId,
    p_step_up_id: args.stepUpId,
    p_transfer_reference: args.transferReference,
  });
  if (error) throw new Error(`mark_agent_payout_paid failed: ${error.message}`);
  const r = (data ?? {}) as Record<string, unknown>;
  return {
    success: Boolean(r.success),
    reason: r.reason as string | undefined,
    replayed: r.replayed as boolean | undefined,
    payoutId: r.payout_id as string | undefined,
  };
}
