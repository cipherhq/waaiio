/**
 * #1193 F22 / F25 (Q6 = A, Q9b = A): the register route accepts a web sign-up without street
 * address, state, zip or plan, and stores an empty address (NOT NULL column). Real route handler;
 * auth, rate limit, settings, validation and the provisioning boundary are doubles. Name, city,
 * phone and category are still required. Admin-assisted onboarding is a different route and is
 * covered by lib/__tests__/admin-onboarding-required-fields.test.ts.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { NextRequest } from 'next/server';

const h = vi.hoisted(() => ({ provision: vi.fn(), getUser: vi.fn() }));
vi.mock('@/lib/signup-gate', () => ({ isSignupOpen: async () => true }));
vi.mock('@/lib/rate-limit', () => ({ rateLimitResponseAsync: async () => null, getRateLimitKey: () => 'k' }));
vi.mock('@/lib/supabase/server', () => ({ createClient: async () => ({ auth: { getUser: h.getUser } }) }));
vi.mock('@/lib/supabase/service', () => ({
  createServiceClient: () => ({
    from: () => {
      const q: any = {};
      for (const m of ['select', 'eq', 'in']) q[m] = () => q;
      q.single = async () => ({ data: { role: 'customer' }, error: null });
      q.then = (r: (v: unknown) => unknown) => r({ count: 0, data: null, error: null });
      return q;
    },
  }),
}));
vi.mock('@/lib/platformSettings', () => ({ loadPlatformSettings: async () => ({ max_businesses_per_user: 5 }) }));
vi.mock('@/lib/onboarding/validation', () => ({
  OnboardingValidationError: class extends Error { status = 400; },
  validateBusinessAuthorityInputs: async () => ({ countryCode: 'NG' }),
}));
vi.mock('@/lib/onboarding/provision-business', () => ({
  OnboardingProvisionError: class extends Error { status = 500; businessId?: string; },
  provisionPendingBusiness: h.provision,
}));
vi.mock('@/lib/email/client', () => ({ sendEmail: vi.fn(async () => ({})) }));
import { POST } from '@/app/api/onboarding/register/route';

const req = (body: Record<string, unknown>) => new NextRequest('https://www.waaiio.com/api/onboarding/register',
  { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) });
const short = { first_name: 'Ada', last_name: 'Obi', name: 'Mama Put', city: 'Lagos', phone: '+2348012345678', category: 'restaurant', country: 'NG', bot_code: 'MAMAPUT' };

beforeEach(() => {
  vi.clearAllMocks();
  h.getUser.mockResolvedValue({ data: { user: { id: 'owner-1', email: 'owner@test.com' } } });
  h.provision.mockResolvedValue({ id: 'biz', bot_code: 'MAMAPUT', slug: 'mama-put', flowType: 'ordering', paymentReady: true });
});

describe('#1193 short sign-up: register route', () => {
  it('F22: accepts a payload without address, state, zip or plan and stores an empty address', async () => {
    const res = await POST(req(short));
    expect(res.status).toBe(200);
    expect(h.provision).toHaveBeenCalledWith(expect.anything(), expect.objectContaining({ name: 'Mama Put', city: 'Lagos', address: '', phone: '+2348012345678', category: 'restaurant' }));
  });

  it('keeps an address when one is sent (trimmed)', async () => {
    await POST(req({ ...short, address: '  1 Allen Avenue  ' }));
    expect(h.provision).toHaveBeenCalledWith(expect.anything(), expect.objectContaining({ address: '1 Allen Avenue' }));
  });

  it.each(['name', 'city', 'phone', 'category'])('still requires %s', async (field) => {
    const body: Record<string, unknown> = { ...short };
    delete body[field];
    const res = await POST(req(body));
    expect(res.status).toBe(400);
    expect(h.provision).not.toHaveBeenCalled();
  });

  it('passes the chosen US/Canada time zone to provisioning (checked there)', async () => {
    await POST(req({ ...short, timezone: 'America/Chicago' }));
    expect(h.provision).toHaveBeenCalledWith(expect.anything(), expect.objectContaining({ timezone: 'America/Chicago' }));
  });

  it('refuses a non-text address', async () => {
    expect((await POST(req({ ...short, address: { x: 1 } }))).status).toBe(400);
    expect(h.provision).not.toHaveBeenCalled();
  });
});
