/**
 * Late payment part 4 (L4) — handler tests for the changed and new routes.
 *
 * Runs the real route handlers with a scripted Supabase stand-in (every query is
 * recorded, and each table/operation answers what the test says). Proves:
 *  1. orders/update-status: the M622 reopen refusal (WA622) is a 409 with LW13 / LW13r
 *     and no customer message; any other write error is a 500 with no message.
 *  2. orders/bulk-update-status: cancelled orders with an open late / review case are
 *     skipped and listed in `refused`; a race (WA622) is a 409; a read error is a 500.
 *  3. orders/request-balance: WA622 → 409, no payment link, no WhatsApp.
 *  3b. orders/tracking: WA622 → 409 with LW13 / LW13r, no "shipped" message.
 *  4. orders/[id]/late-payment GET/POST: the shop panel (LW11) without raw custody,
 *     Acknowledge through svc_late_payment_acknowledge as role 'shop'.
 *  5. admin/late-payments/[id]: role per action, step-up, rpc args from the admin
 *     token (never the body), error mapping and lock retry; plus lateAdminDbError and
 *     withLockRetry directly.
 */
import { beforeEach, describe, expect, it, vi, type Mock } from 'vitest';
import { NextRequest } from 'next/server';

type Op = { m: string; a: unknown[] };
type Res = { data: unknown; error: { code?: string; message?: string } | null };
type Call = { table: string; ops: Op[] };
/** A callable mock stand-in: `ReturnType<typeof vi.fn>` widens to `Mock<Procedure | Constructable>`, which TS will not let you call. */
type FnMock = Mock<(...args: any[]) => any>;

const h = vi.hoisted(() => ({
  db: null as unknown,
  calls: [] as { table: string; ops: { m: string; a: unknown[] }[] }[],
  handler: (() => ({ data: null, error: null })) as (table: string, ops: { m: string; a: unknown[] }[]) => { data: unknown; error: unknown },
  rpc: null as unknown as FnMock,
  user: { id: 'user-1' } as { id: string } | null,
  guard: { allowed: true } as Record<string, unknown>,
  admin: { userId: 'admin-1', sessionId: 'sess-1', role: 'admin' } as Record<string, unknown> | null,
  requiredRoles: [] as unknown[],
  sendTemplate: null as unknown as FnMock,
  sendText: null as unknown as FnMock,
  resolve: null as unknown as FnMock,
  resolverBuilt: 0,
  fireOrderStatusAutomation: vi.fn(),
  sendOrEmail: null as unknown as FnMock,
  findCustomerEmail: null as unknown as FnMock,
  sendEmail: vi.fn(),
  initializePayment: null as unknown as FnMock,
}));

function makeDb() {
  return {
    from(table: string) {
      const entry = { table, ops: [] as Op[] };
      h.calls.push(entry);
      const chain: Record<string | symbol, unknown> = new Proxy({}, {
        get(_t, prop) {
          if (prop === 'then') {
            return (res: (v: unknown) => unknown, rej: (e: unknown) => unknown) =>
              Promise.resolve(h.handler(table, entry.ops)).then(res, rej);
          }
          return (...a: unknown[]) => { entry.ops.push({ m: String(prop), a }); return chain; };
        },
      });
      return chain;
    },
    rpc: (...a: unknown[]) => h.rpc(...a),
  };
}

vi.mock('@/lib/supabase/service', () => ({ createServiceClient: () => h.db }));
vi.mock('@/lib/supabase/server', () => ({
  createClient: async () => ({ auth: { getUser: async () => ({ data: { user: h.user } }) } }),
}));
vi.mock('@/lib/api-auth', async () => {
  const { NextResponse } = await import('next/server');
  return {
    authenticateRequest: async () => (h.user
      ? { user: h.user, service: h.db, businessId: 'biz-1' }
      : NextResponse.json({ error: 'Unauthorized' }, { status: 401 })),
  };
});
vi.mock('@/lib/capabilities/api-guard', () => ({ requireCapability: async () => h.guard }));
vi.mock('@/lib/rate-limit', () => ({ rateLimitResponseAsync: async () => null, getRateLimitKey: () => 'k' }));
vi.mock('@/lib/logger', () => {
  const l = { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() };
  return { logger: { ...l, withContext: () => l } };
});
vi.mock('@/lib/channels/channel-resolver', () => ({
  ChannelResolver: class {
    constructor() { h.resolverBuilt++; }
    resolveByBusinessId(...a: unknown[]) { return h.resolve(...a); }
  },
}));
vi.mock('@/lib/channels/send-or-email', () => ({
  sendOrEmail: (...a: unknown[]) => h.sendOrEmail(...a),
  findCustomerEmail: (...a: unknown[]) => h.findCustomerEmail(...a),
}));
vi.mock('@/lib/email/templates', () => ({ businessNotificationEmail: () => ({ subject: 's', html: 'h' }) }));
vi.mock('@/lib/email/client', () => ({ sendEmail: h.sendEmail }));
vi.mock('@/lib/bot/automation/order-status-automation', () => ({ fireOrderStatusAutomation: h.fireOrderStatusAutomation }));
vi.mock('@/lib/rider-dispatch/ready', () => ({ dispatchAfterReady: async () => new Set<string>() }));
vi.mock('@/lib/bot/flows/shared/payment', () => ({ initializePayment: (...a: unknown[]) => h.initializePayment(...a) }));
vi.mock('@/lib/admin-auth', () => ({
  requirePlatformAdmin: async (_req: unknown, opts?: { requiredRole?: unknown }) => {
    h.requiredRoles.push(opts?.requiredRole);
    return h.admin;
  },
}));
vi.mock('@/lib/admin-cors', () => ({ adminCorsHeaders: () => ({}) }));

import { POST as updateStatus } from '@/app/api/orders/update-status/route';
import { POST as bulkUpdate } from '@/app/api/orders/bulk-update-status/route';
import { POST as requestBalance } from '@/app/api/orders/request-balance/route';
import { POST as tracking } from '@/app/api/orders/tracking/route';
import { GET as panelGet, POST as panelPost } from '@/app/api/orders/[id]/late-payment/route';
import { POST as adminPost } from '@/app/api/admin/late-payments/[id]/route';
import { lateAdminDbError, withLockRetry } from '@/lib/payments/late-payment-admin';
import { orderPanelText, lateDueDate, reopenRefusedText, LU6, REFUNDED_STATUS } from '@/lib/payments/late-payment-words';
import { formatCurrencyCode } from '@/lib/constants';
import { WAAIIO_TEMPLATES } from '@/lib/channels/provision-templates';
import { SHARED_APPROVED_TEMPLATE_REFERENCE } from '@/lib/channels/shared-approved-template-reference';
import { MetaApiError } from '@/lib/channels/meta-api-error';

