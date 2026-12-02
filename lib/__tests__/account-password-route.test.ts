/**
 * POST /api/account/password confirms the current password before changing it.
 *
 * Runs the real route handler with Supabase and the rate limiter mocked.
 */
import { describe, it, expect, vi, beforeEach } from 'vitest';
import { NextRequest } from 'next/server';

type User = { id: string; email?: string | null; phone?: string | null; phone_confirmed_at?: string | null };

let getUserResult: { data: { user: User | null }; error: { message: string } | null };
let signInResult: { error: { message: string; status?: number; code?: string } | null };
let otpResult: { valid: boolean; reason?: string };
let updateResult: { error: { message: string } | null };
let limitedResponse: Response | null;
let sharedStore: object | null = null;
/** The session's sign-in time, as the verified token's `amr` claim gives it (whole seconds). */
let claimsResult: { data: { claims?: unknown } | null; error: unknown };
const SIGNED_IN_AT = Date.parse('2026-12-01T10:00:00Z') / 1000;

const getUser = vi.fn(async () => getUserResult);
const getClaims = vi.fn(async () => claimsResult);
const updateUser = vi.fn(async (_attrs: { password: string }) => updateResult);
const signInWithPassword = vi.fn(async (_creds: Record<string, string>) => signInResult);
const signOut = vi.fn(async (_opts?: unknown) => ({ error: null }));
const throwawayClient = vi.fn((_url: string, _key: string, _opts: unknown) => ({
  auth: { signInWithPassword, signOut },
}));
const rateLimit = vi.fn(async (_key: string, _max: number, _win: number) => limitedResponse);
const verifyPhoneOtp = vi.fn(async (_phone: string, _code: string, _challenge: string) => otpResult);

vi.mock('@/lib/supabase/server', () => ({
  createClient: async () => ({ auth: { getUser, updateUser, getClaims } }),
}));
vi.mock('@supabase/supabase-js', () => ({
  createClient: (url: string, key: string, opts: unknown) => throwawayClient(url, key, opts),
}));
vi.mock('@/lib/rate-limit', () => ({ getSharedRedis: () => sharedStore,
  rateLimitResponseAsync: (key: string, max: number, win: number) => rateLimit(key, max, win),
}));
vi.mock('@/lib/otp-phone-token', () => ({
  verifyPhoneOtp: (phone: string, code: string, challenge: string) => verifyPhoneOtp(phone, code, challenge),
}));
const logAdminAudit = vi.fn(async (_entry: Record<string, unknown>) => ({}));
vi.mock('@/lib/admin-audit', () => ({ logAdminAudit: (entry: Record<string, unknown>) => logAdminAudit(entry) }));
vi.mock('@/lib/logger', () => {
  const ctx = { error: vi.fn(), info: vi.fn(), warn: vi.fn() };
  return { logger: { ...ctx, withContext: () => ctx } };
});

import { afterEach } from 'vitest';
import { POST } from '@/app/api/account/password/route';

function req(body: unknown) {
  return new NextRequest('http://localhost/api/account/password', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: typeof body === 'string' ? body : JSON.stringify(body),
  });
}

beforeEach(() => {
  vi.clearAllMocks();
  getUserResult = { data: { user: { id: 'user-1', email: 'owner@example.com' } }, error: null };
  signInResult = { error: null };
  updateResult = { error: null };
  limitedResponse = null;
  otpResult = { valid: true };
  sharedStore = null;
  claimsResult = { data: { claims: { amr: [{ method: 'otp', timestamp: SIGNED_IN_AT }] } }, error: null };
});
afterEach(() => vi.unstubAllEnvs());

/** #1175 route mode: every sign-in setting present (D5 applies only then). */
function routeModeOn() {
  vi.stubEnv('NEXT_PUBLIC_SIGNIN_TURNSTILE_SITE_KEY', 'k');
  vi.stubEnv('SIGNIN_TURNSTILE_SECRET_KEY', 's');
  vi.stubEnv('SUPABASE_SECRET_KEY', 'sb_secret_x');
  vi.stubEnv('NEXT_PUBLIC_SUPABASE_URL', 'https://example.supabase.co');
  sharedStore = {};
}

