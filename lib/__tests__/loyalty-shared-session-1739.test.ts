/**
 * #1739: "my points" inside a shop's open chat must keep that chat's session. Replacing it with a new
 * row loses the shared-number binding (and the session's channel keys), so the next tap — Redeem
 * Reward — finds no session, opens one with no business and the reply is refused.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { BotSession } from '@/lib/bot/bot-types';

vi.mock('@/lib/capabilities/service', () => ({ getEnabledCapabilities: async () => ['loyalty'] }));
vi.mock('@/lib/logger', () => ({ logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() } }));

const { handleGlobalQuery } = await import('@/lib/bot/handlers/global-queries');

const BIZ = '11111111-1111-4111-8111-111111111111';
const OTHER = '22222222-2222-4222-8222-222222222222';
const SESSION = '33333333-3333-4333-8333-333333333333';
const CHANNEL = '44444444-4444-4444-8444-444444444444';

type Call = { table: string; op: string; values?: unknown; filters: Array<[string, unknown]> };
let calls: Call[];
let rpcCalls: Array<[string, unknown]>;
let loyaltyBusiness: string | null;

function fakeDb() {
  const from = (table: string) => {
    const call: Call = { table, op: 'select', filters: [] };
    calls.push(call);
    const q: Record<string, unknown> = {};
    for (const m of ['select', 'or', 'order', 'limit', 'not', 'is', 'in']) q[m] = () => q;
    q.eq = (k: string, v: unknown) => { call.filters.push([k, v]); return q; };
    q.update = (values: unknown) => { call.op = 'update'; call.values = values; return q; };
    q.delete = () => { call.op = 'delete'; return q; };
    q.insert = (values: unknown) => { call.op = 'insert'; call.values = values; return q; };
    q.maybeSingle = async () => ({ data: table === 'loyalty_points' && loyaltyBusiness ? { business_id: loyaltyBusiness } : null, error: null });
    q.single = async () => (table === 'businesses'
      ? { data: { id: BIZ, name: 'TestBiz', wa_method: 'shared' }, error: null }
      : { data: { id: 'new-session', business_id: BIZ, current_step: 'loyalty_menu', session_data: {} }, error: null });
    q.then = (res: (v: unknown) => unknown) => Promise.resolve({ data: null, error: null }).then(res);
    return q;
  };
  return { from, rpc: async (name: string, args: unknown) => { rpcCalls.push([name, args]); return { data: true, error: null }; } };
}

const openSession = (businessId: string): BotSession => ({
  id: SESSION, user_id: 'user-1', business_id: businessId, current_step: 'select_capability', version: 3,
  session_data: { business_name: 'TestBiz', _inbound_channel_id: CHANNEL, _conversation_version: '2', capabilities: ['loyalty'] },
} as unknown as BotSession);

async function myPoints(session: BotSession | null) {
  const execute = vi.fn(async () => undefined);
  const result = await handleGlobalQuery({
    supabase: fakeDb() as never, messageSender: {} as never, flowExecutor: { execute } as never,
    sendText: vi.fn(async () => undefined), from: '12404844862', session, text: 'my points', messageType: 'text',
    getProfile: async () => ({ id: 'user-1' }), handleMessage: vi.fn(async () => undefined),
  });
  return { result, execute };
}

beforeEach(() => { calls = []; rpcCalls = []; loyaltyBusiness = BIZ; });

describe('#1739 "my points" in an open shop chat keeps that chat', () => {
  it('moves the same session to the loyalty menu: no deactivate, no new row, channel keys kept', async () => {
    const session = openSession(BIZ);
    const { result, execute } = await myPoints(session);
    expect(result.handled).toBe(true);
    expect(rpcCalls.map(([n]) => n)).not.toContain('deactivate_session_atomic');
    expect(calls.filter(c => c.table === 'bot_sessions' && c.op === 'insert')).toHaveLength(0);
    const update = calls.find(c => c.table === 'bot_sessions' && c.op === 'update');
    expect(update?.filters).toContainEqual(['id', SESSION]);
    expect(update?.values).toMatchObject({ current_step: 'loyalty_menu',
      session_data: expect.objectContaining({ _inbound_channel_id: CHANNEL, _conversation_version: '2', loyalty_business_id: BIZ }) });
    expect(execute).toHaveBeenCalledTimes(1);
    const passed = (execute.mock.calls[0] as unknown[])[2] as BotSession;
    expect(passed.id).toBe(SESSION);
    expect(passed.current_step).toBe('loyalty_menu');
    expect(result.session?.id).toBe(SESSION);
  });

  it('with no shop chat open, the existing behaviour is unchanged (a loyalty session for the points shop)', async () => {
    const { result, execute } = await myPoints(null);
    expect(result.handled).toBe(true);
    expect(calls.filter(c => c.table === 'bot_sessions' && c.op === 'insert')).toHaveLength(1);
    expect(execute).toHaveBeenCalledTimes(1);
  });

  it('a chat with a different shop is not reused for the points shop (unchanged)', async () => {
    loyaltyBusiness = OTHER;
    const session = { ...openSession(BIZ), business_id: null } as unknown as BotSession;
    await myPoints(session);
    expect(calls.filter(c => c.table === 'bot_sessions' && c.op === 'update')).toHaveLength(0);
  });
});

describe('#1739 related: View History finds points stored with or without "+"', () => {
  it('asks for both phone forms', async () => {
    const { loyaltyFlow } = await import('@/lib/bot/flows/loyalty.flow');
    const step = loyaltyFlow.steps.find(s => s.id === 'loyalty_history')!;
    const seen: Array<[string, unknown]> = [];
    const q: Record<string, unknown> = {};
    for (const m of ['select', 'order', 'limit']) q[m] = () => q;
    q.eq = (k: string, v: unknown) => { seen.push([k, v]); return q; };
    q.in = (k: string, v: unknown) => { seen.push([k, v]); return q; };
    q.then = (res: (v: unknown) => unknown) => Promise.resolve({ data: [{ points_change: 10, reason: 'visit', created_at: '2026-12-31T10:00:00Z' }], error: null }).then(res);
    await step.prompt({
      from: '12404844862', supabase: { from: () => q }, business: { id: BIZ },
      session: { session_data: { loyalty_id: 'l1' } }, copyLang: 'en', t: async (x: string) => x,
    } as never);
    expect(seen).toContainEqual(['customer_phone', ['+12404844862', '12404844862']]);
  });
});
