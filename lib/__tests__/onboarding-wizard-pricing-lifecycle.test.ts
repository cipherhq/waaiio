// @vitest-environment jsdom
/**
 * #270 — OnboardingWizard pricing lifecycle: hermetic runtime proof
 *
 * Renders the ACTUAL OnboardingWizard in jsdom with mocked deps,
 * controls /api/public/pricing, navigates the real UI, and proves:
 * 1. Failed pricing → features step shows "Pricing temporarily unavailable", no constants prices
 * 2. Malformed 200 → same fail-closed behavior
 * 3. Successful pricing → features step shows exact DB fixture prices/fees, progression enabled
 * 4. Successful pricing → clicking Continue reaches details step with DB-derived CTA
 *
 * #1193 F22/F27 (Q6 = A): the web flow is auth → category → details → alerts → success.
 * Features and plan are no longer sign-up steps; every web sign-up is free + trial, so the
 * details step never needs pricing, and constants prices must never appear.
 */

import { describe, it, expect, vi, afterEach , beforeEach} from 'vitest';
import React from 'react';
import { render, act, waitFor, cleanup, fireEvent } from '@testing-library/react';

// ─── Mock all external deps BEFORE importing OnboardingWizard ───

vi.mock('next/navigation', () => ({
  useRouter: () => ({ push: vi.fn(), replace: vi.fn(), back: vi.fn(), prefetch: vi.fn() }),
  useSearchParams: () => new URLSearchParams(),
  usePathname: () => '/get-started',
}));
vi.mock('next/link', () => ({ default: ({ children, ...p }: any) => React.createElement('a', p, children) }));
vi.mock('next/image', () => ({ default: (p: any) => React.createElement('img', p) }));
const MockMotionDiv = React.forwardRef(function MockMotionDiv(p: any, r: any) { return React.createElement('div', { ...p, ref: r, whileHover: undefined, transition: undefined, animate: undefined, initial: undefined, exit: undefined, style: undefined }, p.children); });
const MockMotionSvg = React.forwardRef(function MockMotionSvg(p: any, r: any) { return React.createElement('svg', { ...p, ref: r, animate: undefined, transition: undefined }, p.children); });
const MockMotionPath = React.forwardRef(function MockMotionPath(p: any, r: any) { return React.createElement('path', { ...p, ref: r }, p.children); });
const MockMotionSpan = React.forwardRef(function MockMotionSpan(p: any, r: any) { return React.createElement('span', { ...p, ref: r }, p.children); });
const MockMotionP = React.forwardRef(function MockMotionP(p: any, r: any) { return React.createElement('p', { ...p, ref: r }, p.children); });
vi.mock('framer-motion', () => ({
  motion: { div: MockMotionDiv, svg: MockMotionSvg, path: MockMotionPath, span: MockMotionSpan, p: MockMotionP },
  AnimatePresence: function MockAnimatePresence({ children }: any) { return children; },
  useScroll: () => ({ scrollYProgress: { get: () => 0 } }),
  useTransform: () => 0,
}));
vi.mock('@/lib/supabase/client', () => ({
  createClient: () => ({
    auth: {
      getUser: vi.fn().mockResolvedValue({ data: { user: { id: 'u1', email: 'test@test.com' } } }),
      onAuthStateChange: vi.fn(() => ({ data: { subscription: { unsubscribe: vi.fn() } } })),
      signOut: vi.fn().mockResolvedValue({}),
    },
    from: vi.fn(() => ({
      select: vi.fn(() => ({
        eq: vi.fn(() => ({
          eq: vi.fn(() => ({ single: vi.fn().mockResolvedValue({ data: null }), maybeSingle: vi.fn().mockResolvedValue({ data: null }) })),
          single: vi.fn().mockResolvedValue({ data: null }),
          maybeSingle: vi.fn().mockResolvedValue({ data: null }),
          limit: vi.fn(() => ({ maybeSingle: vi.fn().mockResolvedValue({ data: null }) })),
        })),
        limit: vi.fn(() => ({ maybeSingle: vi.fn().mockResolvedValue({ data: null }) })),
      })),
    })),
  }),
}));
vi.mock('@/lib/supabase/safe-view-query', () => ({ queryChannelsPublic: vi.fn().mockResolvedValue({ data: null }) }));
vi.mock('@/lib/posthog/client', () => ({ getPostHogClient: () => ({ capture: vi.fn(), identify: vi.fn() }) }));
vi.mock('@/hooks/useCategoryConfig', () => ({ useCategoryConfig: () => ({ isLoaded: true }) }));
vi.mock('@/hooks/useOnboardingPersistence', () => ({ useOnboardingPersistence: vi.fn(), clearOnboardingDraft: vi.fn() }));
vi.mock('@/lib/countries', async (importOriginal) => {
  const orig = await importOriginal() as any;
  return {
    ...orig,
    loadCountries: vi.fn().mockResolvedValue(undefined),
    getCountryList: () => [{ code: 'NG', name: 'Nigeria', flag: '\ud83c\uddf3\ud83c\uddec', currency_code: 'NGN', currency_symbol: '\u20A6', currency_locale: 'en-NG' }],
    getCountry: () => ({ code: 'NG', name: 'Nigeria', currency_code: 'NGN', payment_gateway: 'paystack' }),
  };
});
vi.mock('@/lib/whatsapp/embedded-signup-config', () => ({ buildEmbeddedSignupLoginOptions: vi.fn(), extractAuthCode: vi.fn(), buildDiscoverRequestBody: vi.fn() }));
vi.mock('qrcode.react', () => ({ default: () => React.createElement('div', null, 'QR') }));
vi.mock('@/components/ui/AddressAutocomplete', () => ({ default: (p: any) => React.createElement('input', { placeholder: 'Addr', value: p.defaultValue || '' }) }));
vi.mock('@/components/auth/PhoneInput', () => ({ PhoneInput: (p: any) => React.createElement('input', { value: p.value || '', onChange: (e: any) => p.onChange?.(e.target.value) }) }));

