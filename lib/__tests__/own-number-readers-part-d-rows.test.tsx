// @vitest-environment jsdom
/**
 * Own number S4 part D (D2, AC8): reader rows kept as they are, tested for a real own-number shop
 * (wa_method 'transfer', channel_type 'dedicated', connection_method 'embedded_signup').
 *
 * Row 4  property/[id] page: the booking button opens the own number with the property message. With no usable
 *        own row it uses the shop's own listed number, never a shared number. Blocked is not read (contract §5).
 * Row 6  dashboard QR page: an own-number row counts as connected; the QR is the shop link and no routing code
 *        is shown; with no channel the "not connected" warning shows and no shared number is used.
 * Row 8  trial-activation cron: an own-number shop with its number is picked up; one with no number is not.
 * Row 10 promotions/template-status: an own-number shop is business-owned, read with its own key; with no
 *        usable key or row the answer is "unavailable", never the shared number's templates.
 *
 * Real pages and route handlers. Database: helpers/memory-db.ts (applies filters), except the cron, whose
 * PostgREST filters are applied by the small store below.
 */
import React from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { NextRequest } from 'next/server';
import { createMemoryDb } from './helpers/memory-db';

const H = vi.hoisted(() => {
  process.env.TOKEN_ENCRYPTION_KEY = 'cd'.repeat(32);
  return {
    db: null as unknown,
    business: {} as Record<string, unknown>,
    browserRows: [] as Array<Record<string, unknown>>,
    publicShared: null as Record<string, unknown> | null,
    metaKeys: [] as string[],
    templates: [] as Array<Record<string, unknown>>,
  };
});
vi.mock('@/lib/supabase/service', () => ({ createServiceClient: () => H.db }));
vi.mock('@/lib/supabase/server', () => ({
  createClient: async () => ({ auth: { getUser: async () => ({ data: { user: { id: 'owner' } } }) } }),
}));
vi.mock('@/lib/capabilities/api-guard', () => ({ requireCapability: async () => ({ allowed: true }) }));
vi.mock('@/lib/rate-limit', () => ({ getSharedRedis: () => null, rateLimitResponseAsync: async () => null, getRateLimitKey: () => 'k' }));
vi.mock('@/lib/logger', () => {
  const l = { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() };
  return { logger: { ...l, withContext: () => l } };
});
vi.mock('@/lib/observability/report-failure', () => ({ reportFailure: vi.fn() }));
/** Meta is never called: the resolver's client is replaced, and records which key it was given. */
vi.mock('@/lib/channels/meta-cloud', () => ({
  MetaCloudService: class {
    constructor(config: { accessToken: string }) { H.metaKeys.push(config.accessToken); }
    async getTemplates() { return { data: H.templates }; }
  },
}));
// QR page (browser): the owner reads its own dedicated row from the base table (RLS), shared rows from the view.
vi.mock('@/components/dashboard/DashboardProvider', () => ({ useBusiness: () => H.business }));
vi.mock('@/lib/supabase/client', () => ({
  createClient: () => ({
    from: () => {
      const filters: Array<[string, unknown]> = [];
      const q: Record<string, unknown> = {};
      q.select = () => q;
      q.eq = (col: string, val: unknown) => { filters.push([col, val]); return q; };
      q.limit = () => q;
      q.maybeSingle = async () => ({ data: H.browserRows.find(r => filters.every(([c, v]) => r[c] === v)) ?? null, error: null });
      return q;
    },
  }),
}));
vi.mock('@/lib/supabase/safe-view-query', () => ({ queryChannelsPublic: async () => ({ data: H.publicShared, error: null }) }));
vi.mock('next/navigation', () => ({ useSearchParams: () => new URLSearchParams(), notFound: () => { throw new Error('notFound'); } }));
vi.mock('@/components/ui/StyledQRCode', () => ({ StyledQRCode: ({ value }: { value: string }) => <div data-testid="qr-value" data-value={value} /> }));
vi.mock('@/components/dashboard/PageHelp', () => ({ PageHelp: () => null }));
vi.mock('next/image', () => ({ default: () => null }));
vi.mock('next/link', () => ({ default: ({ href, children }: { href: string; children: React.ReactNode }) => <a href={href}>{children}</a> }));

import { encryptToken } from '@/lib/encryption';

