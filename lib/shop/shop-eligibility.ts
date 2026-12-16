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
