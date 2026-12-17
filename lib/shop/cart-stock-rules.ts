/**
 * Web cart stock rules (#1201 step 2, WS-C5). Pure, shared by /api/web-shop/cart/stock and its tests.
 * Same rules as the bot: product active and not deleted, on sale today, stock checked on the
 * product (no variants) or on the variant; lines for the same product/variant are added up.
 */

export interface StockLineInput {
  key?: string;
  productId: string;
  variantId?: string;
  quantity: number;
}

export type StockReason = 'not_found' | 'unavailable' | 'not_today' | 'out_of_stock' | 'insufficient' | 'variant_required';

export interface StockLineResult {
  key?: string;
  productId: string;
  variantId?: string;
  ok: boolean;
  reason?: StockReason;
  /** Only when reason is 'insufficient': how many can still be ordered (the bot says the same). */
  availableQuantity?: number;
}

export interface StockProductRow {
  id: string;
  has_variants: boolean;
  track_inventory: boolean;
  stock_quantity: number | null;
  is_active: boolean;
  deleted_at: string | null;
  available_days: number[] | null;
  available_from: string | null;
  available_until: string | null;
}

export interface StockVariantRow {
  id: string;
  product_id: string;
  stock_quantity: number | null;
  is_active: boolean;
}

export function checkCartLines(
  lines: StockLineInput[],
  products: StockProductRow[],
  variants: StockVariantRow[],
  onSaleToday: (p: StockProductRow) => boolean,
): StockLineResult[] {
  const productMap = new Map(products.map(p => [p.id, p]));
  const variantMap = new Map(variants.map(v => [v.id, v]));
  const wanted = new Map<string, number>();
  for (const l of lines) {
    const k = `${l.productId}:${l.variantId || ''}`;
    wanted.set(k, (wanted.get(k) || 0) + l.quantity);
  }

  return lines.map(l => {
    const base = { key: l.key, productId: l.productId, variantId: l.variantId };
    const p = productMap.get(l.productId);
    if (!p) return { ...base, ok: false, reason: 'not_found' as const };
    if (!p.is_active || p.deleted_at) return { ...base, ok: false, reason: 'unavailable' as const };
    if (!onSaleToday(p)) return { ...base, ok: false, reason: 'not_today' as const };

    const total = wanted.get(`${l.productId}:${l.variantId || ''}`) || l.quantity;
    let stock: number | null;
    if (p.has_variants) {
      if (!l.variantId) return { ...base, ok: false, reason: 'variant_required' as const };
      const v = variantMap.get(l.variantId);
      if (!v || v.product_id !== p.id) return { ...base, ok: false, reason: 'not_found' as const };
      if (!v.is_active) return { ...base, ok: false, reason: 'unavailable' as const };
      stock = v.stock_quantity;
    } else {
      if (l.variantId) return { ...base, ok: false, reason: 'not_found' as const };
      if (!p.track_inventory) return { ...base, ok: true };
      // Bot parity (isProductAvailable): a tracked product with no stock count is not on sale.
      stock = p.stock_quantity ?? 0;
    }
    if (stock === null) return { ...base, ok: true };
    if (stock <= 0) return { ...base, ok: false, reason: 'out_of_stock' as const };
    if (stock < total) return { ...base, ok: false, reason: 'insufficient' as const, availableQuantity: stock };
    return { ...base, ok: true };
  });
}
