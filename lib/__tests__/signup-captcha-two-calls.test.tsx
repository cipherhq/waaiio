// @vitest-environment jsdom
/**
 * #1175 F1, F8, S5 on the rendered sign-up page: in route mode one press
 * makes two checked calls, and each gets its own fresh pass without the
 * person doing anything. The existing-account check goes through Waaiio's
 * sign-in route (pass 1, counted toward a pause); the new account is created
 * by Supabase sign-up with pass 2 as captchaToken (or, on staging, the
 * sign-in after the staging account is created uses pass 2). One press still
 * signs up a new email, and an existing email with the right password still
 * lands in onboarding. Before route mode nothing changes.
 */
import React from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { installFakeTurnstile } from './helpers/fake-turnstile';

const W2 = 'Too many attempts. Please wait 15 minutes and try again, or reset your password to get back in now.';
const STAGING_SUPABASE_URL = 'https://tqjvrzopvtczxfxiwmnz.supabase.co';
const auth = vi.hoisted(() => ({
  getUser: vi.fn(),
  signInWithPassword: vi.fn(),
  signUp: vi.fn(),
  updateUser: vi.fn(),
}));

vi.mock('next/navigation', () => ({
  useRouter: () => ({ push: vi.fn(), replace: vi.fn(), back: vi.fn(), prefetch: vi.fn() }),
  useSearchParams: () => new URLSearchParams(),
  usePathname: () => '/get-started',
}));
vi.mock('next/link', () => ({ default: ({ children, ...p }: any) => React.createElement('a', p, children) }));
vi.mock('next/image', () => ({ default: (p: any) => React.createElement('img', p) }));
vi.mock('framer-motion', () => {
  const passthrough = (tag: string) => React.forwardRef(function Mock(p: any, r: any) {
    const { whileHover, transition, animate, initial, exit, style, ...rest } = p;
    return React.createElement(tag, { ...rest, ref: r }, p.children);
  });
  return {
    motion: { div: passthrough('div'), svg: passthrough('svg'), path: passthrough('path'), span: passthrough('span'), p: passthrough('p') },
    AnimatePresence: ({ children }: any) => children,
    useScroll: () => ({ scrollYProgress: { get: () => 0 } }),
    useTransform: () => 0,
  };
});
vi.mock('@/lib/supabase/client', () => ({
  createClient: () => ({
    auth: {
      ...auth,
      onAuthStateChange: vi.fn(() => ({ data: { subscription: { unsubscribe: vi.fn() } } })),
      signOut: vi.fn().mockResolvedValue({}),
    },
    from: vi.fn(() => {
      const chain: any = {
        select: () => chain, eq: () => chain, limit: () => chain,
        single: async () => ({ data: null }), maybeSingle: async () => ({ data: null }),
        then: (resolve: (v: unknown) => unknown) => Promise.resolve({ count: 0, data: null }).then(resolve),
      };
      return chain;
    }),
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
    getCountryList: () => [{ code: 'NG', name: 'Nigeria', flag: '🇳🇬', currency_code: 'NGN', currency_symbol: '₦', currency_locale: 'en-NG' }],
    getCountry: () => ({ code: 'NG', name: 'Nigeria', currency_code: 'NGN', payment_gateway: 'paystack' }),
  };
});
vi.mock('@/lib/whatsapp/embedded-signup-config', () => ({ buildEmbeddedSignupLoginOptions: vi.fn(), extractAuthCode: vi.fn(), buildDiscoverRequestBody: vi.fn() }));
vi.mock('qrcode.react', () => ({ default: () => null, QRCodeSVG: () => null, QRCodeCanvas: () => null }));
vi.mock('@/components/ui/AddressAutocomplete', () => ({ default: () => null }));
vi.mock('@/components/auth/PhoneInput', () => ({ PhoneInput: () => null }));


let ready = true;
let signInReply: { status: number; body: unknown } = { status: 401, body: { code: 'invalid_credentials', message: 'Invalid email or password.' } };
/** The user the browser sees once the route has signed someone in (null before). */
let signedInUser: { id: string; email: string } | null = null;
let routeUser: { id: string; email: string } | null = null;
const defaultFetch = async (url: string, init?: RequestInit) => {
  if (url === '/api/auth/sign-in' && init?.method === 'GET') return new Response(JSON.stringify({ ready, forwardCaptcha: false }));
  if (url === '/api/auth/sign-in') {
    if (signInReply.status === 200) signedInUser = routeUser;
    return new Response(JSON.stringify(signInReply.body), { status: signInReply.status });
  }
  if (url === '/api/auth/staging-signup') return new Response(JSON.stringify({ created: true }), { status: 201 });
  return new Response('{}', { status: 200 });
};
const fetchMock = vi.fn(defaultFetch);
const originalFetch = global.fetch;
let ts: ReturnType<typeof installFakeTurnstile>;

beforeEach(() => {
  vi.clearAllMocks();
  ready = true;
  signInReply = { status: 401, body: { code: 'invalid_credentials', message: 'Invalid email or password.' } };
  ts = installFakeTurnstile();
  signedInUser = null;
  routeUser = null;
  fetchMock.mockImplementation(defaultFetch);
  auth.getUser.mockImplementation(async () => ({ data: { user: signedInUser } }));
  auth.signInWithPassword.mockResolvedValue({ data: { session: null, user: null }, error: { message: 'Invalid login credentials' } });
  auth.signUp.mockResolvedValue({ data: { user: null, session: null }, error: null });
  global.fetch = fetchMock as unknown as typeof fetch;
  vi.stubEnv('NEXT_PUBLIC_SUPABASE_URL', 'https://cxcmiqotkowhxinjbytg.supabase.co');
  vi.stubEnv('NEXT_PUBLIC_SIGNIN_TURNSTILE_SITE_KEY', 'signin-site-key');
});
afterEach(() => { cleanup(); global.fetch = originalFetch; vi.unstubAllEnvs(); ts.uninstall(); });

async function renderWizard() {
  const { OnboardingWizard } = await import('@/app/get-started/OnboardingWizard');
  render(React.createElement(OnboardingWizard));
  await screen.findByText('Create your account');
}
function fill(email: string, password: string) {
  fireEvent.change(screen.getByPlaceholderText('you@example.com'), { target: { value: email } });
  fireEvent.change(screen.getByPlaceholderText('Min. 8 characters'), { target: { value: password } });
}
const button = () => screen.getByRole('button', { name: /Create Account|Creating account/ }) as HTMLButtonElement;
const signInPosts = () => fetchMock.mock.calls.filter(([u, i]) => u === '/api/auth/sign-in' && i?.method === 'POST').map(([, i]) => JSON.parse(String(i!.body)));

async function passBoth() {
  await waitFor(() => expect(ts.api.render).toHaveBeenCalledTimes(2));
  expect(button().disabled).toBe(true);
  act(() => ts.widgets[0].callback('pass-1'));
  expect(button().disabled).toBe(true);
  act(() => ts.widgets[1].callback('pass-2'));
  expect(button().disabled).toBe(false);
}

describe('sign-up in route mode: one press, two passes', () => {
  it('a new email: pass 1 to the existing-account check, pass 2 to Supabase sign-up; one press', async () => {
    await renderWizard();
    fill('new@example.com', 'eight888');
    await passBoth();
    fireEvent.click(button());
    await waitFor(() => expect(auth.signUp).toHaveBeenCalledTimes(1));
    expect(signInPosts()).toEqual([{ mode: 'merchant', email: 'new@example.com', password: 'eight888', captchaToken: 'pass-1' }]);
    expect((auth.signUp.mock.calls[0] as unknown as [{ options: Record<string, unknown> }])[0].options).toMatchObject({ captchaToken: 'pass-2' });
    expect(auth.signInWithPassword).not.toHaveBeenCalled();
    expect(ts.api.reset).toHaveBeenCalled(); // fresh passes for any next press
  });

  it('an existing email with the right password lands in onboarding, with no sign-up call', async () => {
    signInReply = { status: 200, body: { ok: true, user: { id: 'u1' } } };
    routeUser = { id: 'u1', email: 'old@example.com' };
    await renderWizard();
    fill('old@example.com', 'six666');
    await passBoth();
    fireEvent.click(button());
    await waitFor(() => expect(auth.getUser).toHaveBeenCalled());
    await waitFor(() => expect(screen.queryByText('Create your account')).toBeNull());
    expect(auth.signUp).not.toHaveBeenCalled();
  });

  it('a paused account shows W2 and creates nothing', async () => {
    signInReply = { status: 429, body: { code: 'paused', message: W2 } };
    await renderWizard();
    fill('old@example.com', 'whatever1');
    await passBoth();
    fireEvent.click(button());
    expect(await screen.findByText(W2)).toBeTruthy();
    expect(auth.signUp).not.toHaveBeenCalled();
  });

  it('staging: the sign-in after the staging account is created uses pass 2 through the route', async () => {
    vi.stubEnv('NEXT_PUBLIC_SUPABASE_URL', STAGING_SUPABASE_URL);
    let calls = 0;
    fetchMock.mockImplementation(async (url: string, init?: RequestInit) => {
      if (url === '/api/auth/sign-in' && init?.method === 'GET') return new Response(JSON.stringify({ ready: true, forwardCaptcha: false }));
      if (url === '/api/auth/sign-in') {
        calls += 1;
        if (calls === 1) return new Response(JSON.stringify({ code: 'invalid_credentials' }), { status: 401 });
        signedInUser = { id: 'u2', email: 'tester@example.com' };
        return new Response(JSON.stringify({ ok: true, user: { id: 'u2' } }), { status: 200 });
      }
      if (url === '/api/auth/staging-signup') return new Response(JSON.stringify({ created: true }), { status: 201 });
      return new Response('{}');
    });
    await renderWizard();
    fill('tester@example.com', 'secret123');
    fireEvent.change(screen.getByLabelText('Staging invite code'), { target: { value: 'c0ffee-staging-invite-2026' } });
    await passBoth();
    fireEvent.click(button());
    await waitFor(() => expect(signInPosts()).toHaveLength(2));
    expect(signInPosts().map(b => b.captchaToken)).toEqual(['pass-1', 'pass-2']);
    expect(auth.signInWithPassword).not.toHaveBeenCalled();
  });
});

describe('sign-up before route mode', () => {
  it('unchanged: no checks, direct existing-account check, sign-up without captchaToken', async () => {
    ready = false;
    await renderWizard();
    fill('new@example.com', 'eight888');
    await waitFor(() => expect(button().disabled).toBe(false));
    fireEvent.click(button());
    await waitFor(() => expect(auth.signUp).toHaveBeenCalledTimes(1));
    expect(auth.signInWithPassword).toHaveBeenCalledWith({ email: 'new@example.com', password: 'eight888' });
    expect((auth.signUp.mock.calls[0] as unknown as [{ options: Record<string, unknown> }])[0].options).not.toHaveProperty('captchaToken');
    expect(ts.api.render).not.toHaveBeenCalled();
  });
});
