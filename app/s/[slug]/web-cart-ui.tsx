'use client';

import { useState, useEffect, useRef, useCallback, useId, useSyncExternalStore } from 'react';
import { useWebCart, mergeCartItem } from '@/lib/shop/use-web-cart';
import { checkCartStock, stockReasonText } from '@/lib/shop/cart-stock';
import { cartLineKey, type WebCartItem, type WebShopConfig } from '@/lib/shop/web-shop-types';
import type { ShopCartFacts } from '@/lib/shop/public-shop';
import { formatCurrency, type CountryCode } from '@/lib/constants';
import { initialAddonChoice, validateCartChoice, choiceLinePrice, addonCartQuantity, type AddonChoice } from '@/lib/shop/cart-choice';

export type { WebShopConfig };

/** The slim, serialisable product the cart components need (built by the server pages). */
export interface CartProduct {
  id: string;
  name: string;
  imageUrl: string | null;
  cart: ShopCartFacts;
}

function money(amount: number, config: WebShopConfig): string {
  return formatCurrency(amount, (config.countryCode || 'NG') as CountryCode);
}

/**
 * Check stock for the cart as it would be after this add (WS-C5). Returns words to show, or null
 * when the add may go ahead. A failed check (network/server) does not block: the server checks
 * stock again when the order is created.
 */
async function stockErrorForAdd(config: WebShopConfig, current: WebCartItem[], item: WebCartItem): Promise<string | null> {
  const next = mergeCartItem(current, item);
  try {
    const result = await checkCartStock(config.businessId, next.filter(i => i.product_id === item.product_id));
    const bad = result.lines.find(l => !l.ok && (l.variantId || '') === (item.variant_id || ''));
    return bad ? `${item.name}: ${stockReasonText(bad)}.` : null;
  } catch {
    return null;
  }
}

/** Polite live region so screen readers hear "added to cart". */
function useAnnouncer() {
  const [message, setMessage] = useState('');
  const announce = useCallback((m: string) => {
    setMessage('');
    setTimeout(() => setMessage(m), 10);
  }, []);
  const region = <p className="sr-only" role="status" aria-live="polite">{message}</p>;
  return { announce, region };
}

/**
 * "Added" note (Owner choice 2026-12-30, #1691). One note on the page at a time: the last
 * successful add owns it. Each add control renders its own note right after itself in the DOM, so
 * Tab from the add button reaches "Checkout" next; the note is only placed at the bottom of the
 * screen. It never hides by itself (no time limit), and the polite live region still announces.
 */
let addedNote: { owner: string; name: string } | null = null;
const addedListeners = new Set<() => void>();
function setAddedNote(next: { owner: string; name: string } | null) {
  addedNote = next;
  for (const fn of addedListeners) fn();
}
function subscribeAddedNote(cb: () => void) {
  addedListeners.add(cb);
  return () => { addedListeners.delete(cb); };
}

function AddedNote({ owner, slug, returnFocusTo }: { owner: string; slug: string; returnFocusTo: React.RefObject<HTMLElement | null> }) {
  const note = useSyncExternalStore(subscribeAddedNote, () => addedNote, () => null);
  // The note belongs to its add control: when that control goes away, so does the note.
  useEffect(() => () => { if (addedNote?.owner === owner) setAddedNote(null); }, [owner]);
  if (!note || note.owner !== owner) return null;
  const dismiss = () => {
    setAddedNote(null);
    returnFocusTo.current?.focus();
  };
  return (
    <div
      role="region"
      aria-label="Added to cart"
      onKeyDown={e => { if (e.key === 'Escape') { e.preventDefault(); dismiss(); } }}
      className="fixed inset-x-4 bottom-24 z-40 mx-auto max-w-sm rounded-[14px] border border-gray-200 bg-white p-4 text-gray-900 dark:border-gray-800 dark:bg-gray-900 dark:text-gray-100 sm:bottom-6"
    >
      <p className="text-[15px] font-medium">Added: {note.name}</p>
      <div className="mt-3 flex gap-2">
        <a href={`/s/${slug}/checkout`} className={`${PRIMARY_BTN} flex-1`}>Checkout</a>
        <button type="button" onClick={dismiss} className="inline-flex min-h-[44px] flex-1 items-center justify-center rounded-full border border-gray-300 px-5 py-2.5 text-sm font-medium text-gray-800 hover:bg-gray-100 focus:outline-none focus-visible:ring-2 focus-visible:ring-purple-600 focus-visible:ring-offset-2 dark:border-gray-700 dark:text-gray-100 dark:hover:bg-gray-800 dark:focus-visible:ring-offset-gray-900">
          Keep shopping
        </button>
      </div>
    </div>
  );
}

