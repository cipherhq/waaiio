import { NextRequest, NextResponse } from 'next/server';
import { createServiceClient } from '@/lib/supabase/service';
import { requirePlatformAdmin } from '@/lib/admin-auth';
import { shopFigures } from '@/lib/payouts/shop-figures';
import { logger } from '@/lib/logger';
import { safeLogErrorContext } from '@/lib/errors';

export const dynamic = 'force-dynamic';

/**
 * GET /api/admin/payouts/split-balances
 *
 * Shops on split payments with a balance of Waaiio-held money (B17, N18,
 * refund fix PR 5): each shop and currency that is owed money now or owes
 * Waaiio (debt view), or whose figures are refused. Admin and finance only.
 */
export async function GET(request: NextRequest) {
  const admin = await requirePlatformAdmin(request, { requiredRole: ['admin', 'finance'] });
  if (!admin) return NextResponse.json({ error: 'Unauthorized' }, { status: 403 });
  try {
    const all = await shopFigures(createServiceClient(), { onlySplit: true });
    const shops = all.filter(s => 'refused' in s || s.owed_now !== 0 || s.debt > 0);
    return NextResponse.json({ shops });
  } catch (err) {
    logger.withContext({ op: 'payout.split_balances', ...safeLogErrorContext(err) }).error('[PAYOUT] Split balances failed');
    // Owner-approved words (wording card B8).
    return NextResponse.json({ error: 'Split shop balances could not be read.' }, { status: 500 });
  }
}
