/**
 * Issue #247 — Dispatch Boundary Behavioral Tests
 *
 * Proves actual provider-call counts and dispatch-barrier correctness.
 * These tests verify the notification dispatch path enforces:
 *   - At most ONE provider API call per logical revision
 *   - No automatic retry after dispatch barrier
 *   - No template-to-text fallback on ambiguous outcome
 *   - Deterministic preflight failures produce ZERO provider calls
 *   - Concurrent workers cannot issue duplicate external calls
 *   - New tracking revisions independently create notification intents
 */
import { describe, it, expect, vi, beforeEach } from 'vitest';
import { NextRequest } from 'next/server';
import { WAAIIO_TEMPLATES } from '@/lib/channels/provision-templates';
import { SHARED_APPROVED_TEMPLATE_REFERENCE } from '@/lib/channels/shared-approved-template-reference';

// ── Hoisted mocks (must be declared before vi.mock to survive hoisting) ──
const {
  mockSendTemplate,
  mockSendText,
  mockGetUser,
  mockGetOrderUser,
  mockServiceRpc,
  mockServiceFrom,
  mockResolveByBusinessId,
  MockChannelResolverImpl,
  mockRequireCapability,
  mockRateLimitResponseAsync,
  mockGetRateLimitKey,
} = vi.hoisted(() => ({
  mockSendTemplate: vi.fn(),
  mockSendText: vi.fn(),
  mockGetUser: vi.fn(),
  mockGetOrderUser: vi.fn(),
  mockServiceRpc: vi.fn(),
  mockServiceFrom: vi.fn(),
  mockResolveByBusinessId: vi.fn(),
  MockChannelResolverImpl: vi.fn(),
  mockRequireCapability: vi.fn(),
  mockRateLimitResponseAsync: vi.fn(),
  mockGetRateLimitKey: vi.fn(),
}));

// ── Track provider call counts ──
let providerCallCount = 0;

// ── Mock Supabase server client ──
vi.mock('@/lib/supabase/server', () => ({
  createClient: () =>
    Promise.resolve({
      auth: { getUser: mockGetUser },
      from: vi.fn(),
    }),
}));

// ── Mock Supabase service client ──
vi.mock('@/lib/supabase/service', () => ({
  createServiceClient: () => ({
    from: mockServiceFrom,
    rpc: mockServiceRpc,
    auth: { admin: { getUserById: mockGetOrderUser } },
  }),
}));

// ── Mock capability guard ──
vi.mock('@/lib/capabilities/api-guard', () => ({
  requireCapability: (...args: unknown[]) => mockRequireCapability(...args),
}));

// ── Mock rate limiter ──
vi.mock('@/lib/rate-limit', () => ({
  rateLimitResponseAsync: (...args: unknown[]) => mockRateLimitResponseAsync(...args),
  getRateLimitKey: (...args: unknown[]) => mockGetRateLimitKey(...args),
}));

// ── Mock logger ──
vi.mock('@/lib/logger', () => ({
  logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() },
}));

// ── Mock ChannelResolver with call-counting sender ──
vi.mock('@/lib/channels/channel-resolver', () => ({
  ChannelResolver: MockChannelResolverImpl,
}));

// ── Helpers ──
const USER = { id: 'user-1', email: 'test@example.com' };
const BIZ_ID = 'biz-1';
const ORDER_ID = 'order-1';
const NOTIF_ID = 'notif-dispatch-1';
const CLAIM_TOKEN = 'claim-token-dispatch-1';

function makeRequest(body: Record<string, unknown>) {
  return new NextRequest(
    new URL(`http://localhost:3000/api/orders/${ORDER_ID}/tracking`),
    {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
    },
  );
}

function chainable(result: { data: unknown; error: unknown }) {
  const chain: Record<string, unknown> = {};
  chain.select = vi.fn().mockReturnValue(chain);
  chain.eq = vi.fn().mockReturnValue(chain);
  chain.in = vi.fn().mockReturnValue(chain);
  chain.lt = vi.fn().mockReturnValue(chain);
  chain.gte = vi.fn().mockReturnValue(chain);
  chain.lte = vi.fn().mockReturnValue(chain);
  chain.order = vi.fn().mockReturnValue(chain);
  chain.limit = vi.fn().mockImplementation(() => Object.assign(chain, { then: (resolve: (value: unknown) => void) => resolve(result) }));
  chain.single = vi.fn().mockResolvedValue(result);
  chain.maybeSingle = vi.fn().mockResolvedValue(result);
  return chain;
}


