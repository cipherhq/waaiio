// @vitest-environment jsdom
/**
 * #1557 F7/F8: the Features → ordering section shows the storefront switch renamed "Web storefront"
 * (governing buy/book/reserve) and the storefront URL built from the canonical origin, with a copy
 * action. Only the ordering section is opened; a small supabase stub stands in for the client.
 */
import React from 'react';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('@/lib/supabase/client', () => ({
  createClient: () => ({
    from: () => {
      const chain: Record<string, any> = {};
      for (const k of ['select', 'eq', 'neq', 'order', 'limit', 'in']) chain[k] = () => chain;
      chain.maybeSingle = () => Promise.resolve({ data: null, error: null });
      chain.then = (r: (v: unknown) => unknown) => Promise.resolve({ data: [], error: null }).then(r);
      return chain;
    },
  }),
}));
vi.mock('@/hooks/useOwnNumberInUse', () => ({ useOwnNumberInUse: () => false }));
vi.mock('@/lib/business-metadata/save', () => ({ saveBusinessMetadata: vi.fn(async () => ({ error: null })) }));
vi.mock('@/components/dashboard/MerchantNotificationRecipients', () => ({ MerchantNotificationRecipients: () => null }));
vi.mock('@/components/dashboard/WhatsAppAlertsCard', () => ({ WhatsAppAlertsCard: () => null }));

import { FeaturesTab } from '@/app/dashboard/settings/tabs/FeaturesTab';

function renderTab() {
  const props = {
    business: { id: 'business-1', name: 'Citadel', slug: 'citadel', bot_code: 'CITADEL', status: 'active', subscription_tier: 'growth', category: 'retail', metadata: {} },
    capabilities: ['ordering'], country: 'NG', curr: 'NGN', saving: false, saved: false,
    setSaving: vi.fn(), setSaved: vi.fn(), openSections: ['ordering'], toggleSection: vi.fn(),
  } as unknown as React.ComponentProps<typeof FeaturesTab>;
  render(<FeaturesTab {...props} />);
}

beforeEach(() => { renderTab(); });
afterEach(() => { cleanup(); vi.restoreAllMocks(); });

describe('#1557 F8: switch renamed and re-described', () => {
  it('shows "Web storefront" (not the old "Web shop page") and a buy/book/reserve description', () => {
    expect(screen.getByText('Web storefront')).toBeTruthy();
    expect(screen.queryByText('Web shop page')).toBeNull();
    expect(screen.getByText(/buy, book and reserve/i)).toBeTruthy();
  });
});

describe('#1557 F7: storefront URL with copy, from the canonical origin', () => {
  it('shows the /s/<slug> URL (canonical origin, not hardcoded) and copies it', async () => {
    const link = screen.getByRole('link', { name: /\/s\/citadel$/ }) as HTMLAnchorElement;
    const href = link.getAttribute('href')!;
    expect(href.endsWith('/s/citadel')).toBe(true);
    expect(href.startsWith('http')).toBe(true);

    const writeText = vi.fn(async () => {});
    Object.assign(navigator, { clipboard: { writeText } });
    fireEvent.click(screen.getByRole('button', { name: 'Copy link' }));
    await waitFor(() => expect(writeText).toHaveBeenCalledWith(href));
    expect(screen.getByRole('button', { name: 'Copied' })).toBeTruthy();
  });
});
