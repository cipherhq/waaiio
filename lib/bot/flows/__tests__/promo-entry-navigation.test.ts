import { describe, expect, it, vi } from 'vitest';
import { createMockContext, getStep } from './helpers';
import { orderingFlow } from '../ordering.flow';
import { schedulingFlow } from '../scheduling.flow';
import { FlowExecutor } from '../executor';
import { handleEscapeHatch } from '../../handlers/escape-hatches';
import type { BotContext, BotSession } from '../../bot-types';
import type { FlowContext } from '../types';
import { resolvePromoEntryPostback } from '../shared/checkout-promo-navigation';

const variants = [
  { flow: 'ordering', definition: orderingFlow, enter: 'enter_promo', decline: 'skip_promo', next: 'select_delivery_zone', codeKey: 'promo_code', discountKey: 'discount_amount', abandoned: { _promo_action: 'enter', promo_code_id: 'old', promo_code: 'OLD', discount_amount: 20 }, selections: { cart: [{ product_id: 'item', name: 'Hoodie', price: 1000, quantity: 2 }], delivery_phone: '+1234' } },
  { flow: 'scheduling', definition: schedulingFlow, enter: 'promo_yes', decline: 'promo_no', next: 'select_quantity', codeKey: '_promo_code', discountKey: '_promo_discount', abandoned: { _promo_entering: true, _promo_id: 'old', _promo_code: 'OLD', _promo_discount: 20 }, selections: { service_id: 'item', service_price: 1000, selected_date: '2027-01-03' } },
] as const;
type Variant = typeof variants[number];

function setup(v: Variant, codes: string[] = [], error: unknown = null, active = true) {
  const ctx = createMockContext();
  ctx.business!.flow_type = v.flow;
  const promoLookups: unknown[] = [];
  const codeRow = (code: string) => ({
    id: 'promo-1', code, business_id: ctx.business!.id, is_active: active,
    discount_type: 'percentage', discount_value: 10, min_order_amount: 0,
    max_uses: 10, current_uses: 0, applicable_services: ['item'], applicable_flow_types: [v.flow],
  });
  const from = vi.fn((table: string) => {
    let code: string | undefined;
    let activeOnly = false;
    const q = {
      select: () => q, update: () => q, limit: () => q, not: () => q, lte: () => q, order: () => q,
      eq: (key: string, value: unknown) => { if (key === 'code') code = String(value); if (key === 'is_active') activeOnly = value === true; return q; },
      single: async () => ({ data: table === 'businesses' ? ctx.business : null, error: null }),
      maybeSingle: async () => {
        if (table !== 'promo_codes') return { data: null, error: null };
        promoLookups.push(code);
        return { data: code && codes.includes(code) && (!activeOnly || active) ? codeRow(code) : null, error };
      },
      then: (resolve: (value: unknown) => unknown) => resolve({ data: table === 'promo_codes' ? codes.map(codeRow) : [], count: 0, error: null }),
    };
    return q;
  });
  const rpc = vi.fn(async (name: string, _args?: Record<string, unknown>) => ({ data: name === 'update_session_cas' ? { success: true, version: 2 } : null, error: null }));
  ctx.supabase = { from, rpc } as unknown as typeof ctx.supabase;
  ctx.session.session_data = { ...v.selections, active_capability: v.flow, capabilities: [v.flow] };
  ctx.mediaType = 'text';
  return { ctx, promoLookups, rpc };
}

function expectCleared(v: Variant, data: Record<string, unknown>) {
  for (const key of Object.keys(v.abandoned)) expect(data[key]).toBeUndefined();
  expect(data._checkout_promo_entry).toBeUndefined();
  expect(data).toMatchObject(v.selections);
}

async function entryControls(v: Variant, ctx: FlowContext) {
  ctx.session.current_step = 'enter_promo_code';
  const [message] = await getStep(v.definition, 'enter_promo_code').prompt(ctx);
  if (message.type !== 'buttons') throw new Error('Expected promo-entry buttons');
  const [back, proceed] = message.buttons;
  expect(back.id).toMatch(/^promo_entry:back:[0-9a-f-]{36}$/);
  expect(proceed.id).toMatch(/^promo_entry:continue:[0-9a-f-]{36}$/);
  expect(back.title).toContain('Back');
  expect(proceed.title).toBe('Continue without');
  expect(message.body).toContain('promo code');
  return { back: back.id, proceed: proceed.id };
}

