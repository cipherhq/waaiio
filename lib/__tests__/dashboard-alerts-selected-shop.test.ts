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
 *  - the cached GET response is keyed on the cookie it varies by (Vary: Cookie)
 *  - a failed shop lookup is logged, not silently read as "this owner has no shop"
 *  - a failed shop lookup answers 503 could_not_check on both GET and PATCH, and
 *    the other three outcomes answer exactly what they answered before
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
/** Set to make the owner's own shop lookup fail, as a transient database error would. */
let businessesError: { message: string } | null = null;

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
        return builder(table, {
          data: businessesError ? null : ownedShops.map(id => ({ id })),
          error: businessesError,
        });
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

/** The mocked logger, so a swallowed failure can be shown to be reported. */
const loggerMock = async () => (await import('@/lib/logger')).logger;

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
  beforeEach(async () => {
    calls = [];
    updateError = null;
    businessesError = null;
    ownedShops = [SHOP_A, SHOP_B];
    mockGetUser.mockResolvedValue({ data: { user: { id: OWNER_ID } } });
    vi.mocked((await import('@/lib/logger')).logger.error).mockClear();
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

  it('the cached GET response is keyed on the cookie that decides which shop it is', async () => {
    const { GET } = await ROUTE();
    const res = await GET(getRequest({ cookie: SHOP_B }));

    // The body depends on waaiio_business_id while the URL does not, so without
    // this the private cache can serve the previous shop's alerts after a switch.
    expect(res.headers.get('Cache-Control')).toBe('private, max-age=30, stale-while-revalidate=60');
    expect(res.headers.get('Vary')).toBe('Cookie');
  });

  it('a failed shop lookup is logged, not read as "this owner has no shop"', async () => {
    businessesError = { message: 'connection terminated unexpectedly' };
    const { GET } = await ROUTE();
    const logger = await loggerMock();

    const res = await GET(getRequest({ cookie: SHOP_B }));

    expect(res.status).toBe(503);
    expect(calls.some(c => c.table === 'alerts')).toBe(false);
    expect(logger.error).toHaveBeenCalledWith(
      '[ALERTS] business lookup error:',
      businessesError,
    );
  });

  describe('a failed shop lookup is its own outcome, not an empty list', () => {
    beforeEach(() => {
      businessesError = { message: 'connection terminated unexpectedly' };
    });

    it('GET answers 503 could_not_check and reads no alerts', async () => {
      const { GET } = await ROUTE();
      const res = await GET(getRequest({ cookie: SHOP_B }));

      expect(res.status).toBe(503);
      expect(await res.json()).toEqual({ error: 'could_not_check' });
      expect(calls.some(c => c.table === 'alerts')).toBe(false);
    });

    it('PATCH answers 503 could_not_check, not a false "no business found", and writes nothing', async () => {
      const { PATCH } = await ROUTE();
      const res = await PATCH(patchRequest({ alertIds: ['alert-1'] }, SHOP_B));

      expect(res.status).toBe(503);
      expect(await res.json()).toEqual({ error: 'could_not_check' });
      expect(calls.some(c => c.table === 'alerts')).toBe(false);
    });

    it('is never mistaken for the owner having no shop', async () => {
      const { GET } = await ROUTE();
      const failed = await GET(getRequest());
      const failedBody = await failed.json();

      businessesError = null;
      ownedShops = [];
      const empty = await GET(getRequest());
      const emptyBody = await empty.json();

      // The whole point: these two must not look the same to a client.
      expect(failed.status).not.toBe(empty.status);
      expect(failedBody).not.toEqual(emptyBody);
    });
  });

  // The banner now renders on a failed check, and it is the loudest surface in
  // the product, so the ordinary outcomes must keep answering exactly what they
  // answered before — nothing else may reach that 503 branch.
  describe('the other three outcomes are unchanged', () => {
    it('no shop at all: GET 200 { alerts: [] }, PATCH 403 No business found', async () => {
      ownedShops = [];
      const { GET, PATCH } = await ROUTE();

      const getRes = await GET(getRequest());
      expect(getRes.status).toBe(200);
      expect(await getRes.json()).toEqual({ alerts: [] });

      const patchRes = await PATCH(patchRequest({ alertIds: ['alert-1'] }));
      expect(patchRes.status).toBe(403);
      expect(await patchRes.json()).toEqual({ error: 'No business found' });
    });

    it("another owner's business id: 403 Business not found or access denied on both", async () => {
      const { GET, PATCH } = await ROUTE();

      const getRes = await GET(getRequest({ query: `page=1&business_id=${OTHER_OWNERS_SHOP}` }));
      expect(getRes.status).toBe(403);
      expect(await getRes.json()).toEqual({ error: 'Business not found or access denied' });

      const patchRes = await PATCH(patchRequest({ alertIds: ['a'], businessId: OTHER_OWNERS_SHOP }));
      expect(patchRes.status).toBe(403);
      expect(await patchRes.json()).toEqual({ error: 'Business not found or access denied' });
    });

    it('a shop the owner has: 200 with the alert list, PATCH 200 success', async () => {
      const { GET, PATCH } = await ROUTE();

      const getRes = await GET(getRequest({ cookie: SHOP_B }));
      expect(getRes.status).toBe(200);
      expect(await getRes.json()).toEqual({ alerts: [], total: 0 });

      const patchRes = await PATCH(patchRequest({ alertIds: ['alert-1'] }, SHOP_B));
      expect(patchRes.status).toBe(200);
      expect(await patchRes.json()).toEqual({ success: true });
    });
  });

  it('an unauthenticated request is refused before any shop lookup', async () => {
    mockGetUser.mockResolvedValue({ data: { user: null } });
    const { GET } = await ROUTE();
    const res = await GET(getRequest());

    expect(res.status).toBe(401);
    expect(calls).toHaveLength(0);
  });
});
