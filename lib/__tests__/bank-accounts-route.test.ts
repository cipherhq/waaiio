/**
 * Bank account API route handler tests
 *
 * Verifies:
 *  - Non-owner gets 403 on POST, PUT, and DELETE
 *  - Owner write goes through the service client
 *  - Every change needs the owner's password (checked on the server),
 *    is audited on the server and emails the owner (last 4 digits only)
 */
import { describe, it, expect, vi, beforeEach } from 'vitest';
import { NextRequest } from 'next/server';

// ── Mocks ──

const OWNER_ID = 'owner-user-id-001';
const BIZ_ID = 'biz-id-001';

const mockGetUser = vi.fn();
// Session sign-in time (amr) defaults to now: the fixture phone was confirmed long before.
const mockGetClaims = vi.fn();
const mockSelect = vi.fn();
const mockEq = vi.fn();
const mockMaybeSingle = vi.fn();

// Browser-side supabase mock (for auth + ownership check)
vi.mock('@/lib/supabase/server', () => ({
  createClient: vi.fn().mockResolvedValue({
    auth: { getUser: () => mockGetUser(), getClaims: () => mockGetClaims() },
    from: () => ({
      select: (...args: any[]) => {
        mockSelect(...args);
        return {
          eq: (...eqArgs: any[]) => {
            mockEq(...eqArgs);
            return {
              eq: (...eqArgs2: any[]) => {
                mockEq(...eqArgs2);
                return { maybeSingle: () => mockMaybeSingle() };
              },
              maybeSingle: () => mockMaybeSingle(),
            };
          },
        };
      },
    }),
  }),
}));

const mockServiceInsert = vi.fn();
const mockServiceSelect = vi.fn();
const mockServiceUpdate = vi.fn();
const mockServiceFrom = vi.fn();
const mockServiceMaybeSingle = vi.fn();

vi.mock('@/lib/supabase/service', () => ({
  createServiceClient: vi.fn(() => ({
    from: (table: string) => {
      mockServiceFrom(table);
      return {
        select: vi.fn().mockReturnValue({
          eq: vi.fn().mockReturnValue({
            eq: vi.fn().mockReturnValue({
              order: vi.fn().mockResolvedValue({ data: [], error: null }),
              maybeSingle: () => mockServiceMaybeSingle(),
            }),
          }),
          count: 'exact',
          head: true,
        }),
        insert: (data: any) => {
          mockServiceInsert(data);
          return {
            select: vi.fn().mockReturnValue({
              single: vi.fn().mockResolvedValue({
                data: { id: 'new-acct-id', ...data },
                error: null,
              }),
            }),
          };
        },
        update: (data: any) => {
          mockServiceUpdate(data);
          return {
            eq: vi.fn().mockReturnValue({
              select: vi.fn().mockReturnValue({
                single: vi.fn().mockResolvedValue({ data: { id: 'acct-id', ...data }, error: null }),
              }),
              eq: vi.fn().mockReturnValue({
                order: vi.fn().mockResolvedValue({ data: [], error: null }),
                select: vi.fn().mockResolvedValue({
                  data: [{ id: 'acct-id', account_number: '0987654321', bank_name: 'Owner Bank' }],
                  error: null,
                }),
              }),
              neq: vi.fn().mockResolvedValue({ data: null, error: null }),
            }),
          };
        },
      };
    },
  })),
}));

const mockVerifyPassword = vi.fn();
const mockAudit = vi.fn();
const mockSendEmail = vi.fn();
vi.mock('@/lib/security/verify-password', () => ({
  verifyUserPassword: (...args: unknown[]) => mockVerifyPassword(...args),
  requestIp: () => '203.0.113.9',
}));
vi.mock('@/lib/admin-audit', () => ({ logAdminAudit: (...args: unknown[]) => mockAudit(...args) }));
vi.mock('@/lib/email/client', () => ({ sendEmail: (...args: unknown[]) => mockSendEmail(...args) }));
vi.mock('@/lib/rate-limit', () => ({ rateLimitResponseAsync: vi.fn(async () => null) }));
const mockVerifyPhoneOtp = vi.fn();
vi.mock('@/lib/otp-phone-token', () => ({ verifyPhoneOtp: (...args: unknown[]) => mockVerifyPhoneOtp(...args) }));

