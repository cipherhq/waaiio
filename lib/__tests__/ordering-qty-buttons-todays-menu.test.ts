/**
 * Faster ordering (Owner approval 2026-11-28: "yes if it will save some time …
 * surgical fixes only"):
 *
 * 1. select_quantity offers reply buttons for the three smallest allowed
 *    quantities (1 · 2 · 3, or the minimum and the two after it), capped at the
 *    stock left. The button id is the bare number, so a tap travels the same
 *    path as typing it. Typed quantities keep working.
 * 2. browse_catalog lists today's day-limited items (weekly menu, M555) first,
 *    with a "See full menu" row that opens the usual view. Shops with no
 *    day-limited item on sale today see exactly the usual view.
 *
 * Runs the real FlowExecutor with the real ordering flow against a Supabase
 * stub, the way a WhatsApp reply arrives (button and list ids are the input).
 */
import { describe, it, expect, vi, beforeEach } from 'vitest';
import { FlowExecutor } from '@/lib/bot/flows/executor';
import { quantityChoices } from '@/lib/bot/flows/ordering.flow';

vi.mock('@sentry/nextjs', () => ({ captureMessage: vi.fn(), captureException: vi.fn() }));

type Product = {
  id: string; name: string; price: number; category: string | null;
  has_variants: boolean; stock_quantity: number | null; track_inventory: boolean;
  low_stock_threshold: number | null; min_order_qty: number; image_url: null; variant_options: [];
  available_days: number[] | null; available_from: string | null; available_until: string | null;
};

const ALL_WEEK = [1, 2, 3, 4, 5, 6, 7];

function product(id: string, name: string, category: string | null, extra: Partial<Product> = {}): Product {
  return {
    id, name, price: 2500, category, has_variants: false, stock_quantity: null, track_inventory: false,
    low_stock_threshold: null, min_order_qty: 1, image_url: null, variant_options: [],
    available_days: null, available_from: null, available_until: null, ...extra,
  };
}

/** Everyday dishes: no day limit. */
const EVERYDAY = [
  product('p-jollof', 'Jollof Rice', 'Rice'),
  product('p-fried', 'Fried Rice', 'Rice'),
  product('p-egusi', 'Egusi Soup', 'Soups'),
];
/** Weekly menu items on sale today (every weekday, so the test never depends on the date). */
const TODAY = [
  product('p-wk-1', 'Ofada Stew', "Today's Menu", { available_days: ALL_WEEK }),
  product('p-wk-2', 'Asun Rice', "Today's Menu", { available_days: ALL_WEEK }),
];
/** Weekly menu item not on sale today. */
const LATER = product('p-wk-later', 'Christmas Rice', "Today's Menu", { available_from: '2099-12-20', available_until: '2099-12-26' });

type Sent = { kind: string; payload: Record<string, any> };
let sent: Sent[] = [];
let casCalls: Array<Record<string, unknown>> = [];

function buildSupabase(products: Product[]) {
  const chain = (table: string): Record<string, any> => {
    const eqs: Array<[string, unknown]> = [];
    const c: Record<string, any> = {};
    for (const m of ['select', 'neq', 'or', 'is', 'not', 'in', 'ilike', 'like', 'gt', 'gte', 'lt', 'lte', 'order', 'limit', 'range', 'delete', 'insert', 'update', 'upsert']) {
      c[m] = vi.fn().mockReturnValue(c);
    }
    c.eq = vi.fn((col: string, v: unknown) => { eqs.push([col, v]); return c; });
    const rows = (): unknown[] => {
      if (table === 'products') {
        return products.filter(p => eqs.every(([col, v]) => col === 'business_id' || col === 'is_active' || (p as Record<string, unknown>)[col] === v));
      }
      return [];
    };
    const one = async () => {
      if (table === 'businesses') return { data: { timezone: 'Africa/Lagos', country_code: 'NG' }, error: null };
      return { data: rows()[0] ?? null, error: null };
    };
    c.single = vi.fn(one);
    c.maybeSingle = vi.fn(one);
    c.then = (resolve: (v: unknown) => unknown, reject: (e: unknown) => unknown) =>
      Promise.resolve({ data: rows(), error: null, count: 0 }).then(resolve, reject);
    return c;
  };
  return {
    from: vi.fn((table: string) => chain(table)),
    rpc: vi.fn(async (name: string, params: Record<string, unknown>) => {
      if (name === 'update_session_cas') {
        casCalls.push(params);
        return { data: { success: true, version: casCalls.length + 1 }, error: null };
      }
      return { data: null, error: null };
    }),
  };
}

