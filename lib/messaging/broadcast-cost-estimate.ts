/**
 * Per-recipient WhatsApp broadcast cost estimate (#1358).
 *
 * This is the one place that estimates what a WhatsApp broadcast will cost at
 * Waaiio's authoritative per-message rates. It mirrors exactly what billing
 * does on an actual send: `authorize_message_send` resolves the cost by the
 * recipient's country → the single currency bucket whose `rates[country]`
 * exists → `rates[country][category]` (then `['*']`, then the bucket default),
 * reserving against that currency's spend period. So the estimate groups by the
 * recipient-country currency, just like the real currency-isolated charge.
 *
 * Read-only: it reads the newest effective `messaging_pricing` and computes a
 * sum. It never reserves, charges, or writes anything. Used by both the admin
 * broadcast tool (Waaiio pays) and the merchant broadcast page (the merchant's
 * messaging credit pays) — the numbers are identical because both bill off the
 * same pricing by recipient country.
 */

import type { SupabaseClient } from '@supabase/supabase-js';
import { resolveRecipientCountry } from '@/lib/channels/phone-country';
import { billingCurrencyAndRate } from '@/lib/messaging/low-balance-alerts';

export interface CostEstimate {
  byCurrency: Array<{ currency: string; amountMinor: number; recipients: number }>;
  /** Recipients with no resolvable country, or no/ambiguous currency, or no priced rate. */
  unpriced: number;
}

/**
 * Estimate at Waaiio's own per-message rates for the given category and each
 * recipient's country (the newest effective messaging_pricing). Null when the
 * pricing snapshot cannot be read.
 */
export async function estimateBroadcastCost(
  db: SupabaseClient,
  phones: string[],
  category: 'marketing' | 'utility',
  now = new Date(),
): Promise<CostEstimate | null> {
  const { data, error } = await db.from('platform_config_versions').select('config_snapshot')
    .lte('effective_from', now.toISOString()).order('effective_from', { ascending: false }).limit(1).maybeSingle();
  if (error) return null;
  const pricing = ((data as { config_snapshot?: Record<string, unknown> } | null)?.config_snapshot?.messaging_pricing || {}) as Parameters<typeof billingCurrencyAndRate>[0];
  const totals = new Map<string, { amountMinor: number; recipients: number }>();
  let unpriced = 0;
  for (const phone of phones) {
    const country = resolveRecipientCountry(phone);
    const rate = country ? billingCurrencyAndRate(pricing, country, category) : null;
    if (!rate || rate.cost === null) { unpriced++; continue; }
    const t = totals.get(rate.currency) ?? { amountMinor: 0, recipients: 0 };
    t.amountMinor += rate.cost;
    t.recipients++;
    totals.set(rate.currency, t);
  }
  return {
    byCurrency: [...totals.entries()].sort(([a], [b]) => a.localeCompare(b)).map(([currency, t]) => ({ currency, ...t })),
    unpriced,
  };
}
