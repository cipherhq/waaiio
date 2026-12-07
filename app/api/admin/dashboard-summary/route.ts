import { NextRequest, NextResponse } from 'next/server';
import { requirePlatformAdmin } from '@/lib/admin-auth';
import { createServiceClient } from '@/lib/supabase/service';
import { adminCorsHeaders } from '@/lib/admin-cors';
import { logger } from '@/lib/logger';
import { givingServiceIds, seesGiving } from '@/lib/admin-giving-scope';
import { chunk } from '@/lib/admin-paid-summary';
import { canonicalTimeZone, isDashboardPeriod, isoOrNull, periodWindows, trend, weeklyRange, type DashboardPeriod, type Window } from '@/lib/admin/dashboard-periods';
import { currencyKey, moneyCards, readPlatformMoney, topShops, weeklySeries } from '@/lib/admin/platform-money';
import { dashboardPayments, listPayments, readIn } from '@/lib/admin/payments-list';
import { owedSummary } from '@/lib/payouts/owed-summary';
import { cached } from '@/lib/admin/dashboard-cache';
import { toCents } from '@/shared/reseller-money';

export const dynamic = 'force-dynamic';

/**
 * GET /api/admin/dashboard-summary?period=<key>&tz=<IANA>&part=<part>
 * (admin Dashboard requirements r5: S2, S2a, S3a, S3b, S5, S8, S15, S15b, S16).
 *
 * Read only, service client on the server. A part or widget a role may not see
 * is absent from the answer, never zeroed. For support and operations every
 * widget leaves out donations (payments, Giving bookings).
 *
 *   counts  all roles: shops, live, suspended, new shops, bookings, orders and
 *           active shops in the period (with the previous period and trend);
 *           customer records for admin and finance.
 *   action  the "Needs your action" counts, each for its roles; snapshot counts,
 *           so no trend. Failed payments today, for support and operations,
 *           are read in pages of 50 (at most 5) with donations removed.
 *   money   admin and finance only (Owner Q4 A): per-currency revenue (fees +
 *           plans; messaging not checked yet), reseller share, customer
 *           payments, previous period and trends, weekly series, top shops,
 *           payout records waiting and refunds waiting. 5-minute server cache;
 *           `refresh=1` reads again (at most every 30 s).
 *   owed    admin and finance only: owed to shops now (the Finance sum);
 *           5-minute server cache; `refresh=1` reads again (at most every 30 s).
 *   latest  all roles: up to 10 newest payments, no customer fields.
 */

const ROLES = ['admin', 'support', 'finance', 'operations'] as const;
const PARTS = ['counts', 'action', 'money', 'owed', 'latest'] as const;
type Part = (typeof PARTS)[number];
const MONEY_ROLES = new Set(['admin', 'finance']);
// PostgREST answers at most 1,000 rows a page; more than 50 pages is "too large" (S5, F27).
const PAGE = 1000;
const MAX_PAGES = 50;

type Db = ReturnType<typeof createServiceClient>;

class TooLarge extends Error {}

const headers = (request: NextRequest) => ({
  ...adminCorsHeaders(request.headers.get('origin'), 'GET, OPTIONS'),
  'Cache-Control': 'no-store',
  Vary: 'Origin',
});

export async function OPTIONS(request: NextRequest) {
  return new NextResponse(null, { status: 204, headers: headers(request) });
}

/** Restricts a query to [from, to) on created_at. */
// eslint-disable-next-line @typescript-eslint/no-explicit-any
function inWindow(q: any, w: Window): any {
  const out = w.from === null ? q : q.gte('created_at', new Date(w.from).toISOString());
  return out.lt('created_at', new Date(w.to).toISOString());
}

/** An exact head count; a failed read throws. */
async function headCount(db: Db, table: string, build: (q: any) => any = q => q): Promise<number> { // eslint-disable-line @typescript-eslint/no-explicit-any
  const result = await build(db.from(table).select('id', { count: 'exact', head: true }));
  if (result.error || typeof result.count !== 'number') throw new Error(`${table} count failed`);
  return result.count;
}