describe('POST /api/account/password', () => {
  it('correct current password: confirms it, then updates the password', async () => {
    const res = await POST(req({ currentPassword: 'old-secret', newPassword: 'new-secret' }));
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ success: true });
    expect(signInWithPassword).toHaveBeenCalledWith({ email: 'owner@example.com', password: 'old-secret' });
    expect(updateUser).toHaveBeenCalledWith({ password: 'new-secret' });
    // The check uses a throwaway client that never stores a session.
    expect(throwawayClient.mock.calls[0][2]).toEqual({ auth: { persistSession: false, autoRefreshToken: false } });
    expect(signOut).toHaveBeenCalledWith({ scope: 'local' });
    // The audit row is written by the server, after the change.
    expect(logAdminAudit).toHaveBeenCalledWith(expect.objectContaining({
      actorId: 'user-1', action: 'password_changed', entityType: 'profile', entityId: 'user-1',
      details: { method: 'current_password' },
    }));
    expect(updateUser.mock.invocationCallOrder[0]).toBeLessThan(logAdminAudit.mock.invocationCallOrder[0]);
  });

  it('wrong current password: refused with 403 and the password is NOT changed', async () => {
    signInResult = { error: { message: 'Invalid login credentials', status: 400, code: 'invalid_credentials' } };
    const res = await POST(req({ currentPassword: 'wrong', newPassword: 'new-secret' }));
    expect(res.status).toBe(403);
    expect(await res.json()).toEqual({ error: 'Current password is incorrect.' });
    expect(updateUser).not.toHaveBeenCalled();
    expect(logAdminAudit).not.toHaveBeenCalled();
  });

  it('empty current password: refused with 400, nothing checked or changed', async () => {
    const res = await POST(req({ currentPassword: '', newPassword: 'new-secret' }));
    expect(res.status).toBe(400);
    expect(signInWithPassword).not.toHaveBeenCalled();
    expect(updateUser).not.toHaveBeenCalled();
  });

  it('missing current password field: refused with 400, nothing changed', async () => {
    const res = await POST(req({ newPassword: 'new-secret' }));
    expect(res.status).toBe(400);
    expect(updateUser).not.toHaveBeenCalled();
  });

  it('new password too short: refused with 400 before any check', async () => {
    const res = await POST(req({ currentPassword: 'old-secret', newPassword: '12345' }));
    expect(res.status).toBe(400);
    expect(signInWithPassword).not.toHaveBeenCalled();
    expect(updateUser).not.toHaveBeenCalled();
  });

  it('not signed in: 401, nothing checked or changed', async () => {
    getUserResult = { data: { user: null }, error: null };
    const res = await POST(req({ currentPassword: 'old-secret', newPassword: 'new-secret' }));
    expect(res.status).toBe(401);
    expect(signInWithPassword).not.toHaveBeenCalled();
    expect(updateUser).not.toHaveBeenCalled();
  });

  it('getUser error: 401, nothing changed', async () => {
    getUserResult = { data: { user: null }, error: { message: 'jwt expired' } };
    const res = await POST(req({ currentPassword: 'old-secret', newPassword: 'new-secret' }));
    expect(res.status).toBe(401);
    expect(updateUser).not.toHaveBeenCalled();
  });

  it('rate limited: the limiter response is returned, nothing checked or changed', async () => {
    limitedResponse = new Response(JSON.stringify({ error: 'Too many requests. Please try again later.' }), { status: 429 });
    const res = await POST(req({ currentPassword: 'old-secret', newPassword: 'new-secret' }));
    expect(res.status).toBe(429);
    expect(rateLimit).toHaveBeenCalledWith('account-password:user-1', 5, 15 * 60 * 1000);
    expect(signInWithPassword).not.toHaveBeenCalled();
    expect(updateUser).not.toHaveBeenCalled();
  });

  it('account with a phone but no email: confirms the password with the phone', async () => {
    getUserResult = { data: { user: { id: 'user-2', email: null, phone: '2348031234567' } }, error: null };
    const res = await POST(req({ currentPassword: 'old-secret', newPassword: 'new-secret' }));
    expect(res.status).toBe(200);
    expect(signInWithPassword).toHaveBeenCalledWith({ phone: '2348031234567', password: 'old-secret' });
  });

  it('D5: in route mode, an account with no email cannot use the current password; it is told to use a WhatsApp code', async () => {
    routeModeOn();
    getUserResult = { data: { user: { id: 'user-2', email: null, phone: '2348031234567', phone_confirmed_at: '2026-01-01T00:00:00Z' } }, error: null };
    const res = await POST(req({ currentPassword: 'old-secret', newPassword: 'new-secret' }));
    expect(res.status).toBe(400);
    expect(await res.json()).toEqual({
      error: 'Your account has no email, so please confirm with a WhatsApp code to change your password.',
      code: 'use_whatsapp_code',
    });
    expect(signInWithPassword).not.toHaveBeenCalled();
    expect(updateUser).not.toHaveBeenCalled();
  });

  it('D5: in route mode the same account changes its password with a WhatsApp code', async () => {
    routeModeOn();
    getUserResult = { data: { user: { id: 'user-2', email: null, phone: '2348031234567', phone_confirmed_at: '2026-01-01T00:00:00Z' } }, error: null };
    const res = await POST(req({ otpCode: '123456', challengeId: 'pin-1', newPassword: 'new-secret' }));
    expect(res.status).toBe(200);
    expect(verifyPhoneOtp).toHaveBeenCalledWith('+2348031234567', '123456', 'pin-1');
    expect(updateUser).toHaveBeenCalledWith({ password: 'new-secret' });
  });

  it('account with no email or phone: refused, nothing changed', async () => {
    getUserResult = { data: { user: { id: 'user-3', email: null, phone: null } }, error: null };
    const res = await POST(req({ currentPassword: 'old-secret', newPassword: 'new-secret' }));
    expect(res.status).toBe(400);
    expect(updateUser).not.toHaveBeenCalled();
  });

  it('invalid JSON body: 400, nothing changed', async () => {
    const res = await POST(req('not json'));
    expect(res.status).toBe(400);
    expect(updateUser).not.toHaveBeenCalled();
  });

  it('Supabase refuses the new password: its message is returned', async () => {
    updateResult = { error: { message: 'Password should be different from the old password.' } };
    const res = await POST(req({ currentPassword: 'old-secret', newPassword: 'old-secret' }));
    expect(res.status).toBe(400);
    expect(await res.json()).toEqual({ error: 'Password should be different from the old password.' });
  });
  it('Supabase busy or down (not a wrong password): 503 with a retry message, password NOT changed', async () => {
    signInResult = { error: { message: 'Request rate limit reached', status: 429, code: 'over_request_rate_limit' } };
    const res = await POST(req({ currentPassword: 'old-secret', newPassword: 'new-secret' }));
    expect(res.status).toBe(503);
    expect((await res.json()).error).toMatch(/couldn't check/i);
    expect(updateUser).not.toHaveBeenCalled();
  });

  describe('WhatsApp code instead of the current password', () => {
    // A WhatsApp-code account: internal email plus a confirmed phone (as otp/verify creates it).
    const codeUser = { id: 'user-wa', email: '2348031234567@phone.waaiio.com', phone: '2348031234567', phone_confirmed_at: '2026-11-01T00:00:00Z' };

    it('valid code for the account\'s own confirmed phone: updates the password without any password check', async () => {
      getUserResult = { data: { user: codeUser }, error: null };
      const res = await POST(req({ otpCode: '123456', challengeId: 'chal-1', newPassword: 'new-secret' }));
      expect(res.status).toBe(200);
      expect(verifyPhoneOtp).toHaveBeenCalledWith('+2348031234567', '123456', 'chal-1');
      expect(signInWithPassword).not.toHaveBeenCalled();
      expect(updateUser).toHaveBeenCalledWith({ password: 'new-secret' });
    });

    it('a phone sent by the browser is ignored: only the account\'s confirmed phone is checked', async () => {
      getUserResult = { data: { user: codeUser }, error: null };
      await POST(req({ otpCode: '123456', challengeId: 'chal-1', newPassword: 'new-secret', phone: '+15550001111' }));
      expect(verifyPhoneOtp).toHaveBeenCalledWith('+2348031234567', '123456', 'chal-1');
    });

    it('wrong or expired code: 403 and the password is NOT changed', async () => {
      getUserResult = { data: { user: codeUser }, error: null };
      otpResult = { valid: false, reason: 'wrong_otp' };
      const res = await POST(req({ otpCode: '000000', challengeId: 'chal-1', newPassword: 'new-secret' }));
      expect(res.status).toBe(403);
      expect(await res.json()).toEqual({ error: 'That code is incorrect or has expired.' });
      expect(updateUser).not.toHaveBeenCalled();
    });

    it('account without a confirmed phone cannot use a code: 400, nothing checked or changed', async () => {
      getUserResult = { data: { user: { id: 'user-1', email: 'owner@example.com', phone: '2348031234567', phone_confirmed_at: null } }, error: null };
      const res = await POST(req({ otpCode: '123456', challengeId: 'chal-1', newPassword: 'new-secret' }));
      expect(res.status).toBe(400);
      expect(verifyPhoneOtp).not.toHaveBeenCalled();
      expect(updateUser).not.toHaveBeenCalled();
    });

    it('code without a challenge: 400, nothing checked or changed', async () => {
      getUserResult = { data: { user: codeUser }, error: null };
      const res = await POST(req({ otpCode: '123456', newPassword: 'new-secret' }));
      expect(res.status).toBe(400);
      expect(verifyPhoneOtp).not.toHaveBeenCalled();
      expect(updateUser).not.toHaveBeenCalled();
    });

    it('the per-user limit also covers code attempts', async () => {
      getUserResult = { data: { user: codeUser }, error: null };
      limitedResponse = new Response('{}', { status: 429 });
      const res = await POST(req({ otpCode: '123456', challengeId: 'chal-1', newPassword: 'new-secret' }));
      expect(res.status).toBe(429);
      expect(verifyPhoneOtp).not.toHaveBeenCalled();
    });

    describe('the phone must have been confirmed before this session signed in', () => {
      const NO_PHONE = 'Your account has no confirmed WhatsApp number. Use your current password instead.';

      it('phone confirmed after this session signed in: 400, the code is not checked and the password is NOT changed', async () => {
        getUserResult = { data: { user: { ...codeUser, phone_confirmed_at: '2026-12-01T10:05:00Z' } }, error: null };
        const res = await POST(req({ otpCode: '123456', challengeId: 'chal-1', newPassword: 'new-secret' }));
        expect(res.status).toBe(400);
        expect(await res.json()).toEqual({ error: NO_PHONE });
        expect(verifyPhoneOtp).not.toHaveBeenCalled();
        expect(updateUser).not.toHaveBeenCalled();
      });

      it('phone confirmed in the same second as the sign-in (WhatsApp-code sign-in): the code is accepted', async () => {
        getUserResult = { data: { user: { ...codeUser, phone_confirmed_at: '2026-12-01T10:00:00.700Z' } }, error: null };
        const res = await POST(req({ otpCode: '123456', challengeId: 'chal-1', newPassword: 'new-secret' }));
        expect(res.status).toBe(200);
        expect(updateUser).toHaveBeenCalledWith({ password: 'new-secret' });
      });

      it('with two-step sign-in, the first sign-in time counts, not the later two-step time', async () => {
        claimsResult = { data: { claims: { amr: [{ method: 'totp', timestamp: SIGNED_IN_AT + 600 }, { method: 'password', timestamp: SIGNED_IN_AT }] } }, error: null };
        getUserResult = { data: { user: { ...codeUser, phone_confirmed_at: '2026-12-01T10:05:00Z' } }, error: null };
        const res = await POST(req({ otpCode: '123456', challengeId: 'chal-1', newPassword: 'new-secret' }));
        expect(res.status).toBe(400);
        expect(updateUser).not.toHaveBeenCalled();
      });

      it.each([
        ['the token cannot be read', { data: null, error: { message: 'bad jwt' } }],
        ['the token has no sign-in times', { data: { claims: {} }, error: null }],
      ])('%s: fails closed with 400, nothing checked or changed', async (_label, claims) => {
        claimsResult = claims;
        getUserResult = { data: { user: codeUser }, error: null };
        const res = await POST(req({ otpCode: '123456', challengeId: 'chal-1', newPassword: 'new-secret' }));
        expect(res.status).toBe(400);
        expect(verifyPhoneOtp).not.toHaveBeenCalled();
        expect(updateUser).not.toHaveBeenCalled();
      });

      it('the current password still works for that account', async () => {
        getUserResult = { data: { user: { id: 'user-1', email: 'owner@example.com', phone: '2348031234567', phone_confirmed_at: '2026-12-01T10:05:00Z' } }, error: null };
        const res = await POST(req({ currentPassword: 'old-secret', newPassword: 'new-secret' }));
        expect(res.status).toBe(200);
        expect(updateUser).toHaveBeenCalledWith({ password: 'new-secret' });
      });
    });
  });
});
