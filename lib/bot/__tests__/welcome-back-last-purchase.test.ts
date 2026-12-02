/**
 * Returning-customer greeting names the last purchase (Owner decision 2026-11-29;
 * spaced text with emojis, Owner-approved 2026-12-01).
 * Real getCustomerHistory against a query-recording database double, plus the
 * wording helpers the bot sends. BotService.handleMessage coverage lives in
 * language-picker.test.ts ("Returning-customer greeting names the last purchase").
 */
import { describe, it, expect, vi } from 'vitest';
import { getCustomerHistory } from '../customer-intelligence';
import { buildLastOrderGreeting, describeTableRebook, formatShortDate } from '../welcome-back-wording';

type Query = { table: string; filters: unknown[][] };

/** rows[table] is what every query on that table returns; queries records each call. */
function database(rows: Record<string, unknown>, failing: string[] = []) {
  const queries: Query[] = [];
  const db = {
    from: vi.fn((table: string) => {
      const q: Query = { table, filters: [] }; queries.push(q);
      const chain: Record<string, any> = {};
      for (const m of ['select', 'eq', 'in', 'order', 'limit']) {
        chain[m] = vi.fn((...args: unknown[]) => { q.filters.push([m, ...args]); return chain; });
      }
      const result = () => {
        if (failing.includes(table)) throw new Error(`${table} unavailable`);
        return { data: rows[table] ?? null, error: null };
      };
      chain.maybeSingle = vi.fn(async () => result());
      chain.single = chain.maybeSingle;
      chain.then = (resolve: any, reject: any) => Promise.resolve().then(result).then(resolve, reject);
      return chain;
    }),
  };
  return { db, queries };
}

const ORDER = { id: 'order-1', reference_code: 'WA-OR-3845', created_at: '2026-11-28T23:30:00Z' };

describe('getCustomerHistory reads the last order items, business-scoped', () => {
  it('names the items with quantities and the local date in the business timezone', async () => {
    const { db, queries } = database({
      bookings: [], orders: ORDER,
      businesses: { timezone: 'Africa/Lagos', country_code: 'NG' },
      order_items: [{ product_id: 'p1', quantity: 2 }, { product_id: 'p2', quantity: 1 }],
      products: [{ id: 'p1', name: 'Oud Royale' }, { id: 'p2', name: 'Vanilla Musk' }],
    });
    const history = await getCustomerHistory(db as any, '+2348000000000', 'biz-a');
    expect(history.isReturning).toBe(true);
    expect(history.lastOrder).toMatchObject({
      id: 'order-1', reference_code: 'WA-OR-3845', localDate: '2026-11-29', itemCount: 2,
      items: [{ name: 'Oud Royale', quantity: 2 }, { name: 'Vanilla Musk', quantity: 1 }],
    });
    // 23:30 UTC on the 28th is 00:30 on the 29th in Lagos.
    expect(buildLastOrderGreeting('Simi Scents', history.lastOrder!)).toBe(
      "👋 Welcome back to *Simi Scents*!\n\n🛍️ Last time (29 Nov):\n• Oud Royale ×2\n• Vanilla Musk\n\nWould you like to order again? ✨\nYou'll confirm current items and prices before ordering.",
    );
    const items = queries.find(q => q.table === 'order_items')!;
    expect(items.filters).toContainEqual(['eq', 'order_id', 'order-1']);
    expect(items.filters).toContainEqual(['order', 'id', { ascending: true }]);
    const products = queries.find(q => q.table === 'products')!;
    expect(products.filters).toContainEqual(['eq', 'business_id', 'biz-a']);
    expect(products.filters).toContainEqual(['in', 'id', ['p1', 'p2']]);
    expect(queries.find(q => q.table === 'orders')!.filters).toContainEqual(['eq', 'business_id', 'biz-a']);
    expect(queries.find(q => q.table === 'businesses')!.filters).toContainEqual(['eq', 'id', 'biz-a']);
  });

  it('cross-business isolation: a product the business does not own is never named', async () => {
    // The products query is scoped to biz-a, so another merchant's product row does not come back.
    const { db } = database({
      bookings: [], orders: ORDER, businesses: { timezone: 'Africa/Lagos', country_code: 'NG' },
      order_items: [{ product_id: 'other-biz-product', quantity: 1 }], products: [],
    });
    const history = await getCustomerHistory(db as any, '+2348000000000', 'biz-a');
    expect(history.lastOrder?.items).toEqual([]);
    expect(buildLastOrderGreeting('Simi Scents', history.lastOrder!)).toBe(
      "👋 Welcome back to *Simi Scents*!\n\nReview your last order (WA-OR-3845, 2026-11-28) again?\n\nYou'll confirm current items and prices before ordering.",
    );
  });

  it('falls back to the reference-code text when the items cannot be read', async () => {
    const { db } = database({ bookings: [], orders: ORDER, businesses: { timezone: 'Africa/Lagos', country_code: 'NG' } }, ['order_items']);
    const history = await getCustomerHistory(db as any, '+2348000000000', 'biz-a');
    expect(history.isReturning).toBe(true);
    expect(history.lastOrder?.id).toBe('order-1');
    expect(buildLastOrderGreeting('Simi Scents', history.lastOrder!)).toContain('Review your last order (WA-OR-3845, 2026-11-28)');
  });

  it('records the party size of the last table reservation', async () => {
    const { db } = database({
      bookings: [{ id: 'b1', service_id: null, appointment_id: null, flow_type: 'table_reservation', date: '2026-11-29', created_at: '2026-11-20T10:00:00Z', total_amount: 0, party_size: 7 }],
      orders: null,
    });
    const history = await getCustomerHistory(db as any, '+2348000000000', 'biz-a');
    expect(history.lastPartySize).toBe(7);
    expect(describeTableRebook(history)).toBe('Table for 7 (29 Nov)');
  });
});

