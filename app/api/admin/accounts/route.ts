import { NextRequest, NextResponse } from 'next/server';
import { requirePlatformAdmin } from '@/lib/admin-auth';
import { createServiceClient } from '@/lib/supabase/service';
import { adminCorsHeaders } from '@/lib/admin-cors';
import { logger } from '@/lib/logger';
import { ADMIN_ACCOUNT_FIELDS } from '@/lib/admin-staff-read-fields';
import { readFinanceMoney } from '@/lib/admin/platform-money';

/**
 * GET /api/admin/accounts — read-only shop rows for the admin Accounts page
 * for support and operations (admin redesign F29, S12d; Owner D3 "Yes, as
 * listed"). The admin browser reads `businesses` under RLS, which is
 * admin-only, so these roles saw an empty list.
 *
 * - List: the newest 999 shops with ADMIN_ACCOUNT_FIELDS, `?offset=` for more,
 *   and a `truncated` flag instead of a silent server cap.
 * - `?id=<uuid>`: one shop with the same fields, plus its totals per currency
 *   (collections, refunds, Waaiio fees, provider fees) from the shared money
 *   sum (M593, item 2 SF-2): waived fees are not Waaiio fees (Owner Q3 A), the
 *   currency is the money's own (null = not recorded). Never one figure summed
 *   across currencies.
 *
 * Never reads payout, bank or payout-account tables and never returns the
 * payout figures of the money sum: those stay "Admins and finance only".
 * Read only.
 */

const ROLES = ['admin', 'support', 'operations'] as const;
// PostgREST answers at most 1,000 rows, so read LIMIT + 1 = 1,000 to see a cut.
const LIMIT = 999;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

type Db = ReturnType<typeof createServiceClient>;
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

/** A shop's totals: only these four figures per currency leave the money sum. */
async function totalsFor(db: Db, businessId: string): Promise<AccountTotals[]> {
  const money = await readFinanceMoney(db, { from: null, to: null, tz: 'UTC', businessId });
  return money.currencies
    .filter(c => c.payments || c.gross || c.refunded_on_payments || c.fees || c.provider_fees)
    .map(c => ({
      currency: c.currency,
      collections: Number(c.gross) / 100,
      refunds: Number(c.refunded_on_payments) / 100,
      waaiio_fees: Number(c.fees) / 100,
      provider_fees: Number(c.provider_fees) / 100,
    }));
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
