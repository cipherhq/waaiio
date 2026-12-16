/**
 * J4 repair diagnostic (handler tests): a refused Reconnect (refresh) at /api/auth/facebook/discover logs which check
 * failed, as counts and yes/no only. No Meta id, phone number, key or secret is ever logged, and the answers
 * (status, code, words) are exactly what they were before the log was added.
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
const MISMATCH = { status: 409, body: { code: 'number_mismatch', error: 'That isn’t the number your shop uses. Choose the same number again.', message: 'That isn’t the number your shop uses. Choose the same number again.' } };

describe('refused refresh: one log line with what Meta returned', () => {
  it('H1: the new key does not hold the shop’s account', async () => {
    grant = { manage: ['8001'] };
    phones = { '8001': [{ id: '5999', display_phone_number: '+44 7700 900123' }] };
    expect(await discover()).toEqual(MISMATCH);
    expect(state.context).toHaveBeenCalledTimes(1);
    expect(state.context).toHaveBeenCalledWith({
      refusal: 'number_mismatch', grant_accounts: 1, grant_usable_accounts: 1, own_account_in_grant: false,
      own_account_can_send: true, own_account_read: false, own_account_phone_count: 0, own_phone_id_listed: false,
      own_phone_digits_match: false, stored_number_present: true, own_phone_in_new_account: false,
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
      own_phone_digits_match: false, stored_number_present: true, own_phone_in_new_account: false,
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
    expect(await discover()).toEqual(MISMATCH);
    expect(state.context).toHaveBeenCalledWith(expect.objectContaining({ grant_accounts: 1, grant_usable_accounts: 1, own_account_in_grant: false, own_account_can_send: false }));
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
      expect(['number_mismatch', 'number_readded']).toContain((ctx as { refusal: string }).refusal);
    }
  });
});

describe('a failing log never changes the answer', () => {
  it.each([
    ['withContext throws', () => { state.context.mockImplementation(() => { throw new Error('log down'); }); }],
    ['warn throws', () => { state.warn.mockImplementation(() => { throw new Error('log down'); }); }],
  ])('%s: still 409 number_mismatch, nothing stored', async (_name, breakLog) => {
    breakLog();
    grant = { manage: ['8001'] };
    phones = { '8001': [] };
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

/** #1336 S2: the same number under a new Messaging Account (J4 repair). */
describe('the shop’s own phone under a new Meta account', () => {
  const own = { id: '5001', display_phone_number: '+234 803 123 4567' };
  const narrowedTo = (waba: string) => ({ status: 200, body: { connection_id: 'handle', refresh: true,
    wabas: [{ waba_id: waba, waba_name: 'Account', phones: [own] }] } });

  it('F1: the stored account is gone and a new one holds the same phone id and digits: narrowed to it, nothing logged', async () => {
    grant = { manage: ['8001'] };
    phones = { '8001': [{ id: '5999', display_phone_number: '+44 7700 900123' }, own] };
    expect(await discover()).toEqual(narrowedTo('8001'));
    expect(state.save).toHaveBeenCalledWith('owner', 'b', expect.objectContaining({ accounts: [{ waba_id: '8001', waba_name: 'Account', phones: [own] }] }));
    expect(state.context).not.toHaveBeenCalled();
  });

  it('F7: two new accounts hold it: the first in Meta’s order', async () => {
    grant = { manage: ['8002', '8001'] };
    phones = { '8001': [own], '8002': [own] };
    expect(await discover()).toEqual(narrowedTo('8002'));
  });

  it('F6: the stored account can still send: it is kept, even when a new one also holds the number', async () => {
    grant = { manage: ['8001', '7001'] };
    phones = { '7001': [own], '8001': [own] };
    expect(await discover()).toEqual(narrowedTo('7001'));
  });

  it('F4 (iii): the new account holding the phone cannot send, another can: number_mismatch, and that account is never read', async () => {
    grant = { manage: ['8001', '8002'], send: ['8002'] };
    phones = { '8001': [own], '8002': [] };
    expect(await discover()).toEqual(MISMATCH);
    expect(state.fetch.mock.calls.some(([url]) => String(url).includes('/8001/phone_numbers'))).toBe(false);
    expect(state.context).toHaveBeenCalledWith(expect.objectContaining({ own_phone_in_new_account: false }));
    expect(state.save).not.toHaveBeenCalled();
  });

  it('F4 (i): no account can send: meta_no_messaging', async () => {
    grant = { manage: ['8001'], send: ['9999'] };
    phones = { '8001': [own] };
    const res = await discover();
    expect([res.status, res.body.code]).toEqual([422, 'meta_no_messaging']);
    expect(state.save).not.toHaveBeenCalled();
  });

  it('F5: other digits or a re-added id under a new account are refused as before', async () => {
    grant = { manage: ['8001'] };
    phones = { '8001': [{ id: '5001', display_phone_number: '+44 7700 900123' }] };
    expect(await discover()).toEqual(MISMATCH);
    phones = { '8001': [{ id: '5002', display_phone_number: '+234 803 123 4567' }] };
    expect((await discover()).body.code).toBe('number_readded');
    expect(state.save).not.toHaveBeenCalled();
  });

  it('B3: the stored account is read but lacks the phone while a new one holds it: refused as before, logged true', async () => {
    grant = { manage: ['7001', '8001'] };
    phones = { '7001': [], '8001': [own] };
    expect(await discover()).toEqual(MISMATCH);
    expect(state.context).toHaveBeenCalledWith(expect.objectContaining({ own_account_read: true, own_phone_in_new_account: true }));
  });
});
