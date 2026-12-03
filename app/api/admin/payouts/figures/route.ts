import { NextRequest, NextResponse } from 'next/server';
import { createServiceClient } from '@/lib/supabase/service';
import { requirePlatformAdmin } from '@/lib/admin-auth';
import { logger } from '@/lib/logger';
import { safeLogErrorContext } from '@/lib/errors';
import { payoutFigures } from '@/lib/payouts/one-sum';

export const dynamic = 'force-dynamic';

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/**
 * GET /api/admin/payouts/figures?businessId=&currency=[&payoutId=]
 *
 * The payout figures of one shop and currency (and payout), from the one sum
 * (private.payout_figures): owed now, debt view, hold-back, withheld money
 * and, for a payout, owed at week end and payable. Read only. Admin and
 * finance roles only; support and operations are refused (refund fix PR 4).
 */
export async function GET(request: NextRequest) {
  const admin = await requirePlatformAdmin(request, { requiredRole: ['admin', 'finance'] });
  if (!admin) {
    return NextResponse.json({ error: 'Unauthorized' }, { status: 403 });
  }
  const params = request.nextUrl.searchParams;
  const businessId = params.get('businessId') || '';
  const currency = params.get('currency') || '';
  const payoutId = params.get('payoutId') || undefined;
  if (!UUID.test(businessId) || !/^[A-Z]{3}$/.test(currency) || (payoutId !== undefined && !UUID.test(payoutId))) {
    return NextResponse.json({ error: 'businessId (uuid), currency (3 letters) and an optional payoutId (uuid) are required' }, { status: 400 });
  }
  try {
    const figures = await payoutFigures(createServiceClient(), businessId, currency, payoutId);
    return NextResponse.json({ business_id: businessId, currency, payout_id: payoutId ?? null, figures });
  } catch (err) {
    const message = (err as Error).message || '';
    if (message.includes('payout_figures_payout_mismatch')) {
      return NextResponse.json({ error: 'The payout does not belong to that shop and currency' }, { status: 400 });
    }
    logger.withContext({ op: 'payout.figures', businessId, ...safeLogErrorContext(err) }).error('[PAYOUT] Figures read failed');
    return NextResponse.json({ error: 'Failed to load payout figures' }, { status: 500 });
  }
}
