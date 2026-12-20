// @vitest-environment jsdom
/**
 * Own number S4 part D (D1, D2): customer links on check-in, the public directory and the /m link page.
 *
 * Owner rule: customer links use the shop's Waaiio link (waaiio.com/m/CODE). An own-number shop never gets a
 * direct wa.me link and never a shared number. The /m page shows the blocked and not-connected messages.
 * Shared shops: output unchanged.
 *
 * Runs the real route handlers on an in-memory database that applies filters (helpers/memory-db.ts).
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { cleanup, render, screen, waitFor } from '@testing-library/react';
import { NextRequest } from 'next/server';
import { createMemoryDb, type MemoryDb } from './helpers/memory-db';

const H = vi.hoisted(() => ({ db: null as unknown }));
vi.mock('@/lib/supabase/service', () => ({ createServiceClient: () => H.db }));
vi.mock('@/lib/rate-limit', () => ({ getSharedRedis: () => null, rateLimitResponseAsync: async () => null, getRateLimitKey: () => 'k' }));
vi.mock('@/lib/logger', () => {
  const l = { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() };
  return { logger: { ...l, withContext: () => l } };
});
vi.mock('@/lib/customer-block', () => ({ webCheckoutBlocked: async () => false, customerBlockedResponse: () => new Response(null, { status: 403 }) }));
vi.mock('@/lib/channels/own-number-open', () => ({ ownNumberOpenToEveryone: async () => false }));
vi.mock('@/lib/marketplace/search', () => ({
  loadDirectoryHiddenIds: async () => [],
  searchMarketplace: async () => ({ ok: true, results: [{ businessId: SHOP, name: 'Ayo fixture', countryCode: 'NG', botCode: 'AYO', category: 'salon' }] }),
}));

type Row = Record<string, unknown>;
const SHOP = '11111111-1111-4111-8111-111111111111';
const OWN = '22222222-2222-4222-8222-222222222222';
const SHARED = '33333333-3333-4333-8333-333333333333';
const OWN_DIGITS = '2349011112222';
const SHARED_DIGITS = '2348000000000';
const SHOP_LINK = 'https://www.waaiio.com/m/AYO';

const sharedRow = (over: Row = {}): Row => ({
  id: SHARED, business_id: null, channel_type: 'shared', connection_method: null, phone_number: SHARED_DIGITS,
  is_active: true, connection_status: 'active', country_code: 'NG', ...over,
});
const ownRow = (over: Row = {}): Row => ({
  id: OWN, business_id: SHOP, channel_type: 'dedicated', connection_method: 'embedded_signup', phone_number: OWN_DIGITS,
  is_active: true, connection_status: 'active', country_code: 'NG', ...over,
});
const shop = (over: Row = {}): Row => ({
  id: SHOP, name: 'Ayo', phone: '2348099999999', status: 'active', messaging_suspended: false, country_code: 'NG',
  bot_code: 'AYO', wa_method: 'transfer', assigned_channel_id: OWN, whatsapp_channel_id: OWN, ...over,
});
const sharedShop = (over: Row = {}): Row => shop({ wa_method: 'shared', assigned_channel_id: SHARED, whatsapp_channel_id: null, ...over });

let db: MemoryDb;
function seed(tables: Record<string, Row[]>) {
  db = createMemoryDb({ attendance_log: [], own_number_health: [], ...tables });
  H.db = db;
}

beforeEach(() => {
  vi.stubEnv('NEXT_PUBLIC_APP_URL', 'https://www.waaiio.com');
  vi.stubEnv('WAAIIO_ENVIRONMENT', 'production');
});
afterEach(() => { cleanup(); vi.unstubAllEnvs(); vi.unstubAllGlobals(); });

// ── Check-in ─────────────────────────────────────────────────────────

async function checkIn(body: Row = {}) {
  const { POST } = await import('@/app/api/checkin/route');
  const res = await POST(new NextRequest('http://localhost/api/checkin', {
    method: 'POST', body: JSON.stringify({ business_id: SHOP, customer_name: 'Ada', ...body }),
  }));
  return res.json() as Promise<{ wa_link: string; already_checked_in?: boolean }>;
}

describe('check-in link (api/checkin)', () => {
  it('shared shop: unchanged, the shared number with the shop code', async () => {
    seed({ businesses: [sharedShop()], whatsapp_channels: [sharedRow()] });
    expect((await checkIn()).wa_link).toBe(`https://wa.me/${SHARED_DIGITS}?text=AYO`);
  });

  it('own number: the shop link, not the number', async () => {
    seed({ businesses: [shop()], whatsapp_channels: [sharedRow(), ownRow()] });
    const { wa_link } = await checkIn();
    expect(wa_link).toBe(SHOP_LINK);
    expect(wa_link).not.toContain('wa.me');
  });

  it('own number, already checked in today: the shop link too', async () => {
    seed({ businesses: [shop()], whatsapp_channels: [sharedRow(), ownRow()] });
    db.tables.attendance_log.push({ id: 'a1', business_id: SHOP, customer_phone: '2348011112222', checked_in_at: new Date().toISOString() });
    const body = await checkIn({ customer_phone: '2348011112222' });
    expect(body.already_checked_in).toBe(true);
    expect(body.wa_link).toBe(SHOP_LINK);
  });

  it('own number blocked: the shop link (its page says the number is not working)', async () => {
    seed({ businesses: [shop()], whatsapp_channels: [sharedRow(), ownRow()], own_number_health: [{ channel_id: OWN, status: 'blocked' }] });
    expect((await checkIn()).wa_link).toBe(SHOP_LINK);
  });

  it.each([
    ['no own row at all', [sharedRow()]],
    ['own row switched off', [sharedRow(), ownRow({ is_active: false })]],
  ])('own number with no usable channel (%s): the shop link, never the shared number', async (_l, rows) => {
    seed({ businesses: [shop()], whatsapp_channels: rows });
    const { wa_link } = await checkIn();
    expect(wa_link).toBe(SHOP_LINK);
    expect(wa_link).not.toContain(SHARED_DIGITS);
  });

  it('own-number row on a shop not yet marked transfer: still the shop link', async () => {
    seed({ businesses: [shop({ wa_method: null })], whatsapp_channels: [sharedRow(), ownRow()] });
    expect((await checkIn()).wa_link).toBe(SHOP_LINK);
  });

  it('own number without a short code: the permanent /m link', async () => {
    seed({ businesses: [shop({ bot_code: null })], whatsapp_channels: [sharedRow(), ownRow()] });
    expect((await checkIn()).wa_link).toBe(`https://www.waaiio.com/m/${SHOP}`);
  });

  it('other dedicated numbers (not own-number sign-up): unchanged', async () => {
    seed({
      businesses: [shop({ wa_method: 'dedicated' })],
      whatsapp_channels: [sharedRow(), ownRow({ connection_method: 'manual' })],
    });
    expect((await checkIn()).wa_link).toBe(`https://wa.me/${OWN_DIGITS}?text=Hi`);
  });
});

// ── Directory ────────────────────────────────────────────────────────

async function directory() {
  const { GET } = await import('@/app/api/directory/route');
  const data = await (await GET(new NextRequest('https://example.test/api/directory'))).json();
  vi.stubGlobal('fetch', vi.fn().mockResolvedValue({ ok: true, json: async () => data }));
  const { default: DirectoryClient } = await import('@/app/(marketing)/directory/DirectoryClient');
  render(<DirectoryClient />);
  await screen.findByText('Ayo fixture');
  return data as { businesses: Array<Row> };
}

describe('directory link (api/directory + DirectoryClient)', () => {
  const base = { business_capabilities: [], services: [], category_templates: [], countries: [], platform_settings: [] };

  it('shared shop: unchanged, the short shop link', async () => {
    seed({ ...base, businesses: [sharedShop()], whatsapp_channels: [sharedRow()] });
    await directory();
    expect(screen.getByRole('link', { name: /WhatsApp/ }).getAttribute('href')).toBe(SHOP_LINK);
  });

  it('own number: the shop link; the page has no wa.me link and no shared number', async () => {
    seed({ ...base, businesses: [shop()], whatsapp_channels: [sharedRow(), ownRow()] });
    const data = await directory();
    expect(data.businesses[0]).toMatchObject({ wa_method: 'dedicated' });
    expect(screen.getByRole('link', { name: /WhatsApp/ }).getAttribute('href')).toBe(SHOP_LINK);
    expect(document.querySelector('a[href*="wa.me"]')).toBeNull();
    expect(JSON.stringify(data)).not.toContain(SHARED_DIGITS);
  });

  it('own number blocked: still the shop link (its page says the number is not working)', async () => {
    seed({ ...base, businesses: [shop()], whatsapp_channels: [sharedRow(), ownRow()], own_number_health: [{ channel_id: OWN, status: 'blocked' }] });
    await directory();
    expect(screen.getByRole('link', { name: /WhatsApp/ }).getAttribute('href')).toBe(SHOP_LINK);
  });

  it.each([
    ['no pointer', { assigned_channel_id: null, whatsapp_channel_id: null }, [sharedRow()]],
    ['own row switched off', {}, [sharedRow(), ownRow({ is_active: false })]],
  ])('own number with no usable channel (%s): no link and never the shared number', async (_l, over, rows) => {
    seed({ ...base, businesses: [shop(over)], whatsapp_channels: rows });
    const data = await directory();
    await waitFor(() => expect(screen.queryByRole('link', { name: /WhatsApp/ })).toBeNull());
    expect(JSON.stringify(data)).not.toContain(SHARED_DIGITS);
  });
});

// ── The /m link page ─────────────────────────────────────────────────

async function openLink(key = 'AYO') {
  const { GET } = await import('@/app/m/[businessId]/route');
  return GET(new NextRequest(`https://www.waaiio.com/m/${key}`), { params: Promise.resolve({ businessId: key }) });
}

describe('/m/CODE for an own-number shop', () => {
  it('own number: opens the own number with the friendly entry', async () => {
    seed({ businesses: [shop()], whatsapp_channels: [sharedRow(), ownRow()] });
    const res = await openLink();
    expect(res.status).toBe(302);
    expect(decodeURIComponent(res.headers.get('location') ?? '')).toBe(`https://wa.me/${OWN_DIGITS}?text=Hi! I'd like to connect with Ayo. Tap Send to continue. (Ref: AYO)`);
  });

  it('own number blocked: the "not working" page, no number', async () => {
    seed({ businesses: [shop()], whatsapp_channels: [sharedRow(), ownRow()], own_number_health: [{ channel_id: OWN, status: 'blocked' }] });
    const res = await openLink();
    expect(res.status).toBe(503);
    const html = await res.text();
    expect(html).toContain("Ayo&#039;s WhatsApp isn&#039;t working right now. Please try again later.");
    expect(html).not.toContain(OWN_DIGITS);
    expect(html).not.toContain(SHARED_DIGITS);
  });

  it.each([
    ['no pointer', { assigned_channel_id: null, whatsapp_channel_id: null }, [sharedRow()]],
    ['own row switched off', {}, [sharedRow(), ownRow({ is_active: false })]],
  ])('own number with no usable channel (%s): unavailable page, never the shared number', async (_l, over, rows) => {
    seed({ businesses: [shop(over)], whatsapp_channels: rows });
    const res = await openLink();
    expect(res.status).toBe(503);
    expect(res.headers.get('location')).toBeNull();
    expect(await res.text()).not.toContain(SHARED_DIGITS);
  });

  it('shared shop: opens the shared number with the friendly entry and routing code', async () => {
    seed({ businesses: [sharedShop()], whatsapp_channels: [sharedRow()] });
    const res = await openLink();
    expect(res.status).toBe(302);
    expect(decodeURIComponent(res.headers.get('location') ?? '')).toBe(`https://wa.me/${SHARED_DIGITS}?text=Hi! I'd like to connect with Ayo. Tap Send to continue. (Ref: AYO)`);
  });
});
