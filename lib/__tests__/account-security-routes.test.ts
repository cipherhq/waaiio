/**
 * Account security routes: the server checks the password or code before a
 * change, and writes the audit row itself (the browser cannot skip it).
 */
import { describe, it, expect, vi, beforeEach } from 'vitest';
import { NextRequest } from 'next/server';

const mocks = vi.hoisted(() => ({
  user: { id: 'user-1', email: 'owner@example.com' } as { id: string; email?: string } | null,
  updateUser: vi.fn(),
  listFactors: vi.fn(),
  challengeAndVerify: vi.fn(),
  unenroll: vi.fn(),
  verifyUserPassword: vi.fn(),
  logAdminAudit: vi.fn(),
  createSecurityEvent: vi.fn(),
}));

vi.mock('@/lib/supabase/server', () => ({
  createClient: vi.fn(async () => ({
    auth: {
      getUser: async () => ({ data: { user: mocks.user } }),
      updateUser: mocks.updateUser,
      mfa: {
        listFactors: mocks.listFactors,
        challengeAndVerify: mocks.challengeAndVerify,
        unenroll: mocks.unenroll,
      },
    },
  })),
}));
vi.mock('@/lib/security/verify-password', () => ({
  verifyUserPassword: mocks.verifyUserPassword,
  requestIp: () => '203.0.113.9',
}));
vi.mock('@/lib/admin-audit', () => ({ logAdminAudit: mocks.logAdminAudit }));
vi.mock('@/lib/security/create-security-event', () => ({ createSecurityEvent: mocks.createSecurityEvent }));
vi.mock('@/lib/rate-limit', () => ({ rateLimitResponseAsync: vi.fn(async () => null) }));
vi.mock('@/lib/logger', () => ({ logger: { error: vi.fn(), warn: vi.fn(), info: vi.fn() } }));

function post(path: string, body: unknown) {
  return new NextRequest(`http://localhost${path}`, {
    method: 'POST',
    body: JSON.stringify(body),
    headers: { 'Content-Type': 'application/json' },
  });
}

beforeEach(() => {
  vi.clearAllMocks();
  mocks.user = { id: 'user-1', email: 'owner@example.com' };
  mocks.updateUser.mockResolvedValue({ error: null });
  mocks.unenroll.mockResolvedValue({ error: null });
  mocks.logAdminAudit.mockResolvedValue({});
  mocks.listFactors.mockResolvedValue({
    data: { all: [{ id: 'factor-1', factor_type: 'totp', status: 'verified' }] },
    error: null,
  });
  mocks.challengeAndVerify.mockResolvedValue({
    data: { access_token: 'new-access', refresh_token: 'new-refresh' },
    error: null,
  });
});

describe('POST /api/account/password', () => {
  it('rejects a wrong current password without changing anything', async () => {
    mocks.verifyUserPassword.mockResolvedValue(false);
    const { POST } = await import('@/app/api/account/password/route');
    const res = await POST(post('/api/account/password', { currentPassword: 'wrong', newPassword: 'newpass123' }));
    expect(res.status).toBe(403);
    expect(mocks.verifyUserPassword).toHaveBeenCalledWith('owner@example.com', 'wrong');
    expect(mocks.updateUser).not.toHaveBeenCalled();
    expect(mocks.logAdminAudit).not.toHaveBeenCalled();
    expect(mocks.createSecurityEvent).toHaveBeenCalledWith(expect.objectContaining({
      userId: 'user-1', eventType: 'security.password_change_rejected',
    }));
  });

  it('changes the password and writes the audit row on the server', async () => {
    mocks.verifyUserPassword.mockResolvedValue(true);
    const { POST } = await import('@/app/api/account/password/route');
    const res = await POST(post('/api/account/password', { currentPassword: 'right', newPassword: 'newpass123' }));
    expect(res.status).toBe(200);
    expect(mocks.updateUser).toHaveBeenCalledWith({ password: 'newpass123' });
    expect(mocks.logAdminAudit).toHaveBeenCalledWith(expect.objectContaining({
      actorId: 'user-1', action: 'password_changed', ipAddress: '203.0.113.9',
    }));
  });

  it('requires a current password and a long enough new one', async () => {
    const { POST } = await import('@/app/api/account/password/route');
    expect((await POST(post('/api/account/password', { newPassword: 'newpass123' }))).status).toBe(400);
    expect((await POST(post('/api/account/password', { currentPassword: 'x', newPassword: '123' }))).status).toBe(400);
    expect(mocks.verifyUserPassword).not.toHaveBeenCalled();
    expect(mocks.updateUser).not.toHaveBeenCalled();
  });

  it('refuses a signed-out request', async () => {
    mocks.user = null;
    const { POST } = await import('@/app/api/account/password/route');
    const res = await POST(post('/api/account/password', { currentPassword: 'a', newPassword: 'newpass123' }));
    expect(res.status).toBe(401);
  });
});

