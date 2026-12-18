/**
 * New businesses get their time zone from the country (Owner decision 2026-12-17).
 * Bug: Admin "Onboard Customer" (and Get Started) created every business with the
 * column default Africa/Lagos, so UK booking times were an hour off in winter.
 *
 * NG/GH/GB are set automatically; the US and Canada need one of their listed zones.
 * Runs the real admin create route, admin-assisted validation and the shared
 * provisionPendingBusiness (also used by Get Started) against an in-memory client.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { NextRequest } from 'next/server';

const m = vi.hoisted(() => ({
  admin: vi.fn(), service: vi.fn(), sendEmail: vi.fn(), allocate: vi.fn(), audit: vi.fn(),
}));
vi.mock('@/lib/admin-auth', () => ({ requirePlatformAdmin: m.admin }));
vi.mock('@/lib/supabase/service', () => ({ createServiceClient: m.service }));
vi.mock('@/lib/rate-limit', () => ({ rateLimitResponseAsync: async () => null, getRateLimitKey: () => 'fixture' }));
vi.mock('@/lib/email/client', () => ({ sendEmail: m.sendEmail }));
vi.mock('@/lib/admin-audit', () => ({ logAdminAudit: m.audit }));
vi.mock('@/lib/onboarding/auth-user', () => ({ authUserExists: async () => false }));
vi.mock('@/lib/onboarding/validation', () => ({ validateBusinessAuthorityInputs: async () => ({}) }));
vi.mock('@/lib/onboarding/finalize', () => ({ finalizeOnboarding: vi.fn(async () => undefined) }));
vi.mock('@/lib/payments/gateway-resolver', () => ({ resolveCountryGateway: async () => ({ gateway: 'stripe' }) }));
vi.mock('@/lib/onboarding/whatsapp-readiness', async importOriginal => ({
  ...(await importOriginal<typeof import('@/lib/onboarding/whatsapp-readiness')>()),
  allocateSharedChannelForNewBusiness: m.allocate,
}));

import { POST as createOnboarding } from '@/app/api/admin/onboarding/route';
import { OnboardingProvisionError, provisionPendingBusiness } from '@/lib/onboarding/provision-business';
import { resolveBusinessTimezone, timezoneChoicesFor, TIMEZONE_INVALID, TIMEZONE_REQUIRED } from '@/shared/business-timezones';
import { timezoneFitsCountry } from '@/lib/bot/flows/shared/table-same-day';

const PHONES: Record<string, { dialing_code: string; phone: string }> = {
  NG: { dialing_code: '+234', phone: '+2348012345678' },
  GB: { dialing_code: '+44', phone: '+447700900123' },
  US: { dialing_code: '+1', phone: '+12025550123' },
  CA: { dialing_code: '+1', phone: '+14165550123' },
};

const inputFor = (country: string, extra: Record<string, unknown> = {}) => ({
  request_key: '9f96271c-6715-4e20-ab96-fce6409ed4cd', owner_first_name: 'Ada', owner_last_name: 'Lovelace',
  owner_email: 'ada@example.test', business_name: 'Bliss Test', country, category: 'beauty', city: 'Manchester',
  address: '1 Test Street', business_phone: PHONES[country].phone, bot_code: 'BLISSTEST', intended_plan: 'free',
  capabilities: ['appointment'], whatsapp_method: 'shared', ...extra,
});

function chain(result: { data?: unknown; error?: unknown }) {
  const q: Record<string, unknown> = {};
  for (const method of ['select', 'eq', 'in', 'not', 'order', 'update', 'delete']) q[method] = vi.fn(() => q);
  q.maybeSingle = vi.fn(async () => result);
  q.single = vi.fn(async () => result);
  q.then = (resolve: (value: unknown) => unknown) => Promise.resolve(result).then(resolve);
  return q;
}

function fakeService(country: string) {
  const businessInserts: Array<Record<string, unknown>> = [];
  const service = {
    auth: { admin: {
      generateLink: vi.fn(async () => ({ data: { user: { id: 'owner-1' }, properties: { hashed_token: 'hash-test-1' } }, error: null })),
      deleteUser: vi.fn(async () => ({ error: null })),
    } },
    rpc: vi.fn(),
    from: vi.fn((table: string) => {
      if (table === 'admin_onboarding_invites') return {
        select: vi.fn(() => chain({ data: null, error: null })),
        insert: vi.fn(() => ({ select: () => ({ single: async () => ({ data: { id: 'onboarding-1', status: 'provisioning' }, error: null }) }) })),
        update: vi.fn(() => chain({ data: null, error: null })),
      };
      if (table === 'retired_bot_codes') return { select: vi.fn(() => chain({ data: null, error: null })) };
      if (table === 'businesses') return {
        select: vi.fn(() => chain({ data: null, error: null })),
        insert: vi.fn((row: Record<string, unknown>) => { businessInserts.push(row); return { select: () => ({ single: async () => ({ data: { id: 'business-1', bot_code: 'BLISSTEST', slug: 'bliss-test' }, error: null }) }) }; }),
        delete: vi.fn(() => chain({ data: null, error: null })),
      };
      if (table === 'countries') return { select: vi.fn(() => chain({ data: { dialing_code: PHONES[country].dialing_code, phone_digits: 10 }, error: null })) };
      if (table === 'category_templates') return { select: vi.fn(() => chain({ data: null, error: null })) };
      if (table === 'whatsapp_config') return { insert: vi.fn(async () => ({ error: null })) };
      if (table === 'business_capabilities') return {
        upsert: vi.fn(async () => ({ error: null })),
        update: vi.fn(() => chain({ data: null, error: null })),
      };
      throw new Error(`unexpected table ${table}`);
    }),
  };
  return { service, businessInserts };
}

const createRequest = (body: unknown) => new NextRequest('http://localhost/api/admin/onboarding', {
  method: 'POST', headers: { Authorization: 'Bearer admin', 'Content-Type': 'application/json' }, body: JSON.stringify(body),
});

beforeEach(() => {
  vi.clearAllMocks();
  vi.stubEnv('ENABLE_CHANNEL_ALLOCATION_OPERATIONS', 'true');
  vi.stubEnv('NEXT_PUBLIC_APP_URL', 'https://app.test');
  m.admin.mockResolvedValue({ userId: 'admin-1', role: 'admin' });
  m.sendEmail.mockResolvedValue({ success: true });
  m.audit.mockResolvedValue({ error: null });
  m.allocate.mockResolvedValue({ data: { allocated: true, channel_id: 'shared-1' }, error: null });
});
afterEach(() => vi.unstubAllEnvs());

describe('Admin Onboard Customer stores the country time zone', () => {
  it('a GB onboarding creates the business with Europe/London (BLISSLASER regression)', async () => {
    const { service, businessInserts } = fakeService('GB');
    m.service.mockReturnValue(service);
    const response = await createOnboarding(createRequest(inputFor('GB')));
    expect(response.status).toBe(201);
    expect(businessInserts).toHaveLength(1);
    expect(businessInserts[0]).toMatchObject({ country_code: 'GB', timezone: 'Europe/London' });
  });

  it('a GB onboarding ignores a sent zone that is not London', async () => {
    const { service, businessInserts } = fakeService('GB');
    m.service.mockReturnValue(service);
    expect((await createOnboarding(createRequest(inputFor('GB', { timezone: 'Africa/Lagos' })))).status).toBe(201);
    expect(businessInserts[0].timezone).toBe('Europe/London');
  });

  it('an NG onboarding stores Africa/Lagos', async () => {
    const { service, businessInserts } = fakeService('NG');
    m.service.mockReturnValue(service);
    expect((await createOnboarding(createRequest(inputFor('NG')))).status).toBe(201);
    expect(businessInserts[0]).toMatchObject({ country_code: 'NG', timezone: 'Africa/Lagos' });
  });

  it.each([['US', 'America/Los_Angeles'], ['CA', 'America/Vancouver']])('a %s onboarding stores the chosen zone %s', async (country, timezone) => {
    const { service, businessInserts } = fakeService(country);
    m.service.mockReturnValue(service);
    expect((await createOnboarding(createRequest(inputFor(country, { timezone })))).status).toBe(201);
    expect(businessInserts[0]).toMatchObject({ country_code: country, timezone });
  });

  it.each([
    ['US', undefined, TIMEZONE_REQUIRED],
    ['US', 'Europe/London', TIMEZONE_INVALID],
    ['CA', 'America/Chicago', TIMEZONE_INVALID],
  ])('%s with zone %s is refused before any invite user or business is created', async (country, timezone, error) => {
    const { service, businessInserts } = fakeService(country);
    m.service.mockReturnValue(service);
    const response = await createOnboarding(createRequest(inputFor(country, timezone ? { timezone } : {})));
    expect(response.status).toBe(400);
    expect((await response.json()).error).toBe(error);
    expect(service.auth.admin.generateLink).not.toHaveBeenCalled();
    expect(businessInserts).toHaveLength(0);
  });
});

describe('provisionPendingBusiness (shared with Get Started)', () => {
  const base = { ownerId: 'owner-1', name: 'Bliss Test', city: 'Manchester', address: '', phone: '+447700900123', category: 'beauty' };

  it('GB gets Europe/London', async () => {
    const { service, businessInserts } = fakeService('GB');
    await provisionPendingBusiness(service as never, { ...base, countryCode: 'GB' });
    expect(businessInserts[0]).toMatchObject({ timezone: 'Europe/London' });
  });

  it('US without a zone throws a 400 before inserting', async () => {
    const { service, businessInserts } = fakeService('US');
    const error = await provisionPendingBusiness(service as never, { ...base, countryCode: 'US' }).catch(e => e);
    expect(error).toBeInstanceOf(OnboardingProvisionError);
    expect(error).toMatchObject({ status: 400, message: TIMEZONE_REQUIRED });
    expect(businessInserts).toHaveLength(0);
  });
});

describe('time zone lists', () => {
  it('every US/CA choice is accepted by the read-side country check', () => {
    for (const country of ['US', 'CA']) {
      expect(timezoneChoicesFor(country).length).toBeGreaterThan(1);
      for (const choice of timezoneChoicesFor(country)) {
        expect(timezoneFitsCountry(choice.value, country)).toBe(true);
        expect(resolveBusinessTimezone(country, choice.value)).toBe(choice.value);
      }
    }
  });

  it('one-zone countries need no choice; unknown countries keep the column default', () => {
    expect(timezoneChoicesFor('GB')).toEqual([]);
    expect(resolveBusinessTimezone('gh', undefined)).toBe('Africa/Accra');
    expect(resolveBusinessTimezone('ZA', undefined)).toBeUndefined();
  });
});
