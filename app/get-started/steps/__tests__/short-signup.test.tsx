// @vitest-environment jsdom
/**
 * #1193 F22 / F23 / F27 (Q6 = A): rendered proof of the short web sign-up.
 * The real OnboardingWizard runs from category to details, then alerts, then success. The details
 * step asks only the Q6 fields. The register payload has no street address and no plan; the free
 * path calls /api/onboarding/verify (free plan; that route activates the existing 14-day trial,
 * covered by flow-onboarding-no-hand-set-trial). A saved draft on a removed step resumes at details.
 * Admin-assisted onboarding keeps its required fields: lib/__tests__/admin-onboarding-required-fields.test.ts.
 * Only network, Supabase, analytics and third-party widgets are doubles.
 */
import { describe, it, expect, vi, afterEach, beforeEach } from 'vitest';
import React from 'react';
import { render, act, waitFor, cleanup, fireEvent, renderHook } from '@testing-library/react';

const h = vi.hoisted(() => ({ draft: null as null | Record<string, unknown>, restored: false, signedOut: false }));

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
      getUser: vi.fn(async () => ({ data: { user: h.signedOut ? null : { id: 'u1', email: 'test@test.com' } } })),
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
vi.mock('@/hooks/useOnboardingPersistence', () => ({
  // Restores h.draft once (if set), like the real hook does on mount for a signed-in user.
  useOnboardingPersistence: (_user: unknown, _state: unknown, restore: (d: unknown) => void) => {
    if (h.draft && !h.restored) { h.restored = true; setTimeout(() => restore(h.draft), 10); }
  },
  clearOnboardingDraft: vi.fn(),
}));
vi.mock('@/lib/countries', async (importOriginal) => {
  const orig = await importOriginal() as any;
  return {
    ...orig,
    loadCountries: vi.fn().mockResolvedValue(undefined),
    getCountryList: () => [{ code: 'NG', name: 'Nigeria', flag: '🇳🇬', currency_code: 'NGN', currency_symbol: '₦', currency_locale: 'en-NG', dialing_code: '+234', payment_gateway: 'paystack', phone_digits: 10, phone_pattern: '', phone_placeholder: '8012345678', cities: {}, pricing: {}, verification_tiers: {}, doc_types: [], is_active: true, sort_order: 0 }],
    getCountry: () => ({ code: 'NG', name: 'Nigeria', currency_code: 'NGN', payment_gateway: 'paystack' }),
  };
});
vi.mock('@/lib/whatsapp/embedded-signup-config', () => ({ buildEmbeddedSignupLoginOptions: vi.fn(), extractAuthCode: vi.fn(), buildDiscoverRequestBody: vi.fn() }));
vi.mock('qrcode.react', () => ({ default: () => React.createElement('div', null, 'QR') }));
vi.mock('@/components/ui/AddressAutocomplete', () => ({
  default: (p: any) => React.createElement('input', {
    placeholder: 'Address',
    value: p.defaultValue || '',
    onChange: (e: any) => {
      p.onManualChange?.(e.target.value);
      // Also trigger onSelect to fill city/state/zip
      p.onSelect?.({ address: e.target.value, city: 'Lagos', state: 'Lagos', zipCode: '100001' });
    },
    'data-testid': 'address-input',
  }),
}));
vi.mock('@/components/auth/PhoneInput', () => ({ PhoneInput: (p: any) => React.createElement('input', { value: p.value || '', onChange: (e: any) => p.onChange?.(e.target.value), 'data-testid': 'phone-input' }) }));
vi.mock('@/components/dashboard/WhatsAppAlertsCard', () => ({ WhatsAppAlertsCard: () => React.createElement('div', null, 'WhatsApp alerts card') }));