function buildSender() {
  const record = (kind: string) => vi.fn(async (payload: Record<string, unknown>) => { sent.push({ kind, payload }); return {}; });
  return {
    sendText: record('text'), sendButtons: record('buttons'), sendList: record('list'),
    sendDocument: vi.fn().mockResolvedValue({}), sendImage: record('image'), markAsRead: vi.fn().mockResolvedValue({}),
  };
}

function business(metadata: Record<string, unknown> = {}) {
  return {
    id: 'biz-yc', name: 'Yasmine Cooks', slug: 'yasmine-cooks', category: 'food_delivery', flow_type: 'ordering',
    subscription_tier: 'growth', trial_ends_at: null, metadata, country_code: 'NG',
  };
}

function session(step: string, data: Record<string, unknown> = {}) {
  return {
    id: 'sess-yc', user_id: 'user-1', business_id: 'biz-yc', current_step: step,
    session_data: { active_capability: 'ordering', capabilities: ['ordering'], _step_history: [step], ...data } as Record<string, unknown>,
    conversation_log: [], version: 1,
  };
}

async function run(products: Product[], s: ReturnType<typeof session>, input: string, metadata: Record<string, unknown> = {}) {
  sent = [];
  const executor = new FlowExecutor(buildSupabase(products) as any, buildSender() as any, {} as any, {} as any);
  await executor.execute('+2348000000001', input, s as any, business(metadata) as any);
  return sent;
}

const lastOf = (msgs: Sent[], kind: string) => [...msgs].reverse().find(m => m.kind === kind)?.payload;
const buttonIds = (msgs: Sent[]) => (lastOf(msgs, 'buttons')?.buttons as Array<{ id: string; title: string }> | undefined)?.map(b => b.id);
const listRows = (list: Record<string, any>) => (list.sections ? list.sections.flatMap((s: any) => s.items ?? s.rows) : (list.items ?? list.rows)) as Array<Record<string, any>>;
const rowIds = (list: Record<string, any>) => listRows(list).map(r => r.id ?? r.postbackText);

/** Session sitting at select_quantity for a simple (no-variant) product. */
function atQuantity(p: Product, extra: Record<string, unknown> = {}) {
  return session('select_quantity', {
    cart: [], cart_created_at: Date.now(),
    current_product_id: p.id, current_product_name: p.name, current_product_price: p.price,
    current_product_has_variants: false, current_product_image_url: null, current_product_variant_options: [],
    current_stock_quantity: p.stock_quantity, current_min_order_qty: p.min_order_qty, ...extra,
  });
}

beforeEach(() => { sent = []; casCalls = []; });

// ── 1. Quantity buttons ─────────────────────────────────────────────

describe('quantityChoices', () => {
  it('offers 1 · 2 · 3 by default, min and the two after it, capped at stock', () => {
    expect(quantityChoices(1, null)).toEqual([1, 2, 3]);
    expect(quantityChoices(0, null)).toEqual([1, 2, 3]);
    expect(quantityChoices(5, null)).toEqual([5, 6, 7]);
    expect(quantityChoices(1, 2)).toEqual([1, 2]);
    expect(quantityChoices(5, 6)).toEqual([5, 6]);
    expect(quantityChoices(1, 0)).toEqual([]);
    expect(quantityChoices(5, 4)).toEqual([]);
  });
});

