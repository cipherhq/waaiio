/**
 * Waaiio Delivery PR-2: the customer's checkout, rendered from the real ordering-flow steps (W-D1–W-D9, AT-7–AT-9,
 * AT-20e, OL-T3 at the bot). The database functions are the RPC boundary (their behaviour is proved on real
 * PostgreSQL in waaiio-delivery-604.pg.test.ts); the maps provider is a fake. Step order is the Owner's decision of
 * 2026-12-09 ("Only if she picks it"): the list shows a fee-less "Waaiio Delivery" row; only tapping it asks for a
 * drop-off; the fee first appears on W-D5.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { FlowContext, PromptMessage } from '@/lib/bot/flows/types';

const maps = vi.hoisted(() => ({ provider: null as any }));
const pay = vi.hoisted(() => ({ init: null as any }));
// The shop's live capability check reads the business row; here the shop is an active ordering shop.
vi.mock('@/lib/bot/flows/shared/capability-guard', async importOriginal => ({
  ...(await importOriginal<typeof import('@/lib/bot/flows/shared/capability-guard')>()),
  requireCurrentCapability: async () => ({ allowed: true }),
}));
vi.mock('@/lib/bot/flows/shared/payment', async importOriginal => ({
  ...(await importOriginal<typeof import('@/lib/bot/flows/shared/payment')>()),
  initializePayment: (...a: unknown[]) => pay.init(...a),
}));
vi.mock('@/lib/maps/provider', async importOriginal => ({
  ...(await importOriginal<typeof import('@/lib/maps/provider')>()),
  getCheckoutMapsProvider: () => maps.provider,
}));

import { orderingFlow } from '@/lib/bot/flows/ordering.flow';
import { createMockContext, getStep } from '@/lib/bot/flows/__tests__/helpers';
import { WD_COPY } from '@/lib/waaiio-delivery/bot-copy';
import { WD_DROPOFF_STEP } from '@/lib/waaiio-delivery/checkout';

const ZONES = [
  { id: 'zone-ikeja', name: 'Ikeja', price: 1500, estimated_time: null, is_pickup: false, is_negotiable: false },
  { id: 'zone-pickup', name: 'Pickup at shop', price: 0, estimated_time: null, is_pickup: true, is_negotiable: false },
];
const ELIGIBLE = { eligible: true, blockers: [],
  city: { name: 'Lagos', country_code: 'NG', centre_lat: 6.5244, centre_lng: 3.3792, radius_km: 40 },
  pickup: { lat: 6.6018, lng: 3.3515 } };
const QUOTE = { quote_id: 'q-1', fee_minor: 230000, road_tenths_km: 42, area: 'Surulere',
  formatted: '5 Bode Thomas Street, Surulere, Lagos, Nigeria', expires_at: '2026-12-09T12:30:00Z', currency: 'NGN' };

type Rpc = Record<string, (args: any) => unknown>;
let rpc: Rpc;
let afterOrder = false;
let ctx: FlowContext;

function query(rows: unknown[]) {
  const q: any = {};
  for (const m of ['select', 'eq', 'neq', 'in', 'is', 'not', 'or', 'gte', 'lte', 'order', 'limit', 'update', 'insert']) q[m] = vi.fn(() => q);
  q.single = vi.fn(async () => ({ data: null, error: null }));
  q.maybeSingle = vi.fn(async () => ({ data: null, error: null }));
  q.then = (res: any, rej: any) => Promise.resolve({ data: rows, error: null }).then(res, rej);
  return q;
}

function setup(o: { zones?: unknown[] } = {}) {
  afterOrder = false;
  rpc = {
    svc_wdq_checkout_check: () => ELIGIBLE,
    svc_wd_geocode_cache_get: () => null,
    svc_wd_geocode_cache_put: () => null,
    svc_wdq_create_quote: () => QUOTE,
    svc_wdq_void_quotes: () => 1,
    svc_wdq_quote_state: () => ({ usable: true, fee_minor: QUOTE.fee_minor }),
    calculate_volume_discount: () => null,
    // The shop's own price authority (preview only): the goods total, no tax.
    create_order_atomic: () => ({ is_preview: true, created: false, server_total: 5000, server_discount: 0,
      server_volume_discount: 0, server_addons_total: 0, tax_snapshot: null }),
  };
  maps.provider = {
    name: 'google',
    geocodeDropoff: vi.fn(async () => ({ ok: true, value: { lat: 6.4969, lng: 3.3553, formattedAddress: QUOTE.formatted,
      countryCode: 'NG', placeId: 'p1', precise: true } })),
    reverseGeocode: vi.fn(async () => ({ ok: true, value: { lat: 6.4969, lng: 3.3553, formattedAddress: QUOTE.formatted,
      countryCode: 'NG', placeId: 'p1' } })),
    roadDistanceMetres: vi.fn(async () => ({ ok: true, value: 4200 })),
  };
  ctx = createMockContext({ from: '2348012345678' });
  ctx.business = { ...ctx.business!, name: 'Mama Put', country_code: 'NG', subscription_tier: 'growth' } as any;
  ctx.deferredTransitionMessages = [];
  ctx.session.session_data = { cart: [{ product_id: 'jollof', name: 'Jollof rice', price: 5000, quantity: 1 }] };
  const zones = o.zones ?? ZONES;
  (ctx.supabase as any).from = vi.fn((table: string) => {
    if (table === 'delivery_zones') {
      const q = query(zones);
      q.single = vi.fn(async () => ({ data: (zones as any[]).find(z => q.eq.mock.calls.some((c: unknown[]) => c[0] === 'id' && c[1] === z.id)) ?? null, error: null }));
      return q;
    }
    if (table === 'products') {
      return query([{ id: 'jollof', name: 'Jollof rice', price: 5000, stock_quantity: null, track_inventory: false,
        is_active: true, deleted_at: null }]);
    }
    return query([]);
  });
  (ctx.supabase as any).rpc = vi.fn(async (name: string, args: unknown) => {
    const fn = rpc[name];
    // After the order exists, the shop's own side effects (customer profile, stock, ...) answer empty.
    if (!fn && afterOrder) return { data: null, error: null };
    if (!fn) throw new Error(`unexpected rpc ${name}`);
    return { data: fn(args), error: null };
  });
}

const d = () => ctx.session.session_data as Record<string, any>;
const calls = (name: string) => vi.mocked(ctx.supabase.rpc).mock.calls.filter(c => c[0] === name).map(c => c[1] as any);

/** Enter a step as the executor does: a skipped step hands over to its own next(). */
async function enter(stepId: string): Promise<{ step: string; prompt: PromptMessage[] }> {
  for (let i = 0; i < 10; i++) {
    const step = getStep(orderingFlow, stepId);
    if (step.skipIf && await step.skipIf(ctx)) { stepId = (await step.next(ctx))!; continue; }
    ctx.session.current_step = stepId;
    return { step: stepId, prompt: await step.prompt(ctx) };
  }
  throw new Error('skip loop');
}
/** Answer the current step; returns the next step id, or the error text. */
async function answer(input: string, pin?: { lat: number; lng: number }): Promise<{ next?: string | null; error?: string }> {
  const step = getStep(orderingFlow, ctx.session.current_step);
  ctx.locationPin = pin ?? null;
  const v = await step.validate(input, ctx);
  ctx.locationPin = null;
  if (!v.valid) return { error: v.errorMessage };
  Object.assign(ctx.session.session_data, v.data ?? {});
  return { next: await step.next(ctx) };
}
const rows = (p: PromptMessage[]) => (p[0] as any).items as Array<{ title: string; description: string; postbackText: string }>;