type Row = Record<string, unknown>;
const SHOP = '11111111-1111-4111-8111-111111111111';
const OWN = '22222222-2222-4222-8222-222222222222';
const SHARED = '33333333-3333-4333-8333-333333333333';
const OWN_DIGITS = '2349011112222';
const SHARED_DIGITS = '2348000000000';
const LISTED = '2348077776666';

const sharedRow = (over: Row = {}): Row => ({
  id: SHARED, business_id: null, channel_type: 'shared', connection_method: null, phone_number: SHARED_DIGITS,
  is_active: true, connection_status: 'active', country_code: 'NG', provider: 'meta_cloud', phone_number_id: 'shared-pnid',
  meta_access_token: null, ...over,
});
const ownRow = (over: Row = {}): Row => ({
  id: OWN, business_id: SHOP, channel_type: 'dedicated', connection_method: 'embedded_signup', phone_number: OWN_DIGITS,
  is_active: true, connection_status: 'active', country_code: 'NG', provider: 'meta_cloud', phone_number_id: 'own-pnid',
  meta_access_token: encryptToken('own-key'), ...over,
});
const shop = (over: Row = {}): Row => ({
  id: SHOP, name: 'Ayo', slug: 'ayo', logo_url: null, phone: LISTED, whatsapp_number: null, status: 'active',
  messaging_suspended: false, country_code: 'NG', bot_code: 'AYO', wa_method: 'transfer', subscription_tier: 'free',
  assigned_channel_id: OWN, whatsapp_channel_id: OWN, ...over,
});
const sharedShop = (over: Row = {}): Row => shop({ wa_method: 'shared', assigned_channel_id: SHARED, whatsapp_channel_id: null, ...over });

const NO_CHANNEL: Array<[string, Row, Row[]]> = [
  ['no pointer, no own row', { assigned_channel_id: null, whatsapp_channel_id: null }, [sharedRow()]],
  ['own row switched off', {}, [sharedRow(), ownRow({ is_active: false })]],
];

beforeEach(() => {
  vi.stubEnv('NEXT_PUBLIC_APP_URL', 'https://www.waaiio.com');
  vi.stubEnv('WAAIIO_ENVIRONMENT', 'production');
  H.metaKeys = [];
  H.templates = [];
});
afterEach(() => { cleanup(); vi.unstubAllEnvs(); });

// ── Row 4: property page ─────────────────────────────────────────────

async function propertyLinks(business: Row, channels: Row[], health: Row[] = []) {
  H.db = createMemoryDb({
    properties: [{
      id: 'p1', name: 'Sea View', description: 'Nice', property_type: 'apartment', price: 100, deposit_amount: 0,
      max_guests: 2, bedrooms: 1, bathrooms: 1, amenities: [], photos: [], address: 'Lagos', is_active: true,
      business_id: SHOP, businesses: business,
    }],
    property_blocked_dates: [], reservations: [], whatsapp_channels: channels, own_number_health: health,
  });
  const { default: PropertyPage } = await import('@/app/property/[id]/page');
  render(await PropertyPage({ params: Promise.resolve({ id: 'p1' }) }));
  return [...document.querySelectorAll('a[href*="wa.me"]')].map(a => a.getAttribute('href') as string);
}
const MESSAGE = `?text=${encodeURIComponent("Hi, I'd like to book Sea View")}`;

describe('row 4: property page booking button', () => {
  it('shared shop: unchanged, the shared number with the property message', async () => {
    const links = await propertyLinks(sharedShop(), [sharedRow()]);
    expect(links.length).toBeGreaterThan(0);
    for (const l of links) expect(l).toBe(`https://wa.me/${SHARED_DIGITS}${MESSAGE}`);
  });

  it('own number: its own number with the property message', async () => {
    const links = await propertyLinks(shop(), [sharedRow(), ownRow()]);
    expect(links.length).toBeGreaterThan(0);
    for (const l of links) expect(l).toBe(`https://wa.me/${OWN_DIGITS}${MESSAGE}`);
  });

  it('own number blocked: still its own number (the page does not read the blocked state; contract §5 follow-up)', async () => {
    const links = await propertyLinks(shop(), [sharedRow(), ownRow()], [{ channel_id: OWN, status: 'blocked' }]);
    for (const l of links) expect(l).toBe(`https://wa.me/${OWN_DIGITS}${MESSAGE}`);
  });

  it.each(NO_CHANNEL)('own number with no usable channel (%s): the shop\'s listed number, never a shared number', async (_l, over, rows) => {
    const links = await propertyLinks(shop(over), rows);
    expect(links.length).toBeGreaterThan(0);
    for (const l of links) {
      expect(l).toBe(`https://wa.me/${LISTED}${MESSAGE}`);
      expect(l).not.toContain(SHARED_DIGITS);
    }
  });
});

