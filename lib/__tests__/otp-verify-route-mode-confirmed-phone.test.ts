/**
 * Phone code sign-in in route mode (#1175 C1 A): the account is still chosen
 * only by its own confirmed auth phone. A profile phone that matches the
 * verified number is a lookup hint, never enough to sign in on its own.
 * Runs the real route handler; the one-time sign-in itself is mocked.
 */
import { describe, it, expect, vi, beforeEach } from 'vitest';

type Profile = { id: string; phone: string | null };
type AuthUser = { id: string; phone: string; email: string; phone_confirmed_at?: string | null };

const PHONE = '+2348011112222';
let profiles: Profile[] = [];
let authUsers: AuthUser[] = [];

const updateUserById = vi.fn(async () => ({ data: {}, error: null }));
const createUser = vi.fn(async () => ({ data: { user: null }, error: { message: 'should not be called' } }));
const oneTimeSignIn = vi.fn(async (_svc: unknown, input: { existingUserId: string | null }) =>
  ({ ok: true as const, userId: input.existingUserId ?? 'new-user', isNewUser: !input.existingUserId }));

vi.mock('@/lib/auth/signin-config', () => ({ signinRouteReady: () => true }));
vi.mock('@/lib/auth/one-time-signin', () => ({ oneTimeSignIn: (svc: unknown, input: { existingUserId: string | null }) => oneTimeSignIn(svc, input) }));
vi.mock('@/lib/supabase/service', () => ({
  createServiceClient: () => ({
    from: () => {
      const chain = {
        select: () => chain,
        eq: (col: string, val: unknown) => ({
          limit: async () => ({ data: profiles.filter(p => p.phone === val), error: null }),
          maybeSingle: async () => ({ data: col === 'id' ? { first_name: 'Ada' } : null, error: null }),
        }),
      };
      return chain;
    },
    auth: {
      admin: {
        getUserById: async (id: string) => ({ data: { user: authUsers.find(a => a.id === id) ?? null }, error: null }),
        updateUserById,
        createUser,
      },
    },
  }),
}));
vi.mock('@/lib/supabase/server', () => ({ createClient: async () => ({ auth: { signInWithPassword: vi.fn() } }) }));
vi.mock('@/lib/otp-phone-token', () => ({ verifyPhoneOtp: vi.fn(async () => ({ valid: true })), generatePhonePassword: vi.fn(() => 'x') }));
vi.mock('@/lib/rate-limit', () => ({ getSharedRedis: () => null, rateLimitResponseAsync: vi.fn(async () => null) }));
vi.mock('@/lib/brute-force', () => ({
  checkBruteForce: () => ({ blocked: false }),
  recordFailure: () => ({ locked: false, failures: 1 }),
  clearFailures: () => {},
}));
vi.mock('@/lib/security/session-bind', () => ({ bindSession: vi.fn(async () => {}) }));
vi.mock('@/lib/security/create-security-event', () => ({ createSecurityEvent: vi.fn(async () => {}) }));
vi.mock('@/lib/signup-gate', () => ({ isSignupOpen: async () => true }));

import { POST } from '@/app/api/auth/otp/verify/route';

const request = () => new Request('http://localhost/api/auth/otp/verify', {
  method: 'POST',
  headers: { 'content-type': 'application/json' },
  body: JSON.stringify({ phone: PHONE, otp: '123456', pin_id: 'challenge-1' }),
}) as unknown as import('next/server').NextRequest;

beforeEach(() => {
  profiles = [];
  authUsers = [];
  vi.clearAllMocks();
});

describe('route mode: phone code sign-in uses only the confirmed auth phone', () => {
  it.each([
    ['no auth phone', { phone: '', phone_confirmed_at: null }],
    ['the same auth phone, never confirmed', { phone: '2348011112222', phone_confirmed_at: null }],
    ['a different confirmed auth phone', { phone: '447700900123', phone_confirmed_at: '2026-01-01T00:00:00Z' }],
  ])('a matching profile phone with %s: 403, no sign-in, nothing changed, no new account', async (_label, auth) => {
    profiles = [{ id: 'owner', phone: PHONE }];
    authUsers = [{ id: 'owner', email: 'owner@example.com', ...auth }];
    const res = await POST(request());
    expect(res.status).toBe(403);
    expect(oneTimeSignIn).not.toHaveBeenCalled();
    expect(updateUserById).not.toHaveBeenCalled();
    expect(createUser).not.toHaveBeenCalled();
  });

  it('the account whose confirmed auth phone matches is the one signed in', async () => {
    profiles = [{ id: 'owner', phone: PHONE }];
    authUsers = [{ id: 'owner', email: 'owner@example.com', phone: '2348011112222', phone_confirmed_at: '2026-01-01T00:00:00Z' }];
    const res = await POST(request());
    expect(res.status).toBe(200);
    expect(oneTimeSignIn).toHaveBeenCalledWith(expect.anything(), expect.objectContaining({ existingUserId: 'owner' }));
  });
});
