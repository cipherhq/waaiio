import { NextRequest, NextResponse } from 'next/server';
import { requirePlatformAdmin } from '@/lib/admin-auth';
import { createServiceClient } from '@/lib/supabase/service';
import { adminCorsHeaders } from '@/lib/admin-cors';
import { logger } from '@/lib/logger';
import { chunk } from '@/lib/admin-paid-summary';
import { givingServiceIds, hiddenShopIds, seesGiving } from '@/lib/admin-giving-scope';
import {
  ADMIN_BOOKING_FIELDS,
  ADMIN_BUSINESS_LOOKUP_FIELDS,
  ADMIN_COUNTRY_LOOKUP_FIELDS,
  ADMIN_PROFILE_LOOKUP_FIELDS,
  ADMIN_SERVICE_LOOKUP_FIELDS,
  ADMIN_STAY_FIELDS,
} from '@/lib/admin-staff-read-fields';

/**
 * GET /api/admin/bookings — read-only rows for the admin Bookings page
 * (admin redesign S12d / F29): bookings plus property stays.
 *
 * The admin browser reads `bookings` under RLS, which is admin-only, so
 * support and operations — who may open this page — saw an empty list. This
 * route serves the same rows to the roles the page allows, with fixed field
 * lists (never `*`), the newest 999 of each kind, and a `truncated` flag
 * instead of a silent server cap. Read only.
 *
 * For support and operations, in the list and by id (Owner 2026-12-06; fails
 * closed): no booking or stay at a Giving-category shop or an unknown shop,
 * and no giving booking (a giving service) at any shop. Admin still gets them. `truncated` still
 * describes the rows read.
 */

const ROLES = ['admin', 'support', 'operations'] as const;
// PostgREST answers at most 1,000 rows, so read LIMIT + 1 = 1,000 to see a cut.
// Further rows: ?offset=999, 1998, ...
const LIMIT = 999;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;


type Row = Record<string, unknown> & { id: string; business_id: string | null; user_id: string | null; created_at: string };

const headers = (request: NextRequest) => ({
  ...adminCorsHeaders(request.headers.get('origin'), 'GET, OPTIONS'),
  'Cache-Control': 'no-store',
  Vary: 'Origin',
});

export async function OPTIONS(request: NextRequest) {
  return new NextResponse(null, { status: 204, headers: headers(request) });
}

async function readIn<T>(
  db: ReturnType<typeof createServiceClient>,
  table: string,
  fields: string,
  ids: string[],
): Promise<T[]> {
  const out: T[] = [];
  for (const part of chunk(ids)) {
    const result = await db.from(table).select(fields).in('id', part);
    if (result.error || !result.data) throw new Error(`${table} read failed`);
    out.push(...(result.data as unknown as T[]));
  }
  return out;
}

