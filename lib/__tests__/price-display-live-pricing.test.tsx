// @vitest-environment jsdom
/**
 * Price display fix (Owner, 2026-12-29): the dashboard Plan & Upgrade card shows the live country price
 * and Waaiio fee from /api/public/pricing (the source checkout charges from), never the hard-coded
 * constants; a 0% fee reads "No Waaiio transaction fee"; and no merchant-facing code still quotes the
 * old 1.5% / 1% plan fees. All amounts here are synthetic.
 */
import { readFileSync, readdirSync, statSync } from 'node:fs';
import { join, relative } from 'node:path';
import type { ReactNode } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { cleanup, render, screen, within } from '@testing-library/react';

vi.mock('next/navigation', () => ({ useRouter: () => ({ push: vi.fn() }), useSearchParams: () => new URLSearchParams() }));
vi.mock('next/link', () => ({ default: ({ children }: { children: ReactNode }) => <>{children}</> }));
vi.mock('@/components/dashboard/DashboardProvider', async () => {
  const { CAPABILITY_TIER_REQUIREMENTS } = await vi.importActual<typeof import('@/shared/capabilities')>('@/shared/capabilities');
  return { useCapabilities: () => ({}), useTierRequirements: () => CAPABILITY_TIER_REQUIREMENTS };
});
vi.mock('@/lib/supabase/client', () => ({
  createClient: () => ({
    from: () => { throw Error('Unexpected browser database access'); },
    auth: { mfa: { listFactors: async () => ({ data: { totp: [] }, error: null }) } },
  }),
}));

import { AccountTab } from '@/app/dashboard/settings/tabs/AccountTab';
import type { SettingsTabProps } from '@/app/dashboard/settings/tabs/types';
import { PRICING_TIERS, TIER_FEATURES, formatCurrency, waaiioFeeWords } from '@/lib/constants';
import { liveTierFeePercentage } from '@/lib/getPlatformFees';
import { trialExpiringEmail, subscriptionExpiringEmail, subscriptionExpiredEmail } from '@/lib/email/templates';

// Synthetic live values, deliberately unlike any constant.
const LIVE = {
  free: { price: 0, feeFlat: 0, feePercentage: 4 },
  growth: { price: 12_345, feeFlat: 0, feePercentage: 0 },
  business: { price: 67_890, feeFlat: 0, feePercentage: 2 },
};
const projection = {
  trialDays: 14, annualDiscountPercentage: 0, tierFees: {}, categoryFees: {}, byoFeePolicy: '',
  country: { code: 'NG', currencyCode: 'NGN', pricing: LIVE, billing: { enabledIntervals: ['month'], tiers: {} } },
  countries: [],
};

let pricingResponse: () => Response;
const pricingUrls: string[] = [];

function props(tier: string): SettingsTabProps {
  return {
    business: { id: 'business-one', subscription_tier: tier, country_code: 'NG' } as never,
    capabilities: [], country: 'NG', curr: 'NGN', saving: false, setSaving: vi.fn(), saved: false, setSaved: vi.fn(),
    openSections: ['plan'], toggleSection: vi.fn(),
  };
}

beforeEach(() => {
  pricingUrls.length = 0;
  pricingResponse = () => Response.json(projection);
  vi.stubGlobal('fetch', vi.fn(async (input: unknown) => {
    const url = String(input);
    if (url.startsWith('/api/public/pricing')) { pricingUrls.push(url); return pricingResponse(); }
    if (url.startsWith('/api/settings/whatsapp-channel')) return Response.json({});
    if (url === '/api/account/consent') return Response.json({ consent: { marketing_emails: false, analytics: false, ai_processing: true } });
    throw Error('Unexpected fetch ' + url);
  }));
});
afterEach(() => { cleanup(); vi.unstubAllGlobals(); vi.restoreAllMocks(); });

function card(name: 'Pro' | 'Premium') {
  return screen.getByRole('button', { name: `Upgrade to ${name}` }).closest('div') as HTMLElement;
}

describe('Plan & Upgrade card reads the live pricing', () => {
  it('shows the live country price and fee for each upgrade card, not the constants', async () => {
    render(<AccountTab {...props('free')} />);
    expect(await screen.findByText(formatCurrency(LIVE.growth.price, 'NG'))).toBeTruthy();
    expect(pricingUrls).toEqual(['/api/public/pricing?country=NG']);

    const pro = within(card('Pro'));
    expect(pro.getByText(formatCurrency(LIVE.growth.price, 'NG'))).toBeTruthy();
    expect(pro.getByText('No Waaiio transaction fee')).toBeTruthy();
    expect(pro.queryByText(formatCurrency(PRICING_TIERS.growth.price as number, 'NG'))).toBeNull();

    const premium = within(card('Premium'));
    expect(premium.getByText(formatCurrency(LIVE.business.price, 'NG'))).toBeTruthy();
    expect(premium.getByText('2% Waaiio fee per transaction')).toBeTruthy();
    expect(premium.queryByText(formatCurrency(PRICING_TIERS.business.price as number, 'NG'))).toBeNull();
  });

  it('shows the live price of the current plan', async () => {
    render(<AccountTab {...props('growth')} />);
    expect(await screen.findByText(`(${formatCurrency(LIVE.growth.price, 'NG')}/month)`, { exact: false })).toBeTruthy();
    expect(screen.queryByText(formatCurrency(PRICING_TIERS.growth.price as number, 'NG'), { exact: false })).toBeNull();
  });

  it('shows no price at all when live pricing cannot be read, never a constant', async () => {
    pricingResponse = () => Response.json({ error: 'pricing_unavailable' }, { status: 503 });
    render(<AccountTab {...props('free')} />);
    expect((await screen.findAllByText('Pricing information is temporarily unavailable. Please try again.')).length).toBe(2);
    expect(screen.queryByText(formatCurrency(PRICING_TIERS.growth.price as number, 'NG'))).toBeNull();
    expect(screen.queryByText(formatCurrency(PRICING_TIERS.business.price as number, 'NG'))).toBeNull();
    expect(screen.queryByText(/Waaiio fee per transaction|No Waaiio transaction fee/)).toBeNull();
  });
});

