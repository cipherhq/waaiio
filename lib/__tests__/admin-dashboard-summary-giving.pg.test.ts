/**
 * Admin Dashboard route on real PostgreSQL 17 (a clone of the catalog oracle's
 * database): donations for support and operations (requirements r5: S3b,
 * S15b, F37(c), F46; Owner 2026-12-06 "Yes, block on server").
 *
 *   counts   a Giving booking is left out of bookings and "active in period"
 *            for support and operations, counted for admin and finance; a
 *            donation-scope read error fails the part, never counts donations
 *   failed   failed payments today: admin and finance count every one; support
 *   today    and operations read pages of 50 (at most 5) with donations removed;
 *            260 failed today, 30 of them donations, gives "250+" (capped)
 *   latest   support and operations never see a donation; when the whole first
 *            page is donations they read page 2 and get the newest
 *            non-donations in order; with 5 pages that are all donations they
 *            get 0 rows and "more", and no 6th page is read; the dashboard keys
 *            only
 *   payments the Payments route's list, on the same shared list function
 *   route    (S15b): support and operations get admin's rows with every
 *            donation removed, in the same order, with the Payments fields
 *
 * The real route, the real Supabase-shaped client on PostgreSQL as service_role.
 * The clock is fixed in 2033 so nothing else in the database is "today".
 * Fails, never skips, without a disposable local database.
 */
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { randomUUID } from 'node:crypto';
import pg from 'pg';
import { NextRequest } from 'next/server';

const s = vi.hoisted(() => ({ role: 'admin', db: null as unknown, log: [] as string[], failTable: '' }));
vi.mock('@/lib/supabase/service', () => ({ createServiceClient: () => s.db }));
vi.mock('@/lib/admin-auth', () => ({ requirePlatformAdmin: async () => ({ id: 'a', userId: 'a', role: s.role, aal: 'aal2', sessionId: 's' }) }));
vi.mock('@/lib/logger', () => ({ logger: { withContext: () => ({ error: () => {}, warn: () => {}, info: () => {} }) } }));

import { GET } from '@/app/api/admin/dashboard-summary/route';
import { GET as PAYMENTS_GET } from '@/app/api/admin/payments/route';
import { resetDashboardCache } from '@/lib/admin/dashboard-cache';
import { DASHBOARD_PAYMENT_KEYS } from '@/lib/admin/payments-list';
import { createPgSupabase } from './helpers/pg-supabase';
import { hostedGrants } from './fixtures/refund-fix-world';

const url = process.env.TEST_DATABASE_URL;
if (!url) throw new Error('TEST_DATABASE_URL is required for the admin dashboard donation tests');
if (!['localhost', '127.0.0.1', '[::1]'].includes(new URL(url).hostname)) throw new Error('Disposable local PostgreSQL required');

const NOW = '2033-06-15T12:00:00.000Z';
const owner = randomUUID(), shop = randomUUID(), church = randomUUID(), giving = randomUUID(), cut = randomUUID(), campaign = randomUUID();
const givingBooking = randomUUID(), cutBooking = randomUUID();
let pool: pg.Pool;
const q = async <T = Record<string, unknown>>(text: string, values: unknown[] = []) => (await pool.query(text, values)).rows as T[];

const call = async (part: string, role: string) => {
  s.role = role; resetDashboardCache();
  const res = await GET(new NextRequest(`https://staging.waaiio.com/api/admin/dashboard-summary?part=${part}&period=today&tz=UTC`));
  return { status: res.status, body: await res.json() };
};
const paymentReads = () => s.log.filter(l => l === 'select:payments').length;

/** `n` payments at the given second offsets before NOW (newest first by offset). */
async function payments(n: number, o: { status: string; donation: (i: number) => boolean; startSec: number; biz?: string }) {
  await q(`INSERT INTO public.payments (id, business_id, campaign_id, amount, currency, gateway, gateway_reference, status, created_at)
    SELECT gen_random_uuid(), $1, CASE WHEN g = ANY($2::int[]) THEN $3::uuid END, 1000, 'NGN', 'paystack', 'm592g-' || gen_random_uuid(),
           $4::payment_status, $5::timestamptz - (($6 + g) * interval '1 second')
      FROM generate_series(1, $7) g`,
  [o.biz ?? shop, Array.from({ length: n }, (_, i) => i + 1).filter(i => o.donation(i)), campaign, o.status, NOW, o.startSec, n]);
}