describe('buildLastOrderGreeting wording', () => {
  const base = { id: 'o', reference_code: 'WA-OR-1', created_at: '2026-12-01T10:00:00Z', localDate: '2026-12-01' };

  it('one item without ×1: exact approved text, blank lines included', () => {
    expect(buildLastOrderGreeting('Simi Scents', { ...base, itemCount: 1, items: [{ name: 'Oud Royale', quantity: 1 }] })).toBe(
      `👋 Welcome back to *Simi Scents*!

🛍️ Last time (1 Dec):
• Oud Royale

Would you like to order again? ✨
You'll confirm current items and prices before ordering.`);
  });

  it('two items, ×qty only when more than one', () => {
    expect(buildLastOrderGreeting('Simi Scents', { ...base, itemCount: 2, items: [{ name: 'Oud Royale', quantity: 2 }, { name: 'Vanilla Musk', quantity: 1 }] })).toBe(
      `👋 Welcome back to *Simi Scents*!

🛍️ Last time (1 Dec):
• Oud Royale ×2
• Vanilla Musk

Would you like to order again? ✨
You'll confirm current items and prices before ordering.`);
  });

  it('more than two items: two names then a last line "• + N more"', () => {
    const items = [{ name: 'A', quantity: 3 }, { name: 'B', quantity: 1 }, { name: 'C', quantity: 1 }, { name: 'D', quantity: 2 }];
    expect(buildLastOrderGreeting('Shop', { ...base, itemCount: 4, items })).toBe(
      `👋 Welcome back to *Shop*!

🛍️ Last time (1 Dec):
• A ×3
• B
• + 2 more

Would you like to order again? ✨
You'll confirm current items and prices before ordering.`);
  });

  it('counts unnamed lines in "• + N more"', () => {
    expect(buildLastOrderGreeting('Shop', { ...base, itemCount: 3, items: [{ name: 'A', quantity: 1 }] }))
      .toContain('🛍️ Last time (1 Dec):\n• A\n• + 2 more\n\n');
  });

  it('no date: "🛍️ Last time:"', () => {
    expect(buildLastOrderGreeting('Shop', { ...base, created_at: '', localDate: undefined, itemCount: 1, items: [{ name: 'A', quantity: 1 }] })).toBe(
      `👋 Welcome back to *Shop*!

🛍️ Last time:
• A

Would you like to order again? ✨
You'll confirm current items and prices before ordering.`);
  });

  it('no items: exact reference-code text, spaced the same way', () => {
    const text = `👋 Welcome back to *Shop*!

Review your last order (WA-OR-1, 2026-12-01) again?

You'll confirm current items and prices before ordering.`;
    expect(buildLastOrderGreeting('Shop', { ...base, items: [] })).toBe(text);
    expect(buildLastOrderGreeting('Shop', { id: 'o', reference_code: 'WA-OR-1', created_at: '2026-12-01T10:00:00Z' })).toBe(text);
  });

  it('names with formatting characters or newlines cannot break the layout', () => {
    expect(buildLastOrderGreeting('*Simi*\n_Scents_ & Co', { ...base, itemCount: 2, items: [
      { name: '~Oud~\r\n\r\n*Royale*', quantity: 2 }, { name: '```Musk``` 50_ml', quantity: 1 },
    ] })).toBe(
      `👋 Welcome back to *Simi Scents & Co*!

🛍️ Last time (1 Dec):
• Oud Royale ×2
• Musk 50 ml

Would you like to order again? ✨
You'll confirm current items and prices before ordering.`);
  });

  it('an item name made only of formatting characters counts as unnamed', () => {
    expect(buildLastOrderGreeting('Shop', { ...base, items: [{ name: '***', quantity: 1 }, { name: 'A', quantity: 1 }] }))
      .toContain('• A\n• + 1 more\n\n');
    expect(buildLastOrderGreeting('Shop', { ...base, items: [{ name: '***', quantity: 1 }] }))
      .toContain('Review your last order (WA-OR-1, 2026-12-01) again?');
  });

  it('keeps ordinary names as written (other punctuation, accents, emojis, 200-character shop name)', () => {
    const shop = `Adé's Kitchen & Grill (Lekki) ${'x'.repeat(170)}`;
    expect(shop).toHaveLength(200);
    const body = buildLastOrderGreeting(shop, { ...base, itemCount: 1, items: [{ name: 'Jollof 🍛 + "Suya" #1', quantity: 1 }] });
    expect(body).toContain(`*${shop}*!`);
    expect(body).toContain('\n• Jollof 🍛 + "Suya" #1\n');
  });

  it('caps long names so the body always fits WhatsApp’s 1024-character limit, never splitting an emoji', () => {
    for (const long of ['x'.repeat(3000), `x${'🛍️'.repeat(1500)}`, `x${'🎉'.repeat(1500)}`]) {
      for (const items of [[], [{ name: long, quantity: 999999 }, { name: long, quantity: 999999 }]]) {
        const body = buildLastOrderGreeting(long, { ...base, itemCount: items.length * 500, items });
        expect(body.length).toBeLessThanOrEqual(1024);
        expect(body).toContain('…*!\n\n');
        expect(body.endsWith("You'll confirm current items and prices before ordering.")).toBe(true);
        expect(() => encodeURIComponent(body)).not.toThrow(); // throws on half an emoji
      }
    }
    const capped = buildLastOrderGreeting('Shop', { ...base, itemCount: 1, items: [{ name: 'x'.repeat(300), quantity: 2 }] });
    expect(capped).toContain(`\n• ${'x'.repeat(39)}… ×2\n`);
  });
});