export async function GET(request: NextRequest) {
  const respond = (body: unknown, status = 200) => NextResponse.json(body, { status, headers: headers(request) });
  const admin = await requirePlatformAdmin(request, { requiredRole: [...ROLES] });
  if (!admin) return respond({ error: 'Unauthorized' }, 403);
  // Paging: `offset` skips that many of the newest rows of each kind.
  const offsetParam = request.nextUrl.searchParams.get('offset') ?? '0';
  if (!/^\d{1,6}$/.test(offsetParam)) return respond({ error: 'Invalid offset' }, 400);
  const offset = Number(offsetParam);
  // One record by id (quick search, F10): ?id=<uuid>&kind=booking|stay.
  const idParam = request.nextUrl.searchParams.get('id');
  const kindParam = request.nextUrl.searchParams.get('kind');
  if (idParam !== null && (!UUID.test(idParam) || (kindParam !== 'booking' && kindParam !== 'stay'))) {
    return respond({ error: 'Invalid id' }, 400);
  }

  try {
    const db = createServiceClient();
    const none = Promise.resolve({ data: [] as unknown[], error: null });
    const [bookings, stays] = idParam
      ? await Promise.all([
        kindParam === 'booking' ? db.from('bookings').select(ADMIN_BOOKING_FIELDS).eq('id', idParam).limit(1) : none,
        kindParam === 'stay' ? db.from('reservations').select(ADMIN_STAY_FIELDS).eq('id', idParam).limit(1) : none,
      ])
      : await Promise.all([
        db.from('bookings').select(ADMIN_BOOKING_FIELDS).order('created_at', { ascending: false }).order('id', { ascending: false }).range(offset, offset + LIMIT),
        db.from('reservations').select(ADMIN_STAY_FIELDS).order('created_at', { ascending: false }).order('id', { ascending: false }).range(offset, offset + LIMIT),
      ]);
    if (bookings.error || !bookings.data || stays.error || !stays.data) throw new Error('Booking read failed');
    const bookingRows = (bookings.data as unknown as Row[]).slice(0, LIMIT);
    const stayRows = (stays.data as unknown as Row[]).slice(0, LIMIT);
    const all = [...bookingRows, ...stayRows];

    const bizIds = [...new Set(all.map(r => r.business_id).filter((v): v is string => !!v))];
    const userIds = [...new Set(all.map(r => r.user_id).filter((v): v is string => !!v))];
    const serviceIds = [...new Set(bookingRows.map(r => r.service_id).filter((v): v is string => typeof v === 'string' && !!v))];

    const [businesses, profiles, services] = await Promise.all([
      readIn<{ id: string; name: string | null; category: string | null; country_code: string | null }>(db, 'businesses', ADMIN_BUSINESS_LOOKUP_FIELDS, bizIds),
      readIn<{ id: string; first_name: string | null; last_name: string | null; email: string | null }>(db, 'profiles', ADMIN_PROFILE_LOOKUP_FIELDS, userIds),
      readIn<{ id: string; name: string | null }>(db, 'services', ADMIN_SERVICE_LOOKUP_FIELDS, serviceIds),
    ]);
    const codes = [...new Set(businesses.map(b => b.country_code).filter((v): v is string => !!v))];
    const countries = codes.length ? await db.from('countries').select(ADMIN_COUNTRY_LOOKUP_FIELDS).in('code', codes) : { data: [], error: null };
    if (countries.error) throw new Error('Currency read failed');

    const currencyByCode = new Map((countries.data || []).map(c => [c.code as string, c.currency_code as string | null]));
    const bizById = new Map(businesses.map(b => [b.id, b]));
    const profileById = new Map(profiles.map(p => [p.id, p]));
    const serviceById = new Map(services.map(s => [s.id, s.name]));

    const enrich = (row: Row, kind: 'booking' | 'stay') => {
      const biz = row.business_id ? bizById.get(row.business_id) : undefined;
      const profile = row.user_id ? profileById.get(row.user_id) : undefined;
      return {
        ...row,
        kind,
        business_name: biz?.name || 'Unknown',
        business_category: biz?.category ?? null,
        // The shop country's currency (F18); null when unknown, never guessed.
        currency: biz?.country_code ? currencyByCode.get(biz.country_code) ?? null : null,
        customer_name: [profile?.first_name, profile?.last_name].filter(Boolean).join(' ') || null,
        customer_email: profile?.email ?? null,
        service_name: kind === 'booking' && typeof row.service_id === 'string' ? serviceById.get(row.service_id) ?? null : null,
      };
    };

    const hide = !seesGiving(admin.role);
    const [hidden, givingServices] = hide
      ? await Promise.all([hiddenShopIds(db, all.map(r => r.business_id)), givingServiceIds(db, serviceIds)])
      : [new Set<string>(), new Set<string>()];
    // A giving booking (its service is a giving service) is a donation at any shop.
    const visible = <T extends { business_id: string | null; service_id?: unknown }>(list: T[]) => hide
      ? list.filter(r => !!r.business_id && !hidden.has(r.business_id) && !(typeof r.service_id === 'string' && givingServices.has(r.service_id)))
      : list;
    return respond({
      data: {
        bookings: visible(bookingRows.map(r => enrich(r, 'booking'))),
        stays: visible(stayRows.map(r => enrich(r, 'stay'))),
      },
      limit: LIMIT,
      offset,
      truncated: { bookings: bookings.data.length > LIMIT, stays: stays.data.length > LIMIT },
    });
  } catch (error) {
    logger.withContext({ op: 'admin.bookings.read', step: error instanceof Error ? error.message : 'unknown' }).error('[ADMIN] Bookings read failed');
    return respond({ error: 'Unable to load bookings. Please retry.' }, 503);
  }
}
