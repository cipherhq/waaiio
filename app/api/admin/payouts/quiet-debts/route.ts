import { NextRequest, NextResponse } from 'next/server';
import type { SupabaseClient } from '@supabase/supabase-js';
import { createServiceClient } from '@/lib/supabase/service';
import { requirePlatformAdmin } from '@/lib/admin-auth';
import { shopFigures } from '@/lib/payouts/shop-figures';
import { logger } from '@/lib/logger';
import { safeLogErrorContext } from '@/lib/errors';

export const dynamic = 'force-dynamic';

const QUIET_DAYS = 90;
const DAY_MS = 86_400_000;

/**
 * The newest Waaiio-held sale (platform_fees.is_direct_transfer = false) of a
 * shop in a currency, or null when it has none. The currency is the sale's
 * payment currency, as the one sum reads it (heldSaleCurrencies). Paged newest
 * first, so the read stops at the first page with a sale in that currency.
 */
async function lastHeldSale(service: SupabaseClient, businessId: string, currency: string): Promise<string | null> {
  for (let from = 0; ; from += 1000) {
    const { data, error } = await service.from('platform_fees')
      .select('payment_id, created_at')
      .eq('business_id', businessId)
      .eq('is_direct_transfer', false)
      // id breaks ties, so offset pages are stable when sales share a time.
      .order('created_at', { ascending: false }).order('id', { ascending: false })
      .range(from, from + 999);
    if (error) throw new Error(`held_sales_read_failed: ${error.message}`);
    const fees = (data ?? []) as { payment_id: string | null; created_at: string }[];
    const ids = [...new Set(fees.map(f => f.payment_id).filter((id): id is string => !!id))];
    const currencyOf = new Map<string, string>();
    for (let i = 0; i < ids.length; i += 200) {
      const { data: payments, error: paymentsError } = await service.from('payments').select('id, currency').in('id', ids.slice(i, i + 200));
      if (paymentsError) throw new Error(`held_sales_read_failed: ${paymentsError.message}`);
      for (const p of (payments ?? []) as { id: string; currency: string | null }[]) if (p.currency) currencyOf.set(p.id, p.currency);
    }
    const match = fees.find(f => f.payment_id && currencyOf.get(f.payment_id) === currency);
    if (match) return match.created_at;
    if (fees.length < 1000) return null;
  }
}

/**
 * GET /api/admin/payouts/quiet-debts
 *
 * N25 (refund fix PR 6b, R6): shops that owe Waaiio money (debt view below 0
 * in a currency, from the one sum) and have had no Waaiio-held sale in that
 * currency for more than 90 days, or none at all. Split shops are included
 * (their held debt is still recorded). Shops whose figures are refused are not
 * listed. Read only; admin and finance only.
 */
export async function GET(request: NextRequest) {
  const admin = await requirePlatformAdmin(request, { requiredRole: ['admin', 'finance'] });
  if (!admin) return NextResponse.json({ error: 'Unauthorized' }, { status: 403 });
  try {
    const service = createServiceClient();
    const cutoff = Date.now() - QUIET_DAYS * DAY_MS;
    const shops: { business_id: string; name: string; payout_mode: string | null; currency: string; debt: number; last_sale_at: string | null }[] = [];
    for (const s of await shopFigures(service, { onlySplit: false })) {
      if ('refused' in s) continue;
      // debt = max(0, -debt_view): above 0 only when the debt view is below 0.
      if (!(s.debt > 0)) continue;
      const last = await lastHeldSale(service, s.business_id, s.currency);
      if (last !== null && !(Date.parse(last) < cutoff)) continue;
      shops.push({ business_id: s.business_id, name: s.name, payout_mode: s.payout_mode, currency: s.currency, debt: s.debt, last_sale_at: last });
    }
    return NextResponse.json({ shops });
  } catch (err) {
    logger.withContext({ op: 'payout.quiet_debts', ...safeLogErrorContext(err) }).error('[PAYOUT] Quiet debts read failed');
    return NextResponse.json({ error: 'Shops owing money with no sales for 90 days could not be read.' }, { status: 500 });
  }
}