vi.mock('@/lib/logger', () => ({
  logger: {
    error: vi.fn(),
    warn: vi.fn(),
    info: vi.fn(),
    debug: vi.fn(),
  },
}));

beforeEach(() => {
  vi.clearAllMocks();
  // Default: service client select chain returns no row
  mockServiceMaybeSingle.mockResolvedValue({ data: null, error: null });
  mockVerifyPassword.mockResolvedValue({ ok: true });
  mockGetClaims.mockResolvedValue({ data: { claims: { amr: [{ method: 'otp', timestamp: Math.floor(Date.now() / 1000) }] } }, error: null });
  mockAudit.mockResolvedValue({});
  mockSendEmail.mockResolvedValue({});
});

const OWNER = {
  id: OWNER_ID, email: 'owner@example.com', email_confirmed_at: '2026-01-01T00:00:00Z',
  phone: '2348012345678', phone_confirmed_at: '2026-01-01T00:00:00Z',
};

// Dynamically import the route handler after mocks are set
async function importRoute() {
  return await import('@/app/api/dashboard/bank-account/route');
}

describe('Bank account route: ownership verification', () => {
  it('non-owner gets 403 on POST', async () => {
    mockGetUser.mockResolvedValue({ data: { user: { id: 'other-user-id' } } });
    // Ownership check returns null (not owner)
    mockMaybeSingle.mockResolvedValue({ data: null });

    const { POST } = await importRoute();
    const req = new NextRequest('http://localhost/api/dashboard/bank-account', {
      method: 'POST',
      body: JSON.stringify({
        business_id: BIZ_ID,
        bank_name: 'Test Bank',
        account_number: '1234567890',
        account_name: 'Test Account',
      }),
      headers: { 'Content-Type': 'application/json' },
    });

    const res = await POST(req);
    expect(res.status).toBe(403);
    const body = await res.json();
    expect(body.error).toMatch(/not found|access denied/i);

    // Service client should NOT have been called for insert
    expect(mockServiceInsert).not.toHaveBeenCalled();
  });

  it('owner POST goes through service client', async () => {
    mockGetUser.mockResolvedValue({ data: { user: OWNER } });
    // Ownership check returns the business
    mockMaybeSingle.mockResolvedValue({
      data: { id: BIZ_ID, name: 'Owner Shop', subscription_tier: 'growth', country_code: 'NG' },
    });

    const { POST } = await importRoute();
    const req = new NextRequest('http://localhost/api/dashboard/bank-account', {
      method: 'POST',
      body: JSON.stringify({
        business_id: BIZ_ID,
        bank_name: 'Owner Bank',
        account_number: '1234567890',
        account_name: 'Owner Account',
        password: 'owner-password',
      }),
      headers: { 'Content-Type': 'application/json' },
    });

    const res = await POST(req);
    expect(res.status).toBe(201);

    // Service client was called for the write
    expect(mockServiceFrom).toHaveBeenCalledWith('business_bank_accounts');
    expect(mockServiceInsert).toHaveBeenCalledWith(
      expect.objectContaining({
        business_id: BIZ_ID,
        bank_name: 'Owner Bank',
        account_number: '1234567890',
        account_name: 'Owner Account',
      }),
    );
  });

  it('non-owner gets 403 on PUT', async () => {
    mockGetUser.mockResolvedValue({ data: { user: { id: 'other-user-id' } } });
    // Service client finds the account (it exists)
    mockServiceMaybeSingle.mockResolvedValue({
      data: { id: 'acct-id', business_id: BIZ_ID },
    });
    // Session client ownership check returns null (not owner)
    mockMaybeSingle.mockResolvedValue({ data: null });

    const { PUT } = await importRoute();
    const req = new NextRequest('http://localhost/api/dashboard/bank-account', {
      method: 'PUT',
      body: JSON.stringify({
        id: 'acct-id',
        bank_name: 'Hacked Bank',
      }),
      headers: { 'Content-Type': 'application/json' },
    });

    const res = await PUT(req);
    expect(res.status).toBe(403);
    const body = await res.json();
    expect(body.error).toMatch(/access denied/i);

    // Service client should NOT have been called for update
    expect(mockServiceUpdate).not.toHaveBeenCalled();
  });

  it('non-owner gets 403 on DELETE', async () => {
    mockGetUser.mockResolvedValue({ data: { user: { id: 'other-user-id' } } });
    // Session client ownership check returns null (not owner)
    mockMaybeSingle.mockResolvedValue({ data: null });

    const { DELETE: deleteFn } = await importRoute();
    const req = new NextRequest(
      `http://localhost/api/dashboard/bank-account?id=acct-id&business_id=${BIZ_ID}`,
      { method: 'DELETE' },
    );

    const res = await deleteFn(req);
    expect(res.status).toBe(403);
    const body = await res.json();
    expect(body.error).toMatch(/not found|access denied/i);

    // Service client should NOT have been called for update (soft-delete)
    expect(mockServiceUpdate).not.toHaveBeenCalled();
  });
});

