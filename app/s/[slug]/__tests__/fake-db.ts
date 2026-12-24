/**
 * A small in-memory stand-in for Supabase used by the web shop page tests (#1201).
 * It supports the query calls the shop makes, and plain or `alias:json_col->key` selects.
 */
type Row = Record<string, unknown>;

export const db = {
  tables: {} as Record<string, Row[]>,
  selects: [] as Array<{ table: string; columns: string }>,
  failTable: null as string | null,
};

export function query(table: string) {
  let rows = [...(db.tables[table] || [])];
  let columns = '*';
  const pick = (r: Row, c: string) => {
    const m = c.match(/^(\w+):(\w+)->(\w+)$/);
    if (!m) return [c, r[c] ?? null];
    return [m[1], ((r[m[2]] || {}) as Row)[m[3]] ?? null];
  };
  const q: any = {
    select(cols: string) { columns = cols; db.selects.push({ table, columns: cols }); return q; },
    eq(col: string, val: unknown) { rows = rows.filter(r => r[col] === val); return q; },
    in(col: string, vals: unknown[]) { rows = rows.filter(r => vals.includes(r[col])); return q; },
    is(col: string, val: unknown) { rows = rows.filter(r => (r[col] ?? null) === val); return q; },
    not() { return q; },
    or() { return q; },
    order(col: string) { rows = [...rows].sort((a, b) => Number(a[col] ?? 0) - Number(b[col] ?? 0)); return q; },
    limit(n: number) { rows = rows.slice(0, n); return q; },
    result() {
      if (db.failTable === table) return { data: null, error: { message: 'boom' } };
      const cols = columns === '*' ? null : columns.split(',').map(c => c.trim());
      return { data: rows.map(r => (cols ? Object.fromEntries(cols.map(c => pick(r, c))) : r)), error: null };
    },
    async maybeSingle() { const r = q.result(); return { data: r.data ? r.data[0] ?? null : null, error: r.error }; },
    async single() { return q.maybeSingle(); },
    then(res: (v: unknown) => unknown, rej?: (e: unknown) => unknown) { return Promise.resolve(q.result()).then(res, rej); },
  };
  return q;
}

/** The public view returns active businesses only (M523); the stand-in applies the same rule. */
export async function queryBusinessesPublic(_s: unknown, columns: string, apply: (q: any) => any) {
  db.selects.push({ table: 'businesses_public', columns });
  return apply(query('businesses').select(columns).eq('status', 'active'));
}

export const P1 = '11111111-1111-4111-8111-111111111111';
export const P2 = '22222222-2222-4222-8222-222222222222';
export const P3 = '33333333-3333-4333-8333-333333333333';
export const P4 = '44444444-4444-4444-8444-444444444444';
export const P5 = '55555555-5555-4555-8555-555555555555';
export const OTHER_BIZ_PRODUCT = '99999999-9999-4999-8999-999999999999';

export const BIZ = {
  id: 'biz-1', name: 'Scent House', slug: 'scent-house', logo_url: null, description: 'Perfumes in Lagos',
  address: '12 Allen Ave, Ikeja', operating_hours: { monday: { open: '09:00', close: '18:00' } },
  country_code: 'NG', bot_code: 'SCENT', status: 'active', messaging_suspended: false, category: 'retail',
  timezone: 'Africa/Lagos', discovery_enabled: true, subscription_tier: 'growth', is_whitelabel: null, metadata: {},
};

export function product(over: Row): Row {
  return {
    business_id: 'biz-1', slug: null, is_active: true, deleted_at: null, description: null, category: null, image_url: null,
    gallery_urls: [], has_variants: false, variant_options: [], track_inventory: false, stock_quantity: null, available_days: null,
    available_from: null, available_until: null, sort_order: 0, cost_price: 999, metadata: { secret: 'x' }, ...over,
  };
}

export function seed(over: { biz?: Row; products?: Row[]; variants?: Row[]; caps?: Row[]; hidden?: string[]; otherBiz?: boolean } = {}) {
  db.tables = {
    businesses: [
      { ...BIZ, ...(over.biz || {}) },
      { ...BIZ, id: 'biz-2', name: 'Other Shop', slug: 'other-shop', bot_code: 'OTHER' },
    ],
    business_capabilities: over.caps ?? [
      { business_id: 'biz-1', capability: 'ordering', is_enabled: true, sort_order: 0 },
      { business_id: 'biz-2', capability: 'ordering', is_enabled: true, sort_order: 0 },
    ],
    products: [
      ...(over.products ?? [product({
        id: P1, name: 'Oud Royale', price: 25000, image_url: 'https://cdn.example/oud.jpg',
        gallery_urls: ['https://cdn.example/oud2.jpg', 'https://cdn.example/oud3.jpg', 'https://cdn.example/oud4.jpg'], description: 'Warm and woody',
      })]),
      product({ id: OTHER_BIZ_PRODUCT, business_id: 'biz-2', name: 'Foreign Musk', price: 7000 }),
    ],
    product_variants: over.variants ?? [],
    platform_settings: [{ key: 'directory_hidden', value: over.hidden ?? [] }],
  };
}
