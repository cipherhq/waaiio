/**
 * #1175 F4, S9: password re-checks for payout set-up, payout disconnect and
 * Settings > change password. In route mode they go through the shared
 * sign-in helper: the bot pass is required, a wrong password is refused and
 * counted, a paused account is refused with W2, and the re-check keeps no
 * session (the throwaway session is ended). Before route mode the existing
 * throwaway-client check is unchanged.
 *
 * Real route handlers and real helper/pause logic; Supabase is mocked; the
 * store is the in-memory fake. A route that passes the password check goes
 * on to its business lookup, which the mock answers with "not found" (404),
 * so 404 proves the password step was passed.
 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { NextRequest } from 'next/server';
import { createFakeUpstash } from './helpers/fake-upstash';

const fake = createFakeUpstash();
const m = vi.hoisted(() => ({
  signIn: vi.fn(),
  signOut: vi.fn(async () => ({ error: null })),
  createClientArgs: [] as unknown[][],
  updateUser: vi.fn(async () => ({ error: null })),
}));
vi.mock('@/lib/rate-limit', () => ({ getSharedRedis: () => fake.redis, rateLimitResponseAsync: vi.fn(async () => null) }));
vi.mock('@sentry/nextjs', () => ({ captureMessage: vi.fn() }));
vi.mock('@supabase/supabase-js', () => ({
  createClient: (...args: unknown[]) => { m.createClientArgs.push(args); return { auth: { signInWithPassword: m.signIn, signOut: m.signOut } }; },
}));
vi.mock('@/lib/supabase/server', () => ({
  createClient: async () => ({
    auth: { getUser: async () => ({ data: { user: { id: 'u1', email: 'owner@example.com' } }, error: null }), updateUser: m.updateUser },
    from: () => { const c: Record<string, any> = {}; c.select = () => c; c.eq = () => c; c.single = async () => ({ data: null, error: null }); return c; },
  }),
}));
vi.mock('@/lib/supabase/service', () => ({ createServiceClient: () => ({ auth: { admin: { listUsers: async () => ({ data: { users: [] }, error: null }) } } }) }));
vi.mock('@/lib/email/client', () => ({ sendEmail: vi.fn(async () => ({ success: true })) }));
vi.mock('@/lib/otp-phone-token', () => ({ verifyPhoneOtp: vi.fn() }));
vi.mock('@/lib/logger', () => { const c = { error: vi.fn(), warn: vi.fn(), info: vi.fn(), debug: vi.fn() }; return { logger: { ...c, withContext: () => c } }; });

const W1 = 'Please complete the security check and try again.';
const W2 = 'Too many attempts. Please wait 15 minutes and try again, or reset your password to get back in now.';

function routeMode(on: boolean) {
  vi.stubEnv('NEXT_PUBLIC_SIGNIN_TURNSTILE_SITE_KEY', on ? 'k' : '');
  vi.stubEnv('SIGNIN_TURNSTILE_SECRET_KEY', on ? 'signin-secret' : '');
  vi.stubEnv('SUPABASE_SECRET_KEY', on ? 'sb_secret_x' : '');
  vi.stubEnv('NEXT_PUBLIC_SUPABASE_URL', 'https://example.supabase.co');
  vi.stubEnv('NEXT_PUBLIC_SUPABASE_ANON_KEY', 'anon');
}

async function routes() {
  vi.resetModules();
  return {
    setup: (await import('@/app/api/payouts/setup/route')).POST,
    disconnect: (await import('@/app/api/payouts/disconnect/route')).POST,
    password: (await import('@/app/api/account/password/route')).POST,
  };
}
const req = (url: string, body: Record<string, unknown>) => new NextRequest(url, {
  method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body),
});
const setupBody = (extra: Record<string, unknown> = {}) => ({ business_id: 'b1', gateway: 'paystack', bank_code: '058', account_number: '0123456789', password: 'right-password', ...extra });
const disconnectBody = (extra: Record<string, unknown> = {}) => ({ business_id: 'b1', password: 'right-password', ...extra });

beforeEach(() => {
  vi.clearAllMocks();
  fake.reset();
  m.createClientArgs = [];
  routeMode(true);
  vi.stubGlobal('fetch', vi.fn(async (_u: string, init?: RequestInit) => {
    const b = JSON.parse(String(init?.body));
    return new Response(JSON.stringify({ success: b.response === 'good-pass' && b.secret === 'signin-secret' }), { status: 200 });
  }));
  m.signIn.mockImplementation(async ({ password }: { password: string }) => password === 'right-password'
    ? { data: { session: { access_token: 'a', refresh_token: 'r' }, user: { id: 'u1' } }, error: null }
    : { data: { session: null, user: null }, error: { status: 400, code: 'invalid_credentials', message: 'Invalid login credentials' } });
});
afterEach(() => { vi.unstubAllEnvs(); vi.unstubAllGlobals(); });

describe('payout set-up and disconnect in route mode', () => {
  it('the right password with a pass is accepted; the re-check uses the secret-key client and ends its session', async () => {
    const { setup, disconnect } = await routes();
    expect((await setup(req('http://localhost/api/payouts/setup', setupBody({ captchaToken: 'good-pass' })))).status).toBe(404);
    expect((await disconnect(req('http://localhost/api/payouts/disconnect', disconnectBody({ captchaToken: 'good-pass' })))).status).toBe(404);
    expect(m.createClientArgs.every(a => a[1] === 'sb_secret_x')).toBe(true);
    expect(m.signOut).toHaveBeenCalledWith({ scope: 'local' });
    expect(m.signOut).toHaveBeenCalledTimes(2);
  });

  it('a missing or forged pass is refused with W1 before the password is checked', async () => {
    const { setup, disconnect } = await routes();
    const a = await setup(req('http://localhost/api/payouts/setup', setupBody()));
    const b = await disconnect(req('http://localhost/api/payouts/disconnect', disconnectBody({ captchaToken: 'forged' })));
    for (const res of [a, b]) {
      expect(res.status).toBe(403);
      expect((await res.json()).error).toBe(W1);
    }
    expect(m.signIn).not.toHaveBeenCalled();
  });

  it('a wrong password is refused as before ("Incorrect password")', async () => {
    const { setup } = await routes();
    const res = await setup(req('http://localhost/api/payouts/setup', setupBody({ password: 'wrong', captchaToken: 'good-pass' })));
    expect(res.status).toBe(403);
    expect((await res.json()).error).toBe('Incorrect password');
  });

  it('wrong re-check passwords count toward the pause, and a paused account is refused with W2', async () => {
    const { setup, disconnect } = await routes();
    for (let i = 0; i < 5; i++) await setup(req('http://localhost/api/payouts/setup', setupBody({ password: 'wrong', captchaToken: 'good-pass' })));
    m.signIn.mockClear();
    const res = await disconnect(req('http://localhost/api/payouts/disconnect', disconnectBody({ captchaToken: 'good-pass' })));
    expect(res.status).toBe(429);
    expect((await res.json()).error).toBe(W2);
    expect(m.signIn).not.toHaveBeenCalled();
  });
});

describe('Settings change password (current password) in route mode', () => {
  it('right password with a pass: changed; the re-check keeps no session', async () => {
    const { password } = await routes();
    const res = await password(req('http://localhost/api/account/password', { currentPassword: 'right-password', newPassword: 'eight888', captchaToken: 'good-pass' }));
    expect(res.status).toBe(200);
    expect(m.updateUser).toHaveBeenCalledWith({ password: 'eight888' });
    expect(m.signOut).toHaveBeenCalledWith({ scope: 'local' });
  });

  it('without a pass: W1, nothing changed', async () => {
    const { password } = await routes();
    const res = await password(req('http://localhost/api/account/password', { currentPassword: 'right-password', newPassword: 'eight888' }));
    expect(res.status).toBe(403);
    expect((await res.json()).error).toBe(W1);
    expect(m.updateUser).not.toHaveBeenCalled();
  });

  it('a wrong current password keeps its message', async () => {
    const { password } = await routes();
    const res = await password(req('http://localhost/api/account/password', { currentPassword: 'wrong', newPassword: 'eight888', captchaToken: 'good-pass' }));
    expect(res.status).toBe(403);
    expect((await res.json()).error).toBe('Current password is incorrect.');
    expect(m.updateUser).not.toHaveBeenCalled();
  });
});

describe('before route mode', () => {
  it('payouts and change password keep the throwaway anon-key check, with no pass', async () => {
    routeMode(false);
    const { setup, disconnect, password } = await routes();
    expect((await setup(req('http://localhost/api/payouts/setup', setupBody()))).status).toBe(404);
    expect((await disconnect(req('http://localhost/api/payouts/disconnect', disconnectBody()))).status).toBe(404);
    expect((await password(req('http://localhost/api/account/password', { currentPassword: 'right-password', newPassword: 'eight888' }))).status).toBe(200);
    expect(m.createClientArgs.every(a => a[1] === 'anon')).toBe(true);
    expect(fetch).not.toHaveBeenCalled();
  });
});
