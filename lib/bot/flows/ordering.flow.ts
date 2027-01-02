import { persistStoreCustomerEmail, reuseStoreCustomerEmail } from './shared/customer-email';
import { quoteOrderTax, isTaxTermsChanged } from '@/lib/tax/server-quote';
import type { TaxSnapshot } from '@/lib/tax/calculation';
import { prepareFreeCompletion } from './shared/free-completion';
import type { FlowDefinition, FlowContext, PromptMessage, ValidationResult } from './types';
import { getFlowCopy, fillFlowCopy } from './flow-localization';
import { createWhatsAppUser, findUserByPhone, isReservedEmailDomain } from './shared/user';
import { initializePayment } from './shared/payment';
import { findOrderLateBlock } from '@/lib/payments/late-payment-guard';
import { checkDvaPaymentForOrder, lateIvePaidForOrder, lateIvePaidForPayment, lateIvePaidMessage, LATE_IVE_PAID_RETRY } from '@/lib/payments/late-payment-ive-paid';
import { lateDueDate, noSecondChargeChatText } from '@/lib/payments/late-payment-words';
import { paystackPayLinkTransferNote } from './shared/paystack-transfer-note';
import { validatePromoForCheckout } from '@/lib/promotions/checkout-eligibility';
import { clearOrderPromo, findCheckoutPromo, isPromoDeclineCode, isPromoEntryPostback, isPromoTap, promoEntryPrompt, resolvePromoEntryPostback } from './shared/checkout-promo-navigation';
import { truncTitle } from '../utils/truncate';
import { getOrderConfirmationMessage } from './shared/templates';
import { handlePostCompletion } from './shared/post-completion';
import { getTermsPrompt, getBusinessTermsUrl } from './shared/terms';
import { notifyOwnerNewOrder, notifyOwnerNewQuoteRequest } from './shared/notify-owner';
import { createNotification } from './shared/notifications';
import { evaluateRules } from '@/lib/bot/automation/rules-engine';
import { triggerSequences } from '@/lib/bot/automation/sequence-service';
import { formatCurrency, getCurrencyCode, type CountryCode } from '@/lib/constants';
import { analyzeReceipt, receiptMatchesExpected } from '@/lib/bot/receipt-ocr';
import { checkBankTransferEligibility, createPendingTransfer, formatBankTransferBlock, submitTransferProof, BANK_ONLY_BUTTONS } from './shared/bank-transfer';
import { awaitTransferProof, bankTransferPaymentPrompt } from './shared/bank-transfer-proof';
import { parseIvePaidInput, isIvePaidInput } from '@/lib/bot/flows/shared/ive-paid-input';
import { checkTierLimit } from '@/lib/tier-limits';
import { logger } from '@/lib/logger';
import { safeLogErrorContext } from '@/lib/errors';
import { buildSavedCardOffer, handleSavedCardInput } from './shared/saved-card-flow';
import { explicitOrderCancellation, explicitSavedCardCancellation } from './shared/order-cancellation';
import { safeButtons } from './shared/safe-interactive';
import { isProductAvailable, computeVariantAvailability, getViableAxisValues } from './shared/product-availability';
import { filterAvailableToday } from '@/lib/products/availability-today';
import { hasAvailabilityLimit, type ProductAvailability } from '@/lib/products/availability';
import { catalogChoicePrompt, isTypedCatalogName, matchCatalogName } from './shared/catalog-name-selection';
import { pageListRows, isListPageNav, nextListPage, LIST_PAGE_MORE, LIST_PAGE_PREV } from './shared/list-pages';
import { getCheckoutMapsProvider } from '@/lib/maps/provider';
import { LOCATION_PIN_TEXT } from '@/lib/bot/handlers/location-pin';
import {
  WAAIIO_DELIVERY_PAYMENT_READY, WD_DROPOFF_STEP, attachCheckoutQuote, checkCheckoutEligibility, checkoutQuoteState, createCheckoutQuote,
  phoneDigits, requoteCheckout, resolvePinDropoff, resolveTypedDropoff, toMinor, voidCheckoutQuotes,
  type CheckoutQuote, type QuoteRefusal,
} from '@/lib/waaiio-delivery/checkout';
import { WD_COPY, km as wdKm } from '@/lib/waaiio-delivery/bot-copy';
import { customerFeeOnlineLines, withCustomerFeeLines, withCustomerFeePrice } from '@/lib/payments/customerFeeDisplay';


const PRODUCT_PICK_COLUMNS = 'id, name, price, category, stock_quantity, track_inventory, low_stock_threshold, has_variants, image_url, variant_options, min_order_qty, available_days, available_from, available_until';

function productPickerQuery(ctx: FlowContext) {
  return ctx.supabase.from('products').select(PRODUCT_PICK_COLUMNS)
    .eq('business_id', ctx.business!.id).eq('is_active', true).is('deleted_at', null);
}

async function orderableProducts<T extends ProductAvailability & Parameters<typeof isProductAvailable>[0] & { id: string }>(
  ctx: FlowContext, products: T[],
): Promise<T[]> {
  const onSale = await filterAvailableToday(ctx.supabase, ctx.business!.id, products, ctx.business?.country_code);
  const variantIds = onSale.filter(p => p.has_variants).map(p => p.id);
  const { data: variants } = variantIds.length > 0
    ? await ctx.supabase.from('product_variants').select('product_id, stock_quantity, is_active')
      .in('product_id', variantIds).eq('is_active', true)
    : { data: [] };
  const availability = computeVariantAvailability(variants || []);
  return onSale.filter(p => isProductAvailable(p, availability, p.id));
}

function hasSelectableStock(product: { has_variants: boolean; stock_quantity: number | null }): boolean {
  return product.has_variants || product.stock_quantity === null || product.stock_quantity > 0;
}

async function typedCatalogProductMatch(input: string, ctx: FlowContext) {
  const name = input.trim().replace(/[\\%_]/g, '\\$&');
  const { data: exactNames } = await productPickerQuery(ctx).ilike('name', name).limit(100);
  let match = matchCatalogName(input, await orderableProducts(ctx, (exactNames || []).filter(hasSelectableStock)));
  if (!match.selected && match.choices.length === 0) {
    const { data: catalog } = await productPickerQuery(ctx).order('sort_order').limit(100);
    match = matchCatalogName(input, await orderableProducts(ctx, (catalog || []).filter(hasSelectableStock)));
  }
  return match;
}

function productChoiceDescription(ctx: FlowContext, item: { has_variants: boolean; price: number }) {
  return item.has_variants ? getFlowCopy(ctx.copyLang, 'ordering.multiple_options')
    : formatCurrency(item.price, ctx.business?.country_code || 'NG');
}

type CatalogProductMatch = Awaited<ReturnType<typeof typedCatalogProductMatch>>;
type CatalogProduct = NonNullable<CatalogProductMatch['selected']>;

function selectedCatalogProduct(product: CatalogProduct): ValidationResult {
  return {
    valid: true,
    data: {
      current_product_id: product.id,
      current_product_name: product.name,
      current_product_price: product.price,
      current_product_has_variants: product.has_variants,
      current_product_image_url: product.image_url || null,
      current_product_variant_options: product.variant_options || [],
      current_stock_quantity: product.has_variants ? null : product.stock_quantity,
      current_min_order_qty: product.min_order_qty || 1,
    },
  };
}

async function validateCatalogProductId(
  input: string, ctx: FlowContext, unavailable: string,
): Promise<ValidationResult | undefined> {
  const { data: product } = await productPickerQuery(ctx).eq('id', input).single();
  if (!product) return undefined;
  if (!hasSelectableStock(product) || !(await orderableProducts(ctx, [product])).length) {
    return {
      valid: false,
      errorMessage: !hasSelectableStock(product)
        ? `Sorry, ${product.name} is out of stock.`
        : unavailable,
    };
  }
  return selectedCatalogProduct(product);
}

async function validateTypedCatalogProduct(
  input: string, ctx: FlowContext, unavailable: string, existingMatch?: CatalogProductMatch,
): Promise<ValidationResult> {
  if (!isTypedCatalogName(input, ctx.mediaType, ctx.verifiedVoiceTranscript)) return { valid: false, errorMessage: unavailable };
  const match = existingMatch ?? await typedCatalogProductMatch(input, ctx);
  if (match.choices.length > 0) {
    return catalogChoicePrompt(match.choices, ctx.copyLang, item => productChoiceDescription(ctx, item));
  }
  return match.selected ? selectedCatalogProduct(match.selected) : { valid: false, errorMessage: unavailable };
}

async function validateCatalogProduct(input: string, ctx: FlowContext, unavailable: string): Promise<ValidationResult> {
  return (await validateCatalogProductId(input, ctx, unavailable)) ?? validateTypedCatalogProduct(input, ctx, unavailable);
}

type CategoryChoice = { id: string; name: string };

async function readCategoryProducts(ctx: FlowContext, category: string) {
  let query = productPickerQuery(ctx);
  // Same grouping as browse_catalog: unassigned products are listed under Menu.
  query = category === 'Menu'
    ? query.or('category.is.null,category.eq.Menu,category.eq.""')
    : query.eq('category', category);
  const { data } = await query.order('sort_order').limit(100);
  return orderableProducts(ctx, data || []);
}

async function readVisibleCategories(ctx: FlowContext, inCart: boolean): Promise<CategoryChoice[]> {
  const d = ctx.session.session_data;
  const browseByCategory = ctx.business?.metadata?.ordering_browse_by_category === true;
  if ((inCart && browseByCategory) || (!inCart && d._today_menu_shown)) return [];
  // The prompt records whether it displayed categories. Missing state belongs
  // to sessions opened before this change; reconstruct their list from the catalog.
  const categoryMenuShown = d._category_menu_shown;
  if (categoryMenuShown === false) return [];
  let query = productPickerQuery(ctx).order('sort_order').limit(100);
  const matchedIds = !inCart ? d._matched_product_ids as string[] | undefined : undefined;
  if (matchedIds?.length) query = query.in('id', matchedIds);
  const { data } = await query;
  const products = await orderableProducts(ctx, data || []);
  if (categoryMenuShown !== true) {
    const todaysItems = products.filter(hasAvailabilityLimit);
    if (!inCart && !d._full_menu && !matchedIds?.length && todaysItems.length > 0 && todaysItems.length < products.length) return [];
    const groupCount = new Set(products.map(p => p.category || 'Menu')).size;
    if (groupCount < 2 || (!(browseByCategory && !inCart) && products.length <= (inCart ? 9 : 10))) return [];
  }
  const names = [...new Set<string>(products.filter(hasSelectableStock).map(p => p.category || 'Menu'))];
  return names.map(name => ({ id: `cat:${name}`, name }));
}

function categorySelection(category: string, inCart: boolean): ValidationResult {
  return { valid: true, data: { _selected_category: category, _category_page: 0, ...(inCart ? { _action: 'category' } : {}) } };
}

function exactNameChoices<T extends { id: string; name: string }>(
  input: string, match: { selected: T | null; choices: T[] },
): T[] {
  return match.selected ? [match.selected] : match.choices.filter(choice => matchCatalogName(input, [choice]).selected);
}

/** Resolve typed labels only at the menus that actually display category rows. */
async function validateCatalogCategory(
  input: string, ctx: FlowContext, inCart: boolean, unavailable: string,
): Promise<ValidationResult | undefined> {
  if (input.startsWith('cat:')) {
    const category = input.slice(4);
    return category && (await readCategoryProducts(ctx, category)).some(hasSelectableStock)
      ? categorySelection(category, inCart)
      : { valid: false, errorMessage: unavailable };
  }
  if (!isTypedCatalogName(input, ctx.mediaType, ctx.verifiedVoiceTranscript)) return undefined;
  const categories = await readVisibleCategories(ctx, inCart);
  const categoryMatch = matchCatalogName(input, categories);
  const exactCategories = exactNameChoices(input, categoryMatch);
  // Customers may type the visible shortened list row, including its ellipsis.
  // A shortened label is a suggestion and never an automatic selection.
  const shortened = categories.filter(category => category.name.length > 24 &&
    matchCatalogName(input, [{ ...category, name: truncTitle(category.name, 24) }]).selected);
  const categoryChoices = exactCategories.length ? exactCategories
    : shortened.length ? shortened.slice(0, 3) : categoryMatch.choices;
  if (!categoryChoices.length) return undefined;

  const productMatch = await typedCatalogProductMatch(input, ctx);
  const exactProducts = exactNameChoices(input, productMatch);
  if (!exactCategories.length && exactProducts.length && !inCart) {
    return validateTypedCatalogProduct(input, ctx, unavailable, productMatch);
  }
  if (exactCategories.length === 1 && !exactProducts.length) {
    return categorySelection(exactCategories[0].name, inCart);
  }

  // On a collision the customer explicitly chooses a category or a product.
  // Keep labels first in the description so even long names retain their role.
  const productChoices = exactCategories.length ? exactProducts : (inCart ? [] : productMatch.choices);
  // Share three slots, reserving one from each kind when both are present.
  const shownCategories = categoryChoices.slice(0, productChoices.length ? 2 : 3);
  const shownProducts = productChoices.slice(0, 3 - shownCategories.length);
  const choices = [
    ...shownCategories.map(category => ({ ...category, detail: getFlowCopy(ctx.copyLang, 'ordering.category_label') })),
    ...shownProducts.map(product => ({
      ...product, detail: [getFlowCopy(ctx.copyLang, 'ordering.product_label'), productChoiceDescription(ctx, product)].join(' · '),
    })),
  ].map(choice => {
    const title = truncTitle(choice.name, 24);
    return { id: choice.id, name: title, detail: [choice.detail, title !== choice.name ? choice.name : ''].filter(Boolean).join(' · ') };
  });
  return catalogChoicePrompt(choices, ctx.copyLang, choice => choice.detail);
}

/** Preserve product-ID precedence and stock checks before interpreting text labels. */
async function validateCatalogMenu(
  input: string, ctx: FlowContext, inCart: boolean, unavailable: string,
): Promise<ValidationResult> {
  if (!input.startsWith('cat:')) {
    const byId = await validateCatalogProductId(input, ctx, unavailable);
    if (byId) return inCart && byId.valid ? { ...byId, data: { ...byId.data, _action: 'add_more' } } : byId;
  }
  const category = await validateCatalogCategory(input, ctx, inCart, unavailable);
  if (category) return category;
  return inCart ? { valid: false, errorMessage: unavailable } : validateTypedCatalogProduct(input, ctx, unavailable);
}

interface OptionGroup {
  name: string;
  values: string[];
}

interface CartItem {
  product_id: string;
  name: string;
  quantity: number;
  price: number;
  variant_id?: string;
  variant_label?: string;
  addons?: Array<{ id: string; name: string; price: number; quantity?: number }>;
}

interface AddonRecord {
  id: string;
  name: string;
  price: number;
  price_type: 'fixed' | 'per_unit' | 'quote';
  unit_label: string | null;
  min_quantity: number | null;
  max_quantity: number | null;
  is_required: boolean;
  is_negotiable: boolean;
}

/** Calculate cart total including addons */
function calculateCartTotal(cart: CartItem[]): number {
  let total = 0;
  for (const item of cart) {
    total += item.price * item.quantity;
    if (item.addons) {
      for (const a of item.addons) {
        total += a.price * (a.quantity || 1);
      }
    }
  }
  return total;
}

/** Route to the correct step after a product is selected */
function routeAfterProductSelection(d: Record<string, unknown>, meta?: Record<string, unknown>): string {
  // Custom order mode: skip variants/quantity → go to custom collection steps
  if (meta?.custom_order_mode) {
    d.custom_order_started = true;
    return 'collect_style_photo';
  }
  if (!d.current_product_has_variants) return 'select_quantity';
  const variantOptions = (d.current_product_variant_options as OptionGroup[]) || [];
  if (variantOptions.length >= 2 && variantOptions.every(g => g.name && g.values.length > 0)) {
    d.current_option_axis_index = 0;
    d.current_selected_options = {};
    return 'select_option_axis';
  }
  return 'select_variant';
}

/** Extra product photos sent with the main image (Owner decision 2026-11-04, #879; same limit as services). */
const MAX_PRODUCT_GALLERY_IMAGES = 3;

/**
 * Gallery photos for the current product, sent once per product per conversation.
 * Skips any URL already shown as the main or variant image. A failed lookup
 * returns no photos and leaves the product unmarked, so the step still works.
 */
async function productGalleryMessages(ctx: FlowContext, shownImageUrl?: string | null): Promise<PromptMessage[]> {
  const d = ctx.session.session_data;
  const productId = d.current_product_id as string | undefined;
  if (!productId || !ctx.business) return [];

  const sentIds = Array.isArray(d._gallery_sent_product_ids) ? (d._gallery_sent_product_ids as string[]) : [];
  if (sentIds.includes(productId)) return [];

  let galleryUrls: unknown[] = [];
  try {
    const { data, error } = await ctx.supabase
      .from('products')
      .select('gallery_urls')
      .eq('id', productId)
      .eq('business_id', ctx.business.id)
      .maybeSingle();
    if (error) throw error;
    galleryUrls = Array.isArray(data?.gallery_urls) ? data.gallery_urls : [];
  } catch (err) {
    logger.warn('[ORDERING] Product gallery lookup failed, sending main image only:', err);
    return [];
  }

  d._gallery_sent_product_ids = [...sentIds, productId];

  const alreadyShown = new Set([d.current_product_image_url, shownImageUrl].filter(Boolean));
  const picked: string[] = [];
  for (const url of galleryUrls) {
    if (typeof url !== 'string' || !url || alreadyShown.has(url) || picked.includes(url)) continue;
    picked.push(url);
    if (picked.length === MAX_PRODUCT_GALLERY_IMAGES) break;
  }
  return picked.map(url => ({ type: 'image' as const, imageUrl: url }));
}

/**
 * Quantities offered as reply buttons at select_quantity: the minimum and the
 * two numbers after it (WhatsApp allows 3 reply buttons), never more than the
 * stock left. Null stock = not tracked = no cap. Empty when nothing can be ordered.
 */
export function quantityChoices(minQty: number, available: number | null): number[] {
  const min = Math.max(1, Math.floor(minQty) || 1);
  return [min, min + 1, min + 2].filter(n => n <= 9999 && (available === null || n <= available));
}

type ListRow = { title: string; description?: string; postbackText: string };

/** Row id of "See full menu" on the Today's Menu list. */
const FULL_MENU_ROW = 'full_menu';

/** "More" / "Previous" rows for a paged list, in the customer's language. */
function listPageNav(lang: FlowContext['copyLang']): { prev: ListRow; more: ListRow } {
  return {
    prev: { title: getFlowCopy(lang, 'nav.previous_page'), description: getFlowCopy(lang, 'nav.previous_desc'), postbackText: LIST_PAGE_PREV },
    more: { title: getFlowCopy(lang, 'nav.more_options'), description: getFlowCopy(lang, 'nav.more_desc'), postbackText: LIST_PAGE_MORE },
  };
}

/**
 * Rows for the "add more items or checkout" list. Checkout opens every page.
 * Up to 9 products fit beside it as before; a bigger catalog lists its
 * categories (several) or pages its products (one), so no list passes
 * Meta's 10-row limit and every product stays reachable.
 */
function addMoreListRows(
  ctx: FlowContext,
  products: Array<{ id: string; name: string; price: number; category: string | null; has_variants: boolean | null }>,
  checkoutItem: ListRow,
): ListRow[] {
  const cc = (ctx.business?.country_code || 'NG') as CountryCode;
  const d = ctx.session.session_data;
  d._category_menu_shown = false;
  const productRows = products.map(p => ({
    title: truncTitle(p.name, 24),
    description: p.has_variants ? getFlowCopy(ctx.copyLang, 'ordering.multiple_options') : formatCurrency(p.price, cc),
    postbackText: p.id,
  }));
  if (productRows.length <= 9) return [checkoutItem, ...productRows];

  const categoryCounts = new Map<string, number>();
  for (const p of products) {
    const cat = p.category || 'Menu';
    categoryCounts.set(cat, (categoryCounts.get(cat) || 0) + 1);
  }
  d._category_menu_shown = categoryCounts.size > 1;
  const rows = categoryCounts.size > 1
    ? Array.from(categoryCounts, ([cat, n]) => ({ title: truncTitle(cat, 24), description: `${n} item${n !== 1 ? 's' : ''}`, postbackText: `cat:${cat}` }))
    : productRows;
  const paged = pageListRows<ListRow>(rows, d._cart_page, { ...listPageNav(ctx.copyLang), fixed: [checkoutItem] });
  d._cart_page = paged.page;
  return paged.rows;
}

// ── Waaiio Delivery at checkout (requirements r3.1 PR-2) ──
// Owner decision 2026-12-09: the delivery choice list shows a fee-less "Waaiio Delivery" row; only a customer who taps
// it is asked for a drop-off (W-D2 → W-D3/W-D4), then quoted (W-D5). Pickup customers are never asked for a location.
// Session keys (never coordinates, WD-S7): _wd_can (the row is offered), _wd_picked (the row was tapped), _wd_offer
// (the quote as shown), _wd_chosen (W-D5 Continue), _wd_text (typed address, kept for the delivery notes), _wd_formatted
// (its geocode, shown in W-D3), _wd_need_pin, _wd_from_summary (W-D5 Continue returns to the summary), _wd_off (dropped
// for this checkout after a refusal or W-D9 Cancel), _wd_next, _wd_notice, _wd_dropped (W-D6 / W-D7 shown at the summary:
// every answer goes back to the delivery choice), _zone_page.

/** Goods value of the cart in kobo: items and add-ons, less the promo discount. */
function wdGoodsMinor(d: Record<string, unknown>): number {
  const goods = calculateCartTotal((d.cart as CartItem[]) || []) - ((d.discount_amount as number) || 0);
  return toMinor(Math.max(0, goods));
}

/**
 * #1728: whether the cart (or the item being built) still holds a "Price Request" extra. Worked out from the cart each
 * time, against the ids of extras seen to be quote-priced, so removing the item makes Waaiio Delivery offerable again.
 */
function cartHasQuoteAddon(d: Record<string, unknown>): boolean {
  const ids = new Set((d._quote_addon_ids as string[] | undefined) || []);
  if (ids.size === 0) return false;
  const inCart = ((d.cart as CartItem[]) || []).some(item => item.addons?.some(a => ids.has(a.id)));
  const building = ((d.current_addons as Array<{ id: string }>) || []).some(a => ids.has(a.id));
  return inCart || building;
}

/** Kinds of order Waaiio Delivery never serves, known before any database call (WD-F19). */
function wdOfferable(ctx: FlowContext): boolean {
  const d = ctx.session.session_data;
  const meta = (ctx.business?.metadata || {}) as Record<string, unknown>;
  return !!ctx.business && !!ctx.session.id && !meta.logistics_mode && !d.custom_order_started && !d._force_quote_mode
    && !d._has_negotiable_addon && !cartHasQuoteAddon(d);
}

async function wdEligibility(ctx: FlowContext) {
  return checkCheckoutEligibility(ctx.supabase, getCheckoutMapsProvider(), {
    businessId: ctx.business!.id, phone: phoneDigits(ctx.from), goodsMinor: wdGoodsMinor(ctx.session.session_data),
  });
}

function wdRefusalText(refusal: QuoteRefusal): string {
  return refusal === 'not_for_address' ? WD_COPY.notForAddress : WD_COPY.notNow;
}

/**
 * Drop Waaiio Delivery from this checkout: void the session's open quotes and forget the choice. When it had been
 * chosen, the delivery address it set is cleared too, so the customer picks another option afresh.
 */
async function wdDrop(ctx: FlowContext, off = false): Promise<void> {
  const d = ctx.session.session_data;
  if (off) d._wd_off = true;
  if (d._wd_offer && ctx.business && ctx.session.id) {
    try { await voidCheckoutQuotes(ctx.supabase, ctx.business.id, ctx.session.id); } catch (err) {
      logger.warn('[ORDERING] Waaiio Delivery quote void failed', safeLogErrorContext(err));
    }
  }
  if (d._wd_chosen) { delete d.delivery_address; delete d.delivery_type; delete d.address_confirmed; }
  for (const k of ['_wd_offer', '_wd_chosen', '_wd_picked', '_wd_text', '_wd_formatted', '_wd_need_pin', '_wd_from_summary',
    '_wd_next', '_wd_dropped', '_zone_page']) delete d[k];
}

/** Quote a drop-off point; refusals become a notice (W-D6 / W-D7) and drop the option. */
async function wdQuote(ctx: FlowContext, source: 'pin' | 'address', where: { point: { lat: number; lng: number };
  formatted: string; countryCode: string | null }, notes: string | null): Promise<ValidationResult> {
  const provider = getCheckoutMapsProvider();
  const e = await wdEligibility(ctx);
  if (!provider || !e.eligible) return { valid: true, data: { _wd_next: 'drop', _wd_notice: WD_COPY.notNow } };
  const q = await createCheckoutQuote(ctx.supabase, provider, { businessId: ctx.business!.id, sessionId: ctx.session.id,
    phone: phoneDigits(ctx.from), source, point: where.point, formatted: where.formatted, countryCode: where.countryCode,
    notes, goodsMinor: wdGoodsMinor(ctx.session.session_data), place: e.place });
  if (!q.ok) return { valid: true, data: { _wd_next: 'drop', _wd_notice: wdRefusalText(q.refusal) } };
  return { valid: true, data: { _wd_offer: q.quote, _wd_next: 'offer', _wd_need_pin: false } };
}

