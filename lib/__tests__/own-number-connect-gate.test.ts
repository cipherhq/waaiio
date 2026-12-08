/** Own-number connect: the switch, its callers, the routes while off, and the removed routes. */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { NextRequest } from 'next/server';

const m = vi.hoisted(() => ({ user: vi.fn(), from: vi.fn(), service: vi.fn(), fetch: vi.fn(), save: vi.fn(), rpc: vi.fn(), tables: [] as string[] }));
vi.mock('@/lib/supabase/server', () => ({ createClient: async () => ({ auth: { getUser: m.user }, from: m.from }) }));
vi.mock('@/lib/supabase/service', () => ({ createServiceClient: m.service }));
vi.mock('@/lib/whatsapp/embedded-signup-session', () => ({ assertSignupSessionConfigured: () => {}, createSignupSession: m.save, consumeSignupSession: m.save }));
vi.mock('@/lib/rate-limit', () => ({ rateLimitResponseAsync: async () => null, getRateLimitKey: () => 'fixture' }));

import { ownNumberOpenFor, ownNumberText } from '@/lib/channels/own-number-connect';
import { POST as discover } from '@/app/api/auth/facebook/discover/route';
import { GET as status } from '@/app/api/whatsapp/connection-status/route';
import { POST as callback } from '@/app/api/auth/facebook/callback/route';
import { POST as addNumber } from '@/app/api/whatsapp/add-number/route';
import { POST as embeddedSignup } from '@/app/api/whatsapp/embedded-signup/route';
import { POST as channelRequest } from '@/app/api/channels/request/route';
import { HOLD_FLAGS } from '../../scripts/release-v3/platform.mjs';

const post = (path: string) => new NextRequest(`https://waaiio.test${path}`, {
  method: 'POST', headers: { origin: 'https://waaiio.test', 'content-type': 'application/json' },
  body: JSON.stringify(path.endsWith('/callback')
    ? { business_id: 'biz-1', connection_id: 'a', waba_id: '1', phone_number_id: '2' }
    : { code: 'meta-code', business_id: 'biz-1', phone_number: '+2348031234567' }),
});
let mode: unknown;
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
  // The database says yes to everything, so only the switch in the code can refuse.
  m.rpc.mockImplementation(async (name: string) => ({ data: name === 'own_number_precheck' ? { allowed: true, reason: null } : true, error: null }));
  m.tables = [];
  m.service.mockReturnValue({ rpc: m.rpc, from: (table: string) => { m.tables.push(table); return chain(table === 'own_number_connect_mode' ? mode : null); } });
  mode = { mode: 'everyone', business_id: null, ends_at: null };
});
afterEach(() => { vi.unstubAllEnvs(); vi.unstubAllGlobals(); });

// Every way the env can be wrong: with the mode open to everyone, none may turn it on.
const ENVS: [string | undefined, string | undefined][] = [
  [undefined, undefined], ['', 'true'], ['false', 'true'], ['TRUE', 'true'], ['1', 'true'], [' true', 'true'],
];
const stub = (own: string | undefined, broad: string | undefined) => {
  vi.stubEnv('ENABLE_OWN_NUMBER_CONNECT', own);
  vi.stubEnv('ENABLE_CHANNEL_ALLOCATION_OPERATIONS', broad);
};
const open = (id = 'biz-1') => ownNumberOpenFor(m.service(), id);
const soon = (ms: number) => new Date(Date.now() + ms).toISOString();

