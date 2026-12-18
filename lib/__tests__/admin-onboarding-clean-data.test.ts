/**
 * Owner request 2026-12-15 ("make sure the data request fields are proper"):
 * the admin onboarding server applies the same clean-data rules as the Admin
 * form (shared/onboarding-fields), so neither side accepts what the other
 * refuses. Also covers the WhatsApp Name availability GET the form calls,
 * which reuses the create route's own check.
 */
import { describe, expect, it, vi } from 'vitest';
import { NextRequest } from 'next/server';

const m = vi.hoisted(() => ({ admin: vi.fn(), service: vi.fn() }));
vi.mock('@/lib/admin-auth', () => ({ requirePlatformAdmin: m.admin }));
vi.mock('@/lib/supabase/service', () => ({ createServiceClient: m.service }));
vi.mock('@/lib/onboarding/validation', () => ({ validateBusinessAuthorityInputs: async () => ({ countryCode: 'NG' }) }));

import { GET } from '@/app/api/admin/onboarding/route';
import { validateAdminOnboardingInput } from '@/lib/onboarding/admin-assisted';
import { businessNameProblem, cleanText, emailProblem, personNameProblem } from '@/shared/onboarding-fields';

const valid = {
  request_key: '5b3a1c7e-2f4d-4e8a-9c1b-6d7e8f9a0b1c', owner_first_name: 'Ada', owner_last_name: 'Okafor',
  owner_email: 'ada@example.test', business_name: "Lolah's Kitchen", country: 'NG', category: 'restaurant', city: 'Lagos',
  address: '1 Test Street', business_phone: '+2348012345678', bot_code: 'LOLAH', intended_plan: 'free' as const,
  capabilities: ['ordering' as const], whatsapp_method: 'shared' as const,
};

function chain(result: { data?: unknown; error?: unknown }) {
  const q: Record<string, unknown> = {};
  for (const method of ['select', 'eq', 'in', 'not', 'order', 'range', 'limit']) q[method] = vi.fn(() => q);
  q.maybeSingle = vi.fn(async () => result);
  return q;
}

function service({ taken = false, fail = false, retired = false, retirementFail = false } = {}) {
  return {
    from: vi.fn((table: string) => {
      if (table === 'countries') return { select: vi.fn(() => chain({ data: { dialing_code: '+234', phone_digits: 10 }, error: null })) };
      if (table === 'retired_bot_codes') return { select: vi.fn(() => chain(retirementFail ? { data: null, error: { message: 'down' } } : { data: retired ? { bot_code: 'LOLAH' } : null, error: null })) };
      if (table === 'businesses') return { select: vi.fn(() => chain(fail ? { data: null, error: { message: 'down' } } : { data: taken ? { id: 'other' } : null, error: null })) };
      throw new Error(`unexpected table ${table}`);
    }),
  };
}

const create = (raw: Record<string, unknown>) => validateAdminOnboardingInput(service() as never, { ...valid, ...raw } as never, { newRequest: true });

describe('shared clean-data rules', () => {
  it('owner names: trimmed, required, at most 100 characters, need a letter', () => {
    expect(personNameProblem('  Ada  ', 'Owner first name')).toBeNull();
    expect(personNameProblem('Ọlá', 'Owner first name')).toBeNull();
    expect(personNameProblem('   ', 'Owner first name')).toBe('Owner first name is required');
    expect(personNameProblem('!!!', 'Owner first name')).toBe('Owner first name must contain letters');
    expect(personNameProblem('1234', 'Owner last name')).toBe('Owner last name must contain letters');
    expect(personNameProblem('a'.repeat(100), 'Owner first name')).toBeNull();
    expect(personNameProblem('a'.repeat(101), 'Owner first name')).toBe('Owner first name must be 100 characters or fewer');
  });

  it('business name: trimmed, required, at most 200 characters, needs a letter or number', () => {
    expect(businessNameProblem('24/7')).toBeNull();
    expect(businessNameProblem(' \t ')).toBe('Business name is required');
    expect(businessNameProblem('***')).toBe('Business name must contain letters or numbers');
    expect(businessNameProblem('b'.repeat(201))).toBe('Business name must be 200 characters or fewer');
  });

  it('email: trimmed and lower-cased before the format and length checks', () => {
    expect(emailProblem('  ADA@Example.TEST ')).toBeNull();
    expect(emailProblem('')).toBe('Owner email is required');
    expect(emailProblem('ada@example')).toBe('Owner email is invalid');
    expect(emailProblem(`${'a'.repeat(250)}@x.co`)).toBe('Owner email must be 254 characters or fewer');
  });

  it('cleanText collapses inner whitespace', () => {
    expect(cleanText('  Lolah \n  Kitchen ')).toBe('Lolah Kitchen');
  });
});

