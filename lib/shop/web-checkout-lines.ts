/**
 * Web checkout (#1201 step 2): turn the browser's cart into the order lines the database
 * will price, using ONLY database names and prices (WS-SEC5). Pure — the route loads the rows.
 * Same rules as the WhatsApp bot (WS-C1–C6): active, on sale today, minimum quantity, a size
 * when the product has sizes, every required add-on chosen, add-on quantity limits, no
 * negotiable or quote add-ons, and no price-on-request items.
 */
import { isAvailableOn, hasAvailabilityLimit, type LocalDay } from '@/lib/products/availability';

export const MAX_WEB_LINES = 50;
export const MAX_WEB_QTY = 999;
export const MAX_ADDONS_PER_LINE = 9;

export interface CartLineInput {
  product_id: string;
  quantity: number;
  unit_price: number;
  variant_id?: string | null;
  addons?: Array<{ id: string; quantity?: number }> | null;
}

export interface ProductRow {
  id: string;
  name: string;
  price: number;
  is_active: boolean;
  has_variants?: boolean | null;
  min_order_qty?: number | null;
  available_days?: number[] | null;
  available_from?: string | null;
  available_until?: string | null;
}
export interface VariantRow { id: string; product_id: string; label: string; price: number; is_active: boolean }
export interface AddonRow {
  id: string; product_id: string | null; name: string; price: number; price_type: string;
  min_quantity: number | null; max_quantity: number | null; is_required: boolean | null; is_negotiable: boolean | null;
}

export interface OrderLine {
  product_id: string;
  quantity: number;
  unit_price: number;
  variant_id: string;
  variant_label: string;
  addons: Array<{ id: string; name: string; price: number; quantity: number }> | null;
}

export type LinesResult =
  | { ok: true; lines: OrderLine[]; subtotal: number; addonsTotal: number }
  | { ok: false; code: string; error: string; productIds?: string[]; staleItems?: Array<{ product_id: string; variant_id?: string; oldPrice: number; newPrice: number }>; belowMin?: Array<{ product_id: string; quantity: number; min: number }> };

const isUuid = (v: unknown): v is string => typeof v === 'string' && /^[0-9a-f-]{36}$/i.test(v);

export function parseCartLines(raw: unknown): CartLineInput[] | null {
  if (!Array.isArray(raw) || raw.length === 0 || raw.length > MAX_WEB_LINES) return null;
  const out: CartLineInput[] = [];
  for (const r of raw as Array<Record<string, unknown>>) {
    if (!r || !isUuid(r.product_id)) return null;
    const quantity = Number(r.quantity);
    if (!Number.isInteger(quantity) || quantity < 1 || quantity > MAX_WEB_QTY) return null;
    const unitPrice = Number(r.unit_price);
    if (!Number.isFinite(unitPrice)) return null;
    if (r.variant_id != null && r.variant_id !== '' && !isUuid(r.variant_id)) return null;
    let addons: CartLineInput['addons'] = null;
    if (r.addons != null) {
      if (!Array.isArray(r.addons) || r.addons.length > MAX_ADDONS_PER_LINE) return null;
      addons = [];
      for (const a of r.addons as Array<Record<string, unknown>>) {
        if (!a || !isUuid(a.id)) return null;
        const q = a.quantity == null ? 1 : Number(a.quantity);
        if (!Number.isInteger(q) || q < 1 || q > MAX_WEB_QTY) return null;
        addons.push({ id: a.id, quantity: q });
      }
    }
    out.push({
      product_id: r.product_id,
      quantity,
      unit_price: unitPrice,
      variant_id: (r.variant_id as string) || null,
      addons,
    });
  }
  return out;
}

