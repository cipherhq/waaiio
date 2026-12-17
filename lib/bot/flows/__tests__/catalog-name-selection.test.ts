import { describe, expect, it, vi } from 'vitest';
import { FlowExecutor } from '../executor';
import { orderingFlow } from '../ordering.flow';
import { schedulingFlow } from '../scheduling.flow';
import { createMockContext, getStep } from './helpers';
import type { FlowContext } from '../types';

const SHOP = 'test-business-id';
const OTHER = 'other-business-id';
type Row = Record<string, unknown>;

const id = (n: number) => '00000000-0000-4000-8000-' + String(n).padStart(12, '0');
const product = (n: number, name: string, fields: Row = {}) => ({
  id: id(n), name, business_id: SHOP, is_active: true, deleted_at: null, sort_order: n,
  price: 10, stock_quantity: null, has_variants: false, track_inventory: false, ...fields,
});
const service = (n: number, name: string, fields: Row = {}) => ({
  id: id(n), name, business_id: SHOP, is_active: true, deleted_at: null, sort_order: n,
  price: 20, deposit_amount: 5, duration_minutes: 30, is_class: false, service_type: 'booking', ...fields,
});

/** Apply the actual picker filters to fixture rows, including rows from another business. */
function database(tables: Record<string, Row[]>, casSucceeds = true) {
  const from = vi.fn((table: string) => {
    const filters: Array<(row: Row) => boolean> = [];
    let max = Infinity;
    let sortKey: string | undefined;
    const rows = () => {
      const result = (tables[table] || []).filter(row => filters.every(filter => filter(row)));
      if (sortKey) {
        const key = sortKey;
        result.sort((a, b) => Number(a[key]) - Number(b[key]));
      }
      return result.slice(0, max);
    };
    const q = {
      select: () => q,
      update: () => q,
      eq: (key: string, value: unknown) => { filters.push(row => row[key] === value); return q; },
      neq: (key: string, value: unknown) => { filters.push(row => row[key] !== value); return q; },
      is: (key: string, value: unknown) => { filters.push(row => row[key] === value); return q; },
      in: (key: string, values: unknown[]) => { filters.push(row => values.includes(row[key])); return q; },
      or: (filter: string) => {
        expect(filter).toBe('is_class.is.null,is_class.eq.false');
        filters.push(row => row.is_class !== true);
        return q;
      },
      ilike: (key: string, value: string) => {
        const literal = value.replace(/\\([\\%_])/g, '$1').toLowerCase();
        filters.push(row => String(row[key]).toLowerCase() === literal);
        return q;
      },
      order: (key: string) => { sortKey = key; return q; },
      limit: (count: number) => { max = count; return q; },
      single: async () => ({ data: rows()[0] ?? null, error: null }),
      maybeSingle: async () => ({ data: rows()[0] ?? null, error: null }),
      then: (resolve: (result: { data: Row[]; error: null }) => unknown) => resolve({ data: rows(), error: null }),
    };
    return q;
  });
  const rpc = vi.fn(async (name: string) => ({
    data: name === 'update_session_cas'
      ? { success: casSucceeds, version: 2, reason: casSucceeds ? undefined : 'version_conflict' }
      : null,
    error: null,
  }));
  return { from, rpc };
}

function context(db: ReturnType<typeof database>, data: Record<string, unknown> = {}) {
  const ctx = createMockContext({ supabase: db as unknown as FlowContext['supabase'], mediaType: 'text' });
  ctx.session.session_data = data;
  return ctx;
}