const LW13 = reopenRefusedText('late');
const LW13R = reopenRefusedText('payment_review');
const WA622 = { code: 'WA622', message: 'late_payment_reopen_blocked: late' };
const WA622R = { code: 'WA622', message: 'late_payment_reopen_blocked: payment_review' };

const isUpdate = (ops: Op[]) => ops.some(o => o.m === 'update');
const has = (ops: Op[], m: string, ...a: unknown[]) => ops.some(o => o.m === m && JSON.stringify(o.a) === JSON.stringify(a));
const updates = (table = 'orders') => h.calls.filter(c => c.table === table && isUpdate(c.ops));

function post(url: string, body: unknown) {
  return new NextRequest(`https://app.test${url}`, { method: 'POST', body: JSON.stringify(body), headers: { 'content-type': 'application/json' } });
}

/** Route handlers always return a response; narrows the inferred `| undefined` away so a
 *  missing response fails loudly here instead of surfacing as `.status` of undefined. */
function must<T>(value: T | undefined): T {
  if (value === undefined) throw new Error('route handler returned no response');
  return value;
}

function noMessageSent() {
  expect(h.resolverBuilt).toBe(0);
  expect(h.resolve).not.toHaveBeenCalled();
  expect(h.sendTemplate).not.toHaveBeenCalled();
  expect(h.sendText).not.toHaveBeenCalled();
  expect(h.sendOrEmail).not.toHaveBeenCalled();
}

function orderNotificationFixtures(full = false, inventory: 'approved' | 'empty' | 'rejected' = 'approved') {
  const channel = { id: 'channel', channel_type: 'shared', business_id: null, provider: 'meta_cloud', is_active: true,
    connection_status: 'active', connection_method: 'shared', waba_id: '1234', phone_number_id: '5678',
    meta_access_token: 'synthetic-token', meta_token_expires_at: null };
  const business = { id: 'biz-1', name: 'Mama Put', status: 'active', country_code: 'NG', assigned_channel_id: channel.id };
  const template = (full ? SHARED_APPROVED_TEMPLATE_REFERENCE : WAAIIO_TEMPLATES).find(template => template.name === 'order_status_update')!;
  h.resolve.mockResolvedValue({ channel, sender: { sendTemplate: h.sendTemplate, sendText: h.sendText },
    cloud: { getTemplates: async () => ({ data: inventory === 'empty' ? [] : [{ ...template, id: '1', status: inventory === 'approved' ? 'APPROVED' : 'REJECTED' }] }) } });
  if (full) Object.assign(h.db as object, { auth: { admin: { getUserById: async () => ({ data: { user: {
    id: 'customer-1', phone: '2348011111111', phone_confirmed_at: '2026-12-01',
  } }, error: null }) } } });
  return { channel, business };
}

beforeEach(() => {
  h.db = makeDb();
  h.calls = [];
  h.handler = () => ({ data: null, error: null });
  h.rpc = vi.fn(async () => ({ data: { status: 'ok' }, error: null }));
  h.user = { id: 'user-1' };
  h.guard = { allowed: true };
  h.admin = { userId: 'admin-1', sessionId: 'sess-1', role: 'admin' };
  h.requiredRoles = [];
  h.sendTemplate = vi.fn(async () => ({ success: true, messageId: 'wamid.synthetic-template' }));
  h.sendText = vi.fn(async () => ({ success: true, messageId: 'wamid.synthetic-text' }));
  h.resolve = vi.fn(async () => ({ sender: { sendTemplate: h.sendTemplate, sendText: h.sendText } }));
  h.resolverBuilt = 0;
  h.fireOrderStatusAutomation.mockReset();
  h.sendOrEmail = vi.fn(async () => ({}));
  h.findCustomerEmail = vi.fn(async () => null);
  h.sendEmail.mockReset().mockResolvedValue({ success: true, id: 'email-synthetic' });
  h.initializePayment = vi.fn(async () => ({ url: 'https://pay.test/x' }));
});

