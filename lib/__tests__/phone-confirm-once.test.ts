/**
 * A WhatsApp-code sign-in confirms the phone only when the account's phone is
 * not already that number, confirmed. Re-confirming would move
 * phone_confirmed_at on every sign-in (a second device would then make the
 * first device's session look older than its phone).
 */
import { describe, it, expect, vi, beforeEach } from 'vitest';

const m = vi.hoisted(() => ({
  user: null as null | { id: string; phone: string; email: string; phone_confirmed_at: string | null; email_confirmed_at: string | null },
  updateUserById: vi.fn(),
}));

vi.mock('@/lib/supabase/server', () => ({
  createClient: async () => ({ auth: { verifyOtp: async () => ({ data: { user: { id: 'owner' }, session: {} }, error: null }) } }),
}));
vi.mock('@/lib/logger', () => {
  const ctx = { error: vi.fn(), info: vi.fn(), warn: vi.fn() };
  return { logger: { ...ctx, withContext: () => ctx } };
});

import { oneTimeSignIn, phoneAlreadyConfirmed } from '@/lib/auth/one-time-signin';

const service = {
  auth: {
    admin: {
      getUserById: async () => ({ data: { user: m.user }, error: null }),
      updateUserById: (id: string, attrs: Record<string, unknown>) => {
        m.updateUserById(id, attrs);
        if (m.user && attrs.phone_confirm) m.user = { ...m.user, phone: String(attrs.phone).replace(/\D/g, ''), phone_confirmed_at: '2026-06-01T12:00:05Z' };
        return Promise.resolve({ data: {}, error: null });
      },
      generateLink: async ({ email }: { email: string }) => ({ data: { user: { id: 'owner' }, properties: { hashed_token: `hash-${email}` } }, error: null }),
    },
  },
} as never;

beforeEach(() => {
  m.updateUserById.mockClear();
});

describe('phoneAlreadyConfirmed', () => {
  it('true only for the same number, confirmed', () => {
    expect(phoneAlreadyConfirmed({ phone: '2348011112222', phone_confirmed_at: '2026-01-01T00:00:00Z' }, '+2348011112222')).toBe(true);
    expect(phoneAlreadyConfirmed({ phone: '2348011112222', phone_confirmed_at: null }, '+2348011112222')).toBe(false);
    expect(phoneAlreadyConfirmed({ phone: '2348099999999', phone_confirmed_at: '2026-01-01T00:00:00Z' }, '+2348011112222')).toBe(false);
    expect(phoneAlreadyConfirmed(null, '+2348011112222')).toBe(false);
  });
});

describe('oneTimeSignIn (route mode)', () => {
  const input = { existingUserId: 'owner', phone: '+2348011112222', phoneEmail: '2348011112222@phone.waaiio.com' };

  it('already confirmed with the same number: no phone_confirm, the confirmation time stays', async () => {
    m.user = { id: 'owner', phone: '2348011112222', email: 'owner@example.com', phone_confirmed_at: '2026-01-01T00:00:00Z', email_confirmed_at: '2026-01-01T00:00:00Z' };
    const result = await oneTimeSignIn(service, input);
    expect(result).toMatchObject({ ok: true, userId: 'owner' });
    for (const [, attrs] of m.updateUserById.mock.calls) expect(attrs).not.toHaveProperty('phone_confirm');
    expect(m.user?.phone_confirmed_at).toBe('2026-01-01T00:00:00Z');
  });

  it('a different or unconfirmed number is set and confirmed as before', async () => {
    m.user = { id: 'owner', phone: '2348099999999', email: 'owner@example.com', phone_confirmed_at: null, email_confirmed_at: '2026-01-01T00:00:00Z' };
    await oneTimeSignIn(service, input);
    expect(m.updateUserById).toHaveBeenCalledWith('owner', { phone: '+2348011112222', phone_confirm: true });
  });
});
