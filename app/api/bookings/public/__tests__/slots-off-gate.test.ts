/**
 * #1557 F6: the public booking slots endpoint refuses (403) before any slot logic when the
 * merchant has turned the web storefront off, and still serves a booking-only merchant whose
 * switch is on. The gate uses the decoupled web_shop_enabled predicate (not the ordering rule),
 * so scheduling-only merchants are not caught. The three booking routes share one gate helper
 * (webBookingDisabled), exercised directly in lib/shop/__tests__/web-shop-off.test.ts; this proves
 * the slots route is wired to it and fires it ahead of the slot query.
 */
import { describe, it, expect, vi, beforeEach } from 'vitest';

const biz = vi.hoisted(() => ({ row: null as Record<string, unknown> | null }));

vi.mock('@/lib/rate-limit', () => ({
  rateLimitResponseAsync: async () => null,
  getRateLimitKey: () => 'test-key',
}));

vi.mock('@/lib/supabase/service', () => {
  const single: Record<string, unknown> = {
    businesses: null, // set per test via biz.row
    services: { duration_minutes: 30, buffer_minutes: 0, max_capacity: 1, metadata: {}, requires_staff: false, staff_ids: [], is_class: false },
  };
  const list: Record<string, unknown[]> = { bookings: [] };
  const builder = (table: string) => {
    const b: Record<string, unknown> = {};
    for (const m of ['select', 'eq', 'in', 'order', 'limit']) b[m] = () => b;
    (b as { single: () => Promise<unknown> }).single = async () =>
      ({ data: table === 'businesses' ? biz.row : single[table] ?? null, error: null });
    (b as { then: (r: (v: unknown) => unknown) => Promise<unknown> }).then = (resolve) =>
      Promise.resolve({ data: list[table] ?? [], error: null }).then(resolve);
    return b;
  };
  return {
    createServiceClient: () => ({ from: (t: string) => builder(t), rpc: async () => ({ data: [], error: null }) }),
  };
});

import { GET } from '../slots/route';

const DAYS_OPEN = Object.fromEntries(
  ['sunday', 'monday', 'tuesday', 'wednesday', 'thursday', 'friday', 'saturday'].map(d => [d, { open: '08:00', close: '22:00' }]),
);

function req() {
  return { nextUrl: new URL('http://localhost/api/bookings/public/slots?businessId=biz-1&serviceId=svc-1&date=2999-01-05') } as never;
}

beforeEach(() => { biz.row = null; });

describe('#1557 F6: slots route storefront-off gate', () => {
  it('returns 403 when the storefront switch is off, before the slot query', async () => {
    biz.row = { operating_hours: DAYS_OPEN, metadata: { web_shop_enabled: false }, status: 'active', messaging_suspended: false };
    const res = await GET(req());
    expect(res.status).toBe(403);
    expect((await res.json()).error).toMatch(/turned off/i);
  });

  it('does NOT 403 a booking-only merchant with the switch unset (regression: scheduling-only still books)', async () => {
    biz.row = { operating_hours: DAYS_OPEN, metadata: {}, status: 'active', messaging_suspended: false };
    const res = await GET(req());
    expect(res.status).not.toBe(403);
  });
});
