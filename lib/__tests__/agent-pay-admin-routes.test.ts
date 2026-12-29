/**
 * Agent pay admin routes (#1614 F14) and the monthly caller in the subscription-expiry cron (F15) — the
 * TypeScript side. The SQL side (step-up consumed in the write, F1 clock, F9 race, audit) is proven on real
 * PostgreSQL in agent-pay-admin-715-db.test.ts.
 *
 * Proven here: every route checks the role first (read: admin + finance; write: admin only); every write
 * refuses without a step-up id and the admin's session BEFORE calling the database; inputs are validated;
 * the admin id and session come from the token, never the body; database refusals become plain-word
 * responses; a replayed mark-paid is a 409 'already_paid' with the stored reference; a payout with nothing
 * to pay is a 409. The cron runs agent pay, reports it, and a failure there never stops the expiry job.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { NextRequest } from 'next/server';

const AG = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
const SHOP = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb';
const PAYOUT = 'cccccccc-cccc-4ccc-8ccc-cccccccccccc';
const SU = 'dddddddd-dddd-4ddd-8ddd-dddddddddddd';

const h = vi.hoisted(() => ({
  admin: null as null | { userId: string; sessionId?: string; role: string },
  roles: [] as unknown[],
  rpc: vi.fn(),
  reads: [] as unknown[][],
  single: { data: null as unknown, error: null as unknown },
  listResult: { data: [] as unknown[], error: null as unknown },
  cronAuth: null as unknown,
  runMonth: vi.fn(),
  reportFailure: vi.fn(),
}));

vi.mock('@/lib/logger', () => {
  const log = { warn: vi.fn(), error: vi.fn(), info: vi.fn(), debug: vi.fn() };
  return { logger: { ...log, withContext: () => log } };
});
vi.mock('@/lib/admin-auth', () => ({
  requirePlatformAdmin: async (_req: unknown, opts: { requiredRole?: unknown }) => { h.roles.push(opts?.requiredRole); return h.admin; },
}));
vi.mock('@/lib/supabase/service', () => ({
  createServiceClient: () => ({
    rpc: (...a: unknown[]) => h.rpc(...a),
    from: (table: string) => {
      const chain: Record<string, unknown> = {};
      for (const m of ['select', 'eq', 'in', 'lte', 'not', 'gte', 'order', 'limit']) {
        chain[m] = (...a: unknown[]) => { h.reads.push([table, m, ...a]); return chain; };
      }
      chain.maybeSingle = async () => h.single;
      chain.then = (ok: (v: unknown) => unknown) => Promise.resolve(h.listResult).then(ok);
      return chain;
    },
  }),
}));
vi.mock('@/lib/cron-auth', () => ({ verifyCronAuth: () => h.cronAuth }));
vi.mock('@/lib/agents/commission', () => ({ runAgentCommissionMonth: (...a: unknown[]) => h.runMonth(...a) }));
vi.mock('@/lib/observability/report-failure', () => ({ reportFailure: (...a: unknown[]) => h.reportFailure(...a) }));
vi.mock('@sentry/nextjs', () => ({ captureException: vi.fn(), captureMessage: vi.fn() }));
vi.mock('@/lib/email/client', () => ({ sendEmail: vi.fn() }));
vi.mock('@/lib/alerts/create-alert', () => ({ createAlert: vi.fn() }));
vi.mock('@/lib/notifications/reminder-record', () => ({ recordReminder: vi.fn(), remindersSince: vi.fn(async () => new Set()) }));

import * as agents from '@/app/api/admin/agents/route';
import * as agentById from '@/app/api/admin/agents/[id]/route';
import * as links from '@/app/api/admin/agents/links/route';
import * as payouts from '@/app/api/admin/agents/[id]/payouts/route';
import * as payoutById from '@/app/api/admin/agent-payouts/[id]/route';
import * as expiryCron from '@/app/api/cron/subscription-expiry/route';

const ADMIN = { userId: 'admin-1', sessionId: 'session-1', role: 'admin' };
const req = (url: string, method = 'GET', body?: unknown) =>
  new NextRequest(`http://localhost${url}`, { method, ...(body === undefined ? {} : { body: typeof body === 'string' ? body : JSON.stringify(body) }) });
const ctx = (id: string) => ({ params: Promise.resolve({ id }) });

beforeEach(() => {
  h.admin = ADMIN;
  h.roles = [];
  h.reads = [];
  h.rpc.mockReset().mockResolvedValue({ data: {}, error: null });
  h.single = { data: null, error: null };
  h.listResult = { data: [], error: null };
  h.cronAuth = null;
  h.runMonth.mockReset().mockResolvedValue({ anchorsStamped: 0, accrued: 0 });
  h.reportFailure.mockReset();
});

/** Every write: [name, call]. Each is sent with a valid body plus whatever `extra` overrides. */
const WRITES: [string, (extra: Record<string, unknown>) => Promise<Response>][] = [
  ['create agent', e => agents.POST(req('/api/admin/agents', 'POST', { code: 'LAG-1', displayName: 'Ada', countryCode: 'ZZ', stepUpId: SU, ...e }))],
  ['update agent', e => agentById.PATCH(req(`/api/admin/agents/${AG}`, 'PATCH', { displayName: 'Ada', active: true, reason: 'fix', stepUpId: SU, ...e }), ctx(AG))],
  ['link shop', e => links.POST(req('/api/admin/agents/links', 'POST', { businessId: SHOP, agentId: AG, reason: 'signed', stepUpId: SU, ...e }))],
  ['generate payout', e => payouts.POST(req(`/api/admin/agents/${AG}/payouts`, 'POST', { currency: 'ZAR', stepUpId: SU, ...e }), ctx(AG))],
  ['mark paid', e => payoutById.PATCH(req(`/api/admin/agent-payouts/${PAYOUT}`, 'PATCH', { transferReference: 'BANK-1', stepUpId: SU, ...e }), ctx(PAYOUT))],
];

