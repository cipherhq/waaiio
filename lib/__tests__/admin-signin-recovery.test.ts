/**
 * #1175 F16, F17, S18, W13–W17 (D2 A, Q16): sign-in recovery.
 * - Merchant "Lost your phone?" route: request (W15 code to the business's
 *   registered phone, W16 one-time link to a real email), code check, email
 *   link once within 30 minutes.
 * - Admin route: clear a sign-in pause (F16) and remove a lost authenticator
 *   (F17). Admin role + aal2 only, single-use step-up bound to the operation,
 *   audit before the change, owner notified, never on the admin's own account,
 *   identity checks required (no email: call + recent activity too).
 * Real routes and recovery/pause logic; store is the in-memory fake; Supabase,
 * step-up, audit, email and WhatsApp senders are mocked.
 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { NextRequest } from 'next/server';
import { createFakeUpstash } from './helpers/fake-upstash';

const fake = createFakeUpstash();
const m = vi.hoisted(() => ({
  user: null as null | { id: string; email: string; email_confirmed_at?: string | null; phone?: string; app_metadata?: Record<string, unknown> },
  factors: [] as Array<{ id: string; status: string }>,
  business: { name: 'Ada Salon', phone: '+234 801 111 2222' } as null | { name: string; phone: string; phone_changed_at?: string | null },
  admin: { userId: 'admin-1', role: 'admin', sessionId: 's1' } as null | { userId: string; role: string; sessionId: string },
  authUsers: [] as Array<{ id: string; email: string; phone?: string; phone_confirmed_at?: string | null; user_metadata?: Record<string, unknown>; app_metadata?: Record<string, unknown> }>,
  requireAdmin: vi.fn(),
  adminFactors: [] as Array<{ id: string; factor_type: string }>,
  consume: vi.fn(async () => true),
  audit: vi.fn(async () => ({})),
  deleteFactor: vi.fn(async () => ({ error: null })),
  updateUserById: vi.fn(async () => ({ error: null })),
  sendEmail: vi.fn(async () => ({ success: true })),
  sendCode: vi.fn(async () => true),
  sendTemplate: vi.fn(async () => true),
}));

vi.mock('@/lib/rate-limit', () => ({ getSharedRedis: () => fake.redis, rateLimitResponseAsync: vi.fn(async () => null) }));
vi.mock('@sentry/nextjs', () => ({ captureMessage: vi.fn() }));
vi.mock('@/lib/logger', () => { const c = { error: vi.fn(), warn: vi.fn(), info: vi.fn(), debug: vi.fn() }; return { logger: { ...c, withContext: () => c } }; });
vi.mock('@/lib/supabase/server', () => ({
  createClient: async () => ({
    auth: {
      getUser: async () => ({ data: { user: m.user } }),
      mfa: { listFactors: async () => ({ data: { totp: m.factors }, error: null }) },
    },
  }),
}));
vi.mock('@/lib/supabase/service', () => ({
  createServiceClient: () => ({
    from: () => { const c: Record<string, any> = {}; for (const k of ['select', 'eq', 'order', 'limit']) c[k] = () => c; c.maybeSingle = async () => ({ data: m.business }); return c; },
    auth: {
      admin: {
        listUsers: async () => ({ data: { users: m.authUsers }, error: null }),
        getUserById: async (id: string) => ({ data: { user: m.authUsers.find(u => u.id === id) ?? null } }),
        updateUserById: m.updateUserById,
        mfa: { listFactors: async () => ({ data: { factors: m.adminFactors }, error: null }), deleteFactor: m.deleteFactor },
      },
    },
  }),
}));
vi.mock('@/lib/otp-phone-token', () => ({
  generatePhoneOtp: vi.fn(async () => ({ code: '654321', challengeId: 'pin-1' })),
  verifyPhoneOtp: vi.fn(async (phone: string, code: string, pin: string) => ({ valid: phone === '+2348011112222' && code === '654321' && pin === 'pin-1' })),
}));
vi.mock('@/lib/auth/platform-whatsapp', () => ({ sendPlatformAuthCode: m.sendCode, sendPlatformTemplate: m.sendTemplate }));
vi.mock('@/lib/email/client', () => ({ sendEmail: m.sendEmail }));
vi.mock('@/lib/admin-auth', async (orig) => ({
  isPlatformAdminRole: (await orig<typeof import('@/lib/admin-auth')>()).isPlatformAdminRole,
  requirePlatformAdmin: m.requireAdmin,
}));
vi.mock('@/lib/admin-step-up', () => {
  class StepUpError extends Error {}
  return { consumeStepUp: m.consume, StepUpError };
});
vi.mock('@/lib/admin-audit', () => ({ logAdminAudit: m.audit }));

const W16_BUTTON = 'Yes, remove it';
const MERCHANT = { id: 'merchant-1', email: 'owner@example.com', email_confirmed_at: '2026-01-01T00:00:00Z' };

function json(url: string, body: unknown, method = 'POST') {
  return new NextRequest(url, { method, headers: { 'content-type': 'application/json' }, body: method === 'GET' ? undefined : JSON.stringify(body) });
}
async function merchant() {
  const mod = await import('@/app/api/auth/two-step-recovery/route');
  return { GET: mod.GET, POST: (body: unknown) => mod.POST(json('http://localhost/api/auth/two-step-recovery', body)) };
}
async function adminRoute() {
  const mod = await import('@/app/api/admin/signin-recovery/route');
  return {
    GET: () => mod.GET(new NextRequest('http://localhost/api/admin/signin-recovery')),
    POST: (body: unknown) => mod.POST(json('http://localhost/api/admin/signin-recovery', body)),
  };
}
const emailLink = () => {
  const html = (m.sendEmail.mock.calls.at(-1) as unknown as [{ html: string }])[0].html;
  const href = /href="([^"]+)"/.exec(html)![1];
  const u = new URL(href);
  return { requestId: u.searchParams.get('r')!, token: u.searchParams.get('t')!, path: u.pathname };
};

beforeEach(() => {
  vi.clearAllMocks();
  vi.resetModules();
  fake.reset();
  m.user = { ...MERCHANT };
  m.factors = [{ id: 'f1', status: 'verified' }];
  m.business = { name: 'Ada Salon', phone: '+234 801 111 2222' };
  m.admin = { userId: 'admin-1', role: 'admin', sessionId: 's1' };
  m.authUsers = [{ id: 'merchant-1', email: 'owner@example.com', user_metadata: { first_name: 'Ada', two_step_reminder_dismissed: true } }];
  m.adminFactors = [{ id: 'f1', factor_type: 'totp' }];
  m.consume.mockImplementation(async () => true);
  m.audit.mockImplementation(async () => ({}));
  m.requireAdmin.mockImplementation(async () => m.admin);
  vi.stubEnv('NEXT_PUBLIC_APP_URL', 'https://www.waaiio.com');
});
afterEach(() => { vi.unstubAllEnvs(); vi.useRealTimers(); });

describe('merchant "Lost your phone?" (F17, W15–W17)', () => {
  it('needs a signed-in account with a verified authenticator', async () => {
    m.user = null;
    expect((await (await merchant()).POST({ action: 'request' })).status).toBe(401);
    m.user = { ...MERCHANT };
    m.factors = [];
    expect((await (await merchant()).POST({ action: 'request' })).status).toBe(400);
    expect(m.sendCode).not.toHaveBeenCalled();
  });

  it('sends the W15 code to the business’s registered phone and the W16 link to the confirmed email', async () => {
    const res = await (await merchant()).POST({ action: 'request' });
    expect(res.status).toBe(200);
    expect(await res.json()).toMatchObject({ phoneLast4: '2222', hasEmail: true, codeConfirmed: false, emailConfirmed: false });
    expect(m.sendCode).toHaveBeenCalledWith('+2348011112222', '654321');
    expect(m.sendEmail).toHaveBeenCalledWith(expect.objectContaining({ to: 'owner@example.com', subject: 'Confirm removing two-step sign-in' }));
    const link = emailLink();
    expect(link.path).toBe('/two-step/confirm');
    expect(link.token.length).toBeGreaterThan(30);
    expect((m.sendEmail.mock.calls[0] as unknown as [{ html: string }])[0].html).toContain(W16_BUTTON);
    // The store never holds the raw token.
    expect([...fake.data.values()].some(v => v.value.includes(link.token))).toBe(false);
  });

  it('a platform admin account is refused (F17 is for merchants); nothing sent', async () => {
    for (const role of ['admin', 'support', 'finance', 'operations']) {
      m.user = { ...MERCHANT, app_metadata: { role } };
      const res = await (await merchant()).POST({ action: 'request' });
      expect(res.status).toBe(403);
      expect((await res.json()).error).toBe('This page is for business accounts. Waaiio staff, please contact the Waaiio team.');
    }
    expect(m.sendCode).not.toHaveBeenCalled();
    expect(m.sendEmail).not.toHaveBeenCalled();
  });

  it('sending again replaces the request: a new code and link; the old link no longer works', async () => {
    const r = await merchant();
    const first = await (await r.POST({ action: 'request' })).json();
    const oldLink = emailLink();
    const second = await (await r.POST({ action: 'request' })).json();
    expect(second.requestId).not.toBe(first.requestId);
    expect(m.sendCode).toHaveBeenCalledTimes(2);
    expect((await r.POST({ action: 'email', requestId: oldLink.requestId, token: oldLink.token })).status).toBe(410);
    expect((await r.POST({ action: 'email', ...emailLink() })).status).toBe(200);
    expect(await (await r.GET()).json()).toMatchObject({ requestId: second.requestId, emailConfirmed: true });
  });

  it('the code and the link confirmed at the same moment are both kept', async () => {
    const r = await merchant();
    const { requestId } = await (await r.POST({ action: 'request' })).json();
    const link = emailLink();
    const [code, email] = await Promise.all([
      r.POST({ action: 'code', requestId, code: '654321' }),
      r.POST({ action: 'email', ...link }),
    ]);
    expect([code.status, email.status]).toEqual([200, 200]);
    expect(await (await r.GET()).json()).toMatchObject({ codeConfirmed: true, emailConfirmed: true });
    // A code save from an earlier read, landing after the link press, keeps the link's confirmation.
    const store = await import('@/lib/auth/two-step-recovery');
    const fresh = await (await r.POST({ action: 'request' })).json();
    const stale = (await store.getRequest(fresh.requestId))!;
    expect(await store.confirmEmailToken(fresh.requestId, emailLink().token)).toBe(true);
    await store.markCodeConfirmed(stale);
    expect(await store.getRequest(fresh.requestId)).toMatchObject({ codeConfirmed: true, emailConfirmed: true });
    // Two presses of the same link at once: only one confirms.
    const again = await Promise.all([r.POST({ action: 'email', ...link }), r.POST({ action: 'email', ...link })]);
    expect(again.map(x => x.status)).toEqual([410, 410]);
  });

  it('no business phone: refused, nothing sent', async () => {
    m.business = null;
    expect((await (await merchant()).POST({ action: 'request' })).status).toBe(409);
    expect(m.sendCode).not.toHaveBeenCalled();
  });

  it('an unconfirmed or placeholder email gets no link (Q16 path)', async () => {
    m.user = { id: 'merchant-1', email: '2348011112222@phone.waaiio.com', email_confirmed_at: '2026-01-01T00:00:00Z' };
    const res = await (await merchant()).POST({ action: 'request' });
    expect(await res.json()).toMatchObject({ hasEmail: false });
    expect(m.sendEmail).not.toHaveBeenCalled();
  });

  it('the code must match; only the owner of the request can confirm it', async () => {
    const r = await merchant();
    const { requestId } = await (await r.POST({ action: 'request' })).json();
    expect((await r.POST({ action: 'code', requestId, code: '111111' })).status).toBe(400);
    m.user = { id: 'someone-else', email: 'x@example.com' };
    expect((await r.POST({ action: 'code', requestId, code: '654321' })).status).toBe(404);
    m.user = { ...MERCHANT };
    const ok = await r.POST({ action: 'code', requestId, code: '654321' });
    expect(await ok.json()).toMatchObject({ codeConfirmed: true });
  });

  it('the email link works once, without a session, and expires after 30 minutes', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(new Date('2026-11-28T10:00:00Z'));
    const r = await merchant();
    await r.POST({ action: 'request' });
    const { requestId, token } = emailLink();
    m.user = null; // the link may open on another device
    expect((await r.POST({ action: 'email', requestId, token: 'wrong' })).status).toBe(410);
    expect((await r.POST({ action: 'email', requestId, token })).status).toBe(200);
    expect((await r.POST({ action: 'email', requestId, token })).status).toBe(410);

    m.user = { ...MERCHANT };
    await r.POST({ action: 'request' });
    const second = emailLink();
    vi.setSystemTime(new Date('2026-11-28T10:31:00Z'));
    expect((await r.POST({ action: 'email', ...second })).status).toBe(410);
  });
});

describe('admin route guards (S18)', () => {
  it('non-admin or aal1 (requirePlatformAdmin refuses) → 403 for every action', async () => {
    m.admin = null;
    const a = await adminRoute();
    expect((await a.GET()).status).toBe(403);
    expect((await a.POST({ action: 'clear_pause', email: 'owner@example.com', reason: 'r', stepUpId: 's' })).status).toBe(403);
    expect((await a.POST({ action: 'remove_factor', requestId: 'x', stepUpId: 's' })).status).toBe(403);
    expect(m.consume).not.toHaveBeenCalled();
  });

  it('every action asks requirePlatformAdmin for the admin role (not support, finance or operations)', async () => {
    const a = await adminRoute();
    await a.GET();
    await a.POST({ action: 'clear_pause', email: 'owner@example.com', reason: 'r', stepUpId: 's' });
    expect(m.requireAdmin).toHaveBeenCalledTimes(2);
    for (const call of m.requireAdmin.mock.calls) expect(call[1]).toEqual({ requiredRole: 'admin' });
  });

  it('no step-up → 403; a refused step-up changes nothing', async () => {
    vi.stubEnv('NEXT_PUBLIC_SIGNIN_TURNSTILE_SITE_KEY', 'k');
    vi.stubEnv('SIGNIN_TURNSTILE_SECRET_KEY', 's');
    vi.stubEnv('SUPABASE_SECRET_KEY', 'sb_secret_x');
    vi.stubEnv('NEXT_PUBLIC_SUPABASE_URL', 'https://example.supabase.co');
    const a = await adminRoute();
    expect((await a.POST({ action: 'clear_pause', email: 'owner@example.com', reason: 'locked out' })).status).toBe(403);
    const { StepUpError } = await import('@/lib/admin-step-up');
    m.consume.mockRejectedValue(new StepUpError('Step-up authorization invalid'));
    expect((await a.POST({ action: 'clear_pause', email: 'owner@example.com', reason: 'locked out', stepUpId: 's' })).status).toBe(403);
    expect(m.audit).not.toHaveBeenCalled();
    expect(m.sendEmail).not.toHaveBeenCalled();
  });
});

describe('admin clears a sign-in pause (F16, W14)', () => {
  beforeEach(() => {
    vi.stubEnv('NEXT_PUBLIC_SIGNIN_TURNSTILE_SITE_KEY', 'k');
    vi.stubEnv('SIGNIN_TURNSTILE_SECRET_KEY', 's');
    vi.stubEnv('SUPABASE_SECRET_KEY', 'sb_secret_x');
    vi.stubEnv('NEXT_PUBLIC_SUPABASE_URL', 'https://example.supabase.co');
  });

  it('step-up bound to the email and reason; audit first; pause ended; owner told with W14', async () => {
    const { pauseKeys } = await import('@/lib/auth/signin-pause');
    const k = pauseKeys('sb_secret_x', 'owner@example.com');
    await fake.redis.set(k.pause, '1', { px: 900_000 });
    const order: string[] = [];
    m.audit.mockImplementation(async () => { order.push('audit'); expect(await fake.redis.pttl(k.pause)).toBeGreaterThan(0); return {}; });
    const res = await (await adminRoute()).POST({ action: 'clear_pause', email: ' Owner@Example.com ', reason: 'Owner called support', stepUpId: 'su-1' });
    expect(res.status).toBe(200);
    expect(m.consume).toHaveBeenCalledWith(m.admin, 'su-1', 'signin_pause_clear', 'owner@example.com', { email: 'owner@example.com', reason: 'Owner called support' });
    expect(m.audit).toHaveBeenCalledWith(expect.objectContaining({ actorId: 'admin-1', action: 'signin_pause_cleared', entityId: 'merchant-1', details: { reason: 'Owner called support' } }));
    expect(order).toEqual(['audit']);
    expect(await fake.redis.pttl(k.pause)).toBe(-2);
    const mail = (m.sendEmail.mock.calls[0] as unknown as [{ to: string; html: string }])[0];
    expect(mail.to).toBe('owner@example.com');
    expect(mail.html).toMatch(/A Waaiio admin cleared the sign-in pause on your account on \d{1,2} \w+ \d{4}\. If you didn't ask for this, reset your password and contact Waaiio support\./);
  });

  it('an admin cannot clear their own pause', async () => {
    m.authUsers.push({ id: 'admin-1', email: 'me@waaiio.com' });
    const res = await (await adminRoute()).POST({ action: 'clear_pause', email: 'me@waaiio.com', reason: 'r', stepUpId: 'su' });
    expect(res.status).toBe(403);
    expect(m.consume).not.toHaveBeenCalled();
  });

  it('a no-email account is told on WhatsApp (W14 template)', async () => {
    m.authUsers = [{ id: 'merchant-2', email: '2348011112222@phone.waaiio.com', phone: '2348011112222', phone_confirmed_at: '2026-01-01T00:00:00Z' }];
    await (await adminRoute()).POST({ action: 'clear_pause', email: '2348011112222@phone.waaiio.com', reason: 'r', stepUpId: 'su' });
    expect(m.sendEmail).not.toHaveBeenCalled();
    expect(m.sendTemplate).toHaveBeenCalledWith('2348011112222', 'waaiio_signin_pause_cleared', [expect.any(String)], 'signin-pause-cleared');
  });

  it('a notice that fails or throws: the pause is still cleared and the admin is told (notified:false)', async () => {
    m.sendEmail.mockResolvedValueOnce({ success: false } as never);
    const a = await adminRoute();
    let res = await a.POST({ action: 'clear_pause', email: 'owner@example.com', reason: 'r', stepUpId: 'su' });
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ cleared: true, notified: false });
    m.sendEmail.mockRejectedValueOnce(new Error('mail down'));
    res = await a.POST({ action: 'clear_pause', email: 'owner@example.com', reason: 'r', stepUpId: 'su' });
    expect(await res.json()).toEqual({ cleared: true, notified: false });
    res = await a.POST({ action: 'clear_pause', email: 'owner@example.com', reason: 'r', stepUpId: 'su' });
    expect(await res.json()).toEqual({ cleared: true, notified: true });
  });

  it('an audit failure changes nothing', async () => {
    const { pauseKeys } = await import('@/lib/auth/signin-pause');
    const k = pauseKeys('sb_secret_x', 'owner@example.com');
    await fake.redis.set(k.pause, '1', { px: 900_000 });
    m.audit.mockResolvedValue({ error: 'db down' } as never);
    expect((await (await adminRoute()).POST({ action: 'clear_pause', email: 'owner@example.com', reason: 'r', stepUpId: 'su' })).status).toBe(500);
    expect(await fake.redis.pttl(k.pause)).toBeGreaterThan(0);
  });
});

describe('admin removes a lost authenticator (F17, W13, Q16)', () => {
  async function requestWithChecks(opts: { code: boolean; email: boolean; noEmail?: boolean }) {
    if (opts.noEmail) m.user = { id: 'merchant-1', email: '2348011112222@phone.waaiio.com' };
    const r = await merchant();
    const { requestId } = await (await r.POST({ action: 'request' })).json();
    if (opts.code) await r.POST({ action: 'code', requestId, code: '654321' });
    if (opts.email && !opts.noEmail) { const l = emailLink(); await r.POST({ action: 'email', ...l }); }
    vi.clearAllMocks();
    m.consume.mockImplementation(async () => true);
    m.audit.mockImplementation(async () => ({}));
    m.requireAdmin.mockImplementation(async () => m.admin);
    return requestId as string;
  }

  it('the admin list shows the request and its checks', async () => {
    await requestWithChecks({ code: true, email: false });
    const res = await (await adminRoute()).GET();
    const { requests } = await res.json();
    expect(requests).toHaveLength(1);
    expect(requests[0]).toMatchObject({ userId: 'merchant-1', email: 'owner@example.com', phoneLast4: '2222', codeConfirmed: true, emailConfirmed: false });
    expect(JSON.stringify(requests)).not.toMatch(/pin-1|emailTokenHash/);
  });

  it('refused until both the WhatsApp code and the email link are confirmed', async () => {
    const requestId = await requestWithChecks({ code: true, email: false });
    const res = await (await adminRoute()).POST({ action: 'remove_factor', requestId, stepUpId: 'su' });
    expect(res.status).toBe(409);
    expect(m.consume).not.toHaveBeenCalled();
    expect(m.deleteFactor).not.toHaveBeenCalled();
  });

  it('with both checks: step-up bound to the merchant and checks, audit, factor removed, reminder back, W13 sent, request closed', async () => {
    const requestId = await requestWithChecks({ code: true, email: true });
    const res = await (await adminRoute()).POST({ action: 'remove_factor', requestId, stepUpId: 'su' });
    expect(res.status).toBe(200);
    expect(m.consume).toHaveBeenCalledWith(m.admin, 'su', 'mfa_factor_remove', 'merchant-1', { requestId, calledNumber: false, activityConfirmed: false, freshIdentityCheck: false });
    expect(m.audit).toHaveBeenCalledWith(expect.objectContaining({ action: 'mfa_factor_removed', entityId: 'merchant-1' }));
    expect(m.deleteFactor).toHaveBeenCalledWith({ userId: 'merchant-1', id: 'f1' });
    expect(m.updateUserById).toHaveBeenCalledWith('merchant-1', { user_metadata: { first_name: 'Ada', two_step_reminder_dismissed: false } });
    const mail = (m.sendEmail.mock.calls[0] as unknown as [{ html: string }])[0];
    expect(mail.html).toMatch(/Waaiio removed two-step sign-in from your account at your request on .+\. If this wasn't you, contact Waaiio support now\./);
    expect(m.sendTemplate).toHaveBeenCalledWith('+2348011112222', 'waaiio_two_step_removed', [expect.any(String)], 'two-step-removed');
    const list = await (await (await adminRoute()).GET()).json();
    expect(list.requests).toHaveLength(0);
  });

  it('no email (Q16): needs the code AND the admin’s call AND recent-activity confirmation; the audit stores only that the checks were done', async () => {
    const requestId = await requestWithChecks({ code: true, email: false, noEmail: true });
    const a = await adminRoute();
    expect((await a.POST({ action: 'remove_factor', requestId, stepUpId: 'su', calledNumber: true })).status).toBe(409);
    expect(m.deleteFactor).not.toHaveBeenCalled();
    expect((await a.POST({ action: 'remove_factor', requestId, stepUpId: 'su', calledNumber: true, activityConfirmed: true })).status).toBe(200);
    const details = (m.audit.mock.calls[0] as unknown as [{ details: Record<string, unknown> }])[0].details;
    expect(details).toEqual({ request_id: requestId, has_email: false, code_confirmed: true, email_confirmed: false, called_number: true, activity_confirmed: true, phone_changed_recently: false, fresh_identity_check: false });
    expect(m.sendEmail).not.toHaveBeenCalled();
  });

  it('phone changed recently (M561, 7 days): the list warns; a no-email request also needs a fresh identity check, bound into the step-up', async () => {
    const requestId = await requestWithChecks({ code: true, email: false, noEmail: true });
    m.business = { name: 'Ada Salon', phone: '+234 801 111 2222', phone_changed_at: new Date(Date.now() - 2 * 86_400_000).toISOString() };
    const a = await adminRoute();
    const list = await (await a.GET()).json();
    expect(list.phoneChangeWarningDays).toBe(7);
    expect(list.requests[0]).toMatchObject({ phoneChangedAt: m.business.phone_changed_at, phoneChangedRecently: true });
    const base = { action: 'remove_factor', requestId, stepUpId: 'su', calledNumber: true, activityConfirmed: true };
    const refused = await a.POST(base);
    expect(refused.status).toBe(409);
    expect((await refused.json()).error).toBe('The business phone changed recently. Do a fresh identity check first.');
    expect(m.consume).not.toHaveBeenCalled();
    expect(m.deleteFactor).not.toHaveBeenCalled();
    expect((await a.POST({ ...base, freshIdentityCheck: true })).status).toBe(200);
    expect(m.consume).toHaveBeenCalledWith(m.admin, 'su', 'mfa_factor_remove', 'merchant-1', { requestId, calledNumber: true, activityConfirmed: true, freshIdentityCheck: true });
    const details = (m.audit.mock.calls[0] as unknown as [{ details: Record<string, unknown> }])[0].details;
    expect(details).toMatchObject({ phone_changed_recently: true, fresh_identity_check: true });
  });

  it('phone change older than 7 days, or not known: no warning and no extra check; with an email, a recent change warns but does not block', async () => {
    const a = await adminRoute();
    let requestId = await requestWithChecks({ code: true, email: false, noEmail: true });
    m.business = { name: 'Ada Salon', phone: '+234 801 111 2222', phone_changed_at: new Date(Date.now() - 8 * 86_400_000).toISOString() };
    expect((await (await a.GET()).json()).requests[0].phoneChangedRecently).toBe(false);
    expect((await a.POST({ action: 'remove_factor', requestId, stepUpId: 'su', calledNumber: true, activityConfirmed: true })).status).toBe(200);

    m.business = { name: 'Ada Salon', phone: '+234 801 111 2222', phone_changed_at: null };
    m.user = { ...MERCHANT };
    m.adminFactors = [{ id: 'f1', factor_type: 'totp' }];
    requestId = await requestWithChecks({ code: true, email: true });
    m.business = { name: 'Ada Salon', phone: '+234 801 111 2222', phone_changed_at: new Date().toISOString() };
    expect((await (await a.GET()).json()).requests[0]).toMatchObject({ phoneChangedRecently: true });
    expect((await a.POST({ action: 'remove_factor', requestId, stepUpId: 'su' })).status).toBe(200);
  });

  it('another Waaiio admin account is refused: no step-up used, nothing removed', async () => {
    const requestId = await requestWithChecks({ code: true, email: true });
    m.authUsers[0].app_metadata = { role: 'support' };
    const res = await (await adminRoute()).POST({ action: 'remove_factor', requestId, stepUpId: 'su' });
    expect(res.status).toBe(403);
    expect(m.consume).not.toHaveBeenCalled();
    expect(m.audit).not.toHaveBeenCalled();
    expect(m.deleteFactor).not.toHaveBeenCalled();
  });

  it('notices that all fail: the factor is still removed and the admin is told (notified:false); one getting through is enough', async () => {
    let requestId = await requestWithChecks({ code: true, email: true });
    m.sendEmail.mockResolvedValueOnce({ success: false } as never);
    m.sendTemplate.mockRejectedValueOnce(new Error('send gate'));
    let res = await (await adminRoute()).POST({ action: 'remove_factor', requestId, stepUpId: 'su' });
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ removed: true, notified: false });
    expect(m.deleteFactor).toHaveBeenCalled();

    requestId = await requestWithChecks({ code: true, email: true });
    m.sendEmail.mockResolvedValueOnce({ success: false } as never);
    res = await (await adminRoute()).POST({ action: 'remove_factor', requestId, stepUpId: 'su' });
    expect(await res.json()).toEqual({ removed: true, notified: true });
  });

  it('an admin cannot remove their own authenticator', async () => {
    m.user = { id: 'admin-1', email: 'me@waaiio.com', email_confirmed_at: '2026-01-01T00:00:00Z' };
    const requestId = await requestWithChecks({ code: true, email: true });
    expect((await (await adminRoute()).POST({ action: 'remove_factor', requestId, stepUpId: 'su' })).status).toBe(403);
    expect(m.deleteFactor).not.toHaveBeenCalled();
  });

  it('an audit failure changes nothing', async () => {
    const requestId = await requestWithChecks({ code: true, email: true });
    m.audit.mockResolvedValue({ error: 'db down' } as never);
    expect((await (await adminRoute()).POST({ action: 'remove_factor', requestId, stepUpId: 'su' })).status).toBe(500);
    expect(m.deleteFactor).not.toHaveBeenCalled();
  });
});
