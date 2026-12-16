/**
 * Web Shop Step 2 — shared types for cart, checkout, and order pages.
 * Issue #1201 | Requirements: webshop-step2-requirements-r4.md
 */

export interface WebCartItem {
  product_id: string;
  name: string;
  quantity: number;
  price: number;
  variant_id?: string;
  variant_label?: string;
  image_url?: string | null;
  addons?: WebCartAddon[];
}

export interface WebCartAddon {
  id: string;
  name: string;
  price: number;
  quantity: number;
}

export interface WebCart {
  businessId: string;
  items: WebCartItem[];
  promoCode?: string;
  zoneId?: string;
}

export interface WebCheckoutDetails {
  firstName: string;
  lastName: string;
  phone: string;
  countryCode: string;
  email?: string;
  address?: string;
  notes?: string;
  zoneId?: string;
  promoCode?: string;
}

export interface WebOrderSummary {
  id: string;
  referenceCode: string;
  status: string;
  items: Array<{
    name: string;
    quantity: number;
    unitPrice: number;
    variantLabel?: string;
    addons?: Array<{ name: string; price: number; quantity: number }>;
  }>;
  subtotal: number;
  discount: number;
  shippingCost: number;
  total: number;
  deliveryZone?: string;
  deliveryAddress?: string;
  phoneLast4: string;
  createdAt: string;
  paidAt?: string;
  businessName: string;
  businessSlug: string;
  businessPhone?: string;
  currency: string;
  countryCode: string;
  isPickup: boolean;
}

export type WebOrderStatus =
  | 'pending'
  | 'confirmed'
  | 'processing'
  | 'shipped'
  | 'ready'
  | 'delivered'
  | 'cancelled'
  | 'paid_pending_approval';

export function getOrderStatusLabel(status: string, isPickup: boolean): string {
  switch (status) {
    case 'pending': return 'Waiting for payment';
    case 'confirmed': return 'Confirmed';
    case 'processing': return 'Preparing';
    case 'shipped': return 'Out for delivery';
    case 'ready': return isPickup ? 'Ready for pickup' : 'Ready';
    case 'delivered': return isPickup ? 'Picked up' : 'Delivered';
    case 'cancelled': return 'Cancelled';
    case 'paid_pending_approval': return 'Awaiting Approval';
    default: return status.charAt(0).toUpperCase() + status.slice(1).replace(/_/g, ' ');
  }
}

export function calculateWebCartTotal(items: WebCartItem[]): number {
  let total = 0;
  for (const item of items) {
    total += item.price * item.quantity;
    if (item.addons) {
      for (const a of item.addons) {
        total += a.price * a.quantity;
      }
    }
  }
  return total;
}
