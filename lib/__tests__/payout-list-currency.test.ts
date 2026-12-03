import { beforeEach, describe, expect, it, vi } from 'vitest';
import { NextRequest } from 'next/server';
const m = vi.hoisted(() => ({ allowed: true, select: vi.fn(), rows: [] as unknown[] }));
vi.mock('@/lib/admin-auth', () => ({ requirePlatformAdmin: async () => m.allowed ? { id: 'fixture-admin' } : null }));
vi.mock('@/lib/supabase/service', () => ({ createServiceClient: () => ({ from: () => {
  // in/or: the stopped-payouts read for the "Replaces a stopped payout" mark (refund fix PR 5c).
  let stoppedOnly = false;
  const q: any = { select: (...args: unknown[]) => { m.select(...args); return q; }, order: () => q, range: () => q, in: () => q,
    or: () => { stoppedOnly = true; return q; },
    then: (resolve: (v: unknown) => unknown) => {
      const rows = stoppedOnly ? m.rows.filter((r: any) => r.stopped_by_refund_id || r.stopped_by_outside_event_id) : m.rows;
      return Promise.resolve({ data: rows, count: rows.length, error: null }).then(resolve);
    } };
  return q;
} }) }));
import { GET } from '@/app/api/admin/payouts/route';
beforeEach(() => { m.allowed = true; m.select.mockClear(); m.rows = []; });
describe('payout list authoritative currency and safe projection', () => {
  it('returns each stored currency unchanged including null, regardless of business country', async () => {
    m.rows = ['USD', 'NGN', null].map((currency,i) => ({ id:`fixture-${i}`,currency,net_amount:10,businesses:{name:'Fixture',country_code:'NG'},claim_token:'must-not-return',provider_idempotency_key:'must-not-return' }));
    const res = await GET(new NextRequest('https://fixture.invalid/api/admin/payouts'));
    expect(res.status).toBe(200);
    const body = await res.json(); expect(body.payouts.map((p: any) => p.currency)).toEqual(['USD','NGN',null]);
    expect(m.select.mock.calls[0][0].split(', ')).toContain('currency');
    expect(m.select.mock.calls[0][0]).not.toMatch(/claim_token|provider_idempotency_key|\*/);
    expect(JSON.stringify(body)).not.toContain('must-not-return');
  });
  it('denies unauthorized callers before querying payouts', async () => {
    m.allowed = false;
    expect((await GET(new NextRequest('https://fixture.invalid/api/admin/payouts'))).status).toBe(403);
    expect(m.select).not.toHaveBeenCalled();
  });
  it('W15 marks (refund fix PR 5c): stopped, and the payout that replaces a stopped one for the same shop, currency and dates', async () => {
    const base = { business_id: 'b1', currency: 'NGN', net_amount: 10, period_start: '2026-11-02', period_end: '2026-11-08', businesses: { name: 'Fixture', country_code: 'NG' } };
    m.rows = [
      { ...base, id: 'stopped', status: 'rejected', stopped_by_refund_id: 'r1', hold_reason: null },
      { ...base, id: 'rebuilt', status: 'held', hold_reason: 'first_payout_new_sum' },
      { ...base, id: 'other-week', status: 'pending', period_start: '2026-11-09', period_end: '2026-11-15' },
      { ...base, id: 'other-currency', status: 'pending', currency: 'USD' },
      // Same shop, currency and dates but not a live replacement: rejected, or withheld.
      { ...base, id: 'rejected-same-week', status: 'rejected', rejected_reason: 'x' },
      { ...base, id: 'withheld-same-week', status: 'held', withheld_at: '2026-11-10T10:00:00Z' },
    ];
    const body = await (await GET(new NextRequest('https://fixture.invalid/api/admin/payouts'))).json();
    const by = Object.fromEntries(body.payouts.map((p: any) => [p.id, { stopped: p.stopped, replaces: p.replaces_stopped, hold: p.hold_reason }]));
    expect(by).toEqual({
      stopped: { stopped: true, replaces: false, hold: null },
      rebuilt: { stopped: false, replaces: true, hold: 'first_payout_new_sum' },
      'other-week': { stopped: false, replaces: false, hold: null },
      'other-currency': { stopped: false, replaces: false, hold: null },
      'rejected-same-week': { stopped: false, replaces: false, hold: null },
      'withheld-same-week': { stopped: false, replaces: false, hold: null },
    });
  });
});
