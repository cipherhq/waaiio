import type { SupabaseClient } from '@supabase/supabase-js';
import { getEnabledCapabilities } from '@/lib/capabilities/service';
import { resolveBusinessGateway } from '@/lib/payments/gateway-resolver';
import { isShopEligible } from './shop-eligibility';
import { isWebOrderingEligible } from './web-ordering-eligibility';

export interface WebCheckoutBusiness {
  id: string;
  name: string;
  country_code: string;
  bot_code: string;
  timezone: string | null;
  gateway: string;
  currency: string | null;
}

/**
 * Server gate for every web checkout step (#1201 step 2, WS-E1–E6): the shop page
 * would show (isShopEligible: active, bot code, messaging on, web shop switch on,
 * ordering on) AND "Order online" is allowed (Paystack/Stripe, not Ghana, not a
 * custom-order or parcel shop). Re-read on each request, so a shop that changes
 * payment company or switches its web shop off stops taking web orders at once.
 * Returns null on any failure (fail closed).
 */
export async function loadWebCheckoutBusiness(
  service: SupabaseClient,
  businessId: string,
): Promise<WebCheckoutBusiness | null> {
  try {
    const { data: biz, error } = await service
      .from('businesses')
      .select('id, name, status, messaging_suspended, bot_code, country_code, category, timezone, metadata')
      .eq('id', businessId)
      .maybeSingle();
    if (error || !biz) return null;
    const meta = ((biz as { metadata?: Record<string, unknown> }).metadata || {}) as Record<string, unknown>;
    const shopInput = {
      status: biz.status as string,
      messaging_suspended: biz.messaging_suspended as boolean | null,
      bot_code: biz.bot_code as string | null,
      web_shop_enabled: meta.web_shop_enabled,
    };
    if (!isShopEligible({ ...shopInput, hasOrdering: true })) return null;
    const caps = await getEnabledCapabilities(service, biz.id as string, (biz.category as string) ?? undefined);
    if (!isShopEligible({ ...shopInput, hasOrdering: caps.includes('ordering') })) return null;

    const gw = await resolveBusinessGateway(service, biz.id as string);
    if (!isWebOrderingEligible({
      gateway: gw.gateway,
      countryCode: biz.country_code as string | null,
      customOrderMode: !!meta.custom_order_mode,
      logisticsMode: !!meta.logistics_mode,
    })) return null;

    return {
      id: biz.id as string,
      name: biz.name as string,
      country_code: biz.country_code as string,
      bot_code: biz.bot_code as string,
      timezone: (biz.timezone as string | null) ?? null,
      gateway: gw.gateway as string,
      currency: gw.currency ?? null,
    };
  } catch {
    return null;
  }
}
