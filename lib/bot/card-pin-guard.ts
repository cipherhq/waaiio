import { CARD_PIN_STEPS } from '@/lib/payments/abandoned-card-step';

/** Reply button ids on the shared number: set the PIN in the shop's chat, or go back to the open chat. */
export const CARD_PIN_SET_PREFIX = 'cardpin_set:';
export const CARD_PIN_BACK_PREFIX = 'cardpin_back:';

/** What the chat log keeps instead of a message typed while a card PIN is expected. */
export const CARD_PIN_LOG_MASK = '[hidden]';

/**
 * True when this chat is waiting for the customer's saved-card Waaiio PIN: one of the
 * card PIN steps (create, confirm or replace), or a payment step asking the PIN of a
 * saved card. The next message then belongs to that step alone: no other routing, rule,
 * understanding or log may read it.
 */
export function isAwaitingCardPin(session: {
  current_step?: string | null;
  session_data?: Record<string, unknown> | null;
} | null | undefined): boolean {
  if (!session) return false;
  if (typeof session.current_step === 'string' && CARD_PIN_STEPS.includes(session.current_step)) return true;
  return session.session_data?._awaiting_card_pin === true;
}