// ── 1. update-status ──────────────────────────────────────────────────────────
describe('POST /api/orders/update-status — L4 reopen refusal', () => {
  const order = { id: 'o1', reference_code: 'WA-OR-1', delivery_phone: '+2348011111111', business_id: 'biz-1', status: 'cancelled', payment_due: null };
  const script = (updateError: Res['error'], full = false, window: 'open' | 'closed' | 'unknown' | 'foreign_chat' = 'closed', inventory: 'approved' | 'empty' | 'rejected' = 'approved', losesCas = false) => {
    let updated = false;
    const { channel, business } = orderNotificationFixtures(full, inventory);
    h.handler = (table, ops) => {
      if (table === 'orders' && isUpdate(ops)) { updated = !updateError; return { data: updateError ? null : losesCas ? [] : [{ id: order.id }], error: updateError }; }
      if (table === 'orders') return { data: updated ? { ...order, status: 'processing', user_id: 'customer-1', total_amount: 1000, channel: 'whatsapp' } : order, error: null };
      if (table === 'businesses') return { data: business, error: null };
      if (table === 'whatsapp_channels') return { data: channel, error: null };
      if (table === 'countries') return { data: { currency_code: 'NGN', is_active: true }, error: null };
      if (table === 'customer_profiles') return { data: [{ name: 'Ada' }], error: null };
      if (table === 'whatsapp_inbound_receipts') return window === 'unknown' ? { data: null, error: { message: 'test read denied' } }
        : { data: window === 'closed' ? null : { provider_timestamp: new Date(Date.now() - 60_000).toISOString() }, error: null };
      if (table === 'bot_sessions') return { data: window === 'open' ? [{ conversation_log: [{ role: 'user', timestamp: new Date(Date.now() - 60_000).toISOString() }] }] : [], error: null };
      return { data: null, error: null };
    };
  };
  const call = () => updateStatus(post('/api/orders/update-status', { orderId: 'o1', businessId: 'biz-1', status: 'processing' }));

  it('WA622 (late) → 409 with LW13 and code late_payment; no customer message', async () => {
    script(WA622);
    const res = await call();
    expect(res.status).toBe(409);
    expect(await res.json()).toEqual({ error: LW13, code: 'late_payment' });
    expect(updates()).toHaveLength(1);
    noMessageSent();
  });

  it('WA622 (payment_review) → 409 with LW13r', async () => {
    script(WA622R);
    const res = await call();
    expect(res.status).toBe(409);
    expect(await res.json()).toEqual({ error: LW13R, code: 'late_payment' });
    noMessageSent();
  });

  it('any other update error → 500, no message', async () => {
    script({ code: '23514', message: 'check violation' });
    const res = await call();
    expect(res.status).toBe(500);
    expect((await res.json()).code).toBeUndefined();
    noMessageSent();
  });

  it('success path still updates and notifies the customer', async () => {
    script(null);
    const res = await call();
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ success: true, notified: true });
    const up = updates()[0];
    expect(has(up.ops, 'update', { status: 'processing' })).toBe(true);
    expect(has(up.ops, 'eq', 'id', 'o1')).toBe(true);
    expect(h.sendTemplate).toHaveBeenCalledWith(expect.objectContaining({ to: '2348011111111', templateName: 'order_status_update' }));
  });

  it('sends the full approved variant only with the existing verified customer and total', async () => {
    script(null, true);
    const res = await call();
    expect(await res.json()).toEqual({ success: true, notified: true });
    expect(h.sendTemplate).toHaveBeenCalledWith({ to: '2348011111111', templateName: 'order_status_update', languageCode: 'en_US', messageCategory: 'utility', noRetry: true,
      templateParams: ['Ada', 'Mama Put', 'processing', 'WA-OR-1', formatCurrencyCode(1000, 'NGN')] });
  });

  it('a concurrent same-status write loser makes no notification or automation calls', async () => {
    script(null, false, 'open', 'approved', true);
    expect(await (await call()).json()).toEqual({ success: true, notified: false });
    expect(updates()).toHaveLength(1);
    noMessageSent();
    expect(h.fireOrderStatusAutomation).not.toHaveBeenCalled();
    expect(h.sendEmail).not.toHaveBeenCalled();
  });

  async function useActualFallback() {
    const actual = await vi.importActual<typeof import('@/lib/channels/send-or-email')>('@/lib/channels/send-or-email');
    h.sendOrEmail.mockImplementation(actual.sendOrEmail);
  }

  it.each([['empty', 'open'], ['rejected', 'open'], ['empty', 'closed'], ['rejected', 'closed']] as const)(
    'no valid template (%s inventory, %s window) permits only open service text', async (inventory, window) => {
      script(null, false, window, inventory);
      await useActualFallback();
      expect(await (await call()).json()).toEqual({ success: true, notified: window === 'open' });
      expect(h.sendTemplate).not.toHaveBeenCalled();
      if (window === 'open') expect(h.sendText).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ messageCategory: 'service', noRetry: true }));
      else expect(h.sendText).not.toHaveBeenCalled();
    });

  it.each([132000, 132012])('only falls back to admitted service text after typed technical template rejection %s in current window', async code => {
    script(null, false, 'open');
    await useActualFallback();
    h.sendTemplate.mockRejectedValueOnce(new MetaApiError('synthetic template refusal', 400, code));
    expect(await (await call()).json()).toEqual({ success: true, notified: true });
    expect(h.sendTemplate).toHaveBeenCalledWith(expect.objectContaining({ messageCategory: 'utility', noRetry: true }));
    expect(h.sendText).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ to: '2348011111111', messageCategory: 'service', noRetry: true }));
    expect(h.calls.some(c => c.table === 'bot_sessions' && has(c.ops, 'eq', 'business_id', 'biz-1') && has(c.ops, 'eq', 'session_data->>_inbound_channel_id', 'channel'))).toBe(true);
  });

  it.each(['closed', 'unknown', 'foreign_chat'] as const)('refuses provider text fallback for %s window and preserves independent accepted email', async window => {
    script(null, false, window);
    await useActualFallback();
    h.findCustomerEmail.mockResolvedValue('synthetic@example.invalid');
    h.sendTemplate.mockRejectedValueOnce(new MetaApiError('synthetic template refusal', 400, 132000));
    expect(await (await call()).json()).toEqual({ success: true, notified: true });
    expect(h.sendText).not.toHaveBeenCalled();
    expect(h.sendEmail).toHaveBeenCalledOnce();
  });

  it.each([
    new Error('Financial authorization denied: insufficient_allowance_balance'),
    new Error('Messaging suspended'),
    new MetaApiError('synthetic rate limit', 429, 130429),
    new MetaApiError('synthetic account refusal', 400, 131031),
    new MetaApiError('synthetic quality/policy refusal', 400, 132007),
    new MetaApiError('synthetic unavailable template', 400, 132001),
    new MetaApiError('synthetic unknown', 500, 131000),
    new Error('Network error: ECONNRESET'),
  ])('does not downgrade a denied or uncertain template send even with an open window (case %#)', async error => {
    script(null, false, 'open');
    await useActualFallback();
    h.sendTemplate.mockRejectedValueOnce(error);
    expect(await (await call()).json()).toEqual({ success: true, notified: false });
    expect(h.sendTemplate).toHaveBeenCalledOnce();
    expect(h.sendText).not.toHaveBeenCalled();
  });

  it.each([{ success: false }, { success: true }, { success: true, messageId: 'wamid.' }, { success: true, messageId: 'invalid' }])('does not retry or text-fallback without actual template acceptance (case %#)', async result => {
    script(null, false, 'open');
    await useActualFallback();
    h.sendTemplate.mockResolvedValueOnce(result);
    expect(await (await call()).json()).toEqual({ success: true, notified: false });
    expect(h.sendTemplate).toHaveBeenCalledOnce();
    expect(h.sendText).not.toHaveBeenCalled();
  });

  it('does not use a stale email address if current association changes before fallback', async () => {
    script(null, false, 'closed');
    await useActualFallback();
    h.findCustomerEmail.mockResolvedValueOnce('old@example.invalid').mockResolvedValueOnce('changed@example.invalid');
    h.sendTemplate.mockRejectedValueOnce(new Error('Financial authorization denied: insufficient_allowance_balance'));
    expect(await (await call()).json()).toEqual({ success: true, notified: false });
    expect(h.sendText).not.toHaveBeenCalled();
    expect(h.sendEmail).not.toHaveBeenCalled();
  });
});

