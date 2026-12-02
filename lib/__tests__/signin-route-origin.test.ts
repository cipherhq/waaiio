/**
 * #1175 S5 origin and cookie rules for Waaiio's sign-in route: merchant mode
 * accepts only JSON from the main-site origin and writes the session into
 * cookies; admin mode answers only allow-listed admin origins (no localhost
 * in production), sets no main-site cookie and returns the session; every
 * response is no-store.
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
}));

vi.mock('@/lib/rate-limit', () => ({ getSharedRedis: () => (m.enabled ? fake.redis : null) }));
vi.mock('@sentry/nextjs', () => ({ captureMessage: m.captureMessage }));
vi.mock('@supabase/supabase-js', () => ({
  createClient: (...args: unknown[]) => { m.createClientArgs.push(args); return { auth: { signInWithPassword: m.signIn } }; },
}));
vi.mock('@/lib/supabase/server', () => ({ createClient: async () => ({ auth: { setSession: m.setSession } }) }));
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


describe('merchant mode', () => {
  it('refuses a foreign Origin and a missing Origin before anything else', async () => {
    const { POST } = await route();
    for (const origin of ['https://evil.example', '']) {
      const res = await POST(new NextRequest('http://localhost/api/auth/sign-in', {
        method: 'POST',
        headers: { 'content-type': 'application/json', ...(origin ? { origin } : {}) },
        body: JSON.stringify({ mode: 'merchant', email: 'owner@example.com', password: 'right-password', captchaToken: 'good-token' }),
      }));
      expect(res.status).toBe(403);
      expect(res.headers.get('cache-control')).toBe('no-store');
    }
    expect(fetchMock).not.toHaveBeenCalled();
    expect(m.signIn).not.toHaveBeenCalled();
  });

  it('refuses non-JSON bodies', async () => {
    const res = await (await route()).POST(new NextRequest('http://localhost/api/auth/sign-in', {
      method: 'POST', headers: { 'content-type': 'application/x-www-form-urlencoded', origin: ORIGIN }, body: 'email=a&password=b',
    }));
    expect(res.status).toBe(415);
    expect(m.signIn).not.toHaveBeenCalled();
  });

  it('accepts the configured app origin (www and non-www)', async () => {
    vi.stubEnv('NEXT_PUBLIC_APP_URL', 'https://www.waaiio.com');
    const { POST } = await route();
    for (const origin of ['https://www.waaiio.com', 'https://waaiio.com']) {
      expect((await POST(attempt('owner@example.com', 'right-password', {}, { origin }))).status).toBe(200);
    }
  });

  it('an admin origin cannot use merchant mode to get cookies', async () => {
    const res = await (await route()).POST(attempt('owner@example.com', 'right-password', {}, { origin: 'https://admin.waaiio.com' }));
    expect(res.status).toBe(403);
    expect(m.setSession).not.toHaveBeenCalled();
  });
});

describe('admin mode', () => {
  const admin = (origin: string) => post({ mode: 'admin', email: 'owner@example.com', password: 'right-password', captchaToken: 'good-token' }, { origin });

  it('an allow-listed admin origin gets the session in the body, with CORS, and no main-site cookie', async () => {
    const res = await (await route()).POST(admin('https://admin.waaiio.com'));
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ ok: true, session: { access_token: 'at-owner@example.com', refresh_token: 'rt' } });
    expect(m.setSession).not.toHaveBeenCalled();
    expect(res.headers.get('set-cookie')).toBeNull();
    expect(res.headers.get('access-control-allow-origin')).toBe('https://admin.waaiio.com');
    expect(res.headers.get('access-control-allow-credentials')).toBeNull();
    expect(res.headers.get('cache-control')).toBe('no-store');
  });

  it('a non-admin origin is refused in admin mode', async () => {
    for (const origin of ['https://evil.example', ORIGIN]) {
      const res = await (await route()).POST(admin(origin));
      expect(res.status).toBe(403);
      expect(res.headers.get('access-control-allow-origin')).toBeNull();
    }
    expect(m.signIn).not.toHaveBeenCalled();
  });

  it('localhost admin origin is refused in production, allowed in development', async () => {
    vi.stubEnv('NODE_ENV', 'production');
    expect((await (await route()).POST(admin('http://localhost:8083'))).status).toBe(403);
    vi.stubEnv('NODE_ENV', 'development');
    expect((await (await route()).POST(admin('http://localhost:8083'))).status).toBe(200);
  });

  it('OPTIONS preflight answers allow-listed admin origins only', async () => {
    const { OPTIONS } = await route();
    const ok = await OPTIONS(new NextRequest('http://localhost/api/auth/sign-in', { method: 'OPTIONS', headers: { origin: 'https://admin-staging.waaiio.com' } }));
    expect(ok.status).toBe(204);
    expect(ok.headers.get('access-control-allow-origin')).toBe('https://admin-staging.waaiio.com');
    const bad = await OPTIONS(new NextRequest('http://localhost/api/auth/sign-in', { method: 'OPTIONS', headers: { origin: 'https://evil.example' } }));
    expect(bad.headers.get('access-control-allow-origin')).toBeNull();
  });
});