/** Every row of a paged read, ordered by id; more than MAX_PAGES pages throws TooLarge. */
async function allRows<T>(db: Db, table: string, fields: string, build: (q: any) => any): Promise<T[]> { // eslint-disable-line @typescript-eslint/no-explicit-any
  const out: T[] = [];
  for (let page = 0; ; page++) {
    if (page >= MAX_PAGES) throw new TooLarge(table);
    const result = await build(db.from(table).select(fields)).order('id', { ascending: true }).range(page * PAGE, page * PAGE + PAGE - 1);
    if (result.error || !Array.isArray(result.data)) throw new Error(`${table} read failed`);
    out.push(...(result.data as T[]));
    if (result.data.length < PAGE) return out;
  }
}

const withTrend = (count: number, previous: number | null) => ({ count, previous, trend: trend(count, previous) });

/** Bookings in a window; for roles that do not see Giving, Giving bookings are left out. */
async function bookingsIn(db: Db, w: Window, hideGiving: boolean) {
  const rows = await allRows<{ business_id: string | null; service_id: string | null }>(db, 'bookings', 'id,business_id,service_id', q => inWindow(q, w));
  if (!hideGiving) return rows;
  const giving = await givingServiceIds(db, rows.map(r => r.service_id));
  return rows.filter(r => !r.service_id || !giving.has(r.service_id));
}

/**
 * Bookings in a window, as exact head counts. For roles that do not see Giving:
 * all bookings minus those for a giving service (the ids are read in full; a
 * failed read throws, so donations are never counted by mistake).
 */
async function bookingCount(db: Db, w: Window, hideGiving: boolean): Promise<number> {
  const all = await headCount(db, 'bookings', q => inWindow(q, w));
  if (!hideGiving) return all;
  const giving = (await allRows<{ id: string }>(db, 'services', 'id', q => q.eq('service_type', 'giving'))).map(r => r.id);
  let givingBookings = 0;
  for (const ids of chunk(giving)) givingBookings += await headCount(db, 'bookings', q => inWindow(q.in('service_id', ids), w));
  return all - givingBookings;
}

/** Shops with at least one booking, order or (admin/finance) successful payment in the window (Owner Q6 A). */
async function activeShops(db: Db, w: Window, hideGiving: boolean): Promise<number> {
  const ids = new Set<string>();
  for (const b of await bookingsIn(db, w, hideGiving)) if (b.business_id) ids.add(b.business_id);
  for (const o of await allRows<{ business_id: string | null }>(db, 'orders', 'id,business_id', q => inWindow(q, w))) if (o.business_id) ids.add(o.business_id);
  if (!hideGiving) {
    for (const p of await allRows<{ business_id: string | null }>(db, 'payments', 'id,business_id', q => inWindow(q.eq('status', 'success'), w))) {
      if (p.business_id) ids.add(p.business_id);
    }
  }
  return ids.size;
}

async function counts(db: Db, role: string, cur: Window, prev: Window | null, cacheKey: string, now: number) {
  const hideGiving = !seesGiving(role);
  const [total, live, suspended, newShops, newShopsPrev, orders, ordersPrev] = await Promise.all([
    headCount(db, 'businesses'),
    headCount(db, 'businesses', q => q.eq('status', 'active')),
    headCount(db, 'businesses', q => q.eq('status', 'suspended')),
    headCount(db, 'businesses', q => inWindow(q, cur)),
    prev ? headCount(db, 'businesses', q => inWindow(q, prev)) : null,
    headCount(db, 'orders', q => inWindow(q, cur)),
    prev ? headCount(db, 'orders', q => inWindow(q, prev)) : null,
  ]);
  // Admin and finance: exact head counts. Support and operations: Giving bookings removed from the rows.
  const bookings = await bookingCount(db, cur, hideGiving);
  const bookingsPrev = prev ? await bookingCount(db, prev, hideGiving) : null;
  let active: ReturnType<typeof withTrend> | { error: 'too_large' };
  try {
    const { value } = await cached(`active|${cacheKey}`, now, false, async () => ({
      now: await activeShops(db, cur, hideGiving),
      prev: prev ? await activeShops(db, prev, hideGiving) : null,
    }));
    active = withTrend(value.now, value.prev);
  } catch (e) {
    if (!(e instanceof TooLarge)) throw e;
    active = { error: 'too_large' };
  }
  const body: Record<string, unknown> = {
    shops: { total, live, suspended, new: withTrend(newShops, newShopsPrev), active_in_period: active },
    bookings: withTrend(bookings, bookingsPrev),
    orders: withTrend(orders, ordersPrev),
  };
  if (MONEY_ROLES.has(role)) {
    // Owner Q6 A asks for unique people by phone, with this fallback: customer
    // records are written by several paths (bot, language offer, email capture,
    // post-completion, the M165 trigger) whose phone formats are not proven to
    // be one form, so the count is of customer records (S20).
    const [records, newRecords, newRecordsPrev] = await Promise.all([
      headCount(db, 'customer_profiles'),
      headCount(db, 'customer_profiles', q => inWindow(q, cur)),
      prev ? headCount(db, 'customer_profiles', q => inWindow(q, prev)) : null,
    ]);
    body.customers = { basis: 'records', total: records, new: withTrend(newRecords, newRecordsPrev) };
  }
  return body;
}