// ── 2. bulk-update-status ─────────────────────────────────────────────────────
describe('POST /api/orders/bulk-update-status — L4 refused list', () => {
  const orders = [
    { id: 'c-late', reference_code: 'WA-1', delivery_phone: '2340001', status: 'cancelled', payment_due: null },
    { id: 'c-review', reference_code: 'WA-2', delivery_phone: '2340002', status: 'cancelled', payment_due: null },
    { id: 'c-free', reference_code: 'WA-3', delivery_phone: '2340003', status: 'cancelled', payment_due: null },
    { id: 'p-open', reference_code: 'WA-4', delivery_phone: '2340004', status: 'confirmed', payment_due: null },
  ];
  const held = [
    { order_id: 'c-late', kind: 'late' },
    { order_id: 'c-review', kind: 'payment_review' },
  ];
  const script = (opts: { lateErr?: Res['error']; updateErr?: Res['error'] } = {}) => {
    h.handler = (table, ops) => {
      if (table === 'orders' && isUpdate(ops)) return { data: null, error: opts.updateErr ?? null };
      if (table === 'orders') return { data: orders, error: null };
      if (table === 'late_payments') return opts.lateErr ? { data: null, error: opts.lateErr } : { data: held, error: null };
      if (table === 'businesses') return { data: { name: 'Mama Put' }, error: null };
      return { data: null, error: null };
    };
  };
  const call = () => bulkUpdate(post('/api/orders/bulk-update-status', {
    orderIds: orders.map(o => o.id), businessId: 'biz-1', status: 'processing',
  }));

  it('skips cancelled orders with an open late / review case and lists them; others update', async () => {
    script();
    const res = await call();
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.refused).toEqual([
      { id: 'c-late', reference_code: 'WA-1', message: LW13 },
      { id: 'c-review', reference_code: 'WA-2', message: LW13R },
    ]);
    expect(body.updated).toBe(2);
    const up = updates();
    expect(up).toHaveLength(1);
    expect(has(up[0].ops, 'in', 'id', ['c-free', 'p-open'])).toBe(true);
    expect(has(up[0].ops, 'eq', 'business_id', 'biz-1')).toBe(true);
    // The late_payments check is limited to cancelled ids, the two shop-visible kinds and unresolved states.
    const lp = h.calls.find(c => c.table === 'late_payments')!;
    expect(has(lp.ops, 'in', 'order_id', ['c-late', 'c-review', 'c-free'])).toBe(true);
    expect(has(lp.ops, 'in', 'kind', ['late', 'payment_review'])).toBe(true);
    expect(has(lp.ops, 'in', 'state', ['open', 'refund_started'])).toBe(true);
    // Refused orders get no customer message.
    const sentTo = h.sendText.mock.calls.map(c => (c[0] as { to: string }).to).sort();
    expect(sentTo).toEqual(['2340003', '2340004']);
  });

  it('a late case wins over a review case on the same order (LW13)', async () => {
    script();
    held.push({ order_id: 'c-review', kind: 'late' });
    try {
      const body = await (await call()).json();
      expect(body.refused.find((r: { id: string }) => r.id === 'c-review').message).toBe(LW13);
    } finally { held.pop(); }
  });

  it('all refused → nothing updated, refused listed', async () => {
    h.handler = (table, ops) => {
      if (table === 'orders' && isUpdate(ops)) return { data: null, error: null };
      if (table === 'orders') return { data: orders.slice(0, 2), error: null };
      if (table === 'late_payments') return { data: held, error: null };
      return { data: null, error: null };
    };
    const res = await bulkUpdate(post('/api/orders/bulk-update-status', { orderIds: ['c-late', 'c-review'], businessId: 'biz-1', status: 'processing' }));
    const body = await res.json();
    expect(body).toMatchObject({ success: true, updated: 0, notified: 0 });
    expect(body.refused).toHaveLength(2);
    expect(updates()).toHaveLength(0);
    noMessageSent();
  });

  it('a WA622 from the bulk update (race) → 409 with LW13, no messages', async () => {
    script({ updateErr: WA622 });
    const res = await call();
    expect(res.status).toBe(409);
    expect(await res.json()).toEqual({ error: LW13, code: 'late_payment' });
    noMessageSent();
  });

  it('a late_payments read error → 500 and nothing updated', async () => {
    script({ lateErr: { code: '57014', message: 'timeout' } });
    const res = await call();
    expect(res.status).toBe(500);
    expect(updates()).toHaveLength(0);
    noMessageSent();
  });

  it('no cancelled orders → no late_payments read', async () => {
    h.handler = (table, ops) => {
      if (table === 'orders' && isUpdate(ops)) return { data: null, error: null };
      if (table === 'orders') return { data: [orders[3]], error: null };
      return { data: null, error: null };
    };
    const res = await bulkUpdate(post('/api/orders/bulk-update-status', { orderIds: ['p-open'], businessId: 'biz-1', status: 'processing' }));
    expect((await res.json()).refused).toEqual([]);
    expect(h.calls.some(c => c.table === 'late_payments')).toBe(false);
  });
});

// ── 3. request-balance ────────────────────────────────────────────────────────
describe('POST /api/orders/request-balance — L4 reopen refusal', () => {
  const order = { id: 'o1', reference_code: 'WA-OR-1', business_id: 'biz-1', user_id: null, total_amount: 10000, balance_amount: 4000, balance_paid_at: null, delivery_phone: '+2348011111111', status: 'cancelled', payment_due: null };
  const script = (updateError: Res['error']) => {
    h.handler = (table, ops) => {
      if (table === 'orders' && isUpdate(ops)) return { data: null, error: updateError };
      if (table === 'orders') return { data: order, error: null };
      if (table === 'businesses') return { data: { id: 'biz-1', name: 'Mama Put', country_code: 'NG' }, error: null };
      return { data: null, error: null };
    };
  };
  const call = () => requestBalance(post('/api/orders/request-balance', { order_id: 'o1', business_id: 'biz-1' }));

  it('WA622 → 409 LW13; no payment link and no WhatsApp', async () => {
    script(WA622);
    const res = await call();
    expect(res.status).toBe(409);
    expect(await res.json()).toEqual({ error: LW13, code: 'late_payment' });
    expect(h.initializePayment).not.toHaveBeenCalled();
    noMessageSent();
  });

  it('WA622 (payment_review) → 409 LW13r', async () => {
    script(WA622R);
    const res = await call();
    expect(res.status).toBe(409);
    expect((await res.json()).error).toBe(LW13R);
    expect(h.initializePayment).not.toHaveBeenCalled();
  });

  it('other update error → 500 and no link', async () => {
    script({ code: '08006', message: 'connection failure' });
    const res = await call();
    expect(res.status).toBe(500);
    expect(h.initializePayment).not.toHaveBeenCalled();
    noMessageSent();
  });

  it('success still makes the link and sends it', async () => {
    script(null);
    const res = await call();
    expect(res.status).toBe(200);
    expect((await res.json()).paymentUrl).toBe('https://pay.test/x');
    expect(h.initializePayment).toHaveBeenCalledTimes(1);
    expect(h.sendText).toHaveBeenCalledTimes(1);
  });
});

