/**
 * #1175 S5, S6, S20, F8, F10, F13 (C2 = B, Q14 A): Waaiio's sign-in route and
 * the per-account pause. Real route handler, real helper, real pause logic,
 * real Turnstile check (siteverify stubbed); the shared store is an in-memory
 * fake shared by two module instances; Supabase is mocked.
 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { NextRequest } from 'next/server';
import { createFakeUpstash } from './helpers/fake-upstash';

const fake = createFakeUpstash();
const m = vi.hoisted(() => ({
  enabled: true,
  signIn: vi.fn(),
  createClientArgs: [] as unknown[][],
  setSession: vi.fn(async () => ({ error: null })),
  captureMessage: vi.fn(),
  sendEmail: vi.fn(async () => ({ success: true })),
  listUsers: vi.fn(),
  users: [] as Array<{ id: string; email: string; phone?: string; phone_confirmed_at?: string | null }>,
  sessionUser: { id: 'u1', email: 'owner@example.com' } as { id: string; email: string } | null,
  signOut: vi.fn(async () => ({ error: null })),
}));

vi.mock('@/lib/rate-limit', () => ({ getSharedRedis: () => (m.enabled ? fake.redis : null) }));
vi.mock('@sentry/nextjs', () => ({ captureMessage: m.captureMessage }));
vi.mock('@supabase/supabase-js', () => ({
  createClient: (...args: unknown[]) => { m.createClientArgs.push(args); return { auth: { signInWithPassword: m.signIn, signOut: m.signOut } }; },
}));
vi.mock('@/lib/supabase/server', () => ({ createClient: async () => ({ auth: { setSession: m.setSession, getUser: async () => ({ data: { user: m.sessionUser } }) } }) }));
vi.mock('@/lib/supabase/service', () => ({
  createServiceClient: () => ({
    auth: { admin: { listUsers: m.listUsers } },
    from: () => { const c: Record<string, unknown> = {}; for (const k of ['select', 'eq', 'limit']) c[k] = () => c; c.maybeSingle = async () => ({ data: null }); return c; },
  }),
}));
vi.mock('@/lib/email/client', () => ({ sendEmail: m.sendEmail }));
vi.mock('@/lib/logger', () => {
  const ctx = { error: vi.fn(), warn: vi.fn(), info: vi.fn(), debug: vi.fn() };
  return { logger: { ...ctx, withContext: () => ctx } };
});

const W1 = 'Please complete the security check and try again.';
const W2 = 'Too many attempts. Please wait 15 minutes and try again, or reset your password to get back in now.';
const W6 = 'Too many attempts. Please wait a few minutes and try again.';
const SECRET = 'sb_secret_test_key';
const ORIGIN = 'http://localhost';

let siteverifyOk = true;
let siteverifyUp = true;
const fetchMock = vi.fn(async (_url: string, init?: RequestInit) => {
  if (!siteverifyUp) throw new Error('unreachable');
  const body = JSON.parse(String(init?.body));
  return new Response(JSON.stringify({ success: siteverifyOk && body.response === 'good-token' && body.secret === 'signin-turnstile-secret' }), { status: 200 });
});

function setReadyEnv() {
  vi.stubEnv('NEXT_PUBLIC_SIGNIN_TURNSTILE_SITE_KEY', 'signin-site-key');
  vi.stubEnv('SIGNIN_TURNSTILE_SECRET_KEY', 'signin-turnstile-secret');
  vi.stubEnv('TURNSTILE_SECRET_KEY', 'forms-secret');
  vi.stubEnv('SUPABASE_SECRET_KEY', SECRET);
  vi.stubEnv('NEXT_PUBLIC_SUPABASE_URL', 'https://example.supabase.co');
}

async function route() {
  vi.resetModules();
  return import('@/app/api/auth/sign-in/route');
}

function post(body: Record<string, unknown>, headers: Record<string, string> = {}) {
  return new NextRequest('http://localhost/api/auth/sign-in', {
    method: 'POST',
    headers: { 'content-type': 'application/json', origin: ORIGIN, ...headers },
    body: JSON.stringify(body),
  });
}
const attempt = (email: string, password: string, extra: Record<string, unknown> = {}, headers: Record<string, string> = {}) =>
  post({ mode: 'merchant', email, password, captchaToken: 'good-token', ...extra }, headers);

beforeEach(() => {
  vi.clearAllMocks();
  fake.reset();
  m.enabled = true;
  m.createClientArgs = [];
  m.sessionUser = { id: 'u1', email: 'owner@example.com' };
  m.users = [{ id: 'u1', email: 'owner@example.com' }, { id: 'u2', email: 'other@example.com' }];
  m.listUsers.mockImplementation(async () => ({ data: { users: m.users }, error: null }));
  siteverifyOk = true;
  siteverifyUp = true;
  vi.stubGlobal('fetch', fetchMock);
  setReadyEnv();
  m.signIn.mockImplementation(async ({ email, password }: { email: string; password: string }) =>
    password === 'right-password'
      ? { data: { session: { access_token: `at-${email}`, refresh_token: 'rt' }, user: { id: 'u1' } }, error: null }
      : { data: { session: null, user: null }, error: { status: 400, code: 'invalid_credentials', message: 'Invalid login credentials' } });
});
afterEach(() => { vi.unstubAllEnvs(); vi.unstubAllGlobals(); });

describe('route mode readiness', () => {
  it('GET reports ready only when every Owner setting is present', async () => {
    expect(await (await (await route()).GET(new NextRequest('http://localhost/api/auth/sign-in'))).json()).toEqual({ ready: true, forwardCaptcha: false });
    vi.stubEnv('SUPABASE_SECRET_KEY', '');
    expect((await (await (await route()).GET(new NextRequest('http://localhost/api/auth/sign-in'))).json()).ready).toBe(false);
    setReadyEnv();
    m.enabled = false; // no Upstash env
    expect((await (await (await route()).GET(new NextRequest('http://localhost/api/auth/sign-in'))).json()).ready).toBe(false);
  });

  it('a POST without the settings answers 503 and alerts Sentry, and never calls Supabase', async () => {
    vi.stubEnv('SIGNIN_TURNSTILE_SECRET_KEY', '');
    const res = await (await route()).POST(attempt('owner@example.com', 'right-password'));
    expect(res.status).toBe(503);
    expect(m.signIn).not.toHaveBeenCalled();
    expect(m.captureMessage).toHaveBeenCalledWith('Sign-in route called without its settings', expect.anything());
  });
});

describe('bot check (verified by Waaiio, fail closed)', () => {
  it('a missing or forged pass is refused with W1 before Supabase is called', async () => {
    const { POST } = await route();
    for (const token of [undefined, '', 'forged-token']) {
      const res = await POST(post({ mode: 'merchant', email: 'owner@example.com', password: 'right-password', captchaToken: token }));
      expect(res.status).toBe(403);
      expect(await res.json()).toEqual({ code: 'check_failed', message: W1 });
    }
    expect(m.signIn).not.toHaveBeenCalled();
  });

  it('siteverify unreachable: refused (503), Supabase not called', async () => {
    siteverifyUp = false;
    const res = await (await route()).POST(attempt('owner@example.com', 'right-password'));
    expect(res.status).toBe(503);
    expect(m.signIn).not.toHaveBeenCalled();
  });

  it('uses only the sign-in widget secret, never the public-forms secret', async () => {
    await (await route()).POST(attempt('owner@example.com', 'right-password'));
    const sent = JSON.parse(String(fetchMock.mock.calls[0][1]?.body));
    expect(sent.secret).toBe('signin-turnstile-secret');
  });
});

describe('single-purpose Supabase client (S5 step 3, S20)', () => {
  it('uses the secret key, stores no session, and forwards the trusted Vercel address only', async () => {
    const res = await (await route()).POST(attempt('owner@example.com', 'right-password', {}, {
      'x-vercel-forwarded-for': '203.0.113.7', 'x-forwarded-for': '6.6.6.6, 203.0.113.7',
    }));
    expect(res.status).toBe(200);
    const [url, key, opts] = m.createClientArgs[0] as [string, string, { auth: Record<string, boolean>; global: { headers: Record<string, string> } }];
    expect(url).toBe('https://example.supabase.co');
    expect(key).toBe(SECRET);
    expect(opts.auth).toMatchObject({ persistSession: false, autoRefreshToken: false });
    expect(opts.global.headers).toEqual({ 'Sb-Forwarded-For': '203.0.113.7' });
  });

  it('without a trusted address header, no Sb-Forwarded-For is sent (raw x-forwarded-for is ignored)', async () => {
    await (await route()).POST(attempt('owner@example.com', 'right-password', {}, { 'x-forwarded-for': '6.6.6.6' }));
    const opts = m.createClientArgs[0][2] as { global: { headers: Record<string, string> } };
    expect(opts.global.headers).toEqual({});
  });

  it('forward fallback off: no captchaToken is sent to Supabase', async () => {
    await (await route()).POST(attempt('owner@example.com', 'right-password', { forwardCaptchaToken: 'second' }));
    expect(m.signIn).toHaveBeenCalledWith({ email: 'owner@example.com', password: 'right-password' });
  });

  it('forward fallback on (SIGNIN_CAPTCHA_FORWARD): the second pass is forwarded as captchaToken', async () => {
    vi.stubEnv('SIGNIN_CAPTCHA_FORWARD', 'true');
    const { GET, POST } = await route();
    expect((await (await GET(new NextRequest('http://localhost/api/auth/sign-in'))).json()).forwardCaptcha).toBe(true);
    await POST(attempt('owner@example.com', 'right-password', { forwardCaptchaToken: 'second-pass' }));
    expect(m.signIn).toHaveBeenCalledWith({ email: 'owner@example.com', password: 'right-password', options: { captchaToken: 'second-pass' } });
  });
});

describe('per-account pause (F8, F10)', () => {
  it('5 wrong passwords pause the account; the right password is then refused with W2 without calling Supabase', async () => {
    const { POST } = await route();
    for (let i = 0; i < 5; i++) expect((await POST(attempt('owner@example.com', 'wrong'))).status).toBe(401);
    m.signIn.mockClear();
    const res = await POST(attempt('Owner@Example.com ', 'right-password'));
    expect(res.status).toBe(429);
    expect(await res.json()).toEqual({ code: 'paused', message: W2 });
    expect(m.signIn).not.toHaveBeenCalled();
  });

  it('4 wrong then the right password signs in and starts the count again', async () => {
    const { POST } = await route();
    for (let i = 0; i < 4; i++) await POST(attempt('owner@example.com', 'wrong'));
    expect((await POST(attempt('owner@example.com', 'right-password'))).status).toBe(200);
    for (let i = 0; i < 4; i++) await POST(attempt('owner@example.com', 'wrong'));
    expect((await POST(attempt('owner@example.com', 'right-password'))).status).toBe(200);
  });

  it('two servers share one count; parallel wrong attempts are each counted once', async () => {
    const a = await route();
    const b = await route();
    await Promise.all([
      a.POST(attempt('owner@example.com', 'wrong')), b.POST(attempt('owner@example.com', 'wrong')),
      a.POST(attempt('owner@example.com', 'wrong')), b.POST(attempt('owner@example.com', 'wrong')),
    ]);
    expect((await a.POST(attempt('owner@example.com', 'right-password'))).status).toBe(200);
    for (let i = 0; i < 4; i++) await b.POST(attempt('owner@example.com', 'wrong'));
    await Promise.all([a.POST(attempt('owner@example.com', 'wrong')), b.POST(attempt('owner@example.com', 'wrong'))]);
    expect((await a.POST(attempt('owner@example.com', 'right-password'))).status).toBe(429);
  });

  it('another account is not affected by one account pause', async () => {
    const { POST } = await route();
    for (let i = 0; i < 5; i++) await POST(attempt('owner@example.com', 'wrong'));
    expect((await POST(attempt('other@example.com', 'right-password'))).status).toBe(200);
  });

  it('the pause ends on its own after 15 minutes', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(new Date('2026-11-28T10:00:00Z'));
    const { POST } = await route();
    for (let i = 0; i < 5; i++) await POST(attempt('owner@example.com', 'wrong'));
    expect((await POST(attempt('owner@example.com', 'right-password'))).status).toBe(429);
    vi.setSystemTime(new Date('2026-11-28T10:15:01Z'));
    expect((await POST(attempt('owner@example.com', 'right-password'))).status).toBe(200);
    vi.useRealTimers();
  });

  it('pause keys are keyed hashes, never the email', async () => {
    const { POST } = await route();
    for (let i = 0; i < 5; i++) await POST(attempt('owner@example.com', 'wrong', {}, { 'x-vercel-forwarded-for': '203.0.113.7' }));
    const keys = [...fake.data.keys()];
    expect(keys.length).toBeGreaterThan(0);
    for (const k of keys) {
      expect(k).toMatch(/^sp:[cpnalr]:[0-9a-f]{64}$/);
      expect(k).not.toContain('owner');
      expect(k).not.toContain('203.0.113.7');
    }
  });

  it('address limit: 20 wrong passwords from one address give W6 for that address only', async () => {
    const { POST } = await route();
    for (let i = 0; i < 20; i++) await POST(attempt(`user${i}@example.com`, 'wrong', {}, { 'x-vercel-forwarded-for': '198.51.100.1' }));
    const limited = await POST(attempt('owner@example.com', 'right-password', {}, { 'x-vercel-forwarded-for': '198.51.100.1' }));
    expect(limited.status).toBe(429);
    expect(await limited.json()).toEqual({ code: 'too_many', message: W6 });
    expect((await POST(attempt('owner@example.com', 'right-password', {}, { 'x-vercel-forwarded-for': '198.51.100.2' }))).status).toBe(200);
  });

  it('address limit lasts 15 minutes from the 20th wrong password, then ends', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(new Date('2026-11-28T10:00:00Z'));
    const { POST } = await route();
    const from = { 'x-vercel-forwarded-for': '198.51.100.9' };
    for (let i = 0; i < 19; i++) await POST(attempt(`u${i}@example.com`, 'wrong', {}, from));
    vi.setSystemTime(new Date('2026-11-28T10:14:00Z'));
    await POST(attempt('u19@example.com', 'wrong', {}, from)); // 20th, still inside the 15-minute window
    vi.setSystemTime(new Date('2026-11-28T10:20:00Z')); // window has ended, the limit has not
    expect((await POST(attempt('owner@example.com', 'right-password', {}, from))).status).toBe(429);
    vi.setSystemTime(new Date('2026-11-28T10:29:01Z'));
    expect((await POST(attempt('owner@example.com', 'right-password', {}, from))).status).toBe(200);
    vi.useRealTimers();
  });

  it('Supabase’s own rate limit is shown as W6 and is not counted as a wrong password', async () => {
    m.signIn.mockResolvedValue({ data: { session: null, user: null }, error: { status: 429, code: 'over_request_rate_limit', message: 'Request rate limit reached' } });
    const { POST } = await route();
    const res = await POST(attempt('owner@example.com', 'right-password'));
    expect(res.status).toBe(429);
    expect(await res.json()).toEqual({ code: 'too_many', message: W6 });
    expect([...fake.data.keys()].some(k => k.startsWith('sp:c:'))).toBe(false);
  });

  it('a store error while handling the notice of a known pause still refuses the attempt', async () => {
    const { POST } = await route();
    for (let i = 0; i < 5; i++) await POST(attempt('owner@example.com', 'wrong'));
    m.signIn.mockClear();
    fake.data.forEach((_v, k) => { if (k.startsWith('sp:n:')) fake.data.delete(k); }); // notice pending
    fake.failNext('set');
    const res = await POST(attempt('owner@example.com', 'right-password'));
    expect(res.status).toBe(429);
    expect(m.signIn).not.toHaveBeenCalled();
    expect(m.captureMessage).toHaveBeenCalled();
  });

  it('a count key whose expiry call failed gets its window on the next wrong password', async () => {
    const { POST } = await route();
    fake.failNext('pexpire');
    await POST(attempt('owner@example.com', 'wrong')); // count = 1, expiry not set (alerted)
    await POST(attempt('owner@example.com', 'wrong'));
    const countKey = [...fake.data.keys()].find(k => k.startsWith('sp:c:'))!;
    expect(await fake.redis.pttl(countKey)).toBeGreaterThan(0);
  });

  it('store unreachable (Q14 A): sign-in proceeds without the pause and Sentry is alerted', async () => {
    const { POST } = await route();
    fake.setDown(true);
    expect((await POST(attempt('owner@example.com', 'wrong'))).status).toBe(401);
    expect((await POST(attempt('owner@example.com', 'right-password'))).status).toBe(200);
    expect(m.captureMessage).toHaveBeenCalledWith('Sign-in pause store unreachable; sign-in continues without the pause', expect.objectContaining({ level: 'error' }));
  });
});

describe('merchant session and admin steps', () => {
  it('merchant success writes the session into cookies (setSession) and answers no-store', async () => {
    const res = await (await route()).POST(attempt('owner@example.com', 'right-password'));
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ ok: true, user: { id: 'u1' } });
    expect(m.setSession).toHaveBeenCalledWith({ access_token: 'at-owner@example.com', refresh_token: 'rt' });
    expect(res.headers.get('cache-control')).toBe('no-store');
  });

  it('F13: a paused admin gets W2 at the password step; nothing signs anyone out', async () => {
    vi.stubEnv('ADMIN_ORIGIN', 'https://admin.example.com');
    const { POST } = await route();
    const admin = (pw: string) => post({ mode: 'admin', email: 'owner@example.com', password: pw, captchaToken: 'good-token' }, { origin: 'https://admin.example.com' });
    for (let i = 0; i < 5; i++) await POST(admin('wrong'));
    const res = await POST(admin('right-password'));
    expect(res.status).toBe(429);
    expect((await res.json()).message).toBe(W2);
    expect(m.setSession).not.toHaveBeenCalled();
  });
});

describe('recheck mode (Settings password re-check box, F4, S9)', () => {
  const recheck = (password: string, extra: Record<string, unknown> = {}) =>
    post({ mode: 'recheck', password, captchaToken: 'good-token', ...extra });

  it('checks the signed-in account’s own password and sets no new session', async () => {
    const res = await (await route()).POST(recheck('right-password', { email: 'someone-else@example.com' }));
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ ok: true });
    expect(m.signIn).toHaveBeenCalledWith({ email: 'owner@example.com', password: 'right-password' });
    expect(m.setSession).not.toHaveBeenCalled();
    expect(m.signOut).toHaveBeenCalledWith({ scope: 'local' });
  });

  it('refuses without a signed-in user, and a wrong password with its own message', async () => {
    const { POST } = await route();
    expect((await POST(recheck('wrong'))).status).toBe(403);
    m.sessionUser = null;
    expect((await POST(recheck('right-password'))).status).toBe(401);
  });

  it('is refused with W2 while the account is paused, and needs a pass', async () => {
    const { POST } = await route();
    for (let i = 0; i < 5; i++) await POST(attempt('owner@example.com', 'wrong'));
    const paused = await POST(recheck('right-password'));
    expect(paused.status).toBe(429);
    expect((await paused.json()).message).toBe(W2);
    const noPass = await POST(post({ mode: 'recheck', password: 'right-password' }));
    expect(noPass.status).toBe(403);
  });

  it('answers only the main-site origin', async () => {
    const res = await (await route()).POST(post({ mode: 'recheck', password: 'right-password', captchaToken: 'good-token' }, { origin: 'https://admin.waaiio.com' }));
    expect(res.status).toBe(403);
  });
});
