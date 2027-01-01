'use client';

import { useCallback, useEffect, useState } from 'react';
import { useParams, useRouter } from 'next/navigation';
import type { WebCartItem, WebOrderSummary } from '@/lib/shop/web-shop-types';
import { getOrderStatusLabel } from '@/lib/shop/web-shop-types';
import type { ManagedReceipt, ManagedStatus } from '@/lib/shop/web-bank-service';
import { ManagedPayment, ReceiptRecovery } from './managed-payment';
import { useWebCart } from '@/lib/shop/use-web-cart';

/** What GET /api/web-shop/order/[id] returns on top of the shared summary. */
interface OrderView extends Omit<WebOrderSummary, 'businessPhone'> {
  chatUrl: string | null;
  refunded: boolean;
  partlyRefunded?: boolean;
  receiptAvailable: boolean;
  canCancel: boolean;
  payUrl?: string;
  managedPayment?: ManagedStatus;
  bankInstructions?: ManagedReceipt;
  late?: { state: 'late' | 'payment_review' | 'settled'; heading: string; body: string };
  /** White-label shops never show "Powered by Waaiio" (Owner 2027-01-01). */
  whitelabel?: boolean;
}

interface Refill { businessId: string; slug: string; webEligible: boolean; items: WebCartItem[]; unavailable: string[] }

function fmt(amount: number, currency: string): string {
  try {
    return new Intl.NumberFormat('en', { style: 'currency', currency, minimumFractionDigits: 0, maximumFractionDigits: 2 }).format(amount);
  } catch {
    return `${currency} ${amount.toLocaleString()}`;
  }
}

function StatusBadge({ status, isPickup }: { status: string; isPickup: boolean }) {
  const label = getOrderStatusLabel(status, isPickup);
  const color = status === 'cancelled' ? 'bg-red-100 text-red-800 dark:bg-red-900/30 dark:text-red-300'
    : status === 'pending' ? 'bg-yellow-100 text-yellow-800 dark:bg-yellow-900/30 dark:text-yellow-300'
    : 'bg-green-100 text-green-800 dark:bg-green-900/30 dark:text-green-300';
  return <span className={`inline-block rounded-full px-3 py-1 text-xs font-medium ${color}`}>{label}</span>;
}

function WhatsAppIcon() {
  return (
    <svg viewBox="0 0 24 24" className="h-5 w-5 fill-current" aria-hidden="true" focusable="false"><path d="M17.472 14.382c-.297-.149-1.758-.867-2.03-.967-.273-.099-.471-.148-.67.15-.197.297-.767.966-.94 1.164-.173.199-.347.223-.644.075-.297-.15-1.255-.463-2.39-1.475-.883-.788-1.48-1.761-1.653-2.059-.173-.297-.018-.458.13-.606.134-.133.298-.347.446-.52.149-.174.198-.298.298-.497.099-.198.05-.371-.025-.52-.075-.149-.669-1.612-.916-2.207-.242-.579-.487-.5-.669-.51-.173-.008-.371-.01-.57-.01-.198 0-.52.074-.792.372-.272.297-1.04 1.016-1.04 2.479 0 1.462 1.065 2.875 1.213 3.074.149.198 2.096 3.2 5.077 4.487.709.306 1.262.489 1.694.625.712.227 1.36.195 1.871.118.571-.085 1.758-.719 2.006-1.413.248-.694.248-1.289.173-1.413-.074-.124-.272-.198-.57-.347z"/><path d="M12 0C5.373 0 0 5.373 0 12c0 2.111.546 4.1 1.502 5.834L.057 23.609l5.918-1.413A11.95 11.95 0 0012 24c6.627 0 12-5.373 12-12S18.627 0 12 0zm0 21.818c-1.955 0-3.822-.525-5.455-1.521l-.392-.232-3.512.838.882-3.407-.254-.404A9.785 9.785 0 012.182 12c0-5.413 4.405-9.818 9.818-9.818S21.818 6.587 21.818 12 17.413 21.818 12 21.818z"/></svg>
  );
}

