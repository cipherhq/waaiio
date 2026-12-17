import type { SupabaseClient } from '@supabase/supabase-js';
import { isWebOrderingEligible } from './web-ordering-eligibility';
import type { WebShopConfig } from './web-shop-types';

/**
 * Whether a shop that already passed the step-1 shop gate (isShopEligible) may also take orders
 * online (#1201 step 2, WS-E1/E2/E4): country processor Paystack or Stripe (the same
 * countries.payment_gateway authority as resolveBusinessGateway), not Ghana, and not a
 * custom-order or parcel shop. Returns null when not, or when anything fails (fail closed).
 */
export async function loadWebShopConfig(
  service: SupabaseClient,
  business: { id: string; country_code: string | null },
  slug: string,
  orderUrl: string,
): Promise<WebShopConfig | null> {
  const cc = business.country_code;
  if (!cc) return null;
  try {
    const [countryRes, bizRes] = await Promise.all([
      service.from('countries').select('payment_gateway, currency_code').eq('code', cc).eq('is_active', true).maybeSingle(),
      service.from('businesses').select('metadata').eq('id', business.id).maybeSingle(),
    ]);
    if (countryRes.error || bizRes.error) return null;
    const gateway = (countryRes.data as { payment_gateway?: string } | null)?.payment_gateway || null;
    const currency = (countryRes.data as { currency_code?: string } | null)?.currency_code || 'NGN';
    const meta = ((bizRes.data as { metadata?: Record<string, unknown> } | null)?.metadata || {}) as Record<string, unknown>;
    if (!isWebOrderingEligible({ gateway, countryCode: cc, customOrderMode: !!meta.custom_order_mode, logisticsMode: !!meta.logistics_mode })) {
      return null;
    }
    return { businessId: business.id, slug, currency, countryCode: cc, orderUrl, webEligible: true };
  } catch {
    return null;
  }
}
