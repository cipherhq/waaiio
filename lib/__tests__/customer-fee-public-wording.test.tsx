// @vitest-environment jsdom
/**
 * Fee pass-on F40, S9: the public words (W1–W5, approved by the Owner on 2026-12-28 "as written"),
 * shown only from the switch date `CUSTOMER_FEE_PUBLIC_FROM`. Pages are rendered; only the switch,
 * the own-number value and the network are stubbed.
 *
 * Proves: switch unset, in the future or malformed → every page reads exactly as today (old "Last
 * updated" dates, no new words); switch on → each approved sentence is on its page, word for word,
 * and the Terms and Refund policy "Last updated" reads the later of the page's own date and the
 * switch date. Terms numbers the subsection 5.5, or 5.6 when the own-number section 5.5 is open.
 */
import React from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { NextRequest } from 'next/server';

const H = vi.hoisted(() => ({ calls: [] as string[], ownNumberOpen: false }));
vi.mock('@/lib/channels/own-number-open', () => ({ ownNumberOpenToEveryone: async () => H.ownNumberOpen }));
vi.mock('@/lib/supabase/service', () => ({ createServiceClient: () => ({ from: () => {
  const q: any = {};
  for (const m of ['select', 'eq', 'order']) q[m] = () => q;
  q.abortSignal = async () => ({ data: [{ name: 'Nigeria' }], error: null });
  return q;
} }) }));
vi.mock('@/lib/rate-limit', () => ({ rateLimitResponseAsync: async () => null, getRateLimitKey: () => 'k' }));
vi.mock('next/navigation', () => ({ useRouter: () => ({ push: vi.fn(), refresh: vi.fn() }), useSearchParams: () => new URLSearchParams(), usePathname: () => '/' }));
vi.mock('next/image', () => ({ default: () => null }));
vi.mock('framer-motion', () => ({
  motion: new Proxy({}, { get: (_t, tag: string) => ({ children, className }: { children?: React.ReactNode; className?: string }) => React.createElement(tag, { className }, children) }),
  useScroll: () => ({ scrollYProgress: 0 }), useTransform: () => 0, useReducedMotion: () => true, useInView: () => true,
}));
vi.mock('@/components/marketing/AnimatedSection', () => ({ default: ({ children }: { children?: React.ReactNode }) => <div>{children}</div> }));
vi.mock('@/components/dashboard/DashboardProvider', () => ({
  useBusiness: () => ({ id: 'shop', name: 'Shop', country_code: 'NG', metadata: {} }),
  useCapabilities: () => ({ capabilities: [], hasCapability: () => true }), useRequireCapability: () => true,
}));

import HelpPage from '@/app/(marketing)/help/page';
import PricingPage from '@/app/(marketing)/pricing/page';
import TermsPage from '@/app/(marketing)/terms/page';
import RefundPolicyPage from '@/app/(marketing)/refund-policy/page';
import DashboardHelpPage from '@/app/dashboard/help/page';
import { GET as llms } from '@/app/llms.txt/route';
import { GET as publicWords } from '@/app/api/customer-fee/public-words/route';
import { customerFeePublicFrom } from '@/lib/payments/customerFeePublic';
import { customerFeeLastUpdated } from '@/lib/payments/customerFeePublicWords';
import { customerFeeTodayUtc } from '@/shared/customer-fee-config';
import { OWN_NUMBER_LEGAL } from '@/lib/own-number-words';

// The approved wording, as in the Owner-approved proposal (straight quotes; the pages use curly ones).
const W1 = 'In some countries you can choose to have your customers pay the payment fee instead. It is off unless you turn it on, and customers see it before they pay.';
const W2_Q = 'Why does my total include fees?';
const W2_A = 'In some countries a shop can choose to add the payment fee to your total. You see the price, the fees and the total to pay before you pay. If the shop refunds you, the fees come back too: all of them for a full refund, the same share for a part refund.';
const W3_H = 'Payment fee paid by customers';
const W3 = "In countries where we offer it, you may choose to add the payment fee to your customers' total. It is off unless you turn it on. When it is on, your customers see the fee and the total before they pay. When you refund a customer, you return the same share of the fee as of the sale. Our platform fee and your payment provider's fees still apply as set out above. If your provider charges more or less than the fee your customer paid, the difference is yours, not Waaiio's.";
const W4 = "Payment fee paid by customers. In some countries a business can choose to add the payment fee to its customers' total. When it does, a refund returns that fee to the customer too: all of it on a full refund, the same share on a part refund. The gateway's own processing fee is still not returned to the business.";
const W5 = "- **Payment fee paid by customers** (some countries only): a shop can choose to add the payment fee to its customers' total. Off unless the shop turns it on; customers see it before they pay and get it back on refunds.";

