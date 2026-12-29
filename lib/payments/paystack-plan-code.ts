import type { SupabaseClient } from '@supabase/supabase-js';
import { loadPlatformSettings } from '@/lib/platformSettings';
import { resolveCountryPlanPrice, resolveProviderPlanRef, type CountryPlanPriceEntry } from '@/lib/payments/planPrice';
import type { BillingInterval } from '@/lib/payments/billingInterval';

/**
 * The Paystack plan code a shop's checkout uses for this tier and interval, resolved the same way as
 * app/api/onboarding/subscribe/route.ts: the country plan-price override wins, else the country's
 * pricing entry; month takes the flat code with the legacy `paystack_plan_code` fallback, a
 * non-month term its per-interval code. Null when it cannot be resolved, which the caller treats as
 * a mismatch (fail closed).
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
  const pricing = countryRow?.pricing as Record<string, unknown> | null | undefined;
  const tierPricing = pricing?.[tier];
  if (!tierPricing || typeof tierPricing !== 'object') return null;
  const tp = tierPricing as Record<string, unknown>;

  const settings = await loadPlatformSettings({ useServiceClient: true });
  const planOverride = resolveCountryPlanPrice(settings.country_plan_price, country as Parameters<typeof resolveCountryPlanPrice>[1], tier);
  const providerRefs = (planOverride?.provider_plan_refs ?? tp.provider_plan_refs) as Record<string, string> | undefined;

  let code: unknown;
  if (interval === 'month') {
    code = providerRefs?.paystack || tp.paystack_plan_code;
  } else {
    const priceEntry: CountryPlanPriceEntry = planOverride ?? {
      price: Number(tp.price),
      provider_plan_refs: providerRefs,
      provider_plan_refs_by_interval: tp.provider_plan_refs_by_interval as CountryPlanPriceEntry['provider_plan_refs_by_interval'],
    };
    code = resolveProviderPlanRef(priceEntry, interval as BillingInterval, 'paystack');
  }
  return typeof code === 'string' && code.trim() ? code.trim() : null;
}
