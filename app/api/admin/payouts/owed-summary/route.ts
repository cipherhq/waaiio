import { NextRequest, NextResponse } from 'next/server';
import { createServiceClient } from '@/lib/supabase/service';
import { requirePlatformAdmin } from '@/lib/admin-auth';
import { owedSummary } from '@/lib/payouts/owed-summary';
import { logger } from '@/lib/logger';
import { safeLogErrorContext } from '@/lib/errors';

export const dynamic = 'force-dynamic';

/**
 * GET /api/admin/payouts/owed-summary
 *
 * Finance "Owed now (not filtered by date)" (N10, refund fix PR 5): per
 * currency, what Waaiio owes shops now (each shop's owed now, if above 0) and
 * what shops owe Waaiio (each shop's debt view below 0), from the one sum.
 * Not filtered by date or country. Refused shops are listed apart, never
 * counted. Admin and finance only.
 */
export async function GET(request: NextRequest) {
  const admin = await requirePlatformAdmin(request, { requiredRole: ['admin', 'finance'] });
  if (!admin) return NextResponse.json({ error: 'Unauthorized' }, { status: 403 });
  try {
    const { currencies, refused } = await owedSummary(createServiceClient());
    return NextResponse.json({ currencies, refused });
  } catch (err) {
    logger.withContext({ op: 'payout.owed_summary', ...safeLogErrorContext(err) }).error('[PAYOUT] Owed summary failed');
    // Owner-approved words (wording card B9).
    return NextResponse.json({ error: 'Owed now could not be read.' }, { status: 500 });
  }
}