async function action(db: Db, role: string, tz: string, now: number) {
  const items: Record<string, unknown> = {};
  const moneyRole = MONEY_ROLES.has(role);
  const shopsRole = role !== 'finance';
  if (moneyRole) {
    items.refunds_needing_approval = await headCount(db, 'refunds', q => q.eq('status', 'awaiting_approval'));
    items.held_payouts = await headCount(db, 'business_payouts', q => q.eq('status', 'held'));
    items.flagged_payouts = await headCount(db, 'business_payouts', q => q.neq('flags', '[]'));
  }
  if (shopsRole) {
    // Demo shops are left out, as the Accounts page does (case-sensitive).
    items.shops_waiting_approval = await headCount(db, 'businesses', q => q.eq('status', 'pending')
      .not('name', 'like', 'Test %').or('bot_code.is.null,bot_code.not.like.test-%'));
    items.unverified_live_shops = await headCount(db, 'businesses', q => q.eq('verification_level', 'unverified').eq('status', 'active'));
  }
  if (role === 'admin') items.pending_verification_documents = await headCount(db, 'business_documents', q => q.eq('status', 'pending'));
  const today = periodWindows('today', tz, now).current;
  const since = new Date(today.from as number).toISOString();
  if (seesGiving(role)) {
    items.failed_payments_today = { count: await headCount(db, 'payments', q => q.eq('status', 'failed').gte('created_at', since)), capped: false };
  } else {
    const { rows, more } = await listPayments(db, { hideGiving: true, status: 'failed', since });
    items.failed_payments_today = { count: rows.length, capped: more };
  }
  return { items, today_from: since };
}

/** Per-currency count and amount, in cents; NULL or invalid currency is its own line. */
function perCurrency<T>(rows: T[], currencyOf: (r: T) => unknown, amountOf: (r: T) => unknown) {
  const m = new Map<string | null, { count: number; cents: number }>();
  for (const r of rows) {
    const k = currencyKey(currencyOf(r));
    const v = m.get(k) ?? { count: 0, cents: 0 };
    v.count += 1; v.cents += toCents(amountOf(r));
    m.set(k, v);
  }
  return [...m.entries()]
    .sort(([a], [b]) => (a === null ? 1 : b === null ? -1 : a.localeCompare(b)))
    .map(([currency, v]) => ({ currency, count: v.count, amount: v.cents / 100 }));
}

