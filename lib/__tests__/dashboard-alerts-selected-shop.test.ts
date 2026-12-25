/**
 * Dashboard alerts route: the owner's selected shop
 *
 * app/api/dashboard/alerts/route.ts used to resolve the owner to one business
 * with `.limit(1)` and no ordering and no business id, so an owner with several
 * shops saw — and marked read — whichever shop the database returned first.
 *
 * Verifies, for GET (read) and PATCH (mark as read):
 *  - the shop selected in the switcher cookie is the one served (expected-allow)
 *  - an explicit business_id the owner owns is honoured (expected-allow)
 *  - another owner's business id is refused with 403, and nothing is read or
 *    written for it (expected-deny)
 *  - a single-shop owner is served that shop, cookie or not (unchanged)
 *  - the owner's shops are always filtered on owner_id, never on a raw id
 */
import { describe, it, expect, vi, beforeEach } from 'vitest';
import { NextRequest } from 'next/server';

const OWNER_ID = 'owner-001';
const SHOP_A = 'biz-a-newest';
const SHOP_B = 'biz-b-older';
const OTHER_OWNERS_SHOP = 'biz-of-another-owner';

/** Every filter the route applied, per table. */
type Call = { table: string; op: string; args: unknown[] };
let calls: Call[] = [];
/** The owner's own shops, newest first, as the owner_id-filtered query returns them. */
let ownedShops: string[] = [];
let updateError: { message: string } | null = null;

function record(table: string, op: string, args: unknown[]) {
  calls.push({ table, op, args });
}

/** A chainable stand-in for the PostgREST builder, resolving to `result`. */
function builder(table: string, result: unknown): any {
  const chain: any = {
    then: (resolve: (v: unknown) => unknown) => Promise.resolve(result).then(resolve),
  };
  for (const op of ['select', 'eq', 'in', 'gte', 'order', 'range', 'limit', 'maybeSingle', 'update']) {
    chain[op] = (...args: unknown[]) => {
      record(table, op, args);
      if (op === 'maybeSingle' || op === 'range') return Promise.resolve(result);
      return chain;
    };
  }
  return chain;
}

const mockGetUser = vi.fn();

vi.mock('@/lib/supabase/server', () => ({
  createClient: vi.fn(async () => ({
    auth: { getUser: () => mockGetUser() },
    from: (table: string) => {
      if (table === 'businesses') {
        return builder(table, { data: ownedShops.map(id => ({ id })), error: null });
      }
      if (table === 'alerts') {
        return builder(table, { data: [], count: 0, error: updateError });
      }
      throw new Error(`unexpected table ${table}`);
    },
  })),
}));

vi.mock('@/lib/logger', () => ({
  logger: { error: vi.fn(), warn: vi.fn(), info: vi.fn() },
}));

const ROUTE = () => import('@/app/api/dashboard/alerts/route');

function getRequest(opts: { query?: string; cookie?: string | null } = {}) {
  const req = new NextRequest(`https://waaiio.com/api/dashboard/alerts?${opts.query ?? 'page=1'}`);
  if (opts.cookie) req.cookies.set('waaiio_business_id', opts.cookie);
  return req;
}

function patchRequest(body: Record<string, unknown>, cookie?: string | null) {
  const req = new NextRequest('https://waaiio.com/api/dashboard/alerts', {
    method: 'PATCH',
    body: JSON.stringify(body),
    headers: { 'content-type': 'application/json' },
  });
  if (cookie) req.cookies.set('waaiio_business_id', cookie);
  return req;
}

/** business_id values the route sent to the alerts table. */
function alertsBusinessFilters(): string[] {
  return calls
    .filter(c => c.table === 'alerts' && c.op === 'eq' && c.args[0] === 'business_id')
    .map(c => String(c.args[1]));
}

