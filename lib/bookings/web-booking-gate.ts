import { isWebShopOff } from '@/lib/shop/shop-eligibility';

/** The business fields the web-booking off-gate reads (select status, messaging_suspended, metadata). */
export interface WebBookingBusiness {
  status?: string | null;
  messaging_suspended?: boolean | null;
  metadata?: unknown;
}

/**
 * #1557 F6: is public web booking/reservation refused because this business turned its web
 * storefront off (businesses.metadata->web_shop_enabled === false; missing = on)? Decoupled from
 * the ordering capability (via isWebShopOff), so a scheduling-only merchant with the switch on
 * still books. Callers select status, messaging_suspended and metadata, and MUST apply this before
 * any slot/intake/booking side effect — it is the only enforcement layer for booking (no DB-level
 * equivalent), so it fails closed.
 */
export function webBookingDisabled(business: WebBookingBusiness): boolean {
  const meta = (business.metadata ?? null) as Record<string, unknown> | null;
  return isWebShopOff({
    status: business.status,
    messaging_suspended: business.messaging_suspended,
    web_shop_enabled: meta?.web_shop_enabled,
  });
}
