import { describe, expect, it } from 'vitest';
import { CARD_PIN_BACK_PREFIX, CARD_PIN_LOG_MASK, CARD_PIN_SET_PREFIX, isAwaitingCardPin } from '@/lib/bot/card-pin-guard';

describe('isAwaitingCardPin', () => {
  it('is true at each card PIN step', () => {
    for (const step of ['save_card_pin', 'verify_card_pin', 'replace_card_pin']) {
      expect(isAwaitingCardPin({ current_step: step, session_data: {} })).toBe(true);
    }
  });
  it('is true at a payment step that asked for a saved card PIN', () => {
    expect(isAwaitingCardPin({ current_step: 'process_payment', session_data: { _awaiting_card_pin: true } })).toBe(true);
    expect(isAwaitingCardPin({ current_step: 'process_order', session_data: { _awaiting_card_pin: true, _saved_method_id: 'm' } })).toBe(true);
  });
  it('is false once the payment step no longer waits, or never did', () => {
    expect(isAwaitingCardPin({ current_step: 'process_payment', session_data: { _awaiting_card_pin: false } })).toBe(false);
    expect(isAwaitingCardPin({ current_step: 'process_payment', session_data: {} })).toBe(false);
    expect(isAwaitingCardPin({ current_step: 'enter_amount', session_data: { _awaiting_card_pin: 'true' } })).toBe(false);
    expect(isAwaitingCardPin({ current_step: 'select_capability' })).toBe(false);
    expect(isAwaitingCardPin({ current_step: null, session_data: null })).toBe(false);
  });
  it('is false with no chat', () => {
    expect(isAwaitingCardPin(null)).toBe(false);
    expect(isAwaitingCardPin(undefined)).toBe(false);
  });
  it('the log mark and button ids hold no digits', () => {
    expect(CARD_PIN_LOG_MASK).not.toMatch(/\d/);
    expect(CARD_PIN_SET_PREFIX).not.toBe(CARD_PIN_BACK_PREFIX);
  });
});
