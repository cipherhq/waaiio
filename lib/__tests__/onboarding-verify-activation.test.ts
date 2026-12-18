import { beforeEach as beforeChannelAdmissionFixture, vi as channelAdmissionFixture } from 'vitest';
// These regressions exercise the explicitly enabled channel-operation contract.
beforeChannelAdmissionFixture(() => channelAdmissionFixture.stubEnv('ENABLE_CHANNEL_ALLOCATION_OPERATIONS', 'true'));
/**
 * Onboarding /api/onboarding/verify activation-invariant tests.
 *
 * Proves:
 * 1. Zero capability rows → 400 recoverable, no activation
 * 2. finalizeOnboarding failure → 500 recoverable, no activation
 * 3. Valid setup → activation succeeds with trusted DB capabilities
 */
import { describe, it, expect, vi, beforeEach } from 'vitest';
import { NextRequest } from 'next/server';

// ── Track mutations ──
let subscriptionUpserts: unknown[] = [];
let paymentInserts: unknown[] = [];
let businessUpdates: unknown[] = [];
let finalizeArgs: unknown[] = [];

const mockGetUser = vi.fn();
const mockAuthFrom = vi.fn();

vi.mock('@/lib/supabase/server', () => ({
  createClient: () => Promise.resolve({
    auth: { getUser: mockGetUser },
    from: mockAuthFrom,
  }),
}));

const mockServiceFrom = vi.fn();
vi.mock('@/lib/supabase/service', () => ({
  createServiceClient: () => ({
    from: mockServiceFrom,
    auth: { getUser: vi.fn().mockResolvedValue({ data: { user: null } }) },
  }),
}));

const mockFinalize = vi.fn();
vi.mock('@/lib/onboarding/finalize', () => ({
  finalizeOnboarding: (...args: unknown[]) => {
    finalizeArgs.push(args);
    return mockFinalize(...args);
  },
}));

vi.mock('@/lib/constants', () => ({
  PRICING_TIERS: { free: { price: 0 }, growth: { price: 9900 }, business: { price: 29900 } },
}));

function makeRequest(body: Record<string, unknown>) {
  return new NextRequest(new URL('http://localhost:3000/api/onboarding/verify'), {
    method: 'POST',
    body: JSON.stringify(body),
    headers: { 'Content-Type': 'application/json' },
  });
}

