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
 * id is the page address; variant and add-on ids are returned in `cart` because the web cart
 * (#1201 step 2) must name them at checkout, where the server re-prices them from the database.
 * Cost, metadata and other private columns are never read.
 */
import type { SupabaseClient } from '@supabase/supabase-js';
import { formatCurrency, type CountryCode } from '@/lib/constants';
import { filterAvailableToday } from '@/lib/products/availability-today';
import { hasAvailabilityLimit } from '@/lib/products/availability';
import { isProductAvailable, computeVariantAvailability } from '@/lib/bot/flows/shared/product-availability';
import { getEnabledCapabilities } from '@/lib/capabilities/service';
import { getPoweredByInteractiveFooter } from '@/lib/whitelabel';
import { buildShortMerchantLink } from '@/lib/url';
import { isShopEligible, isWebShopOff } from './shop-eligibility';

/** The only product columns this page reads. */
export const PUBLIC_PRODUCT_COLUMNS =
  'id, slug, name, description, price, category, image_url, gallery_urls, has_variants, variant_options, track_inventory, stock_quantity, available_days, available_from, available_until, min_order_qty';
/** The only variant columns this page reads. */
export const PUBLIC_VARIANT_COLUMNS = 'id, product_id, label, price, stock_quantity, is_active';
/** The only add-on columns this page reads (same table and fields as the bot's select_addons step). */
export const PUBLIC_ADDON_COLUMNS = 'id, product_id, name, price, price_type, unit_label, min_quantity, max_quantity, is_required, is_negotiable';
/** The bot offers at most this many add-ons per product (ordering.flow.ts select_addons). */
export const MAX_ADDONS_PER_PRODUCT = 9;

/** Same limit as the bot's catalog query. */
const PRODUCT_LIMIT = 100;
const MAX_GALLERY = 3;
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
/** A product slug: lowercase letters, digits and single hyphens (never a path, never empty). */
const SLUG_RE = /^[a-z0-9]+(?:-[a-z0-9]+)*$/;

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

/** One add-on the web cart may offer, with the bot's rules. Prices are in major units. */
export interface ShopCartAddon {
  id: string;
  name: string;
  price: number;
  /** 'per_unit' asks for a quantity (min/max); 'fixed' is always quantity 1. */
  priceType: 'fixed' | 'per_unit';
  unitLabel: string | null;
  minQuantity: number;
  maxQuantity: number | null;
  isRequired: boolean;
}

/**
 * What the web cart needs for one product (#1201 step 2, WS-C2..C4, WS-E4).
 * `mode`: 'quick' = add straight from the list; 'options' = choose a variant and/or add-ons on
 * the product page first; 'whatsapp' = not orderable online (price on request, or an add-on that is
 * negotiable or priced by quote).
 */
export interface ShopCartFacts {
  mode: 'quick' | 'options' | 'whatsapp';
  /** Product base price in major units (used when there are no variants). */
  basePrice: number;
  minOrderQty: number;
  /** Active, in-stock variants with a price above zero, in the bot's order. */
  variants: Array<{ id: string; label: string; price: number }>;
  addons: ShopCartAddon[];
}

export interface ShopProduct {
  /** The product's stable id (still the fallback URL segment when it has no slug yet). */
  id: string;
  /** The product's per-shop URL slug; null for a product created before slugs existed. */
  slug: string | null;
  name: string;
  /** The product's own category, or null (the shop groups those under "Other items"). */
  category: string | null;
  description: string | null;
  /** Fixed price, or the lowest option price when the product has options. */
  price: string;
  /** The same price as a number, in major units (naira, dollars), as stored on the product. */
  rawPrice: number;
  hasOptions: boolean;
  /** "Sizes" when the product's one option type is a size, else "Options". */
  optionsHeading: string;
  images: string[];
  options: ShopOption[];
  cart: ShopCartFacts;
}
export interface ShopSection { title: string; todaysMenu: boolean; products: ShopProduct[] }

export type ShopResult =
  | { kind: 'unavailable' }
  | { kind: 'off'; orderUrl: string }
  | { kind: 'ok'; sections: ShopSection[]; orderUrl: string; whiteLabel: boolean };

interface ProductRow {
  id: string;
  slug: string | null;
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
  min_order_qty?: number | null;
}
interface VariantRow { id: string; product_id: string; label: string; price: number; stock_quantity: number | null; is_active: boolean }
export interface AddonRow {
  id: string; product_id: string; name: string; price: number; price_type: string; unit_label: string | null;
  min_quantity: number | null; max_quantity: number | null; is_required: boolean | null; is_negotiable: boolean | null;
}

/**
 * The URL segment for a product page /s/<store>/<segment>: its stable per-shop slug, or its id as
 * a fallback for a product that has no slug yet (#1550). Used by every product link, canonical and
 * OpenGraph URL so they all point at the same address.
 */
export function productUrlId(p: Pick<ShopProduct, 'id' | 'slug'>): string {
  return p.slug || p.id;
}

/** "Order on WhatsApp": the business's waaiio.com order link (#1201 B4). Never wa.me, never a query string. */
export function shopOrderUrl(business: { id: string; bot_code: string | null }): string {
  return `${buildShortMerchantLink(business.bot_code, business.id)}/order`;
}

/**
 * Who gets a shop: an active business (the public view only returns active ones) with a bot code,
 * messaging not suspended and ordering switched on. Such a business is then split by its own web
 * storefront switch (businesses.metadata.web_shop_enabled; missing = on): switch on → the live
 * shop (its plan tier, for the white-label footer rule); switch off → `{ off: true }`, the
 * WhatsApp-only landing (#1557). A business that would never get a /s/ page anyway (no bot code,
 * inactive, suspended or no ordering) returns null regardless of the switch, so it keeps its
 * existing Not-Found handling and never leaks a name or logo through the off landing.
 * A shop with no products still gets its page, showing NOTHING_TODAY_TEXT.
 */
async function eligibleTier(
  service: SupabaseClient, business: ShopBusiness,
): Promise<{ tier: string | null; isWhitelabel: boolean | null } | { off: true } | null> {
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
  // Base eligibility as if the switch were on (hence web_shop_enabled forced undefined); the switch
  // decides live-shop vs off landing only after the base passes. Cheap checks before capabilities.
  const base = { ...row, web_shop_enabled: undefined, bot_code: business.bot_code };
  if (!isShopEligible({ ...base, hasOrdering: true })) return null;
  const caps = await getEnabledCapabilities(service, business.id, row.category ?? undefined);
  if (!isShopEligible({ ...base, hasOrdering: caps.includes('ordering') })) return null;
  if (isWebShopOff(row)) return { off: true };
  return { tier: row.subscription_tier, isWhitelabel: row.is_whitelabel };
}

function optionsHeading(p: ProductRow): string {
  const axes = Array.isArray(p.variant_options) ? p.variant_options : [];
  return axes.length === 1 && typeof axes[0]?.name === 'string' && /\bsizes?\b/i.test(axes[0].name)
    ? SIZES_HEADING : OPTIONS_HEADING;
}

/**
 * The web cart facts for one product, from rows already read. Pure so the rules can be tested:
 * add-on rows must be this product's active add-ons in sort order; `addonsFailed` means the add-on
 * read failed, so no product may be added online (fail closed; "Order on WhatsApp" still works).
 */
export function cartFacts(
  p: { id: string; price: number; has_variants: boolean; min_order_qty?: number | null },
  variants: Array<{ id: string; product_id: string; label: string; price: number; stock_quantity: number | null; is_active: boolean }>,
  addonRows: AddonRow[],
  addonsFailed = false,
): ShopCartFacts {
  const minOrderQty = Math.max(1, Math.floor(Number(p.min_order_qty) || 1));
  const basePrice = Number(p.price);
  const mine = addonRows.filter(a => a.product_id === p.id);
  const vs = p.has_variants
    ? variants
      .filter(v => v.product_id === p.id && v.is_active && (v.stock_quantity === null || v.stock_quantity > 0) && Number(v.price) > 0)
      .map(v => ({ id: v.id, label: v.label, price: Number(v.price) }))
    : [];
  const addons: ShopCartAddon[] = mine.slice(0, MAX_ADDONS_PER_PRODUCT).map(a => ({
    id: a.id,
    name: a.name,
    price: Number(a.price),
    priceType: a.price_type === 'per_unit' ? 'per_unit' : 'fixed',
    unitLabel: a.unit_label,
    minQuantity: Math.max(1, Number(a.min_quantity) || 1),
    maxQuantity: a.max_quantity == null ? null : Number(a.max_quantity),
    isRequired: !!a.is_required,
  }));
  const whatsappOnly =
    addonsFailed
    || (p.has_variants ? vs.length === 0 : !(basePrice > 0))
    // WS-E4(d)/WS-C4: any negotiable or quote-priced add-on sends the whole product to WhatsApp.
    || mine.some(a => a.is_negotiable || a.price_type === 'quote');
  const mode: ShopCartFacts['mode'] = whatsappOnly ? 'whatsapp' : (vs.length > 0 || addons.length > 0 ? 'options' : 'quick');
  return { mode, basePrice, minOrderQty, variants: whatsappOnly ? [] : vs, addons: whatsappOnly ? [] : addons };
}

function toShopProduct(p: ProductRow, variants: VariantRow[], cc: CountryCode, addonRows: AddonRow[], addonsFailed: boolean): ShopProduct {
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
    slug: p.slug || null,
    name: p.name,
    category: p.category || null,
    description: p.description || null,
    price: formatCurrency(lowest, cc),
    rawPrice: lowest,
    hasOptions: options.length > 0,
    optionsHeading: optionsHeading(p),
    images,
    options: options.map(o => ({ label: o.label, price: formatCurrency(o.amount, cc) })),
    cart: cartFacts(p, variants, addonRows, addonsFailed),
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
    // Storefront switch off: the WhatsApp-only landing, with the direct order link (#1557).
    if ('off' in eligible) return { kind: 'off', orderUrl: shopOrderUrl(business) };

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

    // Add-on facts for the web cart, in one read (bot table and order: product_addons by sort_order).
    let addonRows: AddonRow[] = [];
    let addonsFailed = false;
    if (onSale.length > 0) {
      const { data: aRows, error: aErr } = await service
        .from('product_addons')
        .select(PUBLIC_ADDON_COLUMNS)
        .in('product_id', onSale.map(p => p.id))
        .eq('is_active', true)
        .order('sort_order');
      if (aErr) addonsFailed = true;
      else addonRows = (aRows || []) as unknown as AddonRow[];
    }
    const toProduct = (p: ProductRow) => toShopProduct(p, variants, cc, addonRows, addonsFailed);

    const sections: ShopSection[] = [];
    const todays = onSale.filter(hasAvailabilityLimit);
    let rest = onSale;
    // Bot parity: Today's Menu first only when some, not all, of what is on sale today is day-limited.
    if (todays.length > 0 && todays.length < onSale.length) {
      sections.push({ title: TODAYS_MENU_TITLE, todaysMenu: true, products: todays.map(toProduct) });
      rest = onSale.filter(p => !hasAvailabilityLimit(p));
    }
    for (const [title, items] of byCategory(rest)) {
      sections.push({ title, todaysMenu: false, products: items.map(toProduct) });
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
 * One product for /s/<slug>/<identifier>, where identifier is the product's per-shop slug (#1550)
 * or, for an old or bookmarked link, its UUID. Shown only when it is in this business's shop list
 * today, so another business's product, an inactive or deleted one, or one not on sale today is
 * unavailable. Anything that is neither a slug nor a UUID (a path, say) is unavailable without a read.
 */
export async function loadPublicProduct(
  service: SupabaseClient,
  business: ShopBusiness,
  identifier: string,
  now: Date = new Date(),
): Promise<ProductResult> {
  if (!UUID_RE.test(identifier) && !SLUG_RE.test(identifier)) return { kind: 'unavailable' };
  const shop = await loadPublicShop(service, business, now);
  if (shop.kind !== 'ok') return { kind: 'unavailable' };
  const product = shop.sections.flatMap(s => s.products).find(p => p.slug === identifier || p.id === identifier);
  if (!product) return { kind: 'unavailable' };
  return { kind: 'ok', product, orderUrl: shop.orderUrl, whiteLabel: shop.whiteLabel };
}
