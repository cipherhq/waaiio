/**
 * /api/recurring/manage: resume only a paused plan, pause only an active one,
 * checked before any provider call; cancel unchanged. Uses the real route with
 * a store whose session client cannot write (M566).
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { NextRequest } from 'next/server';
import { createRecurringStore, type Row } from '@/lib/__tests__/helpers/recurring-store';

const m = vi.hoisted(() => ({
  store: null as any,
  allowed: true, otherStatus: '',
  paystackCancel: vi.fn(), paystackEnable: vi.fn(),
  stripePause: vi.fn(), stripeResume: vi.fn(), stripeCancel: vi.fn(),
}));
vi.mock('@/lib/supabase/server', () => ({ createClient: async () => m.store.session }));
vi.mock('@/lib/supabase/service', () => ({ createServiceClient: () => m.store.service }));
vi.mock('@/lib/capabilities/api-guard', () => ({
  requireCapability: async () => (m.allowed ? { allowed: true } : { allowed: false, denial: { error: 'no' }, status: 403 }),
}));
vi.mock('@/lib/logger', () => ({ logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn() } }));
vi.mock('@/lib/payments/paystack-recurring', () => ({ cancelSubscription: m.paystackCancel, enableSubscription: m.paystackEnable }));
vi.mock('@/lib/payments/stripe-recurring', () => ({ pauseSubscription: m.stripePause, resumeSubscription: m.stripeResume, cancelSubscription: m.stripeCancel }));

import { POST } from '../manage/route';

const PROVIDERS = [m.paystackCancel, m.paystackEnable, m.stripePause, m.stripeResume, m.stripeCancel];
const STATUSES = ['pending', 'active', 'paused', 'past_due', 'cancelled', 'failed'];
const GATEWAYS = ['paystack', 'stripe', 'flutterwave'];
// A second plan at the same business, in a state every action could reach: it must never change.
const OTHER_PLAN = { id: 'sub-2', business_id: 'biz-1', gateway: 'paystack', gateway_subscription_code: 'SUB_2', cancellation_requested_at: null, metadata: {} };
const OTHER: Row = {};
const WORD: Record<string, string> = { past_due: 'past due' };

function seed(over: Row = {}) {
  Object.assign(OTHER, OTHER_PLAN, { status: over.status === 'paused' ? 'paused' : 'active', paused_at: 'T', cancelled_at: null });
  m.otherStatus = OTHER.status;
  m.store = createRecurringStore([{
    id: 'sub-1', business_id: 'biz-1', gateway: 'paystack', gateway_subscription_code: 'SUB_1',
    status: 'active', cancellation_requested_at: null, paused_at: null, cancelled_at: null, metadata: { email_token: 'tok' }, ...over,
  }, OTHER], { businesses: [{ id: 'biz-1', owner_id: 'owner-1' }, { id: 'biz-2', owner_id: 'someone-else' }] });
}
async function call(action: string, over: Row = {}) {
  seed(over);
  return send(action);
}
async function send(action: string) {
  const res = await POST(new NextRequest('http://localhost/api/recurring/manage', {
    method: 'POST', body: JSON.stringify({ subscriptionId: 'sub-1', action }),
  }));
  return { status: res.status, json: await res.json(), row: m.store.state.rows[0] as Row };
}
/** Exactly one call, to the expected provider function with the expected arguments (none for Flutterwave). */
function expectProvider(gateway: string, action: string) {
  const expected: Record<string, [ReturnType<typeof vi.fn>, unknown[]]> = {
    'paystack pause': [m.paystackCancel, ['SUB_1', 'tok']], 'paystack cancel': [m.paystackCancel, ['SUB_1', 'tok']], 'paystack resume': [m.paystackEnable, ['SUB_1', 'tok']],
    'stripe pause': [m.stripePause, ['SUB_1']], 'stripe cancel': [m.stripeCancel, ['SUB_1']], 'stripe resume': [m.stripeResume, ['SUB_1']],
  };
  const call = expected[`${gateway} ${action}`];
  if (call) expect(call[0].mock.calls).toEqual([call[1]]);
  expect(providerCalls()).toBe(call ? 1 : 0);
}
const providerCalls = () => PROVIDERS.reduce((n, p) => n + p.mock.calls.length, 0);

afterEach(() => {
  expect(m.store.state.rows[1]).toMatchObject({ id: 'sub-2', paused_at: 'T', cancelled_at: null, status: m.otherStatus });
});
beforeEach(() => {
  m.allowed = true;
  PROVIDERS.forEach(p => { p.mockReset(); p.mockResolvedValue(true); });
});

