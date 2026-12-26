// @vitest-environment jsdom
/**
 * Owner decision (2026-12-08, "Say 'Coming soon'"): the Ghana launch is paused, so the public website shows Ghana
 * as "Coming soon", never "Live". Nigeria, the US, the UK and Canada stay "Live". Pages are rendered; only the
 * own-number switch, the network and the animation library are stubbed.
 */
import React from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';

vi.mock('@/lib/channels/own-number-open', () => ({ ownNumberOpenToEveryone: async () => false }));
vi.mock('next/navigation', () => ({ useRouter: () => ({ push: vi.fn(), refresh: vi.fn() }), useSearchParams: () => new URLSearchParams(), usePathname: () => '/' }));
vi.mock('next/image', () => ({ default: () => null }));
vi.mock('framer-motion', () => ({
  motion: new Proxy({}, { get: (_t, tag: string) => ({ children, className }: { children?: React.ReactNode; className?: string }) => React.createElement(tag, { className }, children) }),
  useScroll: () => ({ scrollYProgress: 0 }), useTransform: () => 0, useReducedMotion: () => true, useInView: () => true,
}));
vi.mock('@/components/marketing/LiveBotDemo', () => ({ default: () => null }));
vi.mock('@/components/dashboard/DashboardProvider', () => ({ useDashboard: () => ({ business: { id: 'reseller-biz' }, switchBusiness: vi.fn() }) }));
vi.mock('@/components/marketing/AnimatedSection', () => ({ default: ({ children }: { children?: React.ReactNode }) => <div>{children}</div> }));

import AboutPage from '@/app/(marketing)/about/page';
import FaqPage from '@/app/(marketing)/faq/page';
import FeaturesPage from '@/app/(marketing)/features/page';
import HelpPage from '@/app/(marketing)/help/page';
import HomePage from '@/app/(marketing)/page';
import { BLOG_POSTS } from '@/app/(marketing)/blog/posts';
import { welcomeEmail } from '@/lib/email/templates';
import SetupWizard from '@/app/(marketing)/reseller-setup/SetupWizard';
import ResellerAccountsPage from '@/app/dashboard/reseller/accounts/page';

beforeEach(() => {
  vi.stubGlobal('IntersectionObserver', class { observe() {} unobserve() {} disconnect() {} });
  vi.stubGlobal('fetch', vi.fn(async () => new Response('{}', { status: 404 })));
});
afterEach(() => { cleanup(); vi.unstubAllGlobals(); });

const text = () => (document.body.textContent || '').replace(/\s+/g, ' ');

