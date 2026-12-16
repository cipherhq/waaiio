'use client';

import { useSyncExternalStore, useCallback, useRef } from 'react';
import type { WebCartItem } from './web-shop-types';
import { calculateWebCartTotal } from './web-shop-types';

const CART_KEY_PREFIX = 'waaiio_cart_';

function getCartKey(businessId: string): string {
  return `${CART_KEY_PREFIX}${businessId}`;
}

function readCart(businessId: string): WebCartItem[] {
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

function writeCart(businessId: string, items: WebCartItem[]): void {
  if (typeof window === 'undefined') return;
  try {
    const key = getCartKey(businessId);
    if (items.length === 0) {
      localStorage.removeItem(key);
    } else {
      localStorage.setItem(key, JSON.stringify(items));
    }
    window.dispatchEvent(new StorageEvent('storage', { key }));
  } catch {
    // localStorage full or unavailable
  }
}

type Listener = () => void;
const listeners = new Set<Listener>();

if (typeof window !== 'undefined') {
  window.addEventListener('storage', () => {
    for (const fn of listeners) fn();
  });
}

function subscribe(cb: Listener): () => void {
  listeners.add(cb);
  return () => listeners.delete(cb);
}

const SERVER_SNAPSHOT: WebCartItem[] = [];

export function useWebCart(businessId: string) {
  const getSnapshot = useCallback(() => readCart(businessId), [businessId]);
  const getServerSnapshot = useCallback(() => SERVER_SNAPSHOT, []);

  const items = useSyncExternalStore(subscribe, getSnapshot, getServerSnapshot);
  const loaded = typeof window !== 'undefined';

  const itemsRef = useRef(items);
  itemsRef.current = items;

  const addItem = useCallback((item: WebCartItem) => {
    const prev = readCart(businessId);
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
    writeCart(businessId, next);
  }, [businessId]);

  const updateQuantity = useCallback((productId: string, variantId: string | undefined, quantity: number) => {
    const prev = readCart(businessId);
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
    writeCart(businessId, next);
  }, [businessId]);

  const removeItem = useCallback((productId: string, variantId?: string) => {
    updateQuantity(productId, variantId, 0);
  }, [updateQuantity]);

  const clearCart = useCallback(() => {
    writeCart(businessId, []);
  }, [businessId]);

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