// ── 3b. tracking (A P3-1) ─────────────────────────────────────────────────────
describe('POST /api/orders/tracking — L4 reopen refusal', () => {
  const order = { id: 'o1', reference_code: 'WA-OR-1', delivery_phone: '+2348011111111', business_id: 'biz-1', status: 'cancelled', payment_due: null };
  const script = (updateError: Res['error'], full = false, trackingOverride: Record<string, string> = {}, open = false, inventory: 'approved' | 'empty' | 'rejected' = 'approved') => {
    let updated = false;
    const { channel, business } = orderNotificationFixtures(full, inventory);
    h.handler = (table, ops) => {
      if (table === 'orders' && isUpdate(ops)) { updated = !updateError; return { data: null, error: updateError }; }
      if (table === 'orders') return { data: updated ? { ...order, status: 'shipped', user_id: 'customer-1', total_amount: 1000, channel: 'whatsapp', shipping_carrier: 'GIG', tracking_number: 'T1', ...trackingOverride } : order, error: null };
      if (table === 'businesses') return { data: business, error: null };
      if (table === 'whatsapp_channels') return { data: channel, error: null };
      if (table === 'countries') return { data: { currency_code: 'NGN', is_active: true }, error: null };
      if (table === 'customer_profiles') return { data: [{ name: 'Ada' }], error: null };
      if (table === 'whatsapp_inbound_receipts') return { data: open ? { provider_timestamp: new Date(Date.now() - 60_000).toISOString() } : null, error: null };
      if (table === 'bot_sessions') return { data: open ? [{ conversation_log: [{ role: 'user', timestamp: new Date(Date.now() - 60_000).toISOString() }] }] : [], error: null };
      return { data: null, error: null };
    };
  };
  const call = () => tracking(post('/api/orders/tracking', { orderId: 'o1', businessId: 'biz-1', shippingCarrier: 'GIG', trackingNumber: 'T1' }));

  it('WA622 (late) → 409 with LW13 and code late_payment; no "shipped" message', async () => {
    script(WA622);
    const res = await call();
    expect(res.status).toBe(409);
    expect(await res.json()).toEqual({ error: LW13, code: 'late_payment' });
    expect(updates()).toHaveLength(1);
    expect(has(updates()[0].ops, 'eq', 'business_id', 'biz-1')).toBe(true);
    noMessageSent();
  });

  it('WA622 (payment_review) → 409 with LW13r; no message', async () => {
    script(WA622R);
    const res = await call();
    expect(res.status).toBe(409);
    expect(await res.json()).toEqual({ error: LW13R, code: 'late_payment' });
    noMessageSent();
  });

  it('any other update error → 500, no message', async () => {
    script({ code: '23514', message: 'check violation' });
    const res = await call();
    expect(res.status).toBe(500);
    expect((await res.json()).code).toBeUndefined();
    noMessageSent();
  });

  it('success still marks it shipped and tells the customer', async () => {
    script(null);
    const res = await call();
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ success: true });
    expect(updates()[0].ops.some(o => o.m === 'update' && (o.a[0] as { status?: string }).status === 'shipped')).toBe(true);
    expect(h.sendTemplate).toHaveBeenCalledWith(expect.objectContaining({ to: '2348011111111', templateName: 'order_status_update' }));
  });

  it('uses the full approved template when the tracking update recipient is the verified buyer', async () => {
    script(null, true);
    const res = await call();
    expect(await res.json()).toEqual({ success: true });
    expect(h.sendTemplate).toHaveBeenCalledWith({ to: '2348011111111', templateName: 'order_status_update', languageCode: 'en_US', messageCategory: 'utility', noRetry: true,
      templateParams: ['Ada', 'Mama Put', 'shipped', 'WA-OR-1', formatCurrencyCode(1000, 'NGN')] });
  });

  it.each(['shipping_carrier', 'tracking_number'])('preserves the successful update without a stale notification if %s changes before dispatch', async field => {
    script(null, true, { [field]: 'NEW' });
    const res = await call();
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ success: true });
    expect(updates()).toHaveLength(1);
    expect(h.sendTemplate).not.toHaveBeenCalled();
    expect(h.sendText).not.toHaveBeenCalled();
  });

  it.each([['empty', true], ['rejected', true], ['empty', false], ['rejected', false]] as const)(
    'no valid template (%s inventory, open=%s) permits only open service text', async (inventory, open) => {
      script(null, false, {}, open, inventory);
      expect(await (await call()).json()).toEqual({ success: true });
      expect(h.sendTemplate).not.toHaveBeenCalled();
      if (open) expect(h.sendText).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ messageCategory: 'service', noRetry: true }));
      else expect(h.sendText).not.toHaveBeenCalled();
    });

  it('passes explicit service category for a definitive template refusal in a proven open window', async () => {
    script(null, false, {}, true);
    h.sendTemplate.mockRejectedValueOnce(new MetaApiError('synthetic template refusal', 400, 132000));
    expect(await (await call()).json()).toEqual({ success: true });
    expect(h.sendTemplate).toHaveBeenCalledWith(expect.objectContaining({ messageCategory: 'utility', noRetry: true }));
    expect(h.sendText).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ messageCategory: 'service', noRetry: true }));
  });

  it('does not send text after financial admission refusal even in a proven open window', async () => {
    script(null, false, {}, true);
    h.sendTemplate.mockRejectedValueOnce(new Error('Financial authorization denied: insufficient_allowance_balance'));
    expect(await (await call()).json()).toEqual({ success: true });
    expect(h.sendText).not.toHaveBeenCalled();
  });
});

