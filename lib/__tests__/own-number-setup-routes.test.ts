/**
 * Own number S4 part B, server words (handler tests): D8 and D11 (Facebook discover), E8 (shop link), C23
 * (catalog sync) and C15 (old disconnect and step-up routes). Off keeps today's words; open = the switch is on
 * for everyone. Only the words change: status codes stay as they are.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { NextRequest } from 'next/server';

const state = vi.hoisted(() => ({
  open: false,
  tables: {} as Record<string, unknown>,
  rpc: vi.fn(),
  fetch: vi.fn(),
}));
vi.mock('@/lib/channels/own-number-open', () => ({ ownNumberOpenToEveryone: async () => state.open }));
vi.mock('@/lib/rate-limit', () => ({ rateLimitResponseAsync: async () => null, getRateLimitKey: () => '' }));
vi.mock('@/lib/logger', () => ({ logger: { error: vi.fn(), warn: vi.fn(), info: vi.fn() } }));
vi.mock('@/lib/whatsapp/embedded-signup-session', () => ({ assertSignupSessionConfigured: () => {}, createSignupSession: async () => 'handle' }));
vi.mock('@/lib/channels/operation-admission', () => ({ channelOperationsEnabled: () => true, CHANNEL_OPERATIONS_UNAVAILABLE: {} }));
vi.mock('@/lib/merchant-step-up', async importOriginal => {
  const actual = await importOriginal<typeof import('@/lib/merchant-step-up')>();
  return { ...actual, prepareMerchantStepUp: async () => { throw new actual.MerchantStepUpError('NO_TOTP_ENROLLED'); } };
});
vi.mock('@/lib/channels/catalog', () => ({ assertDedicatedCatalogAccess: async () => null, getCurrencyForCountry: () => 'NGN', CatalogService: class {} }));

/** Any query chain; `single`/`maybeSingle`/awaiting answer the table's row. */
function client() {
  const chainFor = (table: string): any => new Proxy({}, {
    get: (_t, key) => {
      const answer = { data: state.tables[table] ?? null, error: null };
      if (key === 'then') return (resolve: (value: unknown) => void) => resolve(answer);
      if (key === 'single' || key === 'maybeSingle') return async () => answer;
      return () => chainFor(table);
    },
  });
  return {
    from: (table: string) => chainFor(table),
    rpc: state.rpc,
    auth: {
      getUser: async () => ({ data: { user: { id: 'owner' } } }),
      getSession: async () => ({ data: { session: { access_token: 'token' } } }),
      getClaims: async () => ({ data: { claims: { session_id: 'session', sub: 'owner' } } }),
    },
  };
}
vi.mock('@/lib/supabase/server', () => ({ createClient: async () => client() }));
vi.mock('@/lib/supabase/service', () => ({ createServiceClient: () => client() }));

beforeEach(() => {
  state.open = false;
  state.tables = {};
  state.rpc.mockReset();
  state.fetch.mockReset();
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
});

const post = (url: string, body: object, method = 'POST') => new NextRequest(url, {
  method, headers: { origin: 'https://waaiio.test', 'content-type': 'application/json' }, body: JSON.stringify(body),
});

describe('D8, D11: Facebook discover', () => {
  beforeEach(() => {
    vi.stubEnv('NEXT_PUBLIC_META_APP_ID', 'app-1');
    vi.stubEnv('META_APP_SECRET', 'secret');
    vi.stubEnv('ENABLE_OWN_NUMBER_CONNECT', 'true');
    state.tables.businesses = { owner_id: 'owner' };
    state.tables.own_number_connect_mode = { mode: 'everyone', ends_at: null };
    state.rpc.mockImplementation(async (name: string) => ({ data: name === 'own_number_precheck' ? { allowed: true, reason: null } : true, error: null }));
    vi.stubGlobal('fetch', state.fetch);
  });
  const discover = async () => {
    const { POST } = await import('@/app/api/auth/facebook/discover/route');
    const response = await POST(post('https://waaiio.test/api/auth/facebook/discover', { code: 'code', business_id: 'b' }));
    return { status: response.status, message: (await response.json()).message };
  };
  const meta = (debug: object | null, exchange = true) => state.fetch.mockImplementation(async (url: string) => {
    if (url.includes('oauth/access_token')) return exchange ? Response.json({ access_token: 't', expires_in: 3600 }) : new Response('no', { status: 400 });
    if (url.includes('debug_token')) return Response.json(debug);
    return Response.json({ data: [] });
  });

  it.each([
    [false, 'Failed to exchange Facebook authorization code. Please reconnect with Meta.'],
    [true, 'Something went wrong. Please connect with Facebook again.'],
  ])('code exchange fails, open=%s', async (open, text) => {
    state.open = open; meta(null, false);
    expect(await discover()).toEqual({ status: 400, message: text });
  });
  it.each([
    [false, 'Meta authorization does not match this application. Please reconnect.'],
    [true, 'Something went wrong. Please connect with Facebook again.'],
  ])('another application, open=%s', async (open, text) => {
    state.open = open; meta({ data: { is_valid: true, app_id: 'other' } });
    expect(await discover()).toEqual({ status: 403, message: text });
  });
  it.each([
    [false, 'Meta authorization expired. Please reconnect.'],
    [true, 'Something went wrong. Please connect with Facebook again.'],
  ])('expired, open=%s', async (open, text) => {
    state.open = open; meta({ data: { is_valid: true, app_id: 'app-1', expires_at: 1 } });
    expect(await discover()).toEqual({ status: 403, message: text });
  });
  it.each([
    [false, 'No WhatsApp Business Account found. Please complete the Facebook signup flow.'],
    [true, "We couldn't find a WhatsApp account. Please connect with Facebook again."],
  ])('no account shared, open=%s', async (open, text) => {
    state.open = open; meta({ data: { is_valid: true, app_id: 'app-1', granular_scopes: [] } });
    expect(await discover()).toEqual({ status: 400, message: text });
  });
});