const PRIMARY_BTN = 'inline-flex min-h-[44px] items-center justify-center gap-2 rounded-full bg-purple-600 px-5 py-2.5 text-sm font-medium text-white hover:bg-purple-700 disabled:opacity-60 focus:outline-none focus-visible:ring-2 focus-visible:ring-purple-600 focus-visible:ring-offset-2 dark:focus-visible:ring-offset-gray-950';

// ── List page: quick add (no variants, no add-ons) or "Choose options" ──

export function ShopCardCartAction({ product, config }: { product: CartProduct; config: WebShopConfig }) {
  if (!config.webEligible || product.cart.mode === 'whatsapp') return null;
  if (product.cart.mode === 'options') {
    return (
      <a href={`/s/${config.slug}/${product.id}`} className={`${PRIMARY_BTN} bg-white !text-purple-700 border border-purple-600 hover:!bg-purple-50 dark:bg-gray-950 dark:!text-purple-300`} aria-label={`Choose options for ${product.name}`}>
        Choose options
      </a>
    );
  }
  return <QuickAddButton product={product} config={config} />;
}

export function QuickAddButton({ product, config }: { product: CartProduct; config: WebShopConfig }) {
  const { items, addItem } = useWebCart(config.businessId);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const { announce, region } = useAnnouncer();
  const owner = useId();
  const buttonRef = useRef<HTMLButtonElement>(null);

  if (!config.webEligible || product.cart.mode !== 'quick') return null;

  const min = product.cart.minOrderQty;
  const item: WebCartItem = {
    product_id: product.id,
    name: product.name,
    quantity: min,
    price: product.cart.basePrice,
    image_url: product.imageUrl || undefined,
    min_order_qty: min,
  };
  const inCart = items.some(i => cartLineKey(i) === cartLineKey(item));
  const addQty = inCart ? 1 : min;

  const handleAdd = async () => {
    const toAdd = { ...item, quantity: addQty };
    setBusy(true);
    setError('');
    const err = await stockErrorForAdd(config, items, toAdd);
    setBusy(false);
    if (err) { setError(err); return; }
    addItem(toAdd);
    announce(`${product.name} added to cart`);
    setAddedNote({ owner, name: product.name });
  };

  return (
    <div>
      <button ref={buttonRef} type="button" onClick={handleAdd} disabled={busy} aria-label={`Add ${product.name} to cart`} className={PRIMARY_BTN}>
        <CartIcon />
        {busy ? 'Checking…' : inCart ? 'Add another' : min > 1 ? `Add ${min}` : 'Add to cart'}
      </button>
      <AddedNote owner={owner} slug={config.slug} returnFocusTo={buttonRef} />
      {error && <p role="alert" className="mt-1 text-sm text-red-700 dark:text-red-400">{error}</p>}
      {region}
    </div>
  );
}

// ── Product page: variant, add-ons, quantity ──

