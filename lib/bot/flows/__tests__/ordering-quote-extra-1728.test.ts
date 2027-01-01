import { beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import type { FlowContext } from '@/lib/bot/flows/types';

// #1728: a "Price Request" extra (price_type 'quote') goes to the shop as a price request (Owner 2026-12-31)
// instead of the fixed-price check, which the order authority refuses for such extras.
const h = vi.hoisted(() => ({ order: vi.fn(), eligibility: vi.fn(), quoteState: vi.fn(), voidQuotes: vi.fn() }));
vi.mock('@/lib/waaiio-delivery/checkout', async importOriginal => ({
  ...await importOriginal<object>(),
  checkCheckoutEligibility: h.eligibility, checkoutQuoteState: h.quoteState, voidCheckoutQuotes: h.voidQuotes,
}));
vi.mock('@/lib/tier-limits', () => ({ checkTierLimit: vi.fn().mockResolvedValue({ allowed: true, softBlock: false }) }));
vi.mock('@/lib/tax/server-quote', async importOriginal => ({ ...await importOriginal<object>(), quoteOrderTax: h.order }));

function context(addonPriceType: 'fixed' | 'quote', data: Record<string, unknown>): FlowContext {
  const from = (table: string) => {
    const chain: Record<string, unknown> = {};
    for (const name of ['select', 'in', 'eq', 'order', 'limit']) chain[name] = () => chain;
    const rows = table === 'product_addons'
      ? [{ id: 'a', name: 'Engraving', price: 0, price_type: addonPriceType, is_active: true, business_id: 'business', product_id: 'p' }]
      : [{ id: 'p', name: 'Ring', price: 10, is_active: true, track_inventory: false, deleted_at: null }];
    chain.single = async () => ({ data: rows[0], error: null });
    chain.then = (resolve: (value: unknown) => unknown) => Promise.resolve({ data: rows, error: null }).then(resolve);
    return chain;
  };
  return {
    session: { id: 'session', user_id: 'user', session_data: data },
    business: { id: 'business', name: 'Shop', country_code: 'US', category: 'retail', metadata: {} },
    from: '15550000001', copyLang: 'en',
    supabase: { from, rpc: vi.fn().mockResolvedValue({ data: 0, error: null }) },
    sender: { sendText: vi.fn() }, t: async (text: string) => text,
  } as unknown as FlowContext;
}

const cartWithExtra = () => [{ product_id: 'p', name: 'Ring', price: 10, quantity: 1, addons: [{ id: 'a', name: 'Engraving', price: 0, quantity: 1 }] }];

async function steps() {
  const { orderingFlow } = await import('@/lib/bot/flows/ordering.flow');
  const get = (id: string) => orderingFlow.steps.find(step => step.id === id)!;
  return { review: get('review_order_summary'), get };
}

describe('#1728 Price Request extra at the order summary', () => {
  // The flow module is large; load it once, outside the per-test timeout.
  beforeAll(async () => { await import('@/lib/bot/flows/ordering.flow'); }, 60_000);
  beforeEach(() => {
    h.order.mockReset(); h.eligibility.mockReset(); h.quoteState.mockReset(); h.voidQuotes.mockReset();
    h.eligibility.mockResolvedValue({ eligible: false, blockers: ['test'] });
    h.quoteState.mockResolvedValue({ usable: true });
    h.voidQuotes.mockResolvedValue(undefined);
  });

  it('skips the fixed-price check and offers only the price request and edit', async () => {
    const { review } = await steps();
    const ctx = context('quote', { cart: cartWithExtra(), delivery_type: 'pickup' });
    const text = JSON.stringify(await review.prompt!(ctx));
    expect(h.order).not.toHaveBeenCalled();
    expect(text).toContain('request_quote');
    expect(text).toContain('edit_order');
    expect(text).not.toContain('confirm_order');
    expect(text).toContain('💬 Some extras are priced by the shop');
    expect(text).not.toContain('could not be checked');
    expect(ctx.session.session_data._quote_extra_cart).toBe(true);
  });

  it('sends the tap and a typed confirm to the price request, never to process_order', async () => {
    const { review } = await steps();
    const ctx = context('quote', { cart: cartWithExtra(), delivery_type: 'pickup' });
    await review.prompt!(ctx);
    for (const input of ['request_quote', 'confirm', 'yes']) {
      const result = await review.validate!(input, ctx);
      expect(result.valid).toBe(true);
      Object.assign(ctx.session.session_data, result.data);
      expect(await review.next!(ctx)).toBe('submit_quote_request');
    }
  });

  it('keeps the fixed-price check and Confirm for a cart without a Price Request extra', async () => {
    const { review } = await steps();
    h.order.mockResolvedValue({ server_total: 10, server_discount: 0, server_volume_discount: 0, server_addons_total: 0, tax_snapshot: null });
    const ctx = context('fixed', { cart: cartWithExtra(), delivery_type: 'pickup', _quote_extra_cart: true });
    const text = JSON.stringify(await review.prompt!(ctx));
    expect(h.order).toHaveBeenCalledTimes(1);
    expect(text).toContain('confirm_order');
    expect(ctx.session.session_data._quote_extra_cart).toBeUndefined();
    const result = await review.validate!('confirm', ctx);
    Object.assign(ctx.session.session_data, result.data);
    expect(await review.next!(ctx)).toBe('process_order');
  });

  it('keeps Waaiio Delivery off while a Price Request extra is in the cart, and back on once it is removed', async () => {
    const { get } = await steps();
    const ctx = context('quote', {
      current_addons: [], _addon_action: 'selected',
      _selected_addon: { id: 'a', name: 'Engraving', price: 0, price_type: 'quote', is_negotiable: false },
    });
    expect(await get('select_addons').next!(ctx)).toBe('addon_continue');
    expect(ctx.session.session_data._quote_addon_ids).toEqual(['a']);
    expect(ctx.session.session_data.current_addons).toEqual([{ id: 'a', name: 'Engraving', price: 0, quantity: 1 }]);
    const zone = get('select_delivery_zone');
    await zone.skipIf!(ctx);
    expect(ctx.session.session_data._wd_can).toBe(false);
    expect(h.eligibility).not.toHaveBeenCalled();

    // Moved into the cart: still a price request.
    ctx.session.session_data.cart = cartWithExtra();
    ctx.session.session_data.current_addons = [];
    await zone.skipIf!(ctx);
    expect(h.eligibility).not.toHaveBeenCalled();

    // The item with the extra is removed: the delivery check runs again from the cart as it now stands.
    ctx.session.session_data.cart = [{ product_id: 'p', name: 'Ring', price: 10, quantity: 1 }];
    h.eligibility.mockResolvedValue({ eligible: true, blockers: [] });
    await zone.skipIf!(ctx);
    expect(h.eligibility).toHaveBeenCalledTimes(1);
    expect(ctx.session.session_data._wd_can).toBe(true);
  });

  it('drops a Waaiio Delivery choice made before the Price Request extra was added, without re-quoting it', async () => {
    const { review } = await steps();
    const ctx = context('quote', {
      cart: cartWithExtra(), delivery_type: 'delivery', delivery_address: '5 Some Street',
      _wd_chosen: true, _wd_offer: { quoteId: 'q-1', feeMinor: 230000, roadTenthsKm: 42, area: 'Area', formatted: '5 Some Street' },
    });
    const text = JSON.stringify(await review.prompt!(ctx));
    expect(text).toContain('wd_choose_other');
    expect(text).not.toContain('request_quote');
    expect(h.quoteState).not.toHaveBeenCalled();
    expect(h.order).not.toHaveBeenCalled();
    expect(typeof ctx.session.session_data._wd_dropped).toBe('string');
    // Any answer goes back to the delivery choice, where the offer is voided and forgotten.
    const result = await review.validate!('confirm', ctx);
    Object.assign(ctx.session.session_data, result.data);
    expect(await review.next!(ctx)).toBe('select_delivery_zone');
    expect(h.voidQuotes).toHaveBeenCalledTimes(1);
    expect(ctx.session.session_data._wd_chosen).toBeUndefined();
    expect(ctx.session.session_data._wd_offer).toBeUndefined();
  });

  it('lets Waaiio Delivery back once the shop reprices the extra from Price Request to a fixed price', async () => {
    const { review, get } = await steps();
    h.order.mockResolvedValue({ server_total: 10, server_discount: 0, server_volume_discount: 0, server_addons_total: 0, tax_snapshot: null });
    // The extra was a Price Request when added; the shop has since given it a fixed price.
    const ctx = context('fixed', { cart: cartWithExtra(), delivery_type: 'pickup', _quote_addon_ids: ['a'] });
    const text = JSON.stringify(await review.prompt!(ctx));
    expect(text).toContain('confirm_order');
    expect(ctx.session.session_data._quote_addon_ids).toEqual([]);
    h.eligibility.mockResolvedValue({ eligible: true, blockers: [] });
    await get('select_delivery_zone').skipIf!(ctx);
    expect(h.eligibility).toHaveBeenCalledTimes(1);
    expect(ctx.session.session_data._wd_can).toBe(true);
  });

  // Regression guard (Graphify finding on #1771, not valid at this head): WAAIIO_DELIVERY_PAYMENT_READY is true, so the
  // delivery payment check never answers first, and a typed confirm on a price-request cart reaches the price request.
  it('sends a typed confirm on a price-request cart to the price request even with a Waaiio Delivery choice', async () => {
    const { review } = await steps();
    const ctx = context('quote', { cart: cartWithExtra(), _quote_extra_cart: true, _wd_chosen: true });
    const result = await review.validate!('confirm', ctx);
    expect(result).toEqual({ valid: true, data: { _order_action: 'quote' } });
  });
});