/** Through W-D1 → W-D2 → typed address → W-D3 Yes → W-D5. */
async function toQuote() {
  expect((await enter('select_delivery_zone')).step).toBe('select_delivery_zone');
  expect(await answer('wd_choose')).toEqual({ next: WD_DROPOFF_STEP });
  await enter(WD_DROPOFF_STEP);
  expect(await answer('5 Bode Thomas Street, Surulere')).toEqual({ next: 'wd_confirm_dropoff' });
  await enter('wd_confirm_dropoff');
  expect(await answer('wd_addr_yes')).toEqual({ next: 'wd_quote_confirm' });
  return enter('wd_quote_confirm');
}

beforeEach(() => setup());

describe('W-D1: the delivery choice', () => {
  it('an eligible order shows a fee-less "Waaiio Delivery" row first, then the shop\'s zones and pickup', async () => {
    const { step, prompt } = await enter('select_delivery_zone');
    expect(step).toBe('select_delivery_zone');
    expect(rows(prompt)).toEqual([
      { title: 'Waaiio Delivery', description: '', postbackText: 'wd_choose' },
      { title: 'Ikeja', description: '₦1,500', postbackText: 'zone-ikeja' },
      { title: 'Pickup at shop', description: 'Pickup', postbackText: 'zone-pickup' },
    ]);
    expect(JSON.stringify(prompt)).not.toMatch(/₦2,300|km/);
    expect(calls('svc_wdq_checkout_check')).toEqual([expect.objectContaining({ p_phone: '2348012345678', p_goods_minor: 500000 })]);
    expect(calls('svc_wdq_create_quote')).toEqual([]);
  });

  it('a shop with no zones lists Waaiio Delivery with its own Delivery and Pickup', async () => {
    setup({ zones: [] });
    const { prompt } = await enter('select_delivery_zone');
    expect(rows(prompt).map(r => r.postbackText)).toEqual(['wd_choose', 'delivery', 'pickup']);
    expect(await answer('pickup')).toEqual({ next: 'collect_name' });
  });

  it.each([
    ['OL1 outside Lagos / no approved pickup', ['no_approved_pickup']],
    ['OL2 no on-call admin', ['no_on_call_admin']],
    ['OL3 goods over ₦100,000', ['goods_over_cap']],
    ['OL7 not route B1 or plan', ['route_not_supported', 'plan']],
    ['AT-20h branch order', ['branch_order']],
  ])('%s: the row is hidden and the list is exactly as before', async (_label, blockers) => {
    rpc.svc_wdq_checkout_check = () => ({ eligible: false, blockers });
    const { prompt } = await enter('select_delivery_zone');
    expect(rows(prompt).map(r => r.postbackText)).toEqual(['zone-ikeja', 'zone-pickup']);
  });

  it('no maps key: the row is hidden; logistics shops and price-request carts are never checked', async () => {
    maps.provider = null;
    expect(rows((await enter('select_delivery_zone')).prompt).map(r => r.postbackText)).toEqual(['zone-ikeja', 'zone-pickup']);
    setup();
    d()._force_quote_mode = true;
    await enter('select_delivery_zone');
    expect(calls('svc_wdq_checkout_check')).toEqual([]);
  });

  it('a shop with no zones and no Waaiio Delivery still skips to its delivery details', async () => {
    setup({ zones: [] });
    rpc.svc_wdq_checkout_check = () => ({ eligible: false, blockers: ['plan'] });
    expect((await enter('select_delivery_zone')).step).toBe('delivery_details');
  });

  // PR #1319 review A P3-4: with the Waaiio Delivery row, a shop's 10th zone is not dropped; the zones page.
  it('a shop with 10 zones keeps every zone reachable behind the Waaiio Delivery row', async () => {
    const ten = Array.from({ length: 10 }, (_, i) => ({ id: `z${i + 1}`, name: `Zone ${i + 1}`, price: 1000,
      estimated_time: null, is_pickup: false, is_negotiable: false }));
    setup({ zones: ten });
    const first = rows((await enter('select_delivery_zone')).prompt);
    expect(first.length).toBeLessThanOrEqual(10);
    expect(first[0].postbackText).toBe('wd_choose');
    expect(first.at(-1)!.postbackText).toBe('list_page_more');
    expect(await answer('list_page_more')).toEqual({ next: 'select_delivery_zone' });
    const second = rows((await enter('select_delivery_zone')).prompt);
    expect(second[0].postbackText).toBe('wd_choose');
    const shown = [...first, ...second].map(r => r.postbackText).filter(id => /^z\d+$/.test(id));
    expect(new Set(shown)).toEqual(new Set(ten.map(z => z.id)));
    expect(await answer('z10')).toEqual({ next: 'collect_address' });
    expect(d()).not.toHaveProperty('_wd_picked');
  });

  // PR #1319 review A P2-2: "back" from the drop-off step re-shows the list without any clean-up; a pickup or zone
  // tapped there must never lead to the drop-off question (Owner 2026-12-09), and an open quote is void.
  it.each([
    ['Pickup at shop', 'zone-pickup', 'collect_name', 'pickup'],
    ['a shop zone', 'zone-ikeja', 'collect_address', 'delivery'],
  ])('"back" from W-D2, then %s: no drop-off question', async (_label, input, next, type) => {
    await enter('select_delivery_zone');
    await answer('wd_choose');
    await enter(WD_DROPOFF_STEP);
    ctx.session.current_step = 'select_delivery_zone'; // the executor's "back": re-prompt only, no next()
    expect(await answer(input)).toEqual({ next });
    expect(d().delivery_type).toBe(type);
    expect(d()).not.toHaveProperty('_wd_picked');
  });

  it('"back" from W-D5, then Pickup: the quote is void and no drop-off question', async () => {
    await toQuote();
    ctx.session.current_step = 'select_delivery_zone';
    expect(await answer('zone-pickup')).toEqual({ next: 'collect_name' });
    expect(calls('svc_wdq_void_quotes')).toHaveLength(1);
    expect(d()).not.toHaveProperty('_wd_offer');
    expect(d()).not.toHaveProperty('_wd_picked');
    expect(d().delivery_type).toBe('pickup');
  });

  it('pickup and shop zones never ask for a location and make no quote', async () => {
    await enter('select_delivery_zone');
    expect(await answer('zone-pickup')).toEqual({ next: 'collect_name' });
    setup();
    await enter('select_delivery_zone');
    expect(await answer('zone-ikeja')).toEqual({ next: 'collect_address' });
    expect(calls('svc_wdq_create_quote')).toEqual([]);
    expect(maps.provider.reverseGeocode).not.toHaveBeenCalled();
    expect(d()._wd_picked).toBeUndefined();
  });
});

