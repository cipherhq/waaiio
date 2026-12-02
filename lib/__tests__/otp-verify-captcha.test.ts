/**
 * #1175 F5, C1 A, Q1 A: the WhatsApp-code path in route mode.
 * - /api/auth/otp/send needs a sign-in bot pass before a code is sent; before
 *   route mode no pass is asked for, as today.
 * - /api/auth/otp/verify signs the account in with a server-issued one-time
 *   sign-in (admin magic-link token verified on the cookie client): no
 *   temporary password is set, and a paused password does not stop it.
 *   Before route mode it uses today's temporary-password path.
 * Real route handlers; Supabase, the OTP challenge and Meta are mocked.
 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { NextRequest } from 'next/server';
import { createFakeUpstash } from './helpers/fake-upstash';

const fake = createFakeUpstash();
const m = vi.hoisted(() => ({
  storeOn: true,
  profiles: [] as Array<{ id: string; phone: string; first_name: string | null }>,
  authUsers: [] as Array<{ id: string; phone: string; email: string; phone_confirmed_at?: string | null; email_confirmed_at?: string | null }>,
  /** Which account owns each email (as Supabase would resolve a magic link). */
  emailOwner: new Map<string, string>(),
  updateUserById: vi.fn(async (_id: string, _attrs: Record<string, unknown>) => ({ data: {}, error: null as null | { message: string } })),
  createUser: vi.fn(async (attrs: Record<string, unknown>) => { m.emailOwner.set(String(attrs.email), 'new-user'); return { data: { user: { id: 'new-user', email: attrs.email } }, error: null }; }),
  generateLink: vi.fn(async ({ email }: { email: string }) => ({
    data: { properties: { hashed_token: `hash-${email}` }, user: { id: m.emailOwner.get(email) ?? 'nobody' } }, error: null,
  })),
  verifyOtp: vi.fn(async ({ token_hash }: { token_hash: string }) => ({
    data: { session: {}, user: { id: m.emailOwner.get(token_hash.replace(/^hash-/, '')) ?? 'nobody' } }, error: null,
  })),
  cookieSignOut: vi.fn(async () => ({ error: null })),
  signInWithPassword: vi.fn(async () => ({ error: null })),
  orchestrate: vi.fn(async () => ({ sent: true, deliveryPath: 'primary', waMessageId: 'wamid' })),
}));

vi.mock('@/lib/rate-limit', () => ({
  getSharedRedis: () => (m.storeOn ? fake.redis : null),
  rateLimitResponseAsync: vi.fn(async () => null),
  getRateLimitKey: () => 'k',
}));
vi.mock('@sentry/nextjs', () => ({ captureMessage: vi.fn() }));
vi.mock('@/lib/supabase/service', () => ({
  createServiceClient: () => ({
    from: (table: string) => {
      const filters: Array<[string, unknown]> = [];
      const rows = () => (table === 'profiles' ? m.profiles : []).filter((p) => filters.every(([k, v]) => (p as Record<string, unknown>)[k] === v));
      const chain: Record<string, any> = {};
      chain.select = () => chain;
      chain.eq = (c: string, v: unknown) => { filters.push([c, v]); return chain; };
      chain.limit = async (n: number) => ({ data: rows().slice(0, n), error: null });
      chain.maybeSingle = async () => ({ data: rows()[0] ?? null, error: null });
      chain.insert = async () => ({ error: null });
      return chain;
    },
    auth: {
      admin: {
        getUserById: async (id: string) => ({ data: { user: m.authUsers.find((u) => u.id === id) ?? null }, error: null }),
        updateUserById: m.updateUserById,
        createUser: m.createUser,
        generateLink: m.generateLink,
      },
    },
  }),
}));
vi.mock('@/lib/supabase/server', () => ({
  createClient: async () => ({ auth: { signInWithPassword: m.signInWithPassword, verifyOtp: m.verifyOtp, signOut: m.cookieSignOut } }),
}));
vi.mock('@/lib/otp-phone-token', () => ({
  verifyPhoneOtp: vi.fn(async () => ({ valid: true })),
  generatePhonePassword: vi.fn(() => 'temp-password'),
  generatePhoneOtp: vi.fn(async () => ({ code: '123456', challengeId: 'ch-1' })),
}));
vi.mock('@/lib/channels/otp-send-orchestrator', () => ({ orchestrateOtpSend: m.orchestrate }));
vi.mock('@/lib/channels/direct-route-attempt', () => ({ withDirectRouteAttempt: vi.fn() }));
vi.mock('@/lib/channels/meta-cloud', () => ({ MetaCloudService: class {} }));
vi.mock('@/lib/channels/staging-whatsapp-routing', () => ({ isStagingWhatsAppRouting: () => false, loadStagingDesignatedChannel: vi.fn() }));
vi.mock('@/lib/security/session-bind', () => ({ bindSession: vi.fn(async () => {}) }));
vi.mock('@/lib/security/create-security-event', () => ({ createSecurityEvent: vi.fn(async () => {}) }));
vi.mock('@/lib/signup-gate', () => ({ isSignupOpen: async () => true }));