/** Where the drop-off steps go next. */
async function wdRoute(ctx: FlowContext): Promise<string> {
  const d = ctx.session.session_data;
  const next = d._wd_next as string | undefined;
  delete d._wd_next;
  if (typeof d._wd_notice === 'string') {
    const text = d._wd_notice;
    delete d._wd_notice;
    if (ctx.deferredTransitionMessages) ctx.deferredTransitionMessages.push({ type: 'text', text });
    else await ctx.sender.sendText({ to: ctx.from, text });
  }
  if (next === 'confirm') return 'wd_confirm_dropoff';
  if (next === 'pin') return WD_DROPOFF_STEP;
  if (next === 'offer') return 'wd_quote_confirm';
  // Refused (W-D6 / W-D7): the customer chooses another option; the row is not offered again in this checkout.
  await wdDrop(ctx, true);
  return 'select_delivery_zone';
}

/**
 * The current payment link may be unrelated to the DVA receipt that funds
 * this exact order. A DVA hold stops another payment attempt; an existing
 * F18 late/payment-review record retains its prior messaging authority.
 */
type DvaOrderReply = {message:string;confirmed:boolean};
async function currentDvaPaymentMessage(ctx: FlowContext, paymentId?: string): Promise<DvaOrderReply | null> {
  const orderId = ctx.session.session_data.order_id;
  const answer = await checkDvaPaymentForOrder(ctx.supabase, {
    orderId, businessId: ctx.session.business_id, customerId: ctx.session.user_id,
  });
  if (!answer || typeof orderId !== 'string') return null;
  const paymentLate = paymentId ? await lateIvePaidForPayment(ctx.supabase, paymentId) : null;
  const orderLate = paymentLate || await lateIvePaidForOrder(ctx.supabase, orderId);
  return {message:lateIvePaidMessage(orderLate || answer),confirmed:!orderLate && 'text' in answer && Boolean(answer.confirmed)};
}

async function blockDvaRetry(ctx: FlowContext, reply: DvaOrderReply): Promise<ValidationResult> {
  if (reply.confirmed) {
    await ctx.sender.sendText({to:ctx.from,text:await ctx.t(reply.message)});
    return {valid:true,data:{_action:'payment_confirmed'}};
  }
  const message=reply.message;
  // A temporarily failed read refuses this action without permanently
  // stranding an otherwise payable ordinary order after the read recovers.
  if (message !== LATE_IVE_PAID_RETRY) {
    ctx.session.session_data._payment_retry_blocked = true;
    ctx.session.session_data._late_payment_recorded = true;
  }
  return { valid: false, persistSessionDataOnFailure: true, errorMessage: message };
}

