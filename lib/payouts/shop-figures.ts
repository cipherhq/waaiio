/**
 * Per-shop figures for admin lists (refund fix PR 5): every shop and currency
 * with Waaiio-held sales, read through the one sum (svc_payout_figures).
 * Nothing is added up here except across shops for a currency total.
 */
import type { SupabaseClient } from '@supabase/supabase-js';
import { figuresRefused, heldSaleCurrencies, payoutFigures } from '@/lib/payouts/one-sum';

export type ShopFigure =
  | { business_id: string; name: string; payout_mode: string | null; currency: string; owed_now: number; debt: number }
  | { business_id: string; name: string; payout_mode: string | null; currency: string | null; refused: string };

type Shop = { id: string; name: string; payout_mode: string | null };

/** All shops matching the filter, paged past the API row cap. */
async function shops(service: SupabaseClient, onlySplit: boolean): Promise<Shop[]> {
  const out: Shop[] = [];
  for (let from = 0; ; from += 1000) {
    let q = service.from('businesses').select('id, name, payout_mode').order('id', { ascending: true }).range(from, from + 999);
    if (onlySplit) q = q.eq('payout_mode', 'direct_split');
    const { data, error } = await q;
    if (error) throw new Error(`shops_read_failed: ${error.message}`);
    out.push(...((data ?? []) as Shop[]));
    if ((data ?? []).length < 1000) break;
  }
  return out;
}

export async function shopFigures(service: SupabaseClient, opts: { onlySplit: boolean }): Promise<ShopFigure[]> {
  const result: ShopFigure[] = [];
  for (const shop of await shops(service, opts.onlySplit)) {
    const base = { business_id: shop.id, name: shop.name, payout_mode: shop.payout_mode };
    for (const currency of (await heldSaleCurrencies(service, shop.id)).keys()) {
      if (!currency) { result.push({ ...base, currency: null, refused: 'old_records' }); continue; }
      const f = await payoutFigures(service, shop.id, currency);
      if (figuresRefused(f)) { result.push({ ...base, currency, refused: f.refused }); continue; }
      result.push({ ...base, currency, owed_now: Number(f.owed_now), debt: Math.max(0, -Number(f.debt_view)) });
    }
  }
  return result;
}