describe('select_quantity: reply buttons through the real executor', () => {
  const dish = product('p-jollof', 'Jollof Rice', 'Rice');

  it('choosing a product (quick-add off) shows the quantity prompt with 1 · 2 · 3 buttons', async () => {
    const msgs = await run([dish], session('browse_catalog', { cart: [], cart_created_at: Date.now() }), 'p-jollof', { ordering_quick_add: false });
    const btn = lastOf(msgs, 'buttons');
    expect(btn).toBeDefined();
    expect(btn!.buttons).toEqual([{ id: '1', title: '1' }, { id: '2', title: '2' }, { id: '3', title: '3' }]);
    expect(String(btn!.body)).toContain('*Jollof Rice*');
    expect(String(btn!.body)).toContain('How many would you like?');
    expect(casCalls.map(c => c.p_current_step)).toContain('select_quantity');
  });

  it.each([
    ['tapping the 2 button', '2', 2],
    ['typing 2', '2', 2],
    ['typing a number above the buttons', '7', 7],
    ['typing "4 plates please"', '4 plates please', 4],
    ['typing "for 2" (entity extraction)', 'for 2', 2],
  ])('%s adds that quantity to the cart', async (_label, input, qty) => {
    const s = atQuantity(dish);
    await run([dish], s, input);
    const cart = s.session_data.cart as Array<{ product_id: string; quantity: number }>;
    expect(cart).toEqual([expect.objectContaining({ product_id: 'p-jollof', quantity: qty })]);
    expect(casCalls.map(c => c.p_current_step)).toContain('continue_or_checkout');
  });

  it('an invalid typed reply is refused and the buttons are shown again', async () => {
    const s = atQuantity(dish);
    const msgs = await run([dish], s, 'lots');
    expect(JSON.stringify(msgs.filter(m => m.kind === 'text'))).toMatch(/number/i);
    expect(buttonIds(msgs)).toEqual(['1', '2', '3']);
    expect(s.session_data.cart).toEqual([]);
  });

  it('the product photo is sent once: a retry after a mistyped quantity sends no photo again', async () => {
    const s = atQuantity(dish, { current_product_image_url: 'https://img.example/jollof.jpg' });
    const first = await run([dish], s, '');
    expect(first.filter(m => m.kind === 'image')).toHaveLength(1);
    expect(buttonIds(first)).toEqual(['1', '2', '3']);

    const retry = await run([dish], s, 'lots');
    expect(retry.filter(m => m.kind === 'image')).toEqual([]);
    expect(buttonIds(retry)).toEqual(['1', '2', '3']);

    // Accepted on the next reply; the photo marker is cleared with the item
    await run([dish], s, '2');
    expect(s.session_data.cart).toEqual([expect.objectContaining({ product_id: 'p-jollof', quantity: 2 })]);
    expect(s.session_data._qty_image_shown).toBeUndefined();
  });

  it('minimum order above 1: buttons are the minimum and the two after it; below the minimum is refused', async () => {
    const bulk = product('p-chops', 'Small Chops Tray', 'Party', { min_order_qty: 5 });
    const shown = await run([bulk], atQuantity(bulk), '');
    expect(buttonIds(shown)).toEqual(['5', '6', '7']);
    expect(String(lastOf(shown, 'buttons')!.body)).toContain('Minimum order: 5 units');

    const tapped = atQuantity(bulk);
    await run([bulk], tapped, '6');
    expect((tapped.session_data.cart as Array<{ quantity: number }>)[0].quantity).toBe(6);

    const low = atQuantity(bulk);
    const msgs = await run([bulk], low, '4');
    expect(JSON.stringify(msgs)).toContain('Minimum order for this product is 5 units');
    expect(low.session_data.cart).toEqual([]);
  });

  it('stock caps the buttons, counting what is already in the cart', async () => {
    const few = product('p-moi', 'Moi Moi', 'Sides', { stock_quantity: 2, track_inventory: true });
    expect(buttonIds(await run([few], atQuantity(few), ''))).toEqual(['1', '2']);

    const oneLeft = atQuantity(few, { cart: [{ product_id: 'p-moi', name: 'Moi Moi', price: 2500, quantity: 1 }] });
    expect(buttonIds(await run([few], oneLeft, ''))).toEqual(['1']);

    const tooMany = atQuantity(few, { cart: [{ product_id: 'p-moi', name: 'Moi Moi', price: 2500, quantity: 1 }] });
    const msgs = await run([few], tooMany, '2');
    expect(JSON.stringify(msgs)).toContain('Only 1 available');
  });

  it('nothing left to add: plain text prompt as before, no buttons', async () => {
    const few = product('p-moi', 'Moi Moi', 'Sides', { stock_quantity: 2, track_inventory: true });
    const full = atQuantity(few, { cart: [{ product_id: 'p-moi', name: 'Moi Moi', price: 2500, quantity: 2 }] });
    const msgs = await run([few], full, '');
    expect(msgs.filter(m => m.kind === 'buttons')).toEqual([]);
    expect(String(lastOf(msgs, 'text')!.text)).toContain('How many would you like?');
  });
});

// ── 2. Today's Menu first ───────────────────────────────────────────

