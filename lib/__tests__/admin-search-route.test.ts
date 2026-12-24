/**
 * Admin redesign step 4 (requirements r5 F8, F9, S4, S12b): POST /api/admin/search.
 * Runs the real handler through the real requirePlatformAdmin (Supabase mocked
 * at its boundary): server-enforced group/role matrix, input limits, LIKE
 * escaping, phone forms, fixed fields, phone tails only, no text in logs.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { NextRequest } from 'next/server';
import { readFileSync } from 'node:fs';

const f = vi.hoisted(() => ({
  role: 'admin', aal: 'aal2', valid: true, fail: '' as string,
  reads: [] as Array<{ table: string; columns: string; filters: Array<[string, string, unknown]>; limit?: number; order?: string }>,
  tables: {} as Record<string, any[]>,
  logs: [] as unknown[],
  authClient: vi.fn(),
}));
vi.mock('@/lib/supabase/service', () => ({ createServiceClient: f.authClient }));
vi.mock('@/lib/supabase/server', () => ({ createClient: async () => ({ auth: { getSession: async () => ({ data: { session: null } }) } }) }));
vi.mock('@/lib/logger', () => ({ logger: { withContext: (ctx: unknown) => ({ error: (...a: unknown[]) => f.logs.push(ctx, ...a), warn: () => {}, info: () => {} }) } }));

import { POST, OPTIONS } from '@/app/api/admin/search/route';
import { cleanQuery, likeEscape, phoneForms, phoneTail, SEARCH_GROUPS_BY_ROLE } from '@/lib/admin-search';

/** PostgreSQL LIKE with backslash escapes, as a JS test of the mock data. */
function likeMatch(value: unknown, pattern: string, ci: boolean): boolean {
  if (typeof value !== 'string') return false;
  let re = '';
  for (let i = 0; i < pattern.length; i++) {
    const ch = pattern[i];
    if (ch === '\\' && i + 1 < pattern.length) { re += pattern[++i].replace(/[.*+?^${}()|[\]\\]/g, '\\$&'); continue; }
    re += ch === '%' ? '.*' : ch === '_' ? '.' : ch.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  }
  return new RegExp(`^${re}$`, ci ? 'i' : '').test(value);
}

function makeQuery(table: string) {
  const rec = { table, columns: '', filters: [] as Array<[string, string, unknown]>, limit: undefined as number | undefined, order: undefined as string | undefined };
  f.reads.push(rec);
  const q: any = { max: Infinity, from: 0 };
  q.select = (c: string) => { rec.columns = c; return q; };
  for (const op of ['eq', 'in', 'like', 'ilike']) q[op] = (k: string, v: unknown) => { rec.filters.push([op, k, v]); return q; };
  q.or = () => { throw new Error('search must not build .or() strings'); };
  q.limit = (n: number) => { q.max = n; rec.limit = n; return q; };
  q.range = (a: number, b: number) => { q.from = a; q.max = b - a + 1; rec.limit = q.max; return q; };
  q.order = (k: string, o?: { ascending?: boolean }) => { rec.order = `${k}:${o?.ascending === false ? 'desc' : 'asc'}`; return q; };
  for (const w of ['insert', 'update', 'upsert', 'delete', 'rpc']) q[w] = () => { throw new Error(`write ${w}`); };
  q.then = (resolve: any) => {
    const rows = (f.tables[table] || []).filter((r: any) => rec.filters.every(([op, k, v]) =>
      op === 'eq' ? r[k] === v : op === 'in' ? (v as unknown[]).includes(r[k]) : likeMatch(r[k], v as string, op === 'ilike')));
    if (rec.order) {
      const [k, dir] = rec.order.split(':');
      rows.sort((a: any, b: any) => String(a[k] ?? '').localeCompare(String(b[k] ?? '')) * (dir === 'desc' ? -1 : 1));
    }
    const picked = rows.slice(q.from, q.from + q.max).map((r: any) => Object.fromEntries(rec.columns.split(',').map(c => [c, r[c]])));
    return Promise.resolve({ data: picked, error: f.fail === table ? { message: 'internal secret' } : null }).then(resolve);
  };
  return q;
}

