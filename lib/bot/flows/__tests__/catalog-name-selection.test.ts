import { describe, expect, it, vi } from 'vitest';
import { FlowExecutor } from '../executor';
import { orderingFlow } from '../ordering.flow';
import { schedulingFlow } from '../scheduling.flow';
import { appointmentFlow } from '../appointment.flow';
import { paymentFlow } from '../payment.flow';
import { reservationFlow } from '../reservation.flow';
import { LIST_PAGE_MORE, LIST_PAGE_PREV } from '../shared/list-pages';
import { SERVICE_CATEGORY_BACK, SERVICE_CATEGORY_PREFIX } from '../shared/service-categories';
import { clearStaleCapabilityState } from '../shared/capability-transition';
import { MetaCloudService } from '@/lib/channels/meta-cloud';
import { getFlowCopy } from '../flow-localization';
import { formatCurrency } from '@/lib/constants';
import type { FlowStepConfig, PromptList } from '../types';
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
  price: 20, deposit_amount: 5, duration_minutes: 30, is_class: false, service_type: 'booking', category: null as string | null, ...fields,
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
      gte: (key: string, value: string) => { filters.push(row => String(row[key]) >= value); return q; },
      lte: (key: string, value: string) => { filters.push(row => String(row[key]) <= value); return q; },
      in: (key: string, values: unknown[]) => { filters.push(row => values.includes(row[key])); return q; },
      or: (filter: string) => {
        if (filter === 'category.is.null,category.eq.Menu,category.eq.""') {
          filters.push(row => row.category === null || row.category === 'Menu' || row.category === '');
        } else {
          expect(filter).toBe('is_class.is.null,is_class.eq.false');
          filters.push(row => row.is_class !== true);
        }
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
  const rpc = vi.fn(async (name: string, _args?: Row) => ({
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

  it('verified dedicated voice names use the same exact and fuzzy matching without granting raw audio provenance', async () => {
    const wig = product(7, 'Blue Wig', { category: 'Wigs' });
    const foreign = product(8, 'Foreign Product', { business_id: OTHER });
    const db = database({ products: [product(1, 'Bleu Wig', { business_id: OTHER }), wig, foreign] });
    const ordinary = context(db, { cart: [], _selected_category: 'Wigs' });
    const voice = { ...ordinary, mediaType: 'audio', verifiedVoiceTranscript: true };
    expect(await step.validate('Blue Wig', voice)).toMatchObject({ valid: true, data: { current_product_id: wig.id } });
    expect((await step.validate('Bleu Wig', voice)).choicePrompt?.items.map(item => item.postbackText)).toEqual([wig.id]);
    expect((await step.validate('Foreign Product', voice)).valid).toBe(false);
    expect((await step.validate('Blue Wig', { ...ordinary, mediaType: 'audio' })).valid).toBe(false);
    expect(ordinary.session.session_data.cart).toEqual([]);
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

const categoryProducts = (names: string[]) => Array.from({ length: 12 }, (_, i) =>
  ({ ...product(i + 1, `Product ${i + 1}`), category: names[i % names.length] }));

describe.each(['browse_catalog', 'continue_or_checkout'])('%s typed category names', stepId => {
  const step = getStep(orderingFlow, stepId);
  const cart = [{ product_id: id(100), name: 'Already selected', quantity: 1, price: 10 }];

  it('accepts a normalized typed category exactly like its list row and keeps the cart', async () => {
    const products = categoryProducts(['Signature Oils', 'Diffusers']);
    const ctx = context(database({ products }), { cart: [...cart], cart_created_at: Date.now() });
    const list = (await step.prompt(ctx)).find(message => message.type === 'list');
    expect(list?.items).toEqual(expect.arrayContaining([expect.objectContaining({ postbackText: 'cat:Signature Oils' })]));
    const typed = await step.validate('  SIGNATURE   OILS  ', ctx);
    const tapped = await step.validate('cat:Signature Oils', { ...ctx, mediaType: 'list' });
    expect(typed).toEqual(tapped);
    expect(typed).toMatchObject({ valid: true, data: { _selected_category: 'Signature Oils', _category_page: 0 } });
    Object.assign(ctx.session.session_data, typed.data);
    expect(await step.next!(ctx)).toBe('browse_category_items');
    const itemList = (await getStep(orderingFlow, 'browse_category_items').prompt(ctx)).find(message => message.type === 'list');
    expect(itemList?.items.slice(1).map(row => row.postbackText)).toEqual(products.filter(p => p.category === 'Signature Oils').map(p => p.id));
    expect(ctx.session.session_data.cart).toEqual(cart);
    expect(ctx.session.session_data.current_product_id).toBeUndefined();
  });

  it('suggests no more than three eligible categories and rejects a stale choice', async () => {
    const categoryNames = ['Diffuser A', 'Diffuser B', 'Diffuser C', 'Diffuser D'];
    const products = categoryProducts(categoryNames);
    const ctx = context(database({ products: [
      product(100, 'Foreign', { category: 'Diffuser foreign', business_id: OTHER }),
      product(101, 'Inactive', { category: 'Diffuser inactive', is_active: false }),
      product(102, 'Deleted', { category: 'Diffuser deleted', deleted_at: '2026-01-01' }),
      product(103, 'Sold out', { category: 'Diffuser stock', track_inventory: true, stock_quantity: 0 }),
      product(104, 'Variants sold out', { category: 'Diffuser variant', has_variants: true }),
      product(105, 'Not today', { category: 'Diffuser future', available_from: '2099-01-01' }),
      ...products,
    ] }), { cart: [...cart], cart_created_at: Date.now() });
    await step.prompt(ctx);
    const result = await step.validate('Diffuser', ctx);
    expect(result.valid).toBe(false);
    expect(result.data).toBeUndefined();
    expect(result.choicePrompt?.items.map(row => row.postbackText)).toEqual(['cat:Diffuser A', 'cat:Diffuser B', 'cat:Diffuser C']);
    expect(ctx.session.session_data.cart).toEqual(cart);
    for (const p of products.filter(p => p.category === 'Diffuser A')) p.is_active = false;
    expect(await step.validate('cat:Diffuser A', { ...ctx, mediaType: 'list' })).toMatchObject({ valid: false });
    expect(await step.validate('cat:Diffuser foreign', { ...ctx, mediaType: 'list' })).toMatchObject({ valid: false });
    expect(await step.validate('cat:Diffuser B', { ...ctx, mediaType: 'list' })).toMatchObject({ valid: true, data: { _selected_category: 'Diffuser B' } });
    expect(ctx.session.session_data.cart).toEqual(cart);
  });

  it('labels both choices on an exact product/category collision and checks each selected row', async () => {
    const products = categoryProducts(['Signature Oils', 'Diffusers']);
    products[1].name = 'Signature Oils';
    const ctx = context(database({ products }), { cart: [...cart], cart_created_at: Date.now() });
    await step.prompt(ctx);
    const result = await step.validate('Signature Oils', ctx);
    expect(result.valid).toBe(false);
    expect(result.data).toBeUndefined();
    expect(result.choicePrompt?.items).toEqual([
      expect.objectContaining({ title: 'Signature Oils', description: expect.stringContaining('Category'), postbackText: 'cat:Signature Oils' }),
      expect.objectContaining({ title: 'Signature Oils', description: expect.stringContaining('Product'), postbackText: products[1].id }),
    ]);
    expect(await step.validate('cat:Signature Oils', { ...ctx, mediaType: 'list' })).toMatchObject({ valid: true, data: { _selected_category: 'Signature Oils' } });
    expect(await step.validate(products[1].id, { ...ctx, mediaType: 'list' })).toMatchObject({ valid: true, data: { current_product_id: products[1].id } });
    products[1].is_active = false;
    expect(await step.validate(products[1].id, { ...ctx, mediaType: 'list' })).toMatchObject({ valid: false });
    expect(ctx.session.session_data.cart).toEqual(cart);
  });

  it('caps combined exact collisions at three rows while preserving both kinds', async () => {
    const products = categoryProducts(['Aroma', 'aroma', 'AROMA', 'Diffusers']);
    products[3].name = 'Aroma';
    products[7].name = 'aroma';
    products[11].name = 'AROMA';
    const ctx = context(database({ products }), { cart: [...cart], cart_created_at: Date.now() });
    await step.prompt(ctx);
    const result = await step.validate('Aroma', ctx);
    const rows = result.choicePrompt?.items || [];
    expect(rows).toHaveLength(3);
    expect(rows.filter(row => row.postbackText.startsWith('cat:'))).toHaveLength(2);
    expect(rows.filter(row => !row.postbackText.startsWith('cat:'))).toHaveLength(1);
    expect(rows[0].description).toContain('Category');
    expect(rows[2].description).toContain('Product');
    expect(result.valid).toBe(false);
    expect(ctx.session.session_data.cart).toEqual(cart);
  });

  it('keeps the real Menu group and declines malformed or empty category taps', async () => {
    const products = categoryProducts(['Menu', 'Diffusers']);
    Object.assign(products[0], { category: null });
    products[2].category = '';
    const ctx = context(database({ products }), { cart: [...cart], cart_created_at: Date.now() });
    await step.prompt(ctx);
    const typed = await step.validate('Menu', ctx);
    const tapped = await step.validate('cat:Menu', { ...ctx, mediaType: 'list' });
    expect(typed).toEqual(tapped);
    expect(tapped).toMatchObject({ valid: true, data: { _selected_category: 'Menu' } });
    Object.assign(ctx.session.session_data, tapped.data);
    const list = (await getStep(orderingFlow, 'browse_category_items').prompt(ctx)).find(message => message.type === 'list');
    expect(list?.items.map(row => row.postbackText)).toEqual([
      'back_to_categories', ...products.filter(p => !p.category || p.category === 'Menu').map(p => p.id),
    ]);
    // A rendered Menu row may consist entirely of uncategorized empty strings.
    for (const p of products.filter(p => p.category === null || p.category === 'Menu')) p.is_active = false;
    expect(await step.validate('cat:Menu', { ...ctx, mediaType: 'list' })).toMatchObject({ valid: true });
    products[2].is_active = false;
    expect(await step.validate('cat:Menu', { ...ctx, mediaType: 'list' })).toMatchObject({ valid: false });
    expect(await step.validate('cat:', { ...ctx, mediaType: 'list' })).toMatchObject({ valid: false });
    expect(await step.validate('cat:Unavailable', { ...ctx, mediaType: 'list' })).toMatchObject({ valid: false });
  });

  it('offers explicit choices for normalized collisions and for shortened category labels', async () => {
    const first = 'Signature Oils and Diffuser Sets';
    const second = 'Signature Oils and Diffuser Extras';
    const products = categoryProducts([first, second, 'C++ Oils', 'c++ oils']);
    const ctx = context(database({ products }), { cart: [...cart], cart_created_at: Date.now() });
    const list = (await step.prompt(ctx)).find(message => message.type === 'list');
    const short = list?.items.find(row => row.postbackText === `cat:${first}`)?.title;
    expect(short).not.toBe(first);
    expect(short).toBe(list?.items.find(row => row.postbackText === `cat:${second}`)?.title);
    const shortened = await step.validate(short!, ctx);
    expect(shortened.choicePrompt?.items.map(row => row.postbackText)).toEqual([`cat:${first}`, `cat:${second}`]);
    expect(shortened.choicePrompt?.items[0].description).toContain(first);
    expect(await step.validate(first, ctx)).toMatchObject({ valid: true, data: { _selected_category: first } });
    const ambiguous = await step.validate('C++ OILS', ctx);
    expect(ambiguous.choicePrompt?.items.map(row => row.postbackText)).toEqual(['cat:C++ Oils', 'cat:c++ oils']);
    expect((await step.validate('No such category at all', ctx)).choicePrompt).toBeUndefined();
  });

  it('keeps controls and product-only menus working', async () => {
    const products = [product(1, 'Signature Oils', { category: 'Diffusers' }), product(2, 'Large Diffuser', { category: 'Signature Oils' })];
    const ctx = context(database({ products }), { cart: [...cart], cart_created_at: Date.now() });
    await step.prompt(ctx);
    const typed = await step.validate('Signature Oils', ctx);
    expect(typed.choicePrompt).toBeUndefined();
    if (stepId === 'browse_catalog') {
      expect(typed).toMatchObject({ valid: true, data: { current_product_id: id(1) } });
      expect(await step.validate('full_menu', ctx)).toMatchObject({ valid: true, data: { _full_menu: true } });
    } else {
      expect(typed.valid).toBe(false);
      expect(await step.validate('checkout', ctx)).toMatchObject({ valid: true, data: { _action: 'checkout' } });
      expect(await step.validate('browse_more', ctx)).toMatchObject({ valid: true, data: { _action: 'browse_more' } });
    }
    expect(await step.validate(id(1), { ...ctx, mediaType: 'list' })).toMatchObject({ valid: true, data: { current_product_id: id(1) } });
    // Legacy sessions could have a stale category inventory even after a
    // product-only prompt. The fresh menu mode must decide in that case.
    delete ctx.session.session_data._category_menu_shown;
    ctx.session.session_data._category_list = ['Signature Oils', 'Diffusers'];
    const legacy = await step.validate('Signature Oils', ctx);
    expect(legacy.choicePrompt).toBeUndefined();
    if (stepId === 'browse_catalog') {
      expect(legacy).toMatchObject({ valid: true, data: { current_product_id: id(1) } });
    } else {
      expect(legacy.valid).toBe(false);
    }
  });
});

it('resolves a product ID before scanning categories and reuses the exact product name result', async () => {
  const products = categoryProducts(['Aroma Essentials', 'Diffusers']);
  products[1].name = 'Aroma';
  const db = database({ products });
  const ctx = context(db, { _category_menu_shown: true });
  const step = getStep(orderingFlow, 'browse_catalog');
  expect(await step.validate(products[1].id, ctx)).toMatchObject({
    valid: true, data: { current_product_id: products[1].id },
  });
  expect(db.from).toHaveBeenCalledTimes(1);
  db.from.mockClear();
  // An exact product beats a category that merely contains the typed name.
  expect(await step.validate('Aroma', ctx)).toMatchObject({
    valid: true, data: { current_product_id: products[1].id },
  });
  expect(db.from).toHaveBeenCalledTimes(3); // ID, category list, exact product name
});

it('does not offer category typing on the limited Today’s Menu', async () => {
  const products = categoryProducts(['Signature Oils', 'Diffusers']);
  Object.assign(products[0], { available_from: '2000-01-01' });
  const ctx = context(database({ products }), { cart: [], cart_created_at: Date.now() });
  const step = getStep(orderingFlow, 'browse_catalog');
  await step.prompt(ctx);
  expect(ctx.session.session_data._today_menu_shown).toBe(true);
  // A session may still carry the old category list from before this fix.
  ctx.session.session_data._category_list = ['Signature Oils', 'Diffusers'];
  expect((await step.validate('Signature Oils', ctx)).valid).toBe(false);
  Object.assign(ctx.session.session_data, (await step.validate('full_menu', ctx)).data);
  await step.prompt(ctx);
  expect(await step.validate('Signature Oils', ctx)).toMatchObject({ valid: true, data: { _selected_category: 'Signature Oils' } });
});

it.each([true, false])('sends labeled collision choices only when the category step CAS succeeds (%s)', async casSucceeds => {
  const products = categoryProducts(['Signature Oils', 'Diffusers']);
  products[1].name = 'Signature Oils';
  const db = database({ products }, casSucceeds);
  const ctx = context(db, {
    capabilities: ['ordering'], active_capability: 'ordering', cart: [],
    _category_menu_shown: true,
  });
  const session = { ...ctx.session, current_step: 'browse_catalog', conversation_log: [] };
  const executor = new FlowExecutor(ctx.supabase, ctx.sender, ctx.standalone, ctx.intelligence);
  await executor.execute(ctx.from, 'Signature Oils', session, ctx.business, undefined, 'text');
  expect(session.current_step).toBe('browse_catalog');
  expect(session.session_data.cart).toEqual([]);
  expect(session.session_data.current_product_id).toBeUndefined();
  expect(session.session_data._selected_category).toBeUndefined();
  expect(ctx.sender.sendList).toHaveBeenCalledTimes(casSucceeds ? 1 : 0);
  expect(ctx.sender.sendText).not.toHaveBeenCalled();
  if (casSucceeds) {
    expect(ctx.sender.sendList).toHaveBeenCalledWith(expect.objectContaining({
      items: [
        expect.objectContaining({ description: expect.stringContaining('Category'), postbackText: 'cat:Signature Oils' }),
        expect.objectContaining({ description: expect.stringContaining('Product'), postbackText: products[1].id }),
      ],
    }));
  }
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

  it('verified dedicated voice service names preserve punctuation, suggestions and tenant scope', async () => {
    const haircut = service(1, 'C++ Coaching');
    const db = database({ services: [haircut, service(2, 'C+ Coaching', { business_id: OTHER }), service(3, 'Foreign Consultation', { business_id: OTHER })] });
    const ordinary = context(db, { active_capability: 'scheduling' });
    const voice = { ...ordinary, mediaType: 'audio', verifiedVoiceTranscript: true };
    expect(await step.validate('Can I book C++ Coaching?', voice)).toMatchObject({ valid: true, data: { service_id: haircut.id } });
    expect((await step.validate('C++ Coachng', voice)).choicePrompt?.items.map(item => item.postbackText)).toEqual([haircut.id]);
    expect((await step.validate('Foreign Consultation', voice)).valid).toBe(false);
    expect((await step.validate('C++ Coaching', { ...ordinary, mediaType: 'audio' })).valid).toBe(false);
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


describe('long service-based lists', () => {
  const services = Array.from({ length: 29 }, (_, i) => service(i + 1, `Service ${i + 1}`, {
    price: 25000, price_is_variable: i === 16,
  }));

  async function show(step: FlowStepConfig, ctx: FlowContext): Promise<PromptList['items']> {
    const list = (await step.prompt(ctx)).find(msg => msg.type === 'list');
    expect(list).toBeDefined();
    const rows = list!.items;
    expect(rows.length).toBeLessThanOrEqual(10);
    expect(new Set(rows.map(row => row.postbackText)).size).toBe(rows.length);
    return rows;
  }

  async function tap(step: FlowStepConfig, ctx: FlowContext, input: string) {
    const result = await step.validate(input, { ...ctx, mediaType: 'list' });
    if (input === LIST_PAGE_MORE || input === LIST_PAGE_PREV) {
      expect(result.valid).toBe(false);
      expect(result.choicePrompt!.items.length).toBeLessThanOrEqual(10);
      expect(result.data).toBeUndefined();
      return step.id;
    }
    expect(result.valid).toBe(true);
    Object.assign(ctx.session.session_data, result.data);
    return step.next(ctx);
  }

  async function walk(step: FlowStepConfig, ctx: FlowContext) {
    const seen: string[] = [];
    for (let i = 0; i < 20; i++) {
      const rows = await show(step, ctx);
      const more = rows.some(row => row.postbackText === LIST_PAGE_MORE);
      expect(rows.some(row => row.postbackText === LIST_PAGE_PREV)).toBe(i > 0);
      seen.push(...rows.map(row => row.postbackText).filter(id => id !== LIST_PAGE_MORE && id !== LIST_PAGE_PREV));
      if (!more) return seen;
      expect(await tap(step, ctx, LIST_PAGE_MORE)).toBe(step.id);
    }
    throw new Error('The last page was never reached');
  }

  it('reaches all 29 in merchant order, allows Previous, and selects the service on page three', async () => {
    const ctx = context(database({ services: [
      ...services.slice().reverse(),
      service(30, 'Another shop', { business_id: OTHER }),
      service(31, 'Inactive service', { is_active: false }),
      service(32, 'Deleted service', { deleted_at: '2026-01-01' }),
      service(33, 'Giving', { service_type: 'giving' }),
      service(34, 'Class', { is_class: true }),
    ] }), { active_capability: 'scheduling' });
    const step = getStep(schedulingFlow, 'select_service');
    expect(await step.skipIf!(ctx)).toBe(false);
    expect(await walk(step, ctx)).toEqual(services.map(s => s.id));
    expect(await tap(step, ctx, LIST_PAGE_PREV)).toBe(step.id);
    const rows = await show(step, ctx);
    expect(rows.find(row => row.postbackText === services[16].id)?.description).toBeUndefined();
    const selected = services[17];
    expect(rows.map(row => row.postbackText)).toContain(selected.id);
    expect(await tap(step, ctx, selected.id)).toBe('select_date');
    expect(ctx.session.session_data).toMatchObject({ service_id: selected.id, service_name: selected.name, service_price: 25000, service_deposit: 5 });
    expect(ctx.session.session_data._service_list_page).toBeUndefined();
  });

  it.each([1, 9, 10])('retains all %s services without navigation rows', async count => {
    const ctx = context(database({ services: services.slice(0, count) }));
    expect(await walk(getStep(schedulingFlow, 'select_service'), ctx)).toEqual(services.slice(0, count).map(s => s.id));
  });

  it('shows a variable price with From, while keeping fixed prices and typed matching', async () => {
    const ctx = context(database({ services }));
    const step = getStep(schedulingFlow, 'select_service');
    await show(step, ctx);
    await tap(step, ctx, LIST_PAGE_MORE);
    const rows = await show(step, ctx);
    expect(rows.find(row => row.postbackText === services[16].id)?.description).toContain(`From ${formatCurrency(25000, 'NG')}`);
    expect(rows.find(row => row.postbackText === services[15].id)?.description).not.toContain('From');
    expect(await step.validate(services[28].name, ctx)).toMatchObject({ valid: true, data: { service_id: services[28].id } });
  });

  it.each([['services', schedulingFlow, 'select_service'], ['appointments', appointmentFlow, 'select_appointment']] as const)(
    'keeps the starting price visible for long %s names',
    async (table, flow, stepId) => {
      const item = service(1, 'A very long service name '.repeat(5), { price: 25000, price_is_variable: true });
      const ctx = context(database({ [table]: [item] }));
      const rows = await show(getStep(flow, stepId), ctx);
      expect(rows[0].description).toContain(`From ${formatCurrency(25000, 'NG')}`);
      expect(rows[0].description!.length).toBeLessThanOrEqual(72);
    },
  );

  it('honors narrow smart-intent results and the class-only path', async () => {
    const classes = services.map(s => ({ ...s, is_class: true }));
    const ctx = context(database({ services: classes }), { active_capability: 'class_booking', _matched_service_ids: classes.slice(7, 22).map(s => s.id) });
    const step = getStep(schedulingFlow, 'select_service');
    expect(await walk(step, ctx)).toEqual(classes.slice(7, 22).map(s => s.id));
    expect(await tap(step, ctx, classes[21].id)).toBe('select_class_session');
  });

  it('processes consecutive More and Previous postbacks through the real executor', async () => {
    const ctx = context(database({ services }), { capabilities: ['scheduling'], active_capability: 'scheduling' });
    const session = { ...ctx.session, current_step: 'select_service', conversation_log: [] };
    const executor = new FlowExecutor(ctx.supabase, ctx.sender, ctx.standalone, ctx.intelligence);
    for (const [input, expectedStart] of [[LIST_PAGE_MORE, 9], [LIST_PAGE_MORE, 17], [LIST_PAGE_PREV, 9]] as const) {
      await executor.execute(ctx.from, input, session, ctx.business, undefined, 'list');
      expect(session.current_step).toBe('select_service');
      expect(session.session_data.service_id).toBeUndefined();
      expect(ctx.sender.sendList).toHaveBeenLastCalledWith(expect.objectContaining({
        items: expect.arrayContaining([expect.objectContaining({ postbackText: services[expectedStart].id })]),
      }));
    }
  });

  it('does not send the next page when the real executor loses its session CAS', async () => {
    const ctx = context(database({ services }, false), { capabilities: ['scheduling'], active_capability: 'scheduling' });
    const session = { ...ctx.session, current_step: 'select_service', conversation_log: [] };
    const executor = new FlowExecutor(ctx.supabase, ctx.sender, ctx.standalone, ctx.intelligence);
    await executor.execute(ctx.from, LIST_PAGE_MORE, session, ctx.business, undefined, 'list');
    expect(ctx.sender.sendList).not.toHaveBeenCalled();
    expect(session.current_step).toBe('select_service');
    expect(session.session_data.service_id).toBeUndefined();
  });

  it('recovers from a stale page tap after the payment category list is emptied', async () => {
    const ctx = context(database({ services: [] }), { active_capability: 'payment', _payment_category_list_page: 2 });
    const step = getStep(paymentFlow, 'select_category');
    const result = await step.validate(LIST_PAGE_MORE, { ...ctx, mediaType: 'list' });
    expect(result).toMatchObject({
      valid: false,
      errorMessage: expect.stringContaining('No payment categories'),
      persistSessionDataOnFailure: true,
    });
    expect(result.choicePrompt).toBeUndefined();
    expect(ctx.session.session_data._payment_category_list_page).toBeUndefined();
    expect(ctx.session.session_data.amount).toBeUndefined();
  });

  it('does not dispatch merchant branches on page navigation; real selection still branches', async () => {
    const businessId = 'test-booking-page-branch';
    const scopedServices = services.map(s => ({ ...s, business_id: businessId }));
    const db = database({
      services: scopedServices,
      bot_step_overrides: [{
        business_id: businessId, flow_type: 'scheduling', step_id: 'select_service',
        action: 'custom', custom_prompt: '', custom_options: null,
        branch_conditions: [{ field: 'active_capability', operator: 'eq', value: 'scheduling', targetStepId: 'collect_other_name' }],
      }],
    });
    const ctx = context(db, { capabilities: ['scheduling'], active_capability: 'scheduling', book_for_other: true });
    ctx.business = { ...ctx.business!, id: businessId };
    const session = { ...ctx.session, business_id: businessId, current_step: 'select_service', conversation_log: [] };
    const executor = new FlowExecutor(ctx.supabase, ctx.sender, ctx.standalone, ctx.intelligence);
    for (let i = 0; i < 4; i++) {
      await executor.execute(ctx.from, LIST_PAGE_MORE, session, ctx.business, undefined, 'list');
      expect(session.current_step).toBe('select_service');
      expect(session.session_data.service_id).toBeUndefined();
    }
    expect(ctx.sender.sendList).toHaveBeenLastCalledWith(expect.objectContaining({
      items: expect.arrayContaining([expect.objectContaining({ postbackText: scopedServices[28].id })]),
    }));
    await executor.execute(ctx.from, scopedServices[28].id, session, ctx.business, undefined, 'list');
    expect(session.current_step).toBe('collect_other_name');
    expect(session.session_data.service_id).toBe(scopedServices[28].id);
  });

  it('keeps the starting price visible in long ambiguous typed service choices', async () => {
    const name = 'A very long service name '.repeat(4);
    const ctx = context(database({ services: [
      service(1, name, { price: 25000, price_is_variable: true }),
      service(2, name, { price: 25000, price_is_variable: true }),
    ] }));
    const step = getStep(schedulingFlow, 'select_service');
    const result = await step.validate(name, ctx);
    expect(result.choicePrompt?.items).toHaveLength(2);
    for (const row of result.choicePrompt!.items) {
      expect(row.description).toContain(`From ${formatCurrency(25000, 'NG')}`);
      expect(row.description!.length).toBeLessThanOrEqual(72);
    }
  });

  it('pages appointment rows and validates the last appointment', async () => {
    const ctx = context(database({ appointments: services }));
    const step = getStep(appointmentFlow, 'select_appointment');
    expect(await walk(step, ctx)).toEqual(services.map(s => s.id));
    expect(await tap(step, ctx, services[28].id)).toBe('select_date');
    expect(ctx.session.session_data.service_id).toBe(services[28].id);
  });

  it('pages service payment categories without selecting any amount while navigating', async () => {
    const ctx = context(database({ services }), { active_capability: 'payment' });
    const step = getStep(paymentFlow, 'select_category');
    expect(await walk(step, ctx)).toEqual(services.map(s => s.id));
    expect(ctx.session.session_data.service_id).toBeUndefined();
    expect(ctx.session.session_data.amount).toBeUndefined();
    expect(await tap(step, ctx, services[28].id)).toBe('enter_amount');
    expect(ctx.session.session_data.service_id).toBe(services[28].id);
  });

  it.each(['properties', 'services'])('pages property picker from %s', async table => {
    const ctx = context(database({ [table]: services }));
    const step = getStep(reservationFlow, 'select_apartment');
    expect(await walk(step, ctx)).toEqual(services.map(s => s.id));
    expect(await tap(step, ctx, services[28].id)).toBe('select_checkin');
    expect(ctx.session.session_data.property_id).toBe(services[28].id);
  });

  it('pages staff and preserves the Any available option', async () => {
    const staff = services.map(s => ({ id: s.id, name: s.name }));
    const ctx = context(database({}), { _available_staff: staff });
    const step = getStep(schedulingFlow, 'select_staff');
    expect(await walk(step, ctx)).toEqual([...staff.map(s => 'staff_' + s.id), 'staff_any']);
    expect(await tap(step, ctx, 'staff_any')).toBe('select_time');
    expect(ctx.session.session_data._staff_any).toBe(true);
  });

  it('pages service add-ons and preserves the skip option', async () => {
    const ctx = context(database({}), { _available_addons: services.map(s => ({ ...s, is_required: false })) });
    const step = getStep(schedulingFlow, 'select_addons');
    expect(await walk(step, ctx)).toEqual([...services.map(s => s.id), 'skip_addons']);
    expect(await tap(step, ctx, services[28].id)).toBe('apply_promo');
    expect(ctx.session.session_data._selected_addons).toEqual([{ id: services[28].id, name: services[28].name, price: 25000 }]);
  });
});

describe('service categories', () => {
  const step = getStep(schedulingFlow, 'select_service');
  const make = (rows: Row[], data: Row = {}) => {
    const ctx = context(database({ services: rows }), { active_capability: 'scheduling', ...data });
    ctx.session.current_step = 'select_service';
    ctx.persistServiceCatalogSnapshot = async next => { ctx.session.session_data = next; return true; };
    return ctx;
  };
  const prompt = async (ctx: FlowContext) => {
    const [message] = await step.prompt(ctx);
    if (message.type !== 'list') throw new Error('Expected picker');
    await message._afterSend?.();
    return message;
  };
  const choose = async (ctx: FlowContext, input: string, mediaType = 'list') => {
    const result = await step.validate(input, { ...ctx, mediaType });
    expect(result.valid).toBe(false);
    expect(result.choicePrompt).toBeDefined();
    await result.choicePrompt?._afterSend?.();
    return result.choicePrompt!;
  };
  const ids = (list: PromptList) => list.items.map(row => row.postbackText)
    .filter(id => ![LIST_PAGE_MORE, LIST_PAGE_PREV, SERVICE_CATEGORY_BACK, 'menu'].includes(id));

  it('reaches all 29 services across seven merchant groups in stable order and merges Other services', async () => {
    const rows = Array.from({ length: 29 }, (_, i) => service(i + 1, `Service ${i + 1}`, {
      category: i % 7 === 6 ? (i === 6 ? null : ' OTHER  services ') : `Category ${i % 7 + 1}`,
    }));
    const ctx = make(rows);
    const categories = await prompt(ctx);
    expect(ids(categories)).toHaveLength(7);
    expect(categories.items.find(row => row.title === 'Other services')?.description).toBe('4 services');
    const all: string[] = [];
    for (const category of ids(categories)) {
      const group = await choose(ctx, category);
      expect(group.items[0].postbackText).toBe(SERVICE_CATEGORY_BACK);
      all.push(...ids(group));
      const back = await choose(ctx, SERVICE_CATEGORY_BACK);
      expect(ids(back)).toEqual(ids(categories));
    }
    expect(all.sort()).toEqual(rows.map(row => row.id).sort());
  });

  it('pages both category and service menus with distinct controls and accepted current-page numbers', async () => {
    const rows = [...Array.from({ length: 24 }, (_, i) => service(i + 1, `Big ${i + 1}`, { category: 'Big' })),
      ...Array.from({ length: 12 }, (_, i) => service(i + 25, `Small ${i + 1}`, { category: `Group ${i + 1}` }))];
    const ctx = make(rows);
    const first = await prompt(ctx);
    expect(first.items).toHaveLength(10);
    const second = await choose(ctx, LIST_PAGE_MORE);
    expect(second.items.some(item => item.postbackText === LIST_PAGE_PREV)).toBe(true);
    expect(new Set([...ids(first), ...ids(second)]).size).toBe(13);
    const secondFirstId = ids(second)[0];
    expect(ids(await choose(ctx, '1', 'text'))).toEqual([rows.find(row => row.category === second.items.find(item => item.postbackText === secondFirstId)?.title)!.id]);
    expect(ids(await choose(ctx, SERVICE_CATEGORY_BACK))).toEqual(ids(second));
    await choose(ctx, LIST_PAGE_PREV);
    const bigFirst = await choose(ctx, '1', 'text');
    const bigSecond = await choose(ctx, LIST_PAGE_MORE);
    const bigThird = await choose(ctx, LIST_PAGE_MORE);
    const bigFourth = await choose(ctx, LIST_PAGE_MORE);
    expect([...ids(bigFirst), ...ids(bigSecond), ...ids(bigThird), ...ids(bigFourth)]).toEqual(rows.slice(0, 24).map(row => row.id));
    expect(ids(await choose(ctx, LIST_PAGE_PREV))).toEqual(ids(bigThird));
    const selected = await step.validate('2', ctx);
    expect(selected).toMatchObject({ valid: true, data: { service_id: ids(bigThird)[1], service_price: 20, service_deposit: 5 } });
    expect(ctx.session.session_data._service_catalog_group).toBeUndefined();
    expect(ctx.session.session_data._service_catalog_snapshot).toBeUndefined();
  });

  it('skips grouping for no and one assigned category, including a singleton', async () => {
    for (const rows of [[service(1, 'One')], [service(1, 'One', { category: 'Only' }), service(2, 'Two', { category: ' only ' })], [service(1, 'One', { category: 'Other services' }), service(2, 'Two', { category: null })]]) {
      const ctx = make(rows);
      expect(ids(await prompt(ctx))).toEqual(rows.map(row => row.id));
      expect(await step.validate('1', ctx)).toMatchObject({ valid: true, data: { service_id: rows[0].id } });
    }
  });

  it('limits displayed groups to matched services but keeps global typed lookup, class filtering and rebook', async () => {
    const rows = [
      service(1, 'Cut', { category: 'Hair' }), service(2, 'Polish', { category: 'Nails' }),
      service(3, 'Facial', { category: 'Skin' }), service(4, 'Dance', { is_class: true, category: 'Fitness' }),
      service(5, 'Foreign', { business_id: OTHER, category: 'Foreign' }),
    ];
    const ctx = make(rows, { _matched_service_ids: [id(1), id(2)] });
    expect((await prompt(ctx)).items.filter(row => row.postbackText !== 'menu').map(row => row.title)).toEqual(['Hair', 'Nails']);
    await choose(ctx, 'Hair', 'text');
    expect(await step.validate('Facial', ctx)).toMatchObject({ valid: true, data: { service_id: id(3) } });
    expect((await step.validate('Foreign', ctx)).valid).toBe(false);
    const classes = make(rows, { active_capability: 'class_booking' });
    expect(ids(await prompt(classes))).toEqual([id(4)]);
    const rebook = make(rows, { _repeat_selection_id: id(4) });
    expect(await step.validate(id(4), rebook)).toMatchObject({ valid: true, data: { _service_is_class: true, service_id: id(4) } });
  });

  it('disambiguates normalized/shortened names and keeps variable price and category labels visible', async () => {
    const shared = 'A very long common category and service name that exceeds row limits';
    const ctx = make([
      service(1, shared, { category: shared, price_is_variable: true, price: 25000 }),
      service(2, 'Another', { category: shared + ' Two' }),
      service(3, 'Third', { category: 'OTHER SERVICES' }),
    ]);
    const list = await prompt(ctx);
    const categoryTitles = list.items.filter(row => row.postbackText.startsWith(SERVICE_CATEGORY_PREFIX)).map(row => row.title);
    expect(new Set(categoryTitles).size).toBe(3);
    expect(list.body).toContain(shared);
    expect(list.body).toContain(shared + ' Two');
    const collision = await choose(ctx, shared.toUpperCase(), 'text');
    expect(collision.items).toHaveLength(2);
    expect(collision.items[0].description).toContain('Category');
    expect(collision.items[1].description).toContain('Service');
    expect(collision.items[1].description).toContain(`From ${formatCurrency(25000, 'NG')}`);
    expect((await step.validate('2', ctx)).data?.service_id).toBe(id(1));
  });

  it('only consumes typed category/service ordinals after successful prompt promotion', async () => {
    const ctx = make([service(1, 'One', { category: 'Hair' }), service(2, 'Two', { category: 'Nails' })]);
    const [pending] = await step.prompt(ctx);
    expect(pending.type).toBe('list');
    const result = await step.validate('1', ctx);
    expect(result.valid).toBe(false);
    expect(ids(result.choicePrompt!)[0]).toMatch(/^service_category:/);
    expect(ctx.session.session_data._service_catalog_group).toBeUndefined();
    await result.choicePrompt?._afterSend?.();
    const group = await choose(ctx, '1', 'text');
    expect(ids(group)).toEqual([id(1)]);
    expect((await step.validate('1', ctx)).data?.service_id).toBe(id(1));
  });

  it('refreshes renamed/ineligible rows, and recovers from an emptied visited catalog without General', async () => {
    const rows = [service(1, 'One', { category: 'Hair' }), service(2, 'Two', { category: 'Nails' })];
    const ctx = make(rows);
    const categories = await prompt(ctx);
    const oldGroup = ids(categories)[0];
    rows[0].category = 'Skin';
    expect(ids(await choose(ctx, oldGroup))).not.toContain(oldGroup);
    await choose(ctx, 'Skin', 'text');
    rows[0].is_active = false;
    expect(ids(await choose(ctx, id(1)))).toEqual([id(2)]);
    rows[1].is_active = false;
    const empty = await choose(ctx, id(2));
    expect(empty.body).toBe(getFlowCopy('en', 'booking.no_services'));
    expect(await step.skipIf!(ctx)).toBe(false);
    expect(ctx.session.session_data.service_name).toBeUndefined();
    const first = make([]);
    expect(await step.skipIf!(first)).toBe(true);
    expect(first.session.session_data.service_name).toBe('General');
  });

  it.each(['en', 'pcm', 'yo', 'ig', 'ha', 'tw', 'fr', 'es'])('provides category row copy and sender-safe limits for %s', async lang => {
    const ctx = make([service(1, 'One', { category: 'Hair' }), service(2, 'Two', { category: null })]);
    ctx.copyLang = lang;
    const list = await prompt(ctx);
    expect(list.title.length).toBeLessThanOrEqual(24);
    expect(list.buttonLabel.length).toBeLessThanOrEqual(20);
    expect(list.body.length).toBeLessThanOrEqual(1024);
    expect(list.footer).toBe(getFlowCopy(lang, 'nav.footer'));
    expect(list.footer!.length).toBeLessThanOrEqual(60);
    expect(list.items.every(row => row.title.length <= 24 && (row.description?.length ?? 0) <= 72)).toBe(true);
    expect(list.items.find(item => item.title === getFlowCopy(lang, 'booking.other_services'))).toBeDefined();
  });

  it('real executor promotes after transport, routes category navigation around merchant branches, and clears state on selection', async () => {
    const businessId = 'service-category-branch-test';
    const rows = [service(1, 'One', { category: 'Hair', business_id: businessId }), service(2, 'Two', { category: 'Nails', business_id: businessId })];
    const db = database({ services: rows, bot_step_overrides: [{
      business_id: businessId, flow_type: 'scheduling', step_id: 'select_service',
      action: 'custom', custom_prompt: '', custom_options: null,
      branch_conditions: [{ field: 'active_capability', operator: 'eq', value: 'scheduling', targetStepId: 'collect_other_name' }],
    }] });
    const ctx = context(db, { capabilities: ['scheduling'], active_capability: 'scheduling', book_for_other: true });
    ctx.business = { ...ctx.business!, id: businessId };
    const session = { ...ctx.session, business_id: businessId, current_step: 'select_service', conversation_log: [] };
    const executor = new FlowExecutor(ctx.supabase, ctx.sender, ctx.standalone, ctx.intelligence);
    await executor.execute(ctx.from, '', session, ctx.business);
    expect(session.session_data._service_catalog_snapshot).toMatchObject({ kind: 'categories', accepted: true });
    await executor.execute(ctx.from, '1', session, ctx.business, undefined, 'text');
    expect(session.current_step).toBe('select_service');
    expect(session.session_data._service_catalog_snapshot).toMatchObject({ kind: 'services', accepted: true, ids: [id(1)] });
    await executor.execute(ctx.from, SERVICE_CATEGORY_BACK, session, ctx.business, undefined, 'list');
    expect(session.current_step).toBe('select_service');
    await executor.execute(ctx.from, '1', session, ctx.business, undefined, 'text');
    await executor.execute(ctx.from, '1', session, ctx.business, undefined, 'text');
    expect(session.current_step).toBe('collect_other_name');
    expect(session.session_data.service_id).toBe(id(1));
    expect(session.session_data._service_catalog_group).toBeUndefined();
    expect(session.session_data._service_catalog_snapshot).toBeUndefined();
  });

  it.each(['transport', 'explicit refusal', 'promotion', 'provisional'])('does not authorize numbers after %s failure in the real executor', async failure => {
    const rows = [service(1, 'One', { category: 'Hair' }), service(2, 'Two', { category: 'Nails' })];
    const db = database({ services: rows }, failure !== 'provisional');
    if (failure === 'promotion') db.rpc.mockImplementation(async (name: string, args?: Row) => {
      const snapshot = (args?.p_session_data as Row | undefined)?._service_catalog_snapshot as Row | undefined;
      return { data: name === 'update_session_cas' ? { success: !snapshot?.accepted, version: 2, reason: snapshot?.accepted ? 'version_conflict' : undefined } : null, error: null };
    });
    const ctx = context(db, { capabilities: ['scheduling'], active_capability: 'scheduling' });
    const session = { ...ctx.session, current_step: 'select_service', conversation_log: [] };
    if (failure === 'transport') vi.mocked(ctx.sender.sendList).mockRejectedValueOnce(new Error('transport refused'));
    if (failure === 'explicit refusal') vi.mocked(ctx.sender.sendList).mockResolvedValueOnce({ success: false, messageId: '' });
    const executor = new FlowExecutor(ctx.supabase, ctx.sender, ctx.standalone, ctx.intelligence);
    await executor.execute(ctx.from, '', session, ctx.business);
    expect(session.session_data._service_catalog_snapshot).toMatchObject({ accepted: false });
    if (failure === 'provisional') expect(ctx.sender.sendList).not.toHaveBeenCalled();
    await executor.execute(ctx.from, '1', session, ctx.business, undefined, 'text');
    expect(session.current_step).toBe('select_service');
    expect(session.session_data._service_catalog_group).toBeUndefined();
    expect(session.session_data.service_id).toBeUndefined();
  });

  it('real executor recognizes exact bare language category; language reprompt persists changed rows before numeric selection', async () => {
    const rows = [service(1, 'One', { category: 'English' }), service(2, 'Two', { category: 'Nails' })];
    const ctx = context(database({ services: rows }), { capabilities: ['scheduling'], active_capability: 'scheduling' });
    const session = { ...ctx.session, current_step: 'select_service', conversation_log: [] };
    const executor = new FlowExecutor(ctx.supabase, ctx.sender, ctx.standalone, ctx.intelligence);
    await executor.execute(ctx.from, '', session, ctx.business);
    await executor.execute(ctx.from, 'English', session, ctx.business, undefined, 'text');
    expect(session.session_data._service_catalog_snapshot).toMatchObject({ kind: 'services', ids: [id(1)], accepted: true });
    expect(session.session_data._pending_language_switch).toBeUndefined();
    await executor.execute(ctx.from, SERVICE_CATEGORY_BACK, session, ctx.business, undefined, 'list');
    rows[0].sort_order = 10;
    await executor.execute(ctx.from, 'switch to English', session, ctx.business, undefined, 'text');
    expect(session.session_data._service_catalog_snapshot).toMatchObject({ kind: 'categories', accepted: true });
    await executor.execute(ctx.from, '1', session, ctx.business, undefined, 'text');
    expect(session.session_data._service_catalog_snapshot).toMatchObject({ kind: 'services', ids: [id(2)], accepted: true });
  });
});

it('real executor recognizes bare English collision between category and service without overriding explicit language intent', async () => {
  const rows = [service(1, 'English', { category: 'English' }), service(2, 'Two', { category: 'Nails' })];
  const ctx = context(database({ services: rows }), { capabilities: ['scheduling'], active_capability: 'scheduling' });
  const session = { ...ctx.session, current_step: 'select_service', conversation_log: [] };
  const executor = new FlowExecutor(ctx.supabase, ctx.sender, ctx.standalone, ctx.intelligence);
  await executor.execute(ctx.from, '', session, ctx.business);
  await executor.execute(ctx.from, 'English', session, ctx.business, undefined, 'text');
  expect(session.session_data._service_catalog_snapshot).toMatchObject({
    kind: 'choices', accepted: true, ids: [expect.stringMatching(/^service_category:/), id(1)],
  });
  expect(session.session_data._pending_language_switch).toBeUndefined();
  await executor.execute(ctx.from, 'switch to English', session, ctx.business, undefined, 'text');
  expect(session.session_data._service_catalog_snapshot).toMatchObject({ kind: 'categories', accepted: true });
  expect(ctx.sender.sendText).toHaveBeenCalledWith(expect.objectContaining({ text: getFlowCopy('en', 'lang.already_selected') }));
  expect(session.session_data.service_id).toBeUndefined();
});

it('does not create General after a failed first catalog read or a failed read after catalog display', async () => {
  const rows = [service(1, 'Cut', { category: 'Hair' }), service(2, 'Polish', { category: 'Nails' })];
  const db = database({ services: rows });
  const ctx = context(db, { active_capability: 'scheduling' });
  const step = getStep(schedulingFlow, 'select_service');
  const original = db.from.getMockImplementation()!;
  let fail = true;
  db.from.mockImplementation(table => {
    const chain = original(table);
    if (table === 'services' && fail) {
      chain.then = resolve => resolve({ data: [], error: { message: 'query failed' } } as never);
    }
    return chain;
  });
  expect(await step.skipIf!(ctx)).toBe(false);
  expect(ctx.session.session_data.service_name).toBeUndefined();
  fail = false;
  const list = (await step.prompt(ctx))[0];
  expect(list.type).toBe('list');
  fail = true;
  expect(await step.skipIf!(ctx)).toBe(false);
  expect((await step.prompt(ctx))[0]).toMatchObject({ type: 'list', body: getFlowCopy('en', 'booking.no_services') });
  expect(ctx.session.session_data.service_name).toBeUndefined();
});


it.each([false, true])('real executor recognizes duplicate service names matching a bare language alias (inside group: %s)', async insideGroup => {
  const rows = [service(1, 'English', { category: 'Lessons' }), service(2, 'english', { category: 'Tutoring' })];
  const ctx = context(database({ services: rows }), { capabilities: ['scheduling'], active_capability: 'scheduling' });
  const session = { ...ctx.session, current_step: 'select_service', conversation_log: [] };
  const executor = new FlowExecutor(ctx.supabase, ctx.sender, ctx.standalone, ctx.intelligence);
  await executor.execute(ctx.from, '', session, ctx.business);
  if (insideGroup) await executor.execute(ctx.from, 'Lessons', session, ctx.business, undefined, 'text');
  await executor.execute(ctx.from, 'English', session, ctx.business, undefined, 'text');
  expect(session.current_step).toBe('select_service');
  expect(session.session_data._pending_language_switch).toBeUndefined();
  expect(session.session_data._service_catalog_snapshot).toMatchObject({
    kind: 'choices', accepted: true, ids: [id(1), id(2)],
  });
  expect(ctx.sender.sendList).toHaveBeenLastCalledWith(expect.objectContaining({
    items: [expect.objectContaining({ postbackText: id(1) }), expect.objectContaining({ postbackText: id(2) })],
  }));
  expect(ctx.sender.sendText).not.toHaveBeenCalled();
});

it('real executor recovers a pre-category in-flight service picker after its last service is removed', async () => {
  const ctx = context(database({ services: [] }), {
    capabilities: ['scheduling'], active_capability: 'scheduling',
    _step_history: ['select_capability', 'select_service'],
  });
  const session = { ...ctx.session, current_step: 'select_service', conversation_log: [] };
  const executor = new FlowExecutor(ctx.supabase, ctx.sender, ctx.standalone, ctx.intelligence);
  await executor.execute(ctx.from, id(1), session, ctx.business, undefined, 'list');
  expect(session.current_step).toBe('select_service');
  expect(session.session_data._service_catalog_visited).toBe(ctx.business!.id);
  expect(session.session_data.service_id).toBeUndefined();
  expect(session.session_data.service_name).toBeUndefined();
  expect(session.session_data.skip_service).toBeUndefined();
  expect(ctx.sender.sendList).toHaveBeenLastCalledWith(expect.objectContaining({
    body: getFlowCopy('en', 'booking.no_services'),
    items: [expect.objectContaining({ postbackText: 'menu' })],
  }));
});


it.each([false, true])('real executor retains General for an initial empty catalog (handoff-seeded history: %s)', async seeded => {
  const ctx = context(database({ services: [] }), {
    capabilities: ['scheduling'], active_capability: 'scheduling',
    ...(seeded ? { _step_history: ['select_capability', 'select_service'] } : {}),
  });
  const session = { ...ctx.session, current_step: 'select_service', conversation_log: [] };
  const executor = new FlowExecutor(ctx.supabase, ctx.sender, ctx.standalone, ctx.intelligence);
  await executor.execute(ctx.from, '', session, ctx.business);
  expect(session.current_step).not.toBe('select_service');
  expect(session.session_data.service_name).toBe('General');
  expect(session.session_data.skip_service).toBe(true);
  expect(session.session_data._service_catalog_visited).toBeUndefined();
});


it('real executor rejects stale grouped IDs after a business switch and starts a fresh class picker on capability re-entry', async () => {
  const rows = [
    service(1, 'Cut', { category: 'Hair' }), service(2, 'Polish', { category: 'Nails' }),
    service(3, 'Other cut', { business_id: OTHER, category: 'Hair' }), service(4, 'Other polish', { business_id: OTHER, category: 'Nails' }),
    service(5, 'Dance', { business_id: OTHER, category: 'Fitness', is_class: true }), service(6, 'Pottery', { business_id: OTHER, category: 'Craft', is_class: true }),
  ];
  const ctx = context(database({ services: rows }), { capabilities: ['scheduling', 'class_booking'], active_capability: 'scheduling' });
  const session = { ...ctx.session, current_step: 'select_service', conversation_log: [] };
  const executor = new FlowExecutor(ctx.supabase, ctx.sender, ctx.standalone, ctx.intelligence);
  await executor.execute(ctx.from, '', session, ctx.business);
  const oldGroup = (session.session_data._service_catalog_snapshot as { ids: string[] }).ids[0];
  await executor.execute(ctx.from, oldGroup, session, ctx.business, undefined, 'list');
  expect(session.session_data._service_catalog_snapshot).toMatchObject({ kind: 'services', ids: [id(1)], accepted: true });
  const otherBusiness = { ...ctx.business!, id: OTHER };
  session.business_id = OTHER;
  await executor.execute(ctx.from, oldGroup, session, otherBusiness, undefined, 'list');
  expect(session.session_data._service_catalog_visited).toBe(OTHER);
  expect(session.session_data._service_catalog_snapshot).toMatchObject({ kind: 'categories', accepted: true });
  expect((session.session_data._service_catalog_snapshot as { ids: string[] }).ids).not.toContain(oldGroup);
  await executor.execute(ctx.from, id(1), session, otherBusiness, undefined, 'list');
  expect(session.session_data.service_id).toBeUndefined();
  await executor.execute(ctx.from, 'Hair', session, otherBusiness, undefined, 'text');
  expect(session.session_data._service_catalog_snapshot).toMatchObject({ kind: 'services', ids: [id(3)], accepted: true });
  clearStaleCapabilityState(session.session_data, 'scheduling', 'class_booking');
  session.session_data.active_capability = 'class_booking';
  await executor.execute(ctx.from, '', session, otherBusiness);
  expect(session.session_data._service_catalog_group).toBeUndefined();
  expect(session.session_data._service_catalog_snapshot).toMatchObject({ kind: 'categories', accepted: true });
  expect(ctx.sender.sendList).toHaveBeenLastCalledWith(expect.objectContaining({
    items: [expect.objectContaining({ postbackText: 'menu' }), expect.objectContaining({ title: 'Fitness' }), expect.objectContaining({ title: 'Craft' })],
  }));
});

it('uses verified audio transcripts for grouped category and global service names and rejects raw audio input', async () => {
  const rows = [service(1, 'Cut', { category: 'Hair' }), service(2, 'Polish', { category: 'Nails' })];
  const ctx = context(database({ services: rows }), { capabilities: ['scheduling'], active_capability: 'scheduling' });
  const step = getStep(schedulingFlow, 'select_service');
  ctx.session.current_step = 'select_service';
  await step.prompt(ctx);
  const voice = { ...ctx, mediaType: 'audio', verifiedVoiceTranscript: true };
  const raw = { ...ctx, mediaType: 'audio', verifiedVoiceTranscript: false };
  expect((await step.validate('Hair', raw)).valid).toBe(false);
  expect(ctx.session.session_data._service_catalog_group).toBeUndefined();
  const category = await step.validate('Hair', voice);
  expect(category.choicePrompt?.items.map(row => row.postbackText)).toEqual([SERVICE_CATEGORY_BACK, id(1)]);
  expect(ctx.session.session_data._service_catalog_group).toBeDefined();
  expect((await step.validate('Polish', raw)).valid).toBe(false);
  expect((await step.validate('Polish', voice)).data?.service_id).toBe(id(2));
});

it('preserves grouped row IDs, count, limits, and numeric snapshots across the real Meta sender pipeline', async () => {
  // Same outbound authority fixture as capability-menu-pagination, with the real executor and Meta payload builder.
  vi.resetModules();
  vi.doMock('@/lib/channels/send-guard', () => ({ assertMessagingAllowed: async () => {} }));
  vi.doMock('@/lib/circuit-breaker', () => ({
    isCircuitOpen: () => false, recordSuccess: () => {}, recordFailure: () => {},
    CircuitBreakerOpenError: class extends Error {},
  }));
  vi.doMock('@/lib/supabase/service', () => ({
    createServiceClient: () => { throw new Error('test: no live DB allowed'); },
  }));
  const { MetaCloudSender } = await import('@/lib/channels/message-sender');
  const { setSendAttemptGate, isSendAttemptGateOn } = await import('@/lib/channels/attempt-recording');
  const { createTestSupabase } = await import('@/lib/__tests__/helpers/mock-supabase');
  const priorGate = isSendAttemptGateOn();
  setSendAttemptGate(false);
  try {
    const cloud = new MetaCloudService({ accessToken: 'test-token', phoneNumberId: 'test-phone', wabaId: 'test-waba' });
    const payloads: Array<Record<string, unknown>> = [];
    vi.spyOn(cloud as unknown as { callApi(endpoint: string, body: Record<string, unknown>): Promise<{ messages: { id: string }[] }> }, 'callApi')
      .mockImplementation(async (_endpoint, body) => {
        payloads.push(body);
        return { messages: [{ id: 'wamid.test-service-category-pagination' }] };
      });
    const sender = new MetaCloudSender(cloud, createTestSupabase());
    const rows = [...Array.from({ length: 23 }, (_, i) => service(i + 1, `Very long service name ${i + 1} with full context`, { category: 'Long services category with context' })),
      ...Array.from({ length: 12 }, (_, i) => service(i + 24, `Small ${i + 1}`, { category: `Another long service category ${i + 1}` }))];
    const ctx = context(database({ services: rows }), { capabilities: ['scheduling'], active_capability: 'scheduling' });
    sender.bindBusiness(ctx.business!.id);
    const session = { ...ctx.session, current_step: 'select_service', conversation_log: [] };
    const executor = new FlowExecutor(ctx.supabase, sender, ctx.standalone, ctx.intelligence);
    const show = async (input: string) => {
      await executor.execute(ctx.from, input, session, ctx.business, undefined, 'list');
      const payload = payloads[payloads.length - 1];
      expect(payload.type).toBe('interactive');
      const interactive = payload.interactive as {
        header?: { text: string }; body: { text: string }; footer?: { text: string };
        action: { button: string; sections: { title: string; rows: { id: string; title: string; description?: string }[] }[] };
      };
      const emitted = interactive.action.sections.flatMap(section => section.rows);
      expect(emitted.length).toBeLessThanOrEqual(10);
      expect(new Set(emitted.map(row => row.id)).size).toBe(emitted.length);
      expect(emitted.every(row => row.title.length <= 24 && (row.description?.length ?? 0) <= 72)).toBe(true);
      expect(interactive.body.text.length).toBeLessThanOrEqual(1024);
      expect(interactive.action.button.length).toBeLessThanOrEqual(20);
      expect(interactive.footer?.text.length ?? 0).toBeLessThanOrEqual(60);
      const ids = emitted.map(row => row.id).filter(id => !['menu', SERVICE_CATEGORY_BACK, LIST_PAGE_MORE, LIST_PAGE_PREV].includes(id));
      expect(session.session_data._service_catalog_snapshot).toMatchObject({ ids, accepted: true });
      return { emitted, ids };
    };
    const first = await show('');
    const second = await show(LIST_PAGE_MORE);
    expect(new Set([...first.ids, ...second.ids]).size).toBe(13);
    expect((await show(LIST_PAGE_PREV)).ids).toEqual(first.ids);
    const serviceIds = new Set<string>();
    let page = await show(first.ids[0]);
    for (;;) {
      page.ids.forEach(id => serviceIds.add(id));
      if (!page.emitted.some(row => row.id === LIST_PAGE_MORE)) break;
      page = await show(LIST_PAGE_MORE);
    }
    expect([...serviceIds]).toEqual(rows.slice(0, 23).map(row => row.id));
    expect((await show(SERVICE_CATEGORY_BACK)).ids).toEqual(first.ids);
  } finally {
    setSendAttemptGate(priorGate);
    vi.doUnmock('@/lib/channels/send-guard');
    vi.doUnmock('@/lib/circuit-breaker');
    vi.doUnmock('@/lib/supabase/service');
    vi.restoreAllMocks();
    vi.resetModules();
  }
});