// ── 4. orders/[id]/late-payment ───────────────────────────────────────────────
describe('/api/orders/[id]/late-payment — shop panel and Acknowledge', () => {
  const ORDER = 'order-77';
  const params = { params: Promise.resolve({ id: ORDER }) };
  const base = { id: 'lp-1', kind: 'late', reason: 'order_closed', custody: 'merchant_own', amount: '5000.00', currency: 'NGN', state: 'open', created_at: '2026-12-10T00:00:00Z' };
  const script = (row: Record<string, unknown> | null, ack: unknown[] = [], errs: { lp?: Res['error']; ev?: Res['error'] } = {}) => {
    h.handler = (table) => {
      if (table === 'late_payments') return errs.lp ? { data: null, error: errs.lp } : { data: row, error: null };
      if (table === 'late_payment_events') return errs.ev ? { data: null, error: errs.ev } : { data: ack, error: null };
      return { data: null, error: null };
    };
  };
  const get = async (biz = 'biz-1') => must(await panelGet(new NextRequest(`https://app.test/api/orders/${ORDER}/late-payment?businessId=${biz}`), params));
  const expectedText = (kind: 'late' | 'payment_review', reason: string, custody: string) =>
    orderPanelText(kind, reason as never, custody as never, { amount: formatCurrencyCode(5000, 'NGN', 'en-NG'), date: lateDueDate(base.created_at) });

  it('GET needs a signed-in user (401)', async () => {
    h.user = null;
    script(base);
    expect((await get()).status).toBe(401);
    expect(h.calls).toHaveLength(0);
  });

  it('GET passes a capability denial through', async () => {
    h.guard = { allowed: false, denial: { error: 'Not allowed', code: 'capability_disabled' }, status: 403 };
    script(base);
    const res = await get();
    expect(res.status).toBe(403);
    expect(await res.json()).toEqual({ error: 'Not allowed', code: 'capability_disabled' });
    expect(h.calls).toHaveLength(0);
  });

  it('GET without businessId → 400', async () => {
    const res = must(await panelGet(new NextRequest(`https://app.test/api/orders/${ORDER}/late-payment`), params));
    expect(res.status).toBe(400);
  });

  it('GET with no case → { panel: null }', async () => {
    script(null);
    expect(await (await get()).json()).toEqual({ panel: null });
  });

  it('GET a late case: LW11 text, Acknowledge offered, reads scoped by business and order', async () => {
    script(base);
    const body = await (await get()).json();
    expect(body.panel.text).toBe(expectedText('late', 'order_closed', 'merchant_own'));
    expect(body.panel.text).toContain('Payment for a closed order');
    expect(body.panel.text).toContain('Paystack');
    expect(body.panel).toMatchObject({ status: null, canAcknowledge: true, acknowledged: false });
    const lp = h.calls.find(c => c.table === 'late_payments')!;
    expect(has(lp.ops, 'eq', 'order_id', ORDER)).toBe(true);
    expect(has(lp.ops, 'eq', 'business_id', 'biz-1')).toBe(true);
    expect(has(lp.ops, 'in', 'kind', ['late', 'payment_review'])).toBe(true);
    const ev = h.calls.find(c => c.table === 'late_payment_events')!;
    expect(has(ev.ops, 'eq', 'late_payment_id', 'lp-1')).toBe(true);
    expect(has(ev.ops, 'eq', 'role', 'shop')).toBe(true);
    expect(has(ev.ops, 'eq', 'reason', 'acknowledged')).toBe(true);
  });

  it.each([
    ['late', 'paid_by_transfer', 'waaiio_held'],
    ['late', 'order_closed', 'unknown'],
    ['late', 'paid_online', 'merchant_split'],
    ['payment_review', 'two_orders', 'unknown'],
  ] as const)('GET %s/%s/%s: text matches LW11 and no raw custody value is returned', async (kind, reason, custody) => {
    script({ ...base, kind, reason, custody });
    const res = await get();
    const raw = await res.text();
    expect(JSON.parse(raw).panel.text).toBe(expectedText(kind, reason, custody));
    for (const c of ['merchant_own', 'merchant_split', 'waaiio_held', 'unknown', 'custody']) expect(raw).not.toContain(c);
  });

  it('GET: already acknowledged by the shop → canAcknowledge false, acknowledged true', async () => {
    script(base, [{ id: 'ev-1' }]);
    const body = await (await get()).json();
    expect(body.panel).toMatchObject({ canAcknowledge: false, acknowledged: true });
  });

  it('GET: refund_started is still open, with the full LW11 text', async () => {
    script({ ...base, state: 'refund_started' });
    const body = (await (await get()).json()).panel;
    expect(body).toMatchObject({ canAcknowledge: true, status: null });
    expect(body.text).toBe(expectedText('late', 'order_closed', 'merchant_own'));
  });

  // B P2 / A P3-4: a settled case must never tell the shop to refund (again).
  it.each([
    ['closed_by_hand', 'Closed by hand'],
    ['refunded', 'Refunded'],
  ] as const)('GET %s: status line only, no LW11 text and no refund advice', async (state, statusText) => {
    for (const [kind, reason, custody] of [
      ['late', 'order_closed', 'merchant_own'],
      ['late', 'paid_by_transfer', 'merchant_own'],
      ['late', 'paid_online', 'merchant_split'],
      ['late', 'order_closed', 'waaiio_held'],
      ['late', 'order_closed', 'unknown'],
      ['payment_review', 'two_orders', 'unknown'],
    ] as const) {
      script({ ...base, state, kind, reason, custody }, [{ id: 'ev-1' }]);
      const raw = await (await get()).text();
      const panel = JSON.parse(raw).panel;
      expect(panel).toEqual({ text: null, status: statusText, canAcknowledge: false, acknowledged: true });
      for (const words of ['Paystack', 'refund', 'Refund it', 'Waaiio will contact you', 'Waaiio holds', 'being checked', 'Not a sale', 'not a sale']) {
        expect(raw).not.toContain(words);
      }
    }
    expect(LU6).toBe('Closed by hand');
    expect(REFUNDED_STATUS).toBe('Refunded');
  });

  it('GET: a read error is a 500, not an empty panel', async () => {
    script(base, [], { lp: { code: '57014', message: 'x' } });
    expect((await get()).status).toBe(500);
    script(base, [], { ev: { code: '57014', message: 'x' } });
    expect((await get()).status).toBe(500);
  });

  const ack = async (body: unknown) => must(await panelPost(post(`/api/orders/${ORDER}/late-payment`, body), params));

  it('POST calls svc_late_payment_acknowledge as the shop, with the user and the body business', async () => {
    script(base);
    const res = await ack({ businessId: 'biz-9', actor: 'someone-else' });
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ success: true, result: 'ok' });
    expect(h.rpc).toHaveBeenCalledTimes(1);
    expect(h.rpc).toHaveBeenCalledWith('svc_late_payment_acknowledge', {
      p_record_id: 'lp-1', p_actor: 'user-1', p_role: 'shop', p_business_id: 'biz-9',
    });
    const lp = h.calls.find(c => c.table === 'late_payments')!;
    expect(has(lp.ops, 'eq', 'business_id', 'biz-9')).toBe(true);
  });

  it('POST: rpc error → 500', async () => {
    script(base);
    h.rpc = vi.fn(async () => ({ data: null, error: { code: 'P0001', message: 'late_ack_refused: not_open' } }));
    expect((await ack({ businessId: 'biz-1' })).status).toBe(500);
  });

  it('POST: no case → 404 and no rpc', async () => {
    script(null);
    expect((await ack({ businessId: 'biz-1' })).status).toBe(404);
    expect(h.rpc).not.toHaveBeenCalled();
  });

  it('POST: auth required and the guard applies', async () => {
    script(base);
    h.user = null;
    expect((await ack({ businessId: 'biz-1' })).status).toBe(401);
    h.user = { id: 'user-1' };
    h.guard = { allowed: false, denial: { error: 'no' }, status: 403 };
    expect((await ack({ businessId: 'biz-1' })).status).toBe(403);
    expect(h.rpc).not.toHaveBeenCalled();
  });
});