describe.each(['browse_catalog', 'browse_category_items'])('%s typed product names', stepId => {
  const step = getStep(orderingFlow, stepId);

  it('selects an exact name outside the first catalog page without adding it to the cart', async () => {
    const item = product(105, 'Blue Wig');
    const db = database({ products: [
      product(0, item.name, { business_id: OTHER }),
      ...Array.from({ length: 100 }, (_, i) => product(i + 1, 'Other ' + i)), item,
    ] });
    const ctx = context(db, { cart: [], _selected_category: 'Wigs' });
    const result = await step.validate('  BLUE WIG  ', ctx);
    expect(result).toMatchObject({ valid: true, data: { current_product_id: item.id } });
    expect(ctx.session.session_data.cart).toEqual([]);
  });

  it('offers at most three eligible close choices and rechecks availability on the tap', async () => {
    const variant = { product_id: id(8), is_active: true, stock_quantity: 3 };
    const items = [
      product(1, 'Bleu Wig', { business_id: OTHER }),
      product(2, 'Bleu Wig', { track_inventory: true, stock_quantity: 0 }),
      product(3, 'Bleu Wig', { available_from: '2099-01-01' }),
      product(4, 'Bleu Wig', { is_active: false }),
      product(5, 'Bleu Wig', { deleted_at: '2026-01-01' }),
      product(6, 'Bleu Wig', { has_variants: true }),
      product(7, 'Blue Wig'),
      product(8, 'Bleu Wigg', { has_variants: true }),
      product(9, 'Bleu Wigs'), product(10, 'Bleu Wig X'), product(11, 'Bleu Wig Y'),
    ];
    const db = database({ products: items, product_variants: [variant] });
    const ctx = context(db, { cart: [], _selected_category: 'Wigs' });
    const result = await step.validate('Bleu Wig', ctx);
    expect(result.valid).toBe(false);
    expect(result.data).toBeUndefined();
    expect(result.choicePrompt?.items.map(row => row.postbackText)).toEqual([id(8), id(9), id(10)]);
    expect(ctx.session.session_data).toEqual({ cart: [], _selected_category: 'Wigs' });
    expect(await step.validate('Bleu Wigs', ctx)).toMatchObject({ valid: true, data: { current_product_id: id(9) } });
    const tapped = { ...ctx, mediaType: 'list' };
    expect(await step.validate(id(8), tapped)).toMatchObject({ valid: true, data: { current_product_id: id(8) } });
    variant.stock_quantity = 0;
    expect(await step.validate(id(8), tapped)).toMatchObject({ valid: false });
    expect(await step.validate(id(1), tapped)).toMatchObject({ valid: false });
  });
});