// ── Row 6: dashboard QR page ─────────────────────────────────────────

async function showQr(business: Row, browserRows: Row[], publicShared: Row | null) {
  H.business = business;
  H.browserRows = browserRows;
  H.publicShared = publicShared;
  const { default: QRCodePage } = await import('@/app/dashboard/qr-code/page');
  render(<QRCodePage />);
}
const qrValues = () => screen.getAllByTestId('qr-value').map(el => el.getAttribute('data-value'));

describe('row 6: dashboard QR page', () => {
  it('own number: connected, the QR is the shop link, no routing code', async () => {
    await showQr(shop(), [ownRow()], null);
    await waitFor(() => expect(qrValues().length).toBeGreaterThan(0));
    await waitFor(() => expect(screen.queryByTestId('no-whatsapp-channel')).toBeNull());
    for (const v of qrValues()) expect(v).toBe(`https://www.waaiio.com/m/${SHOP}`);
    expect(screen.queryByText('WhatsApp routing code')).toBeNull();
    expect(document.body.innerHTML).not.toContain(OWN_DIGITS);
  });

  it('own number, queue template: ready, opens the queue after Send', async () => {
    await showQr({ ...shop(), capabilities: ['queue'] }, [ownRow()], null);
    fireEvent.click(screen.getByRole('button', { name: /Scan to Join Queue/i }));
    const guidance = await screen.findByTestId('queue-join-guidance');
    expect(guidance.textContent).toContain('The customer taps Send in WhatsApp to open the queue entry.');
    expect(guidance.textContent).toContain('Scanning alone does not add them to the queue.');
    expect(screen.queryByTestId('queue-setup-guidance')).toBeNull();
    expect(qrValues().length).toBeGreaterThan(0);
    for (const v of qrValues()) expect(v).toBe(`https://www.waaiio.com/m/${SHOP}/queue`);
  });

  it.each(NO_CHANNEL)('own number with no usable channel (%s): "not connected" warning, no shared number', async (_l, over, rows) => {
    await showQr(shop(over), rows.filter(r => r.channel_type === 'dedicated'), null);
    const warning = await screen.findByTestId('no-whatsapp-channel');
    expect(warning.textContent).toContain("WhatsApp isn't connected yet");
    expect(document.body.innerHTML).not.toContain(SHARED_DIGITS);
  });

  it('shared shop: unchanged, the routing code shows', async () => {
    await showQr(sharedShop(), [], { id: SHARED });
    await screen.findByText('WhatsApp routing code');
    expect(screen.getByText('AYO')).toBeTruthy();
  });
});

// ── Row 8: trial-activation cron ─────────────────────────────────────

/** Applies the cron's PostgREST filters: eq, is null, and or() of not.is.null / eq / ->> is.null / ->> neq. */
function cronStore(rows: Row[]) {
  const value = (r: Row, col: string) => {
    const [base, key] = col.split('->>');
    const v = key ? (r[base] as Row | null | undefined)?.[key] : r[base];
    return v === undefined ? null : v;
  };
  const term = (t: string) => {
    const m = /^(.+?)\.(not\.is|is|eq|neq)\.(.+)$/.exec(t);
    if (!m) throw new Error(`unsupported or() term ${t}`);
    const [, col, op, val] = m;
    return (r: Row) => {
      const v = value(r, col);
      if (op === 'not.is') return v !== null;
      if (op === 'is') return v === null;
      if (op === 'eq') return String(v) === val;
      return v === null ? false : String(v) !== val; // SQL: NULL <> 'true' is not true
    };
  };
  const rpc = vi.fn(async (name: string, _args?: unknown) => (name === 'activate_trial_if_eligible'
    ? { data: { activated: true }, error: null } : { data: [], error: null }));
  return {
    rpc,
    from: () => {
      const preds: Array<(r: Row) => boolean> = [];
      const q: Record<string, unknown> = {};
      q.select = () => q;
      q.eq = (c: string, v: unknown) => { preds.push(r => value(r, c) === v); return q; };
      q.is = (c: string) => { preds.push(r => value(r, c) === null); return q; };
      q.or = (expr: string) => { const ts = expr.split(',').map(term); preds.push(r => ts.some(t => t(r))); return q; };
      q.order = () => q;
      q.limit = async () => ({ data: rows.filter(r => preds.every(p => p(r))).map(r => ({ id: r.id, name: r.name })), error: null });
      return q;
    },
  };
}