const BIZ = 'b1111111-1111-4111-8111-111111111111';
beforeEach(() => {
  f.role = 'admin'; f.aal = 'aal2'; f.valid = true; f.fail = ''; f.reads = []; f.logs = [];
  f.tables = {
    businesses: [
      { id: BIZ, name: 'Mama Put Kitchen', country_code: 'NG', status: 'active', bot_code: 'MAMAPUT', phone: '+2348011112222', payout_mode: 'x' },
      { id: 'b2', name: '50% Off Store', country_code: 'GB', status: 'active', bot_code: 'HALF', phone: null },
    ],
    profiles: [
      { id: 'u1', first_name: 'Ada', last_name: 'Obi', email: 'ada@example.invalid', phone: '+2348012345678', role: 'customer' },
      // A staff/shop-owner account: no bookings and no payments, so never a search result.
      { id: 'staff1', first_name: 'Adanna', last_name: 'Staff', email: 'adanna.staff@example.invalid', phone: '+2348077776666', role: 'admin' },
    ],
    bookings: [
      { id: 'bk1', user_id: null, business_id: BIZ, guest_name: 'Adaeze Guest', guest_email: 'guest@example.invalid', guest_phone: '08099998888', reference_code: 'WA-BK-9994', status: 'confirmed', notes: 'secret', created_at: '2026-11-01T00:00:00Z' },
      { id: 'bk2', user_id: 'u1', business_id: BIZ, guest_name: null, guest_email: null, guest_phone: null, reference_code: 'WA-BK-1000', status: 'confirmed', notes: null, created_at: '2026-10-01T00:00:00Z' },
    ],
    reservations: [{ id: 'st1', business_id: BIZ, reference_code: 'WA-RS-1', status: 'confirmed' }],
    orders: [{ id: 'or1', business_id: BIZ, reference_code: 'WA-OR-1', status: 'paid' }],
    payments: [
      { id: 'p1', amount: 2, currency: 'GBP', status: 'success', gateway: 'stripe', business_id: BIZ, gateway_reference: 'pi_ABC123', booking_id: 'bk1', reservation_id: null, order_id: null, metadata: { customer_phone: '+447000000000' } },
    ],
  };
  f.authClient.mockReset().mockReturnValue({
    from: (t: string) => makeQuery(t),
    auth: {
      getClaims: async () => ({ data: f.valid ? { claims: { sub: 'actor', session_id: 'session', aal: f.aal } } : null }),
      getUser: async () => ({ data: { user: { id: 'actor', email: 'staff@example.invalid', app_metadata: { role: f.role } } } }),
    },
    rpc: () => ({ maybeSingle: async () => ({ data: { session_exists: true }, error: null }) }),
  });
});

const req = (body: unknown, auth = true) => new NextRequest('https://staging.waaiio.com/api/admin/search', {
  method: 'POST',
  headers: { Origin: 'https://admin-staging.waaiio.com', 'Content-Type': 'application/json', ...(auth ? { Authorization: 'Bearer test' } : {}) },
  body: typeof body === 'string' ? body : JSON.stringify(body),
});
const search = async (q: unknown) => (await POST(req({ q }))).json();
const AUTH_TABLES = ['admin_audit_logs', 'admin_sessions'];
const searchReads = () => f.reads.filter(r => !AUTH_TABLES.includes(r.table));
const tablesRead = () => new Set(searchReads().map(r => r.table));

describe('S12b: the server enforces which groups each role may search', () => {
  it('admin searches shops, customers, bookings & orders and payments', async () => {
    const body = await search('WA-BK');
    expect(body.groups).toEqual(['shops', 'customers', 'records', 'payments']);
    expect(Object.keys(body.results)).toEqual(['shops', 'customers', 'records', 'payments']);
  });

  for (const role of ['support', 'operations']) it(`${role} gets every group, payments included (F28, step 6)`, async () => {
    f.role = role;
    const body = await search('WA-BK-9994');
    expect(body.groups).toEqual(['shops', 'customers', 'records', 'payments']);
    expect(Object.keys(body.results)).toEqual(['shops', 'customers', 'records', 'payments']);
    expect(body.results.payments.map((p: any) => p.id)).toEqual(['p1']);
    // payment results carry no metadata or phone
    expect(JSON.stringify(body.results.payments)).not.toMatch(/metadata|\+447000000000/);
    // shop reads use only list fields Accounts shows these roles (F29, Owner D3); `category`
    // is read to leave Giving out (Owner 2026-12-06) and is never returned
    for (const r of searchReads().filter(r => r.table === 'businesses')) expect(r.columns.split(',').every(c => ['id', 'name', 'country_code', 'status', 'bot_code', 'category'].includes(c))).toBe(true);
    expect(JSON.stringify(body.results)).not.toMatch(/category|salon/);
  });

  for (const role of ['support', 'operations']) it(`${role} finds a shop by name, bot code and phone, with list fields only`, async () => {
    f.role = role;
    const shops = (await search('mamap')).results.shops;
    expect(shops.map((s: any) => s.id)).toEqual([BIZ]);
    expect(JSON.stringify(shops)).not.toContain('payout');
    expect((await search('08011112222')).results.shops.map((s: any) => s.id)).toEqual([BIZ]);
  });

  it('finance cannot get other groups by asking for them directly', async () => {
    f.role = 'finance';
    const body = await (await POST(req({ q: 'Adaeze', groups: ['customers', 'records', 'shops'] }))).json();
    expect(body.groups).toEqual(['payments']);
    expect(Object.keys(body.results)).toEqual(['payments']);
  });

  it('finance: payments only, by provider reference or customer name or email (O1)', async () => {
    f.role = 'finance';
    expect((await search('pi_ABC123')).results.payments.map((p: any) => p.id)).toEqual(['p1']);
    // the booking's guest name and email find its payment
    expect((await search('Adaeze')).results.payments.map((p: any) => p.id)).toEqual(['p1']);
    expect((await search('guest@ex')).results.payments.map((p: any) => p.id)).toEqual(['p1']);
    // a booking reference is not a finance match (O1 lists provider reference, name and email)
    expect((await search('WA-BK-9994')).results.payments).toEqual([]);
  });

  it('finance never matches by phone: no phone filter is ever read', async () => {
    f.role = 'finance';
    expect((await search('08099998888')).results.payments).toEqual([]);
    expect((await search('+2348099998888')).results.payments).toEqual([]);
    for (const r of searchReads()) expect(r.filters.some(([, k]) => /phone/.test(String(k)))).toBe(false);
  });

  for (const role of ['customer', 'anon']) it(`refuses role ${role} before reading`, async () => {
    f.role = role;
    expect((await POST(req({ q: 'WA' }))).status).toBe(403);
    expect(searchReads()).toHaveLength(0);
  });

  it('refuses aal1, invalid and absent sessions before reading', async () => {
    f.aal = 'aal1'; expect((await POST(req({ q: 'WA' }))).status).toBe(403);
    f.aal = 'aal2'; f.valid = false; expect((await POST(req({ q: 'WA' }))).status).toBe(403);
    f.valid = true; expect((await POST(req({ q: 'WA' }, false))).status).toBe(403);
    expect(searchReads()).toHaveLength(0);
  });

  it('the matrix in code matches the requirements decision', () => {
    expect(SEARCH_GROUPS_BY_ROLE).toEqual({ admin: ['shops', 'customers', 'records', 'payments'], support: ['shops', 'customers', 'records', 'payments'], operations: ['shops', 'customers', 'records', 'payments'], finance: ['payments'] });
  });
});

