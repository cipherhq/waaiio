/**
 * Web shop step 1 (#1201): the read-only shop at waaiio.com/s/<slug> and its product pages
 * at /s/<slug>/<productId>.
 *
 * Product rules are the bot's (ordering.flow.ts browse_catalog), through the same helpers:
 * active and not deleted, on sale today in the business timezone (filterAvailableToday, M555),
 * in stock (isProductAvailable / computeVariantAvailability), Today's Menu first
 * (hasAvailabilityLimit), then by category ("Other items" when none; the bot keeps "Menu").
 * A product page shows a product only if it is in this same list, so it follows every rule.
 *
 * Products are read server-side with the service client and an explicit public column list.
 * Stock counts are read only to hide sold-out items and never leave this module. The product
 * id is the only internal id returned (it is the product page address). Cost, metadata and
 * other private columns are never read.
 */
import type { SupabaseClient } from '@supabase/supabase-js';
import { formatCurrency, type CountryCode } from '@/lib/constants';
import { filterAvailableToday } from '@/lib/products/availability-today';
import { hasAvailabilityLimit } from '@/lib/products/availability';
import { isProductAvailable, computeVariantAvailability } from '@/lib/bot/flows/shared/product-availability';
import { getEnabledCapabilities } from '@/lib/capabilities/service';
import { getPoweredByInteractiveFooter } from '@/lib/whitelabel';
import { buildShortMerchantLink } from '@/lib/url';
import { isShopEligible } from './shop-eligibility';

/** The only product columns this page reads. */
export const PUBLIC_PRODUCT_COLUMNS =
  'id, name, description, price, category, image_url, gallery_urls, has_variants, variant_options, track_inventory, stock_quantity, available_days, available_from, available_until';
/** The only variant columns this page reads. */
export const PUBLIC_VARIANT_COLUMNS = 'product_id, label, price, stock_quantity, is_active';