beforeAll(async () => {
  pool = new pg.Pool({ connectionString: url, max: 6 });
  const [{ v }] = await q<{ v: number }>(`SELECT current_setting('server_version_num')::int AS v`);
  if (v < 170000 && process.env.M592_ALLOW_PG16 !== '1') throw new Error('PostgreSQL 17 required (production runs 17)');
  await hostedGrants(pool);
  s.db = createPgSupabase(pool, s.log, undefined, table => table === s.failTable);
  await q(`ALTER TABLE auth.users DISABLE TRIGGER ALL`);
  await q(`INSERT INTO auth.users (id) VALUES ($1) ON CONFLICT DO NOTHING`, [owner]);
  await q(`ALTER TABLE auth.users ENABLE TRIGGER ALL`);
  await q(`INSERT INTO public.profiles (id, email) VALUES ($1, $2) ON CONFLICT DO NOTHING`, [owner, `m592g-${owner}@test.local`]);
  for (const [id, name, category] of [[shop, 'Salon', 'salon'], [church, 'Church', 'church']]) {
    await q(`INSERT INTO public.businesses (id, owner_id, name, slug, address, city, phone, status, subscription_tier, country_code, category, payout_mode)
      VALUES ($1, $2, $3, $4, '1 St', 'Lagos', '+2348000000593', 'active', 'free', 'NG', $5, 'platform_managed')`, [id, owner, name, `m592g-${id}`, category]);
  }
  // Column sets copied from inserts that already pass on a full replay in CI:
  // services as acc-216-object-authorization-db, bookings as the refund-fix World
  // fixture (catalog-oracle job), campaigns as merchant-alerts-562-db.
  await q(`INSERT INTO public.services (id, business_id, name, service_type, billing_type, is_active, price, duration_minutes, deposit_amount)
    VALUES ($1, $2, 'Offering', 'giving', 'one_time', true, 0, 30, 0), ($3, $4, 'Cut', 'appointment', 'one_time', true, 5000, 30, 0)`, [giving, church, cut, shop]);
  await q(`INSERT INTO public.campaigns (id, business_id, title) VALUES ($1, $2, 'Roof')`, [campaign, church]);
  for (const [id, biz, svc] of [[givingBooking, church, giving], [cutBooking, shop, cut]]) {
    await q(`INSERT INTO public.bookings (id, reference_code, business_id, service_id, user_id, date, time, party_size, status,
        deposit_status, deposit_amount, total_amount, guest_phone, created_at)
      VALUES ($1::uuid, 'B' || left($1::text, 8), $2, $3, $4, '2033-06-15', '10:00', 1, 'confirmed', 'paid', 500, 500, '+2348012345678', $5)`,
    [id, biz, svc, owner, NOW.replace('12:00', '09:00')]);
  }
  // A successful donation for the Giving booking today (the church is active only through donations).
  await q(`INSERT INTO public.payments (id, business_id, booking_id, amount, currency, gateway, gateway_reference, status, created_at)
    VALUES (gen_random_uuid(), $1, $2, 500, 'NGN', 'paystack', 'm592g-give', 'success', $3)`, [church, givingBooking, NOW.replace('12:00', '09:30')]);
  vi.useFakeTimers({ toFake: ['Date'] }); vi.setSystemTime(new Date(NOW));
});
afterEach(() => { s.failTable = ''; s.log.length = 0; });
afterAll(async () => { vi.useRealTimers(); await pool?.end(); });

describe('counts leave donations out for support and operations (S3b)', () => {
  it('admin and finance count the Giving booking and the church; support and operations do not', async () => {
    for (const role of ['admin', 'finance']) {
      const { body } = await call('counts', role);
      expect(body.bookings.count).toBe(2);
      expect(body.shops.active_in_period.count).toBe(2);
    }
    for (const role of ['support', 'operations']) {
      const { body } = await call('counts', role);
      expect(body.bookings.count).toBe(1);
      expect(body.shops.active_in_period.count).toBe(1);
      expect(body.customers).toBeUndefined();
    }
  });

  it('a donation-scope read error fails the part rather than counting donations', async () => {
    s.failTable = 'services';
    expect((await call('counts', 'support')).status).toBe(503);
  });
});

describe('kept widgets leave donations out for support and operations (S3b, F23)', () => {
  it('booking channels: support and operations do not count the Giving booking', async () => {
    // Both fixture bookings are WhatsApp (the column default).
    const admin = (await call('counts', 'admin')).body.booking_channels;
    for (const role of ['finance']) expect((await call('counts', role)).body.booking_channels).toEqual(admin);
    for (const role of ['support', 'operations']) {
      const own = (await call('counts', role)).body.booking_channels;
      expect(own).toEqual({ whatsapp: admin.whatsapp - 1, web: admin.web });
    }
  });

  it('by category: the church shows its Giving booking and donation for admin/finance only', async () => {
    for (const role of ['admin', 'finance']) {
      const church = (await call('kept', role)).body.by_category.find((c: { category: string }) => c.category === 'church');
      expect(church).toMatchObject({ shops: 1, bookings: 1, payments: [{ currency: 'NGN', amount: 500 }] });
    }
    for (const role of ['support', 'operations']) {
      const church = (await call('kept', role)).body.by_category.find((c: { category: string }) => c.category === 'church');
      expect(church).toEqual({ category: 'church', shops: 1, bookings: 0 });
    }
  });

  it('active bot sessions: operations leave out a session in a crowdfunding step; admin counts it', async () => {
    await q(`INSERT INTO public.bot_sessions (whatsapp_number, current_step, session_data, is_active, updated_at)
      VALUES ('+2348000000594', 'enter_donation_amount', '{}'::jsonb, true, now()), ('+2348000000595', 'select_capability', '{}'::jsonb, true, now())`);
    const admin = (await call('counts', 'admin')).body.bot_sessions_active;
    const ops = (await call('counts', 'operations')).body.bot_sessions_active;
    expect(admin).toBeGreaterThanOrEqual(2);
    expect(ops).toBe(admin - 1);
    for (const role of ['support', 'finance']) expect((await call('counts', role)).body.bot_sessions_active).toBeUndefined();
  });
});