describe('agent admin writes: role and step-up gates', () => {
  it.each(WRITES)('%s: only a full admin, never finance', async (_n, call) => {
    h.admin = null;                        // requirePlatformAdmin refuses finance for the write role
    const res = await call({});
    expect(res.status).toBe(403);
    expect(h.roles.at(-1)).toBe('admin');
    expect(h.rpc).not.toHaveBeenCalled();
  });

  it.each(WRITES)('%s: no step-up id → 403 step_up_required, database not called', async (_n, call) => {
    const res = await call({ stepUpId: undefined });
    expect(res.status).toBe(403);
    expect((await res.json()).code).toBe('step_up_required');
    expect(h.rpc).not.toHaveBeenCalled();
  });

  it.each(WRITES)('%s: no admin session → 403, database not called', async (_n, call) => {
    h.admin = { userId: 'admin-1', role: 'admin' };
    expect((await call({})).status).toBe(403);
    expect(h.rpc).not.toHaveBeenCalled();
  });

  it.each(WRITES)('%s: the admin id and session come from the token, not the body', async (_n, call) => {
    await call({ p_admin_id: 'forged', adminId: 'forged', sessionId: 'forged' });
    expect(h.rpc).toHaveBeenCalledTimes(1);
    expect(h.rpc.mock.calls[0][1]).toMatchObject({ p_admin_id: 'admin-1', p_session_id: 'session-1', p_step_up_id: SU });
  });

  it.each(WRITES)('%s: a database step-up refusal is a 403', async (_n, call) => {
    h.rpc.mockResolvedValue({ data: null, error: { message: 'step_up_consumed' } });
    const res = await call({});
    expect(res.status).toBe(403);
    expect((await res.json()).code).toBe('step_up_required');
  });

  it.each(WRITES)('%s: an unexpected database error is a plain 500, no detail leaked', async (_n, call) => {
    h.rpc.mockResolvedValue({ data: null, error: { message: 'relation secret_internal does not exist' } });
    const res = await call({});
    expect(res.status).toBe(500);
    expect(JSON.stringify(await res.json())).not.toContain('secret_internal');
  });

  it('bad JSON is a 400 before anything else', async () => {
    expect((await agents.POST(req('/api/admin/agents', 'POST', '{nope'))).status).toBe(400);
    expect(h.rpc).not.toHaveBeenCalled();
  });
});

