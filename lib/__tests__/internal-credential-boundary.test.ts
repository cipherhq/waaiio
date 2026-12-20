import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { NextRequest } from 'next/server';
import { hasInternalBearerToken } from '@/supabase/functions/generate-sign-link/internal-auth';

const INTERNAL = 'test-internal-token';
const DATABASE = 'test-database-service-key';
const mocks = vi.hoisted(() => ({
  createServiceClient: vi.fn(),
  rpc: vi.fn(),
  dispatch: vi.fn(),
}));

vi.mock('@/lib/supabase/service', () => ({ createServiceClient: mocks.createServiceClient }));
vi.mock('@/lib/promotions/fulfillment-notification', () => ({ dispatchFulfillmentNotification: mocks.dispatch }));
vi.mock('@/lib/logger', () => ({ logger: { error: vi.fn() } }));

import { POST } from '@/app/api/promotions/notifications/recover/route';

function request(headers: Record<string, string> = {}, query = '', body = '{}') {
  return new NextRequest(`https://example.test/api/promotions/notifications/recover${query}`, {
    method: 'POST', headers: { 'Content-Type': 'application/json', ...headers }, body,
  });
}

describe('promotion notification recovery authorization', () => {
  beforeEach(() => {
    vi.resetAllMocks();
    vi.stubEnv('INTERNAL_API_TOKEN', INTERNAL);
    vi.stubEnv('SUPABASE_SERVICE_ROLE_KEY', DATABASE);
    mocks.createServiceClient.mockReturnValue({ rpc: mocks.rpc });
    mocks.rpc.mockResolvedValue({ data: [], error: null });
  });

  afterEach(() => vi.unstubAllEnvs());

  it.each([
    ['missing token', {}],
    ['incorrect token', { Authorization: 'Bearer wrong-token' }],
    ['database Bearer credential', { Authorization: `Bearer ${DATABASE}` }],
    ['obsolete database header', { 'x-service-secret': DATABASE }],
    ['obsolete header with internal token', { 'x-service-secret': INTERNAL }],
    ['missing Bearer scheme', { Authorization: INTERNAL }],
  ] as const)('denies %s before database or dispatch', async (_name, headers) => {
    const response = await POST(request(headers));
    expect(response.status).toBe(401);
    expect(mocks.createServiceClient).not.toHaveBeenCalled();
    expect(mocks.rpc).not.toHaveBeenCalled();
    expect(mocks.dispatch).not.toHaveBeenCalled();
  });

  it('denies a token provided only in the query', async () => {
    const response = await POST(request({}, `?token=${INTERNAL}`));
    expect(response.status).toBe(401);
    expect(mocks.createServiceClient).not.toHaveBeenCalled();
  });

  it.each([undefined, ''])('denies an unavailable internal credential (%s)', async (secret) => {
    vi.stubEnv('INTERNAL_API_TOKEN', secret);
    const response = await POST(request({ Authorization: `Bearer ${INTERNAL}`, 'x-service-secret': DATABASE }));
    expect(response.status).toBe(401);
    expect(mocks.createServiceClient).not.toHaveBeenCalled();
  });

  it('accepts the internal Bearer token and preserves the empty recovery outcome', async () => {
    const response = await POST(request({ Authorization: `Bearer ${INTERNAL}` }));
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ recovered: 0, message: 'No recoverable intents found' });
    expect(mocks.rpc).toHaveBeenCalledExactlyOnceWith('find_recoverable_notification_intents', { p_limit: 10 });
    expect(mocks.dispatch).not.toHaveBeenCalled();
  });

  it('preserves recovery result accounting and isolates dispatch failures', async () => {
    const intents = [
      { id: 'intent-sent', redemption_id: 'red-1', to_status: 'processing', campaign_id: 'camp-1', business_id: 'biz-1' },
      { id: 'intent-ambiguous', redemption_id: 'red-2', to_status: 'processing', campaign_id: 'camp-2', business_id: 'biz-2' },
      { id: 'intent-error', redemption_id: 'red-3', to_status: 'processing', campaign_id: 'camp-3', business_id: 'biz-3' },
    ];
    mocks.rpc.mockResolvedValue({ data: intents, error: null });
    mocks.dispatch
      .mockResolvedValueOnce({ outcome: 'sent', wamid: 'test-message' })
      .mockResolvedValueOnce({ outcome: 'provider_ambiguous' })
      .mockRejectedValueOnce(new Error('test dispatch failure'));
    const response = await POST(request({ Authorization: `Bearer ${INTERNAL}` }, '', '{"limit":99}'));
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({
      recovered: 1, total: 3, results: [
        { intent_id: 'intent-sent', status: 'sent', wamid: 'test-message' },
        { intent_id: 'intent-ambiguous', status: 'provider_ambiguous' },
        { intent_id: 'intent-error', status: 'error' },
      ],
    });
    expect(mocks.rpc).toHaveBeenCalledExactlyOnceWith('find_recoverable_notification_intents', { p_limit: 50 });
    for (const { business_id, ...intent } of intents) {
      expect(mocks.dispatch).toHaveBeenCalledWith(mocks.createServiceClient.mock.results[0].value, intent, business_id);
    }
  });

  it('preserves failure when recovery lookup fails', async () => {
    mocks.rpc.mockResolvedValue({ data: null, error: { message: 'test RPC failure' } });
    const response = await POST(request({ Authorization: `Bearer ${INTERNAL}` }));
    expect(response.status).toBe(500);
    expect(mocks.dispatch).not.toHaveBeenCalled();
  });
});

describe('legacy contract-link internal Bearer authentication', () => {
  it.each([`Bearer ${INTERNAL}`, `bearer ${INTERNAL}`])('accepts the internal Bearer token', (header) => {
    expect(hasInternalBearerToken(header, INTERNAL)).toBe(true);
  });

  it.each([null, '', INTERNAL, 'Basic test-internal-token', `Bearer ${DATABASE}`, 'Bearer wrong', 'Bearer test-internal-tokex'])('rejects missing or incorrect token', (header) => {
    expect(hasInternalBearerToken(header, INTERNAL)).toBe(false);
  });

  it.each([undefined, ''])('fails closed with missing configuration', (secret) => {
    expect(hasInternalBearerToken(`Bearer ${INTERNAL}`, secret)).toBe(false);
  });
});