describe('Bank account route: owner password, audit and email', () => {
  function postReq(extra: Record<string, unknown>) {
    return new NextRequest('http://localhost/api/dashboard/bank-account', {
      method: 'POST',
      body: JSON.stringify({
        business_id: BIZ_ID,
        bank_name: 'Owner Bank',
        account_number: '1234567890',
        account_name: 'Owner Account',
        ...extra,
      }),
      headers: { 'Content-Type': 'application/json' },
    });
  }

  beforeEach(() => {
    mockGetUser.mockResolvedValue({ data: { user: OWNER } });
    mockMaybeSingle.mockResolvedValue({
      data: { id: BIZ_ID, name: 'Owner Shop', subscription_tier: 'growth', country_code: 'NG' },
    });
  });

  it('POST without a password is refused and writes nothing', async () => {
    const { POST } = await importRoute();
    const res = await POST(postReq({}));
    expect(res.status).toBe(403);
    expect((await res.json()).error).toMatch(/password required/i);
    expect(mockVerifyPassword).not.toHaveBeenCalled();
    expect(mockServiceInsert).not.toHaveBeenCalled();
    expect(mockAudit).not.toHaveBeenCalled();
    expect(mockSendEmail).not.toHaveBeenCalled();
  });

  it('POST with a wrong password is refused and writes nothing', async () => {
    mockVerifyPassword.mockResolvedValue({ ok: false, status: 403, code: 'invalid_credentials', message: 'Incorrect password' });
    const { POST } = await importRoute();
    const res = await POST(postReq({ password: 'wrong' }));
    expect(res.status).toBe(403);
    expect(mockVerifyPassword).toHaveBeenCalledWith(expect.objectContaining({ email: 'owner@example.com', password: 'wrong' }));
    expect(mockServiceInsert).not.toHaveBeenCalled();
    expect(mockAudit).not.toHaveBeenCalled();
  });

  it('POST with the password audits on the server and emails the owner with the last 4 digits only', async () => {
    const { POST } = await importRoute();
    const res = await POST(postReq({ password: 'owner-password' }));
    expect(res.status).toBe(201);
    expect(mockAudit).toHaveBeenCalledWith(expect.objectContaining({
      actorId: OWNER_ID,
      action: 'bank_transfer_account_added',
      entityType: 'business_bank_account',
      details: expect.objectContaining({ business_id: BIZ_ID, account_last4: '7890' }),
    }));
    expect(JSON.stringify(mockAudit.mock.calls)).not.toContain('1234567890');
    expect(mockSendEmail).toHaveBeenCalledTimes(1);
    const mail = mockSendEmail.mock.calls[0][0];
    expect(mail.to).toBe('owner@example.com');
    expect(mail.html).toContain('****7890');
    expect(mail.html).not.toContain('1234567890');
  });

  it('PUT with a wrong password is refused before any update', async () => {
    mockVerifyPassword.mockResolvedValue({ ok: false, status: 403, code: 'invalid_credentials', message: 'Incorrect password' });
    mockServiceMaybeSingle.mockResolvedValue({ data: { id: 'acct-id', business_id: BIZ_ID } });
    const { PUT } = await importRoute();
    const res = await PUT(new NextRequest('http://localhost/api/dashboard/bank-account', {
      method: 'PUT',
      body: JSON.stringify({ id: 'acct-id', account_number: '0987654321', password: 'wrong' }),
      headers: { 'Content-Type': 'application/json' },
    }));
    expect(res.status).toBe(403);
    expect(mockServiceUpdate).not.toHaveBeenCalled();
    expect(mockAudit).not.toHaveBeenCalled();
  });

  it('PUT with the password updates, audits and emails', async () => {
    mockServiceMaybeSingle.mockResolvedValue({ data: { id: 'acct-id', business_id: BIZ_ID } });
    const { PUT } = await importRoute();
    const res = await PUT(new NextRequest('http://localhost/api/dashboard/bank-account', {
      method: 'PUT',
      body: JSON.stringify({ id: 'acct-id', account_number: '0987654321', password: 'owner-password' }),
      headers: { 'Content-Type': 'application/json' },
    }));
    expect(res.status).toBe(200);
    expect(mockAudit).toHaveBeenCalledWith(expect.objectContaining({
      action: 'bank_transfer_account_updated',
      details: expect.objectContaining({ account_last4: '4321' }),
    }));
    expect(mockSendEmail).toHaveBeenCalledTimes(1);
  });

  it('DELETE needs the password, then audits and emails', async () => {
    const { DELETE: deleteFn } = await importRoute();
    const url = `http://localhost/api/dashboard/bank-account?id=acct-id&business_id=${BIZ_ID}`;

    const refused = await deleteFn(new NextRequest(url, { method: 'DELETE' }));
    expect(refused.status).toBe(403);
    expect(mockServiceUpdate).not.toHaveBeenCalled();

    const ok = await deleteFn(new NextRequest(url, {
      method: 'DELETE',
      body: JSON.stringify({ password: 'owner-password' }),
      headers: { 'Content-Type': 'application/json' },
    }));
    expect(ok.status).toBe(200);
    expect(mockServiceUpdate).toHaveBeenCalledWith({ is_active: false, is_default: false });
    expect(mockAudit).toHaveBeenCalledWith(expect.objectContaining({
      action: 'bank_transfer_account_removed',
      details: expect.objectContaining({ account_last4: '4321' }),
    }));
    expect(mockSendEmail).toHaveBeenCalledTimes(1);
  });
});

