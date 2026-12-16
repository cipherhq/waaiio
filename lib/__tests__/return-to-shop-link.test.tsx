// @vitest-environment jsdom
/**
 * "Return to WhatsApp" (S4, points 18 and 23): every customer page except payment success opens the shop's
 * waaiio.com/m/CODE link, built on the server from the page's own record, or shows no button. Payment success is unchanged.
 * Real routes on an in-memory database; real pages with the network stubbed.
 */
import React from 'react';
import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { NextRequest } from 'next/server';
import { readFileSync } from 'node:fs';
import { createMemoryDb, type MemoryDb } from './helpers/memory-db';

const H = vi.hoisted(() => ({ db: null as unknown, selects: [] as string[], body: {} as unknown }));
vi.mock('@/lib/supabase/service', () => ({ createServiceClient: () => H.db }));
vi.mock('@/lib/rate-limit', () => ({ rateLimitResponseAsync: async () => null, getRateLimitKey: () => 'k' }));
vi.mock('@/lib/logger', () => ({ logger: { error: vi.fn(), warn: vi.fn(), info: vi.fn(), debug: vi.fn() } }));
vi.mock('@/lib/api-auth', () => ({ isSignedInBusinessMember: async () => false }));
vi.mock('next/navigation', () => ({ useParams: () => ({ token: 't'.repeat(32), code: '0'.repeat(32) }), useSearchParams: () => new URLSearchParams(), useRouter: () => ({ push: vi.fn() }) }));
vi.mock('next/image', () => ({ default: () => null }));

import { shopReturnLink } from '@/lib/merchants/return-link';
import { ReturnToShop } from '@/components/ReturnToShop';
import { ReturnToWhatsApp } from '@/components/ReturnToWhatsApp';
import { POST as docRoute } from '@/app/api/reports/verify-access/route';
import { GET as contractRoute } from '@/app/api/contracts/[token]/route';
import { GET as stayRoute } from '@/app/api/stays/[code]/route';
import { GET as ticketRoute } from '@/app/api/tickets/verify/[code]/route';
import { GET as invoiceRoute } from '@/app/api/invoices/public/[token]/route';
import { GET as formRoute } from '@/app/api/forms/public/[token]/route';
import DocPage from '@/app/doc/[token]/page';
import SignPage from '@/app/sign/[token]/page';
import StayPage from '@/app/stays/[code]/page';
import TicketPage from '@/app/tickets/[code]/page';

const TOKEN = 't'.repeat(32);
const SHOP_ID = '11111111-1111-4111-8111-111111111111';
const LINK = 'https://www.waaiio.com/m/KINGS-CUTS';
const SHOP = { id: SHOP_ID, name: 'Kings', phone: '2348099999999', logo_url: null, subscription_tier: 'free', country_code: 'NG', bot_code: 'KINGS-CUTS', status: 'active', messaging_suspended: false, assigned_channel_id: null, whatsapp_channel_id: null };
type Shop = Record<string, unknown>;

function seed(shop: Shop = SHOP) {
  const db = createMemoryDb({
    businesses: [shop],
    whatsapp_channels: [],
    customer_reports: [{ id: 'r', access_token: TOKEN, title: 'Report', file_path: 'f', customer_phone: '+2348012341234', business_id: SHOP_ID, status: 'sent', access_count: 0 }],
    contracts: [
      { id: 'c', token: TOKEN, title: 'Contract', status: 'pending', token_expires_at: '2099-01-01T00:00:00Z', business_id: SHOP_ID, signer_name: 'Ada' },
      { id: 'c-signed', token: 's'.repeat(32), title: 'Contract', status: 'signed', token_expires_at: '2099-01-01T00:00:00Z', business_id: SHOP_ID, signer_name: 'Ada' },
      { id: 'c-multi', token: 'none', title: 'Contract', status: 'pending', business_id: SHOP_ID },
      { id: 'c-old', token: 'x'.repeat(32), title: 'Contract', status: 'pending', token_expires_at: '2000-01-01T00:00:00Z', business_id: SHOP_ID },
    ],
    contract_signers: [
      { id: 's1', token: 'p'.repeat(32), contract_id: 'c-multi', status: 'pending', token_expires_at: '2099-01-01T00:00:00Z', signer_name: 'Ada' },
      { id: 's2', token: 'd'.repeat(32), contract_id: 'c-multi', status: 'signed', token_expires_at: '2099-01-01T00:00:00Z', signer_name: 'Ada' },
    ],
    reservations: [{ confirmation_code: '0'.repeat(32), reference_code: 'WA-RS-1', status: 'confirmed', check_in: '2026-12-01', check_out: '2026-12-02', nights: 1, guests: 1, nightly_rate: 1, total_amount: 1, business: shop, property: { name: 'Flat', address: 'A' } }],
    event_tickets: [{ id: 'k', ticket_code: 'TICKET1', status: 'valid', ticket_number: 1, event: { id: 'e', name: 'Show', date: '2026-12-01', business_id: SHOP_ID, businesses: shop }, booking: { quantity: 1, reference_code: 'R' } }],
    invoices: [{ id: 'i', token: TOKEN, status: 'viewed', business_id: SHOP_ID, invoice_items: [] }],
    forms: [{ id: 'f', token: TOKEN, title: 'Form', fields: [], is_active: true, business_id: SHOP_ID, settings: {} }],
  }) as MemoryDb & { storage?: unknown };
  db.storage = { from: () => ({ createSignedUrl: async () => ({ data: { signedUrl: 'https://files.test/f.pdf' }, error: null }) }) };
  const from = db.from.bind(db);
  // Keep what each route asks for, so the columns it needs are really read.
  db.from = (table: string) => { const q = from(table); const select = q.select.bind(q); q.select = (c: string, ...rest: unknown[]) => { H.selects.push(`${table}: ${String(c).replace(/\s+/g, ' ')}`); return select(c, ...rest); }; return q; };
  H.db = db;
}
beforeEach(() => { vi.stubEnv('NEXT_PUBLIC_APP_URL', 'https://waaiio.com'); H.selects = []; seed(); });
afterEach(() => { cleanup(); vi.unstubAllEnvs(); vi.unstubAllGlobals(); });