// ── 5. admin/late-payments/[id] ───────────────────────────────────────────────
describe('POST /api/admin/late-payments/[id] — admin actions', () => {
  const ID = '3f1c2b9a-1111-4222-8333-444455556666';
  const STEP = '9a8b7c6d-1111-4222-8333-444455556666';
  const call = (body: unknown, id = ID) => adminPost(post(`/api/admin/late-payments/${id}`, body), { params: Promise.resolve({ id }) });
  const common = { p_record_id: ID, p_admin_id: 'admin-1', p_session_id: 'sess-1', p_step_up_id: STEP };
  const spoof = { adminId: 'evil', userId: 'evil', sessionId: 'evil-sess', p_admin_id: 'evil' };

  it('role per action: admin only for changes, admin+finance for acknowledge', async () => {
    await call({ action: 'hand_close', result: 'no_action', reason: 'xyz', stepUpId: STEP });
    await call({ action: 'reclassify', newKind: 'late', reason: 'xyz', stepUpId: STEP });
    await call({ action: 'correct_custody', custody: 'merchant_own', providerReference: 'r', reason: 'xyz', stepUpId: STEP });
    await call({ action: 'acknowledge' });
    expect(h.requiredRoles).toEqual([['admin'], ['admin'], ['admin'], ['admin', 'finance']]);
  });

  it('403 when requirePlatformAdmin refuses; no rpc', async () => {
    h.admin = null;
    for (const body of [{ action: 'hand_close', stepUpId: STEP }, { action: 'acknowledge' }]) {
      expect((await call(body)).status).toBe(403);
    }
    expect(h.rpc).not.toHaveBeenCalled();
  });

  it('non-UUID id → 404', async () => {
    expect((await call({ action: 'acknowledge' }, 'not-a-uuid')).status).toBe(404);
    expect(h.rpc).not.toHaveBeenCalled();
  });

  it.each(['hand_close', 'reclassify', 'correct_custody'])('%s: missing / invalid stepUpId → 403 step_up_required, no rpc', async (action) => {
    for (const stepUpId of [undefined, 'nope', 42]) {
      const res = await call({ action, stepUpId, result: 'no_action', newKind: 'late', custody: 'merchant_own', providerReference: 'r', reason: 'xyz' });
      expect(res.status).toBe(403);
      expect((await res.json()).code).toBe('step_up_required');
    }
    expect(h.rpc).not.toHaveBeenCalled();
  });

  it('a step-up action without an admin session → 403 step_up_required', async () => {
    h.admin = { userId: 'admin-1', sessionId: undefined, role: 'admin' };
    const res = await call({ action: 'reclassify', newKind: 'late', reason: 'xyz', stepUpId: STEP });
    expect(res.status).toBe(403);
    expect(h.rpc).not.toHaveBeenCalled();
  });

  it('hand_close: rpc args from the admin token, body ids ignored', async () => {
    const res = await call({ action: 'hand_close', result: 'money_returned', reference: 'RF-1', refundDate: '2026-12-12', reason: 'Shop refunded', stepUpId: STEP, ...spoof });
    expect(res.status).toBe(200);
    expect(h.rpc).toHaveBeenCalledWith('svc_late_payment_hand_close', {
      ...common, p_result: 'money_returned', p_reference: 'RF-1', p_refund_date: '2026-12-12', p_reason: 'Shop refunded',
    });
  });

  it('hand_close no_action: missing reference/date sent as null', async () => {
    await call({ action: 'hand_close', result: 'no_action', reason: 'Nothing to do', stepUpId: STEP });
    expect(h.rpc).toHaveBeenCalledWith('svc_late_payment_hand_close', {
      ...common, p_result: 'no_action', p_reference: null, p_refund_date: null, p_reason: 'Nothing to do',
    });
  });

  it.each(['12/12/2026', '2026-02-30', '2026-13-01', '2026-00-10', '2025-02-29', '2026-04-31', '2026-12-1'])(
    'hand_close: refundDate %s (not a real YYYY-MM-DD day) → 400, no rpc', async (refundDate) => {
      const res = await call({ action: 'hand_close', result: 'money_returned', reference: 'RF', refundDate, reason: 'xyz', stepUpId: STEP });
      expect(res.status).toBe(400);
      expect((await res.json()).error).toBe('Enter the refund date as YYYY-MM-DD.');
      expect(h.rpc).not.toHaveBeenCalled();
    });

  it.each(['2028-02-29', '2026-12-31', '2026-01-01'])('hand_close: real day %s is passed to the database', async (refundDate) => {
    await call({ action: 'hand_close', result: 'money_returned', reference: 'RF', refundDate, reason: 'xyz', stepUpId: STEP });
    expect(h.rpc).toHaveBeenCalledWith('svc_late_payment_hand_close', expect.objectContaining({ p_refund_date: refundDate }));
  });

  it('reclassify: rpc name and args', async () => {
    await call({ action: 'reclassify', newKind: 'late', reason: 'It was late', stepUpId: STEP, ...spoof });
    expect(h.rpc).toHaveBeenCalledWith('svc_late_payment_reclassify', { ...common, p_new_kind: 'late', p_reason: 'It was late' });
  });

  it('correct_custody: rpc name and args', async () => {
    await call({ action: 'correct_custody', custody: 'waaiio_held', providerReference: 'PSK-9', reason: 'Checked Paystack', stepUpId: STEP, ...spoof });
    expect(h.rpc).toHaveBeenCalledWith('svc_late_payment_correct_custody', {
      ...common, p_custody: 'waaiio_held', p_provider_reference: 'PSK-9', p_reason: 'Checked Paystack',
    });
  });

  it('acknowledge: no step-up needed; admin role and id from the token', async () => {
    h.admin = { userId: 'fin-1', sessionId: 'sess-2', role: 'finance' };
    const res = await call({ action: 'acknowledge', ...spoof });
    expect(res.status).toBe(200);
    expect(h.rpc).toHaveBeenCalledWith('svc_late_payment_acknowledge', {
      p_record_id: ID, p_actor: 'fin-1', p_role: 'admin', p_business_id: null,
    });
  });

  it('a DB refusal is mapped to plain words (400)', async () => {
    h.rpc = vi.fn(async () => ({ data: null, error: { code: 'P0001', message: 'late_hand_close_refused: custody_unknown' } }));
    const res = await call({ action: 'hand_close', result: 'no_action', reason: 'xyz', stepUpId: STEP });
    expect(res.status).toBe(400);
    expect(await res.json()).toEqual({ error: 'Correct who holds the money first.', code: 'late_hand_close_custody_unknown' });
  });

  it('step_up_stale → 403', async () => {
    h.rpc = vi.fn(async () => ({ data: null, error: { code: 'P0001', message: 'step_up_stale' } }));
    const res = await call({ action: 'reclassify', newKind: 'late', reason: 'xyz', stepUpId: STEP });
    expect(res.status).toBe(403);
    expect((await res.json()).code).toBe('step_up_stale');
  });

  it('an unknown DB error → 500', async () => {
    h.rpc = vi.fn(async () => ({ data: null, error: { code: 'XX000', message: 'boom' } }));
    const res = await call({ action: 'acknowledge' });
    expect(res.status).toBe(500);
    expect(h.rpc).toHaveBeenCalledTimes(1);
  });

  it('a deadlock (40P01) is retried, then succeeds', async () => {
    h.rpc = vi.fn()
      .mockResolvedValueOnce({ data: null, error: { code: '40P01', message: 'deadlock detected' } })
      .mockResolvedValueOnce({ data: { status: 'closed' }, error: null });
    const res = await call({ action: 'hand_close', result: 'no_action', reason: 'xyz', stepUpId: STEP });
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ success: true, status: 'closed' });
    expect(h.rpc).toHaveBeenCalledTimes(2);
  });

  it('unknown action → 400, no rpc', async () => {
    const res = await call({ action: 'refund_now', stepUpId: STEP });
    expect(res.status).toBe(400);
    expect(h.rpc).not.toHaveBeenCalled();
  });

  it('invalid JSON → 400', async () => {
    const req = new NextRequest(`https://app.test/api/admin/late-payments/${ID}`, { method: 'POST', body: '{not json' });
    expect((await adminPost(req, { params: Promise.resolve({ id: ID }) })).status).toBe(400);
  });
});

