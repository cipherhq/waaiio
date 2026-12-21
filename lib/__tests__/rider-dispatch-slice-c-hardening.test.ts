/**
 * Rider dispatch slice C hardening (#1330 review P3s), through the real functions with a scripted database:
 *
 *   check-ins  queueCheckIns pages past 200 live jobs, stops at its time budget, and logs a failed read
 *   timer      a failed job tick or shift tick is logged (never a code or a phone), and the run goes on
 *   Ready      a failed batch read of jobs no longer holds back every order's "ready for pickup" text: each
 *              order is asked on its own; only an order whose own read fails too is treated as dispatched
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { NextRequest } from 'next/server';

type Row = Record<string, any>;
const h = vi.hoisted(() => ({
  logs: [] as Array<{ ctx: Row; msg: string; level: string }>,
  views: 0,
}));

vi.mock('@/lib/logger', () => {
  let ctx: Row = {};
  const at = (level: string) => (msg: string) => { h.logs.push({ ctx, msg, level }); ctx = {}; };
  const logger: Row = { debug: at('debug'), info: at('info'), warn: at('warn'), error: at('error') };
  logger.withContext = (c: Row) => { ctx = c; return logger; };
  return { logger };
});
vi.mock('@/lib/rider-dispatch/job-view', async (orig) => ({
  ...(await orig<Row>()),
  // No customer phone: the job is looked at and skipped (what is under test is which jobs are looked at).
  loadJobView: vi.fn(async (_db: unknown, id: string) => { h.views += 1; return { job: { id, businessId: 'b', orderId: 'o' }, order: { customerPhone: null }, shop: {} }; }),
}));

import { queueCheckIns, CHECKIN_PAGE } from '@/lib/rider-dispatch/customer-updates';
import { dispatchAfterReady } from '@/lib/rider-dispatch/ready';

beforeEach(() => { h.logs = []; h.views = 0; vi.restoreAllMocks(); });

/** delivery_jobs as a paged read: `range(from, to)` returns that slice of `ids`. */
function jobsDb(ids: string[], failAt: number | null = null) {
  const ranges: Array<[number, number]> = [];
  const db: Row = {
    from: (t: string) => {
      expect(t).toBe('delivery_jobs');
      const q: Row = {};
      for (const m of ['select', 'in', 'is', 'order']) q[m] = () => q;
      q.range = async (a: number, b: number) => {
        ranges.push([a, b]);
        if (failAt !== null && a >= failAt) return { data: null, error: { message: 'read failed' } };
        return { data: ids.slice(a, b + 1).map(id => ({ id })), error: null };
      };
      return q;
    },
  };
  return { db, ranges };
}
const resolver = { resolveByBusinessId: async () => null } as never;

describe('queueCheckIns (F74): paging and time budget', () => {
  it(`looks at every live job, in pages of ${CHECKIN_PAGE}, past the first 200`, async () => {
    const ids = Array.from({ length: 450 }, (_, i) => `job-${i}`);
    const { db, ranges } = jobsDb(ids);
    expect(await queueCheckIns(db as never, resolver, Date.now(), 60_000)).toBe(0);
    expect(h.views).toBe(450);
    expect(ranges).toEqual([[0, 199], [200, 399], [400, 599]]);
  });
  it('an exact multiple of the page size reads one empty page and stops', async () => {
    const { db, ranges } = jobsDb(Array.from({ length: 400 }, (_, i) => `job-${i}`));
    await queueCheckIns(db as never, resolver, Date.now(), 60_000);
    expect(h.views).toBe(400);
    expect(ranges).toEqual([[0, 199], [200, 399], [400, 599]]);
  });
  it('stops when its time budget is spent, between jobs', async () => {
    const ids = Array.from({ length: 450 }, (_, i) => `job-${i}`);
    const { db } = jobsDb(ids);
    const real = Date.now.bind(Date);
    const t0 = real();
    let calls = 0;
    // Each job "takes" 100 ms; a 5 s budget lets about 50 through.
    vi.spyOn(Date, 'now').mockImplementation(() => t0 + 100 * Math.floor(calls++ / 2));
    await queueCheckIns(db as never, resolver, t0, 5_000);
    expect(h.views).toBeGreaterThan(0);
    expect(h.views).toBeLessThan(100);
  });
  it('a budget of zero reads nothing', async () => {
    const { db, ranges } = jobsDb(['job-1']);
    expect(await queueCheckIns(db as never, resolver, Date.now(), 0)).toBe(0);
    expect(ranges).toEqual([]);
  });
  it('a failed page read is logged and ends the run', async () => {
    const { db } = jobsDb(Array.from({ length: 300 }, (_, i) => `job-${i}`), 200);
    await queueCheckIns(db as never, resolver, Date.now(), 60_000);
    expect(h.views).toBe(200);
    expect(h.logs.some(l => l.ctx.op === 'rider_dispatch.checkin_read' && l.level === 'warn')).toBe(true);
  });
});

