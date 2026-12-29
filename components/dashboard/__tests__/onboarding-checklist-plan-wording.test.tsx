// @vitest-environment jsdom
/**
 * "Choose your plan" checklist wording (Owner option A, 2026-12-13).
 * Rendered: the real OnboardingChecklist. Only fetch, the Supabase client, routing and the
 * dashboard context are doubles. The trial end date is each shop's own feature_trial_ends_at.
 */
import React from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { cleanup, render, screen } from '@testing-library/react';

const h = vi.hoisted(() => ({ business: {} as Record<string, unknown> }));
vi.mock('@/components/dashboard/DashboardProvider', () => ({
  useBusiness: () => h.business,
  useCapabilities: () => ({ hasCapability: () => false }),
}));
vi.mock('next/navigation', () => ({ useRouter: () => ({ refresh: vi.fn() }) }));
vi.mock('next/link', () => ({ default: ({ children, ...props }: React.AnchorHTMLAttributes<HTMLAnchorElement>) => <a {...props}>{children}</a> }));
vi.mock('@/lib/supabase/client', () => ({
  createClient: () => ({
    from: () => {
      const q: any = {};
      for (const m of ['select', 'eq', 'is', 'gt']) q[m] = () => q;
      q.then = (r: (v: unknown) => unknown) => r({ count: 0, error: null });
      q.maybeSingle = async () => ({ data: null, error: null });
      return q;
    },
  }),
}));
import { OnboardingChecklist, planItemDescription } from '@/components/dashboard/OnboardingChecklist';

// Midday UTC so the shown date is the same in every test-runner time zone.
const NOW = new Date('2026-12-13T12:00:00Z');
const STARTER = 'up to 100 bookings, 50 orders and 20 invoices a month, your WhatsApp bot and your dashboard';
const FEE = "Waaiio's fee on Starter is 3% of each paid sale.";

beforeEach(() => {
  vi.useFakeTimers({ toFake: ['Date'] });
  vi.setSystemTime(NOW);
  // The Starter fee comes from the live pricing (price display fix, 2026-12-29); 3% here, the current Starter rate.
  vi.stubGlobal('fetch', vi.fn(async (input: unknown) => (String(input).startsWith('/api/public/pricing')
    ? { ok: true, json: async () => ({ country: { currencyCode: 'NGN', pricing: {
      free: { price: 0, feeFlat: 0, feePercentage: 3 }, growth: { price: 1, feeFlat: 0, feePercentage: 0 }, business: { price: 2, feeFlat: 0, feePercentage: 0 } } } }) }
    : { ok: true, json: async () => ({ phone_verified: false }) })));
});
afterEach(() => { cleanup(); vi.useRealTimers(); vi.unstubAllGlobals(); });

const renderFor = (business: Record<string, unknown>) => {
  h.business = { id: 'biz', bot_code: 'MAMA', address: '', metadata: {}, ...business };
  render(<OnboardingChecklist />);
};

describe('"Choose your plan" checklist item wording', () => {
  it('during the trial: stay on Starter is fine, the shop\'s own end date and days left, what Starter gives, the fee', async () => {
    renderFor({ subscription_tier: 'free', feature_trial_ends_at: '2026-12-27T12:00:00Z' });
    expect(await screen.findByText(
      `It's fine to stay on the free Starter plan. Until 27 Dec 2026 (14 days left) you also get Pro and Premium features. After that, Starter still gives you ${STARTER}. ${FEE}`,
    )).toBeTruthy();
    // "See plans" opens the same page as before; Skip is unchanged.
    expect(screen.getByRole('link', { name: 'See plans: Choose your plan' }).getAttribute('href')).toBe('/dashboard/settings?tab=account');
    expect(screen.getByRole('button', { name: 'Skip: Choose your plan' })).toBeTruthy();
  });

  it('uses the shop\'s own (e.g. admin-extended) end date, not a fixed 14 days', async () => {
    renderFor({ subscription_tier: 'free', feature_trial_ends_at: '2027-01-03T12:00:00Z' });
    expect(await screen.findByText(/Until 3 Jan 2027 \(21 days left\) you also get Pro and Premium features\./)).toBeTruthy();
  });

  it('after the trial: says when it ended, then what Starter gives and the fee', async () => {
    renderFor({ subscription_tier: 'free', feature_trial_ends_at: '2026-12-01T12:00:00Z' });
    expect(await screen.findByText(
      `It's fine to stay on the free Starter plan. Your Pro and Premium trial ended on 1 Dec 2026. Starter gives you ${STARTER}. ${FEE}`,
    )).toBeTruthy();
    expect(screen.queryByText(/days? left/)).toBeNull();
  });

  it('the Starter fee is the live one for the shop\'s country, not the constant (synthetic 4%)', async () => {
    vi.stubGlobal('fetch', vi.fn(async (input: unknown) => (String(input).startsWith('/api/public/pricing')
      ? { ok: true, json: async () => ({ country: { currencyCode: 'NGN', pricing: {
        free: { price: 0, feeFlat: 0, feePercentage: 4 }, growth: { price: 1, feeFlat: 0, feePercentage: 0 }, business: { price: 2, feeFlat: 0, feePercentage: 0 } } } }) }
      : { ok: true, json: async () => ({ phone_verified: false }) })));
    renderFor({ subscription_tier: 'free', feature_trial_ends_at: '2026-12-01T12:00:00Z', country_code: 'NG' });
    expect(await screen.findByText(/Waaiio's fee on Starter is 4% of each paid sale\./)).toBeTruthy();
    expect(screen.queryByText(/Starter is 3%/)).toBeNull();
  });

  it('a shop already on Pro gets no Starter text and the item is done', async () => {
    renderFor({ subscription_tier: 'growth', feature_trial_ends_at: '2026-12-27T12:00:00Z' });
    const label = await screen.findByText('Choose your plan');
    expect(screen.queryByText(/free Starter plan/)).toBeNull();
    await vi.waitFor(() => expect(label.classList.contains('line-through')).toBe(true));
  });

  it('one day left reads "1 day left"; no trial date gives the Starter text without a trial sentence', () => {
    expect(planItemDescription('free', '2026-12-14T06:00:00Z', NOW)).toContain('(1 day left)');
    expect(planItemDescription('free', null, NOW)).toBe(`It's fine to stay on the free Starter plan. Starter gives you ${STARTER}. ${FEE}`);
  });
});