describe.each(GATEWAYS)('%s', gateway => {
  describe.each([['resume', 'paused', 'active'], ['pause', 'active', 'paused']])('%s', (action, from, to) => {
    it(`works from ${from}`, async () => {
      const r = await call(action, { gateway, status: from, paused_at: action === 'resume' ? 'T' : null });
      expect(r.status).toBe(200);
      expect(r.row.status).toBe(to);
      expect(Boolean(r.row.paused_at)).toBe(action === 'pause');
      expectProvider(gateway, action);
      expect(m.store.state.writes).toEqual([expect.objectContaining({ client: 'service', op: 'update' })]);
    });

    it.each(STATUSES.filter(s => s !== from))('is refused from %s: no provider call, nothing changed', async status => {
      const r = await call(action, { gateway, status });
      expect(r.status).toBe(409);
      expect(r.json).toEqual({ error: `This recurring payment is ${WORD[status] ?? status}, so it cannot be ${action}d.`, code: 'INVALID_STATUS' });
      expect(providerCalls()).toBe(0);
      expect(m.store.state.writes).toEqual([]);
      expect(r.row.status).toBe(status);
    });
  });

  it.each(STATUSES)('cancel from %s is accepted as before (including a repeat cancel)', async status => {
    const r = await call('cancel', { gateway, status });
    expect(r.status).toBe(200);
    expect(r.row).toMatchObject({ status: 'cancelled', cancelled_at: expect.any(String) });
    expectProvider(gateway, 'cancel');
  });

  it('cancel is recorded when a failed-charge notice moves the plan during the provider call', async () => {
    seed({ gateway, status: 'active' });
    m.store.state.beforeWrite = () => { m.store.state.rows[0].status = 'past_due'; };
    const r = await send('cancel');
    expect(r.status).toBe(200);
    expect(r.row.status).toBe('cancelled');
  });

  it('pause ends paused when a disable notice arrives during the provider call, as before', async () => {
    seed({ gateway, status: 'active' });
    m.store.state.beforeWrite = () => { m.store.state.rows[0].status = 'cancelled'; };
    const r = await send('pause');
    expect(r.status).toBe(200);
    expect(r.row.status).toBe('paused');
  });

  it('a resume is not saved when the plan changed during the provider call', async () => {
    seed({ gateway, status: 'paused' });
    m.store.state.beforeWrite = () => { m.store.state.rows[0].status = 'cancelled'; };
    const r = await send('resume');
    expect(r.status).toBe(409);
    expect(r.json).toEqual({
      code: 'STATUS_CHANGED',
      error: gateway === 'flutterwave'
        ? 'This payment changed meanwhile. Refresh before trying again.'
        : 'The payment provider was updated, but this record changed meanwhile. Refresh to see it.',
    });
    expect(r.row.status).toBe('cancelled');
  });

  it('a failed resume write is an error, never a success', async () => {
    seed({ gateway, status: 'paused' });
    m.store.state.failWrites = true;
    const r = await send('resume');
    expect(r.status).toBe(500);
    expect(r.json.success).toBeUndefined();
    expect(r.row.status).toBe('paused');
  });

  // Owner decision 2026-12-01: "Yes, as today".
  it('a paused plan whose customer asked to cancel can be resumed; the mark is kept', async () => {
    const at = '2026-11-30T00:00:00Z';
    const r = await call('resume', { gateway, status: 'paused', cancellation_requested_at: at });
    expect(r.status).toBe(200);
    expect(r.row).toMatchObject({ status: 'active', cancellation_requested_at: at });
  });

  it('a refused pause is not a step towards a resume', async () => {
    const first = await call('pause', { gateway, status: 'cancelled' });
    const second = await send('resume');
    expect([first.status, second.status]).toEqual([409, 409]);
    expect(second.row.status).toBe('cancelled');
  });
});

it('a provider that refuses a resume leaves the plan paused', async () => {
  m.paystackEnable.mockResolvedValue(false);
  const r = await call('resume', { status: 'paused' });
  expect(r.status).toBe(502);
  expect(m.store.state.writes).toEqual([]);
});

it.each(['pause', 'resume', 'cancel'])('%s on another business is refused before anything else', async action => {
  const r = await call(action, { business_id: 'biz-2', status: action === 'resume' ? 'paused' : 'active' });
  expect(r.status).toBe(403);
  expect(providerCalls()).toBe(0);
  expect(m.store.state.writes).toEqual([]);
});

it('a denied capability is refused before the status is revealed', async () => {
  m.allowed = false;
  const r = await call('resume', { status: 'cancelled' });
  expect(r.status).toBe(403);
  expect(r.json).toEqual({ error: 'no' });
});