function configurePreflight(sender: Record<string, unknown>, hasPhone: boolean, hasChannel: boolean,
  revision = 1, carrier = 'DHL', trackingNumber = 'DHL123') {
  const channel = { id: 'channel', country_code: 'NG', phone_number: '2348011111111', channel_type: 'shared',
    business_id: null, provider: 'meta_cloud', is_active: true, connection_status: 'active', connection_method: 'shared',
    waba_id: '1234', phone_number_id: '5678', meta_access_token: 'synthetic-token', meta_token_expires_at: null };
  const business = { id: BIZ_ID, name: 'Test Biz', status: 'active', country_code: 'NG', assigned_channel_id: channel.id, whatsapp_channel_id: null, wa_method: 'shared' };
  const order = { id: ORDER_ID, business_id: BIZ_ID, user_id: null as string | null, reference_code: 'ORD-001',
    delivery_phone: hasPhone ? '+2341234567890' : null, status: 'shipped', total_amount: 123, channel: 'whatsapp',
    tracking_revision: revision, shipping_carrier: carrier, tracking_number: trackingNumber };
  const legacy = WAAIIO_TEMPLATES.find(template => template.name === 'order_status_update')!;
  const inventory = vi.fn(async (): Promise<unknown> => ({ data: [{ ...legacy, id: '1', status: 'APPROVED' }] }));
  mockResolveByBusinessId.mockImplementation(async () => hasChannel ? { channel: { ...channel }, sender, cloud: {
    getTemplates: inventory,
  } } : null);
  const window = { open: true };
  const lookup = (table: string) => chainable({
    data: table === 'orders' ? { ...order } : table === 'businesses' ? { ...business } : table === 'whatsapp_channels' ? { ...channel }
      : table === 'whatsapp_inbound_receipts' && window.open ? { provider_timestamp: new Date(Date.now() - 60_000).toISOString() }
        : table === 'bot_sessions' && window.open ? [{ conversation_log: [{ role: 'user', timestamp: new Date(Date.now() - 60_000).toISOString() }] }] : null,
    error: null,
  });
  mockServiceFrom.mockReset().mockImplementation(lookup);
  return { order, channel, business, inventory, lookup, window };
}

/**
 * Sets up a full notification dispatch scenario.
 * Configures: update_order_tracking -> preflight DB lookups -> claim -> dispatch -> outcome
 */
function setupFullNotificationScenario(opts: {
  templateBehavior: 'success' | 'failure' | 'throw' | 'no_template';
  claimBehavior?: 'success' | 'fail';
  dispatchBehavior?: 'success' | 'fail';
  outcomePersistBehavior?: 'success' | 'fail' | 'rpc_reject';
  hasPhone?: boolean;
  hasChannel?: boolean;
}) {
  const {
    templateBehavior,
    claimBehavior = 'success',
    dispatchBehavior = 'success',
    outcomePersistBehavior = 'success',
    hasPhone = true,
    hasChannel = true,
  } = opts;

  providerCallCount = 0;
  mockSendTemplate.mockReset();
  mockSendText.mockReset();

  // Configure sender based on template behavior
  if (templateBehavior === 'success') {
    mockSendTemplate.mockImplementation(() => {
      providerCallCount++;
      return Promise.resolve({ success: true, messageId: 'wamid.tmpl-1' });
    });
  } else if (templateBehavior === 'failure') {
    mockSendTemplate.mockImplementation(() => {
      providerCallCount++;
      return Promise.resolve({ success: false });
    });
  } else if (templateBehavior === 'throw') {
    mockSendTemplate.mockImplementation(() => {
      providerCallCount++;
      throw new Error('Network error: ECONNRESET');
    });
  }

  mockSendText.mockImplementation(() => {
    providerCallCount++;
    return Promise.resolve({ success: true, messageId: 'wamid.text-1' });
  });

  const sender = templateBehavior === 'no_template'
    ? { sendText: mockSendText }
    : { sendTemplate: mockSendTemplate, sendText: mockSendText };

  const fixture = configurePreflight(sender, hasPhone, hasChannel, 1,
    templateBehavior === 'no_template' ? 'UPS' : 'DHL', templateBehavior === 'no_template' ? 'UPS999' : 'DHL123');

  // RPC sequence: update_order_tracking
  const rpcCalls: Array<{ data: unknown; error: unknown }> = [
    {
      data: {
        success: true,
        no_op: false,
        revision: 1,
        notification_id: NOTIF_ID,
        shipped_at: '2026-08-31T12:00:00Z',
      },
      error: null,
    },
  ];

  // Preflight failure: no RPC calls after update_order_tracking — notification stays pending.
  // Only proceed to claim/dispatch/outcome RPCs if preflight data is available.
  if (!hasPhone || !hasChannel) {
    // No additional RPCs — preflight_failed, notification remains in 'pending'
  } else {
    // claim
    if (claimBehavior === 'success') {
      rpcCalls.push({
        data: { success: true, claim_token: CLAIM_TOKEN },
        error: null,
      });
    } else {
      rpcCalls.push({
        data: { success: false, error: 'not_claimable' },
        error: null,
      });
      // No further RPCs after failed claim
      mockServiceRpc.mockReset();
      for (const call of rpcCalls) {
        mockServiceRpc.mockResolvedValueOnce(call);
      }
      return fixture;
    }

    // dispatch
    if (dispatchBehavior === 'success') {
      rpcCalls.push({ data: { success: true }, error: null });
    } else {
      rpcCalls.push({ data: { success: false }, error: null });
      mockServiceRpc.mockReset();
      for (const call of rpcCalls) {
        mockServiceRpc.mockResolvedValueOnce(call);
      }
      return fixture;
    }

    // record_tracking_notification_outcome
    if (outcomePersistBehavior === 'success') {
      rpcCalls.push({ data: { success: true }, error: null });
    } else if (outcomePersistBehavior === 'rpc_reject') {
      // RPC returns normally but with {success: false} (e.g. claim/state mismatch)
      rpcCalls.push({ data: { success: false, reason: 'invalid_state' }, error: null });
    } else {
      // Transport-level error
      rpcCalls.push({ data: null, error: { message: 'DB write failed', code: 'PGRST' } });
    }
  }

  mockServiceRpc.mockReset();
  for (const call of rpcCalls) {
    mockServiceRpc.mockResolvedValueOnce(call);
  }
  return fixture;
}

