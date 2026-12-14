/**
 * M617: the exact parameters the admin step-up for a Waaiio Delivery desk action is bound to. The admin app sends this
 * object to /api/admin/step-up/prepare (hashed there as sha256(stableStringify(params))); the desk route passes the same
 * note and args to private.wdj_desk, which builds the same text (private.wdj_desk_step_up_text) and refuses a mismatch
 * (step_up_invalid). Action type 'delivery_desk_action', target = the job id.
 *
 * Bound: action, job_id, note, and the arguments the action acts on (DESK_STEP_UP_ARGS), as sent. A step-up for one
 * rider, amount, cancel kind, choice, claim decision or hold cannot be used for another.
 *
 * Dependency-free: imported by the Next.js routes and by the Vite admin app.
 */
import { trimSpaces } from './step-up-params';

/** Desk actions that move money, bypass a proof or decide for the customer: each needs a fresh step-up and a note. */
export const DESK_STEP_UP_ACTIONS = ['confirm_by_phone', 'courier_booked', 'picked_up', 'delivered_phone', 'cancel',
  'customer_choice', 'goods_back', 'claim_decide', 'clear_hold'] as const;
export type DeskStepUpAction = typeof DESK_STEP_UP_ACTIONS[number];

export const DESK_ACTIONS = ['offer', 'confirm_by_phone', 'courier_booked', 'picked_up', 'delivered_code', 'delivered_phone',
  'no_rider', 'customer_choice', 'cancel', 'goods_back', 'reoffer', 'extend_wait', 'claim_open', 'claim_decide', 'clear_hold',
  'task_done', 'reveal'] as const;
export type DeskAction = typeof DESK_ACTIONS[number];

/** The arguments each step-up action is bound to (the same lists as private.wdj_desk_step_up_text). */
export const DESK_STEP_UP_ARGS: Record<DeskStepUpAction, readonly string[]> = {
  confirm_by_phone: ['rider_id'],
  courier_booked: ['cost_minor', 'paid_by'],
  picked_up: [],
  delivered_phone: [],
  cancel: ['kind'],
  customer_choice: ['choice'],
  goods_back: [],
  claim_decide: ['claim_id', 'decision'],
  clear_hold: ['hold_id'],
};

export function deskNeedsStepUp(action: string): action is DeskStepUpAction {
  return (DESK_STEP_UP_ACTIONS as readonly string[]).includes(action);
}

export function deskStepUpParams(action: DeskStepUpAction, jobId: string, note: string,
  args: Record<string, unknown> = {}): Record<string, unknown> {
  const params: Record<string, unknown> = { action, job_id: jobId, note: trimSpaces(note) };
  for (const key of DESK_STEP_UP_ARGS[action]) {
    if (args[key] !== undefined) params[key] = args[key];
  }
  return params;
}
