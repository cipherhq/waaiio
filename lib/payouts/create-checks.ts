/**
 * The checks an admin-created (or rebuilt) payout gets before it is created:
 * cooling period, verification, currency review and the monthly limit make it
 * held; velocity and size are informational flags. Unchanged from the Generate
 * route (F32), except that the amount they look at is an estimate: the payout's
 * own amount is only known once the database creates it, so owed now (which is
 * never less than the payout) is used, erring towards holding.
 */
import type { SupabaseClient } from '@supabase/supabase-js';
import { getCurrencyCode, type CountryCode } from '@/lib/constants';

export interface Flag { type: string; message: string; severity: 'info' | 'warning' | 'critical' }

export interface CheckShop {
  id: string; created_at: string; verification_level: string | null; payout_limit_monthly: number | string | null; country_code: string | null;
}

export async function generateChecks(service: SupabaseClient, args: {
  shop: CheckShop; currency: string; estimate: number; coveredFrom: string; coveredTo: string; now: Date;
  coolingDays: number; velocityThreshold: number;
}): Promise<{ status: 'pending' | 'held'; flags: Flag[] }> {
  const { shop, currency, estimate, now } = args;
  const flags: Flag[] = [];
  let status: 'pending' | 'held' = 'pending';

  const days = Math.floor((now.getTime() - new Date(shop.created_at).getTime()) / 86400000);
  if (days < args.coolingDays) {
    flags.push({ type: 'cooling_period', message: `Business created ${days} days ago (< ${args.coolingDays} day cooling period)`, severity: 'warning' });
    status = 'held';
  }
  if ((shop.verification_level || 'unverified') === 'unverified') {
    flags.push({ type: 'unverified', message: 'Business is unverified — payouts are not allowed', severity: 'critical' });
    status = 'held';
  }
  let home: string | undefined;
  try { home = getCurrencyCode((shop.country_code || '') as CountryCode); } catch { home = undefined; }
  if (!home || currency !== home) {
    flags.push({ type: 'currency_review', message: 'Payout currency requires manual provider/limit verification', severity: 'critical' });
    status = 'held';
  }

  const monthlyLimit = Number(shop.payout_limit_monthly || 0);
  if (currency === home && monthlyLimit > 0 && monthlyLimit < 999999999) {
    const monthStart = new Date(now.getFullYear(), now.getMonth(), 1).toISOString();
    const { data, error } = await service.from('business_payouts').select('net_amount')
      .eq('business_id', shop.id).eq('currency', currency)
      .in('status', ['pending', 'approved', 'processing', 'paid']).gte('created_at', monthStart);
    if (error) throw new Error(`monthly_limit_read_failed: ${error.message}`);
    const monthTotal = (data ?? []).reduce((s: number, p: { net_amount: number | string | null }) => s + Number(p.net_amount || 0), 0);
    if (monthTotal + estimate > monthlyLimit) {
      flags.push({ type: 'over_limit', message: `Monthly total (${monthTotal + estimate}) exceeds limit (${monthlyLimit})`, severity: 'warning' });
      status = 'held';
    }
  }

  const { data: payments, error: payErr } = await service.from('payments').select('created_at')
    .eq('business_id', shop.id).eq('status', 'success').gte('created_at', args.coveredFrom).lt('created_at', args.coveredTo);
  if (payErr) throw new Error(`velocity_read_failed: ${payErr.message}`);
  const perDay: Record<string, number> = {};
  for (const p of payments ?? []) {
    const day = new Date((p as { created_at: string }).created_at).toISOString().slice(0, 10);
    perDay[day] = (perDay[day] || 0) + 1;
  }
  const maxDaily = Math.max(0, ...Object.values(perDay));
  if (maxDaily > args.velocityThreshold) {
    flags.push({ type: 'high_velocity', message: `${maxDaily} transactions in a single day (threshold: ${args.velocityThreshold})`, severity: 'warning' });
  }
  if (estimate >= 1_000_000) {
    flags.push({ type: 'large_payout', message: `Net payout amount (${estimate.toLocaleString()}) exceeds 1,000,000 — review carefully`, severity: 'warning' });
  }
  return { status, flags };
}
