/**
 * #1175 F9, S6, S19: one notice per sign-in pause. W5 by email; W11 on
 * WhatsApp (utility template from Waaiio's platform number, merchant not
 * charged) for accounts with no real email; none for an email with no
 * account; a failed send is retried by a later attempt. Real route, helper,
 * pause and notice logic; store, Supabase, email and Meta are mocked.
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
const meta = vi.hoisted(() => ({ sendTemplate: vi.fn(async () => ({ messageId: 'wamid.1' })), attempts: [] as unknown[] }));
vi.mock('@/lib/channels/meta-cloud', () => ({ MetaCloudService: class { sendTemplate = meta.sendTemplate; } }));
vi.mock('@/lib/channels/direct-route-attempt', () => ({
  withDirectRouteAttempt: async (_sb: unknown, params: unknown, call: () => Promise<Response>) => { meta.attempts.push(params); await call(); return { ok: true, attemptId: 'a1' }; },
}));
vi.mock('@/lib/channels/staging-whatsapp-routing', () => ({ isStagingWhatsAppRouting: () => false, loadStagingDesignatedChannel: vi.fn() }));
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


const W5_SUBJECT = 'Sign-in to your Waaiio account was paused';
const W5_BODY = "We paused sign-in to your account for 15 minutes after several wrong passwords. If this was you, you can reset your password to get back in now. If it wasn't you, reset your password and turn on two-step sign-in in Settings.";

describe('pause notice', () => {
  beforeEach(() => {
    vi.stubEnv('META_CLOUD_PHONE_NUMBER_ID', 'pnid');
    vi.stubEnv('META_CLOUD_ACCESS_TOKEN', 'token');
    meta.sendTemplate.mockClear();
    meta.attempts = [];
  });

  it('exactly one W5 email per pause, even with many parallel wrong attempts', async () => {
    const a = await route();
    const b = await route();
    await Promise.all(Array.from({ length: 12 }, (_, i) => (i % 2 ? a : b).POST(attempt('owner@example.com', 'wrong'))));
    // Further attempts during the pause send nothing more.
    await a.POST(attempt('owner@example.com', 'right-password'));
    expect(m.sendEmail).toHaveBeenCalledTimes(1);
    expect(m.sendEmail).toHaveBeenCalledWith(expect.objectContaining({ to: 'owner@example.com', subject: W5_SUBJECT }));
    expect(String((m.sendEmail.mock.calls[0] as unknown as [{ html: string }])[0].html)).toContain(W5_BODY.replace("'", "'"));
  });

  it('no notice before the pause starts (4 wrong passwords)', async () => {
    const { POST } = await route();
    for (let i = 0; i < 4; i++) await POST(attempt('owner@example.com', 'wrong'));
    expect(m.sendEmail).not.toHaveBeenCalled();
    expect(m.listUsers).not.toHaveBeenCalled();
  });

  it('a failed send is retried by the next attempt during the pause, then not again', async () => {
    m.sendEmail.mockResolvedValueOnce({ success: false });
    const { POST } = await route();
    for (let i = 0; i < 5; i++) await POST(attempt('owner@example.com', 'wrong'));
    expect(m.sendEmail).toHaveBeenCalledTimes(1);
    expect((await POST(attempt('owner@example.com', 'right-password'))).status).toBe(429);
    expect(m.sendEmail).toHaveBeenCalledTimes(2);
    await POST(attempt('owner@example.com', 'right-password'));
    expect(m.sendEmail).toHaveBeenCalledTimes(2);
  });

  it('a notice that keeps failing is retried at most 3 times in one pause', async () => {
    m.sendEmail.mockResolvedValue({ success: false });
    const { POST } = await route();
    for (let i = 0; i < 5; i++) await POST(attempt('owner@example.com', 'wrong'));
    for (let i = 0; i < 8; i++) await POST(attempt('owner@example.com', 'right-password'));
    expect(m.sendEmail).toHaveBeenCalledTimes(1 + 3);
  });

  it('a notice retry counter whose expiry call failed still gets its expiry', async () => {
    m.sendEmail.mockResolvedValue({ success: false });
    const { POST } = await route();
    for (let i = 0; i < 5; i++) await POST(attempt('owner@example.com', 'wrong'));
    fake.failNext('pexpire');
    await POST(attempt('owner@example.com', 'right-password')); // retry 1, expiry call fails
    await POST(attempt('owner@example.com', 'right-password')); // retry 2 gives the counter its expiry
    const retries = [...fake.data.keys()].find(k => k.startsWith('sp:r:'))!;
    expect(await fake.redis.pttl(retries)).toBeGreaterThan(0);
  });

  it('an account with no real email gets the W11 WhatsApp template from the platform number; the merchant is not charged', async () => {
    m.users = [{ id: 'u3', email: '2348011112222@phone.waaiio.com', phone: '2348011112222', phone_confirmed_at: '2026-01-01T00:00:00Z' }];
    const { POST } = await route();
    for (let i = 0; i < 5; i++) await POST(attempt('2348011112222@phone.waaiio.com', 'wrong'));
    expect(m.sendEmail).not.toHaveBeenCalled();
    expect(meta.sendTemplate).toHaveBeenCalledTimes(1);
    expect(meta.sendTemplate).toHaveBeenCalledWith(expect.objectContaining({ to: '2348011112222', templateName: 'waaiio_signin_paused', languageCode: 'en' }));
    expect((meta.sendTemplate.mock.calls[0] as unknown as [{ components: unknown[] }])[0].components).toEqual([]);
    expect(meta.attempts[0]).toMatchObject({ businessId: null, attemptScope: 'platform', flowType: 'signin-pause-notice' });
  });

  it('no notice for an email with no account, and the account lookup is not repeated during that pause', async () => {
    const { POST } = await route();
    for (let i = 0; i < 5; i++) await POST(attempt('nobody@example.com', 'wrong'));
    await POST(attempt('nobody@example.com', 'wrong'));
    expect(m.sendEmail).not.toHaveBeenCalled();
    expect(meta.sendTemplate).not.toHaveBeenCalled();
    expect(m.listUsers).toHaveBeenCalledTimes(1);
  });

  it('W5 text matches the approved wording, and W2/W5 use the same pause length', async () => {
    const notice = await import('@/lib/auth/signin-pause-notice');
    const config = await import('@/lib/auth/signin-config');
    const msgs = await import('@/lib/auth/signin-messages');
    expect(notice.W5_SUBJECT).toBe(W5_SUBJECT);
    expect(notice.W5_BODY).toBe(W5_BODY);
    expect(config.PAUSE_MINUTES).toBe(15);
    expect(msgs.W2_PAUSED).toContain(`${config.PAUSE_MINUTES} minutes`);
  });
});
