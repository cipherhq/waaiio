/** Own-number connect is off: switch, discover gate, status, and the removed routes. */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { readFileSync } from 'node:fs';
import { NextRequest } from 'next/server';

const m = vi.hoisted(() => ({ user: vi.fn(), from: vi.fn(), service: vi.fn(), fetch: vi.fn(), save: vi.fn() }));
vi.mock('@/lib/supabase/server', () => ({ createClient: async () => ({ auth: { getUser: m.user }, from: m.from }) }));
vi.mock('@/lib/supabase/service', () => ({ createServiceClient: m.service }));
vi.mock('@/lib/whatsapp/embedded-signup-session', () => ({ assertSignupSessionConfigured: () => {}, createSignupSession: m.save }));
vi.mock('@/lib/rate-limit', () => ({ rateLimitResponseAsync: async () => null, getRateLimitKey: () => 'fixture' }));

import { ownNumberConnectEnabled } from '@/lib/channels/own-number-connect';
import { POST as discover } from '@/app/api/auth/facebook/discover/route';
import { GET as status } from '@/app/api/whatsapp/connection-status/route';
import { POST as addNumber } from '@/app/api/whatsapp/add-number/route';
import { POST as embeddedSignup } from '@/app/api/whatsapp/embedded-signup/route';
import { POST as channelRequest } from '@/app/api/channels/request/route';
import { HOLD_FLAGS } from '../../scripts/release-v3/platform.mjs';

const post = (path: string) => new NextRequest(`https://waaiio.test${path}`, {
  method: 'POST', headers: { origin: 'https://waaiio.test', 'content-type': 'application/json' },
  body: JSON.stringify({ code: 'meta-code', business_id: 'biz-1', phone_number: '+2348031234567' }),
});
function chain(data: unknown) {
  const q: Record<string, unknown> = {};
  for (const k of ['select', 'eq', 'in', 'order', 'limit']) q[k] = () => q;
  q.single = q.maybeSingle = async () => ({ data, error: null });
  return q;
}

beforeEach(() => {
  vi.clearAllMocks();
  vi.stubGlobal('fetch', m.fetch);
  vi.stubEnv('NEXT_PUBLIC_META_APP_ID', 'app-1');
  vi.stubEnv('META_APP_SECRET', 'fixture');
  m.user.mockResolvedValue({ data: { user: { id: 'owner' } } });
  m.from.mockReturnValue(chain({ id: 'biz-1', owner_id: 'owner' }));
  m.service.mockReturnValue({ from: () => chain(null) });
});
afterEach(() => { vi.unstubAllEnvs(); vi.unstubAllGlobals(); });

// Every combination the code can be deployed with: none may turn it on.
const ENVS: [string | undefined, string | undefined][] = [
  [undefined, undefined], ['', 'true'], ['false', 'true'], ['TRUE', 'true'], ['1', 'true'], ['true', undefined], ['true', 'true'],
];
const stub = (own: string | undefined, broad: string | undefined) => {
  vi.stubEnv('ENABLE_OWN_NUMBER_CONNECT', own);
  vi.stubEnv('ENABLE_CHANNEL_ALLOCATION_OPERATIONS', broad);
};

describe('own-number connect switch', () => {
  it.each(ENVS)('is off for own=%s broad=%s', (own, broad) => {
    stub(own, broad);
    expect(ownNumberConnectEnabled()).toBe(false);
  });
  it('does not read the broad channel switch, and the release hold list is unchanged', () => {
    const helper = readFileSync('lib/channels/own-number-connect.ts', 'utf8');
    expect(helper).not.toMatch(/ENABLE_CHANNEL_ALLOCATION_OPERATIONS|operation-admission/);
    expect(readFileSync('app/api/auth/facebook/discover/route.ts', 'utf8')).not.toMatch(/channelOperationsEnabled|ENABLE_CHANNEL_ALLOCATION_OPERATIONS/);
    expect([...HOLD_FLAGS]).toEqual(['ENABLE_PAYOUTS', 'ENABLE_CHANNEL_ALLOCATION_OPERATIONS']);
  });
});

describe('POST /api/auth/facebook/discover while off', () => {
  it.each(ENVS)('refuses before any Meta call or stored session (own=%s broad=%s)', async (own, broad) => {
    stub(own, broad);
    m.fetch.mockImplementation(async () => Response.json({ access_token: 'private-token' }));
    const res = await discover(post('/api/auth/facebook/discover'));
    expect(res.status).toBe(503);
    expect(await res.json()).toEqual({
      code: 'OWN_NUMBER_CONNECT_UNAVAILABLE',
      error: 'Connecting your own WhatsApp number is coming soon. Nothing has changed for your shop.',
      message: 'Connecting your own WhatsApp number is coming soon. Nothing has changed for your shop.',
    });
    expect(m.fetch).not.toHaveBeenCalled();
    expect(m.save).not.toHaveBeenCalled();
    expect(m.from).not.toHaveBeenCalled();
  });
  it('still asks a signed-out caller to sign in', async () => {
    m.user.mockResolvedValue({ data: { user: null } });
    expect((await discover(post('/api/auth/facebook/discover'))).status).toBe(401);
    expect(m.fetch).not.toHaveBeenCalled();
  });
});

it.each(ENVS)('connection-status reports available:false (own=%s broad=%s)', async (own, broad) => {
  stub(own, broad);
  const res = await status(new NextRequest('https://waaiio.test/api/whatsapp/connection-status?business_id=biz-1'));
  expect(res.status).toBe(200);
  expect(await res.json()).toEqual({ available: false, email_step: own === 'true', active_channel: null, candidate: null });
});

describe('removed routes answer 410 and do nothing', () => {
  it.each([
    ['/api/whatsapp/add-number', addNumber],
    ['/api/whatsapp/add-number?action=resend', addNumber],
    ['/api/whatsapp/add-number?action=verify', addNumber],
    ['/api/whatsapp/embedded-signup', embeddedSignup],
    ['/api/channels/request', channelRequest],
  ] as const)('%s', async (path, handler) => {
    stub('true', 'true');
    const res = await (handler as (r: NextRequest) => Promise<Response>)(post(path));
    expect(res.status).toBe(410);
    expect(await res.json()).toEqual({
      code: 'OWN_NUMBER_ROUTE_REMOVED',
      error: 'This way of setting up a WhatsApp number is no longer available.',
      message: 'This way of setting up a WhatsApp number is no longer available.',
    });
    expect(m.fetch).not.toHaveBeenCalled();
    expect(m.service).not.toHaveBeenCalled();
    expect(m.from).not.toHaveBeenCalled();
  });
});