describe("browse_catalog: Today's Menu first", () => {
  const shop = [...EVERYDAY, ...TODAY, LATER];

  for (const [mode, metadata] of [['browse-by-category', { ordering_browse_by_category: true }], ['all-at-once', {}]] as const) {
    it(`${mode}: entering ordering lists today's weekly items first with a See full menu row`, async () => {
      const s = session('browse_catalog');
      const msgs = await run(shop, s, '', metadata);
      const list = lastOf(msgs, 'list')!;
      expect(list.title).toBe("Today's Menu");
      expect(String(list.body)).toContain('Yasmine Cooks');
      expect(rowIds(list)).toEqual(['full_menu', 'p-wk-1', 'p-wk-2']);
      expect(rowIds(list)).not.toContain('p-wk-later');
      expect(listRows(list)[0].title).toBe('See full menu');
    });
  }

  it('browse-by-category: See full menu opens the usual category list, and Back keeps the full menu', async () => {
    const meta = { ordering_browse_by_category: true };
    const s = session('browse_catalog');
    expect(lastOf(await run(shop, s, '', meta), 'list')!.title).toBe("Today's Menu");
    const tapped = await run(shop, s, 'full_menu', meta);
    expect(tapped.filter(m => m.kind === 'text')).toEqual([]); // accepted, no error
    const full = lastOf(tapped, 'list')!;
    expect(full.title).toBe('Categories');
    expect(rowIds(full)).toEqual(['cat:Rice', 'cat:Soups', "cat:Today's Menu"]);

    // Same rows the shop showed before this change (no dated items = old view)
    const before = lastOf(await run(EVERYDAY.concat(TODAY.map(p => ({ ...p, available_days: null }))), session('browse_catalog'), '', meta), 'list')!;
    expect(rowIds(full)).toEqual(rowIds(before));

    // Into a category and back: still the full menu, not Today's Menu again
    await run(shop, s, 'cat:Rice', meta);
    const back = lastOf(await run(shop, s, 'back_to_categories', meta), 'list')!;
    expect(back.title).toBe('Categories');
  });

  it('a tapped Today\'s Menu item is ordered like any other item', async () => {
    const s = session('browse_catalog');
    await run(shop, s, '', { ordering_browse_by_category: true });
    await run(shop, s, 'p-wk-1', { ordering_browse_by_category: true });
    expect(s.session_data.cart).toEqual([expect.objectContaining({ product_id: 'p-wk-1', quantity: 1 })]);
  });

  it("more than 9 of today's items: Today's Menu pages with More, every item reachable", async () => {
    const many = Array.from({ length: 12 }, (_, i) => product(`p-wk-${i + 1}`, `Weekly ${i + 1}`, "Today's Menu", { available_days: ALL_WEEK }));
    const s = session('browse_catalog');
    const first = lastOf(await run([...EVERYDAY, ...many], s, ''), 'list')!;
    expect(listRows(first).length).toBeLessThanOrEqual(10);
    expect(rowIds(first)[0]).toBe('full_menu');
    expect(rowIds(first)).toContain('list_page_more');
    const second = lastOf(await run([...EVERYDAY, ...many], s, 'list_page_more'), 'list')!;
    expect(second.title).toBe("Today's Menu");
    const seen = new Set([...rowIds(first), ...rowIds(second)]);
    for (const p of many) expect(seen.has(p.id)).toBe(true);
    expect(s.session_data._browse_page).toBeUndefined();
  });

  // ── Regressions: shops this must not change ──

  it('shop with no dated products: exactly the usual view, no new session keys', async () => {
    for (const meta of [{ ordering_browse_by_category: true }, {}]) {
      const s = session('browse_catalog');
      const list = lastOf(await run(EVERYDAY, s, '', meta), 'list')!;
      expect(list.title).not.toBe("Today's Menu");
      expect(rowIds(list)).not.toContain('full_menu');
      expect(Object.keys(s.session_data).filter(k => k.startsWith('_today') || k === '_full_menu')).toEqual([]);
    }
    const byCat = lastOf(await run(EVERYDAY, session('browse_catalog'), '', { ordering_browse_by_category: true }), 'list')!;
    expect(byCat.title).toBe('Categories');
    expect(rowIds(byCat)).toEqual(['cat:Rice', 'cat:Soups']);
    const flat = lastOf(await run(EVERYDAY, session('browse_catalog'), ''), 'list')!;
    expect(flat.title).toBe('Our Catalog');
    expect(rowIds(flat)).toEqual(['p-jollof', 'p-fried', 'p-egusi']);
  });

  it('dated products but none on sale today: the usual view', async () => {
    const list = lastOf(await run([...EVERYDAY, LATER], session('browse_catalog'), '', { ordering_browse_by_category: true }), 'list')!;
    expect(list.title).toBe('Categories');
    expect(rowIds(list)).toEqual(['cat:Rice', 'cat:Soups']);
  });

  it('every item on sale today is dated: the usual view (Today\'s Menu would repeat it)', async () => {
    const list = lastOf(await run(TODAY, session('browse_catalog'), ''), 'list')!;
    expect(list.title).toBe('Our Catalog');
    expect(rowIds(list)).toEqual(['p-wk-1', 'p-wk-2']);
  });

  it('a smart-intent match (customer named a dish) keeps the narrowed list', async () => {
    const list = lastOf(await run(shop, session('browse_catalog', { _matched_product_ids: ['p-jollof', 'p-wk-1'] }), ''), 'list')!;
    expect(list.title).not.toBe("Today's Menu");
    expect(rowIds(list)).not.toContain('full_menu');
  });
});
