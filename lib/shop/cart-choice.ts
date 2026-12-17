/**
 * Web product-page choice rules (#1201 step 2, WS-C3/WS-C4), mirroring the bot's select_variant,
 * select_addons and addon quantity steps (ordering.flow.ts): a product with variants needs one;
 * required add-ons are always included; per-unit add-ons need a whole quantity within min/max;
 * fixed add-ons are quantity 1; the item quantity is at least the product minimum.
 * Display only: checkout re-prices variants and add-ons from the database.
 */
import type { ShopCartAddon, ShopCartFacts } from './public-shop';

export interface AddonChoice {
  id: string;
  selected: boolean;
  quantity: number;
}

export function initialAddonChoice(addons: ShopCartAddon[]): AddonChoice[] {
  return addons.map(a => ({ id: a.id, selected: a.isRequired, quantity: a.priceType === 'per_unit' ? a.minQuantity : 1 }));
}

/** Returns customer words for the first problem, or null when the choice can go in the cart. */
export function validateCartChoice(
  facts: ShopCartFacts,
  variantId: string,
  addons: AddonChoice[],
  quantity: number,
): string | null {
  if (facts.mode === 'whatsapp') return 'This item can only be ordered on WhatsApp.';
  if (facts.variants.length > 0 && !facts.variants.some(v => v.id === variantId)) return 'Please choose an option.';
  if (facts.variants.length === 0 && variantId) return 'Please choose an option.';
  for (const def of facts.addons) {
    const a = addons.find(x => x.id === def.id);
    if (def.isRequired && !a?.selected) return `${def.name} is required.`;
    if (a?.selected && def.priceType === 'per_unit') {
      if (!Number.isInteger(a.quantity) || a.quantity < def.minQuantity) {
        return `${def.name}: choose at least ${def.minQuantity}.`;
      }
      if (def.maxQuantity !== null && a.quantity > def.maxQuantity) {
        return `${def.name}: choose no more than ${def.maxQuantity}.`;
      }
    }
  }
  if (addons.some(a => a.selected && !facts.addons.some(d => d.id === a.id))) return 'That extra is no longer available.';
  if (!Number.isInteger(quantity) || quantity < facts.minOrderQty) return `The minimum order is ${facts.minOrderQty}.`;
  return null;
}

/** Running total for the choice (item × quantity + chosen add-ons), or null when no variant is picked yet. */
export function choiceLinePrice(facts: ShopCartFacts, variantId: string, addons: AddonChoice[], quantity: number): number | null {
  const unit = facts.variants.length > 0 ? facts.variants.find(v => v.id === variantId)?.price : facts.basePrice;
  if (unit === undefined) return null;
  let total = unit * quantity;
  for (const a of addons) {
    if (!a.selected) continue;
    const def = facts.addons.find(d => d.id === a.id);
    if (!def) continue;
    total += def.price * (def.priceType === 'per_unit' ? Math.max(0, a.quantity) : 1);
  }
  return total;
}

/** The add-on quantity that goes in the cart line for one chosen add-on. */
export function addonCartQuantity(def: ShopCartAddon, choice: AddonChoice): number {
  return def.priceType === 'per_unit' ? choice.quantity : 1;
}