describe('Bank account route: WhatsApp code (Owner 2026-12-02) and notice address', () => {
  function postReq(extra: Record<string, unknown>) {
    return new NextRequest('http://localhost/api/dashboard/bank-account', {
      method: 'POST',
      body: JSON.stringify({ business_id: BIZ_ID, bank_name: 'Owner Bank', account_number: '1234567890', account_name: 'Owner Account', ...extra }),
      headers: { 'Content-Type': 'application/json' },
    });
  }

  beforeEach(() => {
    mockMaybeSingle.mockResolvedValue({ data: { id: BIZ_ID, name: 'Owner Shop', subscription_tier: 'growth', country_code: 'NG' } });
    mockVerifyPhoneOtp.mockResolvedValue({ valid: true });
  });

  it('a correct WhatsApp code to the confirmed phone confirms the change; no password is checked', async () => {
    mockGetUser.mockResolvedValue({ data: { user: OWNER } });
    const { POST } = await importRoute();
    const res = await POST(postReq({ otpCode: '123456', challengeId: 'pin-1' }));
    expect(res.status).toBe(201);
    expect(mockVerifyPhoneOtp).toHaveBeenCalledWith('+2348012345678', '123456', 'pin-1');
    expect(mockVerifyPassword).not.toHaveBeenCalled();
    expect(mockAudit).toHaveBeenCalledWith(expect.objectContaining({
      action: 'bank_transfer_account_added', details: expect.objectContaining({ method: 'whatsapp_code' }),
    }));
  });

  it('a wrong or expired code changes nothing', async () => {
    mockGetUser.mockResolvedValue({ data: { user: OWNER } });
    mockVerifyPhoneOtp.mockResolvedValue({ valid: false, reason: 'mismatch' });
    const { POST } = await importRoute();
    const res = await POST(postReq({ otpCode: '000000', challengeId: 'pin-1' }));
    expect(res.status).toBe(403);
    expect((await res.json()).error).toBe('That code is incorrect or has expired.');
    expect(mockServiceInsert).not.toHaveBeenCalled();
    expect(mockAudit).not.toHaveBeenCalled();
  });

  it('a code without a confirmed phone, or without a requested code, is refused', async () => {
    mockGetUser.mockResolvedValue({ data: { user: { ...OWNER, phone_confirmed_at: null } } });
    const { POST } = await importRoute();
    const noPhone = await POST(postReq({ otpCode: '123456', challengeId: 'pin-1' }));
    expect(noPhone.status).toBe(400);
    expect((await noPhone.json()).error).toBe('Your account has no confirmed WhatsApp number. Use your current password instead.');

    mockGetUser.mockResolvedValue({ data: { user: OWNER } });
    const noChallenge = await POST(postReq({ otpCode: '123456' }));
    expect(noChallenge.status).toBe(400);
    expect((await noChallenge.json()).error).toBe('Please request a new code.');
    expect(mockVerifyPhoneOtp).not.toHaveBeenCalled();
    expect(mockServiceInsert).not.toHaveBeenCalled();
  });

  it('the password stays an alternative and is recorded as such', async () => {
    mockGetUser.mockResolvedValue({ data: { user: OWNER } });
    const { POST } = await importRoute();
    const res = await POST(postReq({ password: 'owner-password' }));
    expect(res.status).toBe(201);
    expect(mockAudit).toHaveBeenCalledWith(expect.objectContaining({ details: expect.objectContaining({ method: 'password' }) }));
  });

  it('never emails the WhatsApp-sign-in placeholder address', async () => {
    mockGetUser.mockResolvedValue({ data: { user: { ...OWNER, email: '2348012345678@phone.waaiio.com' } } });
    const { POST } = await importRoute();
    const res = await POST(postReq({ otpCode: '123456', challengeId: 'pin-1' }));
    expect(res.status).toBe(201);
    expect(mockAudit).toHaveBeenCalled();
    expect(mockSendEmail).not.toHaveBeenCalled();
  });

  it('never emails an unconfirmed address', async () => {
    mockGetUser.mockResolvedValue({ data: { user: { ...OWNER, email_confirmed_at: null } } });
    const { POST } = await importRoute();
    const res = await POST(postReq({ otpCode: '123456', challengeId: 'pin-1' }));
    expect(res.status).toBe(201);
    expect(mockSendEmail).not.toHaveBeenCalled();
  });

  // Bank change: a code counts only from a phone confirmed before this sign-in.
  it('a phone confirmed after this session signed in needs the password instead', async () => {
    const signedIn = Date.parse('2026-06-01T10:00:00Z');
    mockGetClaims.mockResolvedValue({ data: { claims: { amr: [
      { method: 'password', timestamp: signedIn / 1000 },
      { method: 'totp', timestamp: signedIn / 1000 + 60 },
    ] } }, error: null });
    mockGetUser.mockResolvedValue({ data: { user: { ...OWNER, phone_confirmed_at: '2026-06-01T10:05:00Z' } } });
    const { POST } = await importRoute();
    const res = await POST(postReq({ otpCode: '123456', challengeId: 'pin-1' }));
    expect(res.status).toBe(400);
    expect((await res.json()).error).toBe('Your account has no confirmed WhatsApp number. Use your current password instead.');
    expect(mockVerifyPhoneOtp).not.toHaveBeenCalled();
    expect(mockServiceInsert).not.toHaveBeenCalled();
    expect(mockAudit).not.toHaveBeenCalled();

    // The password still works for the same session.
    const viaPassword = await POST(postReq({ password: 'owner-password' }));
    expect(viaPassword.status).toBe(201);
  });

  it('a phone confirmed before this session signed in is accepted', async () => {
    const signedIn = Date.parse('2026-06-01T10:00:00Z');
    mockGetClaims.mockResolvedValue({ data: { claims: { amr: [{ method: 'otp', timestamp: signedIn / 1000 }] } }, error: null });
    mockGetUser.mockResolvedValue({ data: { user: { ...OWNER, phone_confirmed_at: '2026-06-01T09:59:00Z' } } });
    const { POST } = await importRoute();
    const res = await POST(postReq({ otpCode: '123456', challengeId: 'pin-1' }));
    expect(res.status).toBe(201);
    expect(mockVerifyPhoneOtp).toHaveBeenCalledTimes(1);
  });

  it('a phone confirmed in the same second as the sign-in is accepted (WhatsApp-code sign-in)', async () => {
    const signedIn = Date.parse('2026-06-01T12:00:00Z');
    mockGetClaims.mockResolvedValue({ data: { claims: { amr: [{ method: 'otp', timestamp: signedIn / 1000 }] } }, error: null });
    mockGetUser.mockResolvedValue({ data: { user: { ...OWNER, phone_confirmed_at: '2026-06-01T12:00:00.400Z' } } });
    const { POST } = await importRoute();
    const res = await POST(postReq({ otpCode: '123456', challengeId: 'pin-1' }));
    expect(res.status).toBe(201);
    expect(mockVerifyPhoneOtp).toHaveBeenCalledTimes(1);
  });

  it('a phone confirmed one second after the sign-in is refused', async () => {
    const signedIn = Date.parse('2026-06-01T12:00:00Z');
    mockGetClaims.mockResolvedValue({ data: { claims: { amr: [{ method: 'otp', timestamp: signedIn / 1000 }] } }, error: null });
    mockGetUser.mockResolvedValue({ data: { user: { ...OWNER, phone_confirmed_at: '2026-06-01T12:00:01.000Z' } } });
    const { POST } = await importRoute();
    const res = await POST(postReq({ otpCode: '123456', challengeId: 'pin-1' }));
    expect(res.status).toBe(400);
    expect((await res.json()).error).toBe('Your account has no confirmed WhatsApp number. Use your current password instead.');
    expect(mockVerifyPhoneOtp).not.toHaveBeenCalled();
    expect(mockServiceInsert).not.toHaveBeenCalled();
  });

  it('two devices: a later WhatsApp sign-in on device 2 leaves the confirmation time, so device 1 can still use a code', async () => {
    // Phone confirmed at first sign-up; device 1 signs in at 10:00; device 2 at 11:00.
    // Sign-in no longer re-confirms an already-confirmed phone (phone-confirm-once.test.ts),
    // so phone_confirmed_at stays at the original time.
    const device1SignedIn = Date.parse('2026-06-01T10:00:00Z');
    mockGetClaims.mockResolvedValue({ data: { claims: { amr: [{ method: 'otp', timestamp: device1SignedIn / 1000 }] } }, error: null });
    mockGetUser.mockResolvedValue({ data: { user: { ...OWNER, phone_confirmed_at: '2026-01-01T00:00:00Z' } } });
    const { POST } = await importRoute();
    const res = await POST(postReq({ otpCode: '123456', challengeId: 'pin-1' }));
    expect(res.status).toBe(201);
    expect(mockVerifyPhoneOtp).toHaveBeenCalledTimes(1);
  });

  it('when the sign-in time cannot be read, the code is not accepted', async () => {
    mockGetClaims.mockResolvedValue({ data: { claims: {} }, error: null });
    mockGetUser.mockResolvedValue({ data: { user: OWNER } });
    const { POST } = await importRoute();
    const res = await POST(postReq({ otpCode: '123456', challengeId: 'pin-1' }));
    expect(res.status).toBe(400);
    expect(mockVerifyPhoneOtp).not.toHaveBeenCalled();
    expect(mockServiceInsert).not.toHaveBeenCalled();
  });
});
