import { describe, expect, it } from 'vitest';
import { CARD_PIN_BACK_PREFIX, CARD_PIN_LOG_MASK, CARD_PIN_SET_PREFIX, cardPinChatRefused, isAwaitingCardPin, isPhoneBlockedByShop } from '@/lib/bot/card-pin-guard';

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

/** A stand-in for the two reads: the shop row, and the blocked_phones count. */
function fakeDb(shop: { data: unknown; error: unknown }, blocked: { count: number | null; error: unknown }) {
  const chain = (result: unknown) => {
    const c: Record<string, unknown> = {};
    for (const k of ['select', 'eq', 'or']) c[k] = () => c;
    c.maybeSingle = async () => result;
    c.then = (resolve: (v: unknown) => void) => resolve(result);
    return c;
  };
  return { from: (table: string) => chain(table === 'businesses' ? shop : blocked) } as never;
}
const SHOP = { id: 'b1', metadata: {}, messaging_suspended: false };

describe('isPhoneBlockedByShop', () => {
  it('is true for a blocked phone (table or legacy list), false otherwise', async () => {
    expect(await isPhoneBlockedByShop(fakeDb({ data: null, error: null }, { count: 1, error: null }), '2348000', SHOP)).toBe(true);
    expect(await isPhoneBlockedByShop(fakeDb({ data: null, error: null }, { count: 0, error: null }), '2348000',
      { id: 'b1', metadata: { blocked_phones: ['+2348000'] } })).toBe(true);
    expect(await isPhoneBlockedByShop(fakeDb({ data: null, error: null }, { count: 0, error: null }), '2348000', SHOP)).toBe(false);
  });
  it('counts a read error as blocked', async () => {
    expect(await isPhoneBlockedByShop(fakeDb({ data: null, error: null }, { count: null, error: { message: 'down' } }), '2348000', SHOP)).toBe(true);
  });
});

describe('cardPinChatRefused', () => {
  const ok = { count: 0, error: null };
  it('allows an active shop that did not block the customer', async () => {
    expect(await cardPinChatRefused(fakeDb({ data: SHOP, error: null }, ok), '2348000', 'b1')).toBe(false);
  });
  it('refuses a blocked customer, a suspended shop, a missing shop and any read error', async () => {
    expect(await cardPinChatRefused(fakeDb({ data: SHOP, error: null }, { count: 1, error: null }), '2348000', 'b1')).toBe(true);
    expect(await cardPinChatRefused(fakeDb({ data: { ...SHOP, messaging_suspended: true }, error: null }, ok), '2348000', 'b1')).toBe(true);
    expect(await cardPinChatRefused(fakeDb({ data: null, error: null }, ok), '2348000', 'b1')).toBe(true);
    expect(await cardPinChatRefused(fakeDb({ data: null, error: { message: 'down' } }, ok), '2348000', 'b1')).toBe(true);
    expect(await cardPinChatRefused(fakeDb({ data: SHOP, error: null }, { count: null, error: { message: 'down' } }), '2348000', 'b1')).toBe(true);
  });
});