describe('Scoped recovery before the M360 dispatch barrier', () => {
  const params = { params: Promise.resolve({ id: ORDER_ID }) };
  const request = (notifyCustomer = true) => makeRequest({ businessId: BIZ_ID, carrier: 'DHL', trackingNumber: 'DHL123', notifyCustomer });

  function recoveredNotificationFixture(expired: boolean) {
    const f = configurePreflight({ sendTemplate: mockSendTemplate, sendText: mockSendText }, true, true);
    const notification = chainable({ data: expired ? { id: NOTIF_ID } : null, error: null });
    mockServiceFrom.mockImplementation((table: string) => table === 'order_tracking_notifications' ? notification : f.lookup(table));
    mockServiceRpc.mockResolvedValueOnce({ data: { success: true, no_op: true, revision: 1 }, error: null });
    return { ...f, notification };
  }

  it('recovers only an exact expired claiming intent after an authorized no-op', async () => {
    const f = recoveredNotificationFixture(true);
    mockServiceRpc.mockResolvedValueOnce({ data: { success: true, claim_token: CLAIM_TOKEN }, error: null })
      .mockResolvedValueOnce({ data: { success: true }, error: null }).mockResolvedValueOnce({ data: { success: true }, error: null });
    mockSendTemplate.mockResolvedValue({ success: true, messageId: 'wamid.recovered' });
    const result = await PATCH(request(), params);
    expect((await result.json()).notification.status).toBe('sent');
    expect(f.notification.eq).toHaveBeenCalledWith('business_id', BIZ_ID);
    expect(f.notification.eq).toHaveBeenCalledWith('order_id', ORDER_ID);
    expect(f.notification.eq).toHaveBeenCalledWith('revision', 1);
    expect(f.notification.eq).toHaveBeenCalledWith('status', 'claiming');
    expect(f.notification.lt).toHaveBeenCalledWith('lease_expires_at', expect.any(String));
    expect(mockServiceRpc).toHaveBeenNthCalledWith(2, 'claim_tracking_notification', { p_notification_id: NOTIF_ID, p_business_id: BIZ_ID });
    expect(mockSendTemplate).toHaveBeenCalledOnce();
    expect(mockSendText).not.toHaveBeenCalled();
    expect(f.inventory).toHaveBeenCalledOnce();
  });

  it('does not recover any row before expiry or in a terminal state', async () => {
    recoveredNotificationFixture(false); // The bounded expired/claiming query has no row.
    const result = await PATCH(request(), params);
    expect((await result.json()).notification.status).toBe('not_requested');
    expect(mockServiceRpc).toHaveBeenCalledOnce();
    expect(mockSendTemplate).not.toHaveBeenCalled();
  });

  it('never looks up an expired claim if notification was not requested', async () => {
    recoveredNotificationFixture(true);
    const result = await PATCH(request(false), params);
    expect((await result.json()).notification.status).toBe('not_requested');
    expect(mockServiceFrom).not.toHaveBeenCalledWith('order_tracking_notifications');
    expect(mockSendTemplate).not.toHaveBeenCalled();
  });

  it('leaves an intent pending without a claim when only a full template lacks verified customer data', async () => {
    const f = configurePreflight({ sendTemplate: mockSendTemplate, sendText: mockSendText }, true, true);
    const full = SHARED_APPROVED_TEMPLATE_REFERENCE.find(template => template.name === 'order_status_update')!;
    f.inventory.mockResolvedValueOnce({ data: [{ ...full, id: '1', status: 'APPROVED' }] });
    mockServiceRpc.mockResolvedValueOnce({ data: { success: true, no_op: false, revision: 1, notification_id: NOTIF_ID }, error: null });
    const result = await PATCH(request(), params);
    expect((await result.json()).notification.status).toBe('preflight_failed');
    expect(mockServiceRpc).toHaveBeenCalledOnce();
    expect(mockSendTemplate).not.toHaveBeenCalled();
    expect(mockSendText).not.toHaveBeenCalled();
  });

  it('sends an approved full template once with verified order data before and after claim', async () => {
    const f = configurePreflight({ sendTemplate: mockSendTemplate, sendText: mockSendText }, true, true);
    f.order.user_id = USER.id;
    mockGetOrderUser.mockResolvedValue({ data: { user: { id: USER.id, phone: '2341234567890', phone_confirmed_at: '2026-12-01' } }, error: null });
    const full = SHARED_APPROVED_TEMPLATE_REFERENCE.find(template => template.name === 'order_status_update')!;
    f.inventory.mockResolvedValueOnce({ data: [{ ...full, id: '1', status: 'APPROVED' }] });
    mockServiceFrom.mockImplementation((table: string) => table === 'countries' ? chainable({ data: { currency_code: 'NGN', is_active: true }, error: null })
      : table === 'customer_profiles' ? { select: () => ({ eq: () => ({ in: () => ({ limit: async () => ({ data: [{ name: 'Ada' }], error: null }) }) }) }) }
        : f.lookup(table));
    mockServiceRpc.mockResolvedValueOnce({ data: { success: true, no_op: false, revision: 1, notification_id: NOTIF_ID }, error: null })
      .mockResolvedValueOnce({ data: { success: true, claim_token: CLAIM_TOKEN }, error: null })
      .mockResolvedValueOnce({ data: { success: true }, error: null }).mockResolvedValueOnce({ data: { success: true }, error: null });
    mockSendTemplate.mockResolvedValue({ success: true, messageId: 'wamid.full' });
    const result = await PATCH(request(), params);
    expect((await result.json()).notification.status).toBe('sent');
    expect(mockSendTemplate).toHaveBeenCalledOnce();
    expect(mockSendTemplate).toHaveBeenCalledWith(expect.objectContaining({ templateName: 'order_status_update', languageCode: 'en_US',
      templateParams: ['Ada', 'Test Biz', 'shipped', 'ORD-001', expect.stringContaining('123')], noRetry: true }));
    expect(f.inventory).toHaveBeenCalledOnce();
    expect(mockGetOrderUser).toHaveBeenCalledTimes(3);
  });

  it.each(['sender', 'recipient', 'total'])('does not cross the dispatch barrier if %s changes during final full-template proof', async changed => {
    const f = configurePreflight({ sendTemplate: mockSendTemplate, sendText: mockSendText }, true, true);
    f.order.user_id = USER.id;
    const verifiedUser = { data: { user: { id: USER.id, phone: '2341234567890', phone_confirmed_at: '2026-12-01' } }, error: null };
    mockGetOrderUser.mockResolvedValueOnce(verifiedUser).mockResolvedValueOnce(verifiedUser).mockImplementationOnce(async () => {
      if (changed === 'sender') f.business.assigned_channel_id = 'moved';
      if (changed === 'recipient') f.order.delivery_phone = '+2348012222222';
      if (changed === 'total') f.order.total_amount = 999;
      return verifiedUser;
    });
    const full = SHARED_APPROVED_TEMPLATE_REFERENCE.find(template => template.name === 'order_status_update')!;
    f.inventory.mockResolvedValueOnce({ data: [{ ...full, id: '1', status: 'APPROVED' }] });
    mockServiceFrom.mockImplementation((table: string) => table === 'countries' ? chainable({ data: { currency_code: 'NGN', is_active: true }, error: null })
      : f.lookup(table));
    mockServiceRpc.mockResolvedValueOnce({ data: { success: true, no_op: false, revision: 1, notification_id: NOTIF_ID }, error: null })
      .mockResolvedValueOnce({ data: { success: true, claim_token: CLAIM_TOKEN }, error: null });
    const result = await PATCH(request(), params);
    expect((await result.json()).notification.status).toBe('preflight_failed');
    expect(mockGetOrderUser).toHaveBeenCalledTimes(3);
    expect(mockServiceRpc).toHaveBeenCalledTimes(2); // Commit + claim, never the dispatch barrier.
    expect(mockSendTemplate).not.toHaveBeenCalled();
    expect(mockSendText).not.toHaveBeenCalled();
    expect(f.inventory).toHaveBeenCalledOnce();
  });

  it.each(['recipient', 'revision', 'sender'])('leaves the claiming lease recoverable if %s changes after claim', async changed => {
    const f = configurePreflight({ sendTemplate: mockSendTemplate, sendText: mockSendText }, true, true);
    mockServiceRpc.mockResolvedValueOnce({ data: { success: true, no_op: false, revision: 1, notification_id: NOTIF_ID }, error: null });
    mockServiceRpc.mockImplementationOnce(async () => {
      if (changed === 'recipient') f.order.delivery_phone = '+2348012222222';
      if (changed === 'revision') f.order.tracking_revision = 2;
      if (changed === 'sender') f.business.assigned_channel_id = 'moved';
      return { data: { success: true, claim_token: CLAIM_TOKEN }, error: null };
    });
    const result = await PATCH(request(), params);
    expect((await result.json()).notification.status).toBe('preflight_failed');
    expect(mockServiceRpc).toHaveBeenCalledTimes(2);
    expect(mockSendTemplate).not.toHaveBeenCalled();
    expect(mockSendText).not.toHaveBeenCalled();
    expect(f.inventory).toHaveBeenCalledOnce();
  });
});

