/**
 * Page shown when a payment link does not open. Renders the real server page;
 * only the database, the reference lookup and reconciliation are mocked.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { renderToStaticMarkup } from 'react-dom/server';
import * as page from '@/app/payment-success/page';

const H = vi.hoisted(() => ({ serviceClient: vi.fn(() => ({})), resolve: vi.fn(), reconcile: vi.fn() }));

vi.mock('@/lib/supabase/service', () => ({ createServiceClient: H.serviceClient }));
vi.mock('@/lib/logger', () => ({ logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() } }));
vi.mock('@/lib/payments/payment-success-resolver', () => ({ resolvePaymentFromRef: H.resolve }));
vi.mock('@/lib/payments/reconcile', () => ({ reconcilePayment: H.reconcile }));

type Params = { ref?: string; type?: string; error?: string };
const HEADING = 'This payment link is no longer available';
const TEXT = "If you've already paid, please don't pay again. Check your WhatsApp chat, or ask there for help or a new link.";

const html = async (params: Params) =>
  renderToStaticMarkup(await page.default({ searchParams: Promise.resolve(params) } as never)).replace(/&#x27;/g, "'");

async function head(params: Params): Promise<{ title?: unknown; robots?: unknown }> {
  const mod = page as unknown as {
    metadata?: Record<string, unknown>;
    generateMetadata?: (props: { searchParams: Promise<Params> }) => Promise<Record<string, unknown>>;
  };
  return mod.generateMetadata ? mod.generateMetadata({ searchParams: Promise.resolve(params) }) : mod.metadata!;
}

beforeEach(() => {
  vi.clearAllMocks();
  H.resolve.mockResolvedValue({
    path: 'gateway_reference',
    payment: { id: 'p1', business_id: null, booking_id: null, metadata: {}, businesses: null },
  });
  H.reconcile.mockResolvedValue({ lifecycle: { status: 'completed' } });
});

describe('payment link that does not open', () => {
  it('shows the approved heading and text', async () => {
    const out = await html({ error: 'link-expired' });
    expect(out).toContain(`>${HEADING}</h1>`);
    expect(out).toContain(`>${TEXT}</p>`);
  });

  it('claims no success, links nowhere and looks nothing up', async () => {
    const out = await html({ error: 'link-expired' });
    expect(out).not.toMatch(/✅|Payment Received|confirmed|Thank you/);
    expect(out).not.toContain('href=');
    expect(H.serviceClient).not.toHaveBeenCalled();
    expect(H.resolve).not.toHaveBeenCalled();
    expect(H.reconcile).not.toHaveBeenCalled();
  });

  it('has a title that claims no success and stays out of search', async () => {
    expect(await head({ error: 'link-expired' })).toEqual({ title: HEADING, robots: 'noindex' });
  });

  it('keeps the existing footer rule', async () => {
    expect(await html({ error: 'link-expired' })).toContain('Powered by Waaiio');
  });

  it('treats an empty reference like no reference', async () => {
    expect(await html({ ref: '', error: 'link-expired' })).toContain(HEADING);
  });
});

describe('every other visit is unchanged', () => {
  it.each<[string, Params]>([
    ['reference', { ref: 'REF-1' }],
    ['reference with error', { ref: 'REF-1', error: 'link-expired' }],
    ['reference with another error', { ref: 'REF-1', error: 'cancelled' }],
  ])('%s: reconciled once and confirmed', async (_name, params) => {
    const out = await html(params);
    expect(H.resolve).toHaveBeenCalledWith(expect.anything(), 'REF-1');
    expect(H.reconcile).toHaveBeenCalledTimes(1);
    expect(out).toContain('Payment Received!');
    expect(out).toContain('Your payment is confirmed.');
    expect(out).toContain('href="https://wa.me/');
    expect(out).not.toContain(HEADING);
    expect(await head(params)).toEqual({ title: 'Payment Successful — Waaiio', robots: 'noindex' });
  });

  it.each<[string, Params]>([
    ['nothing', {}],
    ['recurring return', { type: 'recurring' }],
    ['another error', { error: 'cancelled' }],
  ])('%s: generic page', async (_name, params) => {
    const out = await html(params);
    expect(out).toContain('✅');
    expect(out).toContain('Payment Received!');
    expect(out).toContain('Thank you! Your confirmation will arrive on WhatsApp shortly.');
    expect(out).toContain('href="https://wa.me/');
    expect(out).not.toContain(HEADING);
    expect(await head(params)).toEqual({ title: 'Payment Successful — Waaiio', robots: 'noindex' });
  });
});