describe('S4: input, escaping and limits', () => {
  it.each([['missing', {}], ['not json', 'nope'], ['one char', { q: 'a' }], ['65 chars', { q: 'x'.repeat(65) }], ['a number', { q: 12345 }]])('rejects %s with 400 before reading', async (_n, body) => {
    expect((await POST(req(body))).status).toBe(400);
    expect(searchReads()).toHaveLength(0);
  });

  it('escapes % and _ so they match literally, and drops *', async () => {
    await search('50%');
    const nameRead = f.reads.find(r => r.table === 'businesses' && r.filters.some(([op, k]) => op === 'ilike' && k === 'name'))!;
    expect(nameRead.filters).toContainEqual(['ilike', 'name', '%50\\%%']);
    const body = await search('50%');
    expect(body.results.shops.map((s: any) => s.title)).toEqual(['50% Off Store']);
    expect(likeEscape('a_b*c\\d')).toBe('a\\_bc\\\\d');
  });

  it.each([['a,b'], ['a)b'], ['a"b'], ['a.b']])('passes %s as one plain filter value (never parsed as filter syntax)', async (text) => {
    f.tables.businesses.push({ id: 'b3', name: `Shop ${text}`, country_code: 'GB', status: 'active', bot_code: 'PUNCT', phone: null });
    const body = await search(text);
    expect(body.results.shops.map((s: any) => s.id)).toEqual(['b3']);
    expect(f.reads.find(r => r.table === 'businesses' && r.filters.some(([, k]) => k === 'name'))!.filters).toContainEqual(['ilike', 'name', `%${text}%`]);
  });

  it('"**" is rejected, not turned into a match-everything pattern', async () => {
    expect((await POST(req({ q: '**' }))).status).toBe(400);
    expect((await POST(req({ q: 'a*' }))).status).toBe(400);
    expect(searchReads()).toHaveLength(0);
  });

  it('never builds .or() filters (the mock throws if it does) and never writes', async () => {
    await expect(search('Ada Obi')).resolves.toBeTruthy();
    const src = readFileSync('app/api/admin/search/route.ts', 'utf8');
    for (const banned of ['.or(', '.insert(', '.update(', '.upsert(', '.delete(', '.rpc(', "select('*')"]) expect(src).not.toContain(banned);
  });

  it('caps every group at 5 results', async () => {
    f.tables.bookings = Array.from({ length: 9 }, (_, i) => ({ ...f.tables.bookings[0], id: `bk${i}`, reference_code: `WA-BK-${i}` }));
    const body = await search('WA-BK');
    expect(body.results.records).toHaveLength(5);
    // every search read asks the database for a bounded number of rows
    for (const r of searchReads()) expect(r.limit).toBeGreaterThan(0);
    for (const r of searchReads().filter(r => r.table === 'reservations' || r.table === 'orders')) expect(r.limit).toBe(5);
  });

  it('a failed read is a generic 503 and the search text is never logged', async () => {
    f.fail = 'profiles';
    const res = await POST(req({ q: 'Ada Obi' }));
    expect(res.status).toBe(503);
    expect(JSON.stringify(await res.json())).not.toContain('internal secret');
    expect(JSON.stringify(f.logs)).not.toContain('Ada');
  });

  it('preflight allows only POST', async () => {
    const res = await OPTIONS(req({}));
    expect(res.status).toBe(204);
    expect(res.headers.get('access-control-allow-methods')).toBe('POST, OPTIONS');
  });
});

