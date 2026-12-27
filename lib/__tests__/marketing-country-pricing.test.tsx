// @vitest-environment jsdom
import React from 'react';
import { describe, it, expect, vi, afterEach } from 'vitest';
import { render, screen, fireEvent, cleanup, act } from '@testing-library/react';
// Asked separately (S4); this test scripts the pricing requests in order.
vi.mock('@/hooks/useOwnNumberOpen', () => ({ useOwnNumberOpen: () => false }));
vi.mock('@/lib/rider-dispatch/visibility', async (orig) => ({ ...(await orig<typeof import('@/lib/rider-dispatch/visibility')>()), useRiderDispatchOn: () => false }));
import PricingPage from '@/app/(marketing)/pricing/page';

const countries = [
  { code: 'NG', name: 'Nigeria', flag: 'NG', pricing: { free: {price:0,feePercentage:2.5,feeFlat:0}, growth:{price:49000,feePercentage:1.5,feeFlat:0}, business:{price:99000,feePercentage:1,feeFlat:0} } },
  { code: 'US', name: 'United States', flag: 'US', pricing: { free: {price:0,feePercentage:2.5,feeFlat:0}, growth:{price:49,feePercentage:8,feeFlat:0}, business:{price:89.99,feePercentage:1,feeFlat:0} } },
];
const response = (index: number) => ({ ok: true, json: async () => ({trialDays:14,annualDiscountPercentage:0,tierFees:{free:{feePercentage:2.5},growth:{feePercentage:1.5},business:{feePercentage:1}},categoryFees:{},byoFeePolicy:'',country:countries[index],countries}) });
afterEach(() => { cleanup(); vi.unstubAllGlobals(); });
describe('public country pricing', () => {
  it('hides old-country prices while the selected country loads, then uses its values', async () => {
    vi.stubGlobal('IntersectionObserver', class { observe() {} unobserve() {} disconnect() {} });
    let finish!: (value: unknown) => void;
    vi.stubGlobal('fetch', vi.fn().mockResolvedValueOnce(response(0)).mockImplementationOnce(() => new Promise(resolve => { finish=resolve; })));
    render(<PricingPage />);
    await screen.findByText('₦49,000');
    fireEvent.click(screen.getByRole('button', {name:/US\s*United States/}));
    expect(screen.queryByText('$49,000')).toBeNull();
    expect(screen.getByText('Loading pricing...')).toBeTruthy();
    await act(async () => { finish(response(1)); });
    await screen.findByText('$49');
    expect(screen.queryByText('₦49,000')).toBeNull();
    expect(screen.queryByText('8%')).toBeNull();
    expect(screen.getAllByText('1.5%').length).toBeGreaterThan(0);
  });

  // F18/S12 slice 7: when the server enables more than monthly, the page shows a cadence chooser with the
  // per-cadence saving and renewal, and never a "coming soon" teaser (Q2=A). Synthetic amounts only.
  it('shows cadence options with saving + renewal when enabled, and never a coming-soon teaser', async () => {
    vi.stubGlobal('IntersectionObserver', class { observe() {} unobserve() {} disconnect() {} });
    const ngWithBilling = {
      ...countries[0],
      billing: {
        enabledIntervals: ['month', 'quarter', 'year'],
        tiers: {
          growth: { quarter: { amountMajor: 139650, savingPct: 5 }, year: { amountMajor: 529200, savingPct: 10 } },
          business: { quarter: { amountMajor: 282150, savingPct: 5 }, year: { amountMajor: 1069200, savingPct: 10 } },
        },
      },
    };
    const resp = { ok: true, json: async () => ({ trialDays: 14, annualDiscountPercentage: 10, tierFees: { free: { feePercentage: 2.5 }, growth: { feePercentage: 1.5 }, business: { feePercentage: 1 } }, categoryFees: {}, byoFeePolicy: '', country: ngWithBilling, countries }) };
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue(resp));
    render(<PricingPage />);
    await screen.findByRole('button', { name: 'Pay quarterly' });
    // Q2=A: no "coming soon" teaser anywhere
    expect(screen.queryByText(/coming soon/i)).toBeNull();
    // default view is monthly — no saving line yet
    expect(screen.queryByText(/You save/)).toBeNull();
    // choose quarterly → saving + renewal appear (display only; amount equals what checkout would charge)
    fireEvent.click(screen.getByRole('button', { name: 'Pay quarterly' }));
    expect(screen.getAllByText('You save 5%').length).toBeGreaterThan(0);
    expect(screen.getAllByText(/^Renews /).length).toBeGreaterThan(0);
  });
});