describe('POST /api/onboarding/verify — activation invariant', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    subscriptionUpserts = [];
    paymentInserts = [];
    businessUpdates = [];
    finalizeArgs = [];
    mockFinalize.mockResolvedValue(undefined);

    mockGetUser.mockResolvedValue({ data: { user: { id: 'user-1', email: 'test@test.com' } } });

    // Default: business owned by user, pending
    mockAuthFrom.mockImplementation((table: string) => {
      if (table === 'businesses') {
        return {
          select: () => ({
            eq: () => ({
              single: () => Promise.resolve({
                data: { owner_id: 'user-1', subscription_tier: 'free' },
                error: null,
              }),
            }),
          }),
        };
      }
      return { select: () => ({ eq: () => ({ single: () => Promise.resolve({ data: null, error: null }) }) }) };
    });

    mockServiceFrom.mockImplementation((table: string) => {
      if (table === 'business_capabilities') {
        return {
          select: () => ({
            eq: () => Promise.resolve({
              data: [{ capability: 'scheduling', is_enabled: true }, { capability: 'payment', is_enabled: true }],
              error: null,
            }),
          }),
        };
      }
      if (table === 'subscriptions') {
        return {
          upsert: (data: unknown) => {
            subscriptionUpserts.push(data);
            return { select: () => ({ single: () => Promise.resolve({ data: { id: 'sub-1' }, error: null }) }) };
          },
        };
      }
      if (table === 'subscription_payments') {
        return {
          insert: (data: unknown) => {
            paymentInserts.push(data);
            return Promise.resolve({ error: null });
          },
        };
      }
      if (table === 'businesses') {
        return {
          update: (data: unknown) => {
            businessUpdates.push(data);
            return { eq: () => Promise.resolve({ error: null }) };
          },
          select: () => ({
            eq: () => ({
              single: () => Promise.resolve({ data: { bot_code: 'TEST', slug: 'test' }, error: null }),
            }),
          }),
        };
      }
      return {
        select: () => ({ eq: () => Promise.resolve({ data: [], error: null }) }),
        upsert: () => ({ select: () => ({ single: () => Promise.resolve({ data: null, error: null }) }) }),
        insert: () => Promise.resolve({ error: null }),
        update: () => ({ eq: () => Promise.resolve({ error: null }) }),
      };
    });
  });

  it('disabled allocation denies unassigned shared activation before any writes', async () => {
    vi.stubEnv('ENABLE_CHANNEL_ALLOCATION_OPERATIONS', 'false');
    const { POST } = await import('@/app/api/onboarding/verify/route');
    const response = await POST(makeRequest({ business_id: 'biz-1', plan: 'free', enabled: true }));
    expect(response.status).toBe(503);
    expect(subscriptionUpserts).toEqual([]); expect(paymentInserts).toEqual([]);
    expect(businessUpdates).toEqual([]); expect(finalizeArgs).toEqual([]);
    expect(mockServiceFrom).not.toHaveBeenCalled();
  });
  it.each(['shared', 'dedicated'])('disabled allocation preserves already assigned %s activation', async method => {
    vi.stubEnv('ENABLE_CHANNEL_ALLOCATION_OPERATIONS', 'false');
    mockAuthFrom.mockReturnValue({ select: () => ({ eq: () => ({ single: async () => ({ data: { owner_id: 'user-1', subscription_tier: 'free', wa_method: method, assigned_channel_id: 'assigned' }, error: null }) }) }) });
    const { POST } = await import('@/app/api/onboarding/verify/route');
    expect((await POST(makeRequest({business_id: 'biz-1', plan: 'free'}))).status).toBe(200);
    expect(finalizeArgs).toHaveLength(1);
  });

  it.each([true,false])('managed-only setup enabled=%s is not eligible for onboarding activation',async is_enabled=>{
    const standard=mockServiceFrom.getMockImplementation()!;
    mockServiceFrom.mockImplementation((table:string)=>table==='business_capabilities'?{select:()=>({eq:()=>Promise.resolve({data:[{capability:'genuine_check',is_enabled}],error:null})})}:standard(table));
    const {POST}=await import('@/app/api/onboarding/verify/route');
    expect((await POST(makeRequest({business_id:'biz-1',plan:'free'}))).status).toBe(400);
    expect(finalizeArgs).toHaveLength(0);expect(subscriptionUpserts).toHaveLength(0);
  });
  it('excludes the managed row from ordinary trusted onboarding capabilities',async()=>{
    const standard=mockServiceFrom.getMockImplementation()!;
    mockServiceFrom.mockImplementation((table:string)=>table==='business_capabilities'?{select:()=>({eq:()=>Promise.resolve({data:[{capability:'genuine_check',is_enabled:true},{capability:'chat',is_enabled:true}],error:null})})}:standard(table));
    const {POST}=await import('@/app/api/onboarding/verify/route');
    expect((await POST(makeRequest({business_id:'biz-1',plan:'free'}))).status).toBe(200);
    expect(finalizeArgs[0]).toEqual([expect.anything(),expect.objectContaining({capabilities:['chat']})]);
  });

  it('TEST 1: zero capability rows → 400 recoverable, no activation', async () => {
    // Override: no capability rows
    mockServiceFrom.mockImplementation((table: string) => {
      if (table === 'business_capabilities') {
        return {
          select: () => ({
            eq: () => Promise.resolve({ data: [], error: null }),
          }),
        };
      }
      return {
        upsert: (data: unknown) => { subscriptionUpserts.push(data); return { select: () => ({ single: () => Promise.resolve({ data: null, error: null }) }) }; },
        insert: (data: unknown) => { paymentInserts.push(data); return Promise.resolve({ error: null }); },
        update: (data: unknown) => { businessUpdates.push(data); return { eq: () => Promise.resolve({ error: null }) }; },
        select: () => ({ eq: () => ({ single: () => Promise.resolve({ data: null, error: null }) }) }),
      };
    });

    const { POST } = await import('@/app/api/onboarding/verify/route');
    const res = await POST(makeRequest({ business_id: 'biz-1', plan: 'free' }));

    expect(res.status).toBe(400);
    const body = await res.json();
    expect(body.recoverable).toBe(true);
    expect(body.message).toContain('setup incomplete');

    // No mutations occurred
    expect(finalizeArgs).toHaveLength(0);
    expect(subscriptionUpserts).toHaveLength(0);
    expect(paymentInserts).toHaveLength(0);
    expect(businessUpdates).toHaveLength(0);
  });

  it('TEST 2: finalizeOnboarding throws → 500 recoverable, no activation', async () => {
    mockFinalize.mockRejectedValue(new Error('Profile read failed'));

    const { POST } = await import('@/app/api/onboarding/verify/route');
    const res = await POST(makeRequest({ business_id: 'biz-1', plan: 'free' }));

    expect(res.status).toBe(500);
    const body = await res.json();
    expect(body.recoverable).toBe(true);

    // finalizeOnboarding was called (with trusted DB caps)
    expect(finalizeArgs).toHaveLength(1);
    // But no subscription/activation mutations occurred
    expect(subscriptionUpserts).toHaveLength(0);
    expect(paymentInserts).toHaveLength(0);
    expect(businessUpdates).toHaveLength(0);
  });

  it('TEST 3: valid setup → activation succeeds, trusted DB capabilities used', async () => {
    const { POST } = await import('@/app/api/onboarding/verify/route');
    const res = await POST(makeRequest({ business_id: 'biz-1', plan: 'free' }));

    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.status).toBe('success');

    // finalizeOnboarding called with trusted caps from DB (not from request)
    expect(finalizeArgs).toHaveLength(1);
    const [_service, params] = finalizeArgs[0] as [unknown, { capabilities: string[] }];
    expect(params.capabilities).toEqual(['scheduling', 'payment']);

    // Business was activated
    expect(businessUpdates.length).toBeGreaterThan(0);
    const activationUpdate = businessUpdates.find((u: any) => u.status === 'active');
    expect(activationUpdate).toBeDefined();
  });

  it('TEST 4: free-plan business status update failure (e.g. chk_shared_requires_channel) fails closed with 500 and never marks admin invite active', async () => {
    let inviteUpdated = false;
    mockServiceFrom.mockImplementation((table: string) => {
      if (table === 'business_capabilities') {
        return {
          select: () => ({
            eq: () => Promise.resolve({
              data: [{ capability: 'scheduling', is_enabled: true }],
              error: null,
            }),
          }),
        };
      }
      if (table === 'subscriptions') {
        return {
          upsert: (data: unknown) => {
            subscriptionUpserts.push(data);
            return { select: () => ({ single: () => Promise.resolve({ data: { id: 'sub-1' }, error: null }) }) };
          },
        };
      }
      if (table === 'businesses') {
        return {
          update: (data: unknown) => {
            businessUpdates.push(data);
            return {
              eq: () => Promise.resolve({
                error: { code: '23514', message: 'new row for relation "businesses" violates check constraint "chk_shared_requires_channel"' },
              }),
            };
          },
          select: () => ({
            eq: () => ({
              maybeSingle: () => Promise.resolve({
                data: { country_code: 'GH', wa_method: 'shared', assigned_channel_id: null },
                error: null,
              }),
              single: () => Promise.resolve({ data: { bot_code: 'TEST', slug: 'test' }, error: null }),
            }),
          }),
        };
      }
      if (table === 'admin_onboarding_invites') {
        return {
          update: () => {
            inviteUpdated = true;
            return { eq: () => ({ eq: () => ({ select: () => ({ maybeSingle: () => Promise.resolve({ data: { id: 'inv-1' }, error: null }) }) }) }) };
          },
          select: () => ({
            eq: () => ({
              eq: () => ({
                eq: () => ({
                  maybeSingle: () => Promise.resolve({ data: { id: 'inv-1', whatsapp_method: 'shared' }, error: null }),
                }),
              }),
            }),
          }),
        };
      }
      return {
        select: () => ({ eq: () => Promise.resolve({ data: [], error: null }) }),
        upsert: () => ({ select: () => ({ single: () => Promise.resolve({ data: null, error: null }) }) }),
        insert: () => Promise.resolve({ error: null }),
        update: () => ({ eq: () => Promise.resolve({ error: null }) }),
      };
    });

    const { POST } = await import('@/app/api/onboarding/verify/route');
    const res = await POST(makeRequest({ business_id: 'biz-1', plan: 'free' }));

    expect(res.status).toBe(500);
    const body = await res.json();
    expect(body.recoverable).toBe(true);
    expect(inviteUpdated).toBe(false);
  });
});

