'use client';

import { useState, useCallback, useEffect } from 'react';
import type { WebCartItem } from './web-shop-types';
import { calculateWebCartTotal } from './web-shop-types';

const CART_KEY_PREFIX = 'waaiio_cart_';

function getCartKey(businessId: string): string {
  return `${CART_KEY_PREFIX}${businessId}`;
}

function loadCart(businessId: string): WebCartItem[] {
  if (typeof window === 'undefined') return [];
  try {
    const raw = localStorage.getItem(getCartKey(businessId));
    if (!raw) return [];
    const parsed = JSON.parse(raw);
    if (!Array.isArray(parsed)) return [];
    return parsed;
  } catch {
    return [];
  }
}

function saveCart(businessId: string, items: WebCartItem[]): void {
  if (typeof window === 'undefined') return;
  try {
    if (items.length === 0) {
      localStorage.removeItem(getCartKey(businessId));
    } else {
      localStorage.setItem(getCartKey(businessId), JSON.stringify(items));
    }
  } catch {
    // localStorage full or unavailable — cart works in memory only
  }
}

export function useWebCart(businessId: string) {
  const [items, setItems] = useState<WebCartItem[]>([]);
  const [loaded, setLoaded] = useState(false);

  useEffect(() => {
    setItems(loadCart(businessId));
    setLoaded(true);
  }, [businessId]);

  const persist = useCallback((next: WebCartItem[]) => {
    setItems(next);
    saveCart(businessId, next);
  }, [businessId]);

  const addItem = useCallback((item: WebCartItem) => {
    setItems(prev => {
      const key = `${item.product_id}:${item.variant_id || ''}`;
      const existing = prev.findIndex(
        i => `${i.product_id}:${i.variant_id || ''}` === key
      );
      let next: WebCartItem[];
      if (existing >= 0) {
        next = [...prev];
        next[existing] = {
          ...next[existing],
          quantity: next[existing].quantity + item.quantity,
          addons: item.addons || next[existing].addons,
        };
      } else {
        next = [...prev, item];
      }
      saveCart(businessId, next);
      return next;
    });
  }, [businessId]);

  const updateQuantity = useCallback((productId: string, variantId: string | undefined, quantity: number) => {
    setItems(prev => {
      const key = `${productId}:${variantId || ''}`;
      let next: WebCartItem[];
      if (quantity <= 0) {
        next = prev.filter(i => `${i.product_id}:${i.variant_id || ''}` !== key);
      } else {
        next = prev.map(i =>
          `${i.product_id}:${i.variant_id || ''}` === key
            ? { ...i, quantity }
            : i
        );
      }
      saveCart(businessId, next);
      return next;
    });
  }, [businessId]);

  const removeItem = useCallback((productId: string, variantId?: string) => {
    updateQuantity(productId, variantId, 0);
  }, [updateQuantity]);

  const clearCart = useCallback(() => {
    persist([]);
  }, [persist]);

  const itemCount = items.reduce((sum, i) => sum + i.quantity, 0);
  const subtotal = calculateWebCartTotal(items);

  return {
    items,
    loaded,
    itemCount,
    subtotal,
    addItem,
    updateQuantity,
    removeItem,
    clearCart,
  };
}
