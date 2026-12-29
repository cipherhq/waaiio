// @vitest-environment jsdom
/**
 * Billing "Current Plan" card and usage cards (2026-12-29), rendered:
 * - Platform Fee is the live fee for the shop's plan and country from /api/public/pricing, not the
 *   PRICING_TIERS constant (a Pro shop on staging showed 1.5% while the live Pro fee is 0).
 * - The Conversations "x / limit" card is hidden by SHOW_CONVERSATION_USAGE (Owner: hide it, may reuse
 *   later); Broadcasts and AI Sessions still show. WhatsApp usage hides the same cap.
 * Synthetic amounts only.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { cleanup, render, screen, waitFor } from '@testing-library/react';

const H = vi.hoisted(() => ({
  tier: 'growth',
  pricingUrls: [] as string[],
  business: { id: 'biz', country_code: 'NG', timezone: 'Africa/Lagos', subscription_tier: 'growth', feature_trial_ends_at: null,
    capabilities: ['payment'], selectedCapabilities: ['payment'], recurring_enabled: false, metadata: {}, slug: 'test' } as Record<string, unknown>,
}));
vi.mock('@/components/dashboard/DashboardProvider', () => ({ useDashboard: () => ({ isImpersonating: false }), useBusiness: () => H.business, useCapabilities: () => ({ capabilities: H.business.capabilities }) }));
vi.mock('@/components/dashboard/PageHelp', () => ({ PageHelp: () => null }));
vi.mock('@/components/dashboard/CsvExportButton', () => ({ CsvExportButton: () => null }));
vi.mock('next/navigation', () => ({ useSearchParams: () => new URLSearchParams(''), useRouter: () => ({ replace: vi.fn(), refresh: vi.fn() }) }));
vi.mock('@/lib/supabase/client', () => ({ createClient: () => ({ from: (table: string) => {
  const rows: unknown = table === 'conversation_usage'
    ? { conversation_count: 7, own_number_conversation_count: 0, inbound_count: 1, outbound_count: 1, template_count: 0 }
    : undefined;
  const result = { data: [], error: null, count: 0 };
  const q: any = { then: (ok: (v: unknown) => unknown) => Promise.resolve(result).then(ok),
    maybeSingle: async () => ({ data: rows ?? null, error: null }), single: async () => ({ data: null, error: null }) };
  for (const m of ['select', 'eq', 'neq', 'is', 'not', 'in', 'gt', 'gte', 'lte', 'order', 'limit']) q[m] = () => q;
  return q;
} }) }));

import Billing from '@/app/dashboard/billing/page';
import WhatsAppUsagePage from '@/app/dashboard/whatsapp-usage/page';
import { PRICING_TIERS, SHOW_CONVERSATION_USAGE, CONVERSATION_LIMITS } from '@/lib/constants';

const LIVE = {
  free: { price: 0, feeFlat: 0, feePercentage: 4.5 },
  growth: { price: 111, feeFlat: 0, feePercentage: 0 },
  business: { price: 222, feeFlat: 0, feePercentage: 0 },
};
const text = () => (document.body.textContent || '').replace(/\s+/g, ' ');
const feeCell = () => screen.getByText('Platform Fee').parentElement as HTMLElement;

beforeEach(() => {
  H.pricingUrls = [];
  H.business = { ...H.business, subscription_tier: 'growth' };
  vi.stubGlobal('fetch', vi.fn(async (url: string) => {
    const u = String(url);
    if (u.startsWith('/api/public/pricing')) {
      H.pricingUrls.push(u);
      return new Response(JSON.stringify({ country: { code: 'NG', currencyCode: 'NGN', pricing: LIVE } }));
    }
    if (u.startsWith('/api/own-number/in-use')) return new Response(JSON.stringify({ in_use: false }));
    return new Response(JSON.stringify({ purchases: [], packages: [] }));
  }));
});
afterEach(() => { cleanup(); vi.unstubAllGlobals(); });

describe('Billing Current Plan card: live Platform Fee', () => {
  it('a Pro shop sees the live Pro fee (0 → "No Waaiio transaction fee"), not the constant', async () => {
    render(<Billing />);
    await waitFor(() => expect(feeCell().textContent).toContain('No Waaiio transaction fee'));
    expect(H.pricingUrls).toEqual(['/api/public/pricing?country=NG']);
    expect(feeCell().textContent).not.toContain('%');
  });

  it('a Starter shop sees the live country Starter rate', async () => {
    H.business = { ...H.business, subscription_tier: 'free' };
    render(<Billing />);
    await waitFor(() => expect(feeCell().textContent).toContain('4.5% Waaiio fee per transaction'));
    expect(feeCell().textContent).not.toContain(`${PRICING_TIERS.free.feePercentage}%`);
  });

  it('shows no fee figure when live pricing cannot be read', async () => {
    vi.stubGlobal('fetch', vi.fn(async (url: string) => (String(url).startsWith('/api/public/pricing')
      ? new Response('{}', { status: 503 })
      : new Response(JSON.stringify({ purchases: [], packages: [], in_use: false })))));
    render(<Billing />);
    await waitFor(() => expect(screen.getByText('Platform Fee')).toBeTruthy());
    await waitFor(() => expect(feeCell().textContent).toBe('Platform Fee—'));
  });
});

describe('Conversations cap hidden for shops (SHOW_CONVERSATION_USAGE)', () => {
  it('the switch is off and the cap itself is unchanged', () => {
    expect(SHOW_CONVERSATION_USAGE).toBe(false);
    expect(CONVERSATION_LIMITS.free).toBeGreaterThan(0);
  });

  it('Billing: no Conversations card; Broadcasts and AI Sessions still show, in a two-column grid', async () => {
    render(<Billing />);
    expect(await screen.findByText('Broadcasts')).toBeTruthy();
    expect(screen.getByText('AI Sessions')).toBeTruthy();
    expect(screen.queryByText('Conversations')).toBeNull();
    expect(screen.queryByText('WhatsApp conversations this month')).toBeNull();
    const grid = screen.getByText('Broadcasts').closest('div.grid') as HTMLElement;
    expect(grid.className).toContain('sm:grid-cols-2');
    expect(grid.className).not.toContain('sm:grid-cols-3');
  });

  it('WhatsApp usage: no "x / limit" conversation card; Broadcasts still shows', async () => {
    render(<WhatsAppUsagePage />);
    expect(await screen.findByText('Broadcasts This Month')).toBeTruthy();
    expect(screen.queryByText('Conversations This Month')).toBeNull();
    expect(text()).not.toMatch(/\d+ \/ [\d,]+(?!\d)/);
  });
});
