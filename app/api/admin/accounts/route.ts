import { NextRequest, NextResponse } from 'next/server';
import { requirePlatformAdmin } from '@/lib/admin-auth';
import { createServiceClient } from '@/lib/supabase/service';
import { adminCorsHeaders } from '@/lib/admin-cors';
import { logger } from '@/lib/logger';
import { chunk } from '@/lib/admin-paid-summary';
import {
  ADMIN_ACCOUNT_FEE_TOTAL_FIELDS,
  ADMIN_ACCOUNT_FIELDS,
  ADMIN_ACCOUNT_PAYMENT_TOTAL_FIELDS,
} from '@/lib/admin-staff-read-fields';

/**
 * GET /api/admin/accounts — read-only shop rows for the admin Accounts page
 * for support and operations (admin redesign F29, S12d; Owner D3 "Yes, as
 * listed"). The admin browser reads `businesses` under RLS, which is
 * admin-only, so these roles saw an empty list.
 *
 * - List: the newest 999 shops with ADMIN_ACCOUNT_FIELDS, `?offset=` for more,
 *   and a `truncated` flag instead of a silent server cap.
 * - `?id=<uuid>`: one shop with the same fields, plus its totals per currency
 *   (collections, refunds, Waaiio fees, provider fees) worked out here. Never
 *   one figure summed across currencies.
 *
 * Never reads payout, bank or payout-account tables and never calls the
 * payout figures function: those stay "Admins and finance only". Read only.
 */

const ROLES = ['admin', 'support', 'operations'] as const;
// PostgREST answers at most 1,000 rows, so read LIMIT + 1 = 1,000 to see a cut.
const LIMIT = 999;
const PAGE = 1000;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

type Db = ReturnType<typeof createServiceClient>;
type PaymentRow = { id: string; amount: number | null; refund_amount: number | null; currency: string | null; status: string };
type FeeRow = { id: string; payment_id: string | null; fee_total: number | null; gateway_fee: number | null };
export interface AccountTotals {
  /** null when the money's currency was not recorded. */
  currency: string | null;
  collections: number;
  refunds: number;
  waaiio_fees: number;
  provider_fees: number;
}

const headers = (request: NextRequest) => ({
  ...adminCorsHeaders(request.headers.get('origin'), 'GET, OPTIONS'),
  'Cache-Control': 'no-store',
  Vary: 'Origin',
});

export async function OPTIONS(request: NextRequest) {
  return new NextResponse(null, { status: 204, headers: headers(request) });
}

/** Every row of a read, in pages of 1,000 (the API's cap), so sums cover all rows. */
async function readAll<T>(read: (from: number, to: number) => PromiseLike<{ data: unknown; error: unknown }>): Promise<T[]> {
  const out: T[] = [];
  for (let from = 0; ; from += PAGE) {
    const result = await read(from, from + PAGE - 1);
    if (result.error || !Array.isArray(result.data)) throw new Error('totals read failed');
    out.push(...(result.data as T[]));
    if (result.data.length < PAGE) return out;
  }
}

async function totalsFor(db: Db, businessId: string): Promise<AccountTotals[]> {
  const [payments, fees] = await Promise.all([
    readAll<PaymentRow>((from, to) => db.from('payments').select(ADMIN_ACCOUNT_PAYMENT_TOTAL_FIELDS)
      .eq('business_id', businessId).in('status', ['success', 'refunded']).order('id', { ascending: true }).range(from, to)),
    readAll<FeeRow>((from, to) => db.from('platform_fees').select(ADMIN_ACCOUNT_FEE_TOTAL_FIELDS)
      .eq('business_id', businessId).is('refunded_at', null).order('id', { ascending: true }).range(from, to)),
  ]);
  // A fee row has no currency of its own: it takes its payment's currency.
  const currencyOf = new Map(payments.map(p => [p.id, p.currency]));
  const missing = [...new Set(fees.map(f => f.payment_id).filter((id): id is string => !!id && !currencyOf.has(id)))];
  for (const part of chunk(missing)) {
    const result = await db.from('payments').select('id,currency').in('id', part);
    if (result.error || !result.data) throw new Error('fee currency read failed');
    for (const p of result.data as Array<{ id: string; currency: string | null }>) currencyOf.set(p.id, p.currency);
  }

  const byCurrency = new Map<string | null, AccountTotals>();
  const line = (currency: string | null) => {
    let t = byCurrency.get(currency);
    if (!t) { t = { currency, collections: 0, refunds: 0, waaiio_fees: 0, provider_fees: 0 }; byCurrency.set(currency, t); }
    return t;
  };
  for (const p of payments) {
    const t = line(p.currency || null);
    t.collections += Number(p.amount || 0);
    t.refunds += Number(p.refund_amount || 0);
  }
  for (const f of fees) {
    const t = line((f.payment_id && currencyOf.get(f.payment_id)) || null);
    t.waaiio_fees += Number(f.fee_total || 0);
    t.provider_fees += Number(f.gateway_fee || 0);
  }
  // Known currencies alphabetically; "not recorded" last.
  return [...byCurrency.values()].sort((a, b) => (a.currency === null ? 1 : b.currency === null ? -1 : a.currency.localeCompare(b.currency)));
}

export async function GET(request: NextRequest) {
  const respond = (body: unknown, status = 200) => NextResponse.json(body, { status, headers: headers(request) });
  const admin = await requirePlatformAdmin(request, { requiredRole: [...ROLES] });
  if (!admin) return respond({ error: 'Unauthorized' }, 403);
  const offsetParam = request.nextUrl.searchParams.get('offset') ?? '0';
  if (!/^\d{1,6}$/.test(offsetParam)) return respond({ error: 'Invalid offset' }, 400);
  const offset = Number(offsetParam);
  const idParam = request.nextUrl.searchParams.get('id');
  if (idParam !== null && !UUID.test(idParam)) return respond({ error: 'Invalid id' }, 400);

  try {
    const db = createServiceClient();
    if (idParam) {
      const one = await db.from('businesses').select(ADMIN_ACCOUNT_FIELDS).eq('id', idParam).limit(1);
      if (one.error || !one.data) throw new Error('account read failed');
      if (one.data.length === 0) return respond({ error: 'Account not found' }, 404);
      return respond({ data: one.data[0], totals: await totalsFor(db, idParam) });
    }
    const list = await db.from('businesses').select(ADMIN_ACCOUNT_FIELDS)
      .order('created_at', { ascending: false }).order('id', { ascending: false }).range(offset, offset + LIMIT);
    if (list.error || !list.data) throw new Error('accounts read failed');
    return respond({ data: list.data.slice(0, LIMIT), limit: LIMIT, offset, truncated: list.data.length > LIMIT });
  } catch (error) {
    logger.withContext({ op: 'admin.accounts.read', step: error instanceof Error ? error.message : 'unknown' }).error('[ADMIN] Accounts read failed');
    return respond({ error: 'Unable to load accounts. Please retry.' }, 503);
  }
}