beforeEach(() => {
  providerCallCount = 0;
  // Reset mock queues (mockResolvedValueOnce) without clearing implementations
  mockGetUser.mockReset();
  mockGetOrderUser.mockReset();
  mockServiceRpc.mockReset();
  mockServiceFrom.mockReset();
  mockResolveByBusinessId.mockReset();
  mockSendTemplate.mockReset();
  mockSendText.mockReset();
  // Re-set defaults
  mockGetUser.mockResolvedValue({ data: { user: USER } });
  mockRequireCapability.mockResolvedValue({ allowed: true });
  mockRateLimitResponseAsync.mockResolvedValue(null);
  mockGetRateLimitKey.mockReturnValue('test-key');
  MockChannelResolverImpl.mockImplementation(function (this: Record<string, unknown>) {
    this.resolveByBusinessId = (...args: unknown[]) => mockResolveByBusinessId(...args);
  });
});

const { PATCH } = await import('../route');

describe('Dispatch boundary — provider call counts', () => {
  it('successful template send: exactly ONE provider call, outcome=sent', async () => {
    setupFullNotificationScenario({ templateBehavior: 'success' });

    const req = makeRequest({
      businessId: BIZ_ID,
      carrier: 'DHL',
      trackingNumber: 'DHL123',
      notifyCustomer: true,
    });
    const res = await PATCH(req, { params: Promise.resolve({ id: ORDER_ID }) });
    const body = await res.json();

    expect(res.status).toBe(200);
    expect(body.success).toBe(true);
    expect(body.notification.status).toBe('sent');
    expect(providerCallCount).toBe(1);
    expect(mockSendTemplate).toHaveBeenCalledTimes(1);
    expect(mockSendText).not.toHaveBeenCalled();

    // Verify noRetry was passed
    expect(mockSendTemplate).toHaveBeenCalledWith(
      expect.objectContaining({ messageCategory: 'utility', noRetry: true }),
    );
  });

  it('template throws network error: ONE call, indeterminate, NO text fallback', async () => {
    setupFullNotificationScenario({ templateBehavior: 'throw' });

    const req = makeRequest({
      businessId: BIZ_ID,
      carrier: 'DHL',
      trackingNumber: 'DHL123',
      notifyCustomer: true,
    });
    const res = await PATCH(req, { params: Promise.resolve({ id: ORDER_ID }) });
    const body = await res.json();

    expect(res.status).toBe(200);
    expect(body.success).toBe(true);
    expect(body.notification.status).toBe('indeterminate');
    // Exactly one provider call — the failed template attempt
    expect(providerCallCount).toBe(1);
    expect(mockSendTemplate).toHaveBeenCalledTimes(1);
    // NO text fallback after ambiguous template outcome
    expect(mockSendText).not.toHaveBeenCalled();
  });

  it('template returns false without definitive evidence: ONE call, indeterminate, NO text fallback', async () => {
    setupFullNotificationScenario({ templateBehavior: 'failure' });

    const req = makeRequest({
      businessId: BIZ_ID,
      carrier: 'DHL',
      trackingNumber: 'DHL123',
      notifyCustomer: true,
    });
    const res = await PATCH(req, { params: Promise.resolve({ id: ORDER_ID }) });
    const body = await res.json();

    expect(res.status).toBe(200);
    expect(body.success).toBe(true);
    expect(body.notification.status).toBe('indeterminate');
    expect(providerCallCount).toBe(1);
    expect(mockSendTemplate).toHaveBeenCalledTimes(1);
    // No text fallback after unverified provider acceptance
    expect(mockSendText).not.toHaveBeenCalled();
  });

  it('no template support: single-attempt text send with noRetry', async () => {
    setupFullNotificationScenario({ templateBehavior: 'no_template' });

    const req = makeRequest({
      businessId: BIZ_ID,
      carrier: 'UPS',
      trackingNumber: 'UPS999',
      notifyCustomer: true,
    });
    const res = await PATCH(req, { params: Promise.resolve({ id: ORDER_ID }) });
    const body = await res.json();

    expect(res.status).toBe(200);
    expect(body.success).toBe(true);
    expect(body.notification.status).toBe('sent');
    expect(providerCallCount).toBe(1);
    expect(mockSendText).toHaveBeenCalledTimes(1);
    expect(mockSendTemplate).not.toHaveBeenCalled();

    // Verify noRetry was passed
    expect(mockSendText).toHaveBeenCalledWith(
      expect.objectContaining({ messageCategory: 'service', noRetry: true }),
    );
  });

  it('no template support and closed window leaves pending before claim with zero provider calls', async () => {
    const fixture = setupFullNotificationScenario({ templateBehavior: 'no_template' });
    fixture.window.open = false;
    const res = await PATCH(makeRequest({ businessId: BIZ_ID, carrier: 'UPS', trackingNumber: 'UPS999', notifyCustomer: true }), { params: Promise.resolve({ id: ORDER_ID }) });
    expect((await res.json()).notification.status).toBe('preflight_failed');
    expect(mockServiceRpc).toHaveBeenCalledTimes(1);
    expect(providerCallCount).toBe(0);
  });

  it('no template support and window closes after claim leaves recoverable lease before dispatch', async () => {
    const fixture = setupFullNotificationScenario({ templateBehavior: 'no_template' });
    mockServiceRpc.mockReset().mockResolvedValueOnce({ data: { success: true, no_op: false, revision: 1, notification_id: NOTIF_ID }, error: null })
      .mockImplementationOnce(async () => { fixture.window.open = false; return { data: { success: true, claim_token: CLAIM_TOKEN }, error: null }; });
    const res = await PATCH(makeRequest({ businessId: BIZ_ID, carrier: 'UPS', trackingNumber: 'UPS999', notifyCustomer: true }), { params: Promise.resolve({ id: ORDER_ID }) });
    expect((await res.json()).notification.status).toBe('preflight_failed');
    expect(mockServiceRpc).toHaveBeenCalledTimes(2);
    expect(providerCallCount).toBe(0);
  });

  it('a text-only sender returning false remains indeterminate and never retries', async () => {
    setupFullNotificationScenario({ templateBehavior: 'no_template' });
    mockSendText.mockImplementationOnce(async () => { providerCallCount++; return { success: false }; });
    const res = await PATCH(makeRequest({ businessId: BIZ_ID, carrier: 'UPS', trackingNumber: 'UPS999', notifyCustomer: true }), { params: Promise.resolve({ id: ORDER_ID }) });
    expect((await res.json()).notification.status).toBe('indeterminate');
    expect(providerCallCount).toBe(1);
    expect(mockSendTemplate).not.toHaveBeenCalled();
    expect(mockServiceRpc).toHaveBeenLastCalledWith('record_tracking_notification_outcome', expect.objectContaining({ p_outcome: 'indeterminate', p_provider_message_id: null }));
  });

  it.each([undefined, '', 'wamid.', 'not-a-provider-id'])('never records sent when a single template result has no real WAMID (case %#)', async messageId => {
    setupFullNotificationScenario({ templateBehavior: 'success' });
    mockSendTemplate.mockImplementationOnce(async () => { providerCallCount++; return { success: true, messageId }; });
    const res = await PATCH(makeRequest({ businessId: BIZ_ID, carrier: 'DHL', trackingNumber: 'DHL123', notifyCustomer: true }), { params: Promise.resolve({ id: ORDER_ID }) });
    expect((await res.json()).notification.status).toBe('indeterminate');
    expect(providerCallCount).toBe(1);
    expect(mockSendText).not.toHaveBeenCalled();
    expect(mockServiceRpc).toHaveBeenLastCalledWith('record_tracking_notification_outcome', expect.objectContaining({ p_outcome: 'indeterminate', p_provider_message_id: null }));
  });

  it('deterministic preflight failure (no phone): ZERO provider calls, notification stays pending', async () => {
    setupFullNotificationScenario({ templateBehavior: 'success', hasPhone: false });

    const req = makeRequest({
      businessId: BIZ_ID,
      carrier: 'DHL',
      trackingNumber: 'DHL123',
      notifyCustomer: true,
    });
    const res = await PATCH(req, { params: Promise.resolve({ id: ORDER_ID }) });
    const body = await res.json();

    expect(res.status).toBe(200);
    expect(body.success).toBe(true);
    // Notification row stays in 'pending' — no claim/dispatch occurred, safely retryable
    expect(body.notification.status).toBe('preflight_failed');
    // ZERO provider calls — failed before dispatch barrier
    expect(providerCallCount).toBe(0);
    expect(mockSendTemplate).not.toHaveBeenCalled();
    expect(mockSendText).not.toHaveBeenCalled();
  });

  it('deterministic preflight failure (no channel): ZERO provider calls, notification stays pending', async () => {
    setupFullNotificationScenario({ templateBehavior: 'success', hasChannel: false });

    const req = makeRequest({
      businessId: BIZ_ID,
      carrier: 'DHL',
      trackingNumber: 'DHL123',
      notifyCustomer: true,
    });
    const res = await PATCH(req, { params: Promise.resolve({ id: ORDER_ID }) });
    const body = await res.json();

    expect(res.status).toBe(200);
    expect(body.success).toBe(true);
    // Notification row stays in 'pending' — safely retryable
    expect(body.notification.status).toBe('preflight_failed');
    expect(providerCallCount).toBe(0);
    expect(mockSendTemplate).not.toHaveBeenCalled();
    expect(mockSendText).not.toHaveBeenCalled();
  });

  it('concurrent workers: second claim fails, ZERO additional provider calls', async () => {
    // First worker succeeds
    setupFullNotificationScenario({ templateBehavior: 'success' });

    const req1 = makeRequest({
      businessId: BIZ_ID,
      carrier: 'DHL',
      trackingNumber: 'DHL123',
      notifyCustomer: true,
    });
    const res1 = await PATCH(req1, { params: Promise.resolve({ id: ORDER_ID }) });
    const body1 = await res1.json();

    expect(body1.notification.status).toBe('sent');
    expect(providerCallCount).toBe(1);

    // Second worker: claim fails (notification already claimed/dispatched)
    setupFullNotificationScenario({ templateBehavior: 'success', claimBehavior: 'fail' });

    const req2 = makeRequest({
      businessId: BIZ_ID,
      carrier: 'DHL',
      trackingNumber: 'DHL123',
      notifyCustomer: true,
    });
    const res2 = await PATCH(req2, { params: Promise.resolve({ id: ORDER_ID }) });
    const body2 = await res2.json();

    expect(body2.notification.status).toBe('failed');
    // ZERO additional provider calls — claim blocked the second worker
    expect(providerCallCount).toBe(0);
    expect(mockSendTemplate).not.toHaveBeenCalled();
    expect(mockSendText).not.toHaveBeenCalled();
  });

  it('later tracking revision: independently allowed once', async () => {
    // First revision
    setupFullNotificationScenario({ templateBehavior: 'success' });

    const req1 = makeRequest({
      businessId: BIZ_ID,
      carrier: 'DHL',
      trackingNumber: 'DHL123',
      notifyCustomer: true,
    });
    const res1 = await PATCH(req1, { params: Promise.resolve({ id: ORDER_ID }) });
    const body1 = await res1.json();

    expect(body1.success).toBe(true);
    expect(body1.notification.status).toBe('sent');
    expect(providerCallCount).toBe(1);

    // Second revision — new notification_id, independently dispatchable
    const NOTIF_ID_2 = 'notif-dispatch-2';
    providerCallCount = 0;
    mockSendTemplate.mockReset();
    mockSendText.mockReset();
    mockSendTemplate.mockImplementation(() => {
      providerCallCount++;
      return Promise.resolve({ success: true, messageId: 'wamid.tmpl-2' });
    });

    configurePreflight({ sendTemplate: mockSendTemplate, sendText: mockSendText }, true, true, 2, 'FedEx', 'FDX999');

    mockServiceRpc.mockReset();
    mockServiceRpc
      .mockResolvedValueOnce({
        data: { success: true, no_op: false, revision: 2, notification_id: NOTIF_ID_2, shipped_at: '2026-08-31T12:00:00Z' },
        error: null,
      })
      .mockResolvedValueOnce({
        data: { success: true, claim_token: 'claim-token-2' },
        error: null,
      })
      .mockResolvedValueOnce({
        data: { success: true },
        error: null,
      })
      .mockResolvedValueOnce({
        data: { success: true },
        error: null,
      });


    const req2 = makeRequest({
      businessId: BIZ_ID,
      carrier: 'FedEx',
      trackingNumber: 'FDX999',
      notifyCustomer: true,
    });
    const res2 = await PATCH(req2, { params: Promise.resolve({ id: ORDER_ID }) });
    const body2 = await res2.json();

    expect(body2.success).toBe(true);
    expect(body2.revision).toBe(2);
    expect(body2.notification.status).toBe('sent');
    // New revision independently sent its own notification
    expect(providerCallCount).toBe(1);
    expect(mockSendTemplate).toHaveBeenCalledTimes(1);
  });

  it('provider success + outcome persistence failure: ONE call, returns indeterminate', async () => {
    // Provider returns a WAMID, but record_tracking_notification_outcome RPC fails.
    // Route must return indeterminate (not sent) since durable row remains dispatched.
    setupFullNotificationScenario({
      templateBehavior: 'success',
      outcomePersistBehavior: 'fail',
    });

    const req = makeRequest({
      businessId: BIZ_ID,
      carrier: 'DHL',
      trackingNumber: 'DHL123',
      notifyCustomer: true,
    });
    const res = await PATCH(req, { params: Promise.resolve({ id: ORDER_ID }) });
    const body = await res.json();

    expect(res.status).toBe(200);
    expect(body.success).toBe(true);
    // Exactly one provider call — message may have been sent
    expect(providerCallCount).toBe(1);
    // But outcome persistence failed, so cannot report 'sent'
    expect(body.notification.status).toBe('indeterminate');
  });

  it('provider exception + outcome persistence failure: ONE call, returns indeterminate', async () => {
    // Provider throws (ambiguous outcome), AND outcome persistence also fails.
    // Route must still return indeterminate and not retry.
    setupFullNotificationScenario({
      templateBehavior: 'throw',
      outcomePersistBehavior: 'fail',
    });

    const req = makeRequest({
      businessId: BIZ_ID,
      carrier: 'DHL',
      trackingNumber: 'DHL123',
      notifyCustomer: true,
    });
    const res = await PATCH(req, { params: Promise.resolve({ id: ORDER_ID }) });
    const body = await res.json();

    expect(res.status).toBe(200);
    expect(body.success).toBe(true);
    expect(providerCallCount).toBe(1);
    expect(body.notification.status).toBe('indeterminate');
  });

  it('provider success + RPC {success:false}: ONE call, returns indeterminate (not sent)', async () => {
    // Provider returns a WAMID, but RPC returns {success: false} (state/claim mismatch).
    // Route must surface indeterminate — cannot report 'sent' without positive persistence.
    setupFullNotificationScenario({
      templateBehavior: 'success',
      outcomePersistBehavior: 'rpc_reject',
    });

    const req = makeRequest({
      businessId: BIZ_ID,
      carrier: 'DHL',
      trackingNumber: 'DHL123',
      notifyCustomer: true,
    });
    const res = await PATCH(req, { params: Promise.resolve({ id: ORDER_ID }) });
    const body = await res.json();

    expect(res.status).toBe(200);
    expect(body.success).toBe(true);
    expect(providerCallCount).toBe(1);
    expect(body.notification.status).toBe('indeterminate');
  });

  it('provider ambiguity + RPC {success:false}: ONE call, returns indeterminate', async () => {
    // Provider throws (ambiguous), AND RPC returns {success: false}.
    // Route must return indeterminate with no retry/fallback.
    setupFullNotificationScenario({
      templateBehavior: 'throw',
      outcomePersistBehavior: 'rpc_reject',
    });

    const req = makeRequest({
      businessId: BIZ_ID,
      carrier: 'DHL',
      trackingNumber: 'DHL123',
      notifyCustomer: true,
    });
    const res = await PATCH(req, { params: Promise.resolve({ id: ORDER_ID }) });
    const body = await res.json();

    expect(res.status).toBe(200);
    expect(body.success).toBe(true);
    expect(providerCallCount).toBe(1);
    expect(body.notification.status).toBe('indeterminate');
  });
});
