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
