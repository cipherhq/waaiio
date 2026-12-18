// @vitest-environment jsdom
/**
 * #1201 step 2: the web order page (/order/[id]) as rendered — accessible loading state, waiting
 * order actions (Pay now / Cancel order), receipt link, Refunded badge, late words, the
 * waaiio.com/m/ chat link, and "Order again" writing the server-built refill into the cart.
 */
import React from 'react';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const H = vi.hoisted(() => ({
  push: vi.fn(),
  addItem: vi.fn(),
  clearCart: vi.fn(),
  responses: {} as Record<string, unknown>,
  calls: [] as Array<{ url: string; method: string }>,
}));

vi.mock('next/navigation', () => ({
  useParams: () => ({ id: '7a1c2b3d-4e5f-4a6b-8c7d-9e0f1a2b3c4d' }),
  useRouter: () => ({ push: H.push, replace: vi.fn() }),
}));
vi.mock('@/lib/shop/use-web-cart', () => ({ useWebCart: () => ({ addItem: H.addItem, clearCart: H.clearCart }) }));

import WebOrderPage from '@/app/order/[id]/page';

const ID = '7a1c2b3d-4e5f-4a6b-8c7d-9e0f1a2b3c4d';
function order(over: Record<string, unknown> = {}) {
  return {
    id: ID, referenceCode: 'WA-OR-AB12', status: 'confirmed', items: [{ name: 'Jollof rice', quantity: 2, unitPrice: 2500 }],
    subtotal: 5000, discount: 0, shippingCost: 0, total: 5000, phoneLast4: '5678', deliveryAddress: '12 Allen Ave',
    createdAt: '2026-12-16T10:00:00Z', paidAt: '2026-12-16T10:05:00Z', businessName: 'Mama Put', businessSlug: 'mama-put',
    chatUrl: 'https://waaiio.com/m/MAMAPUT', currency: 'NGN', countryCode: 'NG', isPickup: false,
    refunded: false, receiptAvailable: true, canCancel: false, ...over,
  };
}

beforeEach(() => {
  H.calls = [];
  H.push.mockReset(); H.addItem.mockReset(); H.clearCart.mockReset();
  vi.stubGlobal('fetch', vi.fn(async (url: string, init?: { method?: string }) => {
    H.calls.push({ url, method: init?.method || 'GET' });
    const key = Object.keys(H.responses).find(k => url.endsWith(k))!;
    return new Response(JSON.stringify(H.responses[key]), { status: 200 });
  }));
});
afterEach(() => { cleanup(); vi.unstubAllGlobals(); });

describe('web order page', () => {
  it('loading state has an accessible name', () => {
    H.responses = { [`/order/${ID}`]: order() };
    render(<WebOrderPage />);
    expect(screen.getByRole('status', { name: 'Loading your order' })).toBeTruthy();
  });

  it('paid order: receipt link, chat link on waaiio.com/m/, masked details, no light-grey text', async () => {
    H.responses = { [`/order/${ID}`]: order() };
    const { container } = render(<WebOrderPage />);
    await screen.findByText('Order Confirmed');
    expect(screen.getByRole('link', { name: 'Download receipt' }).getAttribute('href')).toBe(`/api/web-shop/order/${ID}/receipt`);
    expect(screen.getByRole('link', { name: /Chat with Mama Put/ }).getAttribute('href')).toBe('https://waaiio.com/m/MAMAPUT');
    expect(screen.getByText('Phone: ****5678')).toBeTruthy();
    expect(container.innerHTML).not.toMatch(/wa\.me/);
    // Light-mode text is gray-600 or darker (dark: variants are light text on a dark background).
    expect(container.innerHTML).not.toMatch(/("|\s)text-gray-(300|400|500)\b/);
    container.querySelectorAll('svg').forEach(svg => expect(svg.getAttribute('aria-hidden')).toBe('true'));
    expect(screen.queryByRole('button', { name: 'Cancel order' })).toBeNull();
  });

  it('refunded: Refunded badge, no receipt', async () => {
    H.responses = { [`/order/${ID}`]: order({ refunded: true, receiptAvailable: false }) };
    render(<WebOrderPage />);
    await screen.findByText('Refunded');
    expect(screen.queryByRole('link', { name: 'Download receipt' })).toBeNull();
  });

  it('partly refunded: Partly refunded badge, receipt still offered', async () => {
    H.responses = { [`/order/${ID}`]: order({ partlyRefunded: true }) };
    render(<WebOrderPage />);
    await screen.findByText('Partly refunded');
    expect(screen.queryByText('Refunded')).toBeNull();
    expect(screen.getByRole('link', { name: 'Download receipt' })).toBeTruthy();
  });

  it('waiting order: Pay now and Cancel order; Cancel calls the cancel route and reloads', async () => {
    H.responses = {
      [`/order/${ID}`]: order({ status: 'pending', paidAt: undefined, receiptAvailable: false, canCancel: true, payUrl: 'https://checkout.paystack.com/x' }),
      [`/order/${ID}/cancel`]: { cancelled: true, reason: 'customer_cancel' },
    };
    render(<WebOrderPage />);
    await screen.findByText('Waiting for payment');
    expect(screen.getByRole('link', { name: 'Pay now' }).getAttribute('href')).toBe('https://checkout.paystack.com/x');
    fireEvent.click(screen.getByRole('button', { name: 'Cancel order' }));
    await waitFor(() => expect(H.calls.some(c => c.url.endsWith('/cancel') && c.method === 'POST')).toBe(true));
    await waitFor(() => expect(H.calls.filter(c => c.url.endsWith(`/order/${ID}`)).length).toBe(2));
  });

  it('late payment: the approved words from the API are shown', async () => {
    H.responses = { [`/order/${ID}`]: order({ status: 'cancelled', paidAt: undefined, receiptAvailable: false,
      late: { state: 'late', heading: 'We got your payment, but this order is closed', body: 'Order WA-OR-AB12 was not confirmed.' } }) };
    render(<WebOrderPage />);
    await screen.findByRole('heading', { name: 'We got your payment, but this order is closed' });
    expect(screen.getByText('Order WA-OR-AB12 was not confirmed.')).toBeTruthy();
  });

  it('Order again: clears the cart, adds the server-built items, lists what is gone', async () => {
    const item = { product_id: 'p1', name: 'Jollof rice', price: 3000, quantity: 2 };
    H.responses = {
      [`/order/${ID}`]: order(),
      [`/order/${ID}/reorder`]: { businessId: 'b1', slug: 'mama-put', webEligible: true, items: [item], unavailable: ['Zobo'] },
    };
    render(<WebOrderPage />);
    fireEvent.click(await screen.findByRole('button', { name: 'Order again' }));
    await screen.findByText('Zobo is no longer available.');
    await waitFor(() => {
      expect(H.clearCart).toHaveBeenCalled();
      expect(H.addItem).toHaveBeenCalledWith(item);
    });
    expect(H.push).not.toHaveBeenCalled();
  });

  it('Order again with everything available goes straight to the shop', async () => {
    H.responses = {
      [`/order/${ID}`]: order(),
      [`/order/${ID}/reorder`]: { businessId: 'b1', slug: 'mama-put', webEligible: true, items: [{ product_id: 'p1', name: 'J', price: 1, quantity: 1 }], unavailable: [] },
    };
    render(<WebOrderPage />);
    fireEvent.click(await screen.findByRole('button', { name: 'Order again' }));
    await waitFor(() => expect(H.push).toHaveBeenCalledWith('/s/mama-put'));
  });
});