describe('F8: what each group finds', () => {
  it('shops: by name (contains), bot code (prefix) and phone', async () => {
    expect((await search('put kit')).results.shops.map((s: any) => s.id)).toEqual([BIZ]);
    expect((await search('mamap')).results.shops.map((s: any) => s.id)).toEqual([BIZ]);
    expect((await search('08011112222')).results.shops.map((s: any) => s.id)).toEqual([BIZ]);
  });

  it('customers: profile and guest names by prefix, email by prefix, phone in its stored forms', async () => {
    const byName = (await search('Ada')).results.customers.map((c: any) => c.title);
    expect(byName).toEqual(expect.arrayContaining(['Ada Obi', 'Adaeze Guest']));
    expect((await search('ada@ex')).results.customers.map((c: any) => c.id)).toEqual(['u1']);
    // typed in international form, stored in local form, and vice versa
    expect((await search('+2348099998888')).results.customers.map((c: any) => c.title)).toEqual(['Adaeze Guest']);
    expect((await search('08012345678')).results.customers.map((c: any) => c.id)).toEqual(['u1']);
  });

  it('a full name matches first and last name together', async () => {
    expect((await search('Ada Obi')).results.customers.map((c: any) => c.id)).toEqual(['u1']);
    expect((await search('Ada Nwosu')).results.customers).toEqual([]);
    const read = searchReads().filter(r => r.table === 'profiles' && r.filters.length === 2).at(-1)!;
    expect(read.filters).toEqual([['ilike', 'first_name', 'Ada%'], ['ilike', 'last_name', 'Nwosu%']]);
  });

  it('only customers are returned: an account with no bookings or payments (staff, shop owners) is never found', async () => {
    expect((await search('Adanna')).results.customers).toEqual([]);
    expect((await search('adanna.staff@')).results.customers).toEqual([]);
    expect((await search('+2348077776666')).results.customers).toEqual([]);
    f.role = 'support';
    expect((await search('adanna.staff@')).results.customers).toEqual([]);
    // the same account becomes findable once it has a payment, as on the Customers page
    f.role = 'admin';
    f.tables.payments.push({ ...f.tables.payments[0], id: 'p2', user_id: 'staff1', gateway_reference: 'pi_X' });
    expect((await search('Adanna')).results.customers.map((c: any) => c.id)).toEqual(['staff1']);
  });

  it('a customer with many bookings does not crowd another customer out of the check', async () => {
    f.tables.profiles.push({ id: 'u2', first_name: 'Adamu', last_name: 'Bello', email: 'adamu@example.invalid', phone: null });
    // More rows than one read returns (999), all for u1, before u2's booking.
    f.tables.bookings.push(...Array.from({ length: 1000 }, (_, i) => ({ ...f.tables.bookings[1], id: `many${i}` })));
    f.tables.bookings.push({ ...f.tables.bookings[1], id: 'u2bk', user_id: 'u2' });
    expect((await search('Ada')).results.customers.map((c: any) => c.id)).toEqual(expect.arrayContaining(['u1', 'u2']));
  });

  it('a pending or failed payment does not make an account a customer (as on the Customers page)', async () => {
    for (const status of ['pending', 'failed']) {
      f.tables.payments = [{ ...f.tables.payments[0], id: `p-${status}`, user_id: 'staff1', status }];
      expect((await search('Adanna')).results.customers).toEqual([]);
    }
    f.tables.payments = [{ ...f.tables.payments[0], id: 'p-ok', user_id: 'staff1', status: 'success' }];
    expect((await search('Adanna')).results.customers.map((c: any) => c.id)).toEqual(['staff1']);
  });

  it('accounts that are not customers do not use up result places', async () => {
    // Six newer staff/shop-owner accounts share the prefix; the customer is older.
    f.tables.profiles = [
      ...Array.from({ length: 6 }, (_, i) => ({ id: `owner${i}`, first_name: 'Adeola', last_name: `Owner${i}`, email: `ad.owner${i}@example.invalid`, phone: null, created_at: `2026-11-1${i}T00:00:00Z` })),
      { ...f.tables.profiles[0], created_at: '2026-01-01T00:00:00Z' },
    ];
    expect((await search('ad')).results.customers.map((c: any) => c.id)).toContain('u1');
    expect((await search('Ade')).results.customers).toEqual([]);
    for (const r of searchReads().filter(r => r.table === 'profiles')) expect(r.order).toBe('created_at:desc');
  });

  it('a guest customer is keyed as the Customers page keys them: the canonical phone, used only to open the record', async () => {
    const body = await search('Adaeze');
    const guest = body.results.customers[0];
    expect(guest.id).toBe('2348099998888');
    // what staff see is the last 4 digits only
    expect(guest.title).toBe('Adaeze Guest');
    expect(guest.detail).toBe('guest@example.invalid · •••• 8888');
  });

  it('a guest with no account and no phone is keyed anon-<booking id>, as on the Customers page', async () => {
    f.tables.bookings.push({ id: 'bk9', user_id: null, business_id: BIZ, guest_name: 'Email Only', guest_email: 'emailonly@example.invalid', guest_phone: null, reference_code: 'WA-BK-9', status: 'confirmed', created_at: '2026-11-02T00:00:00Z' });
    expect((await search('emailonly@')).results.customers.map((c: any) => c.id)).toEqual(['anon-bk9']);
  });

  it('never returns a full phone number, only its last 4 digits', async () => {
    const body = JSON.stringify(await search('08012345678'));
    expect(body).not.toContain('8012345678');
    expect(body).toContain('•••• 5678');
  });

  it('bookings & orders: an exact reference comes first, then prefix matches newest first', async () => {
    f.tables.bookings.push(...Array.from({ length: 6 }, (_, i) => ({ ...f.tables.bookings[0], id: `n${i}`, reference_code: `WA-BK-1000${i}`, created_at: `2026-12-0${i + 1}T00:00:00Z` })));
    const records = (await search('WA-BK-1000')).results.records;
    expect(records).toHaveLength(5);
    expect(records[0]).toMatchObject({ id: 'bk2', title: 'WA-BK-1000' });
    expect(records.slice(1).map((r: any) => r.id)).toEqual(['n5', 'n4', 'n3', 'n2']);
    expect(new Set(records.map((r: any) => r.id)).size).toBe(5);
  });

  it('bookings & orders: prefix matches of all kinds are sorted together, newest first', async () => {
    f.tables.bookings = Array.from({ length: 5 }, (_, i) => ({ ...f.tables.bookings[0], id: `jan${i}`, reference_code: `WA-BK-J${i}`, created_at: `2026-01-0${i + 1}T00:00:00Z` }));
    f.tables.reservations = [{ ...f.tables.reservations[0], created_at: '2026-12-01T00:00:00Z' }];
    f.tables.orders = [{ ...f.tables.orders[0], created_at: '2026-12-02T00:00:00Z' }];
    const records = (await search('WA-')).results.records;
    expect(records.map((r: any) => r.id)).toEqual(['or1', 'st1', 'jan4', 'jan3', 'jan2']);
  });

  it('bookings & orders: reference prefix across bookings, stays and orders', async () => {
    const records = (await search('wa-')).results.records;
    expect(records.map((r: any) => r.kind).sort()).toEqual(['booking', 'booking', 'order', 'stay']);
    expect(records.find((r: any) => r.kind === 'booking')).toMatchObject({ id: 'bk1', title: 'WA-BK-9994' });
  });

  it('payments (admin): exact provider reference, or through a matched booking', async () => {
    expect((await search('pi_ABC123')).results.payments.map((p: any) => p.id)).toEqual(['p1']);
    expect((await search('pi_ABC')).results.payments).toEqual([]);           // exact only
    expect((await search('WA-BK-9994')).results.payments.map((p: any) => p.id)).toEqual(['p1']);
  });

  it('returns only fixed fields (no notes, metadata or settings)', async () => {
    const text = JSON.stringify(await search('WA-BK-9994'));
    for (const hidden of ['notes', 'metadata', 'payout_mode', '+447000000000', 'secret']) expect(text).not.toContain(hidden);
    for (const r of f.reads) expect(r.columns).not.toContain('*');
  });
});