/** "Order again": writes the server-built refill list into the shop's cart, then opens the shop. */
function OrderAgain({ refill }: { refill: Refill }) {
  const router = useRouter();
  const { addItem, clearCart } = useWebCart(refill.businessId);
  const [done, setDone] = useState(false);

  useEffect(() => {
    if (done) return;
    clearCart();
    for (const item of refill.items) addItem(item);
    setDone(true);
    if (refill.unavailable.length === 0) router.push(`/s/${refill.slug}`);
  }, [done, refill, addItem, clearCart, router]);

  if (refill.unavailable.length === 0) return null;
  return (
    <div className="mt-4 rounded-xl border border-gray-200 bg-white p-4 text-sm dark:border-gray-800 dark:bg-gray-900">
      <ul className="space-y-1 text-gray-700 dark:text-gray-300">
        {refill.unavailable.map((name, i) => <li key={i}>{name} is no longer available.</li>)}
      </ul>
      {refill.items.length > 0 && (
        <a href={`/s/${refill.slug}`} className="mt-3 inline-block font-medium text-purple-700 underline dark:text-purple-300">
          See our products →
        </a>
      )}
    </div>
  );
}

export default function WebOrderPage() {
  const { id } = useParams<{ id: string }>();
  const [order, setOrder] = useState<OrderView | null>(null);
  const [error, setError] = useState(false);
  const [loading, setLoading] = useState(true);
  const [busy, setBusy] = useState(false);
  const [notice, setNotice] = useState('');
  const [refill, setRefill] = useState<Refill | null>(null);

  const load = useCallback(async () => {
    if (!id) return;
    try {
      const r = await fetch(`/api/web-shop/order/${id}`, { cache: 'no-store' });
      if (!r.ok) throw new Error('not found');
      setOrder(await r.json());
      setError(false);
    } catch {
      setError(true);
    } finally {
      setLoading(false);
    }
  }, [id]);

  useEffect(() => { load(); }, [load]);

  const cancel = async () => {
    setBusy(true);
    setNotice('');
    try {
      const r = await fetch(`/api/web-shop/order/${id}/cancel`, { method: 'POST' });
      const body = await r.json().catch(() => ({})) as { cancelled?: boolean; reason?: string };
      if (!body.cancelled && body.reason !== 'payment_found' && body.reason !== 'not_pending') {
        setNotice('Please try again in a moment.');
      }
      await load();
    } finally {
      setBusy(false);
    }
  };

  const orderAgain = async () => {
    setBusy(true);
    setNotice('');
    try {
      const r = await fetch(`/api/web-shop/order/${id}/reorder`, { cache: 'no-store' });
      const body = await r.json() as Refill;
      if (!r.ok || !body.webEligible) {
        window.location.href = body.slug ? `/s/${body.slug}` : '/';
        return;
      }
      setRefill(body);
    } catch {
      setNotice('Please try again in a moment.');
    } finally {
      setBusy(false);
    }
  };

  if (loading) return (
    <div className="flex min-h-screen items-center justify-center bg-white dark:bg-gray-950">
      <div role="status" aria-label="Loading your order" className="h-8 w-8 animate-spin rounded-full border-2 border-gray-300 border-t-purple-600" />
    </div>
  );

  if (error || !order) return (
    <div className="flex min-h-screen flex-col items-center justify-center bg-white px-4 dark:bg-gray-950">
      <h1 className="text-xl font-semibold text-gray-900 dark:text-white">Order not found</h1>
      <p className="mt-2 text-sm text-gray-600 dark:text-gray-300">This order may be unavailable.</p>
      <ReceiptRecovery id={id} onVerified={load} />
    </div>
  );

  const heading = order.late ? order.late.heading
    : order.paidAt ? 'Order Confirmed' : order.status === 'cancelled' ? 'Order Cancelled' : 'Order Placed';

  return (
    <div className="min-h-screen bg-gray-50 dark:bg-gray-950">
      <main className="mx-auto max-w-lg px-4 py-8">
        {/* Header. Status changes after Cancel or a refresh are announced politely. */}
        <div className="mb-6 text-center" aria-live="polite">
          <h1 className="text-2xl font-bold text-gray-900 dark:text-white">{heading}</h1>
          <p className="mt-1 text-sm text-gray-600 dark:text-gray-300">
            {order.businessName} &middot; #{order.referenceCode}
          </p>
          <div className="mt-3 flex items-center justify-center gap-2">
            <StatusBadge status={order.status} isPickup={order.isPickup} />
            {order.refunded && (
              <span className="inline-block rounded-full bg-blue-100 px-3 py-1 text-xs font-medium text-blue-800 dark:bg-blue-900/30 dark:text-blue-300">Refunded</span>
            )}
            {order.partlyRefunded && !order.refunded && (
              <span className="inline-block rounded-full bg-blue-100 px-3 py-1 text-xs font-medium text-blue-800 dark:bg-blue-900/30 dark:text-blue-300">Partly refunded</span>
            )}
          </div>
          {notice && <p className="mt-3 text-sm text-gray-700 dark:text-gray-300">{notice}</p>}
        </div>

        {/* WS-R3: late / under review / settled, in the approved return-page words. */}
        {order.late && (
          <div className="mb-4 rounded-xl border border-yellow-300 bg-yellow-50 p-4 text-sm text-gray-800 dark:border-yellow-800 dark:bg-yellow-900/20 dark:text-gray-200">
            <p className="whitespace-pre-line">{order.late.body}</p>
          </div>
        )}

        {/* Items */}
        <section className="rounded-xl border border-gray-200 bg-white p-4 dark:border-gray-800 dark:bg-gray-900" aria-labelledby="items-heading">
          <h2 id="items-heading" className="mb-3 text-sm font-semibold text-gray-900 dark:text-white">Items</h2>
          <ul className="divide-y divide-gray-100 dark:divide-gray-800">
            {order.items.map((item, i) => (
              <li key={i} className="flex items-start justify-between py-3 first:pt-0 last:pb-0">
                <div className="min-w-0 flex-1">
                  <p className="text-sm font-medium text-gray-900 dark:text-white">{item.name}</p>
                  {item.variantLabel && <p className="text-xs text-gray-600 dark:text-gray-300">{item.variantLabel}</p>}
                  {item.addons?.map((a, j) => (
                    <p key={j} className="text-xs text-gray-600 dark:text-gray-300">+ {a.name} {a.quantity > 1 ? `x${a.quantity}` : ''}</p>
                  ))}
                  <p className="text-xs text-gray-600 dark:text-gray-300">Qty: {item.quantity}</p>
                </div>
                <p className="ml-4 text-sm font-medium text-gray-900 dark:text-white">
                  {fmt(item.unitPrice * item.quantity, order.currency)}
                </p>
              </li>
            ))}
          </ul>
        </section>

        {/* Totals */}
        <div className="mt-4 rounded-xl border border-gray-200 bg-white p-4 dark:border-gray-800 dark:bg-gray-900">
          <dl className="space-y-2 text-sm">
            <div className="flex justify-between text-gray-700 dark:text-gray-300">
              <dt>Subtotal</dt><dd>{fmt(order.subtotal, order.currency)}</dd>
            </div>
            {order.discount > 0 && (
              <div className="flex justify-between text-green-700 dark:text-green-400">
                <dt>Discount</dt><dd>-{fmt(order.discount, order.currency)}</dd>
              </div>
            )}
            {order.shippingCost > 0 && (
              <div className="flex justify-between text-gray-700 dark:text-gray-300">
                <dt>{order.isPickup ? 'Pickup' : 'Delivery'}</dt><dd>{fmt(order.shippingCost, order.currency)}</dd>
              </div>
            )}
            <div className="flex justify-between border-t border-gray-100 pt-2 text-base font-semibold text-gray-900 dark:border-gray-800 dark:text-white">
              <dt>Total</dt><dd>{fmt(order.total, order.currency)}</dd>
            </div>
          </dl>
        </div>

        {/* Delivery info (masked: WS-OP2) */}
        {(order.deliveryZone || order.deliveryAddress) && (
          <section className="mt-4 rounded-xl border border-gray-200 bg-white p-4 dark:border-gray-800 dark:bg-gray-900" aria-labelledby="delivery-heading">
            <h2 id="delivery-heading" className="mb-2 text-sm font-semibold text-gray-900 dark:text-white">
              {order.isPickup ? 'Pickup' : 'Delivery'}
            </h2>
            {order.deliveryZone && <p className="text-sm text-gray-700 dark:text-gray-300">{order.deliveryZone}</p>}
            {order.deliveryAddress && <p className="text-sm text-gray-700 dark:text-gray-300">{order.deliveryAddress}</p>}
            {order.phoneLast4 && <p className="text-sm text-gray-600 dark:text-gray-300">Phone: ****{order.phoneLast4}</p>}
          </section>
        )}

        {/* Actions */}
        <div className="mt-6 space-y-3">
          {order.managedPayment && <ManagedPayment key={order.managedPayment.revision} id={id} status={order.managedPayment} receipt={order.bankInstructions} onChange={load} />}
          {!order.managedPayment && order.canCancel && order.payUrl && (
            <a href={order.payUrl} className="flex w-full items-center justify-center rounded-full bg-purple-600 px-6 py-3 text-sm font-medium text-white transition hover:bg-purple-700">
              Pay now
            </a>
          )}
          {!order.managedPayment && order.canCancel && (
            <button
              type="button"
              onClick={cancel}
              disabled={busy}
              aria-busy={busy}
              className="flex w-full items-center justify-center rounded-full border border-gray-300 px-6 py-3 text-sm font-medium text-gray-800 transition hover:bg-gray-50 disabled:opacity-60 dark:border-gray-700 dark:text-gray-200 dark:hover:bg-gray-800"
            >
              Cancel order
            </button>
          )}

          {order.receiptAvailable && (
            <a
              href={`/api/web-shop/order/${order.id}/receipt`}
              className="flex w-full items-center justify-center rounded-full border border-gray-300 px-6 py-3 text-sm font-medium text-gray-800 transition hover:bg-gray-50 dark:border-gray-700 dark:text-gray-200 dark:hover:bg-gray-800"
            >
              Download receipt
            </a>
          )}

          {order.chatUrl && (
            <a
              href={order.chatUrl}
              target="_blank"
              rel="noopener noreferrer"
              className="flex w-full items-center justify-center gap-2 rounded-full bg-[#25D366] px-6 py-3 text-sm font-medium text-gray-900 transition hover:bg-[#20bd5a]"
            >
              <WhatsAppIcon />
              Chat with {order.businessName}
            </a>
          )}

          {order.businessSlug && !order.canCancel && (
            <button
              type="button"
              onClick={orderAgain}
              disabled={busy}
              aria-busy={busy}
              className="flex w-full items-center justify-center rounded-full border border-gray-300 px-6 py-3 text-sm font-medium text-gray-800 transition hover:bg-gray-50 disabled:opacity-60 dark:border-gray-700 dark:text-gray-200 dark:hover:bg-gray-800"
            >
              Order again
            </button>
          )}
        </div>

        {refill && <OrderAgain refill={refill} />}

        {/* Footer */}
        <p className="mt-8 text-center text-xs text-gray-600 dark:text-gray-300">
          {order.paidAt && `Paid ${new Date(order.paidAt).toLocaleDateString('en', { day: 'numeric', month: 'short', year: 'numeric' })} · `}
          Placed {new Date(order.createdAt).toLocaleDateString('en', { day: 'numeric', month: 'short', year: 'numeric' })}
        </p>
        {!order.whitelabel && (
          <p className="mt-2 text-center text-xs text-gray-600 dark:text-gray-300">
            Powered by Waaiio.com
          </p>
        )}
      </main>
    </div>
  );
}
