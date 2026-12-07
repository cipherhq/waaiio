import { NextRequest, NextResponse } from 'next/server';
import { requirePlatformAdmin } from '@/lib/admin-auth';
import { createServiceClient } from '@/lib/supabase/service';
import { adminCorsHeaders } from '@/lib/admin-cors';
import { logger } from '@/lib/logger';
import { CROWDFUNDING_STEPS, givingServiceIds, seesGiving } from '@/lib/admin-giving-scope';
import { chunk } from '@/lib/admin-paid-summary';
import { canonicalTimeZone, isDashboardPeriod, isoOrNull, periodWindows, trend, weekWindows, weeklyRange, type DashboardPeriod, type Window } from '@/lib/admin/dashboard-periods';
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
 *           payments, previous period and trends, weekly series, successful
 *           and failed payments per week (F18, head counts), top shops,
 *           payout records waiting and refunds waiting. 5-minute server cache;
 *           `refresh=1` reads again (at most every 30 s).
 *   owed    admin and finance only: owed to shops now (the Finance sum);
 *           5-minute server cache; `refresh=1` reads again (at most every 30 s).
 *   latest  all roles: up to 10 newest payments, no customer fields.
 *   kept    the kept Dashboard sections that read rows (F23): shops and
 *           bookings per category (payments per currency for admin and
 *           finance only), feature adoption and capability overrides (admin,
 *           operations), AI intent stats (admin). 5-minute server cache.
 *
 * `counts` also carries the kept head counts (F23, F28): open tickets and
 * recent alerts (all roles), booking channels (all roles; Giving bookings
 * left out for support and operations), active bot sessions (admin and
 * operations; crowdfunding steps left out for operations) and users (admin).
 */

const ROLES = ['admin', 'support', 'finance', 'operations'] as const;
const PARTS = ['counts', 'action', 'money', 'owed', 'latest', 'kept'] as const;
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
async function bookingCount(db: Db, w: Window, giving: string[] | null, extra: (q: any) => any = q => q): Promise<number> { // eslint-disable-line @typescript-eslint/no-explicit-any
  const all = await headCount(db, 'bookings', q => inWindow(extra(q), w));
  if (!giving) return all;
  let givingBookings = 0;
  for (const ids of chunk(giving)) givingBookings += await headCount(db, 'bookings', q => inWindow(extra(q).in('service_id', ids), w));
  return all - givingBookings;
}

/** The 5 newest platform alerts with the shop's name (F23; alerts stay visible to every staff role). */
async function recentAlerts(db: Db) {
  const result = await db.from('alerts').select('id,severity,title,business_id,created_at')
    .order('created_at', { ascending: false }).order('id', { ascending: false }).limit(5);
  if (result.error || !Array.isArray(result.data)) throw new Error('alerts read failed');
  const rows = result.data as Array<{ id: string; severity: string | null; title: string | null; business_id: string | null; created_at: string }>;
  const names = new Map((await readIn<{ id: string; name: string | null }>(db, 'businesses', 'id,name', rows.map(r => r.business_id).filter((v): v is string => !!v))).map(b => [b.id, b.name]));
  return rows.map(r => ({ id: r.id, severity: r.severity, title: r.title, created_at: r.created_at, business_name: (r.business_id && names.get(r.business_id)) || null }));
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
  // The giving services are read once per call (null: this role sees Giving).
  const giving = hideGiving ? (await allRows<{ id: string }>(db, 'services', 'id', q => q.eq('service_type', 'giving'))).map(r => r.id) : null;
  const bookings = await bookingCount(db, cur, giving);
  const bookingsPrev = prev ? await bookingCount(db, prev, giving) : null;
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
    tickets_open: await headCount(db, 'support_tickets', q => q.in('status', ['open', 'in_progress', 'waiting'])),
    booking_channels: {
      whatsapp: await bookingCount(db, cur, giving, q => q.eq('channel', 'whatsapp')),
      web: await bookingCount(db, cur, giving, q => q.eq('channel', 'web')),
    },
    alerts_recent: await recentAlerts(db),
  };
  if (role === 'admin' || role === 'operations') {
    // Operations do not see sessions in the crowdfunding steps (S3b), as the query route.
    // All active sessions minus those in a crowdfunding step: two exact head counts.
    const active = await headCount(db, 'bot_sessions', q => q.eq('is_active', true));
    body.bot_sessions_active = hideGiving
      ? active - await headCount(db, 'bot_sessions', q => q.eq('is_active', true).in('current_step', [...CROWDFUNDING_STEPS]))
      : active;
  }
  if (role === 'admin') {
    const [users, newUsers, newUsersPrev] = await Promise.all([
      headCount(db, 'profiles'),
      headCount(db, 'profiles', q => inWindow(q, cur)),
      prev ? headCount(db, 'profiles', q => inWindow(q, prev)) : null,
    ]);
    body.users = { total: users, new: withTrend(newUsers, newUsersPrev) };
  }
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

/**
 * Successful and failed payments per week (F18), as exact head counts on
 * [Monday, next Monday) on the viewer's clock: a count, not money, so every
 * currency is together. Admin and finance only (Q4 A), so donations count, as
 * they do for those roles everywhere. At most 53 weeks x 2 counts, run a few
 * at a time; a failed count throws (no partial chart).
 */
async function weeklyPaymentCounts(db: Db, weeks: readonly string[], tz: string, to: number) {
  const windows = weekWindows(weeks, tz, to);
  const out: Array<{ week: string; success: number; failed: number }> = [];
  for (const group of chunk(windows, 8)) {
    out.push(...await Promise.all(group.map(async w => {
      const [success, failed] = await Promise.all(['success', 'failed'].map(status =>
        headCount(db, 'payments', q => inWindow(q.eq('status', status), { from: w.from, to: w.to }))));
      return { week: w.week, success, failed };
    })));
  }
  return out;
}

