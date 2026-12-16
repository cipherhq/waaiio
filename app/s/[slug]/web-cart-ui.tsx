'use client';

import { useState, useCallback, useMemo, useEffect } from 'react';
import { useWebCart } from '@/lib/shop/use-web-cart';
import { isProductWebCartable, isWebOrderingEligible } from '@/lib/shop/web-ordering-eligibility';
import type { WebCartItem } from '@/lib/shop/web-shop-types';
import { calculateWebCartTotal } from '@/lib/shop/web-shop-types';

// ── Types for data passed from server component ──

export interface WebProduct {
  id: string;
  name: string;
  price: number;
  imageUrl: string | null;
  hasVariants: boolean;
  variants: Array<{ id: string; label: string; price: number; stockQuantity: number | null }>;
  trackInventory: boolean;
  stockQuantity: number | null;
  addons: Array<{ id: string; name: string; price: number; isNegotiable: boolean }>;
  isCartable: boolean;
}

export interface WebShopConfig {
  businessId: string;
  slug: string;
  currency: string;
  countryCode: string;
  orderUrl: string;
  webEligible: boolean;
}

// ── Currency formatting ──

function fmt(amount: number, cc: string): string {
  const sym = cc === 'NG' ? '₦' : cc === 'GH' ? 'GH₵' : cc === 'US' ? '$' : cc === 'GB' ? '£' : cc === 'CA' ? 'C$' : '';
  return `${sym}${amount.toLocaleString()}`;
}

// ── Add to Cart Button (shown on product cards and product detail) ──

export function AddToCartButton({
  product,
  config,
  variant,
  className = '',
}: {
  product: WebProduct;
  config: WebShopConfig;
  variant?: { id: string; label: string; price: number };
  className?: string;
}) {
  const { items, addItem } = useWebCart(config.businessId);

  if (!config.webEligible || !product.isCartable) return null;

  const handleAdd = () => {
    const price = variant ? variant.price : product.price;
    const item: WebCartItem = {
      product_id: product.id,
      name: product.name,
      quantity: 1,
      price,
      image_url: product.imageUrl || undefined,
      ...(variant ? { variant_id: variant.id, variant_label: variant.label } : {}),
    };
    addItem(item);
  };

  const key = variant ? `${product.id}:${variant.id}` : product.id;
  const inCart = items.some(i => `${i.product_id}:${i.variant_id || ''}` === key || (i.product_id === product.id && !variant && !i.variant_id));

  return (
    <button
      type="button"
      onClick={handleAdd}
      className={`inline-flex min-h-[44px] items-center justify-center gap-2 rounded-full bg-purple-600 px-5 py-2.5 text-sm font-medium text-white hover:bg-purple-700 focus:outline-none focus-visible:ring-2 focus-visible:ring-purple-600 focus-visible:ring-offset-2 dark:focus-visible:ring-offset-gray-950 ${className}`}
    >
      <CartIcon />
      {inCart ? 'Added' : 'Add to cart'}
    </button>
  );
}

// ── Cart floating button (shows item count) ──

export function CartFloatingButton({ config }: { config: WebShopConfig }) {
  const { itemCount, loaded } = useWebCart(config.businessId);
  const [open, setOpen] = useState(false);

  if (!config.webEligible || !loaded || itemCount === 0) return null;

  return (
    <>
      <button
        type="button"
        onClick={() => setOpen(true)}
        className="fixed bottom-6 right-6 z-40 flex h-14 w-14 items-center justify-center rounded-full bg-purple-600 text-white shadow-lg hover:bg-purple-700 focus:outline-none focus-visible:ring-2 focus-visible:ring-purple-600 focus-visible:ring-offset-2"
        aria-label={`Cart (${itemCount} items)`}
      >
        <CartIcon className="h-6 w-6" />
        <span className="absolute -right-1 -top-1 flex h-5 w-5 items-center justify-center rounded-full bg-orange-500 text-xs font-medium text-white">
          {itemCount > 9 ? '9+' : itemCount}
        </span>
      </button>
      {open && <CartDrawer config={config} onClose={() => setOpen(false)} />}
    </>
  );
}

// ── Cart Drawer ──