async function money(db: Db, period: DashboardPeriod, tz: string, cur: Window, prev: Window | null, now: number) {
  const week = weeklyRange(period, cur, tz, now);
  const [current, previous, series] = await Promise.all([
    readPlatformMoney(db, { window: cur, tz, topShops: 5 }),
    prev ? readPlatformMoney(db, { window: prev, tz }) : null,
    readPlatformMoney(db, { window: { from: week.from, to: week.to }, tz, bucket: 'week' }),
  ]);
  const [pending, held, flagged, refunds] = await Promise.all([
    allRows<{ net_amount: unknown; currency: unknown }>(db, 'business_payouts', 'id,net_amount,currency', q => q.eq('status', 'pending')),
    headCount(db, 'business_payouts', q => q.eq('status', 'held')),
    headCount(db, 'business_payouts', q => q.neq('flags', '[]')),
    allRows<{ amount: unknown; payment_id: string }>(db, 'refunds', 'id,amount,payment_id', q => q.eq('status', 'awaiting_approval')),
  ]);
  const refundCurrency = new Map((await readIn<{ id: string; currency: string | null }>(db, 'payments', 'id,currency', refunds.map(r => r.payment_id))).map(p => [p.id, p.currency]));
  return {
    ...moneyCards(current, previous),
    messaging_status: 'not_checked',
    weekly: { from: new Date(week.from).toISOString(), weeks: week.weeks, series: weeklySeries(series, week.weeks) },
    top_shops: topShops(current),
    payouts_waiting: { pending: perCurrency(pending, r => r.currency, r => r.net_amount), held, flagged },
    refunds_waiting: { count: refunds.length, by_currency: perCurrency(refunds, r => refundCurrency.get(r.payment_id), r => r.amount) },
  };
}

export async function GET(request: NextRequest) {
  const respond = (body: unknown, status = 200) => NextResponse.json(body, { status, headers: headers(request) });
  const admin = await requirePlatformAdmin(request, { requiredRole: [...ROLES] });
  if (!admin) return respond({ error: 'Unauthorized' }, 403);
  const params = request.nextUrl.searchParams;
  const period = params.get('period'), part = params.get('part');
  if (!isDashboardPeriod(period)) return respond({ error: 'Invalid period' }, 400);
  const tz = canonicalTimeZone(params.get('tz'));
  if (!tz) return respond({ error: 'Invalid time zone' }, 400);
  if (!(PARTS as readonly string[]).includes(part ?? '')) return respond({ error: 'Invalid part' }, 400);
  const role = admin.role;
  if ((part === 'money' || part === 'owed') && !MONEY_ROLES.has(role)) return respond({ error: 'Admins and finance only' }, 403);

  const now = Date.now();
  const { current, previous } = periodWindows(period, tz, now);
  const meta = { part, period, tz, role, from: isoOrNull(current.from), to: isoOrNull(current.to),
    previous: previous ? { from: isoOrNull(previous.from), to: isoOrNull(previous.to) } : null };
  const cacheKey = `${role}|${period}|${tz}`;
  const refresh = params.get('refresh') === '1';
  try {
    const db = createServiceClient();
    switch (part as Part) {
      case 'counts':
        return respond({ ...meta, updated_at: new Date(now).toISOString(), ...(await counts(db, role, current, previous, cacheKey, now)) });
      case 'action':
        return respond({ ...meta, updated_at: new Date(now).toISOString(), ...(await action(db, role, tz, now)) });
      // Cached parts answer with the window they were worked out for.
      case 'money': {
        const { value, at } = await cached(`money|${cacheKey}`, now, refresh,
          async () => ({ meta, body: await money(db, period, tz, current, previous, now) }));
        return respond({ ...value.meta, updated_at: new Date(at).toISOString(), ...value.body });
      }
      case 'owed': {
        const { value, at } = await cached(`owed|${cacheKey}`, now, refresh, async () => {
          const owed = await owedSummary(db);
          return { meta, body: { ...owed, refused_count: owed.refused.length } };
        });
        return respond({ ...value.meta, updated_at: new Date(at).toISOString(), ...value.body });
      }
      case 'latest': {
        const { rows, more } = await listPayments(db, { hideGiving: !seesGiving(role), want: 10 });
        return respond({ ...meta, updated_at: new Date(now).toISOString(), data: await dashboardPayments(db, rows), more });
      }
    }
  } catch (error) {
    logger.withContext({ op: 'admin.dashboard_summary', part, step: error instanceof Error ? error.message : 'unknown' })
      .error('[ADMIN] Dashboard summary failed');
    return respond({ error: "Couldn't load this. Try again." }, 503);
  }
}
