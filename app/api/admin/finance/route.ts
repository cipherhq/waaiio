import { NextRequest, NextResponse } from 'next/server';
import { requirePlatformAdmin } from '@/lib/admin-auth';
import { createServiceClient } from '@/lib/supabase/service';
import { adminCorsHeaders } from '@/lib/admin-cors';
import { logger } from '@/lib/logger';
import { canonicalTimeZone } from '@/lib/admin/dashboard-periods';
import { majorUnits, readFinanceMoney } from '@/lib/admin/platform-money';

export const dynamic = 'force-dynamic';

/**
 * GET /api/admin/finance?from=<ISO>&to=<ISO>&tz=<IANA>&country=<CC>
 * (item 2 SF-1; Owner Q1 A, Q2 A). Admin and finance only. Read only.
 *
 * The admin Finance page's money from one server sum (M594), every figure in
 * the money's own currency: `currency: null` is "currency not recorded".
 * Nothing is summed across currencies or mapped from the shop's country.
 * `country` keeps only shops of that country (Q2 A); their money is still
 * shown per currency. `from`/`to` are optional ([from, to)); `tz` (default UTC)
 * sets the month rows. Amounts are in major units.
 */

const ROLES = ['admin', 'finance'] as const;
const COUNTRY = /^[A-Z]{2}$/;

const headers = (request: NextRequest) => ({
  ...adminCorsHeaders(request.headers.get('origin'), 'GET, OPTIONS'),
  'Cache-Control': 'no-store',
  Vary: 'Origin',
});

export async function OPTIONS(request: NextRequest) {
  return new NextResponse(null, { status: 204, headers: headers(request) });
}

/** An ISO time from the query, or null when absent; undefined when invalid. */
function time(v: string | null): string | null | undefined {
  if (v === null || v === '') return null;
  const t = Date.parse(v);
  return Number.isFinite(t) && v.length <= 40 ? new Date(t).toISOString() : undefined;
}

export async function GET(request: NextRequest) {
  const respond = (body: unknown, status = 200) => NextResponse.json(body, { status, headers: headers(request) });
  const admin = await requirePlatformAdmin(request, { requiredRole: [...ROLES] });
  if (!admin) return respond({ error: 'Unauthorized' }, 403);

  const q = request.nextUrl.searchParams;
  const from = time(q.get('from'));
  const to = time(q.get('to'));
  if (from === undefined || to === undefined || (from && to && from >= to)) return respond({ error: 'Invalid dates' }, 400);
  const tz = canonicalTimeZone(q.get('tz') ?? 'UTC');
  if (!tz) return respond({ error: 'Invalid time zone' }, 400);
  const country = q.get('country');
  if (country !== null && !COUNTRY.test(country)) return respond({ error: 'Invalid country' }, 400);

  try {
    const m = await readFinanceMoney(createServiceClient(), { from, to, tz, country });
    return respond({
      currencies: majorUnits(m.currencies, ['fees', 'reseller_share', 'plans', 'customer_payments', 'fees_direct',
        'fees_gateway', 'provider_fees', 'gross', 'refunded_on_payments', 'refunds', 'delivery_refunds']),
      payouts: majorUnits(m.payouts, ['paid_out', 'outstanding']),
      months: majorUnits(m.months, ['gross', 'refunds', 'delivery_refunds', 'fees']),
      payment_status: majorUnits(m.payment_status, ['amount']),
      payout_status: majorUnits(m.payout_status, ['amount']),
      gateways: majorUnits(m.gateways, ['amount']),
      categories: majorUnits(m.categories, ['amount']),
      countries: majorUnits(m.countries, ['amount']),
      waaiio_delivery_refunds: majorUnits(m.waaiio_delivery_refunds, ['amount']),
    });
  } catch (error) {
    logger.withContext({ op: 'admin.finance.read', step: error instanceof Error ? error.message : 'unknown' }).error('[ADMIN] Finance read failed');
    return respond({ error: 'Unable to load finance figures. Please retry.' }, 503);
  }
}
