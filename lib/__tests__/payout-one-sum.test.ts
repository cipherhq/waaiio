/**
 * AT-07, handler side (refund fix PR 4): the one-sum helpers every payout
 * route uses. Figures and payouts come only from the database functions
 * (svc_payout_figures, svc_create_payout); a refusal is returned with its
 * reason, never guessed; the minimum is read so that a saved 0 means none
 * (the old `|| 5000` made it 5,000); the next payout's dates start where the
 * last payout that was not stopped ended, or at the oldest held sale (F23).
 * The database side is proven on real PostgreSQL in payout-one-sum.pg.test.ts.
 */
import { describe, expect, it, vi } from 'vitest';

vi.mock('@/lib/constants', async (orig) => ({
  ...(await orig() as object),
  getCurrencyCode: (cc: string) => {
    const map: Record<string, string> = { NG: 'NGN', US: 'USD', GB: 'GBP', CA: 'CAD', GH: 'GHS' };
    if (!map[cc]) throw new Error('unknown country');
    return map[cc];
  },
}));

const order = vi.hoisted(() => [] as string[]);
vi.mock('@/lib/countries', () => ({ loadCountries: vi.fn(async () => { order.push('loadCountries'); }) }));
vi.mock('@/lib/platformSettings', () => ({ loadPlatformSettings: vi.fn(async () => ({ payout_cooling_period_days: 7, fraud_velocity_threshold: 50, minimum_payout: {} })) }));
vi.mock('@sentry/nextjs', () => ({ captureException: vi.fn(), captureMessage: vi.fn() }));

import { QUIET_REASONS, createPayoutFromSum, figuresRefused, minimumPayout, nextCoveredRange, payoutFigures } from '@/lib/payouts/one-sum';
import { rebuildStoppedPayouts } from '@/lib/payouts/rebuild';

/** A minimal Supabase stand-in that records the calls it gets. */
function fakeService(o: { rpc?: (name: string, args: Record<string, unknown>) => { data?: unknown; error?: { message: string } | null }; rows?: unknown[]; maybeSingleError?: boolean } = {}) {
  const calls: { kind: string; name: string; args: unknown }[] = [];
  const builder = (table: string) => {
    const filters: unknown[] = [];
    const b = {
      select: (cols: string) => { filters.push(['select', cols]); return b; },
      eq: (c: string, v: unknown) => { filters.push(['eq', c, v]); return b; },
      is: (c: string, v: unknown) => { filters.push(['is', c, v]); return b; },
      not: (c: string, op: string, v: unknown) => { filters.push(['not', c, op, v]); return b; },
      order: (c: string, opts: unknown) => { filters.push(['order', c, opts]); return b; },
      limit: (n: number) => { filters.push(['limit', n]); return b; },
      single: async () => { calls.push({ kind: 'from', name: table, args: filters }); return { data: (o.rows ?? [])[0] ?? null, error: null }; },
      maybeSingle: async () => { calls.push({ kind: 'from', name: table, args: filters }); return o.maybeSingleError ? { data: null, error: { message: 'connection reset' } } : { data: null, error: null }; },
      gte: (c: string, v: unknown) => { filters.push(['gte', c, v]); return b; },
      lt: (c: string, v: unknown) => { filters.push(['lt', c, v]); return b; },
      then: (resolve: (v: unknown) => void) => {
        calls.push({ kind: 'from', name: table, args: filters });
        // Honour the covered_to null / not-null split the way PostgREST would.
        let rows = (o.rows ?? []) as { covered_to?: unknown }[];
        if (filters.some(f => JSON.stringify(f) === JSON.stringify(['is', 'covered_to', null]))) rows = rows.filter(r => r.covered_to == null);
        if (filters.some(f => JSON.stringify(f) === JSON.stringify(['not', 'covered_to', 'is', null]))) rows = rows.filter(r => r.covered_to != null);
        resolve({ data: rows, error: null });
      },
    };
    return b;
  };
  return {
    calls,
    service: {
      rpc: async (name: string, args: Record<string, unknown>) => { calls.push({ kind: 'rpc', name, args }); return o.rpc ? o.rpc(name, args) : { data: null, error: null }; },
      from: builder,
    } as never,
  };
}

describe('minimum payout (a saved 0 is no minimum)', () => {
  it('home currency: the saved value, 0 included; missing or invalid: the default table, then 5,000', () => {
    expect(minimumPayout({ NG: 0 }, 'NG', 'NGN')).toBe(0);
    expect(minimumPayout({ US: 30 }, 'US', 'USD')).toBe(30);
    expect(minimumPayout({}, 'GB', 'GBP')).toBe(20);
    expect(minimumPayout({ CA: -1 }, 'CA', 'CAD')).toBe(25);
    expect(minimumPayout(undefined, null, 'NGN')).toBe(5000);
  });
  it('another currency, or an unknown country: no minimum here (held for currency review instead)', () => {
    expect(minimumPayout({ NG: 5000 }, 'NG', 'USD')).toBe(0);
    expect(minimumPayout({ NG: 5000 }, 'ZZ', 'NGN')).toBe(0);
  });
});