/** Same limit as the bot's catalog query. */
const PRODUCT_LIMIT = 100;
const MAX_GALLERY = 3;
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** Customer-facing words (Owner-approved via the coordinator, 2026-12-15, #1201 step 1). */
export const ORDER_BUTTON_LABEL = 'Order on WhatsApp';
export const NOTHING_TODAY_TEXT = 'Nothing available right now. Check back later!';
export const SHOP_LINK_TEXT = 'See our products →';
export const POWERED_BY_TEXT = 'Powered by Waaiio';
export const SIZES_HEADING = 'Sizes';
export const OPTIONS_HEADING = 'Options';
export const TODAYS_MENU_TITLE = "Today's Menu";
export const NO_CATEGORY_TITLE = 'Other items';

export interface ShopBusiness {
  id: string;
  name: string;
  slug: string;
  bot_code: string | null;
  country_code: string | null;
}

export interface ShopOption { label: string; price: string }
export interface ShopProduct {
  /** The product page address: /s/<slug>/<id>. */
  id: string;
  name: string;
  /** The product's own category, or null (the shop groups those under "Other items"). */
  category: string | null;
  description: string | null;
  /** Fixed price, or the lowest option price when the product has options. */
  price: string;
  /** Numeric price for cart calculations (smallest unit the DB stores, e.g. kobo equivalent). */
  rawPrice: number;
  hasOptions: boolean;
  /** "Sizes" when the product's one option type is a size, else "Options". */
  optionsHeading: string;
  images: string[];
  options: ShopOption[];
}
export interface ShopSection { title: string; todaysMenu: boolean; products: ShopProduct[] }

export type ShopResult =
  | { kind: 'unavailable' }
  | { kind: 'ok'; sections: ShopSection[]; orderUrl: string; whiteLabel: boolean };

interface ProductRow {
  id: string;
  name: string;
  description: string | null;
  price: number;
  category: string | null;
  image_url: string | null;
  gallery_urls: string[] | null;
  has_variants: boolean;
  variant_options: Array<{ name?: unknown }> | null;
  track_inventory: boolean;
  stock_quantity: number | null;
  available_days: number[] | null;
  available_from: string | null;
  available_until: string | null;
}
interface VariantRow { product_id: string; label: string; price: number; stock_quantity: number | null; is_active: boolean }

/** "Order on WhatsApp": the business's waaiio.com order link (#1201 B4). Never wa.me, never a query string. */
export function shopOrderUrl(business: { id: string; bot_code: string | null }): string {
  return `${buildShortMerchantLink(business.bot_code, business.id)}/order`;
}

/**
 * Who gets a shop: an active business (the public view only returns active ones) with a bot code,
 * messaging not suspended, ordering switched on, the shop's own web shop switch not off
 * (businesses.metadata.web_shop_enabled; missing = on). The rule is isShopEligible (shared with the
 * dashboard). A shop with no products still gets its page, showing NOTHING_TODAY_TEXT.
 * Returns the plan tier for the white-label footer rule, or null when not eligible.
 */
async function eligibleTier(
  service: SupabaseClient, business: ShopBusiness,
): Promise<{ tier: string | null; isWhitelabel: boolean | null } | null> {
  if (!business.bot_code || !String(business.bot_code).trim()) return null;
  const { data, error } = await service
    .from('businesses')
    .select('status, messaging_suspended, category, subscription_tier, is_whitelabel, web_shop_enabled:metadata->web_shop_enabled')
    .eq('id', business.id)
    .maybeSingle();
  if (error || !data) return null;
  const row = data as {
    status: string; messaging_suspended: boolean | null; category: string | null;
    subscription_tier: string | null; is_whitelabel: boolean | null; web_shop_enabled?: unknown;
  };
  // Cheap checks first; capabilities only when the rest passes.
  if (!isShopEligible({ ...row, bot_code: business.bot_code, hasOrdering: true })) return null;
  const caps = await getEnabledCapabilities(service, business.id, row.category ?? undefined);
  return isShopEligible({ ...row, bot_code: business.bot_code, hasOrdering: caps.includes('ordering') })
    ? { tier: row.subscription_tier, isWhitelabel: row.is_whitelabel } : null;
}

function optionsHeading(p: ProductRow): string {
  const axes = Array.isArray(p.variant_options) ? p.variant_options : [];
  return axes.length === 1 && typeof axes[0]?.name === 'string' && /\bsizes?\b/i.test(axes[0].name)
    ? SIZES_HEADING : OPTIONS_HEADING;
}

function toShopProduct(p: ProductRow, variants: VariantRow[], cc: CountryCode): ShopProduct {
  const options = p.has_variants
    ? variants
      .filter(v => v.product_id === p.id && v.is_active && (v.stock_quantity === null || v.stock_quantity > 0))
      .map(v => ({ label: v.label, amount: Number(v.price) }))
    : [];
  const lowest = options.length > 0 ? Math.min(...options.map(o => o.amount)) : Number(p.price);
  const images = [p.image_url, ...(Array.isArray(p.gallery_urls) ? p.gallery_urls.slice(0, MAX_GALLERY) : [])]
    .filter((u): u is string => typeof u === 'string' && /^https:\/\//i.test(u));
  return {
    id: p.id,
    name: p.name,
    category: p.category || null,
    description: p.description || null,
    price: formatCurrency(lowest, cc),
    rawPrice: lowest,
    hasOptions: options.length > 0,
    optionsHeading: optionsHeading(p),
    images,
    options: options.map(o => ({ label: o.label, price: formatCurrency(o.amount, cc) })),
  };
}

function byCategory(products: ProductRow[]): Array<[string, ProductRow[]]> {
  const map = new Map<string, ProductRow[]>();
  for (const p of products) {
    if (!p.category) continue;
    if (!map.has(p.category)) map.set(p.category, []);
    map.get(p.category)!.push(p);
  }
  const entries = Array.from(map.entries());
  // Products with no category come last, under "Other items" (Owner 2026-12-15).
  const none = products.filter(p => !p.category);
  if (none.length > 0) entries.push([NO_CATEGORY_TITLE, none]);
  return entries;
}

/**
 * Load the shop for a business already read from the public view. Any database error means
 * "unavailable" (never a 500, never partial private data).
 */
export async function loadPublicShop(
  service: SupabaseClient,
  business: ShopBusiness,
  now: Date = new Date(),
): Promise<ShopResult> {
  try {
    const eligible = await eligibleTier(service, business);
    if (!eligible) return { kind: 'unavailable' };

    const { data: rows, error } = await service
      .from('products')
      .select(PUBLIC_PRODUCT_COLUMNS)
      .eq('business_id', business.id)
      .eq('is_active', true)
      .is('deleted_at', null)
      .order('sort_order')
      .limit(PRODUCT_LIMIT);
    if (error) return { kind: 'unavailable' };
    const active = (rows || []) as unknown as ProductRow[];
    const orderUrl = shopOrderUrl(business);
    // Same footer rule as the bot: businesses.is_whitelabel, when set, wins over the plan.
    const whiteLabel = getPoweredByInteractiveFooter(eligible.tier, eligible.isWhitelabel) === undefined;
    // No active products: the page still shows (header, order button, NOTHING_TODAY_TEXT).
    if (active.length === 0) return { kind: 'ok', sections: [], orderUrl, whiteLabel };

    const cc = (business.country_code || 'NG') as CountryCode;

    // M555: only items on sale today (business timezone), as the bot.
    const today = await filterAvailableToday(service, business.id, active, business.country_code, now);

    const variantIds = today.filter(p => p.has_variants).map(p => p.id);
    let variants: VariantRow[] = [];
    if (variantIds.length > 0) {
      const { data: vRows, error: vErr } = await service
        .from('product_variants')
        .select(PUBLIC_VARIANT_COLUMNS)
        .in('product_id', variantIds)
        .eq('is_active', true)
        .order('sort_order');
      if (vErr) return { kind: 'unavailable' };
      variants = (vRows || []) as unknown as VariantRow[];
    }
    const variantAvail = computeVariantAvailability(variants);
    const onSale = today.filter(p => isProductAvailable(p, variantAvail, p.id));

    const sections: ShopSection[] = [];
    const todays = onSale.filter(hasAvailabilityLimit);
    let rest = onSale;
    // Bot parity: Today's Menu first only when some, not all, of what is on sale today is day-limited.
    if (todays.length > 0 && todays.length < onSale.length) {
      sections.push({ title: TODAYS_MENU_TITLE, todaysMenu: true, products: todays.map(p => toShopProduct(p, variants, cc)) });
      rest = onSale.filter(p => !hasAvailabilityLimit(p));
    }
    for (const [title, items] of byCategory(rest)) {
      sections.push({ title, todaysMenu: false, products: items.map(p => toShopProduct(p, variants, cc)) });
    }
    return { kind: 'ok', sections, orderUrl, whiteLabel };
  } catch {
    return { kind: 'unavailable' };
  }
}

export type ProductResult =
  | { kind: 'unavailable' }
  | { kind: 'ok'; product: ShopProduct; orderUrl: string; whiteLabel: boolean };

/**
 * One product for /s/<slug>/<productId>: shown only when it is in this business's shop list today,
 * so another business's product, an inactive or deleted one, or one not on sale today is unavailable.
 */
export async function loadPublicProduct(
  service: SupabaseClient,
  business: ShopBusiness,
  productId: string,
  now: Date = new Date(),
): Promise<ProductResult> {
  if (!UUID_RE.test(productId)) return { kind: 'unavailable' };
  const shop = await loadPublicShop(service, business, now);
  if (shop.kind !== 'ok') return { kind: 'unavailable' };
  const product = shop.sections.flatMap(s => s.products).find(p => p.id === productId);
  if (!product) return { kind: 'unavailable' };
  return { kind: 'ok', product, orderUrl: shop.orderUrl, whiteLabel: shop.whiteLabel };
}