describe('agent admin writes: inputs and plain-word refusals', () => {
  it('create passes the exact inputs the admin confirmed', async () => {
    h.rpc.mockResolvedValue({ data: { created: true, agent_id: AG, code: 'LAG-1' }, error: null });
    const res = await agents.POST(req('/api/admin/agents', 'POST', { code: 'LAG-1', displayName: 'Ada', countryCode: 'ZZ', stepUpId: SU }));
    expect(res.status).toBe(200);
    expect(h.rpc).toHaveBeenCalledWith('admin_create_agent', {
      p_admin_id: 'admin-1', p_session_id: 'session-1', p_step_up_id: SU, p_code: 'LAG-1', p_display_name: 'Ada', p_country_code: 'ZZ',
    });
    expect(await res.json()).toMatchObject({ success: true, agent_id: AG });
  });

  it('a taken agent ID and a country mismatch are told in plain words', async () => {
    h.rpc.mockResolvedValue({ data: null, error: { message: 'agent_refused: code_taken' } });
    let res = await agents.POST(req('/api/admin/agents', 'POST', { code: 'LAG-1', displayName: 'Ada', countryCode: 'ZZ', stepUpId: SU }));
    expect(res.status).toBe(409);
    expect(await res.json()).toEqual({ error: 'That agent ID is already used.', code: 'code_taken' });
    h.rpc.mockResolvedValue({ data: null, error: { message: 'agent_refused: country_mismatch' } });
    res = await links.POST(req('/api/admin/agents/links', 'POST', { businessId: SHOP, agentId: AG, reason: 'signed', stepUpId: SU }));
    expect(res.status).toBe(409);
    expect((await res.json()).error).toBe('The agent and the shop must be in the same country.');
  });

  it('a shop that already has (or had) an agent cannot change agent: a plain 409 (Owner 2026-12-29, M716)', async () => {
    h.rpc.mockResolvedValue({ data: null, error: { message: 'agent_refused: shop_has_agent' } });
    const res = await links.POST(req('/api/admin/agents/links', 'POST', { businessId: SHOP, agentId: AG, reason: 'moving', stepUpId: SU }));
    expect(res.status).toBe(409);
    expect(await res.json()).toEqual({ error: 'This shop was already linked to another agent. A shop can’t change agent.', code: 'shop_has_agent' });
  });

  it('link: removing the agent sends null; a non-id agent or shop is refused before the database', async () => {
    await links.POST(req('/api/admin/agents/links', 'POST', { businessId: SHOP, agentId: null, reason: 'left', stepUpId: SU }));
    expect(h.rpc.mock.calls[0][1]).toMatchObject({ p_business_id: SHOP, p_agent_id: null, p_reason: 'left' });
    h.rpc.mockClear();
    for (const bad of [{ businessId: 'shop' }, { agentId: 'someone' }, { reason: 5 }]) {
      expect((await links.POST(req('/api/admin/agents/links', 'POST', { businessId: SHOP, agentId: AG, reason: 'x', stepUpId: SU, ...bad }))).status).toBe(400);
    }
    expect(h.rpc).not.toHaveBeenCalled();
  });

  it('update needs a name, on/off and a reason', async () => {
    const res = await agentById.PATCH(req(`/api/admin/agents/${AG}`, 'PATCH', { displayName: 'Ada', active: 'yes', reason: 'x', stepUpId: SU }), ctx(AG));
    expect(res.status).toBe(400);
    expect(h.rpc).not.toHaveBeenCalled();
  });

  it('generate: a currency is required; nothing to pay is a 409; a created payout is owed, not paid', async () => {
    expect((await payouts.POST(req(`/api/admin/agents/${AG}/payouts`, 'POST', { currency: 'zar', stepUpId: SU }), ctx(AG))).status).toBe(400);
    expect(h.rpc).not.toHaveBeenCalled();
    h.rpc.mockResolvedValue({ data: { created: false, reason: 'nothing_payable' }, error: null });
    let res = await payouts.POST(req(`/api/admin/agents/${AG}/payouts`, 'POST', { currency: 'ZAR', stepUpId: SU }), ctx(AG));
    expect(res.status).toBe(409);
    expect(await res.json()).toEqual({ error: 'Nothing to pay in that currency.', code: 'nothing_payable' });
    h.rpc.mockResolvedValue({ data: { created: true, payout_id: PAYOUT, net_amount_minor: 57000 }, error: null });
    res = await payouts.POST(req(`/api/admin/agents/${AG}/payouts`, 'POST', { currency: 'ZAR', stepUpId: SU }), ctx(AG));
    expect(await res.json()).toEqual({ success: true, payoutId: PAYOUT, netAmountMinor: 57000 });
    expect(h.rpc).toHaveBeenLastCalledWith('admin_generate_agent_payout', expect.objectContaining({ p_agent_id: AG, p_currency: 'ZAR' }));
  });

  it('mark paid: needs a reference; a replay is 409 already_paid with the stored reference; a non-owed payout is 409', async () => {
    expect((await payoutById.PATCH(req(`/api/admin/agent-payouts/${PAYOUT}`, 'PATCH', { stepUpId: SU }), ctx(PAYOUT))).status).toBe(400);
    expect(h.rpc).not.toHaveBeenCalled();

    h.rpc.mockResolvedValue({ data: { success: true, replayed: true, status: 'paid', transfer_reference: 'REF-A', paid_at: '2026-12-29T00:00:00Z' }, error: null });
    let res = await payoutById.PATCH(req(`/api/admin/agent-payouts/${PAYOUT}`, 'PATCH', { transferReference: 'REF-B', stepUpId: SU }), ctx(PAYOUT));
    expect(res.status).toBe(409);
    expect(await res.json()).toMatchObject({ code: 'already_paid', transferReference: 'REF-A' });

    h.rpc.mockResolvedValue({ data: { success: false, reason: 'not_approved' }, error: null });
    res = await payoutById.PATCH(req(`/api/admin/agent-payouts/${PAYOUT}`, 'PATCH', { transferReference: 'REF-B', stepUpId: SU }), ctx(PAYOUT));
    expect(res.status).toBe(409);

    h.rpc.mockResolvedValue({ data: { success: true, status: 'paid', transfer_reference: 'REF-B', paid_at: '2026-12-29T00:00:00Z' }, error: null });
    res = await payoutById.PATCH(req(`/api/admin/agent-payouts/${PAYOUT}`, 'PATCH', { transferReference: 'REF-B', stepUpId: SU }), ctx(PAYOUT));
    expect(await res.json()).toEqual({ success: true, status: 'paid', transferReference: 'REF-B', paidAt: '2026-12-29T00:00:00Z' });
    expect(h.rpc).toHaveBeenLastCalledWith('admin_mark_agent_payout_paid', expect.objectContaining({ p_payout_id: PAYOUT, p_transfer_reference: 'REF-B' }));
  });

  it('a non-id path is a 404 before the database', async () => {
    expect((await payoutById.PATCH(req('/api/admin/agent-payouts/x', 'PATCH', { transferReference: 'R-1', stepUpId: SU }), ctx('x'))).status).toBe(404);
    expect((await agentById.GET(req('/api/admin/agents/x'), ctx('x'))).status).toBe(404);
    expect(h.rpc).not.toHaveBeenCalled();
  });
});