describe('W-D2 – W-D5: the drop-off and the quote', () => {
  it('W-D2 asks for a pin or address; W-D3 confirms the typed address; W-D5 shows the fee', async () => {
    await enter('select_delivery_zone');
    await answer('wd_choose');
    expect((await enter(WD_DROPOFF_STEP)).prompt).toEqual([{ type: 'text',
      text: 'Where should we deliver? Tap 📎 → Location to send a pin, or type your address.' }]);
    await answer('5 Bode Thomas Street, Surulere');
    expect((await enter('wd_confirm_dropoff')).prompt).toEqual([{ type: 'buttons',
      body: 'Is this your address?\n5 Bode Thomas Street, Surulere, Lagos, Nigeria',
      buttons: [{ id: 'wd_addr_yes', title: 'Yes' }, { id: 'wd_addr_pin', title: 'No, send a pin' }] }]);
    await answer('wd_addr_yes');
    expect((await enter('wd_quote_confirm')).prompt).toEqual([{ type: 'buttons',
      body: "Waaiio Delivery to Surulere: ₦2,300 (4.2 km).\nYou pay for the items and delivery together now. The delivery address can't be changed after you pay.",
      buttons: [{ id: 'wd_continue', title: 'Continue' }, { id: 'wd_change', title: 'Change address' }] }]);
    expect(calls('svc_wdq_create_quote')).toEqual([expect.objectContaining({ p_source: 'address', p_road_metres: 4200,
      p_notes: '5 Bode Thomas Street, Surulere', p_area: 'Surulere', p_goods_minor: 500000, p_session_id: 'test-session-id' })]);
    // WD-S7: no coordinates in the session.
    expect(JSON.stringify(d())).not.toMatch(/6\.49|3\.35/);
  });

  it('AT-20e: W-D5 Continue sets the delivery address to the quoted one', async () => {
    await toQuote();
    expect(await answer('wd_continue')).toEqual({ next: 'collect_name' });
    expect(d()).toMatchObject({ delivery_address: QUOTE.formatted, delivery_type: 'delivery', address_confirmed: true,
      delivery_zone_id: null, _wd_chosen: true });
  });

  it('W-D4: an imprecise address asks for a pin; "No, send a pin" does too', async () => {
    maps.provider.geocodeDropoff = vi.fn(async () => ({ ok: true, value: { lat: 6.5, lng: 3.4, formattedAddress: 'Lagos, Nigeria',
      countryCode: 'NG', placeId: 'p', precise: false } }));
    await enter('select_delivery_zone');
    await answer('wd_choose');
    await enter(WD_DROPOFF_STEP);
    expect(await answer('Surulere')).toEqual({ next: WD_DROPOFF_STEP });
    expect((await enter(WD_DROPOFF_STEP)).prompt).toEqual([{ type: 'text',
      text: "We couldn't find that address exactly. Please send a location pin so the rider finds you." }]);
    setup();
    await enter('select_delivery_zone'); await answer('wd_choose'); await enter(WD_DROPOFF_STEP);
    await answer('5 Bode Thomas Street, Surulere'); await enter('wd_confirm_dropoff');
    expect(await answer('wd_addr_pin')).toEqual({ next: WD_DROPOFF_STEP });
  });

  it('AT-7: a location pin is quoted from its own point; a bare [Location] with no pin asks again', async () => {
    await enter('select_delivery_zone'); await answer('wd_choose'); await enter(WD_DROPOFF_STEP);
    expect(await answer('[Location]')).toEqual({ error: WD_COPY.askDropoff });
    expect(await answer('[Location]', { lat: 6.4969, lng: 3.3553 })).toEqual({ next: 'wd_quote_confirm' });
    expect(maps.provider.reverseGeocode).toHaveBeenCalledWith({ lat: 6.4969, lng: 3.3553 });
    expect(calls('svc_wdq_create_quote')).toEqual([expect.objectContaining({ p_source: 'pin', p_lat: 6.4969, p_lng: 3.3553,
      p_notes: null })]);
  });

  it('W-D5 Change address voids the quote and asks for the drop-off again', async () => {
    await toQuote();
    expect(await answer('wd_change')).toEqual({ next: WD_DROPOFF_STEP });
    expect(calls('svc_wdq_void_quotes')).toEqual([{ p_business_id: 'test-business-id', p_session_id: 'test-session-id' }]);
    expect(d()._wd_offer).toBeUndefined();
    expect((await enter(WD_DROPOFF_STEP)).step).toBe(WD_DROPOFF_STEP);
  });

  it('W-D6: an address outside the service area; the row is not offered again in this checkout', async () => {
    rpc.svc_wdq_create_quote = () => ({ refused: 'outside_service_area' });
    await enter('select_delivery_zone'); await answer('wd_choose'); await enter(WD_DROPOFF_STEP);
    expect(await answer('[Location]', { lat: 7.1, lng: 3.35 })).toEqual({ next: 'select_delivery_zone' });
    expect(ctx.deferredTransitionMessages).toEqual([{ type: 'text',
      text: "Waaiio Delivery isn't available for this address. Please choose another option." }]);
    expect(rows((await enter('select_delivery_zone')).prompt).map(r => r.postbackText)).toEqual(['zone-ikeja', 'zone-pickup']);
  });

  it('W-D7: quote limit, maps failure or an address in another country', async () => {
    for (const make of [
      () => { rpc.svc_wdq_create_quote = () => ({ refused: 'quote_limit' }); },
      () => { maps.provider.roadDistanceMetres = vi.fn(async () => ({ ok: false, reason: 'timeout' })); },
      () => { maps.provider.reverseGeocode = vi.fn(async () => ({ ok: false, reason: 'provider_error' })); },
    ]) {
      setup(); make();
      await enter('select_delivery_zone'); await answer('wd_choose'); await enter(WD_DROPOFF_STEP);
      expect(await answer('[Location]', { lat: 6.5, lng: 3.35 })).toEqual({ next: 'select_delivery_zone' });
      expect(ctx.deferredTransitionMessages).toEqual([{ type: 'text',
        text: 'Waaiio Delivery is not available right now. Please choose another option.' }]);
    }
    setup();
    maps.provider.reverseGeocode = vi.fn(async () => ({ ok: true, value: { lat: 5.6, lng: -0.19, formattedAddress: 'Accra, Ghana',
      countryCode: 'GH', placeId: 'g' } }));
    await enter('select_delivery_zone'); await answer('wd_choose'); await enter(WD_DROPOFF_STEP);
    await answer('[Location]', { lat: 5.6, lng: -0.19 });
    expect(ctx.deferredTransitionMessages).toEqual([{ type: 'text', text: WD_COPY.notForAddress }]);
    expect(calls('svc_wdq_create_quote')).toEqual([]);
  });

  it('another delivery choice after a quote voids it', async () => {
    await toQuote();
    await answer('wd_continue');
    ctx.session.current_step = 'select_delivery_zone';
    d()._wd_can = true;
    expect(await answer('zone-pickup')).toEqual({ next: 'collect_name' });
    expect(calls('svc_wdq_void_quotes')).toHaveLength(1);
    expect(d()).not.toHaveProperty('_wd_chosen');
    expect(d().delivery_type).toBe('pickup');
  });
});

