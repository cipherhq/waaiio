/**
 * Owed now, per currency (refund fix PR 5, N10), shared by the Finance
 * owed-summary route and the admin Dashboard (requirements r5, S8). Per
 * currency: what Waaiio owes shops now (each shop's owed now, if above 0) and
 * what shops owe Waaiio (each shop's debt view below 0), from the one sum.
 * Refused shops are listed apart and never counted.
 */
import type { SupabaseClient } from '@supabase/supabase-js';
import { shopFigures } from '@/lib/payouts/shop-figures';

export type OwedSummary = {
  currencies: Record<string, { owed_now: number; owed_by_shops: number; shops: number }>;
  refused: { business_id: string; name: string; currency: string | null; reason: string }[];
};

export async function owedSummary(service: SupabaseClient): Promise<OwedSummary> {
  const all = await shopFigures(service, { onlySplit: false });
  const currencies: OwedSummary['currencies'] = {};
  const refused: OwedSummary['refused'] = [];
  for (const s of all) {
    if ('refused' in s) { refused.push({ business_id: s.business_id, name: s.name, currency: s.currency, reason: s.refused }); continue; }
    const c = (currencies[s.currency] ??= { owed_now: 0, owed_by_shops: 0, shops: 0 });
    c.owed_now = Math.round((c.owed_now + Math.max(0, s.owed_now)) * 100) / 100;
    c.owed_by_shops = Math.round((c.owed_by_shops + s.debt) * 100) / 100;
    c.shops += 1;
  }
  return { currencies, refused };
}