export function buildOrderLines(
  cart: CartLineInput[],
  rows: { products: ProductRow[]; variants: VariantRow[]; addons: AddonRow[] },
  today: LocalDay,
): LinesResult {
  const products = new Map(rows.products.map(p => [p.id, p]));
  const variants = new Map(rows.variants.map(v => [v.id, v]));
  const addonsByProduct = new Map<string, AddonRow[]>();
  for (const a of rows.addons) {
    if (!a.product_id) continue;
    addonsByProduct.set(a.product_id, [...(addonsByProduct.get(a.product_id) || []), a]);
  }

  const unavailable: string[] = [];
  const notToday: string[] = [];
  const needsWhatsApp: string[] = [];
  const needsChoice: string[] = [];
  const belowMin: Array<{ product_id: string; quantity: number; min: number }> = [];
  const stale: Array<{ product_id: string; variant_id?: string; oldPrice: number; newPrice: number }> = [];
  const lines: OrderLine[] = [];
  let subtotal = 0;
  let addonsTotal = 0;

  for (const item of cart) {
    const p = products.get(item.product_id);
    if (!p || !p.is_active) { unavailable.push(item.product_id); continue; }
    if (hasAvailabilityLimit(p) && !isAvailableOn(p, today)) { notToday.push(p.id); continue; }

    let unitPrice = Number(p.price);
    let variantLabel = '';
    if (p.has_variants) {
      const v = item.variant_id ? variants.get(item.variant_id) : undefined;
      if (!v) { needsChoice.push(p.id); continue; }
      if (!v.is_active || v.product_id !== p.id) { unavailable.push(p.id); continue; }
      unitPrice = Number(v.price);
      variantLabel = v.label;
    } else if (item.variant_id) {
      unavailable.push(p.id); continue;
    }
    // Price on request (0) is ordered on WhatsApp (WS-E4).
    if (!(unitPrice > 0)) { needsWhatsApp.push(p.id); continue; }

    const min = Math.max(1, Number(p.min_order_qty) || 1);
    if (item.quantity < min) belowMin.push({ product_id: p.id, quantity: item.quantity, min });

    if (Math.abs(unitPrice - item.unit_price) > 0.001) {
      stale.push({ product_id: p.id, variant_id: item.variant_id || undefined, oldPrice: item.unit_price, newPrice: unitPrice });
    }

    const productAddons = addonsByProduct.get(p.id) || [];
    if (productAddons.some(a => a.is_negotiable || a.price_type === 'quote')
      && (item.addons || []).some(sel => {
        const a = productAddons.find(x => x.id === sel.id);
        return !!a && (a.is_negotiable || a.price_type === 'quote');
      })) {
      needsWhatsApp.push(p.id); continue;
    }
    const chosen: NonNullable<OrderLine['addons']> = [];
    let bad = false;
    const seen = new Set<string>();
    for (const sel of item.addons || []) {
      const a = productAddons.find(x => x.id === sel.id);
      if (!a || seen.has(a.id)) { bad = true; break; }
      seen.add(a.id);
      const qty = a.price_type === 'per_unit' ? (sel.quantity || 1) : 1;
      if (a.price_type === 'per_unit') {
        if (a.min_quantity && qty < a.min_quantity) { bad = true; break; }
        if (a.max_quantity && qty > a.max_quantity) { bad = true; break; }
      }
      chosen.push({ id: a.id, name: a.name, price: Number(a.price), quantity: qty });
    }
    if (bad) { needsChoice.push(p.id); continue; }
    if (productAddons.some(a => a.is_required && !seen.has(a.id))) { needsChoice.push(p.id); continue; }

    const lineAddons = chosen.reduce((s, a) => s + a.price * a.quantity, 0);
    subtotal += unitPrice * item.quantity;
    addonsTotal += lineAddons;
    lines.push({
      product_id: p.id,
      quantity: item.quantity,
      unit_price: unitPrice,
      variant_id: item.variant_id || '',
      variant_label: variantLabel,
      addons: chosen.length ? chosen : null,
    });
  }

  if (unavailable.length) return { ok: false, code: 'ITEM_UNAVAILABLE', error: 'Some items are no longer available.', productIds: unavailable };
  if (notToday.length) return { ok: false, code: 'NOT_AVAILABLE_TODAY', error: 'Some items are not available today.', productIds: notToday };
  if (needsWhatsApp.length) return { ok: false, code: 'WHATSAPP_ONLY', error: 'Some items can only be ordered on WhatsApp.', productIds: needsWhatsApp };
  if (needsChoice.length) return { ok: false, code: 'CHOICE_REQUIRED', error: 'Some items need a size or option chosen.', productIds: needsChoice };
  if (belowMin.length) return { ok: false, code: 'BELOW_MIN_QTY', error: 'Some items do not meet the minimum order quantity.', belowMin };
  if (stale.length) return { ok: false, code: 'PRICE_CHANGED', error: 'Some prices have changed since you loaded the page. Please review your cart.', staleItems: stale };
  return { ok: true, lines, subtotal, addonsTotal };
}
