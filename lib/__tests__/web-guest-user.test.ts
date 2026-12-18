/**
 * WS-I9 guest resolution (Codex review on PR #1407): a returning customer whose profile
 * holds the phone as digits only is found from the verified +E164 phone, and only when the
 * auth user's own phone is confirmed; nothing new is created for them.
 */
import { describe, expect, it, vi } from 'vitest';
import { resolveWebGuestUser } from '@/lib/shop/web-guest-user';

function service(profiles: Array<{ id: string; phone: string }>, users: Record<string, { phone: string; phone_confirmed_at: string | null }>) {
  const createUser = vi.fn(async () => ({ data: null, error: { message: 'phone already registered' } }));
  const inCalls: unknown[][] = [];
  const client = {
    from: () => {
      let filter: string[] = [];
      const q = {
        select: () => q,
        in: (_c: string, v: string[]) => { inCalls.push(v); filter = v; return q; },
        eq: () => q,
        update: () => q,
        limit: async () => ({ data: profiles.filter(p => filter.includes(p.phone)).map(p => ({ id: p.id })) }),
      };
      return q;
    },
    auth: { admin: {
      getUserById: async (id: string) => ({ data: { user: users[id] ? { id, ...users[id], email: null, email_confirmed_at: null } : null } }),
      createUser,
    } },
  };
  return { client: client as never, createUser, inCalls };
}

const input = { phone: '+2348011111111', email: null, emailVerified: false, firstName: 'Ada', lastName: 'Obi' };

describe('resolveWebGuestUser phone formats', () => {
  it('finds a returning customer stored as digits only, without creating an account', async () => {
    const s = service([{ id: 'u1', phone: '2348011111111' }], { u1: { phone: '2348011111111', phone_confirmed_at: '2026-01-01' } });
    expect(await resolveWebGuestUser(s.client, input)).toBe('u1');
    expect(s.inCalls[0]).toEqual(['+2348011111111', '2348011111111']);
    expect(s.createUser).not.toHaveBeenCalled();
  });

  it('finds one stored as +E164', async () => {
    const s = service([{ id: 'u2', phone: '+2348011111111' }], { u2: { phone: '2348011111111', phone_confirmed_at: '2026-01-01' } });
    expect(await resolveWebGuestUser(s.client, input)).toBe('u2');
  });

  it('a profile whose auth phone is not confirmed is not used', async () => {
    const s = service([{ id: 'u3', phone: '2348011111111' }], { u3: { phone: '2348011111111', phone_confirmed_at: null } });
    expect(await resolveWebGuestUser(s.client, input)).toBeNull();
    expect(s.createUser).toHaveBeenCalledTimes(1);
  });
});
