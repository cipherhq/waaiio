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
  reads: [] as Array<{ table: string; columns: string; filters: Array<[string, string, unknown]> }>,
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
  const rec = { table, columns: '', filters: [] as Array<[string, string, unknown]> };
  f.reads.push(rec);
  const q: any = { max: Infinity };
  q.select = (c: string) => { rec.columns = c; return q; };
  for (const op of ['eq', 'in', 'like', 'ilike']) q[op] = (k: string, v: unknown) => { rec.filters.push([op, k, v]); return q; };
  q.or = () => { throw new Error('search must not build .or() strings'); };
  q.limit = (n: number) => { q.max = n; return q; };
  for (const w of ['insert', 'update', 'upsert', 'delete', 'rpc']) q[w] = () => { throw new Error(`write ${w}`); };
  q.then = (resolve: any) => {
    const rows = (f.tables[table] || []).filter((r: any) => rec.filters.every(([op, k, v]) =>
      op === 'eq' ? r[k] === v : op === 'in' ? (v as unknown[]).includes(r[k]) : likeMatch(r[k], v as string, op === 'ilike')));
    const picked = rows.slice(0, q.max).map((r: any) => Object.fromEntries(rec.columns.split(',').map(c => [c, r[c]])));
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
    profiles: [{ id: 'u1', first_name: 'Ada', last_name: 'Obi', email: 'ada@example.invalid', phone: '+2348012345678', role: 'customer' }],
    bookings: [
      { id: 'bk1', user_id: null, business_id: BIZ, guest_name: 'Adaeze Guest', guest_email: 'guest@example.invalid', guest_phone: '08099998888', reference_code: 'WA-BK-9994', status: 'confirmed', notes: 'secret' },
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

  for (const role of ['support', 'operations']) it(`${role} gets customers and bookings & orders only — no shops, no payments read`, async () => {
    f.role = role;
    const body = await search('WA-BK');
    expect(body.groups).toEqual(['customers', 'records']);
    expect(Object.keys(body.results)).toEqual(['customers', 'records']);
    expect(tablesRead().has('payments')).toBe(false);
    // businesses is read only for shop names/countries by id, never searched by name or phone
    for (const r of f.reads.filter(r => r.table === 'businesses')) expect(r.filters.map(([op]) => op)).toEqual(['in']);
  });

  it('support cannot get payments by asking for them directly', async () => {
    f.role = 'support';
    const body = await (await POST(req({ q: 'pi_ABC123', groups: ['payments'] }))).json();
    expect(body.results.payments).toBeUndefined();
    expect(tablesRead().has('payments')).toBe(false);
  });

  it('finance has no search groups yet (Payments opens to finance in step 6) and reads nothing', async () => {
    f.role = 'finance';
    const body = await search('pi_ABC123');
    expect(body).toEqual({ groups: [], results: {} });
    expect(searchReads()).toHaveLength(0);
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
    expect(SEARCH_GROUPS_BY_ROLE).toEqual({ admin: ['shops', 'customers', 'records', 'payments'], support: ['customers', 'records'], operations: ['customers', 'records'], finance: [] });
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

  it('never builds .or() filters (the mock throws if it does) and never writes', async () => {
    await expect(search('Ada Obi')).resolves.toBeTruthy();
    const src = readFileSync('app/api/admin/search/route.ts', 'utf8');
    for (const banned of ['.or(', '.insert(', '.update(', '.upsert(', '.delete(', '.rpc(', "select('*')"]) expect(src).not.toContain(banned);
  });

  it('caps every group at 5 results', async () => {
    f.tables.bookings = Array.from({ length: 9 }, (_, i) => ({ ...f.tables.bookings[0], id: `bk${i}`, reference_code: `WA-BK-${i}` }));
    const body = await search('WA-BK');
    expect(body.results.records).toHaveLength(5);
    for (const r of f.reads) expect(Number.isFinite(r.filters.length)).toBe(true);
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

  it('a guest customer is keyed as the Customers page keys them (canonical phone)', async () => {
    const guest = (await search('Adaeze')).results.customers[0];
    expect(guest.id).toBe('2348099998888');
  });

  it('never returns a full phone number, only its last 4 digits', async () => {
    const body = JSON.stringify(await search('08012345678'));
    expect(body).not.toContain('8012345678');
    expect(body).toContain('•••• 5678');
  });

  it('bookings & orders: reference prefix across bookings, stays and orders', async () => {
    const records = (await search('wa-')).results.records;
    expect(records.map((r: any) => r.kind).sort()).toEqual(['booking', 'order', 'stay']);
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