describe('POST /api/account/email', () => {
  it('rejects a wrong password without starting the change', async () => {
    mocks.verifyUserPassword.mockResolvedValue(false);
    const { POST } = await import('@/app/api/account/email/route');
    const res = await POST(post('/api/account/email', { password: 'wrong', newEmail: 'new@example.com' }));
    expect(res.status).toBe(403);
    expect(mocks.updateUser).not.toHaveBeenCalled();
    expect(mocks.logAdminAudit).not.toHaveBeenCalled();
  });

  it('starts the change and audits it on the server', async () => {
    mocks.verifyUserPassword.mockResolvedValue(true);
    const { POST } = await import('@/app/api/account/email/route');
    const res = await POST(post('/api/account/email', { password: 'right', newEmail: ' new@example.com ' }));
    expect(res.status).toBe(200);
    expect(mocks.updateUser).toHaveBeenCalledWith({ email: 'new@example.com' });
    expect(mocks.logAdminAudit).toHaveBeenCalledWith(expect.objectContaining({
      action: 'email_changed', details: { new_email: 'new@example.com' },
    }));
  });

  it('rejects an invalid email address', async () => {
    const { POST } = await import('@/app/api/account/email/route');
    const res = await POST(post('/api/account/email', { password: 'right', newEmail: 'not-an-email' }));
    expect(res.status).toBe(400);
    expect(mocks.updateUser).not.toHaveBeenCalled();
  });
});

describe('POST /api/account/mfa', () => {
  it('disable: a wrong code removes nothing and is logged', async () => {
    mocks.challengeAndVerify.mockResolvedValue({ data: null, error: { message: 'Invalid TOTP code' } });
    const { POST } = await import('@/app/api/account/mfa/route');
    const res = await POST(post('/api/account/mfa', { action: 'disable', factorId: 'factor-1', code: '123456' }));
    expect(res.status).toBe(403);
    expect(mocks.unenroll).not.toHaveBeenCalled();
    expect(mocks.logAdminAudit).not.toHaveBeenCalled();
    expect(mocks.createSecurityEvent).toHaveBeenCalledWith(expect.objectContaining({ eventType: 'security.mfa_code_rejected' }));
  });

  it('disable: the code is checked before the method is removed, then audited', async () => {
    const { POST } = await import('@/app/api/account/mfa/route');
    const res = await POST(post('/api/account/mfa', { action: 'disable', factorId: 'factor-1', code: '123456' }));
    expect(res.status).toBe(200);
    expect(mocks.challengeAndVerify).toHaveBeenCalledWith({ factorId: 'factor-1', code: '123456' });
    expect(mocks.challengeAndVerify.mock.invocationCallOrder[0]).toBeLessThan(mocks.unenroll.mock.invocationCallOrder[0]);
    expect(mocks.unenroll).toHaveBeenCalledWith({ factorId: 'factor-1' });
    expect(mocks.logAdminAudit).toHaveBeenCalledWith(expect.objectContaining({ action: 'mfa_disabled' }));
    expect(mocks.createSecurityEvent).toHaveBeenCalledWith(expect.objectContaining({ eventType: 'security.mfa_disabled' }));
    const body = await res.json();
    expect(body.session).toEqual({ access_token: 'new-access', refresh_token: 'new-refresh' });
  });

  it('disable: a code is required', async () => {
    const { POST } = await import('@/app/api/account/mfa/route');
    const res = await POST(post('/api/account/mfa', { action: 'disable', factorId: 'factor-1' }));
    expect(res.status).toBe(400);
    expect(mocks.challengeAndVerify).not.toHaveBeenCalled();
    expect(mocks.unenroll).not.toHaveBeenCalled();
  });

  it("refuses a factor that is not the user's", async () => {
    const { POST } = await import('@/app/api/account/mfa/route');
    const res = await POST(post('/api/account/mfa', { action: 'disable', factorId: 'someone-else', code: '123456' }));
    expect(res.status).toBe(404);
    expect(mocks.unenroll).not.toHaveBeenCalled();
  });

  it('enable: confirms the new factor and audits it on the server', async () => {
    mocks.listFactors.mockResolvedValue({
      data: { all: [{ id: 'factor-new', factor_type: 'totp', status: 'unverified' }] },
      error: null,
    });
    const { POST } = await import('@/app/api/account/mfa/route');
    const res = await POST(post('/api/account/mfa', { action: 'enable', factorId: 'factor-new', code: '654321' }));
    expect(res.status).toBe(200);
    expect(mocks.unenroll).not.toHaveBeenCalled();
    expect(mocks.logAdminAudit).toHaveBeenCalledWith(expect.objectContaining({ action: 'mfa_enabled' }));
  });
});

describe('POST /api/account/audit', () => {
  it.each(['password_changed', 'email_changed', 'mfa_enabled', 'mfa_disabled'])(
    'no longer accepts %s from the browser',
    async action => {
      const { POST } = await import('@/app/api/account/audit/route');
      const res = await POST(post('/api/account/audit', { action }));
      expect(res.status).toBe(400);
      expect(mocks.logAdminAudit).not.toHaveBeenCalled();
    },
  );

  it('still records consent changes', async () => {
    const { POST } = await import('@/app/api/account/audit/route');
    const res = await POST(post('/api/account/audit', { action: 'consent_updated', details: { analytics: true } }));
    expect(res.status).toBe(200);
    expect(mocks.logAdminAudit).toHaveBeenCalledWith(expect.objectContaining({ action: 'consent_updated' }));
  });
});