const PHONE = '+2348011112222';
const CONFIRMED = '2026-01-01T00:00:00Z';

function routeModeEnv(on: boolean) {
  vi.stubEnv('NEXT_PUBLIC_SIGNIN_TURNSTILE_SITE_KEY', on ? 'site' : '');
  vi.stubEnv('SIGNIN_TURNSTILE_SECRET_KEY', on ? 'signin-secret' : '');
  vi.stubEnv('SUPABASE_SECRET_KEY', on ? 'sb_secret_x' : '');
  vi.stubEnv('NEXT_PUBLIC_SUPABASE_URL', 'https://example.supabase.co');
}
const siteverify = vi.fn(async (_u: string, init?: RequestInit) => {
  const b = JSON.parse(String(init?.body));
  return new Response(JSON.stringify({ success: b.response === 'good-pass' && b.secret === 'signin-secret' }), { status: 200 });
});

async function load() {
  vi.resetModules();
  return {
    send: (await import('@/app/api/auth/otp/send/route')).POST,
    verify: (await import('@/app/api/auth/otp/verify/route')).POST,
  };
}
const post = (url: string, body: unknown) => new NextRequest(url, {
  method: 'POST', headers: { 'content-type': 'application/json', 'x-forwarded-for': '1.2.3.4' }, body: JSON.stringify(body),
});

beforeEach(() => {
  vi.clearAllMocks();
  fake.reset();
  m.storeOn = true;
  m.profiles = [];
  m.authUsers = [];
  m.emailOwner = new Map([['owner@example.com', 'owner'], ['2348011112222@phone.waaiio.com', 'owner']]);
  m.updateUserById.mockImplementation(async () => ({ data: {}, error: null }));
  m.generateLink.mockImplementation(async ({ email }: { email: string }) => ({
    data: { properties: { hashed_token: `hash-${email}` }, user: { id: m.emailOwner.get(email) ?? 'nobody' } }, error: null,
  }));
  m.verifyOtp.mockImplementation(async ({ token_hash }: { token_hash: string }) => ({
    data: { session: {}, user: { id: m.emailOwner.get(token_hash.replace(/^hash-/, '')) ?? 'nobody' } }, error: null,
  }));
  vi.stubGlobal('fetch', siteverify);
  routeModeEnv(true);
});
afterEach(() => { vi.unstubAllEnvs(); vi.unstubAllGlobals(); });

describe('WhatsApp-code request (otp/send)', () => {
  it('route mode: no pass or a forged pass → W1, and no code is sent', async () => {
    const { send } = await load();
    for (const captchaToken of [undefined, 'forged']) {
      const res = await send(post('http://localhost/api/auth/otp/send', { phone: PHONE, captchaToken }));
      expect(res.status).toBe(403);
      expect((await res.json()).message).toBe('Please complete the security check and try again.');
    }
    expect(m.orchestrate).not.toHaveBeenCalled();
  });

  it('route mode: a good pass sends the code', async () => {
    const { send } = await load();
    const res = await send(post('http://localhost/api/auth/otp/send', { phone: PHONE, captchaToken: 'good-pass' }));
    expect(res.status).toBe(200);
    expect(m.orchestrate).toHaveBeenCalledTimes(1);
  });

  it('before route mode: no pass is asked for, as today', async () => {
    routeModeEnv(false);
    const { send } = await load();
    const res = await send(post('http://localhost/api/auth/otp/send', { phone: PHONE }));
    expect(res.status).toBe(200);
    expect(siteverify).not.toHaveBeenCalled();
  });
});

