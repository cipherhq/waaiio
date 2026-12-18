import type { WebCartItem } from './web-shop-types';
import { cartLineKey } from './web-shop-types';
import type { StockLineResult } from './cart-stock-rules';

export type { StockLineResult, StockReason } from './cart-stock-rules';

export interface CartStockCheck {
  /** True when every line can be ordered as it is. */
  available: boolean;
  /** One result per cart line, keyed by cartLineKey(item). */
  lines: Array<StockLineResult & { key: string }>;
  /** The cart lines that cannot be ordered as they are. */
  unavailable: WebCartItem[];
}

/**
 * Client helper for /api/web-shop/cart/stock (#1201 step 2, WS-C5). Throws on a network or server
 * error so the caller can decide (the checkout page should not block on a failed check; the
 * server re-checks stock when the order is created).
 */
export async function checkCartStock(businessId: string, items: WebCartItem[]): Promise<CartStockCheck> {
  if (items.length === 0) return { available: true, lines: [], unavailable: [] };
  const res = await fetch('/api/web-shop/cart/stock', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      businessId,
      items: items.map(i => ({ key: cartLineKey(i), productId: i.product_id, variantId: i.variant_id, quantity: i.quantity })),
    }),
  });
  if (!res.ok) throw new Error(`stock check failed (${res.status})`);
  const data = await res.json() as { available: boolean; items: StockLineResult[] };
  const lines = (data.items || []).map((r, idx) => ({ ...r, key: r.key || cartLineKey(items[idx]) }));
  const bad = new Set(lines.filter(l => !l.ok).map(l => l.key));
  return { available: lines.every(l => l.ok), lines, unavailable: items.filter(i => bad.has(cartLineKey(i))) };
}

/** Customer words for one refused line (English only, WS-L1). */
export function stockReasonText(r: Pick<StockLineResult, 'reason' | 'availableQuantity'>): string {
  switch (r.reason) {
    case 'insufficient': return `Only ${r.availableQuantity} available`;
    case 'out_of_stock': return 'Out of stock';
    case 'not_today': return 'Not available today';
    default: return 'No longer available';
  }
}
