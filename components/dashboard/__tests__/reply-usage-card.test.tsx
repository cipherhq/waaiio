// @vitest-environment jsdom
/**
 * M602 fair-use replies (R-D1, R-D2, T-H6, T-H9), rendered: the billing card and the dashboard banner show the
 * words the owner route returns (the approved R-D3 words, built in lib/messaging/reply-warnings), with the
 * Top up and Upgrade buttons; hidden when inactive or on any error. Staff see "Top up to keep replying" as a link.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { cleanup, render, renderHook, screen, waitFor } from '@testing-library/react';
import { ReplyUsageBanner, ReplyUsageCard, useReplyUsage, type ReplyUsage } from '@/components/dashboard/ReplyUsageCard';
import { SendFailureText } from '@/components/dashboard/SendFailureText';

vi.mock('next/link', () => ({ default: ({ href, children, className }: { href: string; children: React.ReactNode; className?: string }) =>
  <a href={href} className={className}>{children}</a> }));

const BIZ = 'b0000000-0000-4000-a000-000000000602';
const usage: ReplyUsage = {
  active: true, title: 'WhatsApp replies this month',
  line: '80 of 100 free replies used on your Free plan. Resets on 1 February 2027.',
  info: 'Receipts, bills, refunds, delivery updates and security codes are never counted. Messages while a customer is paying are free, up to 30 a day per customer.',
  banner: { level: '80', text: "You've used 80% of your free WhatsApp replies this month. After 100, each extra reply costs ₦13.00 from your messaging credit." },
  rows: ['Each extra reply: ₦13.00 from your messaging credit.', 'Messaging credit: ₦2,450.00', 'Never counted this month: 37 replies'],
  used: 80, included: 100,
};

beforeEach(() => { vi.stubGlobal('fetch', vi.fn()); });
afterEach(() => { cleanup(); vi.unstubAllGlobals(); });

describe('billing card and banner', () => {
  it('the card: title, line, info and the banner with Top up and Upgrade', () => {
    render(<ReplyUsageCard usage={usage} />);
    expect(screen.getByRole('heading', { name: 'WhatsApp replies this month' })).toBeTruthy();
    expect(screen.getByText(usage.line!)).toBeTruthy();
    expect(screen.getByText(usage.info!)).toBeTruthy();
    for (const row of usage.rows!) expect(screen.getByText(row)).toBeTruthy();
    expect(screen.getByRole('status').textContent).toContain(usage.banner!.text);
    expect(screen.getByText('Top up').getAttribute('href')).toBe('/dashboard/billing');
    expect(screen.getByText('Upgrade').getAttribute('href')).toBe('/dashboard/settings?tab=account');
  });

  it('100% and credit-empty banners are alerts', () => {
    render(<ReplyUsageBanner usage={{ ...usage, banner: { level: 'no_credit', text: 'Your messaging credit has run out.' } }} />);
    expect(screen.getByRole('alert').textContent).toContain('Your messaging credit has run out.');
  });

  it('hidden: not loaded, inactive (own number or counting off), or no banner', () => {
    for (const u of [null, { active: false }, { ...usage, banner: null }]) {
      const { container } = render(<ReplyUsageBanner usage={u as ReplyUsage | null} />);
      expect(container.innerHTML).toBe('');
      cleanup();
    }
    const { container } = render(<ReplyUsageCard usage={{ active: false }} />);
    expect(container.innerHTML).toBe('');
  });

  it('loads from the owner route for this shop; an error leaves it hidden', async () => {
    const fetchMock = vi.fn().mockResolvedValueOnce(new Response(JSON.stringify(usage)))
      .mockResolvedValueOnce(new Response('{}', { status: 403 }));
    vi.stubGlobal('fetch', fetchMock);
    const ok = renderHook(() => useReplyUsage(BIZ));
    await waitFor(() => expect(ok.result.current).toMatchObject({ active: true }));
    expect(fetchMock).toHaveBeenCalledWith(`/api/messaging/reply-usage?businessId=${BIZ}`);
    const refused = renderHook(() => useReplyUsage(BIZ));
    await waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(2));
    expect(refused.result.current).toBeNull();
  });
});

describe('T-H9 staff chat', () => {
  it('"Top up to keep replying" links to billing; other failures are plain text', () => {
    render(<p><SendFailureText text="Top up to keep replying" /></p>);
    expect(screen.getByText('Top up to keep replying').getAttribute('href')).toBe('/dashboard/billing');
    cleanup();
    const { container } = render(<p><SendFailureText text="We couldn't send the message. Please try again." /></p>);
    expect(container.querySelector('a')).toBeNull();
  });
});
