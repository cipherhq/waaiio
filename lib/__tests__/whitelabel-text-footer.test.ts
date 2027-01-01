/**
 * White-label "Powered by" label in WhatsApp text messages.
 *
 * A shop's own white-label switch (`businesses.is_whitelabel`) must hide the
 * "_Powered by Waaiio_" line in text messages the same way it already hides the
 * interactive-menu footer (`getPoweredByInteractiveFooter`). Before this fix the
 * text helper only read the plan, and no plan is white-label, so the line always
 * showed.
 */
import { describe, it, expect, vi } from 'vitest';
import { getPoweredByFooter, getPoweredByInteractiveFooter } from '@/lib/whitelabel';
import {
  getConfirmationMessage,
  getPaymentReceiptMessage,
  getOrderConfirmationMessage,
  getReservationConfirmationMessage,
  getTicketConfirmationMessage,
} from '@/lib/bot/flows/shared/templates';

vi.mock('@/lib/bot/flows/shared/notify-owner', () => ({ notifyOwnerGeneric: vi.fn(() => Promise.resolve()) }));
vi.mock('@/lib/capabilities/service', () => ({ getEnabledCapabilities: vi.fn(async () => []) }));

const POWERED = 'Powered by Waaiio';

describe('getPoweredByFooter honours the per-business white-label switch', () => {
  it('shows the label when the switch is unknown or off (plan is not white-label)', () => {
    expect(getPoweredByFooter('free')).toContain(POWERED);
    expect(getPoweredByFooter('pro', undefined)).toContain(POWERED);
    expect(getPoweredByFooter('premium', null)).toContain(POWERED);
    expect(getPoweredByFooter('premium', false)).toContain(POWERED);
  });

  it('hides the label when the shop is white-label', () => {
    expect(getPoweredByFooter('free', true)).toBe('');
    expect(getPoweredByFooter('premium', true)).toBe('');
    expect(getPoweredByFooter(null, true)).toBe('');
  });

  it('agrees with the interactive menu footer for every combination', () => {
    for (const tier of [null, undefined, 'free', 'pro', 'premium', 'business']) {
      for (const sw of [undefined, null, true, false]) {
        const text = getPoweredByFooter(tier, sw) !== '';
        const menu = getPoweredByInteractiveFooter(tier, sw) !== undefined;
        expect({ tier, sw, text }).toEqual({ tier, sw, text: menu });
      }
    }
  });
});

describe('completion messages follow the switch', () => {
  const base = { subscriptionTier: 'premium' as const };
  const builders: Array<[string, (wl: boolean | undefined) => string]> = [
    ['booking', wl => getConfirmationMessage({ ...base, isWhitelabel: wl, emoji: '✂️', businessName: 'Shop', dateLabel: 'Mon', time: '10:00', quantity: 1, quantityLabel: 'guest', referenceCode: 'WA-BK-1' })],
    ['payment receipt', wl => getPaymentReceiptMessage({ ...base, isWhitelabel: wl, emoji: '💳', businessName: 'Shop', categoryName: 'Dues', amount: 1000, referenceCode: 'WA-PY-1' })],
    ['order', wl => getOrderConfirmationMessage({ ...base, isWhitelabel: wl, businessName: 'Shop', items: [{ name: 'Bag', quantity: 1, price: 1000 }], totalAmount: 1000, referenceCode: 'WA-OR-1' })],
    ['reservation', wl => getReservationConfirmationMessage({ ...base, isWhitelabel: wl, businessName: 'Shop', apartmentName: 'Suite', checkInLabel: 'Mon', checkOutLabel: 'Tue', nights: 1, nightlyRate: 1000, guests: 1, totalAmount: 1000, depositAmount: 0, referenceCode: 'WA-RS-1' })],
    ['ticket', wl => getTicketConfirmationMessage({ ...base, isWhitelabel: wl, eventName: 'Show', dateLabel: 'Mon', venue: 'Hall', quantity: 1, totalAmount: 1000, referenceCode: 'WA-TK-1' })],
  ];

  for (const [name, build] of builders) {
    it(`${name}: shows the label by default and hides it for a white-label shop`, () => {
      expect(build(undefined)).toContain(POWERED);
      expect(build(false)).toContain(POWERED);
      expect(build(true)).not.toContain(POWERED);
    });
  }
});

describe('a real flow reply: feedback thank-you', () => {
  function chain(): Record<string, unknown> {
    const result = Promise.resolve({ data: null, error: null });
    const c: Record<string, unknown> = {};
    for (const m of ['select', 'eq', 'update', 'insert']) c[m] = () => c;
    c.single = () => result;
    c.maybeSingle = () => result;
    c.then = (res: (v: unknown) => unknown, rej: (e: unknown) => unknown) => result.then(res, rej);
    return c;
  }

  async function thanks(isWhitelabel: boolean | null) {
    const { feedbackFlow } = await import('@/lib/bot/flows/feedback.flow');
    const step = feedbackFlow.steps.find(s => s.id === 'feedback_thanks')!;
    const ctx = {
      from: '2348000000000',
      supabase: { from: () => chain() },
      sender: {},
      session: { id: 's1', session_data: { feedback_rating: 5, customer_name: 'Ada' } },
      business: { id: 'b1', name: 'Shop', category: 'other', subscription_tier: 'premium', is_whitelabel: isWhitelabel },
      copyLang: 'en',
      t: async (s: string) => s,
    };
    const out = await step.prompt(ctx as never);
    return (out[0] as { text: string }).text;
  }

  it('keeps the label for a normal shop', async () => {
    expect(await thanks(null)).toContain(POWERED);
    expect(await thanks(false)).toContain(POWERED);
  });

  it('drops the label for a white-label shop', async () => {
    expect(await thanks(true)).not.toContain(POWERED);
  });
});
