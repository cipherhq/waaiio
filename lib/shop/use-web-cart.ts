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

// Cached snapshots per business — preserved by identity until storage changes
const snapshotCache = new Map<string, { raw: string | null; items: WebCartItem[] }>();

function getCachedSnapshot(businessId: string): WebCartItem[] {
  if (typeof window === 'undefined') return SERVER_SNAPSHOT;
  const key = getCartKey(businessId);
  const raw = localStorage.getItem(key);
  const cached = snapshotCache.get(businessId);
  if (cached && cached.raw === raw) return cached.items;
  const items = readCart(businessId);
  snapshotCache.set(businessId, { raw, items });
  return items;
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
    // Invalidate cache before notifying so listeners see the new snapshot
    snapshotCache.delete(businessId);
    window.dispatchEvent(new StorageEvent('storage', { key }));
  } catch {
    // localStorage full or unavailable
  }
}

type Listener = () => void;
const listeners = new Set<Listener>();

if (typeof window !== 'undefined') {
  window.addEventListener('storage', () => {
    // Invalidate all caches on any storage event (may come from another tab)
    snapshotCache.clear();
    for (const fn of listeners) fn();
  });
}

function subscribe(cb: Listener): () => void {
  listeners.add(cb);
  return () => listeners.delete(cb);
}

const SERVER_SNAPSHOT: WebCartItem[] = [];

export function useWebCart(businessId: string) {
  const getSnapshot = useCallback(() => getCachedSnapshot(businessId), [businessId]);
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

  const updatePrices = useCallback((staleItems: Array<{ product_id: string; variant_id?: string; newPrice: number }>) => {
    const prev = readCart(businessId);
    const next = prev.map(item => {
      const match = staleItems.find(s =>
        s.product_id === item.product_id &&
        (s.variant_id || '') === (item.variant_id || '')
      );
      return match ? { ...item, price: match.newPrice } : item;
    });
    writeCart(businessId, next);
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
    updatePrices,
  };
}
