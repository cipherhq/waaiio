import { NextRequest, NextResponse } from 'next/server';
import { createServiceClient } from '@/lib/supabase/service';
import { requirePlatformAdmin } from '@/lib/admin-auth';
import { shopFigures } from '@/lib/payouts/shop-figures';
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
    const all = await shopFigures(createServiceClient(), { onlySplit: false });
    const currencies: Record<string, { owed_now: number; owed_by_shops: number; shops: number }> = {};
    const refused: { business_id: string; name: string; currency: string | null; reason: string }[] = [];
    for (const s of all) {
      if ('refused' in s) { refused.push({ business_id: s.business_id, name: s.name, currency: s.currency, reason: s.refused }); continue; }
      const c = (currencies[s.currency] ??= { owed_now: 0, owed_by_shops: 0, shops: 0 });
      c.owed_now = Math.round((c.owed_now + Math.max(0, s.owed_now)) * 100) / 100;
      c.owed_by_shops = Math.round((c.owed_by_shops + s.debt) * 100) / 100;
      c.shops += 1;
    }
    return NextResponse.json({ currencies, refused });
  } catch (err) {
    logger.withContext({ op: 'payout.owed_summary', ...safeLogErrorContext(err) }).error('[PAYOUT] Owed summary failed');
    // Owner-approved words (wording card B9).
    return NextResponse.json({ error: 'Owed now could not be read.' }, { status: 500 });
  }
}