describe.each(variants)('$flow promo navigation', v => {
  const offer = getStep(v.definition, 'apply_promo');
  const entry = getStep(v.definition, 'enter_promo_code');

  it('offers Back and Continue without promo after choosing to enter a code', async () => {
    const { ctx } = setup(v);
    ctx.mediaType = 'button';
    const answer = await offer.validate(v.enter, ctx);
    Object.assign(ctx.session.session_data, answer.data);
    expect(await offer.next(ctx)).toBe('enter_promo_code');
    const first = await entryControls(v, ctx);
    expect(await entryControls(v, ctx)).toEqual(first);
    expect(resolvePromoEntryPostback(ctx.session, first.back, 'button')).toBe('back');
    expect(resolvePromoEntryPostback(ctx.session, first.proceed, 'button')).toBe('continue');
  });

  it('Continue tap preserves selections, clears promo fields and never looks up a candidate code', async () => {
    const { ctx, promoLookups } = setup(v, ['NO', 'SKIP']);
    Object.assign(ctx.session.session_data, v.abandoned);
    ctx.mediaType = 'button';
    const { proceed } = await entryControls(v, ctx);
    expect((await entry.validate(proceed, ctx)).valid).toBe(true);
    expectCleared(v, ctx.session.session_data);
    expect(await entry.next(ctx)).toBe(v.next);
    expect(promoLookups).toEqual([]);
    expect(ctx.sender.sendText).not.toHaveBeenCalled();
  });

  it.each(['SKIP', 'NO'])('typed %s matches and applies a valid code before treating it as decline', async code => {
    for (const step of [offer, entry]) {
      const { ctx, promoLookups } = setup(v, [code]);
      const result = await step.validate(code.toLowerCase(), ctx);
      expect(result).toMatchObject({ valid: true, data: { [v.codeKey]: code, [v.discountKey]: v.flow === 'ordering' ? 200 : 100 } });
      Object.assign(ctx.session.session_data, result.data);
      expect(await step.next(ctx)).toBe(v.next);
      expect(promoLookups).toEqual([code]);
    }
  });

  it.each(['SKIP', 'NO'])('typed unmatched %s skips, but a failed lookup does not', async code => {
    for (const step of [offer, entry]) {
      const { ctx, promoLookups } = setup(v);
      Object.assign(ctx.session.session_data, v.abandoned);
      expect((await step.validate(code.toLowerCase(), ctx)).valid).toBe(true);
      expectCleared(v, ctx.session.session_data);
      expect(await step.next(ctx)).toBe(v.next);
      expect(promoLookups).toEqual([code]);
      const failed = setup(v, [], { message: 'DB unavailable' });
      expect((await step.validate(code, failed.ctx)).valid).toBe(false);
    }
  });

  it.each(['SKIP', 'NO'])('rejects a matching inactive %s as a promo instead of skipping', async code => {
    for (const step of [offer, entry]) {
      const { ctx, promoLookups } = setup(v, [code], null, false);
      expect((await step.validate(code, ctx)).valid).toBe(false);
      expect(promoLookups).toEqual([code]);
    }
  });

  it('an unrelated interactive reply never enters the promo lookup', async () => {
    const { ctx, promoLookups } = setup(v, ['SAVE20']);
    ctx.mediaType = 'button';
    expect((await entry.validate('SAVE20', ctx)).valid).toBe(false);
    expect(promoLookups).toEqual([]);
  });

  it('allows an actual typed promo code sharing the machine prefix', async () => {
    for (const step of [offer, entry]) {
      const { ctx, promoLookups } = setup(v, ['PROMO_ENTRY:SUMMER']);
      expect(await step.validate('promo_entry:summer', ctx)).toMatchObject({ valid: true, data: { [v.codeKey]: 'PROMO_ENTRY:SUMMER' } });
      expect(promoLookups).toEqual(['PROMO_ENTRY:SUMMER']);
    }
  });

  it.each([
    ['same language', 'switch to English', {}],
    ['unavailable language', 'switch to French', {}],
    ['cancelled pending switch', 'no', { _pending_language_switch: { language: 'pcm', persistent: false } }],
  ])('persists newly issued legacy entry controls before sending a %s re-prompt', async (_label, input, data) => {
    const { ctx, rpc } = setup(v);
    const session = { ...ctx.session, current_step: 'enter_promo_code', conversation_log: [], session_data: { ...ctx.session.session_data, ...data } as Record<string, unknown> };
    const persisted: string[] = [];
    const persistOrders: number[] = [];
    rpc.mockImplementation(async (name, args) => {
      if (name === 'update_session_cas') {
        const token = (args?.p_session_data as Record<string, unknown> | undefined)?._checkout_promo_entry;
        if (typeof token === 'string') {
          persisted.push(token);
          persistOrders.push(rpc.mock.invocationCallOrder.at(-1)!);
        }
      }
      return { data: name === 'update_session_cas' ? { success: true, version: 2 } : null, error: null };
    });
    const executor = new FlowExecutor(ctx.supabase, ctx.sender, ctx.standalone, ctx.intelligence);
    await executor.execute(ctx.from, input, session, ctx.business, undefined, 'text');
    expect(session.current_step).toBe('enter_promo_code');
    const token = session.session_data._checkout_promo_entry;
    expect(token).toEqual(expect.any(String));
    expect(persisted).toContain(token);
    expect(persistOrders[0]).toBeLessThan(vi.mocked(ctx.sender.sendButtons).mock.invocationCallOrder[0]);
    expect(ctx.sender.sendButtons).toHaveBeenCalledWith(expect.objectContaining({
      buttons: expect.arrayContaining([expect.objectContaining({ id: `promo_entry:continue:${token}` })]),
    }));
  });

  it('invalid code retry through executor sends both choices again', async () => {
    const { ctx, rpc } = setup(v);
    const session = { ...ctx.session, current_step: 'enter_promo_code', conversation_log: [] };
    const executor = new FlowExecutor(ctx.supabase, ctx.sender, ctx.standalone, ctx.intelligence);
    await executor.execute(ctx.from, 'INVALID', session, ctx.business, undefined, 'text');
    expect(session.current_step).toBe('enter_promo_code');
    expect(ctx.sender.sendButtons).toHaveBeenCalledWith(expect.objectContaining({
      buttons: expect.arrayContaining([expect.objectContaining({ id: `promo_entry:back:${session.session_data._checkout_promo_entry}` }), expect.objectContaining({ id: `promo_entry:continue:${session.session_data._checkout_promo_entry}` })]),
    }));
    expect(rpc).toHaveBeenCalledWith('update_session_cas', expect.objectContaining({ p_session_data: expect.objectContaining({ _checkout_promo_entry: expect.any(String) }) }));
  });

  it('rejects copied, typed, or expired promo entries without performing a promo lookup or Back navigation', async () => {
    const { ctx, promoLookups, rpc } = setup(v);
    const original = await entryControls(v, ctx);
    const other = setup(v).ctx;
    const current = await entryControls(v, other);
    expect(current).not.toEqual(original);
    const { session } = other;
    const botSession: BotSession = { ...session, whatsapp_number: ctx.from, is_active: true, expires_at: '2099-01-01T00:00:00Z', session_data: { ...session.session_data, _step_history: ['apply_promo', 'enter_promo_code'] } };
    const execute = vi.fn();
    const botCtx = { ...ctx, messageSender: ctx.sender, intelligence: { resetAbuse: vi.fn() }, flowExecutor: { execute } } as unknown as BotContext;
    for (const [input, type] of [[original.back, 'button'], [original.proceed, 'button'], [current.back, 'text'], [current.proceed, 'text']]) {
      const before = structuredClone(botSession.session_data);
      expect(await handleEscapeHatch(botCtx, ctx.from, botSession, input, type, undefined, botSession.current_step, vi.fn(), vi.fn(), vi.fn())).toEqual({ handled: true });
      expect(botSession.session_data).toEqual(before);
      expect(botSession.current_step).toBe('enter_promo_code');
      expect(resolvePromoEntryPostback(botSession, input, type)).toBeNull();
    }
    expect(execute).not.toHaveBeenCalled();
    expect(rpc).not.toHaveBeenCalled();

    // Finish the original checkout entry and then start a fresh entry in the same session.
    ctx.mediaType = 'button';
    expect((await entry.validate(original.proceed, ctx)).valid).toBe(true);
    ctx.session.current_step = v.next;
    expect(resolvePromoEntryPostback(ctx.session, original.proceed, 'button')).toBeNull();
    expect(resolvePromoEntryPostback(ctx.session, original.back, 'button')).toBeNull();
    const reentered = await entryControls(v, ctx);
    expect(reentered).not.toEqual(original);
    expect((await entry.validate(original.proceed, ctx)).valid).toBe(false);
    ctx.mediaType = 'text';
    expect((await entry.validate(reentered.proceed, ctx)).valid).toBe(false);
    expect(promoLookups).toEqual([]);
    expect(ctx.session.session_data._checkout_promo_entry).toBe(reentered.proceed.split(':')[2]);
  });

  it('the actual Back handler rewinds to the offer, and declining there does not loop', async () => {
    const { ctx, rpc, promoLookups } = setup(v);
    const { back } = await entryControls(v, ctx);
    const session: BotSession = { ...ctx.session, whatsapp_number: ctx.from, is_active: true, expires_at: '2099-01-01T00:00:00Z', current_step: 'enter_promo_code', conversation_log: [], session_data: {
      ...ctx.session.session_data, ...v.abandoned, _step_history: ['apply_promo', 'enter_promo_code'],
    } };
    const execute = vi.fn();
    const botCtx = { ...ctx, messageSender: ctx.sender, intelligence: { resetAbuse: vi.fn() }, flowExecutor: { execute } } as unknown as BotContext;
    expect(await handleEscapeHatch(botCtx, ctx.from, session, back, 'button', undefined, session.current_step, vi.fn(), vi.fn(), vi.fn())).toEqual({ handled: true });
    expect(session.current_step).toBe('apply_promo');
    expectCleared(v, session.session_data);
    expect(rpc).toHaveBeenCalledWith('update_session_cas', expect.objectContaining({ p_current_step: 'apply_promo' }));
    expect(execute).toHaveBeenCalledWith(ctx.from, '', session, ctx.business);
    ctx.session.session_data = session.session_data;
    ctx.mediaType = 'button';
    expect((await offer.validate(v.decline, ctx)).valid).toBe(true);
    expect(await offer.next(ctx)).toBe(v.next);
    expect(promoLookups).toEqual([]);
  });
});