describe('describeTableRebook and formatShortDate', () => {
  it('only table reservations with a party size get "Table for N"', () => {
    expect(describeTableRebook({ lastFlowType: 'table_reservation', lastPartySize: 4, lastVisitDate: '2026-12-01' })).toBe('Table for 4 (1 Dec)');
    expect(describeTableRebook({ lastFlowType: 'table_reservation', lastPartySize: 2, lastVisitDate: null })).toBe('Table for 2');
    // 'reservation' is a stay (apartment), not a table.
    expect(describeTableRebook({ lastFlowType: 'reservation', lastPartySize: 2, lastVisitDate: '2026-12-01' })).toBeNull();
    expect(describeTableRebook({ lastFlowType: 'table_reservation', lastPartySize: null, lastVisitDate: '2026-12-01' })).toBeNull();
    expect(describeTableRebook({ lastFlowType: 'scheduling', lastPartySize: 3, lastVisitDate: '2026-12-01' })).toBeNull();
    expect(describeTableRebook({ lastFlowType: null, lastPartySize: 3, lastVisitDate: '2026-12-01' })).toBeNull();
  });
  it('formats day + short month and rejects non-dates', () => {
    expect(formatShortDate('2026-01-05')).toBe('5 Jan');
    expect(formatShortDate('2026-11-29T23:00:00Z')).toBe('29 Nov');
    expect(formatShortDate('')).toBeNull();
    expect(formatShortDate('2026-13-01')).toBeNull();
  });
});
