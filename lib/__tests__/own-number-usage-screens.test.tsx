// @vitest-environment jsdom
/**
 * Own-number S4 part C (contract C4; Owner-approved rows C34, C36, C37): Billing and WhatsApp usage,
 * rendered. An own-number shop sees its counts and "No monthly conversation limit on your own number.";
 * the limit, the bar and the "approaching" line are hidden. A shared shop sees the limit as today, on
 * the count the limit check uses (total minus own). A failed own-number read shows the shared view.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { cleanup, render, screen, waitFor } from '@testing-library/react';

const H = vi.hoisted(() => ({
  inUse: false as boolean | 'down' | 'error',
  rows: {} as Record<string, unknown>,
  business: { id: 'biz', country_code: 'NG', timezone: 'Africa/Lagos', subscription_tier: 'free', feature_trial_ends_at: null,
    capabilities: ['payment'], selectedCapabilities: ['payment'], recurring_enabled: false, metadata: {}, slug: 'test' },
}));
vi.mock('@/components/dashboard/DashboardProvider', () => ({ useDashboard: () => ({ isImpersonating: false }), useBusiness: () => H.business, useCapabilities: () => ({ capabilities: H.business.capabilities }) }));
vi.mock('@/components/dashboard/PageHelp', () => ({ PageHelp: () => null }));
// The conversation cards are hidden for shops by SHOW_CONVERSATION_USAGE (Owner, 2026-12-29). These tests
// keep covering the cards as they show when it is switched back on; the hidden state is tested in
// price-display-live-pricing.test.tsx.
vi.mock('@/lib/constants', async () => ({ ...(await vi.importActual<object>('@/lib/constants')), SHOW_CONVERSATION_USAGE: true }));
vi.mock('@/components/dashboard/CsvExportButton', () => ({ CsvExportButton: () => null }));
vi.mock('next/navigation', () => ({ useSearchParams: () => new URLSearchParams(''), useRouter: () => ({ replace: vi.fn(), refresh: vi.fn() }) }));
vi.mock('@/lib/supabase/client', () => ({ createClient: () => ({ from: (table: string) => {
  const rows = H.rows[table];
  const result = { data: Array.isArray(rows) ? rows : [], error: null, count: 0 };
  const q: any = { then: (ok: (v: unknown) => unknown) => Promise.resolve(result).then(ok),
    maybeSingle: async () => ({ data: Array.isArray(rows) ? null : rows ?? null, error: null }), single: async () => ({ data: null, error: null }) };
  for (const m of ['select', 'eq', 'neq', 'is', 'not', 'in', 'gt', 'gte', 'lte', 'order', 'limit']) q[m] = () => q;
  return q;
} }) }));

import Billing from '@/app/dashboard/billing/page';
import WhatsAppUsagePage from '@/app/dashboard/whatsapp-usage/page';

const LINE = 'No monthly conversation limit on your own number.';
const text = () => (document.body.textContent || '').replace(/\s+/g, ' ');

beforeEach(() => {
  H.inUse = false;
  H.rows = {
    conversation_usage: { conversation_count: 260, own_number_conversation_count: 100, inbound_count: 1, outbound_count: 1, template_count: 0 },
    // Credit used up, so the "exhausted" notice shows.
    messaging_allowances: [{ id: 'a1', type: 'purchased', amount_minor: 100000, currency_code: 'NGN', remaining_minor: 0, source_ref: 'x', expires_at: null, created_at: '2026-12-01T00:00:00Z' }],
  };
  vi.stubGlobal('fetch', vi.fn(async (url: string) => {
    if (String(url).startsWith('/api/own-number/in-use')) {
      if (H.inUse === 'down') throw new Error('network');
      if (H.inUse === 'error') return new Response('{}', { status: 503 });
      return new Response(JSON.stringify({ in_use: H.inUse }));
    }
    return new Response(JSON.stringify({ purchases: [], packages: [] }));
  }));
});
afterEach(() => { cleanup(); vi.unstubAllGlobals(); });

describe('Billing (C37, C34, C36)', () => {
  it('own-number shop: all conversations counted, no limit, credit words for an own number', async () => {
    H.inUse = true;
    render(<Billing />);
    await waitFor(() => expect(screen.getByText(LINE)).toBeTruthy());
    expect(text()).toContain('Conversations260');
    expect(text()).not.toMatch(/260 \/ 200|160 \/ 200/);
    expect(screen.getByText('Messaging credit')).toBeTruthy();
    expect(screen.getByText("Used for SMS and for messages sent from Waaiio's number. Meta bills you for messages on your own number.")).toBeTruthy();
    expect(screen.queryByText('WhatsApp Messaging')).toBeNull();
    expect(text()).toContain("Top up to ensure continued service. Replies on your own number aren't affected.");
  });

  it('shared shop: limit as today on total minus own (260 - 100 = 160 of 200), today\'s credit words', async () => {
    render(<Billing />);
    await waitFor(() => expect(text()).toContain('160 / 200'));
    expect(screen.queryByText(LINE)).toBeNull();
    expect(screen.getByText('WhatsApp Messaging')).toBeTruthy();
    expect(text()).not.toContain("Replies on your own number aren't affected.");
  });

  it.each(['down', 'error'] as const)('own-number read %s: the shared view', async inUse => {
    H.inUse = inUse;
    render(<Billing />);
    await waitFor(() => expect(text()).toContain('160 / 200'));
    expect(screen.queryByText(LINE)).toBeNull();
  });
});

describe('WhatsApp usage (C37)', () => {
  it('own-number shop: the count and the line; no limit, no bar, no "approaching" line', async () => {
    H.inUse = true;
    const { container } = render(<WhatsAppUsagePage />);
    await waitFor(() => expect(screen.getByText(LINE)).toBeTruthy());
    expect(text()).not.toContain('approaching your conversation limit');
    expect(text()).not.toContain('WhatsApp conversations included in your plan');
    expect(text()).not.toMatch(/\d+ \/ (200|Unlimited)/);
    const card = screen.getByText(LINE).closest('div.rounded-xl') as HTMLElement;
    expect(card.textContent).toContain('260');
    expect(card.querySelector('.h-3')).toBeNull();
    expect(container).toBeTruthy();
  });

  it('shared shop: limit, bar and "approaching" line on total minus own', async () => {
    render(<WhatsAppUsagePage />);
    await waitFor(() => expect(text()).toContain('160 / 200'));
    expect(text()).toContain('approaching your conversation limit');
    expect(screen.queryByText(LINE)).toBeNull();
  });

  it('own-number read fails: the shared view', async () => {
    H.inUse = 'down';
    render(<WhatsAppUsagePage />);
    await waitFor(() => expect(text()).toContain('160 / 200'));
    expect(screen.queryByText(LINE)).toBeNull();
  });
});
