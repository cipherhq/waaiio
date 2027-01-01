/**
 * Canonical public origin and URLs for the web storefront (Owner 2026-12-24).
 *
 * The shop lives at its own home, `waaiio.shop`, with clean URLs:
 *   shop     → waaiio.shop/<store-slug>
 *   product  → waaiio.shop/<store-slug>/<product-slug>
 * Old `waaiio.com/s/<slug>` links keep working: next.config redirects them to
 * the matching waaiio.shop address (see lib/shop/shop-domain-routing.ts).
 *
 * The WhatsApp share link is separate and NOT affected — it stays
 * `waaiio.com/m/<BOTCODE>` (lib/url.ts). Only the web storefront moves.
 *
 * Rollout is config-gated. When `NEXT_PUBLIC_SHOP_URL` is unset (the default,
 * and the state until the Owner points DNS at waaiio.shop), every function here
 * returns exactly the old `<app-origin>/s/<slug>` behaviour, so nothing changes
 * in production until the env var is set and the app is redeployed.
 */

/** App origin for non-shop links (dashboard, /m/, marketing). Mirrors siteUrl()/sitemap. */
function appOrigin(): string {
  return (process.env.NEXT_PUBLIC_APP_URL || 'https://www.waaiio.com').replace(/\/+$/, '');
}

/** Configured storefront origin (e.g. https://waaiio.shop), or null when not set. */
function configuredShopOrigin(): string | null {
  const raw = process.env.NEXT_PUBLIC_SHOP_URL?.trim();
  if (!raw) return null;
  const trimmed = raw.replace(/\/+$/, '');
  try {
    // Reject a malformed value rather than build broken links from it.
    return new URL(trimmed).origin;
  } catch {
    return null;
  }
}

/**
 * The origin customer-facing storefront URLs are built on: the configured
 * waaiio.shop origin when set, else the app origin (unchanged default).
 * Exported so the dashboard "show shop URL" display resolves to the same place.
 */
export function shopOrigin(): string {
  return configuredShopOrigin() ?? appOrigin();
}

/**
 * Absolute public URL for a shop page, or a product page when `productSegment`
 * (the product's per-shop slug or id) is given.
 *
 * - Shop domain configured → clean `https://waaiio.shop/<slug>[/<product>]`.
 * - Not configured → `<app-origin>/s/<slug>[/<product>]` (exactly as before).
 */
export function publicShopUrl(slug: string, productSegment?: string): string {
  const tail = productSegment ? `${slug}/${productSegment}` : slug;
  const shop = configuredShopOrigin();
  if (shop) return `${shop}/${tail}`;
  return `${appOrigin()}/s/${tail}`;
}

/**
 * Where a web-shop order page lives, for links built away from the shop (#1742): the payment
 * return page runs on the app domain, but a shop-domain order's access cookie exists only on the
 * shop domain. Shop domain configured → `https://waaiio.shop/order/<id>`; not configured →
 * `<fallbackOrigin>/order/<id>`, where the default empty origin keeps the same-host path (exactly
 * as before) and server links pass their existing app origin.
 */
export function webOrderPageHref(orderId: string, fallbackOrigin = ''): string {
  return `${configuredShopOrigin() ?? fallbackOrigin}/order/${orderId}`;
}