describe('the timer logs failed ticks', () => {
  it('a failed job tick and a failed shift tick are logged; the other jobs still tick and the run completes', async () => {
    vi.resetModules();
    const calls: string[] = [];
    const db: Row = {
      from: (t: string) => {
        const q: Row = {};
        for (const m of ['select', 'eq', 'in', 'is', 'order', 'lt']) q[m] = () => q;
        q.limit = async () => ({ data: [], error: null });
        q.maybeSingle = async () => ({ data: t === 'platform_settings' ? { value: true } : null, error: null });
        q.range = async () => ({ data: [], error: null });
        return q;
      },
      rpc: async (fn: string, args: Row) => {
        calls.push(`${fn}:${args?.p_job_id ?? ''}`);
        if (fn === 'svc_dispatch_due_jobs') return { data: ['j1', 'j2', 'j3'], error: null };
        if (fn === 'svc_dispatch_tick_job') return args.p_job_id === 'j2' ? { data: null, error: { message: 'deadlock', code: '40P01' } } : { data: null, error: null };
        if (fn === 'svc_dispatch_tick_shifts') return { data: null, error: { message: 'shift tick failed' } };
        if (fn === 'svc_dispatch_outbox_claim') return { data: [], error: null };
        return { data: null, error: null };
      },
    };
    vi.doMock('@/lib/supabase/service', () => ({ createServiceClient: () => db }));
    vi.doMock('@/lib/cron-auth', () => ({ verifyCronAuth: () => null }));
    vi.doMock('@/lib/channels/channel-resolver', () => ({ ChannelResolver: class { resolveByBusinessId = async () => null; } }));
    const { GET } = await import('@/app/api/cron/rider-dispatch/route');
    const res = await GET(new NextRequest('http://localhost/api/cron/rider-dispatch'));
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body).toMatchObject({ enabled: true, ticked: 2, tickErrors: 1 });
    expect(calls.filter(c => c.startsWith('svc_dispatch_tick_job'))).toEqual(['svc_dispatch_tick_job:j1', 'svc_dispatch_tick_job:j2', 'svc_dispatch_tick_job:j3']);
    expect(h.logs.filter(l => l.level === 'error').map(l => l.ctx.op)).toEqual(['rider_dispatch.tick_job', 'rider_dispatch.tick_shifts']);
    vi.doUnmock('@/lib/supabase/service'); vi.doUnmock('@/lib/cron-auth'); vi.doUnmock('@/lib/channels/channel-resolver');
  });
});

describe('Ready (F39): a failed batch read does not hold back the whole batch', () => {
  /** delivery_jobs: the batch read (`in('order_id', …)`) fails; per-order reads answer from `live`, or fail for `broken`. */
  function readyDb(live: string[], broken: string[] = []) {
    const db: Row = {
      rpc: async () => ({ data: null, error: null }),
      from: (t: string) => {
        const q: Row = {};
        let orderId: string | null = null;
        let batch = false;
        q.select = () => q;
        q.eq = (c: string, v: unknown) => { if (c === 'order_id') orderId = String(v); if (c === 'key') q.key = v; return q; };
        q.in = (c: string) => { if (c === 'order_id') batch = true; return q; };
        q.maybeSingle = async () => ({ data: t === 'platform_settings' ? { value: true } : null, error: null });
        q.limit = async () => (orderId && broken.includes(orderId)
          ? { data: null, error: { message: 'read failed' } }
          : { data: orderId && live.includes(orderId) ? [{ order_id: orderId }] : [], error: null });
        q.then = (res: (v: unknown) => unknown) => Promise.resolve(batch && t === 'delivery_jobs'
          ? { data: null, error: { message: 'batch read failed' } } : { data: [], error: null }).then(res);
        return q;
      },
    };
    return db;
  }
  it('orders without a live job still get their text; dispatched orders and unreadable ones do not', async () => {
    vi.resetModules();
    vi.doMock('@/lib/rider-dispatch/outbox', () => ({ drainDispatchOutbox: async () => ({ claimed: 0, done: 0, retried: 0, released: 0 }) }));
    const { dispatchAfterReady: ready } = await import('@/lib/rider-dispatch/ready');
    const skip = await ready(readyDb(['o2'], ['o4']) as never, 'biz', ['o1', 'o2', 'o3', 'o4']);
    expect([...skip].sort()).toEqual(['o2', 'o4']);
    expect(h.logs.some(l => l.ctx.op === 'rider_dispatch.ready_jobs_read')).toBe(true);
    vi.doUnmock('@/lib/rider-dispatch/outbox');
  });
  it('is unchanged while dispatch is off: nothing is skipped and nothing is read', async () => {
    let reads = 0;
    const db: Row = {
      from: () => { reads += 1; const q: Row = {}; q.select = () => q; q.eq = () => q; q.maybeSingle = async () => ({ data: { value: false }, error: null }); return q; },
    };
    expect([...(await dispatchAfterReady(db as never, 'biz', ['o1']))]).toEqual([]);
    expect(reads).toBe(1);
  });
});