describe('figures and creation come only from the database', () => {
  it('payoutFigures calls svc_payout_figures and returns numbers, or the refusal as it is', async () => {
    const ok = fakeService({ rpc: () => ({ data: { owed_now: '95400.00', debt_view: '95400.00' }, error: null }) });
    expect(await payoutFigures(ok.service, 'b', 'NGN')).toEqual({ owed_now: 95400, debt_view: 95400 });
    expect(ok.calls).toEqual([{ kind: 'rpc', name: 'svc_payout_figures', args: { p_business_id: 'b', p_currency: 'NGN', p_payout_id: null } }]);
    const refused = fakeService({ rpc: () => ({ data: { refused: 'old_records' }, error: null }) });
    const r = await payoutFigures(refused.service, 'b', 'NGN', 'p');
    expect(figuresRefused(r)).toBe(true);
    expect(r).toEqual({ refused: 'old_records' });
    const broken = fakeService({ rpc: () => ({ data: null, error: { message: 'boom' } }) });
    await expect(payoutFigures(broken.service, 'b', 'NGN')).rejects.toThrow(/payout_figures_failed: boom/);
  });

  it('createPayoutFromSum sends the dates, status, flags and minimum, never an amount; a refusal comes back with its reason', async () => {
    const input = { businessId: 'b', currency: 'NGN', periodStart: '2026-11-02', periodEnd: '2026-11-08', coveredFrom: '2026-11-01T23:00:00.000Z',
      coveredTo: '2026-11-08T23:00:00.000Z', status: 'pending' as const, flags: [], payoutAccountId: 'acc', autoGenerated: false, minimumAmount: 5000 };
    const ok = fakeService({ rpc: () => ({ data: { payout_id: 'p1', status: 'held', hold_reason: 'first_payout_new_sum', net_amount: '95400', gross_amount: '100000', platform_fee: '3000', gateway_fee: '1600' }, error: null }) });
    expect(await createPayoutFromSum(ok.service, input)).toEqual({ ok: true, payout: { payout_id: 'p1', status: 'held', hold_reason: 'first_payout_new_sum', net_amount: 95400, gross_amount: 100000, platform_fee: 3000, gateway_fee: 1600 } });
    const sent = (ok.calls[0].args as { p: Record<string, unknown> }).p;
    expect(sent).toEqual({ business_id: 'b', currency: 'NGN', period_start: '2026-11-02', period_end: '2026-11-08', covered_from: input.coveredFrom,
      covered_to: input.coveredTo, status: 'pending', flags: [], payout_account_id: 'acc', auto_generated: false, minimum_amount: 5000 });
    expect(sent).not.toHaveProperty('net_amount');
    for (const reason of ['below_minimum', 'refund_unfinished', 'week_exists', 'old_records']) {
      const refused = fakeService({ rpc: () => ({ data: null, error: { message: `payout_create_refused: ${reason}` } }) });
      expect(await createPayoutFromSum(refused.service, input)).toEqual({ ok: false, reason });
    }
    const broken = fakeService({ rpc: () => ({ data: null, error: { message: 'connection reset' } }) });
    await expect(createPayoutFromSum(broken.service, input)).rejects.toThrow(/create_payout_failed/);
  });
});