describe('helpers', () => {
  it('cleanQuery trims, collapses spaces and enforces 2–64 characters', () => {
    expect(cleanQuery('  Ada   Obi ')).toBe('Ada Obi');
    expect(cleanQuery('a')).toBeNull();
    expect(cleanQuery('x'.repeat(65))).toBeNull();
    expect(cleanQuery('a\u0000b')).toBe('ab');
    expect(cleanQuery('**')).toBeNull();
    expect(cleanQuery('a**b')).toBe('ab');
  });
  it('phoneForms covers international, plain and local forms; ignores short or non-numeric text', () => {
    expect(phoneForms('+234 801 234 5678')).toEqual(expect.arrayContaining(['2348012345678', '+2348012345678', '08012345678']));
    expect(phoneForms('08012345678')).toEqual(expect.arrayContaining(['08012345678', '2348012345678', '+2348012345678', '448012345678']));
    expect(phoneForms('12345')).toBeNull();
    expect(phoneForms('Ada')).toBeNull();
  });
  it('phoneTail shows only the last 4 digits', () => {
    expect(phoneTail('+2348012345678')).toBe('•••• 5678');
    expect(phoneTail('12')).toBeNull();
  });
});

describe('A church (Owner 2026-12-06, "Yes, hide only donations"): support and operations find its normal records, never its gifts', () => {
  const DONOR = /Donor|donor@example|0555|WA-BK-G1|pg1|pg2|pg3/;
  beforeEach(() => {
    f.tables.businesses.push({ id: 'church', name: 'Grace Chapel', category: 'church', country_code: 'GB', status: 'active', bot_code: 'GRACE', phone: null });
    f.tables.services = [{ id: 'svc-tithe', service_type: 'giving' }, { id: 'svc-visit', service_type: 'booking' }];
    f.tables.profiles.push(
      { id: 'u-donor', first_name: 'Donor', last_name: 'Dee', email: 'donor@example.invalid', phone: '+447000000555', role: 'customer' },
      { id: 'u-visitor', first_name: 'Visitor', last_name: 'Vee', email: 'visitor@example.invalid', phone: '+447000000556', role: 'customer' },
    );
    f.tables.bookings.push(
      { id: 'gbk', user_id: 'u-donor', business_id: 'church', service_id: 'svc-tithe', guest_name: 'Donor Guest', guest_email: 'donor.guest@example.invalid', guest_phone: '+447000000555', reference_code: 'WA-BK-G1', status: 'confirmed', notes: null, created_at: '2026-11-05T00:00:00Z' },
      { id: 'vbk', user_id: 'u-visitor', business_id: 'church', service_id: 'svc-visit', guest_name: 'Visitor Guest', guest_email: 'visitor.guest@example.invalid', guest_phone: '+447000000556', reference_code: 'WA-BK-V1', status: 'confirmed', notes: null, created_at: '2026-11-05T00:00:00Z' },
    );
    f.tables.payments.push(
      { id: 'pg1', amount: 50, currency: 'GBP', status: 'success', gateway: 'stripe', business_id: 'church', gateway_reference: 'pi_GIVE1', booking_id: 'gbk', reservation_id: null, order_id: null, campaign_id: null, user_id: 'u-donor' },
      // No shop of its own: found to be a tithe through its booking.
      { id: 'pg2', amount: 20, currency: 'GBP', status: 'success', gateway: 'stripe', business_id: null, gateway_reference: 'pi_GIVE2', booking_id: 'gbk', reservation_id: null, order_id: null, campaign_id: null, user_id: 'u-donor' },
      { id: 'pg3', amount: 30, currency: 'GBP', status: 'success', gateway: 'stripe', business_id: 'church', gateway_reference: 'pi_GIVE3', booking_id: null, reservation_id: null, order_id: null, campaign_id: 'camp-roof', user_id: 'u-donor' },
      { id: 'pv1', amount: 10, currency: 'GBP', status: 'success', gateway: 'stripe', business_id: 'church', gateway_reference: 'pi_VISIT1', booking_id: 'vbk', reservation_id: null, order_id: null, campaign_id: null, user_id: 'u-visitor' },
    );
  });

  for (const role of ['support', 'operations']) it(`${role}: no donor, tithe or gift by name, email, phone, reference or provider reference; the church's normal records are found`, async () => {
    f.role = role;
    for (const q of ['Donor', 'donor', '+447000000555', 'WA-BK-G1', 'pi_GIVE1', 'pi_GIVE2', 'pi_GIVE3']) {
      const body = await search(q);
      expect(JSON.stringify(body.results), q).not.toMatch(DONOR);
    }
    expect((await search('GRACE')).results.shops.map((s: any) => s.id)).toEqual(['church']);
    expect((await search('WA-BK-V1')).results.records.map((r: any) => r.id)).toEqual(['vbk']);
    expect((await search('WA-BK-V1')).results.payments.map((p: any) => p.id)).toEqual(['pv1']);
    expect((await search('pi_VISIT1')).results.payments.map((p: any) => p.id)).toEqual(['pv1']);
    expect((await search('Visitor')).results.customers.map((c: any) => c.id)).toContain('u-visitor');
    expect((await search('WA-BK-9994')).results.payments.map((p: any) => p.id)).toEqual(['p1']);
  });

  it('a donor who is also a customer elsewhere is still found, through that activity only', async () => {
    f.role = 'support';
    f.tables.bookings.push({ id: 'bk-salon', user_id: 'u-donor', business_id: BIZ, guest_name: null, guest_email: null, guest_phone: null, reference_code: 'WA-BK-S1', status: 'confirmed', notes: null, created_at: '2026-11-06T00:00:00Z' });
    expect((await search('Donor')).results.customers.map((c: any) => c.id)).toEqual(['u-donor']);
  });

  it('admin: donors, Giving records and donations are still found', async () => {
    expect((await search('donor')).results.customers.map((c: any) => c.id)).toContain('u-donor');
    expect((await search('WA-BK-G1')).results.records.map((r: any) => r.id)).toEqual(['gbk']);
    expect((await search('pi_GIVE2')).results.payments.map((p: any) => p.id)).toEqual(['pg2']);
  });

  it('a donor guest is left out even when the matches span more than 100 shops (every booking is checked)', async () => {
    f.role = 'support';
    // 7 phone forms x 20 guests, each booking at its own shop: 120 shops come before the donor
    // guest, who is first in the last form. The other guests share two customer keys, so the
    // donor guest would be within the 5 results if its shop were not checked.
    const forms = ['0700000', '234700000', '+234700000', '233700000', '+233700000', '44700000', '+44700000'];
    forms.forEach((form, fi) => {
      for (let i = 0; i < 20; i++) {
        const donor = fi === forms.length - 1 && i === 0;
        const shop = donor ? 'church' : `shop-${fi}-${i}`;
        if (!donor) f.tables.businesses.unshift({ id: shop, name: `Shop ${fi}-${i}`, category: 'salon', country_code: 'GB', status: 'active', bot_code: null, phone: null });
        // The 234/233 forms belong to an existing customer account, so they add no new result.
        const account = fi >= 1 && fi <= 4 ? 'u-donor' : null;
        f.tables.bookings.push({ id: `bk-${fi}-${i}`, user_id: account, business_id: shop, service_id: donor ? 'svc-tithe' : null, guest_name: donor ? 'Donor Far' : `Guest ${fi}`, guest_email: null, guest_phone: donor ? '+447000009999' : `${form}1234`, reference_code: null, status: 'confirmed', notes: null, created_at: `2026-10-${String(28 - i).padStart(2, '0')}T00:00:00Z` });
      }
    });
    const body = await search('0700000');
    expect(body.results.customers.length).toBeGreaterThan(0);
    expect(JSON.stringify(body.results)).not.toMatch(/Donor Far|9999/);
    // Admin, for contrast, gets the donor guest within the same 5 results.
    f.role = 'admin';
    expect(JSON.stringify((await search('0700000')).results.customers)).toMatch(/Donor Far/);
  });

  it('a payment whose shop cannot be found is not a donation, so support finds it', async () => {
    f.tables.payments.push({ id: 'p-orphan', amount: 9, currency: 'GBP', status: 'success', gateway: 'stripe', business_id: null, gateway_reference: 'pi_ORPHAN', booking_id: null, reservation_id: null, order_id: null, campaign_id: null });
    f.role = 'support';
    expect((await search('pi_ORPHAN')).results.payments.map((p: any) => p.id)).toEqual(['p-orphan']);
  });

  it('the one-by-one customer check reads further pages until a non-donation payment turns up', async () => {
    f.role = 'support';
    f.tables.profiles.push({ id: 'u-many', first_name: 'Manny', last_name: 'Giver', email: 'manny@example.invalid', phone: null, role: 'customer' });
    // 1,500 campaign payments, then one ordinary payment at the salon; no bookings.
    for (let i = 0; i < 1500; i++) f.tables.payments.push({ id: `pm-${String(i).padStart(4, '0')}`, amount: 1, currency: 'GBP', status: 'success', gateway: 'stripe', business_id: BIZ, gateway_reference: `pi_M${i}`, booking_id: null, reservation_id: null, order_id: null, campaign_id: 'camp-m', user_id: 'u-many' });
    f.tables.payments.push({ id: 'pm-zzzz', amount: 5, currency: 'GBP', status: 'success', gateway: 'stripe', business_id: BIZ, gateway_reference: 'pi_MSALON', booking_id: null, reservation_id: null, order_id: null, campaign_id: null, user_id: 'u-many' });
    expect((await search('Manny')).results.customers.map((c: any) => c.id)).toEqual(['u-many']);
  });

  it('the one-by-one customer check looks past Giving rows when the first read comes back full', async () => {
    f.role = 'support';
    // "Zed One" fills the first read with 999 tithes; "Zed Two" gave once, then booked a salon.
    f.tables.profiles.push(
      { id: 'u-zed1', first_name: 'Zed', last_name: 'One', email: 'zed1@example.invalid', phone: null, role: 'customer' },
      { id: 'u-zed2', first_name: 'Zed', last_name: 'Two', email: 'zed2@example.invalid', phone: null, role: 'customer' },
    );
    for (let i = 0; i < 999; i++) f.tables.bookings.unshift({ id: `z1-${i}`, user_id: 'u-zed1', business_id: 'church', service_id: 'svc-tithe', guest_name: null, guest_email: null, guest_phone: null, reference_code: null, status: 'confirmed', notes: null, created_at: '2026-09-01T00:00:00Z' });
    f.tables.bookings.push(
      { id: 'z2-give', user_id: 'u-zed2', business_id: 'church', service_id: 'svc-tithe', guest_name: null, guest_email: null, guest_phone: null, reference_code: null, status: 'confirmed', notes: null, created_at: '2026-09-02T00:00:00Z' },
      { id: 'z2-salon', user_id: 'u-zed2', business_id: BIZ, guest_name: null, guest_email: null, guest_phone: null, reference_code: null, status: 'confirmed', notes: null, created_at: '2026-09-03T00:00:00Z' },
    );
    expect((await search('Zed')).results.customers.map((c: any) => c.id)).toEqual(['u-zed2']);
  });

  it('finance: donations are still found', async () => {
    f.role = 'finance';
    expect((await search('pi_GIVE1')).results.payments.map((p: any) => p.id)).toEqual(['pg1']);
    expect((await search('donor')).results.payments.map((p: any) => p.id).sort()).toEqual(['pg1', 'pg2', 'pg3']);
  });
});