describe('server applies the same rules to a new request', () => {
  it.each([
    [{ owner_first_name: '   ' }, 'Owner first name is required'],
    [{ owner_first_name: '!!!' }, 'Owner first name must contain letters'],
    [{ owner_last_name: 'x'.repeat(101) }, 'Owner last name must be 100 characters or fewer'],
    [{ business_name: '***' }, 'Business name must contain letters or numbers'],
    [{ business_name: 'b'.repeat(201) }, 'Business name must be 200 characters or fewer'],
    [{ owner_email: 'ada@example' }, 'Owner email is invalid'],
    [{ owner_email: `${'a'.repeat(250)}@x.co` }, 'Owner email must be 254 characters or fewer'],
  ])('refuses %o', async (raw, message) => {
    await expect(create(raw)).rejects.toThrow(message);
  });

  it('stores trimmed, single-spaced text and a lower-cased email; optional fields stay optional', async () => {
    const input = await create({ owner_first_name: '  Ada ', owner_last_name: 'Okafor  Bello', owner_email: ' ADA@Example.TEST ', business_name: "  Lolah's   Kitchen ", city: ' Lagos ', address: ' 1  Test Street ', state: '  ', postcode: '' });
    expect(input).toMatchObject({ owner_first_name: 'Ada', owner_last_name: 'Okafor Bello', owner_email: 'ada@example.test', business_name: "Lolah's Kitchen", city: 'Lagos', address: '1 Test Street' });
    expect(input.state).toBeUndefined();
    expect(input.postcode).toBeUndefined();
    expect(input.owner_phone).toBeUndefined();
  });
});

describe('GET /api/admin/onboarding?whatsapp_name= (the form\'s availability check)', () => {
  const get = (name: string) => GET(new NextRequest(`https://waaiio.test/api/admin/onboarding?whatsapp_name=${encodeURIComponent(name)}`, { headers: { authorization: 'Bearer t' } }));

  it('needs a platform admin', async () => {
    m.admin.mockResolvedValueOnce(null);
    expect((await get('LOLAH')).status).toBe(403);
    // Same role as create: a platform admin with the admin role, not a weaker one.
    expect(m.admin).toHaveBeenCalledWith(expect.anything(), { requiredRole: 'admin' });
  });

  it('normalises the name and says when it is free', async () => {
    m.admin.mockResolvedValue({ userId: 'admin-1' });
    m.service.mockReturnValue(service());
    const response = await get('lolah kitchen!');
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ whatsapp_name: 'LOLAH-KITCHEN', available: true });
  });

  it('says when it is taken, with the create route\'s message', async () => {
    m.admin.mockResolvedValue({ userId: 'admin-1' });
    m.service.mockReturnValue(service({ taken: true }));
    expect(await (await get('LOLAH')).json()).toEqual({ whatsapp_name: 'LOLAH', available: false, error: 'Bot code is already taken. Please choose a different one.' });
  });

  it('reports a retired name as unavailable', async () => {
    m.admin.mockResolvedValue({ userId: 'admin-1' });
    m.service.mockReturnValue(service({ retired: true }));
    const response = await get('LOLAH');
    expect(response.status).toBe(200);
    expect(await response.json()).toMatchObject({ whatsapp_name: 'LOLAH', available: false });
  });

  it('reports a retirement lookup failure as unavailable to check', async () => {
    m.admin.mockResolvedValue({ userId: 'admin-1' });
    m.service.mockReturnValue(service({ retirementFail: true }));
    const response = await get('LOLAH');
    expect(response.status).toBe(503);
    expect((await response.json()).available).toBeUndefined();
  });

  it('refuses a name shorter than 2 letters or numbers', async () => {
    m.admin.mockResolvedValue({ userId: 'admin-1' });
    m.service.mockReturnValue(service());
    const response = await get('!');
    expect(response.status).toBe(400);
    expect(await response.json()).toEqual({ error: 'WhatsApp Name must be at least 2 letters or numbers' });
  });

  it('reports a failed lookup as unavailable to check, not as free', async () => {
    m.admin.mockResolvedValue({ userId: 'admin-1' });
    m.service.mockReturnValue(service({ fail: true }));
    const response = await get('LOLAH');
    expect(response.status).toBe(503);
    expect((await response.json()).available).toBeUndefined();
  });
});
