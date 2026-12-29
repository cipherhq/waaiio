/**
 * Actual chat POST and the shared Ace admission (#1641 S3/S3a, M714); auth,
 * database and model are mocked. Only successful tries count (Owner Q6-B):
 * a provider error or an unreadable suggestion is given back.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { NextRequest } from 'next/server';

const h = vi.hoisted(() => ({
  user: { id: 'owner-1' } as { id: string } | null,
  count: 0,
  events: [] as string[],
  lookups: [] as Record<string, unknown>[],
  model: vi.fn(),
  modelOptions: vi.fn(),
  serviceRpc: vi.fn(),
  sessionRpc: vi.fn(),
  serviceFactory: vi.fn(),
  rateLimit: vi.fn(),
}));

vi.mock('@/lib/supabase/server', () => ({ createClient: async () => ({
  auth: { getUser: async () => ({ data: { user: h.user } }) },
  rpc: h.sessionRpc,
  from: (table: string) => {
    const filters: Record<string, unknown> = {};
    const chain = {
      select: () => chain,
      eq: (key: string, value: unknown) => { filters[key] = value; return chain; },
      single: async () => {
        h.lookups.push({ ...filters });
        const owned = filters.id === 'business-1' && filters.owner_id === 'owner-1';
        return { data: owned ? { id: 'business-1', name: 'Fixture Salon', category: 'salon', country_code: 'NG', subscription_tier: 'free' } : null };
      },
      maybeSingle: async () => { throw new Error(`Unexpected read of ${table}`); },
    };
    return chain;
  },
}) }));
vi.mock('@/lib/supabase/service', () => ({ createServiceClient: () => h.serviceFactory() }));
vi.mock('@/lib/rate-limit', () => ({ rateLimitResponseAsync: (...args: unknown[]) => h.rateLimit(...args) }));
vi.mock('@anthropic-ai/sdk', () => ({ default: class { constructor(options: unknown) { h.modelOptions(options); } messages = { create: (...args: unknown[]) => h.model(...args) }; } }));
vi.mock('@/lib/ace/settings', async (orig) => ({ ...(await orig<typeof import('@/lib/ace/settings')>()), readAceDraftsSettings: async () => null }));
vi.mock('@/lib/logger', () => ({ logger: { error: vi.fn(), warn: vi.fn(), info: vi.fn(), debug: vi.fn() } }));

import { POST } from '../chat/route';

const LOG_ID = '11111111-1111-4111-8111-111111111111';

function request(businessId = 'business-1', message = 'Set up haircuts') {
  return new NextRequest('http://localhost/api/ai-setup/chat', {
    method: 'POST', body: JSON.stringify({ business_id: businessId, message }),
  });
}

beforeEach(() => {
  h.user = { id: 'owner-1' };
  h.count = 0;
  h.events = [];
  h.lookups = [];
  h.rateLimit.mockReset().mockResolvedValue(null);
  h.sessionRpc.mockReset().mockResolvedValue({ error: { message: 'permission denied' } });
  h.serviceRpc.mockReset().mockImplementation(async (name, args) => {
    if (name === 'admit_ace_request') {
      if (h.count >= args.p_monthly_limit) return { data: null, error: null };
      h.events.push('count'); h.count += 1;
      return { data: LOG_ID, error: null };
    }
    if (name === 'finish_ace_request') { h.events.push('finish'); return { data: true, error: null }; }
    if (name === 'release_ace_request') { h.events.push(`release:${args.p_outcome}`); h.count -= 1; return { data: true, error: null }; }
    throw new Error(`unexpected rpc ${name}`);
  });
  h.serviceFactory.mockReset().mockReturnValue({ rpc: h.serviceRpc });
  h.model.mockReset().mockImplementation(async () => {
    h.events.push('model');
    return { content: [{ type: 'text', text: 'Which haircuts do you offer?' }] };
  });
});

describe('ACE chat usage accounting', () => {
  it('admits one attempt through service authority before the model call', async () => {
    const res = await POST(request());
    expect(res.status).toBe(200);
    expect((await res.json()).reply).toBe('Which haircuts do you offer?');
    expect(h.lookups).toEqual([{ id: 'business-1', owner_id: 'owner-1' }]);
    expect(h.events).toEqual(['count', 'model', 'finish']);
    expect(h.serviceRpc).toHaveBeenNthCalledWith(1, 'admit_ace_request', {
      p_business_id: 'business-1', p_monthly_limit: 3, p_skill: 'setup_chat', p_model: 'claude-haiku-4-5-20251001',
    });
    expect(h.serviceRpc).toHaveBeenNthCalledWith(2, 'finish_ace_request', expect.objectContaining({ p_log_id: LOG_ID, p_business_id: 'business-1' }));
    expect(h.serviceRpc).toHaveBeenCalledTimes(2);
    expect(h.sessionRpc).not.toHaveBeenCalled();
  });

  it('the recorded usage makes the next request respect the existing allowance', async () => {
    h.count = 2;
    expect((await POST(request())).status).toBe(200);
    expect((await POST(request())).status).toBe(403);
    expect(h.model).toHaveBeenCalledTimes(1);
    // admit + finish for the first, admit (refused) for the second
    expect(h.serviceRpc).toHaveBeenCalledTimes(3);
    expect(h.count).toBe(3);
  });

  it('competing requests share the last admission', async () => {
    h.count = 2;
    const results = await Promise.all([POST(request()), POST(request())]);
    expect(results.map(r => r.status).sort()).toEqual([200, 403]);
    expect(h.count).toBe(3);
    expect(h.model).toHaveBeenCalledTimes(1);
  });

  it.each([
    ['unauthenticated', 401], ['other business', 404], ['invalid message', 400], ['rate limited', 429],
  ])('does not call the model or service accounting when %s', async (scenario, status) => {
    if (scenario === 'unauthenticated') h.user = null;
    if (scenario === 'rate limited') h.rateLimit.mockResolvedValue(new Response(null, { status: 429 }));
    const res = await POST(request(scenario === 'other business' ? 'business-2' : 'business-1', scenario === 'invalid message' ? '' : 'Hello'));
    expect(res.status).toBe(status);
    expect(h.model).not.toHaveBeenCalled();
    expect(h.serviceFactory).not.toHaveBeenCalled();
    expect(h.serviceRpc).not.toHaveBeenCalled();
    expect(h.sessionRpc).not.toHaveBeenCalled();
  });

  it('gives an admitted try back when the provider fails (only successes count)', async () => {
    h.model.mockRejectedValue(new Error('model unavailable'));
    const res = await POST(request());
    expect(res.status).toBe(500);
    expect(h.events).toEqual(['count', 'release:provider_error']);
    expect(h.model).toHaveBeenCalledTimes(1);
    expect(h.count).toBe(0);
  });

  it('a timeout is released as timeout', async () => {
    class APIConnectionTimeoutError extends Error {}
    h.model.mockRejectedValue(new APIConnectionTimeoutError('timed out'));
    expect((await POST(request())).status).toBe(500);
    expect(h.events).toEqual(['count', 'release:timeout']);
  });

  it('an unreadable suggestion block is given back; a normal reply with no suggestion counts', async () => {
    h.model.mockResolvedValueOnce({ content: [{ type: 'text', text: 'Here you go ```json\n{not json\n```' }], usage: { input_tokens: 10, output_tokens: 5 } });
    expect((await POST(request())).status).toBe(200);
    expect(h.events).toEqual(['count', 'release:invalid']);
    expect(h.count).toBe(0);
    h.events = [];
    expect((await POST(request())).status).toBe(200);
    expect(h.events).toEqual(['count', 'model', 'finish']);
    expect(h.count).toBe(1);
  });

  it('an empty reply is given back', async () => {
    h.model.mockResolvedValueOnce({ content: [{ type: 'text', text: '   ' }] });
    expect((await POST(request())).status).toBe(200);
    expect(h.events).toEqual(['count', 'release:invalid']);
  });

  it.each(['returned error', 'thrown error', 'malformed result'])('does not invoke the model when admission fails with a %s', async (failure) => {
    if (failure === 'returned error') h.serviceRpc.mockResolvedValue({ error: { message: 'database unavailable' } });
    else if (failure === 'thrown error') h.serviceRpc.mockRejectedValue(new Error('database unavailable'));
    else h.serviceRpc.mockResolvedValue({ data: undefined, error: null });
    const res = await POST(request());
    expect(res.status).toBe(503);
    expect((await res.json()).error).toMatch(/try again/i);
    expect(h.model).not.toHaveBeenCalled();
    expect(h.serviceRpc).toHaveBeenCalledTimes(1);
    expect(h.sessionRpc).not.toHaveBeenCalled();
  });

  it('configures a bounded single provider attempt', () => {
    expect(h.modelOptions).toHaveBeenCalledWith({ timeout: 55_000, maxRetries: 0 });
  });
});