describe('Finance finds stay guests (Codex P2 on #1271)', () => {
  beforeEach(() => {
    f.role = 'finance';
    // The stay keeps the email given for it, not the account's.
    f.tables.reservations.push({ id: 'st2', business_id: BIZ, reference_code: 'WA-RS-2', status: 'confirmed', user_id: 'u1', guest_name: 'Tola Stay', guest_email: 'tola.stay@example.invalid', guest_phone: '+447000000666' });
    f.tables.payments.push({ id: 'p-stay2', amount: 80, currency: 'GBP', status: 'success', gateway: 'stripe', business_id: BIZ, gateway_reference: 'pi_STAY2', booking_id: null, reservation_id: 'st2', order_id: null });
  });

  it('by the stay guest email and name', async () => {
    expect((await search('tola.stay')).results.payments.map((p: any) => p.id)).toEqual(['p-stay2']);
    expect((await search('Tola')).results.payments.map((p: any) => p.id)).toEqual(['p-stay2']);
  });

  it('never by the stay guest phone', async () => {
    expect((await search('+447000000666')).results.payments).toEqual([]);
    expect(searchReads().filter(r => r.table === 'reservations').flatMap(r => r.filters.map(x => x[1]))).not.toContain('guest_phone');
  });
});

describe('Donations at an ordinary shop are not found by support and operations (Owner 2026-12-06)', () => {
  beforeEach(() => {
    f.tables.services = [{ id: 'svc-give', service_type: 'giving' }];
    f.tables.profiles.push({ id: 'u-tither', first_name: 'Tither', last_name: 'Tee', email: 'tither@example.invalid', phone: '+447000000777', role: 'customer' });
    f.tables.bookings.push({ id: 'bk-tithe', user_id: 'u-tither', business_id: BIZ, service_id: 'svc-give', guest_name: 'Tither Guest', guest_email: 'tither.guest@example.invalid', guest_phone: '+447000000778', reference_code: 'WA-BK-T1', status: 'confirmed', notes: null, created_at: '2026-11-07T00:00:00Z' });
    f.tables.payments.push(
      { id: 'p-tithe', amount: 20, currency: 'GBP', status: 'success', gateway: 'stripe', business_id: BIZ, gateway_reference: 'pi_TITHE', booking_id: 'bk-tithe', reservation_id: null, order_id: null, campaign_id: null, user_id: 'u-tither' },
      { id: 'p-camp', amount: 15, currency: 'GBP', status: 'success', gateway: 'stripe', business_id: BIZ, gateway_reference: 'pi_CAMP', booking_id: null, reservation_id: null, order_id: null, campaign_id: 'camp-1', user_id: 'u-tither' },
    );
  });

  for (const role of ['support', 'operations']) it(`${role}: no giving booking, tither or campaign payment; the shop's other records stay`, async () => {
    f.role = role;
    for (const q of ['Tither', 'tither', '+447000000777', '+447000000778', 'WA-BK-T1', 'pi_TITHE', 'pi_CAMP']) {
      expect(JSON.stringify((await search(q)).results), q).not.toMatch(/Tither|tither|0777|0778|WA-BK-T1|p-tithe|p-camp/);
    }
    expect((await search('WA-BK-9994')).results.payments.map((p: any) => p.id)).toEqual(['p1']);
  });

  it('admin and finance still find them', async () => {
    expect((await search('WA-BK-T1')).results.records.map((r: any) => r.id)).toEqual(['bk-tithe']);
    expect((await search('pi_CAMP')).results.payments.map((p: any) => p.id)).toEqual(['p-camp']);
    f.role = 'finance';
    expect((await search('pi_TITHE')).results.payments.map((p: any) => p.id)).toEqual(['p-tithe']);
  });
});