it('logistics checkout decline uses its existing pickup route', async () => {
  const { ctx } = setup(variants[0]);
  ctx.business!.metadata = { logistics_mode: true };
  const step = getStep(orderingFlow, 'enter_promo_code');
  const { proceed } = await entryControls(variants[0], ctx);
  ctx.mediaType = 'button';
  expect((await step.validate(proceed, ctx)).valid).toBe(true);
  expect(await step.next(ctx)).toBe('collect_pickup_address');
});

it('returning to booking promo entry with an applied code still permits Continue', async () => {
  const { ctx } = setup(variants[1]);
  Object.assign(ctx.session.session_data, variants[1].abandoned);
  const step = getStep(schedulingFlow, 'enter_promo_code');
  expect(await step.skipIf!(ctx)).toBe(false);
  ctx.mediaType = 'button';
  const { proceed } = await entryControls(variants[1], ctx);
  expect((await step.validate(proceed, ctx)).valid).toBe(true);
  expectCleared(variants[1], ctx.session.session_data);
  expect(await step.next(ctx)).toBe('select_quantity');
});

it('table reservations still bypass promo and keep party size as next step', async () => {
  const { ctx, promoLookups } = setup(variants[1]);
  Object.assign(ctx.session.session_data, variants[1].abandoned, { _is_table_reservation: true });
  const step = getStep(schedulingFlow, 'enter_promo_code');
  expect(await step.skipIf!(ctx)).toBe(true);
  expectCleared(variants[1], ctx.session.session_data);
  expect(await step.next(ctx)).toBe('select_quantity');
  expect(promoLookups).toEqual([]);
});