export function ProductCartPicker({ product, config }: { product: CartProduct; config: WebShopConfig }) {
  const { items, addItem } = useWebCart(config.businessId);
  const facts = product.cart;
  const [variantId, setVariantId] = useState<string>(facts.variants.length === 1 ? facts.variants[0].id : '');
  const [addons, setAddons] = useState<AddonChoice[]>(() => initialAddonChoice(facts.addons));
  const [quantity, setQuantity] = useState(facts.minOrderQty);
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);
  const { announce, region } = useAnnouncer();
  const baseId = useId();
  const buttonRef = useRef<HTMLButtonElement>(null);

  if (!config.webEligible || facts.mode === 'whatsapp') return null;

  const variant = facts.variants.find(v => v.id === variantId);
  const line = choiceLinePrice(facts, variantId, addons, quantity);
  const setAddon = (id: string, patch: Partial<AddonChoice>) => setAddons(prev => prev.map(a => (a.id === id ? { ...a, ...patch } : a)));

  const handleAdd = async () => {
    const problem = validateCartChoice(facts, variantId, addons, quantity);
    if (problem) { setError(problem); return; }
    const chosen = addons.filter(a => a.selected);
    const item: WebCartItem = {
      product_id: product.id,
      name: product.name,
      quantity,
      price: variant ? variant.price : facts.basePrice,
      image_url: product.imageUrl || undefined,
      min_order_qty: facts.minOrderQty,
      ...(variant ? { variant_id: variant.id, variant_label: variant.label } : {}),
      ...(chosen.length > 0 ? {
        addons: chosen.map(a => {
          const def = facts.addons.find(d => d.id === a.id)!;
          return { id: a.id, name: def.name, price: def.price, quantity: addonCartQuantity(def, a) };
        }),
      } : {}),
    };
    setBusy(true);
    setError('');
    const err = await stockErrorForAdd(config, items, item);
    setBusy(false);
    if (err) { setError(err); return; }
    addItem(item);
    announce(`${product.name} added to cart`);
    setAddedNote({ owner: baseId, name: product.name });
  };

  return (
    <section className="mt-8 space-y-6" aria-label="Order online">
      {facts.variants.length > 0 && (
        <fieldset>
          <legend className="text-base font-medium">Choose an option</legend>
          <div className="mt-3 space-y-2">
            {facts.variants.map(v => (
              <label key={v.id} className="flex min-h-[48px] cursor-pointer items-center justify-between gap-3 rounded-[14px] border border-gray-200 px-4 py-3 text-[15px] dark:border-gray-800">
                <span className="flex items-center gap-3">
                  <input type="radio" name={`${baseId}-variant`} value={v.id} checked={variantId === v.id} onChange={() => setVariantId(v.id)} className="h-4 w-4 accent-purple-600" />
                  {v.label}
                </span>
                <span className="font-medium">{money(v.price, config)}</span>
              </label>
            ))}
          </div>
        </fieldset>
      )}

      {facts.addons.length > 0 && (
        <fieldset>
          <legend className="text-base font-medium">Extras</legend>
          <div className="mt-3 space-y-2">
            {facts.addons.map(def => {
              const a = addons.find(x => x.id === def.id)!;
              const qtyId = `${baseId}-addon-${def.id}`;
              return (
                <div key={def.id} className="rounded-[14px] border border-gray-200 px-4 py-3 text-[15px] dark:border-gray-800">
                  <label className="flex min-h-[32px] cursor-pointer items-center justify-between gap-3">
                    <span className="flex items-center gap-3">
                      <input type="checkbox" checked={a.selected} disabled={def.isRequired} onChange={e => setAddon(def.id, { selected: e.target.checked })} className="h-4 w-4 accent-purple-600" />
                      <span>{def.name}{def.isRequired ? ' (Required)' : ''}</span>
                    </span>
                    <span className="font-medium">
                      {money(def.price, config)}{def.priceType === 'per_unit' && def.unitLabel ? ` ${def.unitLabel}` : ''}
                    </span>
                  </label>
                  {def.priceType === 'per_unit' && a.selected && (
                    <div className="mt-2 flex flex-wrap items-center gap-2">
                      <label htmlFor={qtyId} className="text-sm text-gray-600 dark:text-gray-300">How many</label>
                      <input
                        id={qtyId}
                        type="number"
                        inputMode="numeric"
                        min={def.minQuantity}
                        max={def.maxQuantity ?? undefined}
                        value={a.quantity}
                        onChange={e => setAddon(def.id, { quantity: Math.floor(Number(e.target.value) || 0) })}
                        className="w-24 rounded-lg border border-gray-300 px-3 py-2 text-[15px] dark:border-gray-700 dark:bg-gray-900"
                      />
                      <span className="text-sm text-gray-600 dark:text-gray-300">
                        {def.maxQuantity ? `${def.minQuantity}–${def.maxQuantity}` : `At least ${def.minQuantity}`}
                      </span>
                    </div>
                  )}
                </div>
              );
            })}
          </div>
        </fieldset>
      )}

      <div className="flex items-center justify-between gap-4">
        <QuantityStepper label={product.name} value={quantity} min={facts.minOrderQty} onChange={setQuantity} />
        <span className="text-lg font-medium">{line === null ? '' : money(line, config)}</span>
      </div>
      {facts.minOrderQty > 1 && <p className="text-sm text-gray-600 dark:text-gray-300">Minimum order: {facts.minOrderQty}</p>}

      {error && <p role="alert" className="text-sm text-red-700 dark:text-red-400">{error}</p>}

      <button ref={buttonRef} type="button" onClick={handleAdd} disabled={busy} className={`${PRIMARY_BTN} w-full min-h-[48px] text-base`}>
        <CartIcon />
        {busy ? 'Checking…' : 'Add to cart'}
      </button>
      <AddedNote owner={baseId} slug={config.slug} returnFocusTo={buttonRef} />
      {region}
    </section>
  );
}