// ─── Fixture ───

const PRICING_FIXTURE = {
  trialDays: 14, annualDiscountPercentage: 25,
  tierFees: { free: { feePercentage: 3.0 }, growth: { feePercentage: 2.0 }, business: { feePercentage: 1.0 } },
  categoryFees: {}, byoFeePolicy: '0%',
  country: {
    code: 'NG', name: 'Nigeria', currencyCode: 'NGN', currencySymbol: '\u20A6',
    currencyLocale: 'en-NG', flag: '\ud83c\uddf3\ud83c\uddec', gateway: 'paystack',
    pricing: {
      free: { price: 0, feeFlat: 200, feePercentage: 3.0 },
      growth: { price: 25000, feeFlat: 75, feePercentage: 2.0 },
      business: { price: 70000, feeFlat: 100, feePercentage: 1.0 },
    },
  },
  countries: [{ code: 'NG', name: 'Nigeria', currencyCode: 'NGN', currencySymbol: '\u20A6',
    currencyLocale: 'en-NG', flag: '\ud83c\uddf3\ud83c\uddec', gateway: 'paystack',
    pricing: {
      free: { price: 0, feeFlat: 200, feePercentage: 3.0 },
      growth: { price: 25000, feeFlat: 75, feePercentage: 2.0 },
      business: { price: 70000, feeFlat: 100, feePercentage: 1.0 },
    },
  }],
};

// ─── Helpers ───

const originalFetch = global.fetch;
let fetchMock: ReturnType<typeof vi.fn<typeof fetch>>;

function setupFetch(mode: 'success' | 'fail-503' | 'malformed-200') {
  fetchMock = vi.fn<typeof fetch>(async (url) => {
    if (typeof url === 'string' && url.includes('/api/public/pricing')) {
      if (mode === 'fail-503') {
        return new Response(JSON.stringify({ error: 'pricing_unavailable' }), { status: 503 });
      }
      if (mode === 'malformed-200') {
        // 200 but missing required fields — wizard should treat as unavailable
        return new Response(JSON.stringify({ trialDays: null, country: {} }), { status: 200 });
      }
      return new Response(JSON.stringify(PRICING_FIXTURE), { status: 200, headers: { 'Content-Type': 'application/json' } });
    }
    return new Response('{}', { status: 200 });
  });
  global.fetch = fetchMock;
}

function findButton(container: HTMLElement, textMatch: RegExp): HTMLButtonElement {
  const btn = Array.from(container.querySelectorAll('button')).find(b =>
    textMatch.test(b.textContent || '')
  );
  if (!btn) throw new Error(`Button matching ${textMatch} not found. Page text: ${(container.textContent || '').slice(0, 500)}`);
  return btn as HTMLButtonElement;
}

function assertTextPresent(container: HTMLElement, text: string) {
  const content = container.textContent || '';
  if (!content.includes(text)) {
    throw new Error(`Expected "${text}" in page. Got: ${content.slice(0, 500)}`);
  }
}

function assertTextAbsent(container: HTMLElement, text: string) {
  const content = container.textContent || '';
  if (content.includes(text)) {
    throw new Error(`"${text}" should NOT appear in page. Found in: ${content.slice(0, 500)}`);
  }
}

async function renderWizardOnCategoryStep() {
  vi.resetModules();
  const mod = await import('@/app/get-started/OnboardingWizard');
  let container!: HTMLElement;
  await act(async () => {
    const result = render(React.createElement(mod.OnboardingWizard));
    container = result.container;
  });
  // Non-conditional: wizard MUST reach category step after auth
  await waitFor(() => assertTextPresent(container, 'Which country are you in'), { timeout: 3000 });
  return container;
}

async function navigateCategoryToDetails(container: HTMLElement) {
  const groupBtn = findButton(container, /Collect payments/);
  await act(async () => { groupBtn.click(); });
  await waitFor(() => {
    findButton(container, /Parking|School fees|Bills|Churches|Markets/);
  }, { timeout: 2000 });
  const subCatBtn = findButton(container, /Parking|School fees|Bills|Churches|Markets/);
  await act(async () => { subCatBtn.click(); });
  // #1193: category goes straight to details (no features or plan step).
  await waitFor(() => assertTextPresent(container, 'First Name'), { timeout: 2000 });
}