const PAST = '2026-01-05';
const straight = (s: string) => s.replace(/’/g, "'");
const text = () => straight((document.body.textContent || '').replace(/\s+/g, ' '));
const OLD_DATE = 'Last updated: December 26, 2026';
/** A switch date after the pages' own date (2026-12-26), so it is the one shown. */
const LATER = '2026-12-27';
const NEW_DATE = 'Last updated: December 27, 2026';

const price = { free: { price: 0, feePercentage: 3, feeFlat: 0 }, growth: { price: 49, feePercentage: 1.5, feeFlat: 0 }, business: { price: 99, feePercentage: 1, feeFlat: 0 } };
const NG = { code: 'NG', name: 'Nigeria', flag: 'NG', currencyCode: 'NGN', currencySymbol: '₦', currencyLocale: 'en-NG', gateway: 'paystack', pricing: price };
const PRICING = { trialDays: 14, annualDiscountPercentage: 0, tierFees: price, categoryFees: {}, byoFeePolicy: '', country: NG, countries: [NG] };

beforeEach(() => {
  H.calls = [];
  H.ownNumberOpen = false;
  delete process.env.CUSTOMER_FEE_PUBLIC_FROM;
  vi.stubGlobal('IntersectionObserver', class { observe() {} unobserve() {} disconnect() {} });
  vi.stubGlobal('fetch', vi.fn(async (url: string) => {
    H.calls.push(String(url));
    if (url === '/api/customer-fee/public-words') return new Response(JSON.stringify({ from: customerFeePublicFrom() }));
    if (url === '/api/own-number/open') return new Response(JSON.stringify({ open: false }));
    if (String(url).startsWith('/api/public/pricing')) return new Response(JSON.stringify(PRICING));
    return new Response('{}', { status: 404 });
  }));
});
afterEach(() => { cleanup(); vi.unstubAllGlobals(); delete process.env.CUSTOMER_FEE_PUBLIC_FROM; });

/** Switch states that must leave every page exactly as today. */
const OFF: Array<[string, string | undefined]> = [['unset', undefined], ['in the future', '2999-01-01'], ['malformed', 'soon']];
const setSwitch = (value: string | undefined) => {
  if (value === undefined) delete process.env.CUSTOMER_FEE_PUBLIC_FROM;
  else process.env.CUSTOMER_FEE_PUBLIC_FROM = value;
};

describe('the switch', () => {
  it.each(OFF)('is off when %s', (_label, value) => {
    setSwitch(value);
    expect(customerFeePublicFrom()).toBeNull();
  });
  it('is on from its date, and the public endpoint says so', async () => {
    setSwitch(PAST);
    expect(customerFeePublicFrom()).toBe(PAST);
    const res = await publicWords(new NextRequest('http://localhost/api/customer-fee/public-words'));
    expect(await res.json()).toEqual({ from: PAST });
    setSwitch(undefined);
    expect(await (await publicWords(new NextRequest('http://localhost/api/customer-fee/public-words'))).json()).toEqual({ from: null });
  });
});

describe('W1 and W2: Help', () => {
  it.each(OFF)('public Help reads as today when the switch is %s', async (_label, value) => {
    setSwitch(value);
    render(await HelpPage());
    expect(text()).not.toContain(W1);
    expect(screen.queryByText(W2_Q)).toBeNull();
  });
  it('public Help adds W1 to the hidden fees answer and the new customer question W2', async () => {
    setSwitch(PAST);
    render(await HelpPage());
    const hidden = straight(screen.getByText('Are there any hidden fees?').closest('details')!.querySelector('p:last-of-type')!.textContent!);
    expect(hidden.endsWith(` ${W1}`)).toBe(true);
    const w2 = straight(screen.getByText(W2_Q).closest('details')!.querySelector('p:last-of-type')!.textContent!);
    expect(w2).toBe(W2_A);
  });

  it.each([[false], [true]])('Pricing "Are there any hidden fees?", switch on = %s', async (on) => {
    setSwitch(on ? PAST : undefined);
    render(<PricingPage />);
    await screen.findByText('Are there any hidden fees?');
    await waitFor(() => expect(H.calls).toContain('/api/customer-fee/public-words'));
    fireEvent.click(screen.getByText('Are there any hidden fees?'));
    if (on) await waitFor(() => expect(text()).toContain(W1));
    else expect(text()).not.toContain(W1);
  });

  it.each([[false], [true]])('dashboard Help "What are the fees?", switch on = %s', async (on) => {
    setSwitch(on ? PAST : undefined);
    render(<DashboardHelpPage />);
    await waitFor(() => expect(H.calls).toContain('/api/customer-fee/public-words'));
    const button = screen.getByText('What are the fees?').closest('button')!;
    fireEvent.click(button);
    const answerText = () => straight(button.parentElement!.querySelector('p')?.textContent ?? '');
    if (on) await waitFor(() => expect(answerText().endsWith(`Check the Pricing page for details. ${W1}`)).toBe(true));
    else expect(answerText().endsWith('Check the Pricing page for details.')).toBe(true);
  });
});