function QuantityStepper({ label, value, min, onChange }: { label: string; value: number; min: number; onChange: (n: number) => void }) {
  return (
    <div className="flex items-center gap-2" role="group" aria-label={`Quantity of ${label}`}>
      <button type="button" onClick={() => onChange(Math.max(min, value - 1))} disabled={value <= min} aria-label={`One fewer ${label}`} className={STEP_BTN}>−</button>
      <span className="min-w-[28px] text-center text-base font-medium" aria-live="polite">{value}</span>
      <button type="button" onClick={() => onChange(Math.min(9999, value + 1))} aria-label={`One more ${label}`} className={STEP_BTN}>+</button>
    </div>
  );
}

const STEP_BTN = 'flex h-11 w-11 items-center justify-center rounded-full border border-gray-300 text-lg text-gray-700 hover:bg-gray-100 disabled:opacity-50 dark:border-gray-700 dark:text-gray-200 dark:hover:bg-gray-800';

// ── Floating cart button ──

export function CartFloatingButton({ config }: { config: WebShopConfig }) {
  const { itemCount, loaded } = useWebCart(config.businessId);
  const [open, setOpen] = useState(false);
  const triggerRef = useRef<HTMLButtonElement>(null);
  const close = useCallback(() => setOpen(false), []);

  if (!config.webEligible || !loaded) return null;

  return (
    <>
      {itemCount > 0 && (
        <button
          ref={triggerRef}
          type="button"
          onClick={() => setOpen(true)}
          className="fixed bottom-6 right-6 z-40 flex h-14 w-14 items-center justify-center rounded-full bg-purple-600 text-white shadow-lg hover:bg-purple-700 focus:outline-none focus-visible:ring-2 focus-visible:ring-purple-600 focus-visible:ring-offset-2"
          aria-label={`Open cart, ${itemCount} ${itemCount === 1 ? 'item' : 'items'}`}
          aria-haspopup="dialog"
        >
          <CartIcon className="h-6 w-6" />
          <span aria-hidden="true" className="absolute -right-1 -top-1 flex h-5 w-5 items-center justify-center rounded-full bg-orange-500 text-xs font-medium text-white">
            {itemCount > 9 ? '9+' : itemCount}
          </span>
        </button>
      )}
      {open && <CartDrawer config={config} onClose={close} returnFocusTo={triggerRef} />}
    </>
  );
}

// ── Top-bar cart (Owner choice 2026-12-30, #1691) ──