describe('select_service typed names', () => {
  const step = getStep(schedulingFlow, 'select_service');

  it('preserves the selected service deposit and a full service name in a booking request', async () => {
    const ctx = context(database({ services: [service(1, 'Haircut')] }), { active_capability: 'scheduling' });
    for (const input of [' HAIRCUT ', 'Haircut tomorrow at 6 pm']) {
      expect(await step.validate(input, ctx)).toMatchObject({
        valid: true, data: { service_id: id(1), service_deposit: 5 },
      });
    }
  });

  it.each(['Can I get a haircut?', 'Haircut, please', '(Haircut) tomorrow'])(
    'recognizes a whole service name in a punctuated request: %s',
    async input => {
      const ctx = context(database({ services: [service(1, 'Haircut')] }), { active_capability: 'scheduling' });
      expect(await step.validate(input, ctx)).toMatchObject({ valid: true, data: { service_id: id(1) } });
    },
  );

  it('keeps punctuation inside service names literal', async () => {
    const ctx = context(database({ services: [service(1, 'C++ Coaching'), service(2, 'C Coaching')] }));
    expect(await step.validate('Can I book C++ Coaching?', ctx)).toMatchObject({
      valid: true, data: { service_id: id(1) },
    });
    expect(await step.validate('Can I book C Coaching?', ctx)).toMatchObject({
      valid: true, data: { service_id: id(2) },
    });
  });

  it('rebooks the exact historical class through the scheduling entry and opens class sessions', async () => {
    const yoga = service(1, 'Yoga Class', { is_class: true });
    const ctx = context(database({ services: [yoga] }), {
      active_capability: 'scheduling',
      _repeat_selection_id: yoga.id,
    });
    expect(await step.skipIf!(ctx)).toBe(false);
    const result = await step.validate(yoga.id, ctx);
    expect(result).toMatchObject({
      valid: true, data: { service_id: yoga.id, _service_is_class: true, service_deposit: 5 },
    });
    expect(ctx.session.session_data._repeat_selection_id).toBeUndefined();
    Object.assign(ctx.session.session_data, result.data);
    expect(await step.next!(ctx)).toBe('select_class_session');
  });

  it.each([{ business_id: OTHER }, { is_active: false }, { deleted_at: '2026-01-01' }, { service_type: 'giving' }])(
    'does not rebook an ineligible historical class: %j',
    async fields => {
      const yoga = service(1, 'Yoga Class', { is_class: true, ...fields });
      const ctx = context(database({ services: [yoga, service(2, 'Yoga Class', { is_class: true })] }), {
        active_capability: 'scheduling',
        _repeat_selection_id: yoga.id,
      });
      const result = await step.validate(yoga.id, ctx);
      expect(result.valid).toBe(false);
      expect(result.data).toBeUndefined();
      expect(result.choicePrompt).toBeUndefined();
    },
  );

  it('offers a close service without including other businesses, classes, giving, or disabled rows', async () => {
    const haircut = service(4, 'Haircut');
    const db = database({ services: [
      service(1, 'Hairct', { business_id: OTHER }),
      service(2, 'Hairct', { is_class: true }),
      service(3, 'Hairct', { service_type: 'giving' }),
      service(5, 'Hairct', { is_active: false }),
      service(6, 'Hairct', { deleted_at: '2026-01-01' }), haircut,
    ] });
    const ctx = context(db, { active_capability: 'scheduling' });
    const result = await step.validate('Hairct', ctx);
    expect(result.valid).toBe(false);
    expect(result.data).toBeUndefined();
    expect(result.choicePrompt?.items.map(item => item.title)).toEqual(['Haircut']);
    expect(await step.validate('unrelated', ctx)).toMatchObject({ valid: false, errorMessage: expect.any(String) });
    expect((await step.validate('unrelated', ctx)).choicePrompt).toBeUndefined();
    haircut.is_class = true;
    expect(await step.validate(id(4), { ...ctx, mediaType: 'list' })).toMatchObject({ valid: false });
  });

  it('asks for a choice when more than one service has the exact name', async () => {
    const ctx = context(database({ services: [service(1, 'Haircut'), service(2, 'Haircut')] }));
    const result = await step.validate('Haircut', ctx);
    expect(result.valid).toBe(false);
    expect(result.choicePrompt?.items.map(item => item.postbackText)).toEqual([id(1), id(2)]);
  });
});

it.each([true, false])('sends only the choice list when the current-step CAS succeeds (%s)', async casSucceeds => {
  const db = database({ products: [product(1, 'Blue Wig')] }, casSucceeds);
  const ctx = context(db, { capabilities: ['ordering'], active_capability: 'ordering', cart: [] });
  const session = { ...ctx.session, current_step: 'browse_catalog', conversation_log: [] };
  const executor = new FlowExecutor(ctx.supabase, ctx.sender, ctx.standalone, ctx.intelligence);
  await executor.execute(ctx.from, 'Bleu Wig', session, ctx.business, undefined, 'text');

  expect(session.current_step).toBe('browse_catalog');
  expect(session.session_data).toMatchObject({ active_capability: 'ordering', cart: [] });
  expect(session.session_data.current_product_id).toBeUndefined();
  expect(db.rpc).toHaveBeenCalledWith('update_session_cas', expect.objectContaining({ p_current_step: 'browse_catalog' }));
  expect(ctx.sender.sendList).toHaveBeenCalledTimes(casSucceeds ? 1 : 0);
  expect(ctx.sender.sendText).not.toHaveBeenCalled();
  if (casSucceeds) {
    expect(ctx.sender.sendList).toHaveBeenCalledWith(expect.objectContaining({
      items: [expect.objectContaining({ title: 'Blue Wig', postbackText: id(1) })],
    }));
  }
});
