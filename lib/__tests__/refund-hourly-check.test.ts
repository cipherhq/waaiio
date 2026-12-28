/**
 * Refund fix PR 7a (r7 F50, F52, F68; contract R2, R3, R4), handler and route level.
 * The database steps themselves (reconcile_ambiguous_refund, the marks, two
 * workers on real rows) are proven on PostgreSQL in refund-hourly-check.pg.test.ts;
 * each provider's own answer mapping in lib/payments/__tests__/refund-status-query.test.ts.
 *
 * finishUnfinishedRefund, for all five providers:
 * - provider_pending with an id: the provider is asked; success → recorded and
 *   finished (its emails once), failure → failed (payouts rebuilt), pending or a
 *   non-OK answer → unchanged.
 * - provider_ambiguous with an id: asked, read only (never sent again), finished
 *   through svc_reconcile_ambiguous_refund if the provider now knows.
 * - no provider id, waiting for approval, declined, finished: untouched.
 * - a second run changes nothing; a refund another worker moved is not finished twice.
 * The route: its filters, oldest first, capped; an item's error never stops the run;
 * deferred outside events matched again and only the reported ones rebuilt.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { NextRequest } from 'next/server';

vi.hoisted(() => { process.env.TOKEN_ENCRYPTION_KEY = 'c'.repeat(64); });

type Row = Record<string, unknown>;
const st = vi.hoisted(() => ({
  refund: {} as Record<string, unknown>,
  answer: { outcome: 'terminal_success', providerStatus: 'success' } as Record<string, unknown>,
  rpc: [] as [string, Record<string, unknown>][],
  queried: [] as string[],
  sent: 0,
  accepted: [] as string[],
  rebuilt: [] as unknown[],
  /** Another worker moves the refund between the read and the database step. */
  movedMeanwhile: false,
}));

vi.mock('@/lib/payments/factory', () => ({
  getPaymentGatewayByName: (name: string) => ({
    queryRefundStatus: async (ref: string) => { st.queried.push(`${name}:${ref}`); return st.answer; },
    refundPayment: async () => { st.sent += 1; throw new Error('the hourly job must never send a refund'); },
  }),
}));
vi.mock('@/lib/payouts/refund-emails', () => ({ onRefundAccepted: async (_s: unknown, id: string) => { st.accepted.push(id); } }));
vi.mock('@/lib/payouts/rebuild', () => ({ rebuildStoppedPayouts: async (_s: unknown, cause: unknown) => { st.rebuilt.push(cause); return []; } }));
vi.mock('@sentry/nextjs', () => ({ captureException: vi.fn(), captureMessage: vi.fn() }));

/** One refund row the database steps move by the same rules as the SQL functions. */
function fakeService() {
  const rpc = async (name: string, args: Row) => {
    st.rpc.push([name, args]);
    const r = st.refund;
    if (st.movedMeanwhile) { r.status = 'success'; return { data: { reconciled: false, reason: 'moved' }, error: null }; }
    if (name === 'reconcile_pending_refund' || name === 'svc_reconcile_ambiguous_refund') {
      const from = name === 'reconcile_pending_refund' ? 'provider_pending' : 'provider_ambiguous';
      if (r.status !== from || !r.provider_refund_id) return { data: { reconciled: false, reason: 'not_' + from }, error: null };
      r.status = args.p_terminal_outcome === 'terminal_success' ? 'provider_success_unfinalized' : 'failed';
      return { data: { reconciled: true }, error: null };
    }
    if (name === 'finalize_refund_execution') {
      if (r.status !== 'provider_success_unfinalized') return { data: { finalized: false }, error: null };
      r.status = 'success';
      return { data: { finalized: true }, error: null };
    }
    return { data: null, error: null };
  };
  const from = (table: string) => {
    const q: Row = {};
    for (const f of ['select', 'eq', 'in', 'is', 'not', 'lt', 'order', 'limit']) q[f] = () => q;
    q.single = async () => {
      if (table === 'refunds') return { data: { ...st.refund }, error: null };
      if (table === 'payments') return { data: { id: 'pay-1', amount: 100000, currency: 'NGN', business_id: 'shop-1' }, error: null };
      if (table === 'businesses') return { data: { payout_mode: 'platform_managed' }, error: null };
      return { data: null, error: { message: 'not found' } };
    };
    q.maybeSingle = q.single;
    return q;
  };
  return { rpc, from };
}
vi.mock('@/lib/supabase/service', () => ({ createServiceClient: () => fakeService() }));

import { finishUnfinishedRefund } from '@/lib/payments/refund-handler';

const PROVIDERS = ['paystack', 'stripe', 'paypal', 'flutterwave', 'square'];