describe('on the release day', () => {
  it('the words show from the day the switch is set to, and Terms is dated that day', async () => {
    const today = customerFeeTodayUtc();
    setSwitch(today);
    expect(customerFeePublicFrom()).toBe(today);
    render(await TermsPage());
    expect(text()).toContain(W3);
    expect(text()).toContain(`Last updated: ${customerFeeLastUpdated(today)}`);
  });
});

describe('W3: Terms', () => {
  it.each(OFF)('reads as today when the switch is %s', async (_label, value) => {
    setSwitch(value);
    render(await TermsPage());
    expect(text()).toContain(OLD_DATE);
    expect(text()).not.toContain(W3_H);
    expect(text()).not.toContain(W3);
  });
  it('adds 5.5 and dates the page from the switch when it is later than the page', async () => {
    setSwitch(LATER);
    render(await TermsPage());
    expect(text()).toContain(NEW_DATE);
    expect(text()).not.toContain(OLD_DATE);
    expect(screen.getByRole('heading', { name: `5.5 ${W3_H}` })).toBeTruthy();
    expect(text()).toContain(W3);
  });
  it('keeps the page\'s own date when the switch date is earlier', async () => {
    setSwitch(PAST);
    render(await TermsPage());
    expect(text()).toContain(OLD_DATE);
    expect(text()).toContain(W3);
  });
  it('is 5.6 when the own-number section 5.5 is open, and that section is untouched', async () => {
    H.ownNumberOpen = true;
    setSwitch(LATER);
    render(await TermsPage());
    expect(screen.getByRole('heading', { name: `5.6 ${W3_H}` })).toBeTruthy();
    expect(screen.queryByRole('heading', { name: `5.5 ${W3_H}` })).toBeNull();
    expect(screen.getByRole('heading', { name: `5.5 ${OWN_NUMBER_LEGAL.G6_HEADING}` })).toBeTruthy();
    const h56 = screen.getByRole('heading', { name: `5.6 ${W3_H}` });
    expect(straight(h56.nextElementSibling!.textContent!)).toBe(W3);
    // 5.5 comes before 5.6 on the page.
    const h55 = screen.getByRole('heading', { name: `5.5 ${OWN_NUMBER_LEGAL.G6_HEADING}` });
    expect(h55.compareDocumentPosition(h56) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
  });
});

describe('W4: Refund policy', () => {
  it.each(OFF)('reads as today when the switch is %s', (_label, value) => {
    setSwitch(value);
    render(<RefundPolicyPage />);
    expect(text()).toContain(OLD_DATE);
    expect(text()).not.toContain('Payment fee paid by customers');
  });
  it('keeps the page\'s own date when the switch date is earlier', () => {
    setSwitch(PAST);
    render(<RefundPolicyPage />);
    expect(text()).toContain(OLD_DATE);
    expect(text()).toContain('Payment fee paid by customers');
  });
  it('adds the paragraph to section 3 and dates the page from the switch when it is later', () => {
    setSwitch(LATER);
    render(<RefundPolicyPage />);
    expect(text()).toContain(NEW_DATE);
    const section = screen.getByRole('heading', { name: '3. Gateway Processing Fees' }).closest('section')!;
    expect(straight(section.textContent!.replace(/\s+/g, ' '))).toContain(W4);
  });
});

describe('W5: llms.txt', () => {
  it.each(OFF)('reads as today when the switch is %s', async (_label, value) => {
    setSwitch(value);
    expect(straight(await (await llms()).text())).not.toContain('Payment fee paid by customers');
  });
  it('adds the line to the Pricing list, after the plans', async () => {
    setSwitch(PAST);
    const body = straight(await (await llms()).text());
    expect(body).toContain(`Annual billing saves 20%.\n${W5}\n`);
  });
});