describe('WhatsApp-code sign-in (otp/verify)', () => {
  const verifyBody = { phone: PHONE, otp: '123456', pin_id: 'ch-1' };

  it('route mode, existing account: one-time sign-in on its email; no temporary password is set', async () => {
    m.profiles = [{ id: 'owner', phone: PHONE, first_name: 'Ada' }];
    m.authUsers = [{ id: 'owner', phone: '2348011112222', email: 'owner@example.com', phone_confirmed_at: CONFIRMED, email_confirmed_at: CONFIRMED }];
    const { verify } = await load();
    const res = await verify(post('http://localhost/api/auth/otp/verify', verifyBody));
    expect(res.status).toBe(200);
    expect(await res.json()).toMatchObject({ user_id: 'owner', is_new_user: false });
    expect(m.generateLink).toHaveBeenCalledWith({ type: 'magiclink', email: 'owner@example.com' });
    expect(m.verifyOtp).toHaveBeenCalledWith({ token_hash: 'hash-owner@example.com', type: 'magiclink' });
    expect(m.signInWithPassword).not.toHaveBeenCalled();
    for (const call of m.updateUserById.mock.calls as unknown as Array<[string, Record<string, unknown>]>) {
      expect(call[1]).not.toHaveProperty('password');
      // Already this number, confirmed: the confirmation time is left alone.
      expect(call[1]).not.toHaveProperty('phone_confirm');
    }
  });

  it('route mode: works while the account’s password sign-in is paused (F5)', async () => {
    m.profiles = [{ id: 'owner', phone: PHONE, first_name: 'Ada' }];
    m.authUsers = [{ id: 'owner', phone: '2348011112222', email: 'owner@example.com', phone_confirmed_at: CONFIRMED, email_confirmed_at: CONFIRMED }];
    const { pauseKeys } = await import('@/lib/auth/signin-pause');
    await fake.redis.set(pauseKeys('sb_secret_x', 'owner@example.com').pause, '1', { px: 15 * 60_000 });
    const { verify } = await load();
    expect((await verify(post('http://localhost/api/auth/otp/verify', verifyBody))).status).toBe(200);
    expect(m.verifyOtp).toHaveBeenCalled();
  });

  it('route mode, new phone: the account is created without a password and signed in once', async () => {
    const { verify } = await load();
    const res = await verify(post('http://localhost/api/auth/otp/verify', verifyBody));
    expect(res.status).toBe(200);
    expect(await res.json()).toMatchObject({ user_id: 'new-user', is_new_user: true });
    const created = (m.createUser.mock.calls[0] as unknown as [Record<string, unknown>])[0];
    expect(created).toMatchObject({ email: '2348011112222@phone.waaiio.com', phone: PHONE, phone_confirm: true });
    expect(created).not.toHaveProperty('password');
    expect(m.generateLink).toHaveBeenCalledWith({ type: 'magiclink', email: '2348011112222@phone.waaiio.com' });
  });

  it('route mode: the confirmed-phone rule is unchanged (unconfirmed match is refused)', async () => {
    m.profiles = [{ id: 'victim', phone: PHONE, first_name: 'Ada' }];
    m.authUsers = [{ id: 'victim', phone: '2348011112222', email: 'v@example.com', phone_confirmed_at: null }];
    const { verify } = await load();
    expect((await verify(post('http://localhost/api/auth/otp/verify', verifyBody))).status).toBe(403);
    expect(m.generateLink).not.toHaveBeenCalled();
  });

  it('route mode: a one-time sign-in that cannot be issued fails closed', async () => {
    m.profiles = [{ id: 'owner', phone: PHONE, first_name: 'Ada' }];
    m.authUsers = [{ id: 'owner', phone: '2348011112222', email: 'owner@example.com', phone_confirmed_at: CONFIRMED, email_confirmed_at: CONFIRMED }];
    m.generateLink.mockResolvedValue({ data: { properties: { hashed_token: '' } }, error: { message: 'no' } } as never);
    const { verify } = await load();
    expect((await verify(post('http://localhost/api/auth/otp/verify', verifyBody))).status).toBe(500);
    expect(m.verifyOtp).not.toHaveBeenCalled();
  });

  it('route mode: an unconfirmed email is never used; the account is moved to its phone email as before', async () => {
    m.profiles = [{ id: 'owner', phone: PHONE, first_name: 'Ada' }];
    m.authUsers = [{ id: 'owner', phone: '2348011112222', email: 'unproved@example.com', phone_confirmed_at: CONFIRMED, email_confirmed_at: null }];
    m.emailOwner.set('unproved@example.com', 'owner');
    const { verify } = await load();
    expect((await verify(post('http://localhost/api/auth/otp/verify', verifyBody))).status).toBe(200);
    expect(m.generateLink).not.toHaveBeenCalledWith({ type: 'magiclink', email: 'unproved@example.com' });
    expect(m.updateUserById).toHaveBeenCalledWith('owner', { email: '2348011112222@phone.waaiio.com', email_confirm: true });
    expect(m.generateLink).toHaveBeenCalledWith({ type: 'magiclink', email: '2348011112222@phone.waaiio.com' });
  });

  it('route mode: if the phone email cannot be given to the account, it fails closed and signs nobody in', async () => {
    m.profiles = [{ id: 'owner', phone: PHONE, first_name: 'Ada' }];
    m.authUsers = [{ id: 'owner', phone: '2348011112222', email: '', phone_confirmed_at: CONFIRMED }];
    m.emailOwner.set('2348011112222@phone.waaiio.com', 'someone-else');
    m.updateUserById.mockImplementation(async (_id: string, attrs: Record<string, unknown>) =>
      ('email' in attrs ? { data: {}, error: { message: 'email already registered' } } : { data: {}, error: null }));
    const { verify } = await load();
    expect((await verify(post('http://localhost/api/auth/otp/verify', verifyBody))).status).toBe(500);
    expect(m.generateLink).not.toHaveBeenCalled();
    expect(m.verifyOtp).not.toHaveBeenCalled();
  });

  it('route mode: a one-time sign-in issued for another account is refused before it is used', async () => {
    m.profiles = [{ id: 'owner', phone: PHONE, first_name: 'Ada' }];
    m.authUsers = [{ id: 'owner', phone: '2348011112222', email: 'owner@example.com', phone_confirmed_at: CONFIRMED, email_confirmed_at: CONFIRMED }];
    m.emailOwner.set('owner@example.com', 'someone-else');
    m.emailOwner.set('2348011112222@phone.waaiio.com', 'someone-else');
    const { verify } = await load();
    expect((await verify(post('http://localhost/api/auth/otp/verify', verifyBody))).status).toBe(500);
    expect(m.verifyOtp).not.toHaveBeenCalled();
  });

  it('route mode: if the signed-in account is not the selected one, it is signed out and refused', async () => {
    m.profiles = [{ id: 'owner', phone: PHONE, first_name: 'Ada' }];
    m.authUsers = [{ id: 'owner', phone: '2348011112222', email: 'owner@example.com', phone_confirmed_at: CONFIRMED, email_confirmed_at: CONFIRMED }];
    m.verifyOtp.mockResolvedValue({ data: { session: {}, user: { id: 'someone-else' } }, error: null } as never);
    const { verify } = await load();
    expect((await verify(post('http://localhost/api/auth/otp/verify', verifyBody))).status).toBe(500);
    expect(m.cookieSignOut).toHaveBeenCalledWith({ scope: 'local' });
  });

  it('before route mode: today’s temporary-password path is unchanged', async () => {
    routeModeEnv(false);
    m.profiles = [{ id: 'owner', phone: PHONE, first_name: 'Ada' }];
    m.authUsers = [{ id: 'owner', phone: '2348011112222', email: 'owner@example.com', phone_confirmed_at: CONFIRMED, email_confirmed_at: CONFIRMED }];
    const { verify } = await load();
    expect((await verify(post('http://localhost/api/auth/otp/verify', verifyBody))).status).toBe(200);
    expect(m.updateUserById).toHaveBeenCalledWith('owner', expect.objectContaining({ password: 'temp-password' }));
    expect(m.signInWithPassword).toHaveBeenCalledWith({ email: 'owner@example.com', password: 'temp-password' });
    expect(m.generateLink).not.toHaveBeenCalled();
  });
});