async function money(db: Db, period: DashboardPeriod, tz: string, cur: Window, prev: Window | null, now: number) {
  const week = weeklyRange(period, cur, tz, now);
  const [current, previous, series, paymentCounts] = await Promise.all([
    readPlatformMoney(db, { window: cur, tz, topShops: 5 }),
    prev ? readPlatformMoney(db, { window: prev, tz }) : null,
    readPlatformMoney(db, { window: { from: week.from, to: week.to }, tz, bucket: 'week' }),
    weeklyPaymentCounts(db, week.weeks, tz, week.to),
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
    weekly: { from: new Date(week.from).toISOString(), weeks: week.weeks, series: weeklySeries(series, week.weeks), payment_counts: paymentCounts },
    top_shops: topShops(current),
    payouts_waiting: { pending: perCurrency(pending, r => r.currency, r => r.net_amount), held, flagged },
    refunds_waiting: { count: refunds.length, by_currency: perCurrency(refunds, r => refundCurrency.get(r.payment_id), r => r.amount) },
  };
}

/**
 * The kept sections that read rows (F23, F28), each only for the roles in the
 * §3.3 table. Money per category is by the payment's own currency (S4) and
 * only for admin and finance (Q4 A); Giving bookings are left out for support
 * and operations (S3b).
 */
async function kept(db: Db, role: string, cur: Window) {
  const hideGiving = !seesGiving(role);
  const body: Record<string, unknown> = {};
  // Each section on its own: one section over the size cap (S5) says so without hiding the others (F27).
  const section = async (key: string, read: () => Promise<unknown>) => {
    try { body[key] = await read(); } catch (e) {
      if (!(e instanceof TooLarge)) throw e;
      body[key] = { error: 'too_large' };
    }
  };
  await section('by_category', async () => {
    const shops = await allRows<{ id: string; category: string | null }>(db, 'businesses', 'id,category', q => q.eq('status', 'active'));
    const categoryOf = new Map(shops.map(b => [b.id, b.category || 'other']));
    const cats = new Map<string, { shops: number; bookings: number; pay: Array<{ currency: string | null; amount: number }> }>();
    const cat = (c: string) => { let v = cats.get(c); if (!v) cats.set(c, v = { shops: 0, bookings: 0, pay: [] }); return v; };
    for (const b of shops) cat(b.category || 'other').shops += 1;
    for (const b of await bookingsIn(db, cur, hideGiving)) {
      const c = b.business_id ? categoryOf.get(b.business_id) : undefined;
      if (c) cat(c).bookings += 1;
    }
    const money = MONEY_ROLES.has(role);
    if (money) {
      const paid = await allRows<{ business_id: string | null; amount: unknown; refund_amount: unknown; currency: unknown }>(db, 'payments',
        'id,business_id,amount,refund_amount,currency', q => inWindow(q.eq('status', 'success'), cur));
      for (const p of paid) {
        const c = p.business_id ? categoryOf.get(p.business_id) : undefined;
        if (c) cat(c).pay.push({ currency: currencyKey(p.currency), amount: (toCents(p.amount) - toCents(p.refund_amount ?? 0)) / 100 });
      }
    }
    return [...cats.entries()].sort(([a, x], [b, y]) => y.shops - x.shops || a.localeCompare(b)).map(([category, v]) => ({
      category, shops: v.shops, bookings: v.bookings,
      ...(money ? { payments: perCurrency(v.pay, r => r.currency, r => r.amount).map(({ currency, amount }) => ({ currency, amount })) } : {}),
    }));
  });
  if (role === 'admin' || role === 'operations') {
    await section('feature_adoption', async () => {
      const caps = await allRows<{ capability: string }>(db, 'business_capabilities', 'id,capability', q => q.eq('is_enabled', true));
      const per = new Map<string, number>();
      for (const c of caps) per.set(c.capability, (per.get(c.capability) ?? 0) + 1);
      return [...per.entries()].map(([capability, count]) => ({ capability, count }))
        .sort((a, b) => b.count - a.count || a.capability.localeCompare(b.capability));
    });
    await section('capability_overrides', async () => {
      const overrides = await allRows<{ business_id: string | null }>(db, 'capability_overrides', 'id,business_id', q => q);
      return { shops: new Set(overrides.map(o => o.business_id).filter(Boolean)).size };
    });
  }
  if (role === 'admin') {
    // Total and LLM-used are exact head counts; only the average reads rows, so only it can be over the cap.
    const [total, llmUsed] = await Promise.all([
      headCount(db, 'llm_classifications', q => inWindow(q, cur)),
      headCount(db, 'llm_classifications', q => inWindow(q.eq('llm_used', true), cur)),
    ]);
    let average: number | null | { error: 'too_large' } = null;
    try {
      const rows = await allRows<{ confidence: unknown }>(db, 'llm_classifications', 'id,confidence', q => inWindow(q.gt('confidence', 0), cur));
      const values = rows.map(r => Number(r.confidence)).filter(c => Number.isFinite(c) && c > 0);
      average = values.length ? values.reduce((a, b) => a + b, 0) / values.length : null;
    } catch (e) {
      if (!(e instanceof TooLarge)) throw e;
      average = { error: 'too_large' };
    }
    body.ai_intent = { total, llm_used: llmUsed, average_confidence: average };
  }
  return body;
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
      case 'kept': {
        const { value, at } = await cached(`kept|${cacheKey}`, now, refresh, async () => ({ meta, body: await kept(db, role, current) }));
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
