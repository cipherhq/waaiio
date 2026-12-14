/**
 * #1358 — WhatsApp broadcast estimate route (contract acceptance item 2).
 * Tests the real POST handler with a mocked Supabase: auth, capability guard,
 * the business-country estimate + per-currency balance, and 500 on a balance
 * read failure. Reserves/charges nothing.
 */
import { describe, it, expect, vi, beforeEach } from 'vitest';
import { NextRequest } from 'next/server';

const mockGetUser = vi.fn();
const mockServiceFrom = vi.fn();
const mockRequireCapability = vi.fn();

vi.mock('@/lib/supabase/server', () => ({
  createClient: () => Promise.resolve({ auth: { getUser: mockGetUser } }),
}));
vi.mock('@/lib/supabase/service', () => ({
  createServiceClient: () => ({ from: mockServiceFrom }),
}));
vi.mock('@/lib/capabilities/api-guard', () => ({
  requireCapability: (...args: unknown[]) => mockRequireCapability(...args),
}));
vi.mock('@/lib/logger', () => ({
  logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn() },
}));

import { POST } from '@/app/api/broadcasts/whatsapp-estimate/route';

// A chain that resolves (via await / .maybeSingle) to a fixed result.
function result(finalResult: { data: unknown; error: unknown }) {
  const chain: Record<string, unknown> = {};
  chain.select = () => chain;
  chain.eq = () => chain;
  chain.lte = () => chain;
  chain.order = () => chain;
  chain.limit = () => chain;
  chain.maybeSingle = () => Promise.resolve(finalResult);
  chain.then = (resolve: (v: unknown) => void) => resolve(finalResult);
  return chain;
}

const PRICING = { messaging_pricing: { NGN: { rates: { NG: { marketing: 5000, utility: 2000 } } } }, messaging_financial_gate: true };

function wireTables(opts: { allowancesError?: boolean; country?: string | null } = {}) {
  mockServiceFrom.mockImplementation((table: string) => {
    if (table === 'platform_config_versions') return result({ data: { config_snapshot: PRICING }, error: null });
    if (table === 'businesses') return result({ data: { country_code: opts.country ?? 'NG' }, error: null });
    if (table === 'messaging_allowances') {
      return opts.allowancesError
        ? result({ data: null, error: { message: 'read failed' } })
        : result({ data: [{ id: 'a1', type: 'topup', amount_minor: 20000, currency_code: 'NGN', remaining_minor: 20000, source_ref: 'x', expires_at: null, created_at: '2026-01-01' }], error: null });
    }
    return result({ data: null, error: null });
  });
}

function req(body: unknown) {
  return new NextRequest(new URL('http://localhost:3000/api/broadcasts/whatsapp-estimate'), {
    method: 'POST', body: body === undefined ? undefined : JSON.stringify(body),
  });
}

describe('POST /api/broadcasts/whatsapp-estimate', () => {
  beforeEach(() => {
    mockGetUser.mockResolvedValue({ data: { user: { id: 'user-1' } } });
    mockRequireCapability.mockResolvedValue({ allowed: true });
    wireTables();
  });

  it('401 when not signed in', async () => {
    mockGetUser.mockResolvedValueOnce({ data: { user: null } });
    const res = await POST(req({ business_id: 'b1', phones: ['2348031234567'] }));
    expect(res.status).toBe(401);
  });

  it('400 when business_id is missing', async () => {
    const res = await POST(req({ phones: ['2348031234567'] }));
    expect(res.status).toBe(400);
  });

  it('returns the capability denial when the guard refuses', async () => {
    mockRequireCapability.mockResolvedValueOnce({ allowed: false, status: 403, denial: { message: 'Upgrade needed' } });
    const res = await POST(req({ business_id: 'b1', phones: ['2348031234567'] }));
    expect(res.status).toBe(403);
    expect(await res.json()).toEqual({ message: 'Upgrade needed' });
  });

  it('returns the business-country estimate and per-currency balance', async () => {
    const res = await POST(req({ business_id: 'b1', phones: ['2348031234567', '2348030000000'], category: 'marketing' }));
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({
      estimate: { currency: 'NGN', perMessageMinor: 5000, recipients: 2, totalMinor: 10000 },
      balances: [{ currency: 'NGN', availableMinor: 20000 }],
      recipients: 2,
      gateOn: true,
    });
  });

  it('prices cross-border recipients at the business-country rate (NG business → UK/US → NGN)', async () => {
    // Recipient countries are irrelevant: M461 charges the business rate in the business currency.
    const res = await POST(req({ business_id: 'b1', phones: ['447911123456', '12125550000'], category: 'marketing' }));
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.estimate).toEqual({ currency: 'NGN', perMessageMinor: 5000, recipients: 2, totalMinor: 10000 });
  });

  it('floors a negative balance at zero (never shows it as credit)', async () => {
    mockServiceFrom.mockImplementation((table: string) => {
      if (table === 'platform_config_versions') return result({ data: { config_snapshot: PRICING }, error: null });
      if (table === 'businesses') return result({ data: { country_code: 'NG' }, error: null });
      return result({ data: [{ id: 'a1', type: 'topup', amount_minor: 0, currency_code: 'NGN', remaining_minor: -500, source_ref: 'x', expires_at: null, created_at: '2026-01-01' }], error: null });
    });
    const res = await POST(req({ business_id: 'b1', phones: ['2348031234567'] }));
    const body = await res.json();
    expect(body.balances).toEqual([{ currency: 'NGN', availableMinor: 0 }]);
  });

  it('500 when the balance read fails (never shows zero)', async () => {
    wireTables({ allowancesError: true });
    const res = await POST(req({ business_id: 'b1', phones: ['2348031234567'] }));
    expect(res.status).toBe(500);
  });
});
