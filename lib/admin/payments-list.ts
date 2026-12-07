/**
 * The admin payments list, shared by the Payments route and the admin
 * Dashboard (requirements r5, S15b). Moved out of
 * app/api/admin/payments/route.ts unchanged (readIn, enrichPayments,
 * visibleTo), so the Payments route's output stays byte-identical.
 *
 * The Dashboard reads newest payments in small pages (`listPayments`): pages of
 * 50, at most 5, until it has what it wants, with donations removed for roles
 * that do not see Giving. It never reads a 6th page and never fakes a full
 * list: it returns what it found and whether more may exist.
 */
import type { createServiceClient } from '@/lib/supabase/service';
import { chunk } from '@/lib/admin-paid-summary';
import { donationPaymentIds } from '@/lib/admin-giving-scope';
import {
  ADMIN_BUSINESS_LOOKUP_FIELDS,
  ADMIN_PAYMENT_LINK_BOOKING_FIELDS,
  ADMIN_PAYMENT_LINK_ORDER_FIELDS,
  ADMIN_PAYMENT_LINK_STAY_FIELDS,
} from '@/lib/admin-staff-read-fields';

type Db = ReturnType<typeof createServiceClient>;
type Row = Record<string, unknown>;
export type Payment = Row & { id: string; business_id: string | null; booking_id: string | null; order_id: string | null; reservation_id: string | null; user_id: string | null; campaign_id?: string | null; gateway_reference: string | null; currency: string | null };

export async function readIn<T>(db: Db, table: string, fields: string, ids: string[], key = 'id'): Promise<T[]> {
  const out: T[] = [];
  for (const part of chunk([...new Set(ids.filter(Boolean))])) {
    const result = await db.from(table).select(fields).in(key, part);
    if (result.error || !result.data) throw new Error(`${table} read failed`);
    out.push(...(result.data as unknown as T[]));
  }
  return out;
}

/** Shop name and category, and the linked booking / order / stay reference, for each payment. */
export async function enrichPayments(db: Db, payments: Payment[]) {
  const ids = (k: keyof Payment) => payments.map(p => p[k]).filter((v): v is string => typeof v === 'string');
  const [bookings, orders, stays] = await Promise.all([
    readIn<Row & { id: string; business_id: string | null; reference_code: string | null }>(db, 'bookings', ADMIN_PAYMENT_LINK_BOOKING_FIELDS, ids('booking_id')),
    readIn<Row & { id: string; business_id: string | null; reference_code: string | null }>(db, 'orders', ADMIN_PAYMENT_LINK_ORDER_FIELDS, ids('order_id')),
    readIn<Row & { id: string; business_id: string | null; reference_code: string | null }>(db, 'reservations', ADMIN_PAYMENT_LINK_STAY_FIELDS, ids('reservation_id')),
  ]);
  const byId = <T extends { id: string }>(rows: T[]) => new Map(rows.map(r => [r.id, r]));
  const b = byId(bookings), o = byId(orders), s = byId(stays);
  const shopOf = (p: Payment) => p.business_id || (p.booking_id && b.get(p.booking_id)?.business_id) || (p.order_id && o.get(p.order_id)?.business_id)
    || (p.reservation_id && s.get(p.reservation_id)?.business_id) || null;
  const shops = new Map((await readIn<{ id: string; name: string | null; category: string | null }>(db, 'businesses', ADMIN_BUSINESS_LOOKUP_FIELDS,
    payments.map(shopOf).filter((v): v is string => !!v))).map(x => [x.id, x]));
  const links = { b, o, s };
  return {
    links,
    rows: payments.map(p => {
      const shop = shopOf(p);
      const linked = (p.booking_id && b.get(p.booking_id)) || (p.order_id && o.get(p.order_id)) || (p.reservation_id && s.get(p.reservation_id)) || null;
      // The account id and campaign link are read only to work things out, never returned.
      const { user_id: _user, campaign_id: _campaign, ...rest } = p;
      void _user; void _campaign;
      return {
        ...rest,
        business_id: shop,
        business_name: shop ? shops.get(shop)?.name || 'Unknown' : 'Unknown',
        business_category: shop ? shops.get(shop)?.category ?? null : null,
        // As the page showed before: the linked reference, else the provider reference's tail, else the id.
        ref: (linked && linked.reference_code) || p.gateway_reference?.slice(-12) || p.id.slice(0, 8),
      };
    }),
  };
}