describe('lib/payments/late-payment-admin', () => {
  it('lateAdminDbError maps each refusal family and status', async () => {
    const r1 = lateAdminDbError('late_reclassify_refused: not_found')!;
    expect(r1.status).toBe(404);
    expect(await r1.json()).toEqual({ error: 'Not found.', code: 'late_reclassify_not_found' });
    expect(lateAdminDbError('late_ack_refused: not_open')!.status).toBe(409);
    const r3 = lateAdminDbError('ERROR: late_custody_refused: already_known')!;
    expect(r3.status).toBe(400);
    expect((await r3.json()).error).toBe('Who holds the money is already known.');
    // An unlisted code still maps (400) and keeps the code as its words.
    expect(await lateAdminDbError('late_hand_close_refused: brand_new')!.json()).toEqual({ error: 'brand_new', code: 'late_hand_close_brand_new' });
    expect(lateAdminDbError('step_up_consumed')!.status).toBe(403);
    expect(lateAdminDbError('something else')).toBeNull();
    expect(lateAdminDbError(undefined)).toBeNull();
  });

  it('withLockRetry retries 40P01 / 40001 up to 3 times, then gives up with the last result', async () => {
    const lock = { data: null, error: { code: '40001', message: 'serialize' } };
    const fn = vi.fn(async () => lock);
    const out = await withLockRetry(fn, [0, 0, 0]);
    expect(fn).toHaveBeenCalledTimes(4); // first call + 3 retries
    expect(out).toBe(lock);
  });

  it('withLockRetry does not retry other errors or success', async () => {
    const other = vi.fn(async () => ({ data: null, error: { code: '23505', message: 'dup' } }));
    expect((await withLockRetry(other, [0, 0, 0])).error?.code).toBe('23505');
    expect(other).toHaveBeenCalledTimes(1);
    const ok = vi.fn(async () => ({ data: 1, error: null }));
    await withLockRetry(ok, [0, 0, 0]);
    expect(ok).toHaveBeenCalledTimes(1);
  });

  it('withLockRetry stops as soon as a retry succeeds', async () => {
    const fn = vi.fn()
      .mockResolvedValueOnce({ data: null, error: { code: '40P01' } })
      .mockResolvedValueOnce({ data: null, error: { code: '40001' } })
      .mockResolvedValueOnce({ data: 'done', error: null });
    const out = await withLockRetry(fn, [0, 0, 0]);
    expect(out).toEqual({ data: 'done', error: null });
    expect(fn).toHaveBeenCalledTimes(3);
  });
});