describe('the next payout\'s dates (F23)', () => {
  const period = { periodStart: '2026-11-16', periodEnd: '2026-11-22', queryStart: '2026-11-15T23:00:00.000Z', queryEnd: '2026-11-22T23:00:00.000Z' };
  it('with no earlier payout: from local Monday 00:00 of the oldest held sale\'s week (contract reading 3)', async () => {
    const f = fakeService({ rows: [] });
    expect(await nextCoveredRange(f.service, 'b', 'NGN', period, 'Africa/Lagos', '2026-11-03T10:00:00.000Z'))
      .toEqual({ ok: true, periodStart: '2026-11-02', periodEnd: '2026-11-22', coveredFrom: '2026-11-01T23:00:00.000Z', coveredTo: '2026-11-22T23:00:00.000Z' });
    // Stopped payouts are left out of the read (they do not count as covered).
    expect(f.calls[0].args).toEqual(expect.arrayContaining([['is', 'stopped_by_refund_id', null], ['is', 'stopped_by_outside_event_id', null], ['eq', 'currency', 'NGN']]));
    // Two single-row reads (newest covered_to; newest period_end of older rows), so the API row cap never cuts history.
    expect(f.calls).toHaveLength(2);
    expect(f.calls[0].args).toEqual(expect.arrayContaining([['not', 'covered_to', 'is', null], ['order', 'covered_to', { ascending: false }], ['limit', 1]]));
    expect(f.calls[1].args).toEqual(expect.arrayContaining([['is', 'covered_to', null], ['order', 'period_end', { ascending: false }], ['limit', 1]]));
  });
  it('after a payout: from where the latest one ended (an older row without a range uses its period end)', async () => {
    const f = fakeService({ rows: [{ covered_to: '2026-11-08T23:00:00.000Z', period_end: '2026-11-08' }, { covered_to: null, period_end: '2026-11-15' }] });
    expect(await nextCoveredRange(f.service, 'b', 'NGN', period, 'Africa/Lagos', '2026-11-03T10:00:00.000Z'))
      .toMatchObject({ ok: true, coveredFrom: '2026-11-16T00:00:00.000Z' });
  });
  it('nothing new: already covered to the end of the week, or no held sale', async () => {
    const covered = fakeService({ rows: [{ covered_to: '2026-11-22T23:00:00.000Z', period_end: '2026-11-22' }] });
    expect(await nextCoveredRange(covered.service, 'b', 'NGN', period, 'Africa/Lagos', '2026-11-03T10:00:00.000Z')).toEqual({ ok: false, reason: 'nothing_new' });
    expect(await nextCoveredRange(fakeService({ rows: [] }).service, 'b', 'NGN', period, 'Africa/Lagos', null)).toEqual({ ok: false, reason: 'nothing_new' });
  });
});

describe('rebuild after a refund', () => {
  it('loads the country data before any check or figure, so a cold worker does not flag the home currency for review', async () => {
    order.length = 0;
    const stopped = { id: 'p1', business_id: 'b', currency: 'NGN', period_start: '2026-11-02', period_end: '2026-11-08', covered_from: null, covered_to: null, country_code: 'NG', created_at: '2025-01-01' };
    const f = fakeService({ rows: [stopped], rpc: (name) => { order.push(name); return { data: { refused: 'old_records' }, error: null }; } });
    expect(await rebuildStoppedPayouts(f.service, { refundId: 'r1' })).toEqual([{ stopped_payout_id: 'p1', result: 'waiting', reason: 'old_records' }]);
    expect(order).toEqual(['loadCountries', 'svc_payout_figures']);
  });

  it('a failed payout-account read fails closed with its own reason: nothing is created, the money waits', async () => {
    order.length = 0;
    const stopped = { id: 'p1', business_id: 'b', currency: 'NGN', period_start: '2026-11-02', period_end: '2026-11-08', covered_from: null, covered_to: null, country_code: 'NG', created_at: '2025-01-01', verification_level: 'full' };
    const f = fakeService({ rows: [stopped], maybeSingleError: true, rpc: (name) => { order.push(name); return { data: { owed_now: 95400, debt_view: 95400 }, error: null }; } });
    expect(await rebuildStoppedPayouts(f.service, { refundId: 'r1' })).toEqual([{ stopped_payout_id: 'p1', result: 'waiting', reason: 'account_read_failed' }]);
    expect(order).not.toContain('svc_create_payout');
  });
});

describe('the local week start of a sale (daylight saving)', () => {
  it('is Monday 00:00 local, worked out from the local date', async () => {
    const { localWeekStartUtc } = await import('@/lib/payouts/period');
    // New York, the week clocks go forward (Sunday 8 March 2026): a Sunday-night sale belongs to the week from Monday 2 March (EST).
    expect(localWeekStartUtc(new Date('2026-03-09T03:30:00Z'), 'America/New_York')).toBe('2026-03-02T05:00:00.000Z');
    // Half an hour into Monday 9 March (EDT): that Monday.
    expect(localWeekStartUtc(new Date('2026-03-09T04:30:00Z'), 'America/New_York')).toBe('2026-03-09T04:00:00.000Z');
    // Lagos (no daylight saving), a Tuesday sale.
    expect(localWeekStartUtc(new Date('2026-11-03T10:00:00Z'), 'Africa/Lagos')).toBe('2026-11-01T23:00:00.000Z');
    expect(localWeekStartUtc(new Date('2026-11-03T10:00:00Z'), 'Not/AZone')).toBeNull();
  });
});

describe('the admin list (N7, refund fix PR 5)', () => {
  it('lists below the minimum; only "nothing to do yet" reasons stay quiet', () => {
    expect([...QUIET_REASONS].sort()).toEqual(['nothing_new', 'nothing_to_pay', 'week_not_finished']);
    expect(QUIET_REASONS.has('below_minimum')).toBe(false);
  });
});

