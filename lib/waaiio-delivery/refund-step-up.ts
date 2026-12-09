/**
 * M609 (X8 = B): the exact parameters the admin step-up for a Waaiio Delivery refund is bound to. The admin app sends
 * this object to /api/admin/step-up/prepare (hashed there as sha256(stableStringify(params))); the refund route passes
 * the same values to private.wdm_request_delivery_refund, which builds the same text and refuses a mismatch
 * (step_up_invalid). Target = the payment id.
 *
 * Dependency-free: imported by the Next.js routes and by the Vite admin app.
 */
import { trimSpaces } from './step-up-params';

/** Action 'delivery_refund', target = the payment. */
export function deliveryRefundStepUpParams(amountMinor: number, requestKey: string, reason: string): Record<string, unknown> {
  return { amount_minor: amountMinor, reason: trimSpaces(reason), request_key: requestKey };
}
