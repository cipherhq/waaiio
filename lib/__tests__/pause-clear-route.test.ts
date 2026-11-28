/**
 * #1175 C4 A, S7: a successful password reset ends the signed-in account's
 * sign-in pause through POST /api/auth/sign-in/clear-pause. Real routes and
 * pause logic; the store is an in-memory fake; Supabase is mocked.
 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { NextRequest } from 'next/server';
import { createFakeUpstash } from './helpers/fake-upstash';

const fake = createFakeUpstash();
const m = vi.hoisted(() => ({
  enabled: true,
  user: { id: 'u1', email: 'owner@example.com' } as { id: string; email?: string } | null,
  signIn: vi.fn(),
  captureMessage: vi.fn(),
}));
vi.mock('@/lib/rate-limit', () => ({ getSharedRedis: () => (m.enabled ? fake.redis : null) }));
vi.mock('@sentry/nextjs', () => ({ captureMessage: m.captureMessage }));
vi.mock('@supabase/supabase-js', () => ({ createClient: () => ({ auth: { signInWithPassword: m.signIn } }) }));
vi.mock('@/lib/supabase/server', () => ({
  createClient: async () => ({ auth: { getUser: async () => ({ data: { user: m.user }, error: m.user ? null : { message: 'no' } }), setSession: async () => ({ error: null }) } }),
}));
vi.mock('@/lib/supabase/service', () => ({ createServiceClient: () => ({ auth: { admin: { listUsers: async () => ({ data: { users: [] }, error: null }) } } }) }));
vi.mock('@/lib/email/client', () => ({ sendEmail: vi.fn(async () => ({ success: true })) }));
vi.mock('@/lib/logger', () => { const c = { error: vi.fn(), warn: vi.fn(), info: vi.fn(), debug: vi.fn() }; return { logger: { ...c, withContext: () => c } }; });

function ready() {
  vi.stubEnv('NEXT_PUBLIC_SIGNIN_TURNSTILE_SITE_KEY', 'k');
  vi.stubEnv('SIGNIN_TURNSTILE_SECRET_KEY', 's');
  vi.stubEnv('SUPABASE_SECRET_KEY', 'sb_secret_x');
  vi.stubEnv('NEXT_PUBLIC_SUPABASE_URL', 'https://example.supabase.co');
}
async function load() {
  vi.resetModules();
  return { signIn: (await import('@/app/api/auth/sign-in/route')).POST, clear: (await import('@/app/api/auth/sign-in/clear-pause/route')).POST };
}
const attempt = (email: string, password: string) => new NextRequest('http://localhost/api/auth/sign-in', {
  method: 'POST', headers: { 'content-type': 'application/json', origin: 'http://localhost' },
  body: JSON.stringify({ mode: 'merchant', email, password, captchaToken: 't' }),
});

beforeEach(() => {
  vi.clearAllMocks();
  fake.reset();
  m.enabled = true;
  m.user = { id: 'u1', email: 'owner@example.com' };
  ready();
  vi.stubGlobal('fetch', vi.fn(async () => new Response(JSON.stringify({ success: true }), { status: 200 })));
  m.signIn.mockImplementation(async ({ password }: { password: string }) => password === 'right'
    ? { data: { session: { access_token: 'a', refresh_token: 'r' }, user: { id: 'u1' } }, error: null }
    : { data: { session: null, user: null }, error: { status: 400, code: 'invalid_credentials', message: 'Invalid login credentials' } });
});
afterEach(() => { vi.unstubAllEnvs(); vi.unstubAllGlobals(); });

describe('POST /api/auth/sign-in/clear-pause', () => {
  it('after a reset, the signed-in owner can sign in again at once', async () => {
    const { signIn, clear } = await load();
    for (let i = 0; i < 5; i++) await signIn(attempt('owner@example.com', 'wrong'));
    expect((await signIn(attempt('owner@example.com', 'right'))).status).toBe(429);
    const res = await clear();
    expect(await res.json()).toEqual({ cleared: true });
    expect((await signIn(attempt('owner@example.com', 'right'))).status).toBe(200);
  });

  it('clears only the signed-in account, never another', async () => {
    const { signIn, clear } = await load();
    for (let i = 0; i < 5; i++) await signIn(attempt('other@example.com', 'wrong'));
    await clear();
    expect((await signIn(attempt('other@example.com', 'right'))).status).toBe(429);
  });

  it('refuses without a signed-in user', async () => {
    m.user = null;
    const { clear } = await load();
    expect((await clear()).status).toBe(401);
  });

  it('before route mode there is nothing to clear (no store call)', async () => {
    vi.stubEnv('SUPABASE_SECRET_KEY', '');
    const { clear } = await load();
    expect(await (await clear()).json()).toEqual({ cleared: false });
  });

  it('store unreachable: 503 and a Sentry alert', async () => {
    const { clear } = await load();
    fake.setDown(true);
    expect((await clear()).status).toBe(503);
    expect(m.captureMessage).toHaveBeenCalled();
  });
});
