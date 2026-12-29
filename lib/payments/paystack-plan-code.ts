import type { SupabaseClient } from '@supabase/supabase-js';
import { loadPlatformSettings } from '@/lib/platformSettings';
import { resolveCountryPlanPrice, resolveProviderPlanRef } from '@/lib/payments/planPrice';

/**
 * The Paystack plan code a shop's checkout uses for this tier and interval: the country plan-price
 * override when set, else the country's pricing entry (the same resolution as the subscribe route).
 * Null when it cannot be resolved, which the caller treats as a mismatch (fail closed).
 */
export async function expectedPaystackPlanCode(
  supabase: SupabaseClient,
  businessId: string,
  tier: string,
  interval: string,
): Promise<string | null> {
  const { data: business } = await supabase.from('businesses').select('country_code').eq('id', businessId).maybeSingle();
  const country = typeof business?.country_code === 'string' ? business.country_code : '';
  if (!country) return null;
  const { data: countryRow } = await supabase.from('countries').select('pricing').eq('code', country).maybeSingle();
  const pricing = countryRow?.pricing as Record<string, Record<string, unknown>> | null | undefined;
  const tierPricing = pricing?.[tier];
  type Entry = Parameters<typeof resolveProviderPlanRef>[0];
  const settings = await loadPlatformSettings({ useServiceClient: true });
  const override = resolveCountryPlanPrice(settings.country_plan_price, country as Parameters<typeof resolveCountryPlanPrice>[1], tier);
  const entry: Entry = override ?? (tierPricing ? {
    price: Number(tierPricing.price),
    provider_plan_refs: tierPricing.provider_plan_refs as NonNullable<Entry>['provider_plan_refs'],
    provider_plan_refs_by_interval: tierPricing.provider_plan_refs_by_interval as NonNullable<Entry>['provider_plan_refs_by_interval'],
  } : null);
  return resolveProviderPlanRef(entry, interval as Parameters<typeof resolveProviderPlanRef>[1], 'paystack');
}