/** For roles that do not see Giving: every row that is not a donation. */
export async function visibleTo<T extends { id: string }>(db: Db, rows: T[], payments: Payment[]): Promise<T[]> {
  const donations = await donationPaymentIds(db, payments);
  return rows.filter(r => !donations.has(r.id));
}

/**
 * Read only to resolve the shop and the donation filter; the Dashboard shape
 * never returns campaign_id, booking_id, order_id, reservation_id, user_id,
 * gateway_reference or any customer field.
 */
export const DASHBOARD_PAYMENT_READ_FIELDS = 'id,business_id,booking_id,order_id,reservation_id,campaign_id,amount,refund_amount,currency,status,created_at';
/** Exactly what the Dashboard's latest payments return (S15b, S18). */
export const DASHBOARD_PAYMENT_KEYS = ['id', 'created_at', 'status', 'amount', 'refund_amount', 'currency', 'business_id', 'business_name'] as const;
export type DashboardPayment = Record<(typeof DASHBOARD_PAYMENT_KEYS)[number], unknown>;

/**
 * Newest payments (created_at desc, id desc), `pageSize` at a time from
 * `offset`, at most `maxPages` pages, until `want` visible rows are found. For
 * roles that do not see Giving, donations are removed before counting. `more`
 * is true when rows beyond what was read may exist (the Dashboard shows "250+"
 * or "See all"; the Payments page shows `truncated`). A failed read throws.
 *
 * The one list read of both the Payments route (`fields` =
 * ADMIN_PAYMENT_LIST_FIELDS, one page of 999 from `offset`) and the Dashboard
 * (pages of 50, at most 5): S15b.
 */
export async function listPayments(db: Db, opts: {
  hideGiving: boolean; pageSize?: number; maxPages?: number; want?: number;
  status?: string; since?: string; fields?: string; offset?: number;
}): Promise<{ rows: Payment[]; more: boolean }> {
  const pageSize = opts.pageSize ?? 50, maxPages = opts.maxPages ?? 5, want = opts.want ?? Infinity;
  const fields = opts.fields ?? DASHBOARD_PAYMENT_READ_FIELDS, offset = opts.offset ?? 0;
  const found: Payment[] = [];
  for (let page = 0; page < maxPages; page++) {
    let q = db.from('payments').select(fields);
    if (opts.status) q = q.eq('status', opts.status);
    if (opts.since) q = q.gte('created_at', opts.since);
    // One extra row tells whether another page exists, without reading it.
    const start = offset + page * pageSize;
    const result = await q.order('created_at', { ascending: false }).order('id', { ascending: false })
      .range(start, start + pageSize);
    if (result.error || !result.data) throw new Error('payments read failed');
    const all = result.data as unknown as Payment[];
    const batch = all.slice(0, pageSize);
    const visible = opts.hideGiving ? await visibleTo(db, batch, batch) : batch;
    found.push(...visible);
    if (found.length >= want) return { rows: found.slice(0, want), more: found.length > want || all.length > pageSize };
    if (all.length <= pageSize) return { rows: found, more: false };
  }
  return { rows: found, more: true };
}

/** The Dashboard shape of payments: only DASHBOARD_PAYMENT_KEYS, with the shop's name. */
export async function dashboardPayments(db: Db, payments: Payment[]): Promise<DashboardPayment[]> {
  const { rows } = await enrichPayments(db, payments);
  return rows.map(r => Object.fromEntries(DASHBOARD_PAYMENT_KEYS.map(k => [k, (r as Row)[k] ?? null])) as DashboardPayment);
}