describe('agent admin reads', () => {
  it('list and detail are admin + finance', async () => {
    h.admin = { userId: 'f-1', sessionId: 's', role: 'finance' };
    h.rpc.mockResolvedValue({ data: [{ id: AG }], error: null });
    h.listResult = { data: [{ country_code: 'ZZ', enabled: false, currency: 'ZAR' }], error: null };
    const res = await agents.GET(req('/api/admin/agents'));
    expect(h.roles.at(-1)).toEqual(['admin', 'finance']);
    expect(await res.json()).toEqual({ agents: [{ id: AG }], countries: [{ country_code: 'ZZ', enabled: false, currency: 'ZAR' }] });

    h.rpc.mockResolvedValue({ data: { agent: null }, error: null });
    expect((await agentById.GET(req(`/api/admin/agents/${AG}`), ctx(AG))).status).toBe(404);
    expect(h.roles.at(-1)).toEqual(['admin', 'finance']);
    h.admin = null;
    expect((await agents.GET(req('/api/admin/agents'))).status).toBe(403);
  });

  it('shop lookup is admin only, accepts a link name or id, and refuses anything else before reading', async () => {
    expect((await links.GET(req('/api/admin/agents/links?shop=a%20b%27%3B'))).status).toBe(400);
    expect(h.reads).toHaveLength(0);
    h.single = { data: null, error: null };
    expect((await links.GET(req('/api/admin/agents/links?shop=no-such-shop'))).status).toBe(404);
    expect(h.reads).toContainEqual(['businesses', 'eq', 'slug', 'no-such-shop']);
    h.reads = [];
    h.single = { data: { id: SHOP, name: 'Shop', slug: 'shop', country_code: 'ZZ', subscription_tier: 'growth' }, error: null };
    const res = await links.GET(req(`/api/admin/agents/links?shop=${SHOP}`));
    expect(res.status).toBe(200);
    expect(h.reads).toContainEqual(['businesses', 'eq', 'id', SHOP]);
    expect(h.roles.at(-1)).toBe('admin');
  });
});

describe('subscription-expiry cron runs agent pay (F15) without a new cron', () => {
  it('calls the monthly caller and reports what it did', async () => {
    h.runMonth.mockResolvedValue({ anchorsStamped: 2, accrued: 0 });
    const res = await expiryCron.GET(req('/api/cron/subscription-expiry'));
    expect(h.runMonth).toHaveBeenCalledTimes(1);
    expect(await res.json()).toMatchObject({ ok: true, agentPay: { anchorsStamped: 2, accrued: 0 } });
  });

  it('an agent pay failure is reported and the expiry job still runs', async () => {
    h.runMonth.mockRejectedValue(new Error('db down'));
    const res = await expiryCron.GET(req('/api/cron/subscription-expiry'));
    expect(res.status).toBe(200);
    expect(await res.json()).toMatchObject({ ok: true, agentPay: null });
    expect(h.reportFailure).toHaveBeenCalledWith(expect.any(Error), expect.objectContaining({ op: 'agent_commission_month' }));
    expect(h.reads.some(r => r[0] === 'subscriptions')).toBe(true);
  });

  it('an unauthorised cron call does nothing', async () => {
    const { NextResponse } = await import('next/server');
    h.cronAuth = NextResponse.json({ error: 'Unauthorized' }, { status: 401 });
    expect((await expiryCron.GET(req('/api/cron/subscription-expiry'))).status).toBe(401);
    expect(h.runMonth).not.toHaveBeenCalled();
  });
});
