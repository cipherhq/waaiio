/**
 * M624: the exact parameters the admin step-up for a rider payout or float action is bound to (action type
 * 'delivery_desk_action'). The admin app sends these objects to /api/admin/step-up/prepare (hashed there as
 * sha256(stableStringify(params))); the payouts route passes the same values to private.wdp_admin / wdp_top_up, which
 * build the same text and refuse a mismatch (step_up_invalid). Target: the payout id, the top-up id, or 'float' for
 * a new top-up.
 *
 * Dependency-free: imported by the Next.js route and by the Vite admin app.
 */
import { trimSpaces } from '../step-up-params';

export type PayoutAdminAction = 'check' | 'reopen' | 'release_cap';
export type TopUpDecision = 'approve' | 'reject';

export function payoutStepUpParams(action: PayoutAdminAction, payoutId: string, note: string): Record<string, unknown> {
  return { action: `payout_${action}`, note: trimSpaces(note), payout_id: payoutId };
}

export function topUpRecordStepUpParams(amountMinor: number, bankReference: string, note: string): Record<string, unknown> {
  return { action: 'float_top_up_record', amount_minor: amountMinor, bank_reference: trimSpaces(bankReference), note: trimSpaces(note) };
}

export function topUpDecideStepUpParams(decision: TopUpDecision, topUpId: string, note: string): Record<string, unknown> {
  return { action: `float_top_up_${decision}`, note: trimSpaces(note), top_up_id: topUpId };
}
