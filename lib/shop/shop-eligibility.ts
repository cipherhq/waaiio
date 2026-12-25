/**
 * Web shop (#1201 step 1): who gets a page at waaiio.com/s/<slug>. One rule, shared by the
 * page (lib/shop/public-shop.ts) and the dashboard's "Share your store link", so the dashboard
 * never shares a /s/ link that would show "Not Found".
 *
 * An active business with a bot code, messaging not suspended, ordering on, and the shop's own
 * "Web shop page" switch (businesses.metadata.web_shop_enabled; missing = on) not off. The
 * directory's hide flags are not read: hidden means the directory page only (Owner 2026-11-29).
 *
 * Pure (no imports) so the client dashboard can use it.
 */
export interface ShopEligibilityInput {
  status: string | null | undefined;
  messaging_suspended?: boolean | null;
  bot_code?: string | null;
  web_shop_enabled?: unknown;
  hasOrdering: boolean;
}

export function isShopEligible(b: ShopEligibilityInput): boolean {
  if (!b.bot_code || !String(b.bot_code).trim()) return false;
  if (b.status !== 'active') return false;
  if (b.messaging_suspended === true) return false;
  if (b.web_shop_enabled === false) return false;
  return b.hasOrdering;
}

/**
 * The web storefront off-switch (#1557), decoupled from ordering so it applies to every web
 * surface — products (/s/), service booking (/b/) and reservations (/property/) alike. True only
 * when a reachable business (active, messaging not suspended) has turned its storefront off
 * (businesses.metadata.web_shop_enabled === false; missing = on). A suspended, inactive or
 * missing business is NOT "off": those keep their existing Not-Found handling and must not leak a
 * name or logo through the off landing. Ordering is deliberately not required here, so a
 * scheduling-only merchant with the switch on is never treated as off.
 *
 * Pure (no imports) so server routes and the client dashboard can share it.
 */
export interface WebShopOffInput {
  status: string | null | undefined;
  messaging_suspended?: boolean | null;
  web_shop_enabled?: unknown;
}

export function isWebShopOff(b: WebShopOffInput): boolean {
  if (b.status !== 'active') return false;
  if (b.messaging_suspended === true) return false;
  return b.web_shop_enabled === false;
}