/**
 * Cart icon with a count for the shop's top bar. Same count and the same cart panel as the
 * floating button; shown on the shop and product pages only (checkout has its own summary).
 */
export function CartTopBarButton({ config }: { config: WebShopConfig }) {
  const { itemCount, loaded } = useWebCart(config.businessId);
  const [open, setOpen] = useState(false);
  const triggerRef = useRef<HTMLButtonElement>(null);
  const close = useCallback(() => setOpen(false), []);

  if (!config.webEligible || !loaded) return null;

  return (
    <>
      <button
        ref={triggerRef}
        type="button"
        onClick={() => setOpen(true)}
        className="relative flex h-11 w-11 items-center justify-center rounded-full text-gray-800 hover:bg-gray-100 focus:outline-none focus-visible:ring-2 focus-visible:ring-purple-600 focus-visible:ring-offset-2 dark:text-gray-100 dark:hover:bg-gray-800 dark:focus-visible:ring-offset-gray-950"
        aria-label={`Cart, ${itemCount} ${itemCount === 1 ? 'item' : 'items'}`}
        aria-haspopup="dialog"
      >
        <CartIcon className="h-6 w-6" />
        {itemCount > 0 && (
          <span aria-hidden="true" className="absolute -right-0.5 -top-0.5 flex h-5 min-w-[20px] items-center justify-center rounded-full bg-orange-500 px-1 text-xs font-medium text-white">
            {itemCount > 9 ? '9+' : itemCount}
          </span>
        )}
      </button>
      {open && <CartDrawer config={config} onClose={close} returnFocusTo={triggerRef} />}
    </>
  );
}

// ── Cart drawer ──

const FOCUSABLE = 'a[href], button:not([disabled]), input:not([disabled]), select:not([disabled]), textarea:not([disabled]), [tabindex]:not([tabindex="-1"])';

