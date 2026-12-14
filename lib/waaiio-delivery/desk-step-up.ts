/**
 * M617: the exact parameters the admin step-up for a Waaiio Delivery desk action is bound to. The admin app sends this
 * object to /api/admin/step-up/prepare (hashed there as sha256(stableStringify(params))); the desk route passes the same
 * values to private.wdj_desk, which builds the same text ({"action","job_id","note"}) and refuses a mismatch
 * (step_up_invalid). Action type 'delivery_desk_action', target = the job id.
 *
 * Dependency-free: imported by the Next.js routes and by the Vite admin app.
 */
import { trimSpaces } from './step-up-params';

/** Desk actions that move money, bypass a proof or decide for the customer: each needs a fresh step-up. */
export const DESK_STEP_UP_ACTIONS = ['confirm_by_phone', 'courier_booked', 'delivered_phone', 'cancel', 'customer_choice',
  'claim_decide', 'clear_hold'] as const;
export type DeskStepUpAction = typeof DESK_STEP_UP_ACTIONS[number];

export const DESK_ACTIONS = ['offer', 'confirm_by_phone', 'courier_booked', 'picked_up', 'delivered_code', 'delivered_phone',
  'no_rider', 'customer_choice', 'cancel', 'goods_back', 'reoffer', 'extend_wait', 'claim_open', 'claim_decide', 'clear_hold',
  'task_done', 'reveal'] as const;
export type DeskAction = typeof DESK_ACTIONS[number];

export function deskNeedsStepUp(action: string): action is DeskStepUpAction {
  return (DESK_STEP_UP_ACTIONS as readonly string[]).includes(action);
}

export function deskStepUpParams(action: DeskStepUpAction, jobId: string, note: string): Record<string, unknown> {
  return { action, job_id: jobId, note: trimSpaces(note) };
}