function CartDrawer({ config, onClose }: { config: WebShopConfig; onClose: () => void }) {
  const { items, subtotal, updateQuantity, removeItem, clearCart } = useWebCart(config.businessId);

  useEffect(() => {
    const handleEsc = (e: KeyboardEvent) => { if (e.key === 'Escape') onClose(); };
    document.addEventListener('keydown', handleEsc);
    return () => document.removeEventListener('keydown', handleEsc);
  }, [onClose]);

  return (
    <div className="fixed inset-0 z-50 flex justify-end" role="dialog" aria-modal="true" aria-label="Shopping cart">
      <div className="absolute inset-0 bg-black/40" onClick={onClose} />
      <div className="relative flex h-full w-full max-w-md flex-col bg-white dark:bg-gray-950">
        <div className="flex items-center justify-between border-b border-gray-200 px-4 py-4 dark:border-gray-800">
          <h2 className="text-lg font-medium">Your cart</h2>
          <button type="button" onClick={onClose} className="min-h-[44px] min-w-[44px] text-gray-500 hover:text-gray-700 dark:hover:text-gray-300" aria-label="Close cart">
            <CloseIcon />
          </button>
        </div>

        {items.length === 0 ? (
          <div className="flex flex-1 items-center justify-center px-4">
            <p className="text-gray-500 dark:text-gray-400">Your cart is empty</p>
          </div>
        ) : (
          <>
            <ul className="flex-1 divide-y divide-gray-200 overflow-y-auto px-4 dark:divide-gray-800">
              {items.map(item => {
                const key = `${item.product_id}:${item.variant_id || ''}`;
                const lineTotal = item.price * item.quantity + (item.addons?.reduce((s, a) => s + a.price * (a.quantity || 1), 0) || 0);
                return (
                  <li key={key} className="flex gap-3 py-4">
                    {item.image_url && (
                      <img src={item.image_url} alt="" className="h-16 w-16 shrink-0 rounded-lg border border-gray-200 object-cover dark:border-gray-800" />
                    )}
                    <div className="flex flex-1 flex-col gap-1">
                      <div className="flex items-start justify-between gap-2">
                        <div>
                          <p className="text-[15px] font-medium leading-tight">{item.name}</p>
                          {item.variant_label && <p className="text-sm text-gray-500">{item.variant_label}</p>}
                        </div>
                        <button type="button" onClick={() => removeItem(item.product_id, item.variant_id)} className="shrink-0 p-1 text-gray-400 hover:text-red-500" aria-label={`Remove ${item.name}`}>
                          <TrashIcon />
                        </button>
                      </div>
                      {item.addons && item.addons.length > 0 && (
                        <p className="text-xs text-gray-500">+ {item.addons.map(a => a.name).join(', ')}</p>
                      )}
                      <div className="mt-1 flex items-center justify-between">
                        <div className="flex items-center gap-2">
                          <button
                            type="button"
                            onClick={() => updateQuantity(item.product_id, item.variant_id, item.quantity - 1)}
                            className="flex h-8 w-8 items-center justify-center rounded-full border border-gray-300 text-gray-600 hover:bg-gray-100 dark:border-gray-700 dark:text-gray-300 dark:hover:bg-gray-800"
                            aria-label="Decrease quantity"
                          >
                            −
                          </button>
                          <span className="min-w-[20px] text-center text-sm font-medium">{item.quantity}</span>
                          <button
                            type="button"
                            onClick={() => updateQuantity(item.product_id, item.variant_id, item.quantity + 1)}
                            className="flex h-8 w-8 items-center justify-center rounded-full border border-gray-300 text-gray-600 hover:bg-gray-100 dark:border-gray-700 dark:text-gray-300 dark:hover:bg-gray-800"
                            aria-label="Increase quantity"
                          >
                            +
                          </button>
                        </div>
                        <span className="text-[15px] font-medium">{fmt(lineTotal, config.countryCode)}</span>
                      </div>
                    </div>
                  </li>
                );
              })}
            </ul>
            <div className="border-t border-gray-200 px-4 py-4 dark:border-gray-800">
              <div className="flex items-center justify-between text-base">
                <span className="font-medium">Subtotal</span>
                <span className="text-lg font-medium">{fmt(subtotal, config.countryCode)}</span>
              </div>
              <a
                href={`/s/${config.slug}/checkout`}
                className="mt-4 flex min-h-[48px] w-full items-center justify-center rounded-full bg-purple-600 px-6 py-3 text-base font-medium text-white hover:bg-purple-700 focus:outline-none focus-visible:ring-2 focus-visible:ring-purple-600 focus-visible:ring-offset-2"
              >
                Checkout
              </a>
              <div className="mt-2 flex items-center justify-between">
                <button type="button" onClick={clearCart} className="text-sm text-gray-500 hover:text-red-500">Clear cart</button>
                <button type="button" onClick={onClose} className="text-sm text-gray-500 hover:text-gray-700 dark:hover:text-gray-300">Continue shopping</button>
              </div>
            </div>
          </>
        )}
      </div>
    </div>
  );
}

// ── Icons ──

function CartIcon({ className = 'h-5 w-5' }: { className?: string }) {
  return (
    <svg aria-hidden="true" viewBox="0 0 24 24" className={className} fill="none" stroke="currentColor" strokeWidth={1.5}>
      <path strokeLinecap="round" strokeLinejoin="round" d="M2.25 3h1.386c.51 0 .955.343 1.087.835l.383 1.437M7.5 14.25a3 3 0 00-3 3h15.75m-12.75-3h11.218c1.121 0 2.09-.773 2.342-1.868l1.615-7.014A.75.75 0 0020.19 4.5H5.256m2.244 9.75L5.256 4.5" />
      <circle cx="8.25" cy="20.25" r="1.5" />
      <circle cx="18.75" cy="20.25" r="1.5" />
    </svg>
  );
}

function CloseIcon() {
  return (
    <svg aria-hidden="true" viewBox="0 0 24 24" className="h-6 w-6" fill="none" stroke="currentColor" strokeWidth={1.5}>
      <path strokeLinecap="round" strokeLinejoin="round" d="M6 18L18 6M6 6l12 12" />
    </svg>
  );
}

function TrashIcon() {
  return (
    <svg aria-hidden="true" viewBox="0 0 20 20" className="h-4 w-4" fill="currentColor">
      <path fillRule="evenodd" d="M8.75 1A2.75 2.75 0 006 3.75v.443c-.795.077-1.584.176-2.365.298a.75.75 0 10.23 1.482l.149-.022.841 10.518A2.75 2.75 0 007.596 19h4.807a2.75 2.75 0 002.742-2.53l.841-10.52.149.023a.75.75 0 00.23-1.482A41.03 41.03 0 0014 4.193V3.75A2.75 2.75 0 0011.25 1h-2.5zM10 4c.84 0 1.673.025 2.5.075V3.75c0-.69-.56-1.25-1.25-1.25h-2.5c-.69 0-1.25.56-1.25 1.25v.325C8.327 4.025 9.16 4 10 4zM8.58 7.72a.75.75 0 00-1.5.06l.3 7.5a.75.75 0 101.5-.06l-.3-7.5zm4.34.06a.75.75 0 10-1.5-.06l-.3 7.5a.75.75 0 101.5.06l.3-7.5z" clipRule="evenodd" />
    </svg>
  );
}