export const orderingFlow: FlowDefinition = {
  type: 'ordering',
  steps: [
    // ── Browse Catalog ──
    {
      id: 'browse_catalog',
      async skipIf(ctx: FlowContext) {
        // Skip if smart intent already added a product to cart
        return !!ctx.session.session_data._skip_browse && !!ctx.session.session_data._auto_added_to_cart;
      },
      async prompt(ctx: FlowContext): Promise<PromptMessage[]> {
        if (!ctx.business) return [{ type: 'text', text: getFlowCopy(ctx.copyLang, 'error.generic') }];

        const meta = (ctx.business.metadata || {}) as Record<string, unknown>;
        const browseByCategory = (meta.ordering_browse_by_category as boolean) || false;
        ctx.session.session_data._category_menu_shown = false;

        let query = productPickerQuery(ctx).order('sort_order').limit(100);

        // If smart intent matched specific products, only show those
        const matchedIds = ctx.session.session_data._matched_product_ids as string[] | undefined;
        if (matchedIds && matchedIds.length > 0) {
          query = query.in('id', matchedIds);
        }

        const { data: queriedProducts } = await query;
        const products = await orderableProducts(ctx, queriedProducts || []);

        if (!products || products.length === 0) {
          return [{ type: 'text', text: getFlowCopy(ctx.copyLang, 'ordering.nothing_available') }];
        }

        // Initialize cart (with timestamp for expiry)
        const CART_EXPIRY_MS = 2 * 60 * 60 * 1000; // 2 hours
        const cartCreatedAt = ctx.session.session_data.cart_created_at as number | undefined;
        const cartExpired = cartCreatedAt && Date.now() - cartCreatedAt > CART_EXPIRY_MS;
        if (!ctx.session.session_data.cart || cartExpired) {
          if (cartExpired) {
            logger.debug('[ORDERING] Cart expired, clearing stale cart');
            // Flag to show expiry notice as part of this inbound-triggered reply
            ctx.session.session_data._cart_expired_notice = true;
          }
          ctx.session.session_data.cart = [];
          ctx.session.session_data.cart_created_at = Date.now();
          // A new cart is a new visit: offer Today's Menu again
          delete ctx.session.session_data._full_menu;
          delete ctx.session.session_data._today_page;
        }

        const cc = (ctx.business.country_code || 'NG') as CountryCode;

        // Show cart expiry notice if cart was just cleared (part of this inbound reply, not unsolicited)
        const cartExpiredNotice: PromptMessage[] = [];
        if (ctx.session.session_data._cart_expired_notice) {
          delete ctx.session.session_data._cart_expired_notice;
          cartExpiredNotice.push({ type: 'text', text: getFlowCopy(ctx.copyLang, 'ordering.cart_expired') });
        }

        const formatItem = (p: typeof products[0]) => {
          let desc = p.has_variants ? getFlowCopy(ctx.copyLang, 'ordering.multiple_options') : formatCurrency(p.price, cc);
          if (!p.has_variants && p.track_inventory && p.stock_quantity !== null && p.low_stock_threshold && p.stock_quantity <= p.low_stock_threshold) {
            desc += ` (${p.stock_quantity} left)`;
          }
          return { title: truncTitle(p.name, 24), description: desc, postbackText: p.id };
        };

        // Today's Menu first: when some (not all) of what is on sale today is a
        // day-limited item (weekly menu, M555), list those first with a
        // "See full menu" row that opens the usual view below. Shops with no
        // day-limited item on sale today see exactly the usual view.
        const d = ctx.session.session_data;
        const todaysItems = products.filter(hasAvailabilityLimit);
        if (!d._full_menu && !matchedIds?.length && todaysItems.length > 0 && todaysItems.length < products.length) {
          const fullMenuRow: ListRow = {
            title: getFlowCopy(ctx.copyLang, 'ordering.see_full_menu'),
            description: getFlowCopy(ctx.copyLang, 'ordering.see_full_menu_desc'),
            postbackText: FULL_MENU_ROW,
          };
          const pagedToday = pageListRows<ListRow>(todaysItems.map(formatItem), d._today_page, { ...listPageNav(ctx.copyLang), fixed: [fullMenuRow] });
          d._today_page = pagedToday.page;
          d._today_menu_shown = true;
          return [...cartExpiredNotice, {
            type: 'list',
            title: getFlowCopy(ctx.copyLang, 'ordering.todays_menu'),
            body: fillFlowCopy(ctx.copyLang, 'ordering.todays_menu_body', { businessName: ctx.business.name }),
            buttonLabel: getFlowCopy(ctx.copyLang, 'ordering.todays_menu_button'),
            items: pagedToday.rows,
          }];
        }
        delete d._today_menu_shown;

        // Group products by category
        const categoryMap = new Map<string, typeof products>();
        for (const p of products) {
          const cat = p.category || 'Menu';
          if (!categoryMap.has(cat)) categoryMap.set(cat, []);
          categoryMap.get(cat)!.push(p);
        }
        const categories = Array.from(categoryMap.entries());

        const nav = listPageNav(ctx.copyLang);

        // Category list first: in browse-by-category mode, and whenever a
        // multi-category catalog does not fit in one list (Meta: 10 rows total)
        if (categories.length > 1 && (browseByCategory || products.length > 10)) {
          ctx.session.session_data._category_list = categories.map(([cat, items]) => cat);
          ctx.session.session_data._category_menu_shown = true;
          const paged = pageListRows<ListRow>(categories.map(([cat, items]) => ({
            title: truncTitle(cat, 24),
            description: `${items.length} item${items.length !== 1 ? 's' : ''}`,
            postbackText: `cat:${cat}`,
          })), ctx.session.session_data._browse_page, nav);
          ctx.session.session_data._browse_page = paged.page;
          return [...cartExpiredNotice, {
            type: 'list',
            title: getFlowCopy(ctx.copyLang, 'ordering.categories_title'),
            body: fillFlowCopy(ctx.copyLang, 'ordering.welcome_categories', { businessName: ctx.business.name, emoji: '🛍️' }),
            buttonLabel: getFlowCopy(ctx.copyLang, 'ordering.view_categories'),
            items: paged.rows,
          }];
        }

        // One category (or a catalog that fits): products, paged past 10
        const paged = pageListRows<ListRow>(products.map(formatItem), ctx.session.session_data._browse_page, nav);
        ctx.session.session_data._browse_page = paged.page;
        return [...cartExpiredNotice, {
          type: 'list',
          title: getFlowCopy(ctx.copyLang, 'ordering.our_catalog'),
          body: fillFlowCopy(ctx.copyLang, 'ordering.welcome', { businessName: ctx.business.name, emoji: '🛍️', noun: getFlowCopy(ctx.copyLang, 'ordering.our_catalog').toLowerCase() }),
          buttonLabel: getFlowCopy(ctx.copyLang, 'ordering.browse'),
          items: paged.rows,
        }];
      },
      async validate(input: string, ctx: FlowContext): Promise<ValidationResult> {
        if (isListPageNav(input)) {
          if (ctx.session.session_data._today_menu_shown) {
            return { valid: true, data: { _today_page: nextListPage(ctx.session.session_data._today_page, input), _list_page_nav: true } };
          }
          return { valid: true, data: { _browse_page: nextListPage(ctx.session.session_data._browse_page, input), _list_page_nav: true } };
        }

        // "See full menu" on Today's Menu: show the usual view (re-shown via the page-nav route)
        if (input === FULL_MENU_ROW) {
          return { valid: true, data: { _full_menu: true, _list_page_nav: true } };
        }

        return validateCatalogMenu(input, ctx, false, getFlowCopy(ctx.copyLang, 'invalidSelection'));
      },
      async next(ctx: FlowContext) {
        const d = ctx.session.session_data;

        // "More" / "Previous" — show the other page of this list
        if (d._list_page_nav) {
          delete d._list_page_nav;
          return 'browse_catalog';
        }

        // Smart intent auto-added product to cart → skip to checkout
        if (d._auto_added_to_cart) {
          delete d._auto_added_to_cart;
          delete d._skip_browse;
          return 'continue_or_checkout';
        }

        // Category selected → show products in that category
        if (d._selected_category) {
          return 'browse_category_items';
        }

        const meta = (ctx.business?.metadata || {}) as Record<string, unknown>;

        // Custom order mode: skip quick-add → go to custom collection steps
        if (meta.custom_order_mode) {
          d.custom_order_started = true;
          return 'collect_style_photo';
        }

        const quickAdd = meta.ordering_quick_add !== false;

        // Quick-add: simple products (no variants) with no required addons
        if (quickAdd && !d.current_product_has_variants) {
          const minQty = (d.current_min_order_qty as number) || 1;
          if (minQty <= 1) {
            const productId = d.current_product_id as string;
            const { data: requiredAddons } = await ctx.supabase
              .from('product_addons')
              .select('id')
              .eq('product_id', productId)
              .eq('is_active', true)
              .eq('is_required', true)
              .limit(1);

            if (!requiredAddons || requiredAddons.length === 0) {
              d.current_quantity = 1;
              d.current_addons = [];
              d._addon_action = 'skip';
              return 'add_to_cart';
            }
          }
        }

        return routeAfterProductSelection(d, meta);
      },
    },

    // ── Browse Category Items (shows products within a selected category) ──
    {
      id: 'browse_category_items',
      async prompt(ctx: FlowContext): Promise<PromptMessage[]> {
        const d = ctx.session.session_data;
        const selectedCat = d._selected_category as string;
        const cc = (ctx.business?.country_code || 'NG') as CountryCode;

        const products = await readCategoryProducts(ctx, selectedCat);

        if (!products || products.length === 0) {
          delete d._selected_category;
          return [{
            type: 'buttons',
            body: fillFlowCopy(ctx.copyLang, 'ordering.nothing_in_category', { category: selectedCat }),
            buttons: [
              { id: 'back_to_categories', title: getFlowCopy(ctx.copyLang, 'ordering.other_categories') },
              { id: 'cancel_order', title: getFlowCopy(ctx.copyLang, 'nav.cancel') },
            ],
          }];
        }

        const backRow = { title: getFlowCopy(ctx.copyLang, 'ordering.back_to_categories'), description: getFlowCopy(ctx.copyLang, 'ordering.browse_other'), postbackText: 'back_to_categories' };
        const paged = pageListRows<ListRow>(products.map(p => {
          let desc = p.has_variants ? getFlowCopy(ctx.copyLang, 'ordering.multiple_options') : formatCurrency(p.price, cc);
          if (!p.has_variants && p.track_inventory && p.stock_quantity !== null && p.low_stock_threshold && p.stock_quantity <= p.low_stock_threshold) {
            desc += ` (${p.stock_quantity} left)`;
          }
          return { title: truncTitle(p.name, 24), description: desc, postbackText: p.id };
        }), d._category_page, { ...listPageNav(ctx.copyLang), fixed: [backRow] });
        d._category_page = paged.page;

        const cart = (d.cart as CartItem[]) || [];
        const cartInfo = cart.length > 0
          ? `\n\n🛒 Cart: ${cart.length} item${cart.length !== 1 ? 's' : ''} — ${formatCurrency(calculateCartTotal(cart), cc)}`
          : '';

        // The list heading already shows the category name, so the message
        // repeats it only when the heading had to shorten it.
        const listTitle = truncTitle(selectedCat, 24);
        const fullName = listTitle === selectedCat ? '' : `*${selectedCat}*`;
        const bodyLead = [fullName, cartInfo.trim()].filter(Boolean).join('\n\n');
        return [{
          type: 'list',
          title: listTitle,
          body: `${bodyLead ? `${bodyLead}\n\n` : ''}${getFlowCopy(ctx.copyLang, 'ordering.select_an_item')}`,
          buttonLabel: getFlowCopy(ctx.copyLang, 'ordering.view_items'),
          items: paged.rows,
        }];
      },
      async validate(input: string, ctx: FlowContext): Promise<ValidationResult> {
        if (isListPageNav(input)) {
          return { valid: true, data: { _category_page: nextListPage(ctx.session.session_data._category_page, input), _list_page_nav: true } };
        }

        if (input === 'back_to_categories') {
          delete ctx.session.session_data._selected_category;
          return { valid: true, data: { _back_to_categories: true } };
        }

        if (input === 'cancel_order') {
          await ctx.sender.sendText({ to: ctx.from, text: await ctx.t('❌ Order cancelled.\n👉 Send *Hi* to start over.') });
          return { valid: true, data: { _cancel_order: true } };
        }

        const result = await validateCatalogProduct(input, ctx, getFlowCopy(ctx.copyLang, 'ordering.item_not_found'));
        if (result.valid) delete ctx.session.session_data._selected_category;
        return result;
      },
      async next(ctx: FlowContext) {
        const d = ctx.session.session_data;

        if (d._cancel_order) {
          return null;
        }

        // "More" / "Previous" — show the other page of this category
        if (d._list_page_nav) {
          delete d._list_page_nav;
          return 'browse_category_items';
        }

        if (d._back_to_categories) {
          delete d._back_to_categories;
          return 'browse_catalog';
        }

        const meta = (ctx.business?.metadata || {}) as Record<string, unknown>;

        // Custom order mode: skip quick-add → go to custom collection steps
        if (meta.custom_order_mode) {
          d.custom_order_started = true;
          return 'collect_style_photo';
        }

        const quickAdd = meta.ordering_quick_add !== false;

        // Quick-add for simple products
        if (quickAdd && !d.current_product_has_variants) {
          const minQty = (d.current_min_order_qty as number) || 1;
          if (minQty <= 1) {
            const productId = d.current_product_id as string;
            const { data: requiredAddons } = await ctx.supabase
              .from('product_addons')
              .select('id')
              .eq('product_id', productId)
              .eq('is_active', true)
              .eq('is_required', true)
              .limit(1);

            if (!requiredAddons || requiredAddons.length === 0) {
              d.current_quantity = 1;
              d.current_addons = [];
              d._addon_action = 'skip';
              return 'add_to_cart';
            }
          }
        }

        return routeAfterProductSelection(d, meta);
      },
    },

    // ── Select Option Axis (multi-axis sequential selection) ──
    {
      id: 'select_option_axis',
      async prompt(ctx: FlowContext): Promise<PromptMessage[]> {
        const d = ctx.session.session_data;
        const variantOptions = (d.current_product_variant_options as OptionGroup[]) || [];
        const axisIndex = (d.current_option_axis_index as number) || 0;
        const axis = variantOptions[axisIndex];

        if (!axis) {
          return [{ type: 'text', text: getFlowCopy(ctx.copyLang, 'error.generic') }];
        }

        const productId = d.current_product_id as string;
        const selectedOptions = (d.current_selected_options as Record<string, string>) || {};

        // Query active available variants for this product
        const { data: allVariants } = await ctx.supabase
          .from('product_variants')
          .select('id, options, stock_quantity, is_active')
          .eq('product_id', productId)
          .eq('is_active', true);

        // Use production helper for viable axis values
        const viableValues = getViableAxisValues(
          (allVariants || []).map(v => ({ options: (v.options as Record<string, string>) || {}, stock_quantity: v.stock_quantity, is_active: v.is_active })),
          selectedOptions,
          axis.name,
        );

        const availableValues = axis.values.filter(val => viableValues.includes(val));

        if (availableValues.length === 0) {
          // Clear stale option state so retry starts fresh
          delete d.current_selected_options;
          delete d.current_option_axis_index;
          return [{
            type: 'buttons',
            body: `Sorry, all available options for *${d.current_product_name}* are out of stock.`,
            buttons: [
              { id: 'browse_more', title: getFlowCopy(ctx.copyLang, 'ordering.try_another') },
              { id: 'cancel_order', title: getFlowCopy(ctx.copyLang, 'nav.cancel') },
            ],
          }];
        }

        const messages: PromptMessage[] = [];

        // On first axis, send product image
        if (axisIndex === 0 && d.current_product_image_url) {
          messages.push({
            type: 'image',
            imageUrl: d.current_product_image_url as string,
            caption: `${d.current_product_name}`,
          });
        }
        if (axisIndex === 0) {
          messages.push(...await productGalleryMessages(ctx));
        }

        messages.push({
          type: 'list',
          title: truncTitle(`Choose ${axis.name}`, 24),
          body: `Select *${axis.name}* for *${d.current_product_name}*:`,
          buttonLabel: truncTitle(`Choose ${axis.name}`, 20),
          items: availableValues.map(val => ({
            title: truncTitle(val, 24),
            description: '',
            postbackText: val,
          })),
        });

        return messages;
      },
      async validate(input: string, ctx: FlowContext): Promise<ValidationResult> {
        const d = ctx.session.session_data;

        // Handle recovery actions from all-options-OOS prompt
        if (input === 'browse_more') {
          return { valid: true, data: { _axis_recovery: 'browse_more' } };
        }
        if (input === 'cancel_order') {
          await ctx.sender.sendText({ to: ctx.from, text: await ctx.t('❌ Order cancelled.\n👉 Send *Hi* to start over.') });
          return { valid: true, data: { _axis_recovery: 'cancel' } };
        }

        const variantOptions = (d.current_product_variant_options as OptionGroup[]) || [];
        const axisIndex = (d.current_option_axis_index as number) || 0;
        const axis = variantOptions[axisIndex];

        if (!axis) return { valid: false, errorMessage: getFlowCopy(ctx.copyLang, 'ordering.invalid_option') };

        // Re-compute viable values using production helper
        const productId = d.current_product_id as string;
        const selectedOptions = (d.current_selected_options as Record<string, string>) || {};

        const { data: allVariants } = await ctx.supabase
          .from('product_variants')
          .select('id, options, stock_quantity, is_active')
          .eq('product_id', productId)
          .eq('is_active', true);

        const viableValues = getViableAxisValues(
          (allVariants || []).map(v => ({ options: (v.options as Record<string, string>) || {}, stock_quantity: v.stock_quantity, is_active: v.is_active })),
          selectedOptions,
          axis.name,
        );

        // Match input to a viable value (case-insensitive)
        const match = viableValues.find(v => v.toLowerCase() === input.toLowerCase());
        if (!match) {
          return { valid: false, errorMessage: fillFlowCopy(ctx.copyLang, 'ordering.option_not_available', { input }) };
        }

        // Store selected option
        const newSelectedOptions = { ...selectedOptions };
        newSelectedOptions[axis.name] = match;

        return {
          valid: true,
          data: {
            current_selected_options: newSelectedOptions,
            current_option_axis_index: axisIndex + 1,
          },
        };
      },
      async next(ctx: FlowContext) {
        const d = ctx.session.session_data;

        // Handle recovery actions
        if (d._axis_recovery === 'browse_more') {
          delete d._axis_recovery;
          delete d.current_selected_options;
          delete d.current_option_axis_index;
          delete d.current_product_id;
          delete d.current_product_name;
          return 'browse_catalog';
        }
        if (d._axis_recovery === 'cancel') {
          delete d._axis_recovery;
          return null; // Terminates the flow
        }
        delete d._axis_recovery;

        const variantOptions = (d.current_product_variant_options as OptionGroup[]) || [];
        const axisIndex = (d.current_option_axis_index as number) || 0;

        // More axes remaining?
        if (axisIndex < variantOptions.length) {
          return 'select_option_axis';
        }

        // All axes done — find matching variant
        const selectedOptions = (d.current_selected_options as Record<string, string>) || {};
        const productId = d.current_product_id as string;

        const { data: variants } = await ctx.supabase
          .from('product_variants')
          .select('id, label, price, stock_quantity, image_url, options')
          .eq('product_id', productId)
          .eq('is_active', true);

        // Find variant whose options match all selected values
        const matchingVariant = (variants || []).find(v => {
          const opts = (v.options as Record<string, string>) || {};
          return Object.entries(selectedOptions).every(([key, val]) => opts[key] === val);
        });

        if (!matchingVariant) {
          return 'select_variant_error';
        }

        if (matchingVariant.stock_quantity !== null && matchingVariant.stock_quantity <= 0) {
          return 'select_variant_error';
        }

        // Store variant details
        d.current_variant_id = matchingVariant.id;
        d.current_variant_label = matchingVariant.label;
        d.current_product_price = matchingVariant.price;
        d.current_variant_image_url = matchingVariant.image_url || null;
        d.current_stock_quantity = matchingVariant.stock_quantity;

        return 'select_quantity';
      },
    },

    // ── Select Variant Error ──
    {
      id: 'select_variant_error',
      async prompt(ctx: FlowContext): Promise<PromptMessage[]> {
        return [{
          type: 'buttons',
          body: getFlowCopy(ctx.copyLang, 'ordering.variant_unavailable'),
          buttons: [
            { id: 'back_to_catalog', title: getFlowCopy(ctx.copyLang, 'ordering.try_another') },
            { id: 'cancel_order', title: getFlowCopy(ctx.copyLang, 'nav.cancel') },
          ],
        }];
      },
      async validate(input: string, ctx: FlowContext): Promise<ValidationResult> {
        if (input === 'back_to_catalog') {
          return { valid: true, data: { _variant_action: 'retry' } };
        }
        if (input === 'cancel_order') {
          await ctx.sender.sendText({ to: ctx.from, text: await ctx.t('❌ Order cancelled.\n👉 Send *Hi* to start over.') });
          return { valid: true, data: { _variant_action: 'cancel' } };
        }
        return { valid: false, errorMessage: 'Please tap *Try Another* or *Cancel*.' };
      },
      async next(ctx: FlowContext) {
        if (ctx.session.session_data._variant_action === 'retry') {
          delete ctx.session.session_data._variant_action;
          return 'browse_catalog';
        }
        return null;
      },
    },

    // ── Select Variant (single-axis / legacy flat) ──
    {
      id: 'select_variant',
      async skipIf(ctx: FlowContext) {
        const hints = ctx.session.session_data._variant_hints as string[] | undefined;
        if (!hints || hints.length === 0) return false;

        const productId = ctx.session.session_data.current_product_id as string;
        if (!productId) return false;

        const { data: variants } = await ctx.supabase
          .from('product_variants')
          .select('id, label, price, stock_quantity')
          .eq('product_id', productId)
          .eq('is_active', true)
          .order('sort_order');

        const available = (variants || []).filter(v => v.stock_quantity === null || v.stock_quantity > 0);
        if (available.length === 0) return false;

        // Try to match variant by hint keywords
        const matched = available.find(v => {
          const label = v.label.toLowerCase();
          return hints.some(h => label.includes(h) || h.includes(label));
        });

        if (matched) {
          ctx.session.session_data.current_variant_id = matched.id;
          ctx.session.session_data.current_variant_label = matched.label;
          ctx.session.session_data.current_product_price = matched.price;
          ctx.session.session_data.current_stock_quantity = matched.stock_quantity;
          return true;
        }

        return false; // No match — show picker
      },
      async prompt(ctx: FlowContext): Promise<PromptMessage[]> {
        const d = ctx.session.session_data;
        const productId = d.current_product_id as string;

        const { data: variants } = await ctx.supabase
          .from('product_variants')
          .select('id, label, price, stock_quantity, image_url')
          .eq('product_id', productId)
          .eq('is_active', true)
          .order('sort_order');

        const available = (variants || []).filter(v => v.stock_quantity === null || v.stock_quantity > 0);

        if (available.length === 0) {
          return [{ type: 'text', text: `Sorry, all options for *${d.current_product_name}* are out of stock.` }];
        }

        const messages: PromptMessage[] = [];

        // Send product image if available
        if (d.current_product_image_url) {
          messages.push({
            type: 'image',
            imageUrl: d.current_product_image_url as string,
            caption: `${d.current_product_name}`,
          });
        }
        messages.push(...await productGalleryMessages(ctx));

        const cc = (ctx.business?.country_code || 'NG') as CountryCode;
        messages.push({
          type: 'list',
          title: truncTitle(d.current_product_name as string, 24),
          body: fillFlowCopy(ctx.copyLang, 'ordering.choose_option', { productName: d.current_product_name as string }),
          buttonLabel: getFlowCopy(ctx.copyLang, 'ordering.select_option'),
          items: available.map(v => ({
            title: truncTitle(v.label, 24),
            description: (formatCurrency(v.price, cc) + (v.stock_quantity !== null && v.stock_quantity <= 3 ? ` (${v.stock_quantity} left)` : '')).slice(0, 72),
            postbackText: v.id,
          })),
        });

        return messages;
      },
      async validate(input: string, ctx: FlowContext): Promise<ValidationResult> {
        const d = ctx.session.session_data;
        const { data: variant } = await ctx.supabase
          .from('product_variants')
          .select('id, label, price, stock_quantity, image_url')
          .eq('id', input)
          .eq('product_id', d.current_product_id as string)
          .eq('is_active', true)
          .single();

        if (!variant) return { valid: false, errorMessage: getFlowCopy(ctx.copyLang, 'invalidSelection') };

        if (variant.stock_quantity !== null && variant.stock_quantity <= 0) {
          return { valid: false, errorMessage: `Sorry, ${variant.label} is out of stock.` };
        }

        return {
          valid: true,
          data: {
            current_variant_id: variant.id,
            current_variant_label: variant.label,
            current_product_price: variant.price,
            current_variant_image_url: variant.image_url || null,
            current_stock_quantity: variant.stock_quantity,
          },
        };
      },
      async next() { return 'select_quantity'; },
    },

    // ── Collect Style Photo (Custom Order) ──
    {
      id: 'collect_style_photo',
      async skipIf(ctx: FlowContext): Promise<boolean> {
        const meta = (ctx.business?.metadata || {}) as Record<string, unknown>;
        const config = (meta.custom_order_config || {}) as Record<string, unknown>;
        return config.require_style_photo === false;
      },
      async prompt(ctx: FlowContext): Promise<PromptMessage[]> {
        return [{
          type: 'text',
          text: getFlowCopy(ctx.copyLang, 'ordering.style_photo_prompt'),
        }];
      },
      async validate(input: string, ctx: FlowContext): Promise<ValidationResult> {
        if (ctx.mediaType === 'audio' || ctx.mediaType === 'voice') return { valid: false, errorMessage: getFlowCopy(ctx.copyLang, 'ordering.style_photo_hint') };
        const text = input.toLowerCase().trim();
        if (text === 'skip') {
          return { valid: true, data: { custom_style_photo_url: null } };
        }
        // If we have a media URL from the message, use it
        if (ctx.mediaUrl) {
          return { valid: true, data: { custom_style_photo_url: ctx.mediaUrl } };
        }
        return { valid: false, errorMessage: getFlowCopy(ctx.copyLang, 'ordering.style_photo_hint') };
      },
      async next(ctx: FlowContext) {
        const meta = (ctx.business?.metadata || {}) as Record<string, unknown>;
        const config = (meta.custom_order_config || {}) as Record<string, unknown>;
        const measurementFields = (config.measurement_fields as string[]) || [];
        if (config.require_measurements !== false && measurementFields.length > 0) {
          ctx.session.session_data._measurement_index = 0;
          return 'collect_measurements';
        }
        return 'collect_design_notes';
      },
    },

    // ── Collect Measurements (Custom Order) ──
    {
      id: 'collect_measurements',
      async skipIf(ctx: FlowContext): Promise<boolean> {
        const meta = (ctx.business?.metadata || {}) as Record<string, unknown>;
        const config = (meta.custom_order_config || {}) as Record<string, unknown>;
        const measurementFields = (config.measurement_fields as string[]) || [];
        return config.require_measurements === false || measurementFields.length === 0;
      },
      async prompt(ctx: FlowContext): Promise<PromptMessage[]> {
        const meta = (ctx.business?.metadata || {}) as Record<string, unknown>;
        const config = (meta.custom_order_config || {}) as Record<string, unknown>;
        const fields = (config.measurement_fields as string[]) || [];
        const index = (ctx.session.session_data._measurement_index as number) || 0;
        const field = fields[index];
        if (!field) return [{ type: 'text', text: 'Measurements complete.' }];
        return [{
          type: 'text',
          text: `📏 *Measurement ${index + 1} of ${fields.length}: ${field}*\n\nType the measurement (e.g. 38 inches, 96cm):`,
        }];
      },
      async validate(input: string, ctx: FlowContext): Promise<ValidationResult> {
        const text = input.trim();
        if (text.length < 1) {
          return { valid: false, errorMessage: 'Please enter a measurement value.' };
        }
        const meta = (ctx.business?.metadata || {}) as Record<string, unknown>;
        const config = (meta.custom_order_config || {}) as Record<string, unknown>;
        const fields = (config.measurement_fields as string[]) || [];
        const index = (ctx.session.session_data._measurement_index as number) || 0;
        const field = fields[index];

        // Store measurement
        const measurements = (ctx.session.session_data.custom_measurements || {}) as Record<string, string>;
        measurements[field] = text;

        return { valid: true, data: { custom_measurements: measurements, _measurement_index: index + 1 } };
      },
      async next(ctx: FlowContext) {
        const meta = (ctx.business?.metadata || {}) as Record<string, unknown>;
        const config = (meta.custom_order_config || {}) as Record<string, unknown>;
        const fields = (config.measurement_fields as string[]) || [];
        const index = (ctx.session.session_data._measurement_index as number) || 0;
        if (index < fields.length) {
          return 'collect_measurements'; // self-loop for next field
        }
        return 'collect_design_notes';
      },
    },

    // ── Collect Design Notes (Custom Order) ──
    {
      id: 'collect_design_notes',
      async prompt(ctx: FlowContext): Promise<PromptMessage[]> {
        return [{
          type: 'text',
          text: getFlowCopy(ctx.copyLang, 'ordering.design_notes'),
        }];
      },
      async validate(input: string): Promise<ValidationResult> {
        const text = input.trim();
        if (text.toLowerCase() === 'skip') {
          return { valid: true, data: { custom_design_notes: null } };
        }
        return { valid: true, data: { custom_design_notes: text } };
      },
      async next(ctx: FlowContext) {
        const meta = (ctx.business?.metadata || {}) as Record<string, unknown>;
        const config = (meta.custom_order_config || {}) as Record<string, unknown>;
        if (config.require_deadline === false) {
          // Skip deadline, set defaults and go to add_to_cart
          ctx.session.session_data.current_quantity = 1;
          ctx.session.session_data.current_addons = [];
          ctx.session.session_data._force_quote_mode = true;
          return 'add_to_cart';
        }
        return 'collect_deadline';
      },
    },

    // ── Collect Deadline (Custom Order) ──
    {
      id: 'collect_deadline',
      async skipIf(ctx: FlowContext): Promise<boolean> {
        const meta = (ctx.business?.metadata || {}) as Record<string, unknown>;
        const config = (meta.custom_order_config || {}) as Record<string, unknown>;
        return config.require_deadline === false;
      },
      async prompt(ctx: FlowContext): Promise<PromptMessage[]> {
        return [{
          type: 'text',
          text: getFlowCopy(ctx.copyLang, 'ordering.deadline_prompt'),
        }];
      },
      async validate(input: string, ctx: FlowContext): Promise<ValidationResult> {
        const text = input.trim();
        if (text.length < 3) {
          return { valid: false, errorMessage: getFlowCopy(ctx.copyLang, 'ordering.deadline_hint') };
        }
        const deadline = text.toLowerCase() === 'no deadline' ? null : text;
        return { valid: true, data: { custom_deadline: deadline } };
      },
      async next(ctx: FlowContext) {
        // Set quantity to 1, skip addons, force quote mode → add to cart
        ctx.session.session_data.current_quantity = 1;
        ctx.session.session_data.current_addons = [];
        ctx.session.session_data._force_quote_mode = true;
        return 'add_to_cart';
      },
    },

    // ── Select Quantity ──
    {
      id: 'select_quantity',
      async prompt(ctx: FlowContext): Promise<PromptMessage[]> {
        const d = ctx.session.session_data;
        const cc = (ctx.business?.country_code || 'NG') as CountryCode;
        const variantInfo = d.current_variant_label ? ` (${d.current_variant_label})` : '';
        const productName = d.current_product_name as string;
        const stockQty = d.current_stock_quantity as number | null;

        // Calculate how many of this product/variant are already in cart
        const cart = (d.cart as CartItem[]) || [];
        const variantId = d.current_variant_id as string | undefined;
        const productId = d.current_product_id as string;
        const inCart = cart
          .filter(i => variantId ? i.variant_id === variantId : i.product_id === productId && !i.variant_id)
          .reduce((sum, i) => sum + i.quantity, 0);

        const available = stockQty !== null ? stockQty - inCart : null;

        const messages: PromptMessage[] = [];

        // The product picker already showed the gallery for a variant product.
        if (!variantId) {
          const imageUrl = d.current_product_image_url as string;
          // Photo once per item, including retries after a mistyped quantity.
          const imageKey = `${productId}:`;
          if (imageUrl && d._qty_image_shown !== imageKey) {
            messages.push({ type: 'image', imageUrl, caption: productName });
          }
          d._qty_image_shown = imageKey;
          messages.push(...await productGalleryMessages(ctx, imageUrl));
        }

        const minQty = (d.current_min_order_qty as number) || 1;
        let promptText = `*${productName}*${variantInfo} — ${formatCurrency(d.current_product_price as number, cc)}`;
        if (available !== null && available <= 5) {
          promptText += `\n\n_Only ${available} available_`;
        }
        if (minQty > 1) {
          promptText += `\n\n_Minimum order: ${minQty} units_`;
        }
        promptText += '\n\n' + getFlowCopy(ctx.copyLang, 'ordering.how_many');

        // Quick-pick buttons for the three smallest allowed quantities, capped at
        // what is left in stock. Each button id is the bare number, so a tap
        // reaches validate() exactly like typing it. Typing any number still works.
        const choices = quantityChoices(minQty, available);
        if (choices.length > 0) {
          messages.push(...safeButtons(promptText, choices.map(n => ({ id: String(n), title: String(n) }))));
        } else {
          messages.push({ type: 'text', text: promptText });
        }

        return messages;
      },
      async validate(input: string, ctx: FlowContext): Promise<ValidationResult> {
        let qty = parseInt(input, 10);
        // Try natural language extraction if bare parseInt failed ("3 jollof rice", "order 2")
        if (isNaN(qty) && !/^\d+$/.test(input.trim())) {
          const { extractEntitiesOnly } = await import('@/lib/bot/smart-intent');
          const entities = extractEntitiesOnly(input);
          if (entities.quantity) qty = entities.quantity;
        }
        if (isNaN(qty) || qty < 1 || qty > 9999) {
          return { valid: false, errorMessage: getFlowCopy(ctx.copyLang, 'ordering.invalid_number') };
        }

        const d = ctx.session.session_data;
        const minQty = (d.current_min_order_qty as number) || 1;
        if (qty < minQty) {
          return { valid: false, errorMessage: `Minimum order for this product is ${minQty} units. Please enter ${minQty} or more.` };
        }

        const stockQty = d.current_stock_quantity as number | null;

        if (stockQty !== null) {
          // Account for items already in cart for this product/variant
          const cart = (d.cart as CartItem[]) || [];
          const variantId = d.current_variant_id as string | undefined;
          const productId = d.current_product_id as string;
          const inCart = cart
            .filter(i => variantId ? i.variant_id === variantId : i.product_id === productId && !i.variant_id)
            .reduce((sum, i) => sum + i.quantity, 0);

          const available = stockQty - inCart;

          if (available <= 0) {
            return { valid: false, errorMessage: getFlowCopy(ctx.copyLang, 'ordering.fully_added') };
          }

          if (qty > available) {
            return { valid: false, errorMessage: `Only ${available} available. Please enter ${available} or less.` };
          }
        }

        return { valid: true, data: { current_quantity: qty } };
      },
      async next() { return 'select_addons'; },
    },

    // ── Select Add-ons ──
    {
      id: 'select_addons',
      async skipIf(ctx: FlowContext) {
        if (!ctx.business) {
          ctx.session.session_data._addon_action = 'skip';
          return true;
        }
        const productId = ctx.session.session_data.current_product_id as string;
        const { data: addons } = await ctx.supabase
          .from('product_addons')
          .select('id')
          .eq('product_id', productId)
          .eq('is_active', true)
          .limit(1);
        if (!addons || addons.length === 0) {
          ctx.session.session_data.current_addons = [];
          ctx.session.session_data._addon_action = 'skip';
          return true;
        }
        if (!ctx.session.session_data.current_addons) {
          ctx.session.session_data.current_addons = [];
        }
        return false;
      },
      async prompt(ctx: FlowContext): Promise<PromptMessage[]> {
        const d = ctx.session.session_data;
        const productId = d.current_product_id as string;
        const cc = (ctx.business?.country_code || 'NG') as CountryCode;

        const { data: addons } = await ctx.supabase
          .from('product_addons')
          .select('id, name, price, price_type, unit_label, is_required, is_negotiable')
          .eq('product_id', productId)
          .eq('is_active', true)
          .order('sort_order')
          .limit(9);

        if (!addons || addons.length === 0) {
          return [{ type: 'text', text: getFlowCopy(ctx.copyLang, 'ordering.no_addons_available') }];
        }

        // Filter out already-selected addons
        const selected = (d.current_addons as Array<{ name: string }>) || [];
        const selectedNames = new Set(selected.map(a => a.name));
        const available = addons.filter(a => !selectedNames.has(a.name));

        if (available.length === 0) {
          return [{
            type: 'buttons',
            body: getFlowCopy(ctx.copyLang, 'ordering.all_addons_selected'),
            buttons: [{ id: 'skip_addons', title: getFlowCopy(ctx.copyLang, 'ordering.continue') }],
          }];
        }

        const items = available.map(a => {
          let desc = a.price_type === 'quote' ? 'Get a quote' : formatCurrency(a.price, cc);
          if (a.price_type === 'per_unit' && a.unit_label) desc += ` ${a.unit_label}`;
          if (a.is_required) desc += ' (Required)';
          return { title: truncTitle(a.name, 24), description: desc, postbackText: a.id };
        });

        // Add "No add-ons" option (if no required addons remain)
        const hasRequired = available.some(a => a.is_required);
        if (!hasRequired) {
          items.push({ title: getFlowCopy(ctx.copyLang, 'ordering.no_addons'), description: getFlowCopy(ctx.copyLang, 'ordering.continue_without'), postbackText: 'skip_addons' });
        }

        return [{
          type: 'list',
          title: getFlowCopy(ctx.copyLang, 'booking.addons_title'),
          body: `Would you like to add extras to *${d.current_product_name}*?`,
          buttonLabel: getFlowCopy(ctx.copyLang, 'booking.view_addons'),
          items: items.slice(0, 10),
        }];
      },
      async validate(input: string, ctx: FlowContext): Promise<ValidationResult> {
        if (input === 'skip_addons') {
          return { valid: true, data: { _addon_action: 'skip' } };
        }

        const { data: addon } = await ctx.supabase
          .from('product_addons')
          .select('id, name, price, price_type, unit_label, min_quantity, max_quantity, is_negotiable')
          .eq('id', input)
          .single();

        if (!addon) return { valid: false, errorMessage: getFlowCopy(ctx.copyLang, 'ordering.valid_addon_hint') };

        return {
          valid: true,
          data: {
            _addon_action: 'selected',
            _selected_addon: addon,
          },
        };
      },
      async next(ctx: FlowContext) {
        const d = ctx.session.session_data;
        if (d._addon_action === 'skip') return 'add_to_cart';

        const addon = d._selected_addon as AddonRecord;
        if (addon.price_type === 'per_unit') {
          return 'select_addon_quantity';
        }

        // Fixed price or quote — add directly
        const addons = (d.current_addons as Array<{ id: string; name: string; price: number; quantity?: number }>) || [];
        addons.push({ id: addon.id, name: addon.name, price: addon.price, quantity: 1 });
        d.current_addons = addons;
        d._has_negotiable_addon = d._has_negotiable_addon || addon.is_negotiable;
        // #1728: a "Price Request" extra makes this a price request, which Waaiio Delivery never serves (WD-F19).
        if (addon.price_type === 'quote') d._quote_addon_ids = [...new Set([...((d._quote_addon_ids as string[]) || []), addon.id])];
        delete d._selected_addon;
        delete d._addon_action;

        return 'addon_continue';
      },
    },

    // ── Select Addon Quantity ──
    {
      id: 'select_addon_quantity',
      async prompt(ctx: FlowContext): Promise<PromptMessage[]> {
        const addon = ctx.session.session_data._selected_addon as AddonRecord;
        const cc = (ctx.business?.country_code || 'NG') as CountryCode;
        let text = `How many *${addon.name}* @ ${formatCurrency(addon.price, cc)}`;
        if (addon.unit_label) text += ` ${addon.unit_label}`;
        text += '?';
        if (addon.min_quantity) text += `\n_Minimum: ${addon.min_quantity}_`;
        if (addon.max_quantity) text += `\n_Maximum: ${addon.max_quantity}_`;
        return [{ type: 'text', text }];
      },
      async validate(input: string, ctx: FlowContext): Promise<ValidationResult> {
        const qty = parseInt(input, 10);
        if (isNaN(qty) || qty < 1) return { valid: false, errorMessage: getFlowCopy(ctx.copyLang, 'ordering.invalid_number') };

        const addon = ctx.session.session_data._selected_addon as AddonRecord;
        if (addon.min_quantity && qty < addon.min_quantity) {
          return { valid: false, errorMessage: `Minimum quantity is ${addon.min_quantity}.` };
        }
        if (addon.max_quantity && qty > addon.max_quantity) {
          return { valid: false, errorMessage: `Maximum quantity is ${addon.max_quantity}.` };
        }

        const d = ctx.session.session_data;
        const addons = (d.current_addons as Array<{ id: string; name: string; price: number; quantity?: number }>) || [];
        addons.push({ id: addon.id, name: addon.name, price: addon.price, quantity: qty });
        d.current_addons = addons;
        d._has_negotiable_addon = d._has_negotiable_addon || addon.is_negotiable;
        delete d._selected_addon;
        delete d._addon_action;

        return { valid: true };
      },
      async next() { return 'addon_continue'; },
    },

    // ── Addon Continue (add more or proceed) ──
    {
      id: 'addon_continue',
      async prompt(ctx: FlowContext): Promise<PromptMessage[]> {
        const d = ctx.session.session_data;
        const addons = (d.current_addons as Array<{ id: string; name: string; price: number; quantity?: number }>) || [];
        const cc = (ctx.business?.country_code || 'NG') as CountryCode;
        const lastAddon = addons[addons.length - 1];
        const addonCost = lastAddon ? formatCurrency(lastAddon.price * (lastAddon.quantity || 1), cc) : '';
        return [{
          type: 'buttons',
          body: `✅ Added: ${lastAddon?.name} (${addonCost})\n\nAdd another extra?`,
          buttons: [
            { id: 'more_addons', title: getFlowCopy(ctx.copyLang, 'ordering.add_more') },
            { id: 'done_addons', title: getFlowCopy(ctx.copyLang, 'ordering.continue') },
          ],
        }];
      },
      async validate(input: string): Promise<ValidationResult> {
        const lower = input.toLowerCase().trim();
        if (lower === 'more_addons' || lower === 'more' || lower === 'add more') return { valid: true, data: { _addon_continue: 'more' } };
        if (lower === 'done_addons' || lower === 'done' || lower === 'continue') return { valid: true, data: { _addon_continue: 'done' } };
        return { valid: false, errorMessage: 'Type *more* or *done*, or tap a button.' };
      },
      async next(ctx: FlowContext) {
        return ctx.session.session_data._addon_continue === 'more' ? 'select_addons' : 'add_to_cart';
      },
    },

    // ── Add to Cart (processing step) ──
    {
      id: 'add_to_cart',
      nextAfterPrompt: 'continue_or_checkout',
      async prompt(ctx: FlowContext): Promise<PromptMessage[]> {
        const d = ctx.session.session_data;
        const cart = (d.cart as CartItem[]) || [];

        const cartItem: CartItem = {
          product_id: d.current_product_id as string,
          name: d.current_product_name as string,
          quantity: d.current_quantity as number,
          price: d.current_product_price as number,
        };

        if (d.current_variant_id) {
          cartItem.variant_id = d.current_variant_id as string;
          cartItem.variant_label = d.current_variant_label as string;
        }

        // Attach addons to cart item
        const currentAddons = (d.current_addons as Array<{ id: string; name: string; price: number; quantity?: number }>) || [];
        if (currentAddons.length > 0) {
          cartItem.addons = currentAddons;
        }

        cart.push(cartItem);
        if (!d.cart_created_at) d.cart_created_at = Date.now();

        // Clean up variant + multi-axis + addon session data
        delete d._qty_image_shown;
        delete d.current_variant_id;
        delete d.current_variant_label;
        delete d.current_product_has_variants;
        delete d.current_product_image_url;
        delete d.current_variant_image_url;
        delete d.current_product_variant_options;
        delete d.current_option_axis_index;
        delete d.current_selected_options;
        delete d.current_stock_quantity;
        delete d.current_addons;
        delete d._addon_action;
        delete d._addon_continue;
        delete d._selected_addon;

        d.cart = cart;
        const cc = (ctx.business?.country_code || 'NG') as CountryCode;
        const total = calculateCartTotal(cart);
        const variantInfo = cartItem.variant_label ? ` (${cartItem.variant_label})` : '';
        const addedText = `✅ *${cartItem.name}*${variantInfo} x${cartItem.quantity} added!\n\n🛒 Cart: ${cart.length} item${cart.length !== 1 ? 's' : ''} — *${formatCurrency(total, cc)}*`;

        const meta = (ctx.business?.metadata || {}) as Record<string, unknown>;
        const browseByCategory = (meta.ordering_browse_by_category as boolean) || false;

        // Browse-by-category mode: single buttons message to keep the category flow
        if (browseByCategory) {
          d._category_menu_shown = false;
          // ACC-008: session_data mutated in-memory; executor persists via CAS
          // Step transition to 'continue_or_checkout' handled by nextAfterPrompt

          return [{
            type: 'buttons' as const,
            body: addedText + '\n\nWhat would you like to do?',
            buttons: [
              { id: 'browse_more', title: getFlowCopy(ctx.copyLang, 'ordering.browse_menu') },
              { id: 'checkout', title: getFlowCopy(ctx.copyLang, 'ordering.checkout') },
            ],
          }];
        }

        // All-at-once mode: show integrated catalog+checkout list
        const { data: queriedAaoProducts } = await ctx.supabase
          .from('products')
          .select('id, name, price, category, has_variants, track_inventory, stock_quantity, available_days, available_from, available_until')
          .eq('business_id', ctx.business!.id)
          .eq('is_active', true)
          .is('deleted_at', null)
          .order('sort_order')
          .limit(100);
        // M555: only items on sale today (business timezone)
        const rawProducts = await filterAvailableToday(ctx.supabase, ctx.business!.id, queriedAaoProducts || [], ctx.business?.country_code);

        const aaoVarIds = (rawProducts || []).filter(p => p.has_variants).map(p => p.id);
        let aaoVarAvail = new Map<string, boolean>();
        if (aaoVarIds.length > 0) {
          const { data: aaoVariants } = await ctx.supabase
            .from('product_variants').select('product_id, stock_quantity, is_active')
            .in('product_id', aaoVarIds).eq('is_active', true);
          aaoVarAvail = computeVariantAvailability(aaoVariants || []);
        }
        const products = (rawProducts || []).filter(p => isProductAvailable(p, aaoVarAvail, p.id));

        const checkoutItem = { title: getFlowCopy(ctx.copyLang, 'ordering.checkout_confirm'), description: fillFlowCopy(ctx.copyLang, 'ordering.total_label', { amount: formatCurrency(total, cc) }).slice(0, 72), postbackText: 'checkout' };

        // ACC-008: session_data mutated in-memory; executor persists via CAS
        // Step transition to 'continue_or_checkout' handled by nextAfterPrompt

        // A new item was added: lists start again from their first page
        delete d._browse_page;
        delete d._today_page;
        d._cart_page = 0;

        return [
          { type: 'text' as const, text: addedText },
          {
            type: 'list' as const,
            title: getFlowCopy(ctx.copyLang, 'ordering.checkout_confirm'),
            body: getFlowCopy(ctx.copyLang, 'ordering.add_more_items'),
            buttonLabel: getFlowCopy(ctx.copyLang, 'nav.view_options'),
            items: addMoreListRows(ctx, products, checkoutItem),
          },
        ];
      },
      async validate(_input: string, ctx: FlowContext): Promise<ValidationResult> {
        // ACC-008: add_to_cart should never receive customer input — nextAfterPrompt
        // transitions to continue_or_checkout. Reject as safety net.
        return { valid: false, errorMessage: getFlowCopy(ctx.copyLang, 'error.pick_option') };
      },
      async next() {
        // Safety net: route to continue_or_checkout if reached
        return 'continue_or_checkout';
      },
    },

    // ── Continue or Checkout (handles product selection + checkout) ──
    {
      id: 'continue_or_checkout',
      async prompt(ctx: FlowContext): Promise<PromptMessage[]> {
        const d = ctx.session.session_data;
        const cart = (d.cart as CartItem[]) || [];
        const cc = (ctx.business?.country_code || 'NG') as CountryCode;
        const total = calculateCartTotal(cart);

        // Browse-by-category mode: simple buttons
        const meta = (ctx.business?.metadata || {}) as Record<string, unknown>;
        const browseByCategory = (meta.ordering_browse_by_category as boolean) || false;

        if (browseByCategory) {
          d._category_menu_shown = false;
          return [{
            type: 'buttons' as const,
            body: `🛒 ${cart.length} item${cart.length !== 1 ? 's' : ''} in cart — *${formatCurrency(total, cc)}*\n\n${getFlowCopy(ctx.copyLang, 'ordering.add_more_items')}`,
            buttons: [
              { id: 'browse_more', title: getFlowCopy(ctx.copyLang, 'ordering.browse_menu') },
              { id: 'checkout', title: getFlowCopy(ctx.copyLang, 'ordering.checkout') },
            ],
          }];
        }

        // All-at-once mode: product list
        const { data: queriedAaoProducts } = await ctx.supabase
          .from('products')
          .select('id, name, price, category, has_variants, track_inventory, stock_quantity, available_days, available_from, available_until')
          .eq('business_id', ctx.business!.id)
          .eq('is_active', true)
          .is('deleted_at', null)
          .order('sort_order')
          .limit(100);
        // M555: only items on sale today (business timezone)
        const rawProducts = await filterAvailableToday(ctx.supabase, ctx.business!.id, queriedAaoProducts || [], ctx.business?.country_code);

        const cocVarIds = (rawProducts || []).filter(p => p.has_variants).map(p => p.id);
        let cocVarAvail = new Map<string, boolean>();
        if (cocVarIds.length > 0) {
          const { data: cocVariants } = await ctx.supabase
            .from('product_variants').select('product_id, stock_quantity, is_active')
            .in('product_id', cocVarIds).eq('is_active', true);
          cocVarAvail = computeVariantAvailability(cocVariants || []);
        }
        const products = (rawProducts || []).filter(p => isProductAvailable(p, cocVarAvail, p.id));

        const checkoutItem = { title: getFlowCopy(ctx.copyLang, 'ordering.checkout_confirm'), description: fillFlowCopy(ctx.copyLang, 'ordering.total_label', { amount: formatCurrency(total, cc) }).slice(0, 72), postbackText: 'checkout' };

        return [{
          type: 'list',
          title: getFlowCopy(ctx.copyLang, 'ordering.your_cart'),
          body: `🛒 ${cart.length} item${cart.length !== 1 ? 's' : ''} in cart — ${formatCurrency(total, cc)}\n\n${getFlowCopy(ctx.copyLang, 'ordering.add_more_items')}`,
          buttonLabel: getFlowCopy(ctx.copyLang, 'nav.view_options'),
          items: addMoreListRows(ctx, products, checkoutItem),
        }];
      },
      async validate(input: string, ctx: FlowContext): Promise<ValidationResult> {
        if (input.toLowerCase() === 'checkout') {
          return { valid: true, data: { _action: 'checkout' } };
        }
        if (input === 'browse_more') {
          return { valid: true, data: { _action: 'browse_more', _browse_page: 0 } };
        }
        if (isListPageNav(input)) {
          return { valid: true, data: { _action: 'list_page', _cart_page: nextListPage(ctx.session.session_data._cart_page, input) } };
        }
        return validateCatalogMenu(input, ctx, true, getFlowCopy(ctx.copyLang, 'error.pick_option'));
      },
      async next(ctx: FlowContext) {
        const d = ctx.session.session_data;
        if (d._action === 'checkout') return 'apply_promo';
        if (d._action === 'browse_more') return 'browse_catalog';
        if (d._action === 'list_page') return 'continue_or_checkout';
        if (d._action === 'category') return 'browse_category_items';

        const meta = (ctx.business?.metadata || {}) as Record<string, unknown>;
        const quickAdd = meta.ordering_quick_add !== false;

        // Quick-add: simple products with no variants and no required addons
        if (quickAdd && !d.current_product_has_variants) {
          const minQty = (d.current_min_order_qty as number) || 1;
          if (minQty <= 1) {
            const productId = d.current_product_id as string;
            const { data: requiredAddons } = await ctx.supabase
              .from('product_addons')
              .select('id')
              .eq('product_id', productId)
              .eq('is_active', true)
              .eq('is_required', true)
              .limit(1);

            if (!requiredAddons || requiredAddons.length === 0) {
              d.current_quantity = 1;
              d.current_addons = [];
              d._addon_action = 'skip';
              return 'add_to_cart';
            }
          }
        }

        return routeAfterProductSelection(d);
      },
    },

    // ── Apply Promo Code ──
    {
      id: 'apply_promo',
      async skipIf(ctx: FlowContext): Promise<boolean> {
        if (!ctx.business) return true;
        // Skip promo code step unless business has active promo codes
        // that apply to the products in the cart (or are universal)
        const { data: promos } = await ctx.supabase
          .from('promo_codes')
          .select('id, applicable_services, applicable_flow_types')
          .eq('business_id', ctx.business.id)
          .eq('is_active', true)
          .limit(20);

        if (!promos || promos.length === 0) return true;

        // Get product IDs in the cart
        const cart = (ctx.session.session_data.cart || []) as Array<{ product_id?: string }>;
        const cartProductIds = cart.map(item => item.product_id).filter(Boolean);

        // Check if any promo applies: empty applicable_services = universal, otherwise must match cart items
        const hasApplicablePromo = promos.some(p => {
          const services = (p.applicable_services as string[]) || [];
          const flows = (p.applicable_flow_types as string[]) || [];
          // Universal promo (no restrictions)
          if (services.length === 0 && flows.length === 0) return true;
          // Flow-type restricted — check if 'ordering' is allowed
          if (flows.length > 0 && !flows.includes('ordering')) return false;
          // Service/product restricted — check if any cart item matches
          if (services.length > 0) {
            return cartProductIds.some(pid => pid && services.includes(pid));
          }
          return true;
        });

        return !hasApplicablePromo;
      },
      async prompt(ctx: FlowContext): Promise<PromptMessage[]> {
        return [{
          type: 'buttons',
          body: getFlowCopy(ctx.copyLang, 'booking.promo_ask'),
          buttons: [
            { id: 'enter_promo', title: getFlowCopy(ctx.copyLang, 'booking.promo_yes') },
            { id: 'skip_promo', title: getFlowCopy(ctx.copyLang, 'ordering.promo_no_continue') },
          ],
        }];
      },
      async validate(input: string, ctx: FlowContext): Promise<ValidationResult> {
        if (input.toLowerCase() === 'skip_promo') {
          clearOrderPromo(ctx.session.session_data);
          return { valid: true };
        }
        if (input.toLowerCase() === 'enter_promo' || (!isPromoTap(ctx) && input.toLowerCase() === 'yes')) {
          clearOrderPromo(ctx.session.session_data);
          return { valid: true, data: { _promo_action: 'enter' } };
        }
        if (isPromoTap(ctx)) return { valid: false, errorMessage: getFlowCopy(ctx.copyLang, 'invalidSelection') };
        // Direct code entry
        const code = input.trim().toUpperCase();
        if (code.length >= 3 || isPromoDeclineCode(code)) {
          const { data: promo, error } = await findCheckoutPromo(ctx, code);

          if (!promo && !error && isPromoDeclineCode(code)) {
            clearOrderPromo(ctx.session.session_data);
            return { valid: true };
          }
          if (!promo) return { valid: false, errorMessage: 'Invalid promo code. Try again or tap *No, continue*.' };
          const promoCart = (ctx.session.session_data.cart as CartItem[]) || [];
          const eligibility = validatePromoForCheckout(promo, {
            businessId: ctx.business!.id, flow: 'ordering',
            itemIds: promoCart.map(item => item.product_id).filter((id): id is string => typeof id === 'string'),
            subtotal: promoCart.reduce((sum, item) => sum + item.price * item.quantity, 0),
          });
          if (!eligibility.ok) return { valid: false, errorMessage: eligibility.reason };
          if (promo.max_uses && promo.current_uses >= promo.max_uses) return { valid: false, errorMessage: 'This promo code has been fully redeemed.' };
          if (promo.valid_until && new Date(promo.valid_until) < new Date()) return { valid: false, errorMessage: getFlowCopy(ctx.copyLang, 'booking.promo_expired') };

          // Check if this customer already used this promo code
          const promoPhone = ctx.from.startsWith('+') ? ctx.from : `+${ctx.from}`;
          const { count: priorPromoUses } = await ctx.supabase
            .from('orders')
            .select('id', { count: 'exact', head: true })
            .eq('business_id', ctx.business!.id)
            .eq('delivery_phone', promoPhone)
            .not('status', 'eq', 'cancelled')
            .eq('promo_code_id', promo.id);
          if ((priorPromoUses || 0) > 0) {
            return { valid: false, errorMessage: getFlowCopy(ctx.copyLang, 'booking.promo_used') };
          }

          const cart = (ctx.session.session_data.cart as CartItem[]) || [];
          const total = cart.reduce((sum, item) => sum + item.price * item.quantity, 0);
          if (promo.min_order_amount && total < promo.min_order_amount) {
            const cc = (ctx.business?.country_code || 'NG') as CountryCode;
            return { valid: false, errorMessage: `Minimum order of ${formatCurrency(promo.min_order_amount, cc)} required for this code.` };
          }

          const discount = eligibility.discount;

          return { valid: true, data: { promo_code_id: promo.id, discount_amount: discount, promo_code: code, _promo_action: 'applied' } };
        }
        return { valid: false, errorMessage: getFlowCopy(ctx.copyLang, 'ordering.tap_or_promo') };
      },
      async next(ctx: FlowContext) {
        if (ctx.session.session_data._promo_action === 'enter') return 'enter_promo_code';
        // Confirm promo applied
        if (ctx.session.session_data._promo_action === 'applied' && ctx.session.session_data.promo_code) {
          const cc = (ctx.business?.country_code || 'NG') as CountryCode;
          const discount = ctx.session.session_data.discount_amount as number;
          const text = await ctx.t(`✅ Promo code *${ctx.session.session_data.promo_code}* verified!\n🏷️ ${formatCurrency(discount, cc)} discount will be applied at checkout.`);
          if (ctx.deferredTransitionMessages) ctx.deferredTransitionMessages.push({ type: 'text', text });
          else await ctx.sender.sendText({ to: ctx.from, text });
        }
        // Logistics mode: skip delivery zones, collect pickup+dropoff addresses
        const meta = (ctx.business?.metadata || {}) as Record<string, unknown>;
        if (meta.logistics_mode) return 'collect_pickup_address';
        delete ctx.session.session_data._wd_off;
        return 'select_delivery_zone';
      },
    },

    // ── Enter Promo Code ──
    {
      id: 'enter_promo_code',
      async prompt(ctx: FlowContext): Promise<PromptMessage[]> {
        return promoEntryPrompt(ctx);
      },
      async validate(input: string, ctx: FlowContext): Promise<ValidationResult> {
        if (resolvePromoEntryPostback(ctx.session, input, ctx.mediaType) === 'continue') {
          clearOrderPromo(ctx.session.session_data);
          return { valid: true };
        }
        if (isPromoTap(ctx) || isPromoEntryPostback(input)) return { valid: false, errorMessage: getFlowCopy(ctx.copyLang, 'invalidSelection') };
        const code = input.trim().toUpperCase();
        const { data: promo, error } = await findCheckoutPromo(ctx, code);

        if (!promo && !error && isPromoDeclineCode(code)) {
          clearOrderPromo(ctx.session.session_data);
          return { valid: true };
        }
        if (!promo) return { valid: false, errorMessage: getFlowCopy(ctx.copyLang, 'ordering.invalid_promo') };
        const promoCart = (ctx.session.session_data.cart as CartItem[]) || [];
        const eligibility = validatePromoForCheckout(promo, {
          businessId: ctx.business!.id, flow: 'ordering',
          itemIds: promoCart.map(item => item.product_id).filter((id): id is string => typeof id === 'string'),
          subtotal: promoCart.reduce((sum, item) => sum + item.price * item.quantity, 0),
        });
        if (!eligibility.ok) return { valid: false, errorMessage: eligibility.reason };
        if (promo.max_uses && promo.current_uses >= promo.max_uses) return { valid: false, errorMessage: 'This code has been fully redeemed.' };
        if (promo.valid_until && new Date(promo.valid_until) < new Date()) return { valid: false, errorMessage: 'This code has expired.' };

        // Check if this customer already used this promo code
        const promoPhone2 = ctx.from.startsWith('+') ? ctx.from : `+${ctx.from}`;
        const { count: priorPromoUses2 } = await ctx.supabase
          .from('orders')
          .select('id', { count: 'exact', head: true })
          .eq('business_id', ctx.business!.id)
          .eq('delivery_phone', promoPhone2)
          .not('status', 'eq', 'cancelled')
          .eq('promo_code_id', promo.id);
        if ((priorPromoUses2 || 0) > 0) {
          return { valid: false, errorMessage: getFlowCopy(ctx.copyLang, 'booking.promo_used') };
        }

        const cart = (ctx.session.session_data.cart as CartItem[]) || [];
        const total = cart.reduce((sum, item) => sum + item.price * item.quantity, 0);
        if (promo.min_order_amount && total < promo.min_order_amount) {
          const cc = (ctx.business?.country_code || 'NG') as CountryCode;
          return { valid: false, errorMessage: `Minimum order ${formatCurrency(promo.min_order_amount, cc)} required.` };
        }

        const discount = eligibility.discount;

        delete ctx.session.session_data._checkout_promo_entry;
        return { valid: true, data: { promo_code_id: promo.id, discount_amount: discount, promo_code: code, _promo_action: 'applied' } };
      },
      async next(ctx: FlowContext) {
        // Confirm promo applied
        if (ctx.session.session_data.promo_code) {
          const cc = (ctx.business?.country_code || 'NG') as CountryCode;
          const discount = ctx.session.session_data.discount_amount as number;
          const text = await ctx.t(`✅ Promo code *${ctx.session.session_data.promo_code}* verified!\n🏷️ ${formatCurrency(discount, cc)} discount will be applied at checkout.`);
          if (ctx.deferredTransitionMessages) ctx.deferredTransitionMessages.push({ type: 'text', text });
          else await ctx.sender.sendText({ to: ctx.from, text });
        }
        const meta = (ctx.business?.metadata || {}) as Record<string, unknown>;
        if (meta.logistics_mode) return 'collect_pickup_address';
        delete ctx.session.session_data._wd_off;
        return 'select_delivery_zone';
      },
    },

    // ── Waaiio Delivery: drop-off point (PR-2; W-D2, W-D4). Only when the shop and the order are eligible. ──
    {
      id: WD_DROPOFF_STEP,
      async skipIf(ctx: FlowContext) {
        return !ctx.session.session_data._wd_picked;
      },
      async prompt(ctx: FlowContext): Promise<PromptMessage[]> {
        return [{ type: 'text', text: ctx.session.session_data._wd_need_pin ? WD_COPY.needPin : WD_COPY.askDropoff }];
      },
      async validate(input: string, ctx: FlowContext): Promise<ValidationResult> {
        const provider = getCheckoutMapsProvider();
        if (ctx.locationPin) {
          if (!provider) return { valid: true, data: { _wd_next: 'drop', _wd_notice: WD_COPY.notNow } };
          const where = await resolvePinDropoff(provider, ctx.locationPin);
          if (!where.ok) return { valid: true, data: { _wd_next: 'drop', _wd_notice: WD_COPY.notNow } };
          return wdQuote(ctx, 'pin', { point: ctx.locationPin, formatted: where.formatted, countryCode: where.countryCode }, null);
        }
        const text = input.trim();
        if (text === LOCATION_PIN_TEXT || text.length < 5) return { valid: false, errorMessage: WD_COPY.askDropoff };
        const e = await wdEligibility(ctx);
        if (!provider || !e.eligible) return { valid: true, data: { _wd_next: 'drop', _wd_notice: WD_COPY.notNow } };
        const r = await resolveTypedDropoff(ctx.supabase, provider, text, e.place);
        if (!r.ok) return { valid: true, data: { _wd_next: 'drop', _wd_notice: WD_COPY.notNow } };
        if (!r.precise) return { valid: true, data: { _wd_next: 'pin', _wd_need_pin: true } };
        return { valid: true, data: { _wd_next: 'confirm', _wd_text: text.slice(0, 200), _wd_formatted: r.formatted,
          _wd_need_pin: false } };
      },
      async next(ctx: FlowContext) { return wdRoute(ctx); },
    },

    // ── Waaiio Delivery: confirm a typed address (W-D3) ──
    {
      id: 'wd_confirm_dropoff',
      async prompt(ctx: FlowContext): Promise<PromptMessage[]> {
        return [{
          type: 'buttons',
          body: WD_COPY.confirmAddress(String(ctx.session.session_data._wd_formatted || '')),
          buttons: [{ id: 'wd_addr_yes', title: WD_COPY.confirmYes }, { id: 'wd_addr_pin', title: WD_COPY.confirmPin }],
        }];
      },
      async validate(input: string, ctx: FlowContext): Promise<ValidationResult> {
        const d = ctx.session.session_data;
        if (input === 'wd_addr_pin' || /^no\b/i.test(input.trim())) return { valid: true, data: { _wd_next: 'pin', _wd_need_pin: false } };
        if (input !== 'wd_addr_yes' && !/^yes\b/i.test(input.trim())) {
          return { valid: false, errorMessage: WD_COPY.confirmAddress(String(d._wd_formatted || '')) };
        }
        const provider = getCheckoutMapsProvider();
        const e = await wdEligibility(ctx);
        if (!provider || !e.eligible || typeof d._wd_text !== 'string') {
          return { valid: true, data: { _wd_next: 'drop', _wd_notice: WD_COPY.notNow } };
        }
        // The confirmed match comes back from the 30-day cache: no coordinates were kept in the session.
        const r = await resolveTypedDropoff(ctx.supabase, provider, d._wd_text, e.place);
        if (!r.ok || !r.precise) return { valid: true, data: { _wd_next: 'drop', _wd_notice: WD_COPY.notNow } };
        return wdQuote(ctx, 'address', r, d._wd_text);
      },
      async next(ctx: FlowContext) { return wdRoute(ctx); },
    },

    // ── Select Delivery Zone ──
    {
      id: 'select_delivery_zone',
      async skipIf(ctx: FlowContext) {
        if (!ctx.business) return true;
        // Logistics mode uses its own address collection
        const meta = (ctx.business?.metadata || {}) as Record<string, unknown>;
        if (meta.logistics_mode) return true;
        // Waaiio Delivery offered (OL-T3 eligibility): the choice list is shown even when the shop has no zones.
        const d = ctx.session.session_data;
        d._wd_can = !d._wd_off && wdOfferable(ctx) && (await wdEligibility(ctx)).eligible;
        if (d._wd_can) return false;
        const { data: zones } = await ctx.supabase
          .from('delivery_zones')
          .select('id')
          .eq('business_id', ctx.business.id)
          .eq('is_active', true)
          .limit(1);
        // No zones configured → fall through to regular delivery_details
        return !zones || zones.length === 0;
      },
      async prompt(ctx: FlowContext): Promise<PromptMessage[]> {
        const { data: zones } = await ctx.supabase
          .from('delivery_zones')
          .select('id, name, price, estimated_time, is_pickup, is_negotiable')
          .eq('business_id', ctx.business!.id)
          .eq('is_active', true)
          .order('sort_order')
          .limit(10);

        // Waaiio Delivery (W-D1, no fee until W-D5): its row comes first; the shop's zones fill the rest (WhatsApp: 10 rows).
        if (ctx.session.session_data._wd_can) {
          const wdRow = { title: WD_COPY.rowTitle, description: '', postbackText: 'wd_choose' };
          const cc = (ctx.business?.country_code || 'NG') as CountryCode;
          const zoneRows = (zones || []).map(z => {
            let desc = z.is_pickup ? 'Pickup' : z.price > 0 ? formatCurrency(z.price, cc) : 'FREE';
            if (z.estimated_time) desc += ` • ${z.estimated_time}`;
            if (z.is_negotiable) desc += ' (Negotiable)';
            return { title: truncTitle(z.name, 24), description: desc, postbackText: z.id };
          });
          // No zones: the shop's own delivery and pickup, as delivery_details offers them.
          const otherRows = zoneRows.length > 0 ? zoneRows : [
            { title: getFlowCopy(ctx.copyLang, 'ordering.delivery'), description: '', postbackText: 'delivery' },
            { title: getFlowCopy(ctx.copyLang, 'ordering.pickup'), description: '', postbackText: 'pickup' },
          ];
          // Every zone stays reachable: the Waaiio Delivery row opens each page, the zones page behind it.
          const paged = pageListRows<ListRow>(otherRows, ctx.session.session_data._zone_page, { ...listPageNav(ctx.copyLang), fixed: [wdRow] });
          ctx.session.session_data._zone_page = paged.page;
          return [{
            type: 'list',
            title: getFlowCopy(ctx.copyLang, 'ordering.delivery_zone'),
            body: getFlowCopy(ctx.copyLang, zoneRows.length > 0 ? 'ordering.select_zone' : 'ordering.delivery_or_pickup'),
            buttonLabel: getFlowCopy(ctx.copyLang, 'ordering.choose_zone'),
            items: paged.rows,
          }];
        }

        if (!zones || zones.length === 0) {
          return [{ type: 'text', text: getFlowCopy(ctx.copyLang, 'ordering.no_zones') }];
        }

        const cc = (ctx.business?.country_code || 'NG') as CountryCode;
        return [{
          type: 'list',
          title: getFlowCopy(ctx.copyLang, 'ordering.delivery_zone'),
          body: getFlowCopy(ctx.copyLang, 'ordering.select_zone'),
          buttonLabel: getFlowCopy(ctx.copyLang, 'ordering.choose_zone'),
          items: zones.map(z => {
            let desc = z.is_pickup ? 'Pickup' : z.price > 0 ? formatCurrency(z.price, cc) : 'FREE';
            if (z.estimated_time) desc += ` • ${z.estimated_time}`;
            if (z.is_negotiable) desc += ' (Negotiable)';
            return { title: truncTitle(z.name, 24), description: desc, postbackText: z.id };
          }),
        }];
      },
      async validate(input: string, ctx: FlowContext): Promise<ValidationResult> {
        const offered = !!ctx.session.session_data._wd_can;
        if (offered && input === 'wd_choose') return { valid: true, data: { _wd_picked: true, _wd_need_pin: false } };
        if (offered && isListPageNav(input)) {
          return { valid: true, data: { _zone_page: nextListPage(ctx.session.session_data._zone_page, input), _list_page_nav: true } };
        }
        // Any other choice is not Waaiio Delivery, also after "back" from the drop-off step: forget the tap (Owner 2026-12-09).
        if (offered && (input === 'delivery' || input === 'pickup')) {
          return { valid: true, data: { delivery_type: input, _wd_zone_choice: input, _wd_picked: false } };
        }
        const { data: zone } = await ctx.supabase
          .from('delivery_zones')
          .select('id, name, price, is_pickup, is_negotiable')
          .eq('id', input)
          .eq('business_id', ctx.business!.id)
          .eq('is_active', true)
          .single();

        if (!zone) return { valid: false, errorMessage: getFlowCopy(ctx.copyLang, 'ordering.valid_zone_hint') };

        return {
          valid: true,
          data: {
            delivery_zone_id: zone.id,
            delivery_zone_name: zone.name,
            delivery_zone_price: zone.price,
            delivery_type: zone.is_pickup ? 'pickup' : 'delivery',
            _zone_is_negotiable: zone.is_negotiable,
            _wd_picked: false,
          },
        };
      },
      async next(ctx: FlowContext) {
        const d = ctx.session.session_data;
        if (d._list_page_nav) { delete d._list_page_nav; return 'select_delivery_zone'; }
        if (d._wd_picked) return WD_DROPOFF_STEP;
        // Another option chosen: any Waaiio Delivery quote is void (WD-F14) and the tap is forgotten.
        if (d._wd_offer || d._wd_chosen || d._wd_picked === false) {
          const chosenType = d.delivery_type; // set by this list choice; dropping Waaiio Delivery must not clear it
          await wdDrop(ctx);
          d.delivery_type = chosenType;
        }
        const listChoice = d._wd_zone_choice as string | undefined;
        delete d._wd_zone_choice;
        if (listChoice) return listChoice === 'delivery' ? 'collect_address' : 'collect_name';
        // If skipped (no zones), fall through to regular delivery_details
        if (!d.delivery_zone_id) return 'delivery_details';
        if (d._zone_is_negotiable) {
          d._has_negotiable_addon = true;
        }
        return d.delivery_type === 'pickup' ? 'collect_name' : 'collect_address';
      },
    },

    // ── Waaiio Delivery: the quote (W-D5) ──
    {
      id: 'wd_quote_confirm',
      async prompt(ctx: FlowContext): Promise<PromptMessage[]> {
        const offer = ctx.session.session_data._wd_offer as CheckoutQuote | undefined;
        if (!offer) return [{ type: 'text', text: WD_COPY.error }];
        return [{
          type: 'buttons',
          body: WD_COPY.quote(offer.area, offer.feeMinor, offer.roadTenthsKm),
          buttons: [{ id: 'wd_continue', title: WD_COPY.quoteContinue }, { id: 'wd_change', title: WD_COPY.quoteChange }],
        }];
      },
      async validate(input: string, ctx: FlowContext): Promise<ValidationResult> {
        const offer = ctx.session.session_data._wd_offer as CheckoutQuote | undefined;
        if (!offer) return { valid: true, data: { _wd_next: 'drop' } };
        if (input === 'wd_change' || /\bchange\b/i.test(input)) return { valid: true, data: { _wd_next: 'change' } };
        if (input === 'wd_continue' || /^(continue|yes|ok)\b/i.test(input.trim())) return { valid: true, data: { _wd_next: 'go' } };
        return { valid: false, errorMessage: WD_COPY.quote(offer.area, offer.feeMinor, offer.roadTenthsKm) };
      },
      async next(ctx: FlowContext) {
        const d = ctx.session.session_data;
        const next = d._wd_next;
        delete d._wd_next;
        const offer = d._wd_offer as CheckoutQuote | undefined;
        if (next === 'go' && offer) {
          // The delivery address is the quoted one (AT-20e); the typed text stays as the rider's notes in the quote.
          d.delivery_address = offer.formatted;
          d.delivery_type = 'delivery';
          d.address_confirmed = true;
          d.delivery_zone_id = null; d.delivery_zone_name = null; d.delivery_zone_price = null; d._zone_is_negotiable = false;
          d._wd_chosen = true;
          delete d._wd_picked;
          if (d._wd_from_summary) { delete d._wd_from_summary; return 'review_order_summary'; }
          return 'collect_name';
        }
        if (next === 'change') {
          // WD-F14: a new drop-off point voids the quote; the customer comes straight back here.
          await voidCheckoutQuotes(ctx.supabase, ctx.business!.id, ctx.session.id).catch(err =>
            logger.warn('[ORDERING] Waaiio Delivery quote void failed', safeLogErrorContext(err)));
          delete d._wd_offer; delete d._wd_text; delete d._wd_formatted;
          d._wd_picked = true; d._wd_need_pin = false;
          return WD_DROPOFF_STEP;
        }
        await wdDrop(ctx);
        return 'select_delivery_zone';
      },
    },

    // ── Delivery Details (fallback when no zones configured) ──
    {
      id: 'delivery_details',
      async prompt(ctx: FlowContext): Promise<PromptMessage[]> {
        return [
          {
            type: 'buttons',
            body: getFlowCopy(ctx.copyLang, 'ordering.delivery_or_pickup'),
            buttons: [
              { id: 'delivery', title: getFlowCopy(ctx.copyLang, 'ordering.delivery') },
              { id: 'pickup', title: getFlowCopy(ctx.copyLang, 'ordering.pickup') },
            ],
          },
        ];
      },
      async validate(input: string, ctx: FlowContext): Promise<ValidationResult> {
        if (input.toLowerCase() === 'pickup') {
          return { valid: true, data: { delivery_type: 'pickup' } };
        }
        if (input.toLowerCase() === 'delivery') {
          return { valid: true, data: { delivery_type: 'delivery' } };
        }
        return { valid: false, errorMessage: getFlowCopy(ctx.copyLang, 'ordering.delivery_hint') };
      },
      async next(ctx: FlowContext) {
        return ctx.session.session_data.delivery_type === 'delivery' ? 'collect_address' : 'collect_name';
      },
    },

    // ── Logistics: Collect Pickup Address ──
    {
      id: 'collect_pickup_address',
      async prompt(ctx: FlowContext): Promise<PromptMessage[]> {
        return [{ type: 'text', text: getFlowCopy(ctx.copyLang, 'ordering.pickup_address') }];
      },
      async validate(input: string, ctx: FlowContext): Promise<ValidationResult> {
        if (input.trim().length < 5) {
          return { valid: false, errorMessage: getFlowCopy(ctx.copyLang, 'ordering.address_too_short') };
        }
        return { valid: true, data: { pickup_address: input.trim() } };
      },
      async next() { return 'collect_dropoff_address'; },
    },

    // ── Logistics: Collect Drop-off Address ──
    {
      id: 'collect_dropoff_address',
      async prompt(ctx: FlowContext): Promise<PromptMessage[]> {
        return [{ type: 'text', text: getFlowCopy(ctx.copyLang, 'ordering.dropoff_address') }];
      },
      async validate(input: string, ctx: FlowContext): Promise<ValidationResult> {
        if (input.trim().length < 5) {
          return { valid: false, errorMessage: getFlowCopy(ctx.copyLang, 'ordering.address_too_short') };
        }
        return { valid: true, data: { dropoff_address: input.trim(), delivery_address: input.trim() } };
      },
      async next() { return 'collect_package_description'; },
    },

    // ── Logistics: Package Description ──
    {
      id: 'collect_package_description',
      async prompt(ctx: FlowContext): Promise<PromptMessage[]> {
        return [{ type: 'text', text: getFlowCopy(ctx.copyLang, 'ordering.package_desc') }];
      },
      async validate(input: string, ctx: FlowContext): Promise<ValidationResult> {
        if (input.trim().length < 3) {
          return { valid: false, errorMessage: getFlowCopy(ctx.copyLang, 'ordering.package_hint') };
        }
        return { valid: true, data: { package_description: input.trim() } };
      },
      async next() { return 'collect_package_photo'; },
    },

    // ── Logistics: Package Photo ──
    {
      id: 'collect_package_photo',
      async prompt(ctx: FlowContext): Promise<PromptMessage[]> {
        return [{
          type: 'buttons',
          body: getFlowCopy(ctx.copyLang, 'ordering.package_photo'),
          buttons: [
            { id: 'skip', title: getFlowCopy(ctx.copyLang, 'booking.skip') },
          ],
        }];
      },
      async validate(input: string, ctx: FlowContext): Promise<ValidationResult> {
        if (ctx.mediaType === 'audio' || ctx.mediaType === 'voice') return { valid: false, errorMessage: getFlowCopy(ctx.copyLang, 'ordering.package_photo') };
        if (ctx.mediaUrl) {
          return { valid: true, data: { package_photo_url: ctx.mediaUrl } };
        }
        if (input.toLowerCase() === 'skip' || input === 'skip') {
          return { valid: true };
        }
        // Accept any text as skip
        return { valid: true };
      },
      async next() { return 'collect_name'; },
    },

    // ── Collect Address ──
    {
      id: 'collect_address',
      async prompt(ctx: FlowContext): Promise<PromptMessage[]> {
        return [{ type: 'text', text: getFlowCopy(ctx.copyLang, 'ordering.enter_address') }];
      },
      async validate(input: string, ctx: FlowContext): Promise<ValidationResult> {
        if (input.trim().length < 5) {
          return { valid: false, errorMessage: getFlowCopy(ctx.copyLang, 'ordering.invalid_address') };
        }
        return { valid: true, data: { delivery_address: input.trim() } };
      },
      async next() { return 'confirm_address'; },
    },

    // ── Confirm Address ──
    {
      id: 'confirm_address',
      async prompt(ctx: FlowContext): Promise<PromptMessage[]> {
        const address = ctx.session.session_data.delivery_address as string;
        return [{
          type: 'buttons',
          body: `📍 Your delivery address:\n\n*${address}*\n\nIs this correct?`,
          buttons: [
            { id: 'yes', title: getFlowCopy(ctx.copyLang, 'ordering.address_correct') },
            { id: 'change', title: getFlowCopy(ctx.copyLang, 'ordering.change_address') },
          ],
        }];
      },
      async validate(input: string, ctx: FlowContext): Promise<ValidationResult> {
        const text = input.toLowerCase();
        if (text === 'yes' || text === 'yes, correct') {
          return { valid: true, data: { address_confirmed: true } };
        }
        if (text === 'change' || text === 'change address') {
          return { valid: true, data: { address_confirmed: false } };
        }
        return { valid: false, errorMessage: getFlowCopy(ctx.copyLang, 'ordering.address_hint') };
      },
      async next(ctx: FlowContext) {
        return ctx.session.session_data.address_confirmed ? 'collect_name' : 'collect_address';
      },
    },

    // ── Collect Name ──
    {
      id: 'collect_name',
      async skipIf(ctx: FlowContext) {
        if (ctx.session.user_id) {
          const user = await findUserByPhone(ctx.supabase, ctx.from);
          if (user?.first_name) {
            ctx.session.session_data.first_name = user.first_name;
            ctx.session.session_data.last_name = user.last_name;
            return true;
          }
        }
        return false;
      },
      async prompt(ctx: FlowContext): Promise<PromptMessage[]> {
        return [{ type: 'text', text: getFlowCopy(ctx.copyLang, 'ordering.collect_name') }];
      },
      async validate(input: string, ctx: FlowContext): Promise<ValidationResult> {
        const parts = input.trim().split(/\s+/);
        if (!parts[0] || parts[0].length < 2) {
          return { valid: false, errorMessage: getFlowCopy(ctx.copyLang, 'payment.invalid_name') };
        }
        return { valid: true, data: { first_name: parts[0], last_name: parts.slice(1).join(' ') || '' } };
      },
      async next() { return 'ask_referral_code'; },
    },

    // ── Ask Referral Code (skipIf checks referral capability below) ──
    {
      id: 'ask_referral_code',
      async prompt(ctx: FlowContext): Promise<PromptMessage[]> {
        return [{
          type: 'buttons',
          body: getFlowCopy(ctx.copyLang, 'booking.referral_ask'),
          buttons: [
            { id: 'enter_code', title: getFlowCopy(ctx.copyLang, 'booking.enter_code') },
            { id: 'skip', title: getFlowCopy(ctx.copyLang, 'booking.skip') },
          ],
        }];
      },
      async validate(input: string, ctx: FlowContext): Promise<ValidationResult> {
        if (input === 'enter_code') return { valid: true, data: { _referral_action: 'enter' } };
        if (input === 'skip' || input.toLowerCase() === 'skip') return { valid: true, data: { _referral_action: 'skip' } };
        return { valid: false, errorMessage: getFlowCopy(ctx.copyLang, 'loyalty.redeem_hint') };
      },
      async next(ctx: FlowContext) {
        if (ctx.session.session_data._referral_action === 'enter') return 'enter_referral_code';
        return 'collect_email';
      },
      async skipIf(ctx: FlowContext) {
        if (!ctx.business) return true;
        // Skip if business doesn't have referral capability
        const { getEnabledCapabilities } = await import('@/lib/capabilities/service');
        const caps = await getEnabledCapabilities(ctx.supabase, ctx.business.id, ctx.business.category);
        if (!caps.includes('referral')) return true;
        // Skip if user already has a converted referral for this business
        const phone = ctx.from.startsWith('+') ? ctx.from : `+${ctx.from}`;
        const { data: existing } = await ctx.supabase
          .from('referrals')
          .select('id')
          .eq('business_id', ctx.business.id)
          .eq('referee_phone', phone)
          .eq('status', 'converted')
          .limit(1)
          .maybeSingle();
        if (existing) return true;
        return false;
      },
    },

    // ── Enter Referral Code ──
    {
      id: 'enter_referral_code',
      async prompt(ctx: FlowContext): Promise<PromptMessage[]> {
        return [{ type: 'text', text: getFlowCopy(ctx.copyLang, 'booking.referral_enter') }];
      },
      async validate(input: string, ctx: FlowContext): Promise<ValidationResult> {
        const code = input.trim();
        if (code.toLowerCase() === 'skip') {
          return { valid: true };
        }
        if (!ctx.business) return { valid: true };

        const { data: referral } = await ctx.supabase
          .from('referrals')
          .select('id, referrer_phone')
          .eq('business_id', ctx.business.id)
          .eq('referral_code', code)
          .eq('status', 'pending')
          .maybeSingle();

        if (!referral) {
          return { valid: false, errorMessage: getFlowCopy(ctx.copyLang, 'booking.referral_invalid') };
        }

        // Prevent self-referral
        const normalizedFrom = ctx.from.startsWith('+') ? ctx.from : '+' + ctx.from;
        if (referral.referrer_phone === normalizedFrom || referral.referrer_phone === ctx.from) {
          return { valid: false, errorMessage: getFlowCopy(ctx.copyLang, 'booking.referral_self') };
        }

        return {
          valid: true,
          data: { referral_id: referral.id, referrer_phone: referral.referrer_phone },
        };
      },
      async next() { return 'collect_email'; },
    },

    // ── Collect Email ──
    {
      id: 'collect_email',
      async prompt(ctx: FlowContext): Promise<PromptMessage[]> {
        return [{
          type: 'buttons',
          body: getFlowCopy(ctx.copyLang, 'ordering.collect_email'),
          buttons: [{ id: 'skip_email', title: getFlowCopy(ctx.copyLang, 'booking.skip') }],
        }];
      },
      async validate(input: string, ctx: FlowContext): Promise<ValidationResult> {
        const email = input.trim().toLowerCase();
        // Email is optional (Owner 2026-11-26): no email is saved and checkout uses the phone.
        // A skip also drops an email carried from another business's session (reuse refused it).
        if (email === 'skip' || email === 'skip_email') return { valid: true, data: { customer_email: null, email: null } };
        const emailRegex = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
        if (!emailRegex.test(email) || isReservedEmailDomain(email)) {
          return { valid: false, errorMessage: getFlowCopy(ctx.copyLang, 'ordering.invalid_email') };
        }
        const businessId = ctx.business?.id || ctx.session.business_id;
        if (businessId && (!ctx.business?.id || !ctx.session.business_id || ctx.business.id === ctx.session.business_id)) {
          const d = ctx.session.session_data;
          await persistStoreCustomerEmail(ctx.supabase, businessId, ctx.from, email,
            `${d.first_name || ''} ${d.last_name || ''}`.trim() || null);
        }
        return { valid: true, data: { customer_email: email, email } };
      },
      async next() { return 'review_order_summary'; },
      async skipIf(ctx: FlowContext) {
        return reuseStoreCustomerEmail(ctx, true);
      },
    },

    // ── Review Order Summary ──
    {
      id: 'review_order_summary',
      async prompt(ctx: FlowContext): Promise<PromptMessage[]> {
        const d = ctx.session.session_data;
        let cart = (d.cart as CartItem[]) || [];
        const cc = (ctx.business?.country_code || 'NG') as CountryCode;
        // #1728 (Owner 2026-12-31): a "Price Request" extra (price_type 'quote') has no fixed price, so the order
        // authority refuses it. Such a cart goes to the shop as a price request, like a custom order.
        let hasQuoteExtra = false;
        delete d._quote_extra_cart;

        // ── Cart validation: verify current prices and stock ──
        if (cart.length > 0 && ctx.business) {
          const productIds = [...new Set(cart.map(i => i.product_id))];
          const { data: currentProducts } = await ctx.supabase
            .from('products')
            .select('id, name, price, stock_quantity, track_inventory, is_active, deleted_at')
            .in('id', productIds);

          const productMap = new Map((currentProducts || []).map(p => [p.id, p]));
          const warnings: string[] = [];
          const validCart: CartItem[] = [];

          for (const item of cart) {
            const current = productMap.get(item.product_id);
            if (!current || !current.is_active || current.deleted_at) {
              warnings.push(`❌ *${item.name}* is no longer available and was removed.`);
              continue;
            }
            // Variant-aware cart revalidation
            if (item.variant_id) {
              // Re-read exact variant under exact product
              const { data: currentVariant } = await ctx.supabase
                .from('product_variants')
                .select('id, price, stock_quantity, is_active')
                .eq('id', item.variant_id)
                .eq('product_id', item.product_id)
                .single();

              if (!currentVariant || !currentVariant.is_active) {
                warnings.push(`❌ *${item.name}* (${item.variant_label || 'variant'}) is no longer available and was removed.`);
                continue;
              }
              if (currentVariant.stock_quantity !== null && currentVariant.stock_quantity < item.quantity) {
                if (currentVariant.stock_quantity <= 0) {
                  warnings.push(`❌ *${item.name}* (${item.variant_label || 'variant'}) is now out of stock and was removed.`);
                  continue;
                }
                item.quantity = currentVariant.stock_quantity;
                warnings.push(`⚠️ *${item.name}* (${item.variant_label || 'variant'}) — only ${currentVariant.stock_quantity} left. Quantity adjusted.`);
              }
              if (currentVariant.price !== item.price) {
                warnings.push(`💰 *${item.name}* (${item.variant_label || 'variant'}) price updated: ${formatCurrency(item.price, cc)} → ${formatCurrency(currentVariant.price, cc)}`);
                item.price = currentVariant.price;
              }
            } else {
              // Simple product: existing behavior
              if (current.track_inventory && current.stock_quantity !== null && current.stock_quantity < item.quantity) {
                if (current.stock_quantity <= 0) {
                  warnings.push(`❌ *${item.name}* is now out of stock and was removed.`);
                  continue;
                }
                item.quantity = current.stock_quantity;
                warnings.push(`⚠️ *${item.name}* — only ${current.stock_quantity} left. Quantity adjusted.`);
              }
              if (current.price !== item.price) {
                warnings.push(`💰 *${item.name}* price updated: ${formatCurrency(item.price, cc)} → ${formatCurrency(current.price, cc)}`);
                item.price = current.price;
              }
            }

            // M393: Addon revalidation — re-read prices, check active/binding
            if (item.addons && item.addons.length > 0 && ctx.business) {
              const addonIds = item.addons.map((a: { id: string }) => a.id).filter(Boolean);
              if (addonIds.length > 0) {
                const { data: currentAddons } = await ctx.supabase
                  .from('product_addons')
                  .select('id, name, price, price_type, is_active, business_id, product_id')
                  .in('id', addonIds);
                const addonMap = new Map((currentAddons || []).map((a: any) => [a.id, a]));
                const validAddons: Array<{ id: string; name: string; price: number; quantity?: number }> = [];
                for (const a of item.addons) {
                  const cur = addonMap.get(a.id);
                  if (!cur || !cur.is_active || cur.business_id !== ctx.business!.id) {
                    warnings.push(`❌ Add-on *${a.name}* is no longer available and was removed.`);
                    continue;
                  }
                  if (cur.product_id && cur.product_id !== item.product_id) {
                    warnings.push(`❌ Add-on *${a.name}* is no longer compatible and was removed.`);
                    continue;
                  }
                  if (cur.price !== a.price) {
                    warnings.push(`💰 Add-on *${a.name}* price updated: ${formatCurrency(a.price, cc)} → ${formatCurrency(cur.price, cc)}`);
                    a.price = cur.price;
                  }
                  // The extra's price type as the shop has it now: a Price Request adds the id, any other price type
                  // removes it, so an extra repriced while in the cart no longer keeps Waaiio Delivery off.
                  const quoteIds = new Set((d._quote_addon_ids as string[] | undefined) || []);
                  if (cur.price_type === 'quote') {
                    hasQuoteExtra = true; d._quote_extra_cart = true;
                    quoteIds.add(cur.id as string);
                  } else {
                    quoteIds.delete(cur.id as string);
                  }
                  d._quote_addon_ids = [...quoteIds];
                  validAddons.push(a);
                }
                item.addons = validAddons;
              }
            }

            validCart.push(item);
          }

          if (warnings.length > 0) {
            cart = validCart;
            d.cart = cart;
            if (cart.length === 0) {
              return [{ type: 'text', text: warnings.join('\n') + '\n\nYour cart is now empty. Send *Hi* to start over.' }];
            }
            // Send warnings first, then continue to show updated summary
            await ctx.sender.sendText({ to: ctx.from, text: warnings.join('\n') + '\n\n' + getFlowCopy(ctx.copyLang, 'ordering.updated') });
          }
        }

        // ── Waaiio Delivery (WD-F11): the quote is still good, priced again after it expired (W-D9), or dropped
        // with W-D6 / W-D7 so the customer picks another option. ──
        // The choice is not changed here: validate sends every answer back to the delivery choice, where it is dropped,
        // so a typed "yes" can never confirm an order with no delivery choice.
        const wdDropWith = async (text: string): Promise<PromptMessage[]> => {
          d._wd_dropped = text;
          return [{ type: 'buttons', body: text, buttons: [{ id: 'wd_choose_other', title: WD_COPY.priceContinue }] }];
        };
        if (typeof d._wd_dropped === 'string') return wdDropWith(d._wd_dropped);
        // #1728 / WD-F19: a price request is never served by Waaiio Delivery; a choice made before the Price Request
        // extra was added is dropped here, before it can be re-quoted, and the customer picks another option.
        if (d._wd_chosen && hasQuoteExtra) return wdDropWith(WD_COPY.notNow);
        let wdOffer = d._wd_chosen ? d._wd_offer as CheckoutQuote | undefined : undefined;
        if (d._wd_chosen) {
          if (!wdOffer || !ctx.business) return wdDropWith(WD_COPY.notNow);
          const state = await checkoutQuoteState(ctx.supabase, wdOffer.quoteId, ctx.business.id, ctx.session.id);
          if (!state.usable) {
            if (state.reason !== 'expired') return wdDropWith(WD_COPY.notNow);
            const again = await requoteCheckout(ctx.supabase, { quoteId: wdOffer.quoteId, businessId: ctx.business.id,
              sessionId: ctx.session.id, goodsMinor: wdGoodsMinor(d) });
            if (!again.ok) return wdDropWith(wdRefusalText(again.refusal));
            const changed = again.quote.feeMinor !== wdOffer.feeMinor;
            d._wd_offer = again.quote;
            d.delivery_address = again.quote.formatted;
            wdOffer = again.quote;
            if (changed) {
              return [{ type: 'buttons', body: WD_COPY.priceChanged(again.quote.feeMinor), buttons: [
                { id: 'wd_price_continue', title: WD_COPY.priceContinue }, { id: 'wd_price_cancel', title: WD_COPY.priceCancel },
              ] }];
            }
          }
        }

        // Calculate subtotal
        let subtotal = 0;
        let addonsTotal = 0;
        const lines: string[] = [];

        for (const item of cart) {
          const label = item.variant_label ? `${item.name} (${item.variant_label})` : item.name;
          const itemTotal = item.price * item.quantity;
          subtotal += itemTotal;
          lines.push(`• ${label} x${item.quantity} — ${formatCurrency(itemTotal, cc)}`);
          if (item.addons && item.addons.length > 0) {
            for (const a of item.addons) {
              const addonCost = a.price * (a.quantity || 1);
              addonsTotal += addonCost;
              lines.push(`  + ${a.name}: ${formatCurrency(addonCost, cc)}`);
            }
          }
        }

        // Calculate volume discounts
        let volumeDiscountTotal = 0;
        if (ctx.business) {
          for (const item of cart) {
            try {
              const { data: discountResult } = await ctx.supabase.rpc('calculate_volume_discount', {
                p_business_id: ctx.business.id,
                p_product_id: item.product_id,
                p_quantity: item.quantity,
                p_unit_price: item.price,
              });
              if (discountResult && discountResult > 0) {
                volumeDiscountTotal += discountResult;
              }
            } catch (err) {
              logger.warn('[ORDERING] Volume discount calculation failed, continuing without:', err);
            }
          }
        }

        let promoDiscount = (d.discount_amount as number) || 0;
        const zonePrice = (d.delivery_zone_price as number) || 0;
        const zoneName = d.delivery_zone_name as string | undefined;

        // Shipping cost (when no zone selected)
        let shippingCost = 0;
        if (!zoneName && d.delivery_type === 'delivery' && ctx.business && !wdOffer) {
          const shippingMode = (ctx.business.metadata?.shipping_mode as string) || 'none';
          const defaultFee = (ctx.business.metadata?.default_shipping_fee as number) || 0;
          if (shippingMode === 'flat') {
            shippingCost = defaultFee;
          } else {
            const productIds = [...new Set(cart.map(i => i.product_id))];
            const { data: productsData } = await ctx.supabase
              .from('products')
              .select('id, shipping_cost')
              .in('id', productIds);
            const shippingMap: Record<string, number> = {};
            for (const p of productsData || []) {
              shippingMap[p.id] = p.shipping_cost ?? (shippingMode === 'per_product' ? defaultFee : 0);
            }
            for (const item of cart) {
              shippingCost += (shippingMap[item.product_id] || 0) * item.quantity;
            }
          }
        }

        const deliveryCost = zoneName ? zonePrice : shippingCost;
        let total = Math.max(0, subtotal + addonsTotal - volumeDiscountTotal - promoDiscount + deliveryCost);
        delete d._tax_snapshot;
        if (!d.custom_order_started && !d._force_quote_mode && !hasQuoteExtra) {
          try {
            const quote = await quoteOrderTax(ctx.supabase, {
              businessId: ctx.business!.id, userId: ctx.session.user_id ?? null, sessionId: ctx.session.id,
              items: cart.map(item => ({ product_id: item.product_id, quantity: item.quantity, unit_price: item.price,
                variant_id: item.variant_id || '', variant_label: item.variant_label || '',
                addons: item.addons?.map(addon => ({ ...addon, quantity: addon.quantity || 1 })) ?? null })),
              shippingCost, deliveryZoneId: (d.delivery_zone_id as string) || null,
              promoCodeId: (d.promo_code_id as string) || null,
            });
            total = quote.server_total; promoDiscount = quote.server_discount;
            volumeDiscountTotal = quote.server_volume_discount;
            addonsTotal = quote.server_addons_total ?? addonsTotal;
            d.discount_amount = promoDiscount; d._tax_snapshot = quote.tax_snapshot;
          } catch (error) {
            logger.warn('[ORDERING] Authoritative preview unavailable', safeLogErrorContext(error));
            return [{ type: 'text', text: 'Your order details changed or could not be checked. Please review your cart again before confirming.' }];
          }
        }

        // AT-20h: a taxed order is not served by Waaiio Delivery (the fee never enters tax).
        if (wdOffer && d._tax_snapshot) return wdDropWith(WD_COPY.notNow);

        // Store calculated values for process_order
        d._calc_subtotal = subtotal;
        d._calc_addons_total = addonsTotal;
        d._calc_volume_discount = volumeDiscountTotal;
        d._calc_shipping_cost = shippingCost;
        d._calc_total = total;

        // Check minimum order amount
        const meta = (ctx.business?.metadata || {}) as Record<string, unknown>;
        const minOrder = (meta.min_order_amount as number) || 0;
        if (minOrder > 0 && total < minOrder) {
          return [
            {
              type: 'text',
              text: `⚠️ Minimum order amount is *${formatCurrency(minOrder, cc)}*.\n\nYour current total is ${formatCurrency(total, cc)}. Please add more items to continue.`,
            },
            {
              type: 'buttons',
              body: 'Add more items to meet the minimum:',
              buttons: [{ id: 'add_more_items', title: getFlowCopy(ctx.copyLang, 'ordering.add_more_items_btn') }],
            },
          ];
        }

        // Build summary
        const summary: string[] = [
          getFlowCopy(ctx.copyLang, 'ordering.order_summary'),
          '',
          ...lines,
        ];

        if (wdOffer) {
          // W-D8: the shop's goods and the Waaiio Delivery fee, one total paid now.
          const shopCharges: string[] = [];
          if (volumeDiscountTotal > 0) shopCharges.push(`🎁 Volume Discount: -${formatCurrency(volumeDiscountTotal, cc)}`);
          if (promoDiscount > 0) shopCharges.push(`🎟️ Promo: -${formatCurrency(promoDiscount, cc)}`);
          summary.push('', WD_COPY.summary({ goodsMinor: toMinor(subtotal + addonsTotal), shopCharges,
            tenths: wdOffer.roadTenthsKm, feeMinor: wdOffer.feeMinor, totalMinor: toMinor(total) + wdOffer.feeMinor,
            shop: ctx.business?.name || '' }));
        }
        if (!wdOffer) {
          if (addonsTotal > 0) {
            summary.push(`\n🔧 Add-ons: ${formatCurrency(addonsTotal, cc)}`);
          }
          if (volumeDiscountTotal > 0) {
            summary.push(`🎁 Volume Discount: -${formatCurrency(volumeDiscountTotal, cc)}`);
          }
          if (promoDiscount > 0) {
            summary.push(`🎟️ Promo: -${formatCurrency(promoDiscount, cc)}`);
          }
          if (zoneName) {
            summary.push(`🚚 ${zoneName}: ${zonePrice > 0 ? formatCurrency(zonePrice, cc) : 'FREE'}`);
          } else if (shippingCost > 0) {
            summary.push(`🚚 Shipping: ${formatCurrency(shippingCost, cc)}`);
          }

          const taxSnapshot = d._tax_snapshot as TaxSnapshot | null | undefined;
          if (taxSnapshot) summary.push(`Before tax: ${formatCurrency(taxSnapshot.netAmount / 100, cc)}`, `Tax: ${formatCurrency(taxSnapshot.taxAmount / 100, cc)}`);
          summary.push('', `💰 *Total: ${formatCurrency(total, cc)}*`);
        }

        // Customer details
        summary.push('');
        const name = `${d.first_name || ''} ${d.last_name || ''}`.trim();
        if (name) summary.push(`👤 ${name}`);
        if (d.customer_email) summary.push(`📧 ${d.customer_email}`);
        // Logistics mode: show pickup + dropoff
        if (d.pickup_address) {
          summary.push(`📍 Pickup: ${d.pickup_address}`);
          summary.push(`📍 Drop-off: ${d.dropoff_address || d.delivery_address}`);
          if (d.package_description) summary.push(`📦 Package: ${d.package_description}`);
          if (d.package_photo_url) summary.push(`📸 Photo: attached`);
        } else {
          if (d.delivery_address) summary.push(`📍 ${d.delivery_address}`);
          if (d.delivery_type === 'pickup') summary.push(`🏪 Pickup`);
        }

        // Custom order details
        const isCustomOrder = !!d.custom_order_started;
        if (isCustomOrder) {
          summary.push('');
          summary.push('🎨 *Custom Order Details*');
          if (d.custom_style_photo_url) summary.push('📸 Style photo: attached');
          const measurements = d.custom_measurements as Record<string, string> | undefined;
          if (measurements && Object.keys(measurements).length > 0) {
            summary.push('📏 Measurements:');
            for (const [field, value] of Object.entries(measurements)) {
              summary.push(`  • ${field}: ${value}`);
            }
          }
          if (d.custom_design_notes) summary.push(`✍️ Notes: ${d.custom_design_notes}`);
          if (d.custom_deadline) summary.push(`📅 Deadline: ${d.custom_deadline}`);
        }

        const hasNegotiable = !!d._has_negotiable_addon;
        const isForceQuote = isCustomOrder || !!d._force_quote_mode || hasQuoteExtra;

        const buttons = isForceQuote
          ? [
              { id: 'request_quote', title: getFlowCopy(ctx.copyLang, 'ordering.get_price_icon') },
              { id: 'edit_order', title: getFlowCopy(ctx.copyLang, 'ordering.edit_order') },
            ]
          : hasNegotiable
          ? [
              { id: 'confirm_order', title: getFlowCopy(ctx.copyLang, 'ordering.confirm_order') },
              { id: 'request_quote', title: getFlowCopy(ctx.copyLang, 'ordering.get_price') },
              { id: 'edit_order', title: getFlowCopy(ctx.copyLang, 'ordering.edit_order') },
            ]
          : [
              { id: 'confirm_order', title: getFlowCopy(ctx.copyLang, 'ordering.confirm_order_check') },
              { id: 'add_more_items', title: getFlowCopy(ctx.copyLang, 'ordering.add_items') },
              { id: 'edit_order', title: getFlowCopy(ctx.copyLang, 'ordering.edit_order') },
            ];

        // #268: Consolidated summary + confirm into 1 buttons message
        // Add T&C link if terms are required for paid orders
        const meta268 = (ctx.business?.metadata || {}) as Record<string, unknown>;
        const requireTerms268 = total > 0 && meta268.require_terms_before_payment !== false;
        const termsUrl268 = getBusinessTermsUrl(ctx.business);
        if (requireTerms268 && !isForceQuote) {
          summary.push('', `📎 Terms: ${termsUrl268}`);
        }

        const bodyText = hasQuoteExtra && !isCustomOrder && !d._force_quote_mode
          ? summary.join('\n') + '\n\n💬 Some extras are priced by the shop. Submit a price request and they\'ll send you a price:'
          : isForceQuote
          ? summary.join('\n') + '\n\nThis is a custom order. Submit a price request:'
          : hasNegotiable
          ? summary.join('\n') + '\n\nSome items have negotiable pricing.'
          : summary.join('\n');

        // When confirming an order with terms, the button includes acceptance
        if (requireTerms268 && !isForceQuote) {
          const confirmBtn = buttons.find((b: { id: string }) => b.id === 'confirm_order');
          if (confirmBtn) confirmBtn.title = getFlowCopy(ctx.copyLang, 'payment.accept_confirm');
        }

        return [{
          type: 'buttons',
          body: bodyText,
          buttons,
        }];
      },
      async validate(input: string, ctx: FlowContext): Promise<ValidationResult> {
        // Waaiio Delivery: after W-D6 / W-D7 every answer goes back to the delivery choice; then the W-D9 answers.
        if (typeof ctx.session.session_data._wd_dropped === 'string') return { valid: true, data: { _order_action: 'wd_drop' } };
        if (input === 'wd_price_continue') return { valid: true, data: { _order_action: 'wd_review' } };
        if (input === 'wd_price_cancel' || input === 'wd_choose_other') return { valid: true, data: { _order_action: 'wd_drop' } };
        const confirming = input === 'confirm_order' || /\b(confirm|yes|checkout|done)\b/i.test(input);
        // PR-2: payment for Waaiio Delivery (one payment, quote bound by the payment authority) arrives in PR-3.
        if (confirming && ctx.session.session_data._wd_chosen && !WAAIIO_DELIVERY_PAYMENT_READY) {
          return { valid: false, errorMessage: WD_COPY.error };
        }
        // #1728: a cart with a "Price Request" extra has no fixed price; a typed "confirm" sends the price request.
        if (confirming && ctx.session.session_data._quote_extra_cart) return { valid: true, data: { _order_action: 'quote' } };
        if (confirming) return { valid: true, data: { _order_action: 'confirm', _terms_accepted: true } };
        if (input === 'request_quote' || /\b(quote)\b/i.test(input)) return { valid: true, data: { _order_action: 'quote' } };
        if (input === 'add_more_items' || /\b(add more|more items|browse|keep shopping)\b/i.test(input)) return { valid: true, data: { _order_action: 'add_more' } };
        if (input === 'edit_order' || /\b(edit|change|modify)\b/i.test(input)) return { valid: true, data: { _order_action: 'edit' } };
        return { valid: false, errorMessage: 'Tap a button above, or type *confirm*, *add more*, or *edit*.' };
      },
      async next(ctx: FlowContext) {
        const action = ctx.session.session_data._order_action;
        if (action === 'wd_review') return 'review_order_summary';
        // W-D9 Cancel (Owner 2026-12-09 "Back to delivery choice"): drop Waaiio Delivery, void the quote, keep the order.
        if (action === 'wd_drop') { await wdDrop(ctx, true); return 'select_delivery_zone'; }
        if (action === 'add_more') return 'browse_catalog';
        if (action === 'quote') return 'submit_quote_request';
        if (action === 'edit') return 'edit_order_menu';
        return 'process_order';
      },
    },

    // ── Edit Order Menu ──
    {
      id: 'edit_order_menu',
      async prompt(ctx: FlowContext): Promise<PromptMessage[]> {
        const d = ctx.session.session_data;
        const cart = (d.cart as CartItem[]) || [];
        const cc = (ctx.business?.country_code || 'NG') as CountryCode;

        const items: Array<{ title: string; description: string; postbackText: string }> = [];

        // Cart items (removable)
        for (let i = 0; i < cart.length && i < 7; i++) {
          const item = cart[i];
          const label = item.variant_label ? `${item.name} (${item.variant_label})` : item.name;
          items.push({
            title: truncTitle(`❌ ${label}`, 24),
            description: `Remove — x${item.quantity} @ ${formatCurrency(item.price * item.quantity, cc)}`.slice(0, 72),
            postbackText: `remove:${i}`,
          });
        }

        // Edit options
        items.push({ title: getFlowCopy(ctx.copyLang, 'ordering.edit_change_name'), description: `Current: ${d.first_name || ''} ${d.last_name || ''}`.trim(), postbackText: 'edit_name' });
        if (d.delivery_address) {
          items.push({ title: getFlowCopy(ctx.copyLang, 'ordering.edit_change_address'), description: `${(d.delivery_address as string).slice(0, 60)}`, postbackText: 'edit_address' });
        }
        items.push({ title: getFlowCopy(ctx.copyLang, 'ordering.edit_back_to_summary'), description: getFlowCopy(ctx.copyLang, 'ordering.edit_return_desc'), postbackText: 'back_to_summary' });

        return [{
          type: 'list',
          title: getFlowCopy(ctx.copyLang, 'ordering.edit_order'),
          body: `🛒 ${cart.length} item${cart.length !== 1 ? 's' : ''} — ${formatCurrency(calculateCartTotal(cart), cc)}\n\n${getFlowCopy(ctx.copyLang, 'ordering.edit_body')}`,
          buttonLabel: getFlowCopy(ctx.copyLang, 'ordering.edit_options'),
          items: items.slice(0, 10),
        }];
      },
      async validate(input: string, ctx: FlowContext): Promise<ValidationResult> {
        if (input === 'back_to_summary') {
          return { valid: true, data: { _edit_action: 'back' } };
        }
        if (input === 'edit_name') {
          return { valid: true, data: { _edit_action: 'name' } };
        }
        if (input === 'edit_address') {
          return { valid: true, data: { _edit_action: 'address' } };
        }
        if (input.startsWith('remove:')) {
          const idx = parseInt(input.slice(7), 10);
          const cart = (ctx.session.session_data.cart as CartItem[]) || [];
          if (idx >= 0 && idx < cart.length) {
            const removed = cart[idx];
            cart.splice(idx, 1);
            ctx.session.session_data.cart = cart;

            if (cart.length === 0) {
              return { valid: true, data: { _edit_action: 'cart_empty', _removed_name: removed.name } };
            }
            return { valid: true, data: { _edit_action: 'removed', _removed_name: removed.name } };
          }
          return { valid: false, errorMessage: 'Invalid item. Please select from the list.' };
        }
        return { valid: false, errorMessage: 'Please select an option from the list.' };
      },
      async next(ctx: FlowContext) {
        const d = ctx.session.session_data;
        const action = d._edit_action as string;
        delete d._edit_action;

        if (action === 'back' || action === 'removed') {
          if (action === 'removed') {
            const cc = (ctx.business?.country_code || 'NG') as CountryCode;
            const cart = (d.cart as CartItem[]) || [];
            await ctx.sender.sendText({
              to: ctx.from,
              text: await ctx.t(`❌ *${d._removed_name}* removed.\n\n🛒 Cart: ${cart.length} item${cart.length !== 1 ? 's' : ''} — ${formatCurrency(calculateCartTotal(cart), cc)}`),
            });
            delete d._removed_name;
          }
          return 'review_order_summary';
        }
        if (action === 'cart_empty') {
          await ctx.sender.sendText({
            to: ctx.from,
            text: await ctx.t(`❌ *${d._removed_name}* removed. Your cart is now empty.\n\nSend *Hi* to start a new order.`),
          });
          delete d._removed_name;
          return null; // deactivate session
        }
        if (action === 'name') return 'edit_name';
        if (action === 'address' && d._wd_chosen) {
          // AT-20e / WD-F14: a new drop-off point and a new quote; the old quote is void and can't be used.
          if (ctx.business) {
            await voidCheckoutQuotes(ctx.supabase, ctx.business.id, ctx.session.id).catch(err =>
              logger.warn('[ORDERING] Waaiio Delivery quote void failed', safeLogErrorContext(err)));
          }
          delete d._wd_offer; delete d._wd_text; delete d._wd_formatted;
          d._wd_picked = true; d._wd_from_summary = true; d._wd_need_pin = false;
          return WD_DROPOFF_STEP;
        }
        if (action === 'address') return 'edit_address';
        return 'review_order_summary';
      },
    },

    // ── Edit Name ──
    {
      id: 'edit_name',
      async prompt(ctx: FlowContext): Promise<PromptMessage[]> {
        const d = ctx.session.session_data;
        return [{ type: 'text', text: `Current name: *${d.first_name || ''} ${d.last_name || ''}*\n\nType your new name:` }];
      },
      async validate(input: string, ctx: FlowContext): Promise<ValidationResult> {
        const parts = input.trim().split(/\s+/);
        if (!parts[0] || parts[0].length < 2) {
          return { valid: false, errorMessage: getFlowCopy(ctx.copyLang, 'payment.invalid_name') };
        }
        return { valid: true, data: { first_name: parts[0], last_name: parts.slice(1).join(' ') || '' } };
      },
      async next() { return 'review_order_summary'; },
    },

    // ── Edit Address ──
    {
      id: 'edit_address',
      async prompt(ctx: FlowContext): Promise<PromptMessage[]> {
        const d = ctx.session.session_data;
        return [{ type: 'text', text: `Current address: *${d.delivery_address}*\n\nType your new delivery address:` }];
      },
      async validate(input: string, ctx: FlowContext): Promise<ValidationResult> {
        // Waaiio Delivery: the address comes only from a quote (edit_order_menu sends the customer to the drop-off step).
        if (ctx.session.session_data._wd_chosen) return { valid: false, errorMessage: WD_COPY.error };
        if (input.trim().length < 5) {
          return { valid: false, errorMessage: getFlowCopy(ctx.copyLang, 'ordering.invalid_address') };
        }
        return { valid: true, data: { delivery_address: input.trim() } };
      },
      async next() { return 'review_order_summary'; },
    },

    // ── Submit Quote Request ──
    {
      id: 'submit_quote_request',
      // #1819: once the request is saved, the what's-next menu follows at once. Not when it failed.
      completesFlow: (ctx: FlowContext) => typeof ctx.session.session_data._quote_request_id === 'string',
      async prompt(ctx: FlowContext): Promise<PromptMessage[]> {
        const d = ctx.session.session_data;
        delete d._quote_request_id; // set only by this prompt's successful insert below
        const cart = (d.cart as CartItem[]) || [];
        const cc = (ctx.business?.country_code || 'NG') as CountryCode;
        const customerName = `${d.first_name || ''} ${d.last_name || ''}`.trim() || 'Customer';
        const customerPhone = ctx.from.startsWith('+') ? ctx.from : `+${ctx.from}`;
        const estimatedSubtotal = (d._calc_total as number) || cart.reduce((s, i) => s + i.price * i.quantity, 0);

        // Gather all addons from cart items
        const allAddons: Array<{ name: string; price: number; quantity?: number }> = [];
        for (const item of cart) {
          if (item.addons) allAddons.push(...item.addons);
        }

        // Ensure user exists
        let userId = ctx.session.user_id;
        if (!userId) {
          userId = await createWhatsAppUser(ctx.supabase, ctx.from, (d.first_name as string) || '', (d.last_name as string) || '');
          if (userId) {
            ctx.session.user_id = userId;
            await ctx.supabase.from('bot_sessions').update({ user_id: userId }).eq('id', ctx.session.id);
          }
        }

        // Build custom order data if applicable
        const customOrderData = d.custom_order_started ? {
          style_photo_url: (d.custom_style_photo_url as string) || null,
          measurements: (d.custom_measurements as Record<string, string>) || {},
          design_notes: (d.custom_design_notes as string) || null,
          deadline: (d.custom_deadline as string) || null,
        } : null;

        // CAS-007: Verify ordering capability before CREATE_NEW quote request
        if (ctx.business) {
          const { requireCurrentCapability } = await import('./shared/capability-guard');
          const capGuard = await requireCurrentCapability(ctx.supabase, {
            session: { id: ctx.session.id, version: ctx.session.version, session_data: ctx.session.session_data },
            businessId: ctx.business.id,
            capability: 'ordering',
            action: 'create_new',
          });
          if (!capGuard.allowed) { if (capGuard.recoveryStatus === 'stale') return [];
            return [{ type: 'text' as const, text: await ctx.t(capGuard.customerMessage) }];
          }
        }

        // Create quote request
        const { data: quote, error } = await ctx.supabase
          .from('quote_requests')
          .insert({
            business_id: ctx.business!.id,
            user_id: userId,
            customer_phone: customerPhone,
            customer_name: customerName,
            status: 'pending',
            cart_snapshot: cart,
            addons_snapshot: allAddons,
            delivery_zone_id: (d.delivery_zone_id as string) || null,
            delivery_zone_name: (d.delivery_zone_name as string) || null,
            delivery_address: (d.delivery_address as string) || null,
            estimated_subtotal: estimatedSubtotal,
            channel: 'whatsapp',
            custom_order_data: customOrderData,
          })
          .select('id')
          .single();

        if (error || !quote) {
          logger.error('[ORDERING] Quote request creation failed:', error);
          return [{ type: 'text', text: '⚠️ Something went wrong on our end.\n👉 Send *Hi* to start over.' }];
        }
        d._quote_request_id = quote.id;

        // Notify business owner
        if (ctx.business) {
          notifyOwnerNewQuoteRequest({
            supabase: ctx.supabase,
            sender: ctx.sender,
            businessId: ctx.business.id,
            businessName: ctx.business.name,
            countryCode: cc,
            customerName,
            customerPhone,
            items: cart,
            addons: allAddons.length > 0 ? allAddons : undefined,
            estimatedSubtotal,
            deliveryZoneName: (d.delivery_zone_name as string) || undefined,
            customOrderData: customOrderData || undefined,
            quoteId: quote?.id,
          }).catch(err => logger.error('[ORDERING] Quote notification error:', err));
        }

        return [{
          type: 'text',
          text: `📋 *Price Request Submitted!*\n\n${ctx.business?.name || 'The business'} will review your order and send you a price.\n\nYou'll receive a WhatsApp message with their response.\n\nThank you! 🙏`,
        }];
      },
      async validate(): Promise<ValidationResult> { return { valid: true }; },
      async next() { return null; },
    },

    // ── Process Order ──
    {
      id: 'process_order',
      // ACC-008: Conditional post-prompt transition. Moves to await_order_payment
      // only when payment was initialized (paid orders). Free orders stay on process_order.
      nextAfterPrompt(ctx: FlowContext) {
        const d = ctx.session.session_data;
        if (d._tax_reconfirm) { delete d._tax_reconfirm; return 'review_order_summary'; }
        if (d._wd_refused) { delete d._wd_refused; return 'review_order_summary'; }
        if (d.payment_reference || d.bank_transfer_reference) return 'await_order_payment';
        return undefined;
      },
      async prompt(ctx: FlowContext): Promise<PromptMessage[]> {
        if (ctx.orderCancellationTurn) return [];
        const d = ctx.session.session_data;
        // #393: Suppress re-prompt while awaiting saved-card PIN entry
        if (d._awaiting_card_pin) return [];
        // Waaiio Delivery (AT-9, PR-2): no order, no payment and no payment-method choice (cash, transfer, pay on
        // delivery) for a checkout with Waaiio Delivery until PR-3's one-payment path exists.
        if (d._wd_chosen && !WAAIIO_DELIVERY_PAYMENT_READY) {
          d._wd_refused = true;
          return [{ type: 'text', text: WD_COPY.error }];
        }

        // F19 (late payment part 3): no second charge. At the start: if this chat
        // already has an order with an unresolved late or payment-review record, do
        // not cancel, re-create, offer a saved card, make a link or take a bank
        // transfer — tell the customer and stop. Fail closed on a lookup error.
        // "Already paid" (duplicate) and internal-review records do not block
        // (findOrderLateBlock). A fresh order from the menu has no order_id, so it
        // is never blocked here.
        if (d.order_id) {
          const { block, error: lateErr } = await findOrderLateBlock(ctx.supabase, d.order_id as string);
          if (lateErr) {
            return [{ type: 'text', text: '⚠️ Something went wrong.\n👉 Please try again.' }];
          }
          if (block) {
            const ref = (d.reference_code as string) || '';
            const biz = ctx.business?.name || 'the business';
            return [{ type: 'text', text: noSecondChargeChatText(block.kind, block.reason, { ref, biz, date: lateDueDate(block.createdAt) }) }];
          }
        }

        // An old retry can reach this prompt after a DVA receipt enters
        // review. Keep the already-open order and do not initialize another link.
        if (d.order_id) {
          const dvaMessage = await currentDvaPaymentMessage(ctx);
          if (dvaMessage) return [{ type: 'text', text: dvaMessage.message }];
        }

        const cart = (d.cart as CartItem[]) || [];
        const discount = (d.discount_amount as number) || 0;

        // Use pre-calculated values from review_order_summary if available
        const addonsTotal = (d._calc_addons_total as number) || 0;
        const volumeDiscountTotal = (d._calc_volume_discount as number) || 0;
        const zoneName = d.delivery_zone_name as string | undefined;
        const zonePrice = (d.delivery_zone_price as number) || 0;

        // Calculate shipping cost (zone price takes priority)
        let shippingCost = 0;
        if (zoneName) {
          shippingCost = zonePrice;
        } else if (d.delivery_type === 'delivery' && ctx.business && !d._wd_chosen) {
          // Waaiio Delivery replaces the shop's own shipping (its fee is Waaiio's, added to the payment below).
          shippingCost = (d._calc_shipping_cost as number) || 0;
          // Fallback: recalculate if not pre-calculated
          if (!shippingCost) {
            const shippingMode = (ctx.business.metadata?.shipping_mode as string) || 'none';
            const defaultFee = (ctx.business.metadata?.default_shipping_fee as number) || 0;
            if (shippingMode === 'flat') {
              shippingCost = defaultFee;
            } else {
              const productIds = [...new Set(cart.map(i => i.product_id))];
              const { data: productsData } = await ctx.supabase
                .from('products')
                .select('id, shipping_cost')
                .in('id', productIds);
              const shippingMap: Record<string, number> = {};
              for (const p of productsData || []) {
                shippingMap[p.id] = p.shipping_cost ?? (shippingMode === 'per_product' ? defaultFee : 0);
              }
              for (const item of cart) {
                shippingCost += (shippingMap[item.product_id] || 0) * item.quantity;
              }
            }
          }
        }

        const subtotal = cart.reduce((sum, item) => sum + item.price * item.quantity, 0);
        const total = d._tax_snapshot ? (d._calc_total as number) : Math.max(0, subtotal + addonsTotal - volumeDiscountTotal - discount + shippingCost);

        // ── T&C cancel check (before gate) ──
        if (d._terms_cancelled) {
          return [{ type: 'text', text: '👍 No problem! Your order has been cancelled. Send *Hi* to start over.' }];
        }

        // ── T&C gate ──
        if (!d._terms_accepted && total > 0 && ctx.business?.metadata?.require_terms_before_payment !== false) {
          await ctx.supabase.from('bot_sessions')
            .update({ session_data: d })
            .eq('id', ctx.session.id);
          { const meta = (ctx.business?.metadata || {}) as Record<string, unknown>; return getTermsPrompt(ctx.business?.name || 'Shop', meta.terms_text as string | undefined, ctx.business?.slug, meta.terms_url as string | undefined); }
        }

        // Ensure user exists
        let userId = ctx.session.user_id;
        if (!userId) {
          userId = await createWhatsAppUser(ctx.supabase, ctx.from, (d.first_name as string) || '', (d.last_name as string) || '');
          if (userId) {
            ctx.session.user_id = userId;
            await ctx.supabase.from('bot_sessions').update({ user_id: userId }).eq('id', ctx.session.id);
          }
        }
        if (!userId) return [{ type: 'text', text: '⚠️ Something went wrong on our end.\n👉 Send *Hi* to start over.' }];

        // CAP-001 Point C: Verify CURRENT capability before CREATE_NEW order
        if (ctx.business) {
          const { requireCurrentCapability } = await import('./shared/capability-guard');
          const capGuard = await requireCurrentCapability(ctx.supabase, {
            session: { id: ctx.session.id, version: ctx.session.version, session_data: ctx.session.session_data },
            businessId: ctx.business.id,
            capability: 'ordering',
            action: 'create_new',
          });
          if (!capGuard.allowed) { if (capGuard.recoveryStatus === 'stale') return [];
            return [{ type: 'text' as const, text: await ctx.t(capGuard.customerMessage) }];
          }
        }

        // ── Tier limit check for orders ──
        if (ctx.business) {
          const tierResult = await checkTierLimit(
            ctx.supabase,
            ctx.business.id,
            'orders',
            ctx.business.subscription_tier,
          );
          if (!tierResult.allowed) {
            return [{ type: 'text', text: await ctx.t('⚠️ This account has reached its monthly limit.\n💬 Please contact the business owner.') }];
          }
          if (tierResult.softBlock) {
            createNotification(ctx.supabase, {
              businessId: ctx.business.id,
              type: 'tier_limit_warning',
              channel: 'in_app',
              subject: 'Order limit approaching',
              body: `You've used ${tierResult.current}/${tierResult.limit} orders this month. Upgrade for more.`,
            }).catch(err => logger.error('[ORDERING] Failed to create tier limit notification:', err));
          }
        }

        // Create order with new fields
        const orderPayload: Record<string, unknown> = {
          business_id: ctx.business!.id,
          user_id: userId,
          status: total > 0 ? 'pending' : 'confirmed',
          delivery_address: (d.delivery_address as string) || null,
          delivery_phone: ctx.from.startsWith('+') ? ctx.from : `+${ctx.from}`,
          total_amount: total,
          discount_amount: discount,
          shipping_cost: shippingCost,
          promo_code_id: (d.promo_code_id as string) || null,
          channel: 'whatsapp',
          notes: d.delivery_type === 'pickup' ? 'Pickup order' : null,
          bot_session_id: ctx.session.id,
        };

        // Add new ordering building block fields
        if (d.delivery_zone_id) orderPayload.delivery_zone_id = d.delivery_zone_id;
        if (zoneName) orderPayload.delivery_zone_name = zoneName;
        if (addonsTotal > 0) orderPayload.addons_total = addonsTotal;
        if (volumeDiscountTotal > 0) orderPayload.volume_discount_amount = volumeDiscountTotal;

        // Logistics mode fields
        if (d.pickup_address) orderPayload.pickup_address = d.pickup_address;
        if (d.dropoff_address) orderPayload.dropoff_address = d.dropoff_address;
        if (d.package_description) orderPayload.package_description = d.package_description;
        if (d.package_photo_url) orderPayload.package_photo_url = d.package_photo_url;

        // M393: Authoritative retry/re-entry with state re-read
        let order!: { id: string; reference_code: string };
        let freshlyCreated = false;

        if (d.order_id && d.reference_code) {
          // R28/B6: Authoritative state classification via canonical RPC — no client clock
          const { data: existingOrder } = await ctx.supabase
            .from('orders')
            .select('id, status, reference_code')
            .eq('id', d.order_id as string)
            .single();

          const clearRefs = () => {
            delete d.order_id; delete d.reference_code;
            delete d.bank_transfer_reference; delete d.bank_transfer_offered;
          };

          if (!existingOrder) {
            clearRefs(); // Not found — recreate
          } else if (existingOrder.status === 'confirmed') {
            return [{
              type: 'text',
              text: `✅ Your order *${existingOrder.reference_code}* is already confirmed! Send *Hi* to start a new order.`,
            }];
          } else if (existingOrder.status === 'cancelled') {
            clearRefs(); // Already cancelled — recreate
          } else if (existingOrder.status === 'pending') {
            // Use canonical RPC to classify under lock — no client-side clock or marker read
            const { data: staleResult, error: staleErr } = await ctx.supabase.rpc('cancel_stale_order_atomic', {
              p_order_id: existingOrder.id,
            });

            if (staleErr) {
              // RPC error — fail closed
              return [{ type: 'text', text: '⚠️ Something went wrong.\n👉 Send *Hi* to start over.' }];
            }

            if (staleResult?.cancelled) {
              // Cancellation won — clear and recreate
              clearRefs();
            } else {
              // Map semantic refusal reason per R27
              const reason = staleResult?.reason as string || '';
              if (reason === 'instant_not_expired' || reason === 'bank_transfer_not_expired' || reason === 'own_number_hold') {
                // Valid non-expired reservation, or a transfer held by the own-number 7-day hold (M595) — reuse order
                order = { id: existingOrder.id, reference_code: existingOrder.reference_code };
              } else if (reason === 'prepayment_not_stale') {
                // Legacy prepayment — preserve/reuse
                order = { id: existingOrder.id, reference_code: existingOrder.reference_code };
              } else if (reason === 'legacy_no_marker_not_stale') {
                // Legacy no-marker — cancel immediately then recreate
                const { data: immResult } = await ctx.supabase.rpc('cancel_order_immediate', {
                  p_order_id: existingOrder.id, p_reason: 'legacy_no_marker_recreate',
                });
                if (immResult?.cancelled) {
                  clearRefs();
                } else if (immResult?.reason === 'has_successful_payment') {
                  return [{
                    type: 'text',
                    text: `✅ Payment received for order *${existingOrder.reference_code}*! Confirmation arriving shortly. Send *Hi* to start a new order.`,
                  }];
                } else {
                  return [{ type: 'text', text: '⚠️ Something went wrong with your previous order.\n👉 Send *Hi* to start over.' }];
                }
              } else if (reason === 'committed_not_cancellable') {
                // Committed — inconsistent pending+committed: fail closed
                return [{
                  type: 'text',
                  text: 'Your order is being processed. If you haven\'t received confirmation, contact the business. Send *Hi* to start over.',
                }];
              } else if (reason === 'has_successful_payment') {
                // Payment won — no new payment
                return [{
                  type: 'text',
                  text: `✅ Payment received for order *${existingOrder.reference_code}*! Confirmation arriving shortly. Send *Hi* to start a new order.`,
                }];
              } else {
                // Unknown reason — fail closed
                return [{ type: 'text', text: '⚠️ Something went wrong with your previous order.\n👉 Send *Hi* to start over.' }];
              }
            }
          }
        }

        if (!d.order_id || !d.reference_code) {
          // Atomic order + items creation via RPC (idempotent by bot_session_id)
          const itemsJson = cart.map((item: any) => ({
            product_id: item.product_id,
            quantity: item.quantity,
            unit_price: item.price,
            variant_id: item.variant_id || '',
            variant_label: item.variant_label || '',
            addons: item.addons && item.addons.length > 0 ? item.addons : null,
          }));

          const { data: rpcResult, error: rpcError } = await ctx.supabase.rpc('create_order_atomic', {
            p_bot_session_id: ctx.session.id,
            p_business_id: ctx.business!.id,
            p_user_id: userId,
            p_status: total > 0 ? 'pending' : 'confirmed',
            p_delivery_address: (d.delivery_address as string) || null,
            p_delivery_phone: ctx.from.startsWith('+') ? ctx.from : `+${ctx.from}`,
            p_total_amount: total,
            p_discount_amount: discount,
            p_shipping_cost: shippingCost,
            p_promo_code_id: (d.promo_code_id as string) || null,
            p_channel: 'whatsapp',
            p_notes: d.delivery_type === 'pickup' ? 'Pickup order' : null,
            p_delivery_zone_id: (d.delivery_zone_id as string) || null,
            p_delivery_zone_name: zoneName || null,
            p_addons_total: addonsTotal || 0,
            p_volume_discount_amount: volumeDiscountTotal || 0,
            p_pickup_address: (d.pickup_address as string) || null,
            p_dropoff_address: (d.dropoff_address as string) || null,
            p_package_description: (d.package_description as string) || null,
            p_package_photo_url: (d.package_photo_url as string) || null,
            p_items: itemsJson,
            p_referral_id: (d.referral_id as string) || null,
            p_validate_products: true,
            p_expected_total: total,
            p_expected_tax_snapshot: d._tax_snapshot ?? null,
          });

          if (rpcError || !rpcResult) {
            if (isTaxTermsChanged(rpcError)) {
              d._tax_reconfirm = true; delete d._terms_accepted;
              return [{ type: 'text', text: 'Your order total or tax details changed. Please review and confirm the updated summary.' }];
            }
            return [{ type: 'text', text: '⚠️ Something went wrong on our end creating your order.\n👉 Send *Hi* to start over.' }];
          }

          // Handle semantic errors from create_order_atomic
          if (rpcResult.error) {
            if (rpcResult.error === 'promo_exhausted') {
              // Promo became exhausted during checkout — clear promo and let customer retry
              delete d.promo_code_id;
              delete d.discount_amount;
              delete d.discount_type;
              delete d.discount_value;
              delete d.promo_code;
              return [{
                type: 'buttons' as const,
                body: '😔 Sorry, that promo code was just fully redeemed by another customer. Your order total has been updated.\n\nWould you like to continue without the promo?',
                buttons: [
                  { id: 'checkout', title: 'Continue Without Promo' },
                  { id: 'cancel_order', title: getFlowCopy(ctx.copyLang, 'nav.cancel') },
                ],
              }];
            }
            if (rpcResult.error === 'promo_not_found') {
              delete d.promo_code_id;
              return [{ type: 'text', text: 'The promo code is no longer valid. Send *Hi* to start over.' }];
            }
            return [{ type: 'text', text: '⚠️ Something went wrong creating your order.\n👉 Send *Hi* to start over.' }];
          }

          order = { id: rpcResult.order_id, reference_code: rpcResult.reference_code };
          freshlyCreated = rpcResult.created === true;
          d.order_id = order.id;
          d.reference_code = order.reference_code;
        }
        d.total_amount = total;
        d.shipping_cost = shippingCost;

        // Waaiio Delivery (PR-3, WD-M1, WD-F22): the quote is tied to the order (its delivery record), and the customer
        // pays goods + delivery once. The order's total stays the goods; the delivery part is Waaiio's money, pinned on
        // the payment from the record (M609). No bank transfer, cash or pay on delivery (WD-F20).
        let payTotal = total;
        let wdLine: { name: string; price: number } | null = null;
        if (d._wd_chosen) {
          const offer = d._wd_offer as CheckoutQuote | undefined;
          const attached = offer && ctx.business && total > 0
            ? await attachCheckoutQuote(ctx.supabase, { quoteId: offer.quoteId, orderId: order.id, businessId: ctx.business.id })
            : { ok: false as const };
          if (!attached.ok || !offer) {
            d._wd_refused = true;
            return [{ type: 'text', text: WD_COPY.error }];
          }
          payTotal = Math.round(total * 100 + attached.feeMinor) / 100;
          wdLine = { name: `Waaiio Delivery (${wdKm(offer.roadTenthsKm)} km)`, price: attached.feeMinor / 100 };
          d._order_total = payTotal;
        }

        // ACC-008: Convert referral only for free orders at creation time.
        // Paid orders defer conversion to payment.completed (referral reward tied to revenue).
        if (d.referral_id && freshlyCreated && total === 0) {
          const refPhone = ctx.from.startsWith('+') ? ctx.from : `+${ctx.from}`;
          await ctx.supabase
            .from('referrals')
            .update({
              status: 'converted',
              referee_phone: refPhone,
              updated_at: new Date().toISOString(),
            })
            .eq('id', d.referral_id as string);
        }

        // Await immediate rule replies before presenting completion follow-ups.
        if (ctx.business) {
          const orderRuleCtx = {
            customer_phone: ctx.from,
            customer_name: `${d.first_name || ''} ${d.last_name || ''}`.trim() || undefined,
            business_name: ctx.business.name,
            reference_code: order.reference_code,
            reference_id: order.id,
            total_amount: total,
            item_count: cart.length,
            delivery_type: (d.delivery_type as string) || 'pickup',
          };
          const orderSendMsg = async (to: string, txt: string) => {
            await ctx.sender.sendText({ to, text: txt });
          };
          // R2 Blocker 3: Guard creation-only side effects with authoritative freshlyCreated
          if (freshlyCreated) {
            await evaluateRules(ctx.supabase, ctx.business.id, 'order_created', orderRuleCtx, orderSendMsg)
              .catch(err => logger.error('[ORDERING] order_created rule error:', err));
            triggerSequences(ctx.supabase, ctx.business.id, 'after_order', ctx.from, orderRuleCtx)
              .catch(err => logger.error('[ORDERING] after_order sequence error:', err));
          }
        }

        // Owner "new order" alert (Owner decision 2026-11-04, option A).
        // The order exists before the customer picks how to pay, so the alert is
        // owed here (guarded by freshlyCreated) but sent only once the route is known:
        //   - online only (payment link, saved card): never sent here; the owner is
        //     alerted after payment succeeds by send-confirmation.ts.
        //   - bank transfer, zero total, or still ambiguous (online + bank offered
        //     together, payment setup failed): sent below.
        // The owed marker survives a saved-card skip, so a later bank-transfer
        // offer for the same order still alerts the owner once.
        if (ctx.business && freshlyCreated) {
          d._owner_order_alert_due = order.id;
        }
        const sendOwedOwnerOrderAlert = () => {
          if (!ctx.business || d._owner_order_alert_due !== order.id) return;
          delete d._owner_order_alert_due;
          notifyOwnerNewOrder({
            supabase: ctx.supabase,
            sender: ctx.sender,
            businessId: ctx.business.id,
            businessName: ctx.business.name,
            countryCode: (ctx.business.country_code || 'NG') as CountryCode,
            referenceCode: order.reference_code,
            customerName: `${d.first_name || ''} ${d.last_name || ''}`.trim() || 'Customer',
            items: cart,
            totalAmount: total,
            deliveryAddress: (d.delivery_address as string) || undefined,
            paymentPending: total > 0,
          }).catch(err => logger.error('[ORDERING] Owner notification error:', err));
        };

        // ACC-008: Promo usage is RESERVED (not finalized) inside create_order_atomic.
        // promo_reservations row inserted atomically with order creation.
        // Finalized on payment success via finalize_promo_reservation().
        // Released on cancellation via release_promo_reservation().

        // R2 Blocker 3: Customer profile upsert only on fresh creation — not on re-entry
        if (freshlyCreated) {
          await ctx.supabase.rpc('upsert_customer_profile', {
            p_business_id: ctx.business!.id,
            p_phone: ctx.from.startsWith('+') ? ctx.from : `+${ctx.from}`,
            p_name: `${d.first_name || ''} ${d.last_name || ''}`.trim() || null,
            p_booking_amount: total > 0 ? 0 : total,
            p_is_order: true,
          });
        }

        // Platform fee is recorded AFTER payment verification (by webhook or "I've Paid" flow)
        // — NOT here before payment. See processSuccessfulPayment in process-success.ts.

        if (total > 0) {
          const cc = (ctx.business?.country_code || 'NG') as CountryCode;

          // #268: Saved-card offer — check BEFORE payment link
          // Note: No direct current_step write (ACC-008). Step stays at process_order.
          const savedCardOffer = await buildSavedCardOffer(ctx, payTotal, { transactionCategory: 'ordering', entity: { orderId: order.id } });
          if (savedCardOffer) {
            d._saved_method_id = savedCardOffer.display.id;
            d._pending_deposit = payTotal;
            d.order_id = order.id;
            d.reference_code = order.reference_code;
            return [savedCardOffer.prompt];
          }

          // Initialize payment (uses correct gateway per country: Paystack, Stripe, Square, etc.)
          const paymentResult = await initializePayment(ctx.supabase, {
            orderId: order.id,
            userId,
            amount: payTotal,
            referenceCode: order.reference_code,
            businessName: ctx.business?.name || 'Shop',
            phone: ctx.from,
            countryCode: cc,
            gatewayOverride: ctx.business?.payment_gateway || null,
            businessId: ctx.business?.id,
            inboundChannelId: ctx.session.session_data._inbound_channel_id as string | undefined,
            confirmationOrigin: 'whatsapp' as const,
            transactionCategory: 'ordering',
          });

          // A hold can commit after the initial order lookup, causing final
          // payment admission to refuse. Re-read before offering a different
          // payment route or retry instructions for this same order.
          if (!paymentResult) {
            const held = await currentDvaPaymentMessage(ctx);
            if (held) return [{type:'text', text:held.message}];
          }

          // Check if business qualifies for direct bank transfer option (never with Waaiio Delivery, WD-F20)
          const btEligibility = await checkBankTransferEligibility(ctx.supabase, {
            businessId: ctx.business!.id,
            countryCode: cc,
            subscriptionTier: ctx.business?.subscription_tier || 'free',
            amount: total,
          });
          const { platformSettings: ps } = btEligibility;
          const bankAccount = wdLine ? null : btEligibility.bankAccount;

          if (paymentResult) {
            d.payment_reference = paymentResult.reference;
            // Owner 2026-12-09: say under a Paystack link that transfer also works (English only).
            const transferNote = await paystackPayLinkTransferNote(ctx.supabase, cc, ctx.copyLang);
            const payLinkWithNote = transferNote ? `${paymentResult.url}\n${transferNote}` : paymentResult.url;

            if (bankAccount) {
              // Dual-option: online + bank transfer
              // M393: Atomic transfer + reservation extension via RPC
              const { data: transferResult } = await ctx.supabase.rpc('create_transfer_with_reservation', {
                p_order_id: order.id,
                p_business_id: ctx.business!.id,
                p_customer_phone: ctx.from,
                p_customer_name: `${d.first_name || ''} ${d.last_name || ''}`.trim(),
                p_country_code: cc,
                p_transfer_expiry_hours: ps.transfer_expiry_hours,
              });
              if (transferResult?.transfer_id) {
                d.bank_transfer_reference = transferResult.reference_code;
                d.bank_transfer_offered = true;
                d.bank_transfer_amount = total;
              }
              // If transfer creation failed, fall through to online-only
            }

            if (d.bank_transfer_offered && bankAccount) {
              // ACC-008: Transition handled by nextAfterPrompt (reads payment_reference/bank_transfer_reference)
              // Customer may still choose bank transfer: keep the creation alert.
              sendOwedOwnerOrderAlert();

              const orderSummary = getOrderConfirmationMessage({
                businessName: ctx.business?.name || 'Shop',
                items: cart,
                totalAmount: total,
                referenceCode: order.reference_code,
                deliveryAddress: d.delivery_address as string | undefined,
                shippingCost: zoneName ? undefined : (shippingCost || undefined),
                deliveryZoneName: zoneName,
                deliveryZonePrice: zoneName ? zonePrice : undefined,
                addonsTotal: addonsTotal || undefined,
                volumeDiscountAmount: volumeDiscountTotal || undefined,
                countryCode: cc,
                subscriptionTier: ctx.business?.subscription_tier,
                isWhitelabel: ctx.business?.is_whitelabel,
                lang: ctx.copyLang,
                titleKey: 'ordering.order_received', // recorded, not paid: payment has not happened yet
              });

              const paymentLines = [
                // F15: with the fees (none today) the summary's total reads "Price", and the fees and
                // total to pay sit under the online option only: a bank transfer never carries them.
                withCustomerFeePrice(orderSummary, ctx.copyLang, paymentResult.customerFee, (n) => formatCurrency(n, cc)),
                '',
                getFlowCopy(ctx.copyLang, 'ordering.pay_online_option'),
                ...customerFeeOnlineLines(ctx.copyLang, paymentResult.customerFee, (n) => formatCurrency(n, cc)),
                payLinkWithNote,
                '',
                getFlowCopy(ctx.copyLang, 'ordering.bank_transfer_option'),
                formatBankTransferBlock(bankAccount, formatCurrency(total, cc), d.bank_transfer_reference as string),
              ];

              return [
                {
                  type: 'text',
                  text: paymentLines.join('\n'),
                },
                {
                  type: 'buttons',
                  body: getFlowCopy(ctx.copyLang, 'ordering.after_paying'),
                  buttons: [
                    { id: `i_paid_ref:${d.payment_reference || ''}`, title: getFlowCopy(ctx.copyLang, 'payment.ive_paid_online') },
                    { id: 'sent_transfer', title: getFlowCopy(ctx.copyLang, 'payment.ive_sent_transfer') },
                    { id: 'go_back', title: getFlowCopy(ctx.copyLang, 'nav.cancel') },
                  ],
                },
              ];
            }

            // ACC-008: Transition handled by nextAfterPrompt (reads payment_reference/bank_transfer_reference)

            // #268: Consolidated into 1 message
            // F15: the payment fee and the total to pay go under the total when this payment carries
            // a line (none today); otherwise the summary is unchanged.
            const orderConfirmBody = withCustomerFeeLines(getOrderConfirmationMessage({
              businessName: ctx.business?.name || 'Shop',
              items: cart,
              totalAmount: payTotal,
              referenceCode: order.reference_code,
              deliveryAddress: d.delivery_address as string | undefined,
              shippingCost: zoneName || wdLine ? undefined : (shippingCost || undefined),
              deliveryZoneName: wdLine ? wdLine.name : zoneName,
              deliveryZonePrice: wdLine ? wdLine.price : (zoneName ? zonePrice : undefined),
              addonsTotal: addonsTotal || undefined,
              volumeDiscountAmount: volumeDiscountTotal || undefined,
              countryCode: cc,
              subscriptionTier: ctx.business?.subscription_tier,
              isWhitelabel: ctx.business?.is_whitelabel,
              lang: ctx.copyLang,
              titleKey: 'ordering.order_received', // recorded, not paid: payment has not happened yet
            }), ctx.copyLang, paymentResult.customerFee, (n) => formatCurrency(n, cc))
              + '\n\n' + fillFlowCopy(ctx.copyLang, 'ordering.pay_here', { paymentUrl: payLinkWithNote, autoConfirm: getFlowCopy(ctx.copyLang, 'ordering.auto_confirm') });

            return [{
              type: 'buttons',
              body: orderConfirmBody,
              buttons: [
                { id: `i_paid_ref:${d.payment_reference || ''}`, title: getFlowCopy(ctx.copyLang, 'payment.ive_paid') },
                { id: 'retry_payment', title: getFlowCopy(ctx.copyLang, 'payment.get_new_link') },
                { id: 'go_back', title: getFlowCopy(ctx.copyLang, 'nav.cancel') },
              ],
            }];
          }

          // Payment gateway failed — but bank transfer may still be available
          if (bankAccount) {
            // M393: Atomic transfer + reservation extension via RPC
            const { data: transferFallback } = await ctx.supabase.rpc('create_transfer_with_reservation', {
              p_order_id: order.id,
              p_business_id: ctx.business!.id,
              p_customer_phone: ctx.from,
              p_customer_name: `${d.first_name || ''} ${d.last_name || ''}`.trim(),
              p_country_code: cc,
              p_transfer_expiry_hours: ps.transfer_expiry_hours,
            });
            if (!transferFallback?.transfer_id) {
              // Transfer creation also failed — fall through to payment failure path
            } else {
              d.bank_transfer_reference = transferFallback.reference_code;
              d.bank_transfer_offered = true;
              d.bank_transfer_amount = total;
            }
          }

          if (d.bank_transfer_offered) {
            // ACC-008: Transition handled by nextAfterPrompt (reads payment_reference/bank_transfer_reference)
            // Bank transfer only: the owner must verify it, so alert now.
            sendOwedOwnerOrderAlert();

            const orderSummary = getOrderConfirmationMessage({
              businessName: ctx.business?.name || 'Shop',
              items: cart,
              totalAmount: total,
              referenceCode: order.reference_code,
              deliveryAddress: d.delivery_address as string | undefined,
              shippingCost: zoneName ? undefined : (shippingCost || undefined),
              deliveryZoneName: zoneName,
              deliveryZonePrice: zoneName ? zonePrice : undefined,
              addonsTotal: addonsTotal || undefined,
              volumeDiscountAmount: volumeDiscountTotal || undefined,
              countryCode: cc,
              subscriptionTier: ctx.business?.subscription_tier,
              isWhitelabel: ctx.business?.is_whitelabel,
              lang: ctx.copyLang,
              titleKey: 'ordering.order_received', // recorded, not paid: payment has not happened yet
            });

            const paymentLines = [
              orderSummary,
              '',
              getFlowCopy(ctx.copyLang, 'ordering.bank_transfer_title'),
              '',
              getFlowCopy(ctx.copyLang, 'ordering.transfer_to'),
              formatBankTransferBlock(bankAccount!, formatCurrency(total, cc), d.bank_transfer_reference as string),
            ];

            return [
              {
                type: 'text',
                text: paymentLines.join('\n'),
              },
              {
                type: 'buttons',
                body: getFlowCopy(ctx.copyLang, 'payment.tap_after_transfer'),
                buttons: [...BANK_ONLY_BUTTONS],
              },
            ];
          }

          // Payment initialization failed — don't confirm without payment
          // Route unknown: keep the creation alert.
          sendOwedOwnerOrderAlert();
          return [
            {
              type: 'buttons',
              body: getFlowCopy(ctx.copyLang, 'ordering.payment_setup_failed'),
              buttons: [
                { id: 'retry_payment', title: getFlowCopy(ctx.copyLang, 'payment.try_again') },
                { id: 'chat_with_biz', title: getFlowCopy(ctx.copyLang, 'payment.chat_business') },
                { id: 'cancel_order', title: getFlowCopy(ctx.copyLang, 'ordering.cancel_order') },
              ],
            },
          ];
        }

        // Free order: no payment to wait for, so alert the owner now.
        sendOwedOwnerOrderAlert();

        // Free order — decrement stock atomically via canonical RPC
        const { error: freeStockErr } = await ctx.supabase.rpc('apply_order_stock_once', {
          p_order_id: order.id,
        });
        if (freeStockErr) logger.error('[ORDERING] apply_order_stock_once error (free order):', freeStockErr.message);

        // Free-order promo finalization is handled atomically inside create_order_atomic
        // (same transaction as order creation — no crash gap possible).

        // Post-completion: loyalty, feedback, referral
        if (ctx.business) {
          await handlePostCompletion({
            supabase: ctx.supabase,
            businessId: ctx.business.id,
            customerPhone: ctx.from,
            customerName: `${d.first_name || ''} ${d.last_name || ''}`.trim() || null,
            serviceType: 'order',
            referenceId: order.id,
            sender: ctx.sender,
            amountPaid: total,
            serviceName: cart.map(i => i.variant_label ? `${i.name} (${i.variant_label})` : i.name).join(', '),
            referenceCode: order.reference_code,
          }).catch(err => logger.error('[ORDERING] Post-completion error:', err));
        }


        return [
          {
            type: 'text',
            _afterSend: freeStockErr ? undefined : await prepareFreeCompletion(ctx, { completionKey: `order:${order.id}`, kind: 'ordering' }),
            text: getOrderConfirmationMessage({
              countryCode: (ctx.business?.country_code || 'NG') as CountryCode,
              businessName: ctx.business?.name || 'Shop',
              items: cart,
              totalAmount: total,
              referenceCode: order.reference_code,
              deliveryAddress: d.delivery_address as string | undefined,
              shippingCost: zoneName ? undefined : (shippingCost || undefined),
              deliveryZoneName: zoneName,
              deliveryZonePrice: zoneName ? zonePrice : undefined,
              addonsTotal: addonsTotal || undefined,
              volumeDiscountAmount: volumeDiscountTotal || undefined,
              subscriptionTier: ctx.business?.subscription_tier,
              isWhitelabel: ctx.business?.is_whitelabel,
              lang: ctx.copyLang,
            }),
          },
        ];
      },
      async validate(input: string, ctx: FlowContext): Promise<ValidationResult> {
        // AT-9: with Waaiio Delivery chosen, no payment choice (cash, transfer, card, pay on delivery) is accepted here.
        if (ctx.session.session_data._wd_chosen && !WAAIIO_DELIVERY_PAYMENT_READY && input !== 'cancel_order') {
          return { valid: false, errorMessage: WD_COPY.error };
        }
        if (input === 'accept_terms') {
          return { valid: true, data: { _terms_accepted: true } };
        }
        if (input === 'cancel_terms') {
          return { valid: true, data: { _terms_cancelled: true } };
        }
        if (input === 'cancel_order') {
          return explicitOrderCancellation(ctx, 'customer_cancel', 'Order cancelled. Send *Hi* to start over.', 'cancelled');
        }
        // #268: Handle saved-card input. A previously rendered card action
        // or retry is not authorization to start another payment on a held order.
        const d = ctx.session.session_data;
        const action = input.toLowerCase().trim();
        if (action === 'retry_payment' || action === 'pay_saved' || action === 'pay_new'
          || (d._awaiting_card_pin && /^\d{4}$/.test(action))) {
          const held = await currentDvaPaymentMessage(ctx, d._saved_card_payment_id as string | undefined);
          if (held) {
            const blocked = await blockDvaRetry(ctx, held);
            return held.confirmed ? {...blocked, data: {...blocked.data, _awaiting_card_pin:false}} : blocked;
          }
        }
        if (d._saved_method_id || d._awaiting_card_pin) {
          const savedResult = await handleSavedCardInput(input, ctx, {
            amount: d._pending_deposit as number || d._order_total as number,
            reference: `${d.reference_code as string}-saved`,
            entityId: { orderId: d.order_id as string },
            transactionCategory: 'ordering',
          });
          if (savedResult) {
            if (savedResult.data?._saved_card_cancelled === true) ctx.orderCancellationTurn = 'saved_card';
            return savedResult;
          }
        }
        if (input === 'retry_payment') {
          return { valid: true, data: { _retry_payment: true } };
        }
        if (input === 'chat_with_biz') {
          return { valid: true, data: { _chat_with_biz: true } };
        }
        if (input === 'track_my_order') {
          return { valid: true, data: { _track_my_order: true } };
        }
        // ACC-008: Fail closed — do not accept unrecognized input
        return { valid: false, errorMessage: getFlowCopy(ctx.copyLang, 'ordering.select_payment_option') };
      },
      async next(ctx: FlowContext) {
        const d = ctx.session.session_data;
        if (ctx.orderCancellationTurn === 'saved_card' && d._saved_card_cancelled) {
          return explicitSavedCardCancellation(ctx);
        }
        if (d._action === 'cancelled' || d._action === 'already_confirmed' || d._action === 'payment_confirmed' && !d._saved_card_paid) {
          return null;
        }
        // Stay on step while awaiting saved-card PIN — do not complete flow
        if (d._awaiting_card_pin) return 'process_order';
        // Blocker 1: Saved-card outcomes BEFORE legacy terms loop
        if (d._saved_card_paid) {
          const paymentId = d._saved_card_payment_id as string;
          if (paymentId) {
            const { reconcilePayment } = await import('@/lib/payments/reconcile');
            const result = await reconcilePayment(ctx.supabase, paymentId, 'saved_card');
            const isComplete = result.lifecycle?.status === 'completed'
              || result.lifecycle?.status === 'already_completed'
              || result.lifecycle?.status === 'not_deliverable';
            if (!isComplete) {
              d.payment_reference = `${d.reference_code as string}-saved`;
              await ctx.sender.sendText({ to: ctx.from, text: getFlowCopy(ctx.copyLang, 'ordering.card_charged') });
              return 'await_order_payment';
            }
          }
          return null;
        }
        if (d._saved_card_indeterminate || d._saved_card_requires_auth) {
          d.payment_reference = `${d.reference_code as string}-saved`;
          return 'await_order_payment';
        }
        if (d._saved_card_cancelled) return explicitSavedCardCancellation(ctx);
        if (d._skip_saved_card && d._saved_method_id) {
          delete d._saved_method_id;
          // Retain _skip_saved_card so buildSavedCardOffer() is bypassed on re-prompt
          return 'process_order';
        }
        if (d._terms_accepted || d._terms_cancelled) {
          if (!d._terms_loop_consumed) {
            d._terms_loop_consumed = true;
            return 'process_order';
          }
        }
        if (d._retry_payment) {
          delete d._retry_payment;
          return 'process_order';
        }
        if (d._chat_with_biz) {
          // CAS-007: Verify chat capability before routing
          const chatCaps = (d.capabilities as string[]) || [];
          if (!chatCaps.includes('chat')) {
            return null; // chat not available — end flow normally
          }
          // In-memory mutation — executor's advanceToStep() will CAS-persist
          ctx.session.session_data = { ...d, active_capability: 'chat' };
          return 'chat_start';
        }
        if (d._track_my_order) {
          // In-memory mutation — executor's advanceToStep() will CAS-persist
          ctx.session.session_data.selected_order_id = d.order_id;
          return 'my_orders';
        }
        return null;
      },
    },

    // ── Await Order Payment ──
    {
      id: 'await_order_payment',
      acceptsMedia: true,
      async prompt(ctx: FlowContext): Promise<PromptMessage[]> {
        if (ctx.orderCancellationTurn) return [];
        const d = ctx.session.session_data;
        const dvaMessage = await currentDvaPaymentMessage(ctx);
        if (dvaMessage) return [{ type: 'text', text: dvaMessage.message }];
        if (d.bank_transfer_offered) {
          return [await bankTransferPaymentPrompt(d, ctx.copyLang, ctx.t)];
        }
        return [{
          type: 'buttons',
          body: "Your confirmation will arrive automatically after payment. If it doesn't, tap below:",
          buttons: [
            { id: d.payment_reference ? `i_paid_ref:${d.payment_reference}` : 'i_paid', title: getFlowCopy(ctx.copyLang, 'payment.ive_paid') },
            // A recorded late payment blocks a fresh link (no second charge).
            ...(d._late_payment_recorded ? [] : [{ id: 'retry_payment', title: getFlowCopy(ctx.copyLang, 'payment.get_new_link') }]),
            { id: 'go_back', title: getFlowCopy(ctx.copyLang, 'nav.cancel') },
          ],
        }];
      },
      async validate(input: string, ctx: FlowContext): Promise<ValidationResult> {
        const text = input.toLowerCase();
        const d = ctx.session.session_data;

        // Even an older already-rendered Get New Link button cannot create
        // a fresh payment while account-number money is in review.
        if (text === 'retry_payment') {
          const dvaMessage = await currentDvaPaymentMessage(ctx, d._saved_card_payment_id as string | undefined);
          if (dvaMessage) return blockDvaRetry(ctx, dvaMessage);
        }

        if (text === 'retry_payment' && d._late_payment_recorded) {
          return { valid: false, persistSessionDataOnFailure: true, errorMessage: getFlowCopy(ctx.copyLang, 'payment.still_verifying') };
        }
        if (text === 'retry_payment') {
          // #375: If session has a saved-card payment ID, use centralized recovery first
          const scPaymentId = d._saved_card_payment_id as string | undefined;
          if (scPaymentId) {
            const { recoverSavedCardPaymentForFlow, mapSavedCardRecoveryToValidation } = await import('@/lib/payments/bot-recovery');
            const scResult = await recoverSavedCardPaymentForFlow(ctx.supabase, scPaymentId);
            const mapped = mapSavedCardRecoveryToValidation(scResult, d);
            if (mapped) return mapped;
            // not_applicable → fall through to ordinary recovery
          }
          return { valid: true, data: { _retry_payment: true } };
        }

        if (text === 'cancel' || text === 'go_back' || text === 'cancel_order') {
          return explicitOrderCancellation(ctx, 'customer_cancel',
            `Order from *${ctx.business?.name || 'business'}* cancelled. Send *Hi* to start over.`, 'cancel');
        }

        // ── Bank transfer proof: image uploaded ──
        if (ctx.mediaType === 'image' && ctx.mediaUrl && d.bank_transfer_reference) {
          const transferRef = d.bank_transfer_reference as string;
          const expectedAmount = d.bank_transfer_amount as number;
          const cc = (ctx.business?.country_code || 'NG') as CountryCode;
          const currency = getCurrencyCode(cc);

          const ocr = await analyzeReceipt(ctx.mediaUrl, expectedAmount, transferRef, currency);
          const ocrMatches = receiptMatchesExpected(ocr, expectedAmount, transferRef);

          // #736 Finding 2: Route through atomic submit_transfer_proof RPC
          const proofResult = await submitTransferProof(ctx.supabase, {
            referenceCode: transferRef, businessId: ctx.business!.id,
            proofType: 'screenshot', proofImageUrl: ctx.mediaUrl, proofText: null,
            ocrResult: ocr.confidence > 0 ? { amount: ocr.amount, reference: ocr.reference,
              sender_name: ocr.senderName, bank_name: ocr.bankName, date: ocr.date,
              confidence: ocr.confidence, fields_match: ocrMatches } : null,
            verifiedByOcr: ocrMatches,
          });
          if (!proofResult.submitted) {
            await ctx.sender.sendText({ to: ctx.from, text: await ctx.t('⏰ This transfer has expired.\n👉 Please start a new order.') });
            return { valid: true, data: { _action: 'transfer_expired' } };
          }

          if (ctx.business) {
            const custName = `${d.first_name || ''} ${d.last_name || ''}`.trim() || 'Customer';
            const cart = (d.cart as CartItem[]) || [];
            const itemsSummary = cart.map(i => i.name).join(', ');
            notifyOwnerNewOrder({
              supabase: ctx.supabase,
              sender: ctx.sender,
              businessId: ctx.business.id,
              businessName: ctx.business.name,
              countryCode: cc,
              referenceCode: transferRef,
              customerName: custName,
              items: cart,
              totalAmount: expectedAmount,
            }).catch(err => logger.error('[ORDERING] Transfer notify error:', err));

            createNotification(ctx.supabase, {
              businessId: ctx.business.id,
              type: 'transfer_proof_received',
              channel: 'whatsapp',
              body: `Transfer proof received from ${custName} for ${formatCurrency(expectedAmount, cc)} order (${itemsSummary}). Ref: ${transferRef}. Confirm in Dashboard → Pending Transfers.`,
            }).catch(err => logger.error('[ORDERING] Transfer notification error:', err));
          }

          const ocrHint = ocrMatches ? `\n\n🤖 _Receipt details match your payment reference._` : '';
          await ctx.sender.sendText({
            to: ctx.from,
            text: await ctx.t(`✅ Payment proof received. *${ctx.business?.name || 'The business'}* will review and confirm your order shortly.\n\nRef: *${transferRef}*${ocrHint}\n\nSend *Hi* to continue.`),
          });
          return { valid: true, data: { _action: 'transfer_proof_sent' } };
        }

        // ── "I've Sent Transfer" button ──
        if (text === 'sent_transfer' || text === "i've sent transfer" || text === 'i_sent_transfer') {
          if (!d.bank_transfer_reference) {
            return { valid: false, errorMessage: getFlowCopy(ctx.copyLang, 'payment.no_bank_ref') };
          }
          return awaitTransferProof(d);
        }

        // ── Text proof after tapping "I've Sent Transfer" ──
        // #736 Finding 2: Route typed proof through atomic RPC
        if (d._awaiting_transfer_proof && text && !isIvePaidInput(text)) {
          const textProofResult = await submitTransferProof(ctx.supabase, {
            referenceCode: d.bank_transfer_reference as string, businessId: ctx.business!.id,
            proofType: 'text', proofImageUrl: null, proofText: input.trim(),
            ocrResult: null, verifiedByOcr: false,
          });
          if (!textProofResult.submitted) {
            await ctx.sender.sendText({ to: ctx.from, text: await ctx.t('⏰ This transfer has expired.\n👉 Please start a new order.') });
            return { valid: true, data: { _action: 'transfer_expired' } };
          }
          await ctx.sender.sendText({
            to: ctx.from,
            text: await ctx.t(`✅ Transfer reference received. *${ctx.business?.name || 'The business'}* will review and confirm your order shortly.\n\nRef: *${d.bank_transfer_reference}*\n\nSend *Hi* to continue.`),
          });
          return { valid: true, data: { _action: 'transfer_proof_sent' } };
        }

        const ivePaidResult = parseIvePaidInput(text);
        if (ivePaidResult.recognized) {
          const ref = ctx.session.session_data.payment_reference as string;

          // #219: If locator doesn't match active session reference, route through
          // recoverByPaymentReference — do NOT substitute the active session's reference.
          if (ivePaidResult.paymentRef && ref && ivePaidResult.paymentRef !== ref) {
            const { recoverByPaymentReference } = await import('@/lib/payments/stale-payment-recovery');
            const { data: recBiz } = await ctx.supabase.from('businesses')
              .select('country_code').eq('id', ctx.session.business_id).single();
            const cc = (recBiz?.country_code || 'NG') as CountryCode;
            const recoveryResult = await recoverByPaymentReference(
              { supabase: ctx.supabase, businessId: ctx.session.business_id!, userId: ctx.session.user_id || null, phone: ctx.from, countryCode: cc },
              ivePaidResult.paymentRef,
            );
            await ctx.sender.sendText({ to: ctx.from, text: recoveryResult.message });
            // #219: Keep active session at current step — do not end Order B because of old Order A button
            return { valid: false };
          }

          // Older transfer-only/no-link sessions can still have a DVA
          // receipt attached to their order; its authority wins before proof.
          if (!ref) {
            const dvaMessage = await currentDvaPaymentMessage(ctx);
            if (dvaMessage) return blockDvaRetry(ctx, dvaMessage);
          }

          // Transfer-only payment: nothing online to verify, so ask for the receipt.
          if (!ref && d.bank_transfer_reference) return awaitTransferProof(d);
          if (!ref) return { valid: true, data: { _action: 'cancel' } };

          // #375: If session has a saved-card payment ID, try payment-ID recovery first
          // (gateway_reference lookup fails for sc_pending_ references).
          const scPaymentId = ctx.session.session_data._saved_card_payment_id as string | undefined;
          if (scPaymentId) {
            const dvaMessage = await currentDvaPaymentMessage(ctx, scPaymentId);
            if (dvaMessage) return blockDvaRetry(ctx, dvaMessage);
            const { recoverSavedCardPaymentForFlow, mapSavedCardRecoveryToValidation } = await import('@/lib/payments/bot-recovery');
            const scResult = await recoverSavedCardPaymentForFlow(ctx.supabase, scPaymentId);
            const mapped = mapSavedCardRecoveryToValidation(scResult, ctx.session.session_data);
            if (mapped) return mapped;
            // not_applicable → fall through to ordinary recovery
          }

          // ACC-008: Find payment by gateway reference and ALWAYS converge through
          // canonical Payment Authority. No order-status bypass — reconcilePayment
          // is idempotent and will resume incomplete stages even if the order is
          // already confirmed (e.g., Stage-2 effect failure after stock application).
          const { data: paymentRow } = await ctx.supabase
            .from('payments')
            .select('id, status')
            .eq('gateway_reference', ref)
            .order('created_at', { ascending: false })
            .limit(1)
            .maybeSingle();

          if (!paymentRow) {
            const dvaMessage = await currentDvaPaymentMessage(ctx);
            if (dvaMessage) return blockDvaRetry(ctx, dvaMessage);
            return { valid: false, errorMessage: "Payment not found. Tap *Get New Link* for a fresh payment link." };
          }

          const sd = ctx.session.session_data;
          const { reconcilePayment } = await import('@/lib/payments/reconcile');
          const reconcileResult = await reconcilePayment(ctx.supabase, paymentRow.id, 'ive_paid');

          // Interpret the LIFECYCLE result, not just providerOutcome.
          // authorizeAndFinalize owns Stage 2 (business finalization) and Stage 3
          // (customer confirmation + post-completion). Ordering must NOT duplicate
          // those effects — only provide a contextual UX message.
          const lifecycle = reconcileResult.lifecycle;
          const isComplete = lifecycle?.status === 'completed' || lifecycle?.status === 'already_completed' || lifecycle?.status === 'not_deliverable';
          const isProcessing = lifecycle?.status === 'processing';

          if (reconcileResult.providerOutcome === 'verified' && isComplete) {
            // #389 B1: Stage-3 owns customer confirmation — suppress flow-level sendText
            return { valid: true, data: { _action: 'payment_confirmed' } };
          }

          if (reconcileResult.providerOutcome === 'verified' && (isProcessing || lifecycle?.status === 'retryable_failed')) {
            // Money verified by gateway but Waaiio Stage 2/3 not yet complete.
            // Keep session at await_order_payment — customer can retry "I've Paid".
            // Do NOT return payment_confirmed — executor would show post-completion menu.
            await ctx.sender.sendText({
              to: ctx.from,
              text: await ctx.t('✅ Payment received! Your order is being processed.\n\nYou\'ll get a confirmation shortly. If not, tap *I\'ve Paid* again.'),
            });
            return { valid: true, data: { _action: 'payment_processing' } };
          }

          if (lifecycle?.status === 'late_payment') {
            // Late payment part 2: the provider took the money but it was recorded as a late
            // payment or an internal review. Never say "not received" and never offer a new
            // link (a second charge); reuse the existing neutral answer (no new words).
            sd._payment_retry_blocked = true;
            sd._late_payment_recorded = true;
            // Late payment part 4 (F18): late → LW5, payment review → LW18; internal
            // review keeps today's neutral answer; a failed lookup says "try again".
            const lateAnswer = await lateIvePaidForPayment(ctx.supabase, paymentRow.id);
            if (lateAnswer) {
              return { valid: false, persistSessionDataOnFailure: true, errorMessage: lateIvePaidMessage(lateAnswer) };
            }
            return { valid: false, persistSessionDataOnFailure: true, errorMessage: getFlowCopy(ctx.copyLang, 'payment.still_verifying') };
          }

          // Card reconciliation may legitimately return not_paid even
          // though the customer transferred to their assigned account.
          const dvaMessage = await currentDvaPaymentMessage(ctx, paymentRow.id);
          if (dvaMessage) return blockDvaRetry(ctx, dvaMessage);
          if (ctx.session.session_data._late_payment_recorded) {
            return { valid: false, persistSessionDataOnFailure: true, errorMessage: getFlowCopy(ctx.copyLang, 'payment.still_verifying') };
          }
          return { valid: false, errorMessage: getFlowCopy(ctx.copyLang, 'payment.not_received') };
        }

        return { valid: false, errorMessage: "Tap *I've Paid* or *Cancel*." };
      },
      async next(ctx: FlowContext) {
        const d = ctx.session.session_data;
        if (ctx.orderCancellationTurn === 'explicit' && (d._action === 'cancel' || d._action === 'already_confirmed')) {
          delete d._retry_payment;
          return null;
        }
        if (d._retry_payment) {
          delete d._retry_payment;
          return 'process_order';
        }
        // ACC-008: payment_processing means provider verified money but Stage 2/3
        // incomplete. Keep session active at await_order_payment so customer can
        // retry "I've Paid" and resume canonical reconciliation.
        if (d._action === 'payment_processing') {
          return 'await_order_payment';
        }
        return null;
      },
    },
  ],
};
