/**
 * J4 repair (handler tests): a refused Reconnect (refresh) at /api/auth/facebook/discover logs which check failed, as
 * counts and yes/no only; no Meta id, phone number, key or secret is ever logged. When Facebook's new sign-in does not
 * hold the shop's account at all, the owner is told which account to choose (meta_account_not_shared, Owner words
 * 2026-12-10); every other answer is unchanged, and a failing log never changes an answer.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { NextRequest } from 'next/server';

const state = vi.hoisted(() => ({
  tables: {} as Record<string, unknown>,
  rpc: vi.fn(),
  fetch: vi.fn(),
  warn: vi.fn(),
  context: vi.fn(),
  save: vi.fn(),
}));
vi.mock('@/lib/channels/own-number-open', () => ({ ownNumberOpenToEveryone: async () => true }));
vi.mock('@/lib/rate-limit', () => ({ rateLimitResponseAsync: async () => null, getRateLimitKey: () => '' }));
vi.mock('@/lib/logger', () => {
  const log = { error: vi.fn(), warn: state.warn, info: vi.fn(), debug: vi.fn() };
  return { logger: { ...log, withContext: (ctx: unknown) => { state.context(ctx); return log; } } };
});
vi.mock('@/lib/whatsapp/embedded-signup-session', () => ({ assertSignupSessionConfigured: () => {}, createSignupSession: state.save }));

function client() {
  const chainFor = (table: string): any => new Proxy({}, {
    get: (_t, key) => {
      const answer = { data: state.tables[table] ?? null, error: null };
      if (key === 'then') return (resolve: (value: unknown) => void) => resolve(answer);
      if (key === 'single' || key === 'maybeSingle') return async () => answer;
      return () => chainFor(table);
    },
  });
  return { from: (table: string) => chainFor(table), rpc: state.rpc, auth: { getUser: async () => ({ data: { user: { id: 'owner' } } }) } };
}
vi.mock('@/lib/supabase/server', () => ({ createClient: async () => client() }));
vi.mock('@/lib/supabase/service', () => ({ createServiceClient: () => client() }));

import { POST } from '@/app/api/auth/facebook/discover/route';

// Distinctive values, so the leak check can look for each one.
const OWN = { id: 'channel-1', phone_number: '2348031234567', phone_number_id: '5001', waba_id: '7001', meta_access_token: 'stored-key' };
const TOKEN = 'fresh-meta-key-value';
const SECRET = 'app-secret-value';

type Phone = { id: string; display_phone_number: string };
let grant: { manage: string[]; send?: string[] };
let phones: Record<string, Phone[]>;

beforeEach(() => {
  vi.unstubAllEnvs();
  state.rpc.mockReset(); state.fetch.mockReset(); state.warn.mockReset(); state.context.mockReset(); state.save.mockReset();
  state.save.mockResolvedValue('handle');
  vi.stubEnv('NEXT_PUBLIC_META_APP_ID', 'app-1');
  vi.stubEnv('META_APP_SECRET', SECRET);
  vi.stubEnv('ENABLE_OWN_NUMBER_CONNECT', 'true');
  state.tables = { businesses: { owner_id: 'owner' }, whatsapp_channels: [OWN], own_number_connect_mode: { mode: 'everyone', ends_at: null } };
  // The shop already has its own number: a Reconnect is a refresh.
  state.rpc.mockImplementation(async (name: string) => ({ data: name === 'own_number_precheck' ? { allowed: false, reason: 'already_connected' } : true, error: null }));
  grant = { manage: ['7001'] };
  phones = { '7001': [{ id: '5001', display_phone_number: '+234 803 123 4567' }] };
  vi.stubGlobal('fetch', state.fetch);
  state.fetch.mockImplementation(async (url: string) => {
    if (url.includes('oauth/access_token')) return Response.json({ access_token: TOKEN, expires_in: 3600 });
    if (url.includes('debug_token')) {
      return Response.json({ data: { is_valid: true, app_id: 'app-1', granular_scopes: [
        { scope: 'whatsapp_business_management', target_ids: grant.manage },
        { scope: 'whatsapp_business_messaging', ...(grant.send ? { target_ids: grant.send } : {}) },
      ] } });
    }
    const listed = /\/(\d+)\/phone_numbers/.exec(url);
    if (listed) return Response.json({ data: phones[listed[1]] ?? [] });
    return Response.json({ id: 'x', name: 'Account' });
  });
});

const discover = async () => {
  const response = await POST(new NextRequest('https://waaiio.test/api/auth/facebook/discover', {
    method: 'POST', headers: { origin: 'https://waaiio.test', 'content-type': 'application/json' },
    body: JSON.stringify({ code: 'code', business_id: 'b' }),
  }));
  return { status: response.status, body: await response.json() };
};
const NOT_SHARED = { status: 409, body: { code: 'meta_account_not_shared', error: "Facebook didn't share your shop's WhatsApp account. Tap Reconnect and, in Facebook, choose the account that holds your number.", message: "Facebook didn't share your shop's WhatsApp account. Tap Reconnect and, in Facebook, choose the account that holds your number." } };
const MISMATCH = { status: 409, body: { code: 'number_mismatch', error: 'That isn’t the number your shop uses. Choose the same number again.', message: 'That isn’t the number your shop uses. Choose the same number again.' } };

describe('refused refresh: one log line with what Meta returned', () => {
  it('H1: the new key does not hold the shop’s account', async () => {
    grant = { manage: ['8001'] };
    phones = { '8001': [{ id: '5999', display_phone_number: '+44 7700 900123' }] };
    expect(await discover()).toEqual(NOT_SHARED);
    expect(state.context).toHaveBeenCalledTimes(1);
    expect(state.context).toHaveBeenCalledWith({
      refusal: 'meta_account_not_shared', grant_accounts: 1, grant_usable_accounts: 1, own_account_in_grant: false,
      own_account_can_send: true, own_account_read: false, own_account_phone_count: 0, own_phone_id_listed: false,
      own_phone_digits_match: false, stored_number_present: true,
    });
    expect(state.warn).toHaveBeenCalledWith('[OWN-NUMBER] refresh refused at discover');
    expect(state.save).not.toHaveBeenCalled();
  });

  it('H3: the account is there but its phone list lacks the shop’s number', async () => {
    grant = { manage: ['7001', '8001'] };
    phones = { '7001': [{ id: '5999', display_phone_number: '+44 7700 900123' }], '8001': [] };
    expect(await discover()).toEqual(MISMATCH);
    expect(state.context).toHaveBeenCalledWith({
      refusal: 'number_mismatch', grant_accounts: 2, grant_usable_accounts: 2, own_account_in_grant: true,
      own_account_can_send: true, own_account_read: true, own_account_phone_count: 1, own_phone_id_listed: false,
      own_phone_digits_match: false, stored_number_present: true,
    });
  });

  it('same Meta id, other digits', async () => {
    phones = { '7001': [{ id: '5001', display_phone_number: '+44 7700 900123' }] };
    expect(await discover()).toEqual(MISMATCH);
    expect(state.context).toHaveBeenCalledWith(expect.objectContaining({ own_phone_id_listed: true, own_phone_digits_match: false, own_account_phone_count: 1 }));
  });

  it('the shop’s account can only be read, another can send: still the same answer, logged as such', async () => {
    grant = { manage: ['8001'], send: ['8001'] };
    phones = { '8001': [] };
    expect(await discover()).toEqual(NOT_SHARED);
    expect(state.context).toHaveBeenCalledWith(expect.objectContaining({ refusal: 'meta_account_not_shared', grant_accounts: 1, grant_usable_accounts: 1, own_account_in_grant: false, own_account_can_send: false }));
  });

  it('number added again under a new id: number_readded, logged as such', async () => {
    phones = { '7001': [{ id: '5002', display_phone_number: '+234 803 123 4567' }] };
    const res = await discover();
    expect(res.status).toBe(409);
    expect(res.body.code).toBe('number_readded');
    expect(state.context).toHaveBeenCalledWith(expect.objectContaining({ refusal: 'number_readded', own_account_read: true, own_phone_id_listed: false }));
  });

  it('no id, number, key or secret is ever logged', async () => {
    grant = { manage: ['8001', '7001'], send: ['8001'] };
    phones = { '7001': [{ id: '5002', display_phone_number: '+234 803 123 4567' }], '8001': [{ id: '5999', display_phone_number: '+44 7700 900123' }] };
    await discover();
    const logged = JSON.stringify([state.context.mock.calls, state.warn.mock.calls]);
    for (const value of ['7001', '8001', '5001', '5002', '5999', '2348031234567', '447700900123', TOKEN, SECRET, OWN.meta_access_token, 'channel-1', 'owner']) {
      expect(logged).not.toContain(value);
    }
    for (const [ctx] of state.context.mock.calls) {
      for (const v of Object.values(ctx as Record<string, unknown>)) expect(['boolean', 'number', 'string'].includes(typeof v)).toBe(true);
      expect(['number_mismatch', 'number_readded', 'meta_account_not_shared']).toContain((ctx as { refusal: string }).refusal);
    }
  });
});

describe('J4 words: only when Facebook did not share the shop’s account', () => {
  it('the account is shared but the number is not in it: still number_mismatch, not the new words', async () => {
    phones = { '7001': [{ id: '5999', display_phone_number: '+44 7700 900123' }] };
    expect(await discover()).toEqual(MISMATCH);
  });
  it('the shop’s number shows up again under a new id in another account: number_readded wins', async () => {
    grant = { manage: ['8001'] };
    phones = { '8001': [{ id: '5002', display_phone_number: '+234 803 123 4567' }] };
    const res = await discover();
    expect(res.status).toBe(409);
    expect(res.body.code).toBe('number_readded');
  });
  it('a first connect never gets the new words', async () => {
    state.rpc.mockImplementation(async (name: string) => ({ data: name === 'own_number_precheck' ? { allowed: true, reason: null } : true, error: null }));
    grant = { manage: ['8001'] };
    phones = { '8001': [{ id: '5999', display_phone_number: '+44 7700 900123' }] };
    const res = await discover();
    expect(res.status).toBe(200);
    expect(res.body.refresh).toBe(false);
  });
});

describe('a failing log never changes the answer', () => {
  it.each([
    ['withContext throws', () => { state.context.mockImplementation(() => { throw new Error('log down'); }); }],
    ['warn throws', () => { state.warn.mockImplementation(() => { throw new Error('log down'); }); }],
  ])('%s: still the 409 refusal, nothing stored', async (_name, breakLog) => {
    breakLog();
    grant = { manage: ['8001'] };
    phones = { '8001': [] };
    expect(await discover()).toEqual(NOT_SHARED);
    breakLog();
    grant = { manage: ['7001'] };
    phones = { '7001': [{ id: '5999', display_phone_number: '+44 7700 900123' }] };
    expect(await discover()).toEqual(MISMATCH);
    expect(state.save).not.toHaveBeenCalled();
  });
  it('warn throws on a readded number: still 409 number_readded', async () => {
    state.warn.mockImplementation(() => { throw new Error('log down'); });
    phones = { '7001': [{ id: '5002', display_phone_number: '+234 803 123 4567' }] };
    const res = await discover();
    expect(res.status).toBe(409);
    expect(res.body.code).toBe('number_readded');
  });
});

describe('unchanged answers: nothing is logged when the check passes', () => {
  it('a matching refresh still returns the one number, and logs nothing', async () => {
    const res = await discover();
    expect(res).toEqual({ status: 200, body: { connection_id: 'handle', refresh: true,
      wabas: [{ waba_id: '7001', waba_name: 'Account', phones: [{ id: '5001', display_phone_number: '+234 803 123 4567' }] }] } });
    expect(state.context).not.toHaveBeenCalled();
    expect(state.warn).not.toHaveBeenCalled();
  });

  it('a first connect lists every number and logs nothing', async () => {
    state.rpc.mockImplementation(async (name: string) => ({ data: name === 'own_number_precheck' ? { allowed: true, reason: null } : true, error: null }));
    const res = await discover();
    expect(res.status).toBe(200);
    expect(res.body.refresh).toBe(false);
    expect(state.context).not.toHaveBeenCalled();
  });

  it('own account listed without messaging: still meta_no_messaging, no diagnostic line', async () => {
    grant = { manage: ['7001', '8001'], send: ['8001'] };
    const res = await discover();
    expect(res.status).toBe(422);
    expect(res.body.code).toBe('meta_no_messaging');
    expect(state.context).not.toHaveBeenCalled();
  });
});
