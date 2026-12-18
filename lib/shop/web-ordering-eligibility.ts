/**
 * Web Shop Step 2 — ordering eligibility checks.
 * Determines if a shop/product can offer "Order online" vs "Order on WhatsApp" only.
 * Issue #1201 | WS-E1 through WS-E6
 *
 * Pure functions (no DB calls) — the caller loads data and passes it in.
 */

const WEB_CHECKOUT_GATEWAYS = new Set(['paystack', 'stripe']);

export interface WebOrderingEligibilityInput {
  gateway: string | null;
  countryCode: string | null;
  customOrderMode?: boolean;
  logisticsMode?: boolean;
}

export function isWebOrderingEligible(input: WebOrderingEligibilityInput): boolean {
  if (input.countryCode === 'GH') return false;
  if (!input.gateway || !WEB_CHECKOUT_GATEWAYS.has(input.gateway)) return false;
  if (input.customOrderMode) return false;
  if (input.logisticsMode) return false;
  return true;
}

export function isProductWebCartable(product: {
  price: number;
  addons?: Array<{ is_negotiable?: boolean }>;
}): boolean {
  if (product.price === 0) return false;
  if (product.addons?.some(a => a.is_negotiable)) return false;
  return true;
}

export interface DeliveryZoneForWeb {
  id: string;
  name: string;
  price: number;
  estimated_time: string | null;
  is_pickup: boolean;
  is_negotiable: boolean;
}

export function getWebDeliveryZones(zones: DeliveryZoneForWeb[]): {
  available: DeliveryZoneForWeb[];
  allNegotiable: boolean;
} {
  const nonNegotiable = zones.filter(z => !z.is_negotiable);
  return {
    available: nonNegotiable,
    allNegotiable: nonNegotiable.length === 0 && zones.length > 0,
  };
}
