import { NextRequest, NextResponse } from 'next/server';
import { requirePlatformAdmin } from '@/lib/admin-auth';
import { createServiceClient } from '@/lib/supabase/service';
import { adminCorsHeaders } from '@/lib/admin-cors';
import { logger } from '@/lib/logger';
import {
  buildPaidSummaries,
  chunk,
  ENTITY_PAYMENT_COLUMN,
  PACKAGE_REDEMPTION_FIELDS,
  PAID_SUMMARY_PAYMENT_FIELDS,
  PAID_SUMMARY_STATUSES,
  type PaidEntityKind,
  type PaidSummaryPaymentRow,
} from '@/lib/admin-paid-summary';
import { givingBookingIds, hiddenShopIds, seesGiving } from '@/lib/admin-giving-scope';

/**
 * POST /api/admin/paid-summaries — read-only "Paid" figures for the admin panel
 * (admin redesign S12a). Body: { bookingIds?, reservationIds?, orderIds? }, at
 * most 100 ids in total. Returns one summary per id, worked out on the server
 * with the canonical entity-balance rule, so staff whose browser cannot read
 * `payments` still see the real figure instead of 0.
 *
 * Roles: the roles that can open the pages showing Paid (Bookings, Orders,
 * Customers). Read only: SELECTs on `payments` and, for bookings,
 * `package_redemptions`, each with a fixed field list.
 *
 * Support and operations get no figures for records at Giving-category shops
 * (Owner 2026-12-06): those ids, giving bookings at any shop, and ids whose
 * shop is unknown are left out of the reply, as on the list routes. Their
 * shop is read first (`id,business_id`); admin is unchanged.
 */

const ROLES = ['admin', 'support', 'operations'] as const;
const MAX_IDS = 100;
// Below PostgREST's 1,000-row cap, so a short page always means the last page.
const PAGE = 500;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const BODY_KEYS: Record<string, PaidEntityKind> = { bookingIds: 'bookings', reservationIds: 'reservations', orderIds: 'orders' };

const headers = (request: NextRequest) => ({
  ...adminCorsHeaders(request.headers.get('origin'), 'POST, OPTIONS'),
  'Cache-Control': 'no-store',
  Vary: 'Origin',
});

export async function OPTIONS(request: NextRequest) {
  return new NextResponse(null, { status: 204, headers: headers(request) });
}

function parseBody(body: unknown): Record<PaidEntityKind, string[]> | null {
  if (!body || typeof body !== 'object' || Array.isArray(body)) return null;
  const out: Record<PaidEntityKind, string[]> = { bookings: [], reservations: [], orders: [] };
  for (const [key, value] of Object.entries(body as Record<string, unknown>)) {
    if (!Object.hasOwn(BODY_KEYS, key)) return null;
    const kind = BODY_KEYS[key];
    if (!Array.isArray(value) || value.some(v => typeof v !== 'string' || !UUID.test(v))) return null;
    out[kind] = [...new Set((value as string[]).map(v => v.toLowerCase()))];
  }
  const total = out.bookings.length + out.reservations.length + out.orders.length;
  return total === 0 || total > MAX_IDS ? null : out;
}

export async function POST(request: NextRequest) {
  const respond = (body: unknown, status = 200) => NextResponse.json(body, { status, headers: headers(request) });
  const admin = await requirePlatformAdmin(request, { requiredRole: [...ROLES] });
  if (!admin) return respond({ error: 'Unauthorized' }, 403);

  let raw: unknown;
  try { raw = await request.json(); } catch { return respond({ error: 'Invalid request' }, 400); }
  const ids = parseBody(raw);
  if (!ids) return respond({ error: `Send 1 to ${MAX_IDS} booking, stay or order ids` }, 400);

  try {
    const db = createServiceClient();
    const data: Record<PaidEntityKind, Record<string, unknown>> = { bookings: {}, reservations: {}, orders: {} };
    if (!seesGiving(admin.role)) {
      for (const kind of Object.keys(ids) as PaidEntityKind[]) {
        if (ids[kind].length === 0) continue;
        const shopOf = new Map<string, string | null>();
        for (const part of chunk(ids[kind])) {
          const result = await db.from(kind).select('id,business_id').in('id', part);
          if (result.error || !result.data) throw new Error('Record read failed');
          for (const r of result.data as unknown as Array<{ id: string; business_id: string | null }>) shopOf.set(r.id, r.business_id);
        }
        // Kept only at a known shop that is not Giving (fails closed).
        const hidden = await hiddenShopIds(db, [...shopOf.values()]);
        ids[kind] = ids[kind].filter(id => { const shop = shopOf.get(id); return !!shop && !hidden.has(shop); });
      }
      // A giving booking (a giving service) is a donation at any shop.
      if (ids.bookings.length) {
        const giving = await givingBookingIds(db, ids.bookings);
        ids.bookings = ids.bookings.filter(id => !giving.has(id));
      }
    }
    for (const kind of Object.keys(ids) as PaidEntityKind[]) {
      if (ids[kind].length === 0) continue;
      const column = ENTITY_PAYMENT_COLUMN[kind];
      const rows: PaidSummaryPaymentRow[] = [];
      for (const part of chunk(ids[kind])) {
        // Range through every page so a capped server response is never read as "all".
        for (let offset = 0; ; offset += PAGE) {
          const result = await db.from('payments')
            .select(PAID_SUMMARY_PAYMENT_FIELDS)
            .in(column, part)
            .in('status', [...PAID_SUMMARY_STATUSES])
            .order('created_at', { ascending: true })
            .order('id', { ascending: true })
            .range(offset, offset + PAGE - 1);
          if (result.error || !result.data) throw new Error('Payment read failed');
          rows.push(...(result.data as unknown as PaidSummaryPaymentRow[]));
          if (result.data.length < PAGE) break;
        }
      }
      // Bookings only: an active package redemption covers the booking (Owner decision 2026-12-04).
      const covered = new Set<string>();
      if (kind === 'bookings') {
        for (const part of chunk(ids[kind])) {
          const result = await db.from('package_redemptions')
            .select(PACKAGE_REDEMPTION_FIELDS)
            .in('booking_id', part)
            .eq('status', 'active');
          if (result.error || !result.data) throw new Error('Package read failed');
          for (const row of result.data as unknown as Array<{ booking_id: string }>) covered.add(row.booking_id);
        }
      }
      data[kind] = buildPaidSummaries(kind, ids[kind], rows, covered);
    }
    return respond({ data });
  } catch {
    logger.withContext({ op: 'admin.paid_summaries.read' }).error('[ADMIN] Paid summaries read failed');
    return respond({ error: 'Unable to load paid amounts. Please retry.' }, 503);
  }
}