describe('W-D8 / W-D9: the summary, and one payment for goods + delivery (AT-9, PR-3)', () => {
  async function chosen() {
    await toQuote();
    await answer('wd_continue');
    Object.assign(d(), { customer_name: 'Ada', _terms_accepted: true });
  }

  it('W-D8: items, Waaiio Delivery fee and one total; the shop sells the items and Waaiio delivers', async () => {
    await chosen();
    const text = JSON.stringify((await enter('review_order_summary')).prompt);
    expect(text).toContain('Items: ₦5,000\\nWaaiio Delivery (4.2 km): ₦2,300\\nTotal: ₦7,300\\nYour items are sold by Mama Put. Delivery is provided by Waaiio.');
    expect(calls('svc_wdq_quote_state')).toHaveLength(1);
  });

  it('W-D9: an expired quote is priced again; a new price is shown with Continue and Cancel', async () => {
    await chosen();
    rpc.svc_wdq_quote_state = () => ({ usable: false, reason: 'expired' });
    rpc.svc_wdq_requote = () => ({ ...QUOTE, quote_id: 'q-2', fee_minor: 250000 });
    expect((await enter('review_order_summary')).prompt).toEqual([{ type: 'buttons',
      body: 'Your price changed because the quote expired. New delivery price: ₦2,500.',
      buttons: [{ id: 'wd_price_continue', title: 'Continue' }, { id: 'wd_price_cancel', title: 'Cancel' }] }]);
    expect(d()._wd_offer.quoteId).toBe('q-2');
    expect(await answer('wd_price_continue')).toEqual({ next: 'review_order_summary' });
  });

  it('W-D9 Cancel ("Back to delivery choice"): Waaiio Delivery dropped, quote void, the order kept', async () => {
    await chosen();
    rpc.svc_wdq_quote_state = () => ({ usable: false, reason: 'expired' });
    rpc.svc_wdq_requote = () => ({ ...QUOTE, quote_id: 'q-2', fee_minor: 250000 });
    await enter('review_order_summary');
    expect(await answer('wd_price_cancel')).toEqual({ next: 'select_delivery_zone' });
    expect(calls('svc_wdq_void_quotes')).toHaveLength(1);
    expect(d()).not.toHaveProperty('delivery_address');
    expect(d().cart).toHaveLength(1);
    expect(rows((await enter('select_delivery_zone')).prompt).map(r => r.postbackText)).toEqual(['zone-ikeja', 'zone-pickup']);
  });

  it('a voided quote at the summary: W-D7 with Continue back to the delivery choice', async () => {
    await chosen();
    rpc.svc_wdq_quote_state = () => ({ usable: false, reason: 'voided' });
    expect((await enter('review_order_summary')).prompt).toEqual([{ type: 'buttons', body: WD_COPY.notNow,
      buttons: [{ id: 'wd_choose_other', title: 'Continue' }] }]);
    expect(await answer('wd_choose_other')).toEqual({ next: 'select_delivery_zone' });
  });

  // PR #1319 review A/B P2-1: after W-D6 / W-D7 at the summary, a typed "yes" (or anything) never confirms an order
  // with no delivery choice; every answer goes back to the delivery choice.
  it.each(['yes', 'confirm', 'done', 'confirm_order', 'add more', 'hello'])(
    'W-D7 at the summary, then "%s": back to the delivery choice, never to payment', async input => {
      await chosen();
      rpc.svc_wdq_quote_state = () => ({ usable: false, reason: 'voided' });
      await enter('review_order_summary');
      // The choice is unchanged until the answer: nothing was dropped inside the prompt.
      expect(d()._wd_chosen).toBe(true);
      expect(await answer(input)).toEqual({ next: 'select_delivery_zone' });
      expect(d()).not.toHaveProperty('_wd_chosen');
      expect(d()).not.toHaveProperty('delivery_type');
      expect(d()).not.toHaveProperty('delivery_address');
      expect(d()).not.toHaveProperty('_wd_dropped');
      expect(rows((await enter('select_delivery_zone')).prompt).map(r => r.postbackText)).toEqual(['zone-ikeja', 'zone-pickup']);
    });

  it('W-D7 after a refused re-quote at the summary, then "yes": back to the delivery choice', async () => {
    await chosen();
    rpc.svc_wdq_quote_state = () => ({ usable: false, reason: 'expired' });
    rpc.svc_wdq_requote = () => ({ refused: 'quote_cap' });
    expect((await enter('review_order_summary')).prompt).toEqual([{ type: 'buttons', body: WD_COPY.notNow,
      buttons: [{ id: 'wd_choose_other', title: 'Continue' }] }]);
    // Shown again (e.g. after a resend), it is the same notice.
    expect((await enter('review_order_summary')).prompt[0]).toMatchObject({ body: WD_COPY.notNow });
    expect(await answer('yes')).toEqual({ next: 'select_delivery_zone' });
    expect(d()).not.toHaveProperty('delivery_type');
  });

  async function toPayment(attach: () => unknown) {
    await chosen();
    await enter('review_order_summary');
    expect(await answer('confirm_order')).toEqual({ next: 'process_order' });
    rpc.create_order_atomic = (a: any) => a.p_expected_total === 5000 && a.p_shipping_cost === 0
      ? { created: true, order_id: 'order-1', reference_code: 'ORD1' } : { error: 'unexpected' };
    rpc.svc_wdq_attach_quote = attach;
    afterOrder = true;
    pay.init = vi.fn(async () => ({ success: true, paymentUrl: 'https://checkout.paystack.com/x', reference: 'r1' }));
    return (await enter('process_order')).prompt;
  }

  it('AT-9 (PR-3): the quote is tied to the order and one payment of goods + delivery starts (₦5,000 + ₦2,300)', async () => {
    const prompt = await toPayment(() => ({ order_id: 'order-1', quote_id: 'q-1', fee_minor: 230000 }));
    expect(calls('svc_wdq_attach_quote')).toEqual([{ p_quote_id: 'q-1', p_order_id: 'order-1', p_business_id: ctx.business!.id }]);
    expect(pay.init).toHaveBeenCalledTimes(1);
    expect(pay.init.mock.calls[0][1]).toMatchObject({ amount: 7300, orderId: 'order-1' });
    expect(d()._order_total).toBe(7300);
    // No bank transfer, cash or pay on delivery is offered with Waaiio Delivery (WD-F20).
    expect(JSON.stringify(prompt)).not.toMatch(/bank transfer|transfer to|pay on delivery|cash/i);
    expect(JSON.stringify(prompt)).toContain('Waaiio Delivery (4.2 km)');
  });

  it('AT-9 (PR-3): if the quote cannot be tied to the order, no payment starts', async () => {
    const prompt = await toPayment(() => null);
    expect(prompt).toEqual([{ type: 'text', text: WD_COPY.error }]);
    expect(pay.init).not.toHaveBeenCalled();
    expect(vi.mocked(ctx.supabase.from).mock.calls.map(c => c[0])).not.toContain('payments');
  });

  it('AT-20e: the address can\'t be typed over; Edit address means a new drop-off and a new quote', async () => {
    await chosen();
    expect(await getStep(orderingFlow, 'edit_address').validate('somewhere else', ctx)).toEqual({ valid: false,
      errorMessage: WD_COPY.error });
    ctx.session.current_step = 'edit_order_menu';
    d()._order_action = 'address';
    const step = getStep(orderingFlow, 'edit_order_menu');
    const v = await step.validate('edit_address', ctx);
    Object.assign(d(), v.data ?? {});
    expect(await step.next(ctx)).toBe(WD_DROPOFF_STEP);
    expect(calls('svc_wdq_void_quotes')).toHaveLength(1);
    expect(d()).toMatchObject({ _wd_picked: true, _wd_from_summary: true });
  });
});
