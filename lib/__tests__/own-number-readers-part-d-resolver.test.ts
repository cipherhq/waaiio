/**
 * Own number S4 part D (D2): reader rows kept as they are, tested for an own-number shop.
 *
 * Row 5 (RSVP, join-event, partner/events, invite-optin, forms/whatsapp): each takes the number from
 * ChannelResolver.resolveByBusinessId. Run here through the real /forms/whatsapp/[token] route and the real
 * resolver: own number → that number; no usable channel → no link, never a shared number. Blocked is not
 * read on these deep links (contract §5 follow-up), so the own number is still given.
 *
 * Row 9 (forms/public, invoices/public): the "Return to WhatsApp" button is the shop link (waaiio.com/m/CODE)
 * for own, blocked and no-channel shops alike. Shared shops unchanged.
 *
 * Real route handlers on an in-memory database that applies filters (helpers/memory-db.ts).
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { NextRequest } from 'next/server';
import { createMemoryDb } from './helpers/memory-db';

const H = vi.hoisted(() => {
  process.env.TOKEN_ENCRYPTION_KEY = 'cd'.repeat(32);
  return { db: null as unknown };
});
vi.mock('@/lib/supabase/service', () => ({ createServiceClient: () => H.db }));
vi.mock('@/lib/rate-limit', () => ({ getSharedRedis: () => null, rateLimitResponseAsync: async () => null, getRateLimitKey: () => 'k' }));
vi.mock('@/lib/logger', () => {
  const l = { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() };
  return { logger: { ...l, withContext: () => l } };
});
vi.mock('@/lib/whatsapp-forms/release-gate', () => ({ nativeFormsEnabled: () => true }));
vi.mock('@/lib/whatsapp-forms/runtime', () => ({ loadCurrentPublication: async () => ({ id: 'pub' }) }));

import { encryptToken } from '@/lib/encryption';

type Row = Record<string, unknown>;
const SHOP = '11111111-1111-4111-8111-111111111111';
const OWN = '22222222-2222-4222-8222-222222222222';
const SHARED = '33333333-3333-4333-8333-333333333333';
const OWN_DIGITS = '2349011112222';
const SHARED_DIGITS = '2348000000000';
const TOKEN = 'formtok123';

const sharedRow = (over: Row = {}): Row => ({
  id: SHARED, business_id: null, channel_type: 'shared', connection_method: null, phone_number: SHARED_DIGITS,
  is_active: true, connection_status: 'active', country_code: 'NG', provider: 'meta_cloud', phone_number_id: 'shared-pnid', ...over,
});
const ownRow = (over: Row = {}): Row => ({
  id: OWN, business_id: SHOP, channel_type: 'dedicated', connection_method: 'embedded_signup', phone_number: OWN_DIGITS,
  is_active: true, connection_status: 'active', country_code: 'NG', provider: 'meta_cloud', phone_number_id: 'pnid',
  meta_access_token: encryptToken('own-key'), ...over,
});
const shop = (over: Row = {}): Row => ({
  id: SHOP, name: 'Ayo', phone: '2348099999999', logo_url: null, subscription_tier: 'free', status: 'active',
  messaging_suspended: false, country_code: 'NG', bot_code: 'AYO', wa_method: 'transfer',
  assigned_channel_id: OWN, whatsapp_channel_id: OWN, ...over,
});
const sharedShop = (over: Row = {}): Row => shop({ wa_method: 'shared', assigned_channel_id: SHARED, whatsapp_channel_id: null, ...over });

function seed(tables: Record<string, Row[]>) {
  H.db = createMemoryDb({
    own_number_health: [],
    forms: [{ id: 'f1', token: TOKEN, business_id: SHOP, is_active: true, title: 'Sign up', description: null, fields: [], settings: {} }],
    invoices: [{ id: 'i1', token: 'invtok', business_id: SHOP, status: 'paid', invoice_items: [] }],
    ...tables,
  });
}

beforeEach(() => { vi.stubEnv('NEXT_PUBLIC_APP_URL', 'https://www.waaiio.com'); vi.stubEnv('WAAIIO_ENVIRONMENT', 'production'); });
afterEach(() => vi.unstubAllEnvs());

const NO_CHANNEL: Array<[string, Row, Row[]]> = [
  ['no pointer, no own row', { assigned_channel_id: null, whatsapp_channel_id: null }, [sharedRow()]],
  ['own row switched off', {}, [sharedRow(), ownRow({ is_active: false })]],
  ['own row with no key', {}, [sharedRow(), ownRow({ meta_access_token: null })]],
];

// ── Row 5: resolver number with a token ──────────────────────────────

async function formDeepLink() {
  const { GET } = await import('@/app/forms/whatsapp/[token]/route');
  return GET(new Request(`https://www.waaiio.com/forms/whatsapp/${TOKEN}`), { params: Promise.resolve({ token: TOKEN }) });
}

describe('row 5: deep links that take the resolver number (forms/whatsapp as the route under test)', () => {
  it('shared shop: unchanged, the shared number', async () => {
    seed({ businesses: [sharedShop()], whatsapp_channels: [sharedRow()] });
    const res = await formDeepLink();
    expect(res.status).toBe(302);
    expect(res.headers.get('location')).toMatch(new RegExp(`^https://wa\\.me/${SHARED_DIGITS}\\?text=`));
  });

  it('own number: its own number, with the form token', async () => {
    seed({ businesses: [shop()], whatsapp_channels: [sharedRow(), ownRow()] });
    const res = await formDeepLink();
    expect(res.status).toBe(302);
    expect(res.headers.get('location')).toMatch(new RegExp(`^https://wa\\.me/${OWN_DIGITS}\\?text=.*${TOKEN}`));
  });

  it('own number blocked: still its own number (deep links do not read the blocked state; contract §5 follow-up)', async () => {
    seed({ businesses: [shop()], whatsapp_channels: [sharedRow(), ownRow()], own_number_health: [{ channel_id: OWN, status: 'blocked' }] });
    expect((await formDeepLink()).headers.get('location')).toContain(`wa.me/${OWN_DIGITS}`);
  });

  it.each(NO_CHANNEL)('own number with no usable channel (%s): not available, never the shared number', async (_l, over, rows) => {
    seed({ businesses: [shop(over)], whatsapp_channels: rows });
    const res = await formDeepLink();
    expect(res.status).toBe(404);
    expect(res.headers.get('location')).toBeNull();
  });
});

// ── Row 9: Return to WhatsApp on public forms and invoices ───────────

async function returnLinks() {
  const forms = await import('@/app/api/forms/public/[token]/route');
  const invoices = await import('@/app/api/invoices/public/[token]/route');
  const f = await (await forms.GET(new NextRequest(`http://localhost/api/forms/public/${TOKEN}`), { params: Promise.resolve({ token: TOKEN }) })).json();
  const i = await (await invoices.GET(new NextRequest('http://localhost/api/invoices/public/invtok'), { params: Promise.resolve({ token: 'invtok' }) })).json();
  return [f.return_link, i.return_link] as Array<string | null>;
}

describe('row 9: Return to WhatsApp on public forms and invoices', () => {
  it('shared shop: unchanged, the shop link', async () => {
    seed({ businesses: [sharedShop()], whatsapp_channels: [sharedRow()] });
    expect(await returnLinks()).toEqual(['https://www.waaiio.com/m/AYO', 'https://www.waaiio.com/m/AYO']);
  });

  it.each<[string, Row, Row[], Row[]]>([
    ['own number', {}, [sharedRow(), ownRow()], []],
    ['own number blocked', {}, [sharedRow(), ownRow()], [{ channel_id: OWN, status: 'blocked' }]],
    ...NO_CHANNEL.map(([l, over, rows]) => [`no usable channel (${l})`, over, rows, []] as [string, Row, Row[], Row[]]),
  ])('%s: the shop link, never a number', async (_l, over, rows, health) => {
    seed({ businesses: [shop(over)], whatsapp_channels: rows, own_number_health: health });
    for (const link of await returnLinks()) {
      expect(link).toBe('https://www.waaiio.com/m/AYO');
    }
  });
});