beforeEach(() => {
  st.rpc.length = 0; st.queried.length = 0; st.sent = 0; st.accepted.length = 0; st.rebuilt.length = 0; st.movedMeanwhile = false;
  st.answer = { outcome: 'terminal_success', providerStatus: 'success' };
});

const refundRow = (gateway: string, status: string, providerRefundId: string | null = 'prov-1') => {
  st.refund = { id: 'r1', payment_id: 'pay-1', business_id: 'shop-1', gateway, status, provider_refund_id: providerRefundId, provider_connection_id: null };
};
const mutations = () => st.rpc.map(([n]) => n);

describe('finishUnfinishedRefund (the hourly job, one refund)', () => {
  for (const gateway of PROVIDERS) {
    describe(gateway, () => {
      it('pending with a provider id: success is recorded and finished, its emails once; a second run changes nothing', async () => {
        refundRow(gateway, 'provider_pending');
        expect(await finishUnfinishedRefund('r1')).toMatchObject({ success: true, state: 'success' });
        expect(st.queried).toEqual([`${gateway}:prov-1`]);
        expect(mutations()).toEqual(['reconcile_pending_refund', 'finalize_refund_execution']);
        expect(st.rebuilt).toEqual([{ refundId: 'r1' }]);
        expect(st.accepted).toEqual(['r1']);
        st.rpc.length = 0; st.queried.length = 0;
        expect(await finishUnfinishedRefund('r1')).toMatchObject({ success: false, state: 'success' });
        expect(st.queried).toEqual([]);
        expect(mutations()).toEqual([]);
        expect(st.accepted).toEqual(['r1']);
        expect(st.sent).toBe(0);
      });

      it('pending: the provider says failed → failed, payouts rebuilt, no emails; still pending or a non-OK answer → unchanged', async () => {
        refundRow(gateway, 'provider_pending');
        st.answer = { outcome: 'terminal_failure', providerStatus: 'failed' };
        expect(await finishUnfinishedRefund('r1')).toMatchObject({ success: false, state: 'failed' });
        expect(st.rebuilt).toEqual([{ refundId: 'r1' }]);
        expect(st.accepted).toEqual([]);
        for (const answer of [{ outcome: 'provider_pending', providerStatus: 'pending' }, { outcome: 'transport_unknown', providerStatus: 'http_500' }]) {
          refundRow(gateway, 'provider_pending'); st.rpc.length = 0;
          st.answer = answer;
          expect(await finishUnfinishedRefund('r1')).toMatchObject({ success: false, state: 'provider_pending' });
          expect(mutations()).toEqual([]);
          expect(st.refund.status).toBe('provider_pending');
        }
        expect(st.sent).toBe(0);
      });

      it('outcome unknown with a provider id: asked (read only, never sent again) and finished through the ambiguous step', async () => {
        refundRow(gateway, 'provider_ambiguous');
        expect(await finishUnfinishedRefund('r1')).toMatchObject({ success: true, state: 'success' });
        expect(mutations()).toEqual(['svc_reconcile_ambiguous_refund', 'finalize_refund_execution']);
        expect(st.accepted).toEqual(['r1']);
        refundRow(gateway, 'provider_ambiguous'); st.rpc.length = 0;
        st.answer = { outcome: 'transport_unknown', providerStatus: 'unreadable_body' };
        expect(await finishUnfinishedRefund('r1')).toMatchObject({ success: false, state: 'provider_ambiguous' });
        expect(mutations()).toEqual([]);
        expect(st.sent).toBe(0);
      });

      it('confirmed but not recorded: recorded without asking the provider', async () => {
        refundRow(gateway, 'provider_success_unfinalized');
        expect(await finishUnfinishedRefund('r1')).toMatchObject({ success: true, state: 'success' });
        expect(st.queried).toEqual([]);
        expect(mutations()).toEqual(['finalize_refund_execution']);
        expect(st.accepted).toEqual(['r1']);
      });
    });
  }

  it('no provider id, waiting for approval, declined, approved and unsent, failed: never asked, never changed, never sent', async () => {
    for (const [status, id] of [['provider_ambiguous', null], ['provider_pending', null], ['awaiting_approval', null],
      ['declined', null], ['pending', null], ['failed', 'prov-1']] as [string, string | null][]) {
      refundRow('paystack', status, id);
      expect(await finishUnfinishedRefund('r1')).toMatchObject({ success: false, state: status });
      expect(st.refund.status).toBe(status);
    }
    expect(st.queried).toEqual([]);
    expect(mutations()).toEqual([]);
    expect(st.sent).toBe(0);
    expect(st.accepted).toEqual([]);
  });

  it('two workers: the one whose database step finds the refund already moved does not finish it again', async () => {
    refundRow('paystack', 'provider_pending');
    st.movedMeanwhile = true;
    expect(await finishUnfinishedRefund('r1')).toMatchObject({ success: false, state: 'success', errorMessage: 'Refund moved meanwhile' });
    expect(mutations()).toEqual(['reconcile_pending_refund']);
    expect(st.accepted).toEqual([]);
    expect(st.rebuilt).toEqual([]);
  });
});

