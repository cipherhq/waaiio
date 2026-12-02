/**
 * Admin sign-ins, wrong sign-in codes and wrong step-up codes are logged on
 * the server as security events.
 */
import { describe, it, expect, vi, beforeEach } from 'vitest';
import { NextRequest } from 'next/server';

const mocks = vi.hoisted(() => ({
  requirePlatformAdmin: vi.fn(),
  getUser: vi.fn(),
  createSecurityEvent: vi.fn(),
  bindSession: vi.fn(),
  verifyStepUp: vi.fn(),
}));

vi.mock('@/lib/admin-auth', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/admin-auth')>()),
  requirePlatformAdmin: mocks.requirePlatformAdmin,
}));
vi.mock('@/lib/supabase/service', () => ({
  createServiceClient: () => ({ auth: { getUser: mocks.getUser } }),
}));
vi.mock('@/lib/security/create-security-event', () => ({ createSecurityEvent: mocks.createSecurityEvent }));
vi.mock('@/lib/security/session-bind', () => ({ bindSession: mocks.bindSession }));
vi.mock('@/lib/rate-limit', () => ({ rateLimitResponseAsync: vi.fn(async () => null) }));
vi.mock('@/lib/admin-step-up', () => {
  class StepUpError extends Error { restartRequired = false; }
  return { StepUpError, verifyStepUp: mocks.verifyStepUp, verifyPasskeyStepUp: vi.fn() };
});

const ADMIN = {
  id: 'admin-1', userId: 'admin-1', email: 'admin@example.com', role: 'finance',
  aal: 'aal2', bearerToken: 'x'.repeat(64), sessionId: 'sess-1',
};

function req(path: string, body: unknown, token = 'tok') {
  return new NextRequest(`http://localhost${path}`, {
    method: 'POST',
    body: JSON.stringify(body),
    headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}`, 'x-forwarded-for': '198.51.100.7' },
  });
}

beforeEach(() => {
  vi.clearAllMocks();
  mocks.bindSession.mockResolvedValue({ newDevice: false });
});

describe('POST /api/admin/security/sign-in', () => {
  it('signed_in: logs the sign-in and records the session (new-device check)', async () => {
    mocks.requirePlatformAdmin.mockResolvedValue(ADMIN);
    const { POST } = await import('@/app/api/admin/security/sign-in/route');
    const res = await POST(req('/api/admin/security/sign-in', { event: 'signed_in' }));
    expect(res.status).toBe(200);
    expect(mocks.createSecurityEvent).toHaveBeenCalledWith(expect.objectContaining({
      userId: 'admin-1', eventType: 'security.admin_sign_in', ip: '198.51.100.7',
    }));
    expect(mocks.bindSession).toHaveBeenCalledWith(expect.objectContaining({
      userId: 'admin-1', sessionId: 'sess-1',
      newDeviceEventType: 'security.admin_new_device_sign_in',
    }));
  });

  it('signed_in: refused without a full (aal2) admin session', async () => {
    mocks.requirePlatformAdmin.mockResolvedValue(null);
    const { POST } = await import('@/app/api/admin/security/sign-in/route');
    const res = await POST(req('/api/admin/security/sign-in', { event: 'signed_in' }));
    expect(res.status).toBe(403);
    expect(mocks.createSecurityEvent).not.toHaveBeenCalled();
    expect(mocks.bindSession).not.toHaveBeenCalled();
  });

  it('code_failed: logs a warning for a platform-role user', async () => {
    mocks.getUser.mockResolvedValue({ data: { user: { id: 'admin-1', app_metadata: { role: 'admin' } } } });
    const { POST } = await import('@/app/api/admin/security/sign-in/route');
    const res = await POST(req('/api/admin/security/sign-in', { event: 'code_failed' }));
    expect(res.status).toBe(200);
    expect(mocks.getUser).toHaveBeenCalledWith('tok');
    expect(mocks.createSecurityEvent).toHaveBeenCalledWith(expect.objectContaining({
      userId: 'admin-1', eventType: 'security.admin_sign_in_code_failed', severity: 'warning',
    }));
  });

  it('code_failed: refuses accounts without a platform role', async () => {
    mocks.getUser.mockResolvedValue({ data: { user: { id: 'merchant-1', app_metadata: {} } } });
    const { POST } = await import('@/app/api/admin/security/sign-in/route');
    const res = await POST(req('/api/admin/security/sign-in', { event: 'code_failed' }));
    expect(res.status).toBe(403);
    expect(mocks.createSecurityEvent).not.toHaveBeenCalled();
  });

  it('rejects unknown events', async () => {
    const { POST } = await import('@/app/api/admin/security/sign-in/route');
    const res = await POST(req('/api/admin/security/sign-in', { event: 'anything' }));
    expect(res.status).toBe(400);
  });
});

describe('POST /api/admin/step-up/verify', () => {
  it('logs a wrong step-up code as a security event', async () => {
    mocks.requirePlatformAdmin.mockResolvedValue(ADMIN);
    const { StepUpError } = await import('@/lib/admin-step-up');
    mocks.verifyStepUp.mockRejectedValue(new StepUpError('Invalid code'));
    const { POST } = await import('@/app/api/admin/step-up/verify/route');
    const res = await POST(req('/api/admin/step-up/verify', { stepUpId: 'su-1', code: '000000' }));
    expect(res.status).toBe(400);
    expect(mocks.createSecurityEvent).toHaveBeenCalledWith(expect.objectContaining({
      userId: 'admin-1', eventType: 'security.admin_step_up_failed', severity: 'warning',
      metadata: { reason: 'Invalid code' },
    }));
  });

  it('a correct code logs no failure', async () => {
    mocks.requirePlatformAdmin.mockResolvedValue(ADMIN);
    mocks.verifyStepUp.mockResolvedValue({ access_token: 'a', refresh_token: 'r' });
    const { POST } = await import('@/app/api/admin/step-up/verify/route');
    const res = await POST(req('/api/admin/step-up/verify', { stepUpId: 'su-1', code: '123456' }));
    expect(res.status).toBe(200);
    expect(mocks.createSecurityEvent).not.toHaveBeenCalled();
  });
});