describe('Ghana shows as "Coming soon" on the public website', () => {
  it('/about: the Ghana card says Coming soon; Nigeria, US, UK and Canada say Live', () => {
    render(<AboutPage />);
    const status = (name: string) => {
      const card = screen.getByRole('heading', { level: 3, name }).parentElement as HTMLElement;
      return card.lastElementChild!.textContent;
    };
    expect(status('Ghana')).toBe('Coming soon');
    for (const name of ['Nigeria', 'United States', 'United Kingdom', 'Canada']) expect(status(name)).toBe('Live');
    // The Ghana card has no green pulsing "live" dot.
    const ghana = screen.getByRole('heading', { level: 3, name: 'Ghana' }).parentElement as HTMLElement;
    expect(ghana.querySelector('.animate-ping')).toBeNull();
    expect(text()).toContain('Live in 4 countries, with Ghana coming soon');
    expect(text()).toContain('Paystack for Africa (Nigeria; Ghana coming soon).');
    expect(text()).toContain('Join businesses across 4 countries');
    // The founders' story ("businesses in Nigeria, Ghana, and the diaspora") is history, not a service claim.
    expect(text()).not.toMatch(/5 countries|\(Nigeria, Ghana\)/);
  });

  it('home: the payments list says Ghana is coming soon and names a provider for the four live countries', async () => {
    render(await HomePage());
    const list = [...document.querySelectorAll('dl > div')].map((row) => [...row.children].map((c) => c.textContent));
    expect(list).toEqual([['Nigeria', 'Paystack'], ['United States', 'Stripe'], ['United Kingdom', 'Stripe'], ['Canada', 'Stripe'], ['Ghana', 'Coming soon']]);
    expect(text()).not.toMatch(/Nigeria, Ghana/);
  });

  it('/faq: the countries answer and its Google data say Ghana is coming soon', async () => {
    render(await FaqPage());
    const answer = 'Nigeria, the United States, the United Kingdom and Canada. Ghana is coming soon.';
    const faq = [...document.querySelectorAll('script[type="application/ld+json"]')]
      .map((s) => JSON.parse(s.textContent!)).find((d) => d['@type'] === 'FAQPage').mainEntity;
    expect(faq.find((e: { name: string }) => e.name === 'Which countries can use it?').acceptedAnswer.text).toBe(answer);
    expect(screen.getByText('Which countries can use it?').closest('details')!.textContent).toContain(answer);
  });

  it('/features: the Paystack card says Nigeria; Ghana coming soon', () => {
    render(<FeaturesPage />);
    expect(text()).toContain('Nigeria; Ghana coming soon');
    expect(text()).toContain('2 payment gateways covering 4 countries, with Ghana coming soon.');
    expect(text()).not.toMatch(/5 countries|Nigeria, Ghana/);
  });

  it('/help: the payment methods answer names Nigeria now and Ghana as coming soon', async () => {
    render(await HelpPage());
    const question = 'What payment methods can my customers use?';
    const button = screen.getByText(question).closest('button')!;
    fireEvent.click(button);
    const answer = button.parentElement!.textContent!.replace(question, '').trim();
    expect(answer).toContain('In Nigeria, card and bank transfer are available through Paystack.');
    expect(answer).toContain('Ghana’s payment options are coming soon.');
    expect(answer).toContain('In the US, UK and Canada,');
    expect(text()).not.toMatch(/Nigeria and Ghana/);
  });

  it('blog: no post says Paystack works in Ghana today', () => {
    const all = BLOG_POSTS.map((p) => p.content).join('\n');
    expect(all).toContain('Paystack for Nigeria, with Ghana coming soon');
    expect(all).not.toMatch(/Nigeria\/Ghana|Nigeria, Ghana|Nigeria and Ghana/);
  });

  it('welcome email: says 4 countries, with Ghana coming soon', () => {
    const { html } = welcomeEmail('Ada Obi');
    expect(html).toContain('across 16 industries in 4 countries, with Ghana coming soon,');
    expect(html).not.toMatch(/5 countries/);
  });
});

// Owner decision (2026-12-08, "Leave legal, hide Ghana in form (Recommended)"): the partner setup form does not
// offer Ghana until it launches.
describe('partner setup form does not offer Ghana', () => {
  it('the country picker lists the US, Canada, Nigeria and the UK, and not Ghana', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => new Response(JSON.stringify({ reseller_id: 'r1', company_name: 'Acme', tier: 'basic', branding: null }))));
    render(<SetupWizard token="t" />);
    const next = await screen.findByRole('button', { name: 'Continue' });
    await waitFor(() => expect((next as HTMLButtonElement).disabled).toBe(false));
    fireEvent.click(next);
    const picker = (await screen.findByLabelText('Country')) as HTMLSelectElement;
    expect([...picker.options].map((o) => o.textContent)).toEqual(['United States', 'Canada', 'Nigeria', 'United Kingdom']);
    expect([...picker.options].map((o) => o.value)).not.toContain('GH');
    expect(picker.value).toBe('US');
  });
});

// Owner decision (2026-12-08, "Yes, hide it there too (Recommended)"): the reseller dashboard's add-a-business form
// does not offer Ghana until it launches.
describe('reseller dashboard add-account form does not offer Ghana', () => {
  it('the country picker lists the US, Canada, Nigeria and the UK, and not Ghana', async () => {
    vi.stubGlobal('fetch', vi.fn(async (url: string) => new Response(JSON.stringify(
      String(url).startsWith('/api/reseller/stats') ? { stats: { accounts: { total: 0 }, reseller: { max_sub_accounts: 50 } } } : { accounts: [] },
    ))));
    render(<ResellerAccountsPage />);
    fireEvent.click((await screen.findAllByRole('button', { name: '+ Add Account' }))[0]);
    const picker = screen.getByText('Country').parentElement!.querySelector('select') as HTMLSelectElement;
    expect([...picker.options].map((o) => o.textContent)).toEqual(['United States', 'Canada', 'Nigeria', 'United Kingdom']);
    expect([...picker.options].map((o) => o.value)).not.toContain('GH');
    expect(picker.value).toBe('US');
  });
});
