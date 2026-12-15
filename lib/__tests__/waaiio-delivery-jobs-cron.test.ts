// Waaiio Delivery PR-5a (M617): the per-minute pool-job cron, run through the real route with a stubbed database.
// Proves the production creation path: the 'order' rows of svc_wdj_due go to svc_wdj_reconcile (which creates the job of
// a paid order), the 'job' rows to svc_wdj_tick; the automatic refunds are sent and the outbox drained. With
// waaiio_delivery_enabled off the run still goes (jobs that exist finish; the database starts no new pool work), and a
// bad cron secret runs nothing. The database side of each call is proven in waaiio-delivery-617.pg.test.ts.
import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { NextRequest } from 'next/server';

const h = vi.hoisted(() => ({
  on: true,
  authError: null as unknown,
  rpc: vi.fn(),
  drain: vi.fn(async () => ({ claimed: 0, done: 0, retried: 0 })),
  refund: vi.fn(async () => undefined),
  quiet: { info: () => {}, warn: () => {}, error: () => {}, debug: () => {} },
}));

vi.mock('@/lib/cron-auth', () => ({ verifyCronAuth: () => h.authError }));
vi.mock('@/lib/logger', () => ({ logger: { ...h.quiet, withContext: () => h.quiet } }));
vi.mock('@/lib/supabase/service', () => ({ createServiceClient: () => ({ rpc: h.rpc }) }));
vi.mock('@/lib/waaiio-delivery/jobs/sender', () => ({ waaiioDeliveryOn: vi.fn(async () => h.on), drainPoolOutbox: h.drain }));
vi.mock('@/lib/waaiio-delivery/refunds', () => ({ sendDeliveryRefund: h.refund }));

import { GET } from '@/app/api/cron/waaiio-delivery-jobs/route';

const req = {} as NextRequest;

beforeEach(() => {
  h.on = true;
  h.authError = null;
  h.rpc.mockReset();
  h.drain.mockClear();
  h.refund.mockClear();
  h.rpc.mockImplementation(async (fn: string) => {
    if (fn === 'svc_wdj_due') return { data: [{ kind: 'order', id: 'order-1' }, { kind: 'job', id: 'job-1' }], error: null };
    if (fn === 'svc_wdj_pending_refunds') return { data: ['refund-1'], error: null };
    return { data: 'ok', error: null };
  });
});

describe('the pool-job cron', () => {
  it('reconciles a paid order with no job (creating it) and ticks a due job; sends refunds; drains the outbox', async () => {
    const res = await GET(req);
    expect(res.status).toBe(200);
    expect(h.rpc).toHaveBeenCalledWith('svc_wdj_due', { p_limit: 200 });
    expect(h.rpc).toHaveBeenCalledWith('svc_wdj_reconcile', { p_order_id: 'order-1' });
    expect(h.rpc).toHaveBeenCalledWith('svc_wdj_tick', { p_job_id: 'job-1' });
    expect(h.rpc).not.toHaveBeenCalledWith('svc_wdj_tick', { p_job_id: 'order-1' });
    expect(h.refund).toHaveBeenCalledWith(expect.anything(), 'refund-1');
    expect(h.drain).toHaveBeenCalledTimes(1);
    expect(await res.json()).toMatchObject({ enabled: true, ticked: 2, tickErrors: 0, refundsSent: 1 });
  });

  it('keeps running while the switch is off, so jobs that exist finish', async () => {
    h.on = false;
    const res = await GET(req);
    expect(h.rpc).toHaveBeenCalledWith('svc_wdj_tick', { p_job_id: 'job-1' });
    expect(h.refund).toHaveBeenCalledTimes(1);
    expect(h.drain).toHaveBeenCalledTimes(1);
    expect(await res.json()).toMatchObject({ enabled: false, ticked: 2 });
  });

  it('a failed tick is counted and the run goes on', async () => {
    h.rpc.mockImplementation(async (fn: string) => {
      if (fn === 'svc_wdj_due') return { data: [{ kind: 'job', id: 'job-1' }, { kind: 'job', id: 'job-2' }], error: null };
      if (fn === 'svc_wdj_tick') return { data: null, error: { message: 'boom' } };
      return { data: [], error: null };
    });
    expect(await (await GET(req)).json()).toMatchObject({ ticked: 0, tickErrors: 2 });
  });

  it('a bad cron secret runs nothing', async () => {
    h.authError = new Response('no', { status: 401 });
    expect((await GET(req)).status).toBe(401);
    expect(h.rpc).not.toHaveBeenCalled();
  });
});