const get = (route: (r: NextRequest, c: { params: Promise<any> }) => Promise<Response>, params: Record<string, string>) =>
  route(new NextRequest('https://www.waaiio.com/x'), { params: Promise.resolve(params) });
const doc = (digits = '1234') => docRoute(new NextRequest('https://www.waaiio.com/x', { method: 'POST', body: JSON.stringify({ token: TOKEN, lastFourDigits: digits }) }));
const ROUTES: Array<[string, () => Promise<Response>, (b: any) => unknown]> = [
  ['document', () => doc(), (b) => b.return_link],
  ['contract', () => get(contractRoute, { token: TOKEN }), (b) => b.return_link],
  ['signed contract', () => get(contractRoute, { token: 's'.repeat(32) }), (b) => b.return_link],
  ['one of several signers', () => get(contractRoute, { token: 'p'.repeat(32) }), (b) => b.return_link],
  ['signer who signed', () => get(contractRoute, { token: 'd'.repeat(32) }), (b) => b.return_link],
  ['stay', () => get(stayRoute, { code: '0'.repeat(32) }), (b) => b.stay.return_link],
  ['ticket', () => get(ticketRoute, { code: 'ticket1' }), (b) => b.ticket.return_link],
  ['invoice', () => get(invoiceRoute, { token: TOKEN }), (b) => b.return_link],
  ['form', () => get(formRoute, { token: TOKEN }), (b) => b.return_link],
];

describe('the link', () => {
  it('is the shop link, on the public origin', () => expect(shopReturnLink(SHOP)).toBe(LINK));
  it.each<[string, Shop | null]>([
    ['no shop', null],
    ['not active', { ...SHOP, status: 'suspended' }],
    ['pending', { ...SHOP, status: 'pending' }],
    ['no status', { ...SHOP, status: null }],
    ['messaging paused', { ...SHOP, messaging_suspended: true }],
    ['no code', { ...SHOP, bot_code: null }],
    ['empty code', { ...SHOP, bot_code: '' }],
    ['a code that is not link-safe', { ...SHOP, bot_code: 'a b/..' }],
    ['a lower-case code', { ...SHOP, bot_code: 'kings' }],
  ])('%s: none, and never the shop id', (_name, shop) => expect(shopReturnLink(shop)).toBeNull());
});