describe('failed payments today (F37(c))', () => {
  it('260 failed today, 30 donations: admin/finance 260; support/ops "250+" from 5 pages of 50, never a smaller exact number', async () => {
    await payments(260, { status: 'failed', donation: i => i % 8 === 0 && i <= 240, startSec: 0 });
    for (const role of ['admin', 'finance']) expect((await call('action', role)).body.items.failed_payments_today).toEqual({ count: 260, capped: false });
    for (const role of ['support', 'operations']) {
      s.log.length = 0;
      const item = (await call('action', role)).body.items.failed_payments_today;
      expect(item.capped).toBe(true);
      expect(item.count).toBeLessThan(250);
      expect(paymentReads()).toBe(5);
    }
  });
});

describe('latest payments (F46, S15b)', () => {
  it('support and operations never see a donation; dashboard keys only', async () => {
    for (const role of ['support', 'operations']) {
      const { body } = await call('latest', role);
      expect(body.data).toHaveLength(10);
      const ids = body.data.map((p: { id: string }) => p.id);
      const donations = await q(`SELECT id FROM public.payments WHERE id = ANY($1::uuid[]) AND campaign_id IS NOT NULL`, [ids]);
      expect(donations).toEqual([]);
      for (const row of body.data) expect(Object.keys(row).sort()).toEqual([...DASHBOARD_PAYMENT_KEYS].sort());
    }
  });

  it('a first page of donations: support reads page 2 and gets the newest non-donations in order; admin sees the donations', async () => {
    // 60 donations newer than every other row (NOW+40s..NOW+99s), so page 1 (50 rows) is all donations.
    await payments(60, { status: 'success', donation: () => true, startSec: -100, biz: church });
    const expected = (await q<{ id: string }>(`SELECT id FROM public.payments
      WHERE campaign_id IS NULL AND booking_id IS DISTINCT FROM $1 ORDER BY created_at DESC, id DESC LIMIT 10`, [givingBooking])).map(r => r.id);
    for (const role of ['support', 'operations']) {
      s.log.length = 0;
      const { body } = await call('latest', role);
      expect(body.data.map((p: { id: string }) => p.id)).toEqual(expected);
      expect(body.more).toBe(true);
      expect(paymentReads()).toBe(2);
    }
    const newest = (await q<{ id: string }>(`SELECT id FROM public.payments ORDER BY created_at DESC, id DESC LIMIT 10`)).map(r => r.id);
    expect((await call('latest', 'admin')).body.data.map((p: { id: string }) => p.id)).toEqual(newest);
  });

  it('5 newest pages all donations: support gets 0 rows and "more", reading no 6th page; admin sees them', async () => {
    // 251 newer donation payments (in the future of every other row), so pages 1-5 are all donations.
    await payments(251, { status: 'success', donation: () => true, startSec: -400, biz: church });
    for (const role of ['support', 'operations']) {
      s.log.length = 0;
      const { body } = await call('latest', role);
      expect(body.data).toEqual([]);
      expect(body.more).toBe(true);
      expect(paymentReads()).toBe(5);
    }
    const admin = (await call('latest', 'admin')).body;
    expect(admin.data).toHaveLength(10);
    expect(JSON.stringify(admin.data)).not.toMatch(/campaign_id|user_id|gateway_reference/);
  });
});

describe('Payments route list on the shared list function (S15b)', () => {
  const list = async (role: string) => {
    s.role = role;
    const res = await PAYMENTS_GET(new NextRequest('https://staging.waaiio.com/api/admin/payments'));
    expect(res.status).toBe(200);
    return res.json() as Promise<{ data: Array<Record<string, unknown> & { id: string }>; truncated: boolean }>;
  };

  it('support and operations get admin\'s rows with every donation removed, in order, with the Payments fields', async () => {
    const admin = await list('admin');
    const donations = new Set((await q<{ id: string }>(`SELECT id FROM public.payments WHERE campaign_id IS NOT NULL OR booking_id = $1`, [givingBooking])).map(r => r.id));
    const adminIds = admin.data.map(p => p.id);
    expect(adminIds.some(id => donations.has(id))).toBe(true);
    for (const role of ['support', 'operations']) {
      const own = await list(role);
      expect(own.data.map(p => p.id)).toEqual(adminIds.filter(id => !donations.has(id)));
      expect(own.truncated).toBe(admin.truncated);
      for (const row of own.data) {
        expect(row).toHaveProperty('gateway_reference');
        expect(row).toHaveProperty('ref');
        expect(row).not.toHaveProperty('user_id');
        expect(row).not.toHaveProperty('campaign_id');
      }
    }
  });
});