export function CartDrawer({
  config, onClose, returnFocusTo,
}: { config: WebShopConfig; onClose: () => void; returnFocusTo?: React.RefObject<HTMLElement | null> }) {
  const { items, subtotal, setLineQuantity, removeLine, clearCart } = useWebCart(config.businessId);
  const panelRef = useRef<HTMLDivElement>(null);
  const closeRef = useRef<HTMLButtonElement>(null);
  const titleId = useId();

  // Focus moves in on open, Tab stays inside, Escape closes, focus returns to the trigger on close.
  useEffect(() => {
    const previous = (returnFocusTo?.current ?? document.activeElement) as HTMLElement | null;
    closeRef.current?.focus();
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') { e.preventDefault(); onClose(); return; }
      if (e.key !== 'Tab' || !panelRef.current) return;
      const nodes = Array.from(panelRef.current.querySelectorAll<HTMLElement>(FOCUSABLE));
      if (nodes.length === 0) return;
      const first = nodes[0];
      const last = nodes[nodes.length - 1];
      const active = document.activeElement;
      if (e.shiftKey && (active === first || !panelRef.current.contains(active))) { e.preventDefault(); last.focus(); }
      else if (!e.shiftKey && (active === last || !panelRef.current.contains(active))) { e.preventDefault(); first.focus(); }
    };
    document.addEventListener('keydown', onKey);
    return () => {
      document.removeEventListener('keydown', onKey);
      if (previous && typeof previous.focus === 'function' && document.contains(previous)) previous.focus();
    };
  }, [onClose, returnFocusTo]);

  return (
    <div className="fixed inset-0 z-50 flex justify-end" role="dialog" aria-modal="true" aria-labelledby={titleId}>
      <div className="absolute inset-0 bg-black/40" onClick={onClose} aria-hidden="true" />
      <div ref={panelRef} className="relative flex h-full w-full max-w-md flex-col bg-white dark:bg-gray-950">
        <div className="flex items-center justify-between border-b border-gray-200 px-4 py-4 dark:border-gray-800">
          <h2 id={titleId} className="text-lg font-medium">Your cart</h2>
          <button ref={closeRef} type="button" onClick={onClose} className="flex min-h-[44px] min-w-[44px] items-center justify-center text-gray-600 hover:text-gray-900 dark:text-gray-300 dark:hover:text-white" aria-label="Close cart">
            <CloseIcon />
          </button>
        </div>

        {items.length === 0 ? (
          <div className="flex flex-1 items-center justify-center px-4">
            <p className="text-gray-600 dark:text-gray-300">Your cart is empty</p>
          </div>
        ) : (
          <>
            <ul className="flex-1 divide-y divide-gray-200 overflow-y-auto px-4 dark:divide-gray-800">
              {items.map(item => {
                const key = cartLineKey(item);
                const min = Math.max(1, item.min_order_qty || 1);
                const lineTotal = item.price * item.quantity + (item.addons?.reduce((s, a) => s + a.price * (a.quantity || 1), 0) || 0);
                const atMin = item.quantity <= min;
                return (
                  <li key={key} className="flex gap-3 py-4">
                    {item.image_url && (
                      // eslint-disable-next-line @next/next/no-img-element
                      <img src={item.image_url} alt="" className="h-16 w-16 shrink-0 rounded-lg border border-gray-200 object-cover dark:border-gray-800" />
                    )}
                    <div className="flex flex-1 flex-col gap-1">
                      <div className="flex items-start justify-between gap-2">
                        <div>
                          <p className="text-[15px] font-medium leading-tight">{item.name}</p>
                          {item.variant_label && <p className="text-sm text-gray-600 dark:text-gray-300">{item.variant_label}</p>}
                        </div>
                        <button type="button" onClick={() => removeLine(key)} className="flex h-11 w-11 shrink-0 items-center justify-center text-gray-600 hover:text-red-700 dark:text-gray-300" aria-label={`Remove ${item.name} from cart`}>
                          <TrashIcon />
                        </button>
                      </div>
                      {item.addons && item.addons.length > 0 && (
                        <p className="text-sm text-gray-600 dark:text-gray-300">
                          + {item.addons.map(a => (a.quantity > 1 ? `${a.name} × ${a.quantity}` : a.name)).join(', ')}
                        </p>
                      )}
                      <div className="mt-1 flex items-center justify-between">
                        <div className="flex items-center gap-2" role="group" aria-label={`Quantity of ${item.name}`}>
                          <button type="button" onClick={() => setLineQuantity(key, item.quantity - 1)} className={STEP_BTN} aria-label={atMin ? `One fewer ${item.name} (removes it, minimum ${min})` : `One fewer ${item.name}`}>−</button>
                          <span className="min-w-[24px] text-center text-sm font-medium">{item.quantity}</span>
                          <button type="button" onClick={() => setLineQuantity(key, item.quantity + 1)} className={STEP_BTN} aria-label={`One more ${item.name}`}>+</button>
                        </div>
                        <span className="text-[15px] font-medium">{money(lineTotal, config)}</span>
                      </div>
                      {min > 1 && <p className="text-sm text-gray-600 dark:text-gray-300">Minimum {min}</p>}
                    </div>
                  </li>
                );
              })}
            </ul>
            <div className="border-t border-gray-200 px-4 py-4 dark:border-gray-800">
              <div className="flex items-center justify-between text-base">
                <span className="font-medium">Subtotal</span>
                <span className="text-lg font-medium">{money(subtotal, config)}</span>
              </div>
              <p className="mt-1 text-sm text-gray-600 dark:text-gray-300">Delivery, discounts and tax are worked out at checkout.</p>
              <a href={`/s/${config.slug}/checkout`} className={`${PRIMARY_BTN} mt-4 w-full min-h-[48px] text-base`}>Checkout</a>
              <div className="mt-2 flex items-center justify-between">
                <button type="button" onClick={clearCart} className="min-h-[44px] text-sm text-gray-600 hover:text-red-700 dark:text-gray-300">Clear cart</button>
                <button type="button" onClick={onClose} className="min-h-[44px] text-sm text-gray-600 hover:text-gray-900 dark:text-gray-300 dark:hover:text-white">Continue shopping</button>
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