describe('row 8: trial-activation cron picks own-number shops by their number', () => {
  const runCron = async (rows: Row[]) => {
    const store = cronStore(rows);
    H.db = store;
    vi.stubEnv('CRON_SECRET', 'cron-secret');
    const { GET } = await import('@/app/api/cron/trial-activation/route');
    const res = await GET(new NextRequest('https://www.waaiio.com/api/cron/trial-activation', { headers: { authorization: 'Bearer cron-secret' } }));
    expect(res.status).toBe(200);
    return store.rpc.mock.calls.filter(c => c[0] === 'activate_trial_if_eligible').map(c => (c[1] as { p_business_id: string }).p_business_id);
  };
  const base = { subscription_tier: 'free', status: 'active', trial_ends_at: null, metadata: {} };

  it('own number connected: picked up for its trial', async () => {
    expect(await runCron([{ ...base, ...shop() }])).toEqual([SHOP]);
  });

  it('own number with no number: not picked up (and never given a shared number here)', async () => {
    expect(await runCron([{ ...base, ...shop({ assigned_channel_id: null, whatsapp_channel_id: null }) }])).toEqual([]);
  });

  it('shared shop: unchanged, picked up; a shop marked ineligible is not', async () => {
    expect(await runCron([
      { ...base, ...sharedShop() },
      { ...base, ...shop({ id: 'other' }), metadata: { trial_ineligible: 'true' } },
    ])).toEqual([SHOP]);
  });
});

// ── Row 10: promotions/template-status ───────────────────────────────

async function templateStatus(business: Row, channels: Row[]) {
  H.db = createMemoryDb({ businesses: [business], whatsapp_channels: channels });
  const { GET } = await import('@/app/api/promotions/template-status/route');
  return (await GET(new NextRequest(`https://www.waaiio.com/api/promotions/template-status?businessId=${SHOP}`))).json();
}

describe('row 10: promotions template status', () => {
  it('own number: business-owned, read from its own account with its own key', async () => {
    H.templates = [{ name: 'promo_pickup_verification_v2', language: 'en_US', status: 'APPROVED' }];
    const body = await templateStatus(shop(), [sharedRow(), ownRow()]);
    expect(body).toMatchObject({ status: 'ready', managed: false });
    expect(H.metaKeys).toEqual(['own-key']);
  });

  it('own number, template missing: the business-owned wording', async () => {
    const body = await templateStatus(shop(), [sharedRow(), ownRow()]);
    expect(body).toMatchObject({ status: 'provisioning_required', managed: false });
    expect(body.message).toContain('Contact support for template review and approval');
  });

  it.each([
    ...NO_CHANNEL,
    ['own row with no key', {}, [sharedRow(), ownRow({ meta_access_token: null })]] as [string, Row, Row[]],
  ])('own number with no usable channel (%s): unavailable, never the shared number\'s templates', async (_l, over, rows) => {
    H.templates = [{ name: 'promo_pickup_verification_v2', language: 'en_US', status: 'APPROVED' }];
    const body = await templateStatus(shop(over), rows);
    expect(body.status).toBe('unavailable');
    expect(H.metaKeys).toEqual([]);
  });

  it('shared shop: unchanged, managed', async () => {
    vi.stubEnv('META_CLOUD_ACCESS_TOKEN', 'platform-key');
    H.templates = [{ name: 'promo_pickup_verification_v2', language: 'en_US', status: 'APPROVED' }];
    const body = await templateStatus(sharedShop(), [sharedRow()]);
    expect(body).toMatchObject({ status: 'ready', managed: true });
  });
});