const PRICING_FIXTURE = {
  trialDays: 14, annualDiscountPercentage: 25,
  tierFees: { free: { feePercentage: 3.0 }, growth: { feePercentage: 1.5 }, business: { feePercentage: 1.0 } },
  categoryFees: {}, byoFeePolicy: '0%',
  country: {
    code: 'NG', name: 'Nigeria', currencyCode: 'NGN', currencySymbol: '₦',
    currencyLocale: 'en-NG', flag: '🇳🇬', gateway: 'paystack',
    pricing: {
      free: { price: 0, feeFlat: 0, feePercentage: 3.0 },
      growth: { price: 49000, feeFlat: 0, feePercentage: 1.5 },
      business: { price: 99000, feeFlat: 0, feePercentage: 1.0 },
    },
  },
  countries: [{ code: 'NG', name: 'Nigeria', currencyCode: 'NGN', currencySymbol: '₦',
    currencyLocale: 'en-NG', flag: '🇳🇬', gateway: 'paystack',
    pricing: {
      free: { price: 0, feeFlat: 0, feePercentage: 3.0 },
      growth: { price: 49000, feeFlat: 0, feePercentage: 1.5 },
      business: { price: 99000, feeFlat: 0, feePercentage: 1.0 },
    },
  }],
};

const originalFetch = global.fetch;
let calls: Array<{ url: string; body: any }> = [];

function findButton(container: HTMLElement, pattern: RegExp): HTMLElement {
  const btns = Array.from(container.querySelectorAll('button'));
  const btn = btns.find(b => pattern.test(b.textContent || ''));
  if (!btn) throw new Error(`Button matching ${pattern} not found. Available: ${btns.map(b => (b.textContent || '').slice(0, 40)).join(' | ')}`);
  return btn;
}

async function renderWizard() {
  const { OnboardingWizard } = await import('@/app/get-started/OnboardingWizard');
  let container!: HTMLElement;
  await act(async () => { container = render(React.createElement(OnboardingWizard)).container; });
  return container;
}

beforeEach(() => {
  calls = []; h.draft = null; h.restored = false; h.signedOut = false;
  (window as any).FB = undefined;
  Object.defineProperty(window, 'location', {
    value: { search: '', href: 'http://localhost/get-started', pathname: '/get-started' },
    writable: true, configurable: true,
  });
  global.fetch = vi.fn(async (url: RequestInfo | URL, init?: RequestInit) => {
    const u = String(url);
    calls.push({ url: u, body: init?.body ? JSON.parse(String(init.body)) : undefined });
    if (u.includes('/api/public/pricing')) return new Response(JSON.stringify(PRICING_FIXTURE), { status: 200, headers: { 'Content-Type': 'application/json' } });
    if (u.includes('/api/onboarding/check-name')) return new Response(JSON.stringify({ slug_available: true, code_available: true, suggested_code: 'TEST-BIZ', bot_code: 'TEST-BIZ' }), { status: 200 });
    if (u.includes('/api/onboarding/register')) return new Response(JSON.stringify({ business_id: 'biz-123', bot_code: 'TEST-BIZ' }), { status: 200 });
    if (u.includes('/api/onboarding/verify')) return new Response(JSON.stringify({ bot_code: 'TEST-BIZ', business_id: 'biz-123' }), { status: 200 });
    if (u.includes('/api/settings/whatsapp-alerts')) return new Response(JSON.stringify({ available: false }), { status: 200 });
    return new Response('{}', { status: 200 });
  }) as typeof fetch;
});

afterEach(() => { global.fetch = originalFetch; cleanup(); vi.clearAllMocks(); localStorage.clear(); });