describe('routes', () => {
  it.each(ROUTES)('%s returns the shop link', async (_name, call, link) => {
    const res = await call();
    expect(res.status).toBe(200);
    expect(link(await res.json())).toBe(LINK);
    expect(H.selects.some((s) => s.includes('bot_code, status, messaging_suspended'))).toBe(true);
  });
  it.each(ROUTES)('%s: a paused shop gives no link', async (_name, call, link) => {
    seed({ ...SHOP, messaging_suspended: true });
    expect(link(await (await call()).json())).toBeNull();
  });
  it.each(ROUTES)('%s: nothing else of the shop is added', async (_name, call) => {
    const body = JSON.stringify(await (await call()).json());
    for (const word of [SHOP_ID, 'bot_code', 'messaging_suspended', 'owner_id', 'assigned_channel_id']) expect(body).not.toContain(word);
  });
  it('a refused caller gets no link: wrong digits, expired contract, unknown stay, ticket, invoice and form', async () => {
    for (const res of [
      await doc('0000'),
      await get(contractRoute, { token: 'x'.repeat(32) }),
      await get(contractRoute, { token: 'q'.repeat(32) }),
      await get(stayRoute, { code: 'f'.repeat(32) }),
      await get(ticketRoute, { code: 'nope' }),
      await get(invoiceRoute, { token: 'nope' }),
      await get(formRoute, { token: 'nope' }),
    ]) {
      expect(res.status).toBeGreaterThanOrEqual(400);
      expect(await res.text()).not.toMatch(/return_link|waaiio\.com\/m\//);
    }
  });
});

describe('the button', () => {
  const button = () => screen.queryByRole('link', { name: 'Return to WhatsApp' });
  it('opens the link, or is not there', () => {
    render(<ReturnToShop link={LINK} />);
    expect(button()!.getAttribute('href')).toBe(LINK);
    cleanup();
    for (const none of [null, undefined, '']) { render(<ReturnToShop link={none} />); expect(button()).toBeNull(); }
  });
  it('payment success keeps the exact chat and its fallback (point 23)', () => {
    render(<ReturnToWhatsApp phone="+234 801 234" />);
    expect(button()!.getAttribute('href')).toBe('https://wa.me/234801234');
    cleanup();
    vi.stubEnv('NEXT_PUBLIC_WHATSAPP_NUMBER_US', ''); vi.stubEnv('NEXT_PUBLIC_WHATSAPP_NUMBER_NG', '');
    render(<ReturnToWhatsApp />);
    expect(button()!.getAttribute('href')).toBe('https://wa.me/12029226251');
    const page = readFileSync('app/payment-success/page.tsx', 'utf8');
    expect(page).toContain('{!webOrderId && !exactOriginFailed && (!isWebChannel || hasPhone) && <ReturnToWhatsApp phone={businessPhone} />}');
  });

  const stub = (body: unknown) => vi.stubGlobal('fetch', vi.fn(async () => new Response(JSON.stringify(body))));
  const stay = { reference_code: 'WA-RS-1', business_name: 'K', property_name: 'F', property_address: 'A', check_in: '2026-12-01', check_out: '2026-12-02', nights: 1, guests: 1, nightly_rate: '1', total: '1', deposit: null, status: 'confirmed', subscription_tier: 'free' };
  const ticket = { ticket_code: 'T', event_name: 'Show', event_date: '2026-12-01', event_time: null, venue: 'V', guest_name: 'Ada', ticket_number: 1, total_tickets: 1, reference_code: 'R', status: 'valid', scanned_at: null, scanned_by: null, image_url: null };
  const PAGES: Array<[string, (link: string | null) => Promise<void>]> = [
    ['stay', async (return_link) => { stub({ stay: { ...stay, return_link } }); render(<StayPage />); await screen.findByText('WA-RS-1'); }],
    ['ticket', async (return_link) => { stub({ ticket: { ...ticket, return_link } }); render(<TicketPage />); await screen.findAllByText('Show'); }],
    ['document', async (return_link) => {
      stub({ url: 'https://files.test/f.png', title: 'Report', businessName: 'K', return_link });
      render(<DocPage />);
      fireEvent.change(document.querySelector('input')!, { target: { value: '1234' } });
      fireEvent.click(screen.getByRole('button'));
      await screen.findByText('Report');
    }],
    ['signed contract', async (return_link) => { stub({ id: 'c', title: 'Contract', signer_name: 'Ada', business_name: 'K', status: 'signed', signed_at: '2026-11-01T00:00:00Z', has_pdf: false, subscription_tier: 'free', return_link }); render(<SignPage />); await screen.findAllByText(/Contract/); }],
  ];
  it.each(PAGES)('%s page: the shop link', async (_name, open) => {
    await open(LINK);
    expect(button()!.getAttribute('href')).toBe(LINK);
    expect(document.body.innerHTML).not.toContain('wa.me');
  });
  it.each(PAGES)('%s page: no link, no button, no number', async (_name, open) => {
    await open(null);
    expect(button()).toBeNull();
    expect(document.body.innerHTML).not.toMatch(/wa\.me|12029226251/);
  });
  it('invoice, form, recurring and all three contract places use it; only payment success uses a number', () => {
    const src = (p: string) => readFileSync(p, 'utf8');
    expect(src('app/invoice/[token]/page.tsx')).toContain('<ReturnToShop link={invoice.return_link} />');
    expect(src('app/form/[token]/page.tsx')).toContain('<ReturnToShop link={form?.return_link} />');
    expect(src('app/sign/[token]/page.tsx').match(/<ReturnToShop link=\{contract\?\.return_link\} \/>/g)).toHaveLength(3);
    expect(src('app/recurring/[slug]/page.tsx')).toContain('<ReturnToShop link={returnLink} />');
    for (const p of ['doc/[token]', 'sign/[token]', 'stays/[code]', 'tickets/[code]', 'invoice/[token]', 'form/[token]', 'recurring/[slug]']) {
      expect(src(`app/${p}/page.tsx`)).not.toContain('ReturnToWhatsApp');
    }
  });
});