// ─── Tests ───

describe('OnboardingWizard — pricing lifecycle proof', () => {
  afterEach(() => {
    global.fetch = originalFetch;
    cleanup();
    vi.clearAllMocks();
  });

  beforeEach(() => {
    (window as any).FB = undefined;
    Object.defineProperty(window, 'location', {
      value: { search: '', href: 'http://localhost/get-started', pathname: '/get-started' },
      writable: true, configurable: true,
    });
  });

  for (const mode of ['fail-503', 'malformed-200'] as const) {
    it(`${mode} pricing → free sign-up still reaches details with the free CTA, no constants prices or fees`, async () => {
      setupFetch(mode);
      const container = await renderWizardOnCategoryStep();
      await navigateCategoryToDetails(container);
      assertTextPresent(container, 'Start Free Trial');
      assertTextAbsent(container, "what we\u2019ll set up");
      assertTextAbsent(container, 'Choose your plan');
      assertTextAbsent(container, '\u20A620,000');
      assertTextAbsent(container, '\u20A660,000');
      assertTextAbsent(container, '2.5%');
      assertTextAbsent(container, '1.5%');
    });
  }

  it('successful pricing → category goes straight to details with the free-plan CTA; no features or plan step', async () => {
    setupFetch('success');
    const container = await renderWizardOnCategoryStep();
    await navigateCategoryToDetails(container);
    assertTextPresent(container, 'Start Free Trial');
    assertTextAbsent(container, 'Pricing temporarily unavailable');
    assertTextAbsent(container, 'Choose your plan');
    assertTextAbsent(container, 'Pay \u20A6');
    expect(container.textContent).not.toContain('\u20A660,000');
  });

  it('F27: no paid plan can be chosen during sign-up; Back from details returns to category', async () => {
    setupFetch('success');
    const container = await renderWizardOnCategoryStep();
    await navigateCategoryToDetails(container);
    expect(Array.from(container.querySelectorAll('button')).some(b => /^Premium|Continue with/.test(b.textContent || ''))).toBe(false);
    await act(async () => { findButton(container, /^Back$/).click(); });
    await waitFor(() => assertTextPresent(container, 'Which country are you in'));
  });

  it('stale ?billing=annual URL: real wizard verify request emits billing_interval=month', async () => {
    // Use the payment-return path: ?step=success&business_id=X&reference=Y&billing=annual
    // When the wizard loads with step=success + business_id + reference, it auto-calls
    // verifyPayment() which posts to /api/onboarding/verify with billing_interval.
    // This exercises the REAL wizard code path without needing to fill form fields.
    Object.defineProperty(window, 'location', {
      value: {
        search: '?step=success&business_id=test-biz-123&reference=test-ref-456&billing=annual',
        href: 'http://localhost/get-started?step=success&business_id=test-biz-123&reference=test-ref-456&billing=annual',
        pathname: '/get-started',
      },
      writable: true, configurable: true,
    });

    // Track outbound payloads
    const outboundPayloads: Array<{ url: string; body: string }> = [];

    global.fetch = vi.fn(async (url: string, init?: any) => {
      if (init?.body && typeof init.body === 'string') {
        outboundPayloads.push({ url, body: init.body });
      }
      if (typeof url === 'string' && url.includes('/api/public/pricing')) {
        return new Response(JSON.stringify(PRICING_FIXTURE), { status: 200, headers: { 'Content-Type': 'application/json' } });
      }
      if (typeof url === 'string' && url.includes('/api/onboarding/verify')) {
        return new Response(JSON.stringify({ bot_code: 'TC', business_id: 'test-biz-123' }), { status: 200, headers: { 'Content-Type': 'application/json' } });
      }
      return new Response('{}', { status: 200 });
    }) as any;

    vi.resetModules();
    const mod = await import('@/app/get-started/OnboardingWizard');
    let container!: HTMLElement;
    await act(async () => {
      const result = render(React.createElement(mod.OnboardingWizard));
      container = result.container;
    });

    // Wait for the wizard's auth check → sets step='success' → triggers verifyPayment
    await act(async () => { await new Promise(r => setTimeout(r, 500)); });

    // Non-conditional: filter for the onboarding verify endpoint
    const verifyPayloads = outboundPayloads.filter(p =>
      p.url.includes('/api/onboarding/verify')
    );

    // 1. At least one captured request contains billing_interval
    expect(verifyPayloads.length).toBeGreaterThan(0);

    // 2. It reaches the expected onboarding endpoint
    expect(verifyPayloads[0].url).toContain('/api/onboarding/verify');

    // 3. Parsed payload contains exactly billing_interval: 'month'
    const parsed = JSON.parse(verifyPayloads[0].body);
    expect(parsed).toHaveProperty('billing_interval');
    expect(parsed.billing_interval).toBe('month');

    // 4. No captured onboarding payload contains billing_interval: 'year'
    for (const p of verifyPayloads) {
      const body = JSON.parse(p.body);
      expect(body.billing_interval).not.toBe('year');
    }
  });
});