describe('own-number connect switch', () => {
  it.each(ENVS)('env own=%s broad=%s: off, and the mode row is not even read', async (own, broad) => {
    stub(own, broad);
    expect(await open()).toBe(false);
    expect(m.tables).toEqual([]);
  });
  it.each([
    ['everyone', { mode: 'everyone', business_id: null, ends_at: null }, true],
    ['this shop, in time', { mode: 'one_shop', business_id: 'biz-1', ends_at: soon(60_000) }, true],
    ['this shop, ended', { mode: 'one_shop', business_id: 'biz-1', ends_at: soon(-1) }, false],
    ['this shop, no end', { mode: 'one_shop', business_id: 'biz-1', ends_at: null }, false],
    ['another shop', { mode: 'one_shop', business_id: 'biz-2', ends_at: soon(60_000) }, false],
    ['off', { mode: 'off', business_id: null, ends_at: null }, false],
    ['unknown', { mode: 'EVERYONE', business_id: null, ends_at: null }, false],
    ['missing', null, false],
  ] as const)('env on, mode %s', async (_n, row, expected) => {
    stub('true', undefined);
    mode = row;
    expect(await open()).toBe(expected);
  });
  it('env on, mode unreadable: off', async () => {
    stub('true', undefined);
    m.service.mockReturnValue({ from: () => { throw new Error('down'); } });
    expect(await open()).toBe(false);
  });
  it('does not read the broad channel switch, and the release hold list is unchanged', () => {
    for (const f of ['lib/channels/own-number-connect.ts', 'lib/channels/own-number-attempt.ts', 'app/api/auth/facebook/discover/route.ts', 'app/api/auth/facebook/callback/route.ts', 'app/api/whatsapp/connection-status/route.ts']) {
      expect(readFileSync(f, 'utf8')).not.toMatch(/channelOperationsEnabled|ENABLE_CHANNEL_ALLOCATION_OPERATIONS|operation-admission/);
    }
    expect([...HOLD_FLAGS]).toEqual(['ENABLE_PAYOUTS', 'ENABLE_CHANNEL_ALLOCATION_OPERATIONS']);
  });
});

describe('callers', () => {
  function sources(dir: string): string[] {
    return readdirSync(dir, { withFileTypes: true }).flatMap(e => {
      const path = join(dir, e.name);
      if (e.isDirectory()) return e.name === '__tests__' || e.name === 'node_modules' ? [] : sources(path);
      return /\.(ts|tsx|mjs|js)$/.test(e.name) ? [path] : [];
    });
  }
  const all = ['app', 'lib', 'components', 'admin/src', 'supabase/functions', 'scripts'].flatMap(sources);
  const callers = (text: string) => all.filter(f => readFileSync(f, 'utf8').includes(text)).sort();
  it('nothing calls promote itself except the old finish route (behind the old switch)', () => {
    expect(callers("'promote_channel_candidate'")).toEqual([]);
    expect(callers('promote_candidate_with_merchant_auth')).toEqual(['app/api/whatsapp/add-number/finish/route.ts']);
  });
  it.each([
    ["'own_number_connect'", 'app/api/auth/facebook/callback/route.ts'], ["'own_number_start_attempt'", 'app/api/auth/facebook/callback/route.ts'],
    ["'own_number_refresh'", 'app/api/auth/facebook/callback/route.ts'], ["'own_number_precheck'", 'lib/channels/own-number-connect.ts'],
  ])('%s is called from one place', (name, file) => { expect(callers(name)).toEqual([file]); });
  it('no unknown text is ever shown: every code has words, an unknown one gets the plain ones', () => {
    expect(ownNumberText('anything')).toBe('Something went wrong. Please try again.');
    expect(ownNumberText('constructor')).toBe('Something went wrong. Please try again.');
  });
});

describe('while off', () => {
  it.each(ENVS)('discover and callback refuse before any Meta call, stored or used sign-in (own=%s broad=%s)', async (own, broad) => {
    stub(own, broad);
    m.fetch.mockImplementation(async () => Response.json({ access_token: 'private-token' }));
    for (const res of [await discover(post('/api/auth/facebook/discover')), await callback(post('/api/auth/facebook/callback'))]) {
      expect(res.status).toBe(503);
      expect(await res.json()).toEqual({
        code: 'OWN_NUMBER_CONNECT_UNAVAILABLE',
        error: 'Connecting your own WhatsApp number is coming soon. Nothing has changed for your shop.',
        message: 'Connecting your own WhatsApp number is coming soon. Nothing has changed for your shop.',
      });
    }
    expect(m.fetch).not.toHaveBeenCalled();
    expect(m.save).not.toHaveBeenCalled();
  });
  it('a shop of another owner is refused even if its row can be read', async () => {
    stub('true', undefined);
    m.from.mockReturnValue(chain({ id: 'biz-1', owner_id: 'someone-else' }));
    expect((await discover(post('/api/auth/facebook/discover'))).status).toBe(403);
    expect((await callback(post('/api/auth/facebook/callback'))).status).toBe(403);
    expect(m.service).not.toHaveBeenCalled();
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
  expect(await res.json()).toEqual({ available: false, refresh: false, change: false, refusal: null, email_step: false, active_channel: null, candidate: null });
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
