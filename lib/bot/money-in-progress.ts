/**
 * Money in progress held only in a bot session (#1790). A session for which this is true is never
 * ended by the shared-number 23505 recovery in bot.service.ts: the customer is mid-payment, so the
 * row is resumed and gets the guidance reply, as before.
 *
 * Every step and key below is cited where the bot writes it. A new money step or key belongs here.
 */
import { PAYMENT_WAITING_STEPS } from '@/lib/payments/stale-button-parser';
import { isAwaitingCardPin } from './card-pin-guard';

/** Money steps beyond PAYMENT_WAITING_STEPS (lib/payments/stale-button-parser.ts). */
export const MONEY_STEPS = [
  'donation_payment',  // crowdfunding.flow.ts:459: shows the payment buttons
  'invoice_pay',       // invoice.flow.ts:192: shows the pay options for an invoice
  'process_payment',   // payment.flow.ts:302: runs the charge
  'saved_card_prompt', // scheduling.flow.ts:4726: saved-card charge choice
  'refund_select',     // handlers/keyword-actions.ts:216: choosing a payment to refund
  'refund_reason',     // handlers/refund-request.ts:207: refund request being written
] as const;

/** Session keys that hold a payment, transfer, deposit, refund or saved-card state in progress. */
export const MONEY_KEYS = [
  'bank_transfer_reference',   // flows/reservation.flow.ts:1054 (and the other transfer offers): transfer awaiting proof
  '_awaiting_transfer_proof',  // flows/shared/bank-transfer-proof.ts:20
  'payment_reference',         // flows/reservation.flow.ts:1040: payment link issued, awaiting "I've Paid"
  '_invoice_ref',              // flows/invoice.flow.ts:270
  '_pending_deposit',          // flows/invoice.flow.ts:268, flows/reservation.flow.ts:1008
  'donation_ref_code',         // flows/crowdfunding.flow.ts:525
  'donation_attempt_key',      // flows/crowdfunding.flow.ts:45
  '_saved_card_payment_id',    // flows/scheduling.flow.ts:4792
  '_saved_card_paid',          // flows/scheduling.flow.ts:4792
  '_saved_card_indeterminate', // flows/shared/saved-card-flow.ts:353
  '_saved_card_requires_auth', // flows/shared/saved-card-flow.ts:368
  '_titan_dva_checkout_order', // flows/executor.ts:1331: virtual-account transfer checkout
  'refund_payments',           // handlers/refund-request.ts:162
  'refund_selected',           // handlers/refund-request.ts:210
  '_pin_set_aside',            // handlers/card-pin-chat.ts:165: a card PIN step set aside for a chat
] as const;

const present = (value: unknown) =>
  value !== undefined && value !== null && value !== false && value !== '' && !(Array.isArray(value) && value.length === 0);

export function holdsMoneyInProgress(session: {
  current_step?: string | null;
  session_data?: Record<string, unknown> | null;
} | null | undefined): boolean {
  if (!session) return false;
  const step = session.current_step ?? '';
  const data = session.session_data ?? {};
  if ((PAYMENT_WAITING_STEPS as readonly string[]).includes(step) || (MONEY_STEPS as readonly string[]).includes(step)) return true;
  if (isAwaitingCardPin(session)) return true;                               // card-pin-guard.ts: PIN steps and _awaiting_card_pin
  if (Array.isArray(data.cart) && data.cart.length > 0) return true;         // flows/ordering.flow.ts: unfinished cart
  return MONEY_KEYS.some((key) => present(data[key]));
}