describe('dashboard alerts — the owner\'s selected shop', () => {
  beforeEach(() => {
    calls = [];
    updateError = null;
    ownedShops = [SHOP_A, SHOP_B];
    mockGetUser.mockResolvedValue({ data: { user: { id: OWNER_ID } } });
  });

  it('GET serves the shop selected in the switcher, not the first one the database returns', async () => {
    const { GET } = await ROUTE();
    const res = await GET(getRequest({ cookie: SHOP_B }));

    expect(res.status).toBe(200);
    expect(alertsBusinessFilters()).toEqual([SHOP_B]);
  });

  it('PATCH marks read only in the selected shop', async () => {
    const { PATCH } = await ROUTE();
    const res = await PATCH(patchRequest({ alertIds: ['alert-1'] }, SHOP_B));

    expect(res.status).toBe(200);
    expect(calls.some(c => c.table === 'alerts' && c.op === 'update')).toBe(true);
    expect(alertsBusinessFilters()).toEqual([SHOP_B]);
  });

  it('GET honours an explicit business_id the owner owns', async () => {
    const { GET } = await ROUTE();
    const res = await GET(getRequest({ query: `page=1&business_id=${SHOP_B}`, cookie: SHOP_A }));

    expect(res.status).toBe(200);
    expect(alertsBusinessFilters()).toEqual([SHOP_B]);
  });

  it('GET refuses another owner\'s business id and reads no alerts for it', async () => {
    const { GET } = await ROUTE();
    const res = await GET(getRequest({ query: `page=1&business_id=${OTHER_OWNERS_SHOP}` }));

    expect(res.status).toBe(403);
    expect(calls.some(c => c.table === 'alerts')).toBe(false);
  });

  it('PATCH refuses another owner\'s business id and writes nothing', async () => {
    const { PATCH } = await ROUTE();
    const res = await PATCH(patchRequest({ alertIds: ['alert-1'], businessId: OTHER_OWNERS_SHOP }));

    expect(res.status).toBe(403);
    expect(calls.some(c => c.table === 'alerts')).toBe(false);
  });

  it('a stale cookie for a shop the owner no longer has falls back to their newest shop', async () => {
    const { GET } = await ROUTE();
    const res = await GET(getRequest({ cookie: 'biz-sold-last-year' }));

    expect(res.status).toBe(200);
    expect(alertsBusinessFilters()).toEqual([SHOP_A]);
  });

  it('a single-shop owner is served that shop, with no cookie (unchanged behaviour)', async () => {
    ownedShops = [SHOP_A];
    const { GET } = await ROUTE();
    const res = await GET(getRequest());

    expect(res.status).toBe(200);
    expect(alertsBusinessFilters()).toEqual([SHOP_A]);
  });

  it('an owner with no active or pending shop gets an empty list, and 403 on mark-as-read', async () => {
    ownedShops = [];
    const { GET, PATCH } = await ROUTE();

    const getRes = await GET(getRequest());
    expect(getRes.status).toBe(200);
    expect(await getRes.json()).toEqual({ alerts: [] });

    const patchRes = await PATCH(patchRequest({ alertIds: ['alert-1'] }));
    expect(patchRes.status).toBe(403);
    expect(calls.some(c => c.table === 'alerts')).toBe(false);
  });

  it('the owner\'s shops are looked up by owner_id and status, never by a raw id', async () => {
    const { GET } = await ROUTE();
    await GET(getRequest({ query: `page=1&business_id=${SHOP_B}`, cookie: SHOP_A }));

    const bizCalls = calls.filter(c => c.table === 'businesses');
    expect(bizCalls.some(c => c.op === 'eq' && c.args[0] === 'owner_id' && c.args[1] === OWNER_ID)).toBe(true);
    expect(bizCalls.some(c => c.op === 'in' && c.args[0] === 'status')).toBe(true);
    // No filter on the businesses table carries a caller-supplied id.
    expect(bizCalls.some(c => c.args.includes(SHOP_B))).toBe(false);
  });

  it('an unauthenticated request is refused before any shop lookup', async () => {
    mockGetUser.mockResolvedValue({ data: { user: null } });
    const { GET } = await ROUTE();
    const res = await GET(getRequest());

    expect(res.status).toBe(401);
    expect(calls).toHaveLength(0);
  });
});