// ── The route ──

const rt = vi.hoisted(() => ({
  lists: {} as Record<string, Row[]>,
  filters: [] as string[],
  calls: [] as string[],
  failOn: new Set<string>(),
  reportedAfter: [] as Row[],
  /** In-app refunds still active, as { payment_id }. */
  active: [] as Row[],
  /** Items stamped as looked at (svc_mark_hourly_checked). */
  stamps: [] as string[],
  /** A clock the dispatch step can move forward (the 40-second budget). */
  clock: 0,
  advanceOnDispatch: 0,
  /** The raw or() filters, to check the rotation cutoff exactly. */
  rawOr: [] as string[],
  switchOnDeadline: null as number | null,
  stuck: { alerted: 0, failed: 0 },
  stuckArgs: null as null | { deadline?: number; now?: number },
}));
vi.mock('@/lib/cron-auth', () => ({ verifyCronAuth: (req: NextRequest) => (req.headers.get('authorization') === 'Bearer ok' ? null : new Response('no', { status: 401 })) }));

describe('GET /api/cron/refund-hourly', () => {
  async function run(auth = 'Bearer ok') {
    vi.resetModules();
    vi.doMock('@/lib/payments/refund-handler', () => ({
      finishUnfinishedRefund: async (id: string) => {
        rt.calls.push(`finish:${id}`);
        if (rt.failOn.has(id)) throw new Error('boom');
        return { success: true, refundId: id, state: 'success' };
      },
      settleCutOffApprovedRefund: async (id: string) => { rt.calls.push(`cut_off:${id}`); return { success: false, refundId: id, state: 'provider_ambiguous' }; },
      dispatchApprovedRefund: async (id: string) => {
        rt.calls.push(`dispatch:${id}`); rt.clock += rt.advanceOnDispatch;
        if (rt.failOn.has(id)) throw new Error('boom');
        return { success: true, state: 'success' };
      },
    }));
    // Chargeback pickup B5: staff are told about each event the re-match newly reported.
    vi.doMock('@/lib/payments/outside-refund-pickup', () => ({
      alertPromotedEvents: async (_s: unknown, ids: string[]) => { if (ids.length) rt.calls.push(`alert:${ids.join(',')}`); return ids.length; },
    }));
    vi.doMock('@/lib/payouts/refund-emails', () => ({
      ensurePayoutsOn: async () => { rt.calls.push('payouts_on'); return null; },
      sendSwitchOnEmails: async (_s: unknown, opts: { deadline?: number } = {}) => {
        rt.calls.push('switch_on'); rt.switchOnDeadline = opts.deadline ?? null;
        return { ran: false, sent: 0, skipped: 0, failed: 0, open: 0 };
      },
      RECHECK_AFTER_MS: 50 * 60 * 1000,
      recheckUncheckedRefunds: async () => { rt.calls.push('recheck'); if (rt.failOn.has('recheck')) throw new Error('read failed'); return 0; },
      retryUnsentMarks: async () => { rt.calls.push('retry'); return { sent: 0, failed: 0, no_payload: 0 }; },
    }));
    vi.doMock('@/lib/payouts/rebuild', () => ({ rebuildStoppedPayouts: async (_s: unknown, cause: Row) => { rt.calls.push(`rebuild:${cause.eventId}`); return []; } }));
    // The stuck-request step itself is tested in refund-request-stuck-alert.test.ts and on real PostgreSQL.
    vi.doMock('@/lib/payments/refund-approval-notify', () => ({
      sendStuckRefundRequestAlerts: async (_s: unknown, opts: { deadline?: number; now?: number }) => { rt.calls.push('stuck'); rt.stuckArgs = opts; return rt.stuck; },
    }));
    vi.doMock('@/lib/supabase/service', () => ({
      createServiceClient: () => ({
        rpc: async (name: string, args: Row) => {
          if (name === 'svc_mark_hourly_checked') {
            rt.stamps.push(...(args.p_refund_ids as string[]), ...(args.p_event_ids as string[]));
            return { data: 1, error: null };
          }
          rt.calls.push(`${name}:${args.p_payment_id}`);
          if (rt.failOn.has(String(args.p_payment_id))) return { data: null, error: { message: 'locked' } };
          return { data: 1, error: null };
        },
        from: (table: string) => {
          const tag: string[] = [];
          let ids: string[] = [];
          const q: Row = {};
          const iso = /\d{4}-\d\d-\d\dT[\d:.]+Z/g;
          const note = (f: string) => (...a: unknown[]) => {
            if (f === 'in' && a[0] === 'id') ids = a[1] as string[];
            if (f === 'or') rt.rawOr.push(a[0] as string);
            tag.push(`${f}(${a.map((x) => (typeof x === 'string' ? JSON.stringify(x.replace(iso, 'T')) : JSON.stringify(x))).join(',')})`);
            return q;
          };
          for (const f of ['select', 'eq', 'in', 'is', 'not', 'lt', 'order', 'or']) q[f] = note(f);
          const done = async () => {
            rt.filters.push(`${table}:${tag.join('.')}`);
            const cutOff = tag.includes('not("dispatched_at","is",null)') ? ':cut_off' : '';
            const key = `${table}:${tag.find((t) => t.startsWith('eq(') || t.startsWith('in('))}${cutOff}`;
            if (table === 'outside_refund_events' && tag.some((t) => t.startsWith('in("id"'))) return { data: rt.reportedAfter.filter((e) => ids.includes(e.id as string)), error: null };
            if (table === 'refunds' && tag.some((t) => t.startsWith('in("payment_id"'))) return { data: rt.active, error: null };
            return { data: rt.lists[key] ?? [], error: null };
          };
          q.limit = note('limit');
          q.then = (res: (v: unknown) => unknown, rej: (e: unknown) => unknown) => done().then(res, rej);
          return q;
        },
      }),
    }));
    vi.doMock('@/lib/observability/cron', () => ({ createCronLogger: () => ({ started() {}, completed() {}, failed() {} }) }));
    const { GET } = await import('@/app/api/cron/refund-hourly/route');
    const res = await GET(new NextRequest('http://x/api/cron/refund-hourly', { headers: { authorization: auth } }));
    return { status: res.status, body: await res.json().catch(() => null) };
  }

  beforeEach(() => {
    rt.lists = {}; rt.filters = []; rt.calls = []; rt.failOn = new Set(); rt.reportedAfter = []; rt.active = []; rt.stamps = []; rt.rawOr = []; rt.switchOnDeadline = null; rt.stuck = { alerted: 0, failed: 0 }; rt.stuckArgs = null;
    rt.clock = Date.parse('2026-12-03T10:00:00Z'); rt.advanceOnDispatch = 0;
    vi.spyOn(Date, 'now').mockImplementation(() => rt.clock);
  });
  afterEach(() => { vi.restoreAllMocks(); });

  it('needs the cron secret', async () => {
    expect((await run('Bearer wrong')).status).toBe(401);
    expect(rt.calls).toEqual([]);
  });

  it('reads only the items it may touch, least recently checked first, skipping those checked within the hour, capped: never waiting, declined or reported ones', async () => {
    await run();
    const rotate = 'or("checked_at.is.null,checked_at.lt.\\"T\\"").order("checked_at",{"ascending":true,"nullsFirst":true})';
    expect(rt.filters).toEqual([
      `refunds:select("id").eq("status","pending").not("approved_at","is",null).lt("approved_at","T").is("dispatched_at",null).${rotate}.order("approved_at",{"ascending":true}).limit(25)`,
      `refunds:select("id").eq("status","pending").not("approved_at","is",null).not("dispatched_at","is",null).lt("dispatched_at","T").${rotate}.order("dispatched_at",{"ascending":true}).limit(25)`,
      `refunds:select("id").eq("status","provider_success_unfinalized").${rotate}.order("created_at",{"ascending":true}).limit(25)`,
      `refunds:select("id").in("status",["provider_pending","provider_ambiguous"]).not("provider_refund_id","is",null).${rotate}.order("created_at",{"ascending":true}).limit(25)`,
      // M609: Waaiio Delivery refunds Paystack left pending (read only; a re-check stamps updated_at, so they rotate).
      `waaiio_delivery_refunds:select("id").in("status",["provider_pending","provider_ambiguous"]).not("provider_refund_id","is",null).order("updated_at",{"ascending":true}).limit(25)`,
      `outside_refund_events:select("id, payment_id").eq("state","deferred").${rotate}.order("created_at",{"ascending":true}).limit(25)`,
    ]);
  });

  it('each item stands alone; deferred events are matched per payment and only the reported ones rebuilt; every email step runs', async () => {
    rt.lists['refunds:in("status",["provider_pending","provider_ambiguous"])'] = [{ id: 'bad' }, { id: 'r2' }];
    rt.lists['refunds:eq("status","provider_success_unfinalized")'] = [{ id: 'r1' }];
    rt.lists['refunds:eq("status","pending")'] = [{ id: 'a1' }];
    rt.lists['outside_refund_events:eq("state","deferred")'] = [
      { id: 'e1', payment_id: 'pay-1' }, { id: 'e2', payment_id: 'pay-1' }, { id: 'e3', payment_id: 'pay-bad' }, { id: 'e4', payment_id: 'pay-2' },
    ];
    rt.reportedAfter = [{ id: 'e2' }];
    rt.failOn = new Set(['bad', 'pay-bad', 'recheck']);
    const { status, body } = await run();
    expect(status).toBe(200);
    expect(rt.calls).toEqual([
      'payouts_on', 'dispatch:a1', 'finish:r1', 'finish:bad', 'finish:r2',
      'svc_rematch_outside_events:pay-1', 'rebuild:e2', 'alert:e2', 'svc_rematch_outside_events:pay-bad', 'svc_rematch_outside_events:pay-2',
      'recheck', 'retry', 'stuck', 'switch_on',
    ]);
    expect(body).toMatchObject({ finished: 2, dispatched: 1, rematched: 2, rebuilt: 1, errors: 3, rechecked: null, out_of_time: false });
    // Every item looked at is stamped, whatever happened to it, so the next run starts with others.
    expect(rt.stamps).toEqual(['a1', 'r1', 'bad', 'r2', 'e1', 'e2', 'e3', 'e4']);
  });

  it('an approved refund whose send was cut off goes to its own step, after the approved-unsent sends', async () => {
    rt.lists['refunds:eq("status","pending")'] = [{ id: 'a1' }];
    rt.lists['refunds:eq("status","pending"):cut_off'] = [{ id: 'c1' }];
    const { body } = await run();
    expect(rt.calls.slice(0, 3)).toEqual(['payouts_on', 'dispatch:a1', 'cut_off:c1']);
    expect(body).toMatchObject({ dispatched: 1, cut_off_listed: 1 });
    expect(rt.stamps.slice(0, 2)).toEqual(['a1', 'c1']);
  });

  it('items come back after 50 minutes (so every hourly run sees them); the switch-on run goes last with the run\'s own deadline', async () => {
    await run();
    const cutoff = new Date(rt.clock - 50 * 60 * 1000).toISOString();
    expect(rt.rawOr.length).toBeGreaterThan(0);
    for (const f of rt.rawOr) expect(f).toBe(`checked_at.is.null,checked_at.lt."${cutoff}"`);
    expect(rt.calls.slice(-4)).toEqual(['recheck', 'retry', 'stuck', 'switch_on']);
    expect(rt.switchOnDeadline).toBe(rt.clock + 40_000);
  });

  it('stuck refund requests (Owner D3): run before the switch-on run, inside the budget; failures count as errors', async () => {
    rt.stuck = { alerted: 2, failed: 1 };
    const { status, body } = await run();
    expect(status).toBe(200);
    expect(rt.stuckArgs).toEqual({ deadline: rt.clock + 40_000, now: rt.clock });
    expect(body).toMatchObject({ stuck_requests_alerted: 2, errors: 1 });
  });

  it('a payment with an in-app refund still active is not matched again (its events are stamped and wait)', async () => {
    rt.lists['outside_refund_events:eq("state","deferred")'] = [{ id: 'e1', payment_id: 'pay-1' }, { id: 'e2', payment_id: 'pay-2' }];
    rt.active = [{ payment_id: 'pay-1' }];
    await run();
    expect(rt.calls.filter((c) => c.startsWith('svc_rematch'))).toEqual(['svc_rematch_outside_events:pay-2']);
    expect(rt.stamps).toEqual(['e1', 'e2']);
  });

  it('no new item starts after 40 seconds: the rest waits for the next run', async () => {
    rt.lists['refunds:eq("status","pending")'] = [{ id: 'a1' }, { id: 'a2' }];
    rt.lists['refunds:eq("status","provider_success_unfinalized")'] = [{ id: 'r1' }];
    rt.advanceOnDispatch = 41_000;
    const { status, body } = await run();
    expect(status).toBe(200);
    expect(rt.calls).toEqual(['payouts_on', 'dispatch:a1']);
    expect(body).toMatchObject({ dispatched: 1, finished: 0, out_of_time: true, switch_on_emails: null, rechecked: null, retried: null, stuck_requests_alerted: null });
  });
});
