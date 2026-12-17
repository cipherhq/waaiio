'use client';

import { useSyncExternalStore, useCallback, useRef } from 'react';
import type { WebCartItem } from './web-shop-types';
import { calculateWebCartTotal, cartLineKey } from './web-shop-types';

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

/** Merge one add into a cart: same line (product + variant + add-on choice) adds up; otherwise a new line. */
export function mergeCartItem(prev: WebCartItem[], item: WebCartItem): WebCartItem[] {
  const min = Math.max(1, item.min_order_qty || 1);
  const key = cartLineKey(item);
  const existing = prev.findIndex(i => cartLineKey(i) === key);
  if (existing >= 0) {
    const next = [...prev];
    next[existing] = { ...next[existing], quantity: next[existing].quantity + item.quantity, min_order_qty: min };
    return next;
  }
  return [...prev, { ...item, quantity: Math.max(item.quantity, min), min_order_qty: min }];
}

/** Set one line's quantity. Below the line's minimum (or 1) removes the line instead. */
export function setCartLineQuantity(prev: WebCartItem[], key: string, quantity: number): WebCartItem[] {
  return prev.flatMap(i => {
    if (cartLineKey(i) !== key) return [i];
    const min = Math.max(1, i.min_order_qty || 1);
    return quantity < min ? [] : [{ ...i, quantity: Math.floor(quantity) }];
  });
}

export function useWebCart(businessId: string) {
  const getSnapshot = useCallback(() => getCachedSnapshot(businessId), [businessId]);
  const getServerSnapshot = useCallback(() => SERVER_SNAPSHOT, []);

  const items = useSyncExternalStore(subscribe, getSnapshot, getServerSnapshot);
  const loaded = typeof window !== 'undefined';

  const itemsRef = useRef(items);
  itemsRef.current = items;

  const addItem = useCallback((item: WebCartItem) => {
    writeCart(businessId, mergeCartItem(readCart(businessId), item));
  }, [businessId]);

  /** Change a line by its cartLineKey. Going below the minimum removes it. */
  const setLineQuantity = useCallback((key: string, quantity: number) => {
    writeCart(businessId, setCartLineQuantity(readCart(businessId), key, quantity));
  }, [businessId]);

  const removeLine = useCallback((key: string) => {
    writeCart(businessId, readCart(businessId).filter(i => cartLineKey(i) !== key));
  }, [businessId]);

  /** Older product+variant API: applies to every line of that product and variant. */
  const updateQuantity = useCallback((productId: string, variantId: string | undefined, quantity: number) => {
    let next = readCart(businessId);
    for (const i of next.filter(x => x.product_id === productId && (x.variant_id || '') === (variantId || ''))) {
      next = setCartLineQuantity(next, cartLineKey(i), quantity);
    }
    writeCart(businessId, next);
  }, [businessId]);

  const removeItem = useCallback((productId: string, variantId?: string) => {
    writeCart(businessId, readCart(businessId).filter(i => !(i.product_id === productId && (i.variant_id || '') === (variantId || ''))));
  }, [businessId]);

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
    setLineQuantity,
    removeLine,
    updateQuantity,
    removeItem,
    clearCart,
    updatePrices,
  };
}