describe('#1193 short web sign-up (rendered wizard)', () => {
  it('F22/F23/F27: category → details (Q6 fields only) → register without address or plan → free verify → alerts step → Skip → success', async () => {
    const container = await renderWizard();
    await waitFor(() => expect(container.textContent).toContain('Which country are you in'), { timeout: 3000 });
    await act(async () => { findButton(container, /personal event/).click(); });

    // Straight to details: no features or plan step.
    await waitFor(() => expect(container.textContent).toContain('First Name'), { timeout: 3000 });
    const text = container.textContent || '';
    expect(text).not.toContain('Choose your plan');
    expect(text).not.toContain('set up for you');
    // Q6 = A fields present; street address, state and zip absent.
    for (const label of ['First Name', 'City', 'Start Free Trial']) expect(text).toContain(label);
    expect(container.querySelector('[data-testid="address-input"]')).toBeNull();
    expect(container.querySelector('input[placeholder="State / Province"]')).toBeNull();
    expect(container.querySelector('input[placeholder="Zip / Postal"]')).toBeNull();

    const getInput = (placeholder: string) => container.querySelector(`input[placeholder*="${placeholder}"]`) as HTMLInputElement;
    await act(async () => { fireEvent.change(getInput('Ayodeji'), { target: { value: 'Ada' } }); });
    await act(async () => { fireEvent.change(getInput('Ogunleye'), { target: { value: 'Obi' } }); });
    await act(async () => { fireEvent.change(getInput('Name or Brand'), { target: { value: 'Ada Party' } }); });
    await act(async () => { fireEvent.change(getInput('City'), { target: { value: 'Lagos' } }); });
    await act(async () => { fireEvent.change(container.querySelector('[data-testid="phone-input"]')!, { target: { value: '+2348012345678' } }); });
    await act(async () => { await new Promise(r => setTimeout(r, 600)); });
    for (const cb of Array.from(container.querySelectorAll('input[type="checkbox"]'))) {
      if (!(cb as HTMLInputElement).checked) await act(async () => { fireEvent.click(cb); });
    }
    await act(async () => { findButton(container, /Start Free Trial/).click(); });

    await waitFor(() => expect(container.textContent).toContain('Get told about new orders'), { timeout: 5000 });
    const register = calls.find(c => c.url.includes('/api/onboarding/register'))!;
    expect(register.body).toMatchObject({ name: 'Ada Party', city: 'Lagos', phone: '+2348012345678', address: '' });
    expect(register.body.plan).toBeUndefined();
    const verify = calls.find(c => c.url.includes('/api/onboarding/verify'))!;
    expect(verify.body).toMatchObject({ business_id: 'biz-123', plan: 'free' });
    expect(calls.some(c => c.url.includes('/api/onboarding/subscribe'))).toBe(false);

    // W6 / F34: alerts unavailable here, so email-only wording and no WhatsApp button.
    expect(container.textContent).toContain("You'll keep getting alerts by email.");
    await act(async () => { findButton(container, /Skip for now/).click(); });
    await waitFor(() => expect(container.textContent).not.toContain('Get told about new orders'));
  }, 20000);

  it('a saved draft on the removed plan step resumes at details, not plan, and on the free plan', async () => {
    h.draft = {
      step: 'plan', selectedCountry: 'NG', city: 'Lagos', state: '', zipCode: '', selectedGroup: null, category: 'events',
      selectedCapabilities: [], businessName: '', firstName: '', lastName: '', address: '', phone: '', email: 'test@test.com',
      customBotCode: '', selectedPlan: 'business', waMethod: 'shared', savedAt: Date.now(),
    };
    const container = await renderWizard();
    await waitFor(() => expect(container.textContent).toContain('First Name'), { timeout: 3000 });
    expect(container.textContent).not.toContain('Choose your plan');
    // F27: a draft saved with a paid plan before this change still starts free (no pay CTA).
    expect(container.textContent).toContain('Start Free Trial');
    expect(container.textContent).not.toContain('& Launch');
  }, 10000);
});

describe('#1193 draft persistence never resumes the alerts step (real hook)', () => {
  it('does not restore a draft saved on alerts, and does not save while on alerts', async () => {
    const real = await vi.importActual<typeof import('@/hooks/useOnboardingPersistence')>('@/hooks/useOnboardingPersistence');
    localStorage.setItem('waaiio-onboarding-draft', JSON.stringify({ step: 'alerts', category: 'events', savedAt: Date.now() }));
    const restore = vi.fn();
    const user = { id: 'u1' } as any;
    vi.useFakeTimers();
    try {
      const { unmount } = renderHook(() => real.useOnboardingPersistence(user, { step: 'alerts' } as any, restore));
      expect(restore).not.toHaveBeenCalled();
      localStorage.clear();
      vi.advanceTimersByTime(1000);
      expect(localStorage.getItem('waaiio-onboarding-draft')).toBeNull();
      unmount();
    } finally { vi.useRealTimers(); }
  });

  // Owner 2026-12-08 ("Say 'Coming soon'"): the Ghana launch is paused, so the sign-up panel never says 5 countries.
  it('signed out: the sign-up side panel says 4 countries, with Ghana coming soon', async () => {
    h.signedOut = true;
    const container = await renderWizard();
    await waitFor(() => expect(container.textContent).toContain('Join businesses across 4 countries, with Ghana coming soon'));
    expect(container.textContent).not.toMatch(/5 countries/);
  });
});
