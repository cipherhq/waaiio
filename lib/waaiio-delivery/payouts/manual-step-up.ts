/**
 * M631: the exact parameters the admin step-up for a manual rider payment is bound to (action type
 * 'delivery_desk_action'). The admin app sends these objects to /api/admin/step-up/prepare (hashed there as
 * sha256(stableStringify(params))); the riders route passes the same values to private.wdmp_record / wdmp_decide /
 * wdmp_reverse, which build the same text and refuse a mismatch (step_up_invalid).
 * Targets: the rider id (record), the payment or reversal id (confirm, cancel), the payment being reversed (reverse).
 *
 * Dependency-free: imported by the Next.js route and by the Vite admin app.
 */
import { trimSpaces } from '../step-up-params';

export type ManualPayDecision = 'confirm' | 'cancel';

/** Earning ids in the order the database sorts them (byte order; uuids are lower-case hex). */
export function sortedEarningIds(ids: string[]): string[] {
  return [...new Set(ids)].sort();
}

export function manualPayRecordStepUpParams(o: {
  riderId: string; earningIds: string[]; amountMinor: number; bankReference: string; paidOn: string; note: string; overReason?: string;
}): Record<string, unknown> {
  return {
    action: 'manual_pay_record', amount_minor: o.amountMinor, bank_reference: trimSpaces(o.bankReference),
    earning_ids: sortedEarningIds(o.earningIds), note: trimSpaces(o.note), over_reason: trimSpaces(o.overReason ?? ''),
    paid_on: o.paidOn, rider_id: o.riderId,
  };
}

/** Bound to the extra amount (more than the earnings owed; 0 when none) shown to the staff member deciding (Owner Q1 = B). */
export function manualPayDecideStepUpParams(decision: ManualPayDecision, paymentId: string, note: string, overMinor = 0): Record<string, unknown> {
  return { action: `manual_pay_${decision}`, note: trimSpaces(note), over_minor: overMinor, payment_id: paymentId };
}

export function manualPayReverseStepUpParams(paymentId: string, note: string): Record<string, unknown> {
  return { action: 'manual_pay_reverse', note: trimSpaces(note), payment_id: paymentId };
}