describe('E8: the shop link points at a row that is gone', () => {
  it.each([
    [false, 'The assigned WhatsApp channel is no longer available.'],
    [true, "This business's WhatsApp isn't available right now."],
  ])('open=%s', async (open, text) => {
    state.open = open;
    state.tables.businesses = { id: 'b', name: 'Shop', status: 'active', messaging_suspended: false, assigned_channel_id: 'gone' };
    const { resolveBusinessChannel } = await import('@/app/m/resolve');
    const response = await resolveBusinessChannel('11111111-1111-4111-8111-111111111111') as Response;
    expect(response.status).toBe(503);
    expect(await response.text()).toContain(text.replace(/'/g, '&#039;'));
  });
  it('no channel at all keeps today\'s words in both states', async () => {
    state.open = true;
    state.tables.businesses = { id: 'b', name: 'Shop', status: 'active', messaging_suspended: false };
    const { resolveBusinessChannel } = await import('@/app/m/resolve');
    const response = await resolveBusinessChannel('11111111-1111-4111-8111-111111111111') as Response;
    expect(await response.text()).toContain('This business has not connected WhatsApp yet.');
  });
});

describe('C23: catalog sync with an own-number row that has no usable key', () => {
  it.each([
    [false, "Syncing your catalog needs your own WhatsApp number. That's coming soon."],
    [true, 'Syncing your catalog needs your own WhatsApp number. If you already have one, choose Reconnect in WhatsApp Setup.'],
  ])('open=%s', async (open, text) => {
    state.open = open;
    state.tables.businesses = { id: 'b', name: 'Shop', country_code: 'NG' };
    state.tables.whatsapp_channels = { meta_access_token: null, waba_id: '7001', channel_type: 'dedicated', connection_method: 'embedded_signup' };
    const { POST } = await import('@/app/api/catalog/sync/route');
    const response = await POST(post('https://waaiio.test/api/catalog/sync', { business_id: 'b' }));
    expect(response.status).toBe(400);
    expect((await response.json()).error).toBe(text);
  });
});

describe('C15: the old disconnect and step-up routes', () => {
  it.each([
    [false, 'Two-factor authentication is required to disconnect your WhatsApp number.'],
    [true, 'Please contact Waaiio support to do this.'],
  ])('disconnect without a step-up, open=%s', async (open, text) => {
    state.open = open;
    const { DELETE } = await import('@/app/api/settings/whatsapp-channel/route');
    const response = await DELETE(post('https://waaiio.test/api/settings/whatsapp-channel', { business_id: 'b' }, 'DELETE'));
    expect(response.status).toBe(403);
    expect(await response.json()).toEqual({ error: text, code: 'STEP_UP_REQUIRED' });
  });
  it.each([
    [false, 'Two-factor authentication is required for this operation. Please enable 2FA in your account settings first.'],
    [true, 'Please contact Waaiio support to do this.'],
  ])('step-up without an authenticator, open=%s', async (open, text) => {
    state.open = open;
    state.tables.businesses = { id: 'b', owner_id: 'owner' };
    state.tables.whatsapp_channel_candidates = { id: 'candidate' };
    const { POST } = await import('@/app/api/settings/whatsapp-channel/step-up/prepare/route');
    const response = await POST(post('https://waaiio.test/api/settings/whatsapp-channel/step-up/prepare', { business_id: 'b', action_type: 'channel_number_change', candidate_id: 'candidate' }));
    expect(response.status).toBe(403);
    expect(await response.json()).toEqual({ error: text, code: 'NO_TOTP_ENROLLED' });
  });
});