describe('fee words and fallback', () => {
  it('0% reads "No Waaiio transaction fee"; any other fee keeps the existing wording', () => {
    expect(waaiioFeeWords(0)).toBe('No Waaiio transaction fee');
    expect(waaiioFeeWords(4)).toBe('4% Waaiio fee per transaction');
    expect(waaiioFeeWords(0, '₦50')).toBe('0% + ₦50 Waaiio fee per transaction');
  });

  it('the config-read fallback fees follow the 2026-12-29 decision: Starter 3, Pro 0, Premium 0', () => {
    expect([PRICING_TIERS.free.feePercentage, PRICING_TIERS.growth.feePercentage, PRICING_TIERS.business.feePercentage]).toEqual([3, 0, 0]);
    expect([TIER_FEATURES.free.feePercentage, TIER_FEATURES.growth.feePercentage, TIER_FEATURES.business.feePercentage]).toEqual([3, 0, 0]);
  });

  it('a per-country fee wins over the tier fee, as at charge time', () => {
    const settings = {
      pricing_tiers: { free: { feePercentage: 3 }, growth: { feePercentage: 0 }, business: { feePercentage: 0 } },
      country_fee: { by_country: { ZZ: { free: 7 } } },
    } as never;
    expect(liveTierFeePercentage(settings, 'ZZ', 'free')).toBe(7);
    expect(liveTierFeePercentage(settings, 'YY', 'free')).toBe(3);
    expect(liveTierFeePercentage(settings, 'ZZ', 'growth')).toBe(0);
  });

  it('plan emails quote the live fees they are given', () => {
    const trial = trialExpiringEmail('Biz', 2, { free: 4, growth: 0, business: 2 }).html;
    expect(trial).toMatch(/4% per transaction[\s\S]*No Waaiio transaction fee — lower fees, more features[\s\S]*2% per transaction — all features/);
    expect(subscriptionExpiringEmail('Biz', 7, 'https://x', 4).html).toContain('Free plan (4% per transaction)');
    const expired = subscriptionExpiredEmail('Biz', 'https://x', 4).html;
    expect(expired).toContain('A 4% per-transaction fee now applies');
    expect(expired).toContain('4%');
    expect(expired).not.toContain('3%');
  });
});

describe('no old plan fee wording in merchant-facing code', () => {
  const ROOTS = ['app', 'components', 'lib', 'hooks', 'shared'];
  const SKIP = /(__tests__|\.test\.|\/admin\/|app\/admin|app\/api\/admin)/;
  function files(dir: string): string[] {
    return readdirSync(dir).flatMap((name) => {
      const path = join(dir, name);
      if (statSync(path).isDirectory()) return files(path);
      return /\.(ts|tsx)$/.test(name) ? [path] : [];
    });
  }
  // A plan fee of 1.5% or 1% next to fee/transaction wording. Gateway fees (Paystack 1.5% + ₦100) and
  // unrelated tolerances are not plan fees.
  const OLD_FEE = /(?<![\d.])(1\.5|1)\s?%\s*(Waaiio |platform |per[ -]transaction|per paid|transaction fee|\))|Lower transaction fees \(\d|\+ ?(1\.5|1)%/i;

  it('finds no "1.5%" or "1%" plan fee string', () => {
    const hits: string[] = [];
    for (const root of ROOTS) {
      for (const file of files(root)) {
        const rel = relative(process.cwd(), file);
        if (SKIP.test(rel)) continue;
        readFileSync(file, 'utf8').split('\n').forEach((line, i) => {
          if (OLD_FEE.test(line) && !/gateway|paystack|stripe/i.test(line)) hits.push(`${rel}:${i + 1}: ${line.trim()}`);
        });
      }
    }
    expect(hits).toEqual([]);
  });

  it('the pattern catches the wording it replaced', () => {
    for (const old of ['1.5% per transaction', '1% per transaction', 'Lower transaction fees (1.5%)', 'Monthly subscription + 1.5% per transaction', 'Premium 1% per transaction)']) {
      expect(OLD_FEE.test(old)).toBe(true);
    }
  });
});
