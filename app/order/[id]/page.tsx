'use client';

import { useEffect, useState } from 'react';
import { useParams } from 'next/navigation';
import type { WebOrderSummary } from '@/lib/shop/web-shop-types';
import { getOrderStatusLabel } from '@/lib/shop/web-shop-types';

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

export default function WebOrderPage() {
  const { id } = useParams<{ id: string }>();
  const [order, setOrder] = useState<WebOrderSummary | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [loading, setLoading] = useState(true);

  useEffect(() => {
    if (!id) return;
    fetch(`/api/web-shop/order/${id}`)
      .then(r => r.ok ? r.json() : Promise.reject(new Error('not found')))
      .then(setOrder)
      .catch(() => setError('Order not found'))
      .finally(() => setLoading(false));
  }, [id]);

  if (loading) return (
    <div className="flex min-h-screen items-center justify-center bg-white dark:bg-gray-950">
      <div className="h-8 w-8 animate-spin rounded-full border-2 border-gray-300 border-t-purple-600" />
    </div>
  );

  if (error || !order) return (
    <div className="flex min-h-screen flex-col items-center justify-center bg-white px-4 dark:bg-gray-950">
      <h1 className="text-xl font-semibold text-gray-900 dark:text-white">Order not found</h1>
      <p className="mt-2 text-sm text-gray-500">This order does not exist or has been removed.</p>
    </div>
  );

  const whatsappUrl = order.businessSlug
    ? `https://www.waaiio.com/m/${order.businessSlug}`
    : order.businessPhone ? `https://wa.me/${order.businessPhone.replace(/\D/g, '')}` : null;

  return (
    <div className="min-h-screen bg-gray-50 dark:bg-gray-950">
      <div className="mx-auto max-w-lg px-4 py-8">
        {/* Header */}
        <div className="mb-6 text-center">
          <h1 className="text-2xl font-bold text-gray-900 dark:text-white">
            {order.paidAt ? 'Order Confirmed' : order.status === 'cancelled' ? 'Order Cancelled' : 'Order Placed'}
          </h1>
          <p className="mt-1 text-sm text-gray-500 dark:text-gray-400">
            {order.businessName} &middot; #{order.referenceCode}
          </p>
          <div className="mt-3">
            <StatusBadge status={order.status} isPickup={order.isPickup} />
          </div>
        </div>

        {/* Items */}
        <div className="rounded-xl border border-gray-200 bg-white p-4 dark:border-gray-800 dark:bg-gray-900">
          <h2 className="mb-3 text-sm font-semibold text-gray-900 dark:text-white">Items</h2>
          <ul className="divide-y divide-gray-100 dark:divide-gray-800">
            {order.items.map((item, i) => (
              <li key={i} className="flex items-start justify-between py-3 first:pt-0 last:pb-0">
                <div className="min-w-0 flex-1">
                  <p className="text-sm font-medium text-gray-900 dark:text-white">{item.name}</p>
                  {item.variantLabel && <p className="text-xs text-gray-500">{item.variantLabel}</p>}
                  {item.addons?.map((a, j) => (
                    <p key={j} className="text-xs text-gray-400">+ {a.name} {a.quantity > 1 ? `x${a.quantity}` : ''}</p>
                  ))}
                  <p className="text-xs text-gray-400">Qty: {item.quantity}</p>
                </div>
                <p className="ml-4 text-sm font-medium text-gray-900 dark:text-white">
                  {fmt(item.unitPrice * item.quantity, order.currency)}
                </p>
              </li>
            ))}
          </ul>
        </div>

        {/* Totals */}
        <div className="mt-4 rounded-xl border border-gray-200 bg-white p-4 dark:border-gray-800 dark:bg-gray-900">
          <div className="space-y-2 text-sm">
            <div className="flex justify-between text-gray-600 dark:text-gray-400">
              <span>Subtotal</span>
              <span>{fmt(order.subtotal, order.currency)}</span>
            </div>
            {order.discount > 0 && (
              <div className="flex justify-between text-green-600">
                <span>Discount</span>
                <span>-{fmt(order.discount, order.currency)}</span>
              </div>
            )}
            {order.shippingCost > 0 && (
              <div className="flex justify-between text-gray-600 dark:text-gray-400">
                <span>{order.isPickup ? 'Pickup' : 'Delivery'}</span>
                <span>{fmt(order.shippingCost, order.currency)}</span>
              </div>
            )}
            <div className="flex justify-between border-t border-gray-100 pt-2 text-base font-semibold text-gray-900 dark:border-gray-800 dark:text-white">
              <span>Total</span>
              <span>{fmt(order.total, order.currency)}</span>
            </div>
          </div>
        </div>

        {/* Delivery info */}
        {(order.deliveryZone || order.deliveryAddress) && (
          <div className="mt-4 rounded-xl border border-gray-200 bg-white p-4 dark:border-gray-800 dark:bg-gray-900">
            <h2 className="mb-2 text-sm font-semibold text-gray-900 dark:text-white">
              {order.isPickup ? 'Pickup' : 'Delivery'}
            </h2>
            {order.deliveryZone && <p className="text-sm text-gray-600 dark:text-gray-400">{order.deliveryZone}</p>}
            {order.deliveryAddress && <p className="text-sm text-gray-600 dark:text-gray-400">{order.deliveryAddress}</p>}
            {order.phoneLast4 && <p className="text-sm text-gray-400">Phone: ****{order.phoneLast4}</p>}
          </div>
        )}

        {/* Actions */}
        <div className="mt-6 space-y-3">
          {whatsappUrl && (
            <a
              href={whatsappUrl}
              target="_blank"
              rel="noopener noreferrer"
              className="flex w-full items-center justify-center gap-2 rounded-full bg-[#25D366] px-6 py-3 text-sm font-medium text-white transition hover:bg-[#20bd5a]"
            >
              <svg viewBox="0 0 24 24" className="h-5 w-5 fill-current"><path d="M17.472 14.382c-.297-.149-1.758-.867-2.03-.967-.273-.099-.471-.148-.67.15-.197.297-.767.966-.94 1.164-.173.199-.347.223-.644.075-.297-.15-1.255-.463-2.39-1.475-.883-.788-1.48-1.761-1.653-2.059-.173-.297-.018-.458.13-.606.134-.133.298-.347.446-.52.149-.174.198-.298.298-.497.099-.198.05-.371-.025-.52-.075-.149-.669-1.612-.916-2.207-.242-.579-.487-.5-.669-.51-.173-.008-.371-.01-.57-.01-.198 0-.52.074-.792.372-.272.297-1.04 1.016-1.04 2.479 0 1.462 1.065 2.875 1.213 3.074.149.198 2.096 3.2 5.077 4.487.709.306 1.262.489 1.694.625.712.227 1.36.195 1.871.118.571-.085 1.758-.719 2.006-1.413.248-.694.248-1.289.173-1.413-.074-.124-.272-.198-.57-.347z"/><path d="M12 0C5.373 0 0 5.373 0 12c0 2.111.546 4.1 1.502 5.834L.057 23.609l5.918-1.413A11.95 11.95 0 0012 24c6.627 0 12-5.373 12-12S18.627 0 12 0zm0 21.818c-1.955 0-3.822-.525-5.455-1.521l-.392-.232-3.512.838.882-3.407-.254-.404A9.785 9.785 0 012.182 12c0-5.413 4.405-9.818 9.818-9.818S21.818 6.587 21.818 12 17.413 21.818 12 21.818z"/></svg>
              Chat with {order.businessName}
            </a>
          )}

          {order.businessSlug && (
            <a
              href={`/s/${order.businessSlug}`}
              className="flex w-full items-center justify-center rounded-full border border-gray-300 px-6 py-3 text-sm font-medium text-gray-700 transition hover:bg-gray-50 dark:border-gray-700 dark:text-gray-300 dark:hover:bg-gray-800"
            >
              Order again
            </a>
          )}
        </div>

        {/* Footer */}
        <p className="mt-8 text-center text-xs text-gray-400">
          {order.paidAt && `Paid ${new Date(order.paidAt).toLocaleDateString('en', { day: 'numeric', month: 'short', year: 'numeric' })} · `}
          Placed {new Date(order.createdAt).toLocaleDateString('en', { day: 'numeric', month: 'short', year: 'numeric' })}
        </p>
        <p className="mt-2 text-center text-xs text-gray-300 dark:text-gray-600">
          Powered by Waaiio.com
        </p>
      </div>
    </div>
  );
}
