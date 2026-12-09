/**
 * M605: the exact parameters an admin step-up is bound to for Waaiio Delivery rider actions. The admin app sends
 * these objects to /api/admin/step-up/prepare (hashed there as sha256(stableStringify(params))); the server route
 * passes the same values to the database, which builds the same text and refuses a mismatch (step_up_invalid).
 *
 * Dependency-free: imported by the Next.js routes and by the Vite admin app.
 */
import { trimSpaces } from '../step-up-params';

/** Action 'delivery_rider_bank_approve', target = the payout account (bank change) id. */
export function bankDecisionStepUpParams(decision: 'approve' | 'reject', reason: string): Record<string, unknown> {
  return { decision, reason: trimSpaces(reason) };
}

/** Action 'delivery_rider_approve', target = the application being approved. Empty when there is no override. */
export function approveStepUpParams(nameOverrideReason: string | null | undefined): Record<string, unknown> {
  return { decision: 'approve', name_override_reason: trimSpaces(nameOverrideReason ?? '') };
}

/** Action 'delivery_rider_adjust', target = the earning being corrected. */
export function adjustStepUpParams(amountMinor: number, idempotencyKey: string, reason: string): Record<string, unknown> {
  return { amount_minor: amountMinor, idempotency_key: idempotencyKey, reason: trimSpaces(reason) };
}

/** Action 'delivery_setting_change', target 'rider_terms'. */
export function riderTermsStepUpParams(body: string, ownerOkRef: string): Record<string, unknown> {
  return { body: trimSpaces(body), owner_ok_ref: trimSpaces(ownerOkRef) };
}
