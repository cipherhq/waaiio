// @vitest-environment jsdom
/**
 * #1201 step 2: the rendered web checkout page (/s/[slug]/checkout). The page, the cart hook
 * (localStorage) and the stock helper run for real; only fetch and the Next router are stood in for.
 * Covers WS-D2 (Delivery or Pickup for shops without zones), WS-C5 (named unavailable line with
 * Remove) and WS-O3 (an unpaid order is shown instead of a bare empty cart).
 */
import React from 'react';
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const BIZ = '11111111-1111-4111-8111-111111111111';
const P1 = '33333333-3333-4333-8333-333333333333';
const ORDER = '66666666-6666-4666-8666-666666666666';
const TOKEN = '22222222-2222-4222-8222-222222222222';
const CART_KEY = `waaiio_cart_${BIZ}`;
const PENDING_KEY = `waaiio-web-pending-order:${BIZ}`;
const LINE_KEY = `${P1}::`;

type Reply = { status?: number; body: unknown };
const H = vi.hoisted(() => ({
  push: vi.fn(),
  calls: [] as Array<{ url: string; method: string; body: Record<string, unknown> | null }>,
  replies: {} as Record<string, Reply | Reply[]>,
}));

vi.mock('next/navigation', () => ({
  useParams: () => ({ slug: 'mama-put' }),
  useRouter: () => ({ push: H.push, replace: vi.fn() }),
}));

const places = vi.hoisted(() => ({
  load: vi.fn(),
  create: vi.fn(),
  predictions: vi.fn(),
  details: vi.fn(),
  reset: vi.fn(),
}));
vi.mock('@/lib/google-places-loader', () => ({ loadGooglePlaces: places.load }));
vi.mock('@/lib/places-provider', () => ({
  isNewApiAvailable: () => true,
  createPlacesSession: places.create,
}));

import CheckoutPage from '@/app/s/[slug]/checkout/page';

const shopReply = (zones: unknown[] = []): Reply => ({
  body: { business: { id: BIZ, name: 'Mama Put', currency: 'NGN', countryCode: 'NG', orderUrl: 'https://waaiio.com/m/MAMA' }, zones, hasNegotiable: false, allNegotiable: false },
});
const quoteReply: Reply = { body: { subtotal: 5000, addonsTotal: 0, shipping: 0, discount: 0, volumeDiscount: 0, tax: 0, total: 5000, promoApplied: false, promoError: null } };
const stockOk: Reply = { body: { available: true, items: [{ key: LINE_KEY, productId: P1, ok: true }] } };

function route(url: string): string {
  if (url.startsWith('/api/web-shop/zones')) return 'zones';
  if (url.startsWith('/api/web-shop/order/')) return 'order';
  return url;
}

function setCart() {
  localStorage.setItem(CART_KEY, JSON.stringify([{ product_id: P1, name: 'Jollof', quantity: 2, price: 2500 }]));
}

const sent = (url: string) => H.calls.filter(c => c.url === url);

beforeEach(() => {
  localStorage.clear();
  H.calls = [];
  H.push.mockReset();
  places.load.mockReset().mockRejectedValue(new Error('Places not configured'));
  places.create.mockReset().mockReturnValue({
    fetchPredictions: places.predictions, fetchPlaceDetails: places.details, reset: places.reset,
  });
  places.predictions.mockReset();
  places.details.mockReset();
  places.reset.mockReset();
  H.replies = {
    zones: shopReply(),
    '/api/web-shop/checkout/quote': quoteReply,
    '/api/web-shop/cart/stock': stockOk,
    '/api/web-shop/verify/send': { body: { tokenId: TOKEN, expiresIn: 300, emailCodeSent: false } },
    '/api/web-shop/verify/check': { body: { verified: true } },
    '/api/web-shop/checkout': { body: { orderId: ORDER, orderPageUrl: `/order/${ORDER}`, paymentUrl: null } },
  };
  vi.stubGlobal('fetch', vi.fn(async (url: string, init?: { method?: string; body?: string }) => {
    H.calls.push({ url, method: init?.method || 'GET', body: init?.body ? JSON.parse(init.body) : null });
    const entry = H.replies[route(url)];
    if (!entry) throw new Error(`unexpected fetch ${url}`);
    const reply = Array.isArray(entry) ? (entry.length > 1 ? entry.shift()! : entry[0]) : entry;
    return new Response(JSON.stringify(reply.body), { status: reply.status ?? 200 });
  }));
});
afterEach(() => { cleanup(); vi.unstubAllGlobals(); });

async function fillDetails() {
  fireEvent.change(screen.getByLabelText('First name *'), { target: { value: 'Ada' } });
  fireEvent.change(screen.getByLabelText('Last name *'), { target: { value: 'Obi' } });
  fireEvent.change(screen.getByLabelText('Phone number *'), { target: { value: '08011111111' } });
}

async function continueToVerifyAndPay() {
  await screen.findByText('Total');
  fireEvent.click(screen.getByRole('button', { name: 'Continue' }));
  const codeInput = await screen.findByLabelText('WhatsApp code');
  fireEvent.change(codeInput, { target: { value: '123456' } });
  fireEvent.click(screen.getByRole('button', { name: 'Verify and pay' }));
}

describe('web checkout page', () => {
  it('a shop without delivery zones: Delivery or Pickup radios; Delivery shows the address field and sends fulfilment', async () => {
    setCart();
    render(<CheckoutPage />);
    const group = await screen.findByRole('group', { name: 'Delivery or pickup *' });
    const delivery = within(group).getByRole('radio', { name: 'Delivery' });
    const pickup = within(group).getByRole('radio', { name: 'Pickup' });
    expect(delivery).toBeTruthy();
    expect(pickup).toBeTruthy();
    expect(screen.queryByLabelText('Delivery address *')).toBeNull();

    fireEvent.click(delivery);
    const address = await screen.findByRole('combobox', { name: 'Delivery address *' });
    expect(address.hasAttribute('required')).toBe(true);
    expect(address.getAttribute('maxlength')).toBe('500');
    fireEvent.change(address, { target: { value: '12 Allen Ave' } });
    await fillDetails();
    await continueToVerifyAndPay();

    await waitFor(() => expect(sent('/api/web-shop/checkout')).toHaveLength(1));
    expect(sent('/api/web-shop/checkout')[0].body).toMatchObject({
      tokenId: TOKEN, businessId: BIZ, zoneId: null, fulfilment: 'delivery', address: '12 Allen Ave', expectedTotal: 5000,
      items: [{ product_id: P1, quantity: 2, unit_price: 2500, variant_id: null, addons: [] }],
    });
    await waitFor(() => expect(H.push).toHaveBeenCalledWith(`/order/${ORDER}`));
    expect(localStorage.getItem(CART_KEY)).toBeNull();
    expect(JSON.parse(localStorage.getItem(PENDING_KEY)!)).toEqual({ orderId: ORDER, url: `/order/${ORDER}` });
  });

  it('reuses country-scoped Google suggestions for a delivery zone and submits the selected full address', async () => {
    setCart();
    const zoneId = '55555555-5555-4555-8555-555555555555';
    H.replies.zones = shopReply([{ id: zoneId, name: 'Lagos delivery', price: 0, estimatedTime: null, isPickup: false }]);
    places.load.mockResolvedValue(undefined);
    const prediction = { placeId: 'place-1', description: '12 Allen Ave, Ikeja', mainText: '12 Allen Ave', secondaryText: 'Ikeja' };
    places.predictions.mockResolvedValue([prediction]);
    places.details.mockResolvedValue({
      formattedAddress: '12 Allen Avenue, Ikeja, Lagos, Nigeria',
      components: { streetNumber: '12', route: 'Allen Avenue', city: 'Ikeja', state: 'Lagos', postalCode: '', country: 'NG' },
      lat: 6.6, lng: 3.3, placeId: prediction.placeId,
    });
    render(<CheckoutPage />);
    fireEvent.change(await screen.findByLabelText('Delivery or pickup *'), { target: { value: zoneId } });
    const address = await screen.findByRole('combobox', { name: 'Delivery address *' });
    await waitFor(() => expect(places.create).toHaveBeenCalledTimes(1));
    fireEvent.change(address, { target: { value: '12 Allen' } });
    const option = await screen.findByRole('option', { name: /12 Allen Ave/ });
    expect(places.predictions).toHaveBeenCalledWith({ input: '12 Allen', includedRegionCodes: ['ng'] });
    fireEvent.click(option);
    await waitFor(() => expect((address as HTMLInputElement).value).toBe('12 Allen Avenue, Ikeja, Lagos, Nigeria'));
    await fillDetails();
    await continueToVerifyAndPay();
    await waitFor(() => expect(sent('/api/web-shop/checkout')).toHaveLength(1));
    expect(sent('/api/web-shop/checkout')[0].body).toMatchObject({
      zoneId, fulfilment: null, address: '12 Allen Avenue, Ikeja, Lagos, Nigeria', expectedTotal: 5000,
    });
  });

  it('does not request verification for a delivery address over the existing 500-character limit', async () => {
    setCart();
    render(<CheckoutPage />);
    fireEvent.click(await screen.findByRole('radio', { name: 'Delivery' }));
    const address = await screen.findByRole('combobox', { name: 'Delivery address *' });
    fireEvent.change(address, { target: { value: 'A'.repeat(501) } });
    await fillDetails();
    await screen.findByText('Total');
    fireEvent.click(screen.getByRole('button', { name: 'Continue' }));
    expect(await screen.findByRole('alert')).toHaveProperty('textContent', 'Delivery address can be up to 500 characters.');
    expect(sent('/api/web-shop/verify/send')).toHaveLength(0);
  });

  it('the price check refuses an item before the code step: it is named with Remove (WS-C5)', async () => {
    setCart();
    H.replies['/api/web-shop/checkout/quote'] = { status: 400, body: { code: 'ITEM_UNAVAILABLE', error: 'Some items are no longer available.', productIds: [P1] } };
    render(<CheckoutPage />);
    await screen.findByText('Jollof: No longer available');
    fireEvent.click(screen.getByRole('button', { name: 'Remove Jollof from cart' }));
    await screen.findByText('Your cart is empty.');
    expect(sent('/api/web-shop/verify/send')).toHaveLength(0);
  });

  it('checkout shows no top-bar cart icon (#1691: shop and product pages only)', async () => {
    setCart();
    render(<CheckoutPage />);
    await screen.findByRole('radio', { name: 'Pickup' });
    expect(screen.queryByRole('button', { name: /^Cart, / })).toBeNull();
    expect(screen.queryByRole('region', { name: 'Added to cart' })).toBeNull();
  });

  it('Pickup sends fulfilment pickup with no address', async () => {
    setCart();
    render(<CheckoutPage />);
    fireEvent.click(await screen.findByRole('radio', { name: 'Pickup' }));
    expect(screen.queryByLabelText('Delivery address *')).toBeNull();
    await fillDetails();
    await continueToVerifyAndPay();
    await waitFor(() => expect(sent('/api/web-shop/checkout')).toHaveLength(1));
    expect(sent('/api/web-shop/checkout')[0].body).toMatchObject({ fulfilment: 'pickup', address: '' });
  });

  it('ITEM_UNAVAILABLE at checkout: the item is named and Remove takes it out of the cart', async () => {
    setCart();
    H.replies['/api/web-shop/cart/stock'] = [
      stockOk,
      { body: { available: false, items: [{ key: LINE_KEY, productId: P1, ok: false, reason: 'out_of_stock' }] } },
    ];
    H.replies['/api/web-shop/checkout'] = { status: 409, body: { error: 'Some items are no longer available.', code: 'ITEM_UNAVAILABLE' } };
    render(<CheckoutPage />);
    fireEvent.click(await screen.findByRole('radio', { name: 'Pickup' }));
    await fillDetails();
    await continueToVerifyAndPay();

    expect(await screen.findByText('Jollof: Out of stock')).toBeTruthy();
    expect(sent('/api/web-shop/cart/stock')).toHaveLength(2);
    const remove = screen.getByRole('button', { name: 'Remove Jollof from cart' });
    expect(remove.textContent).toBe('Remove');
    fireEvent.click(remove);

    expect(localStorage.getItem(CART_KEY)).toBeNull();
    expect(await screen.findByText('Your cart is empty.')).toBeTruthy();
    expect(H.push).not.toHaveBeenCalled();
  });

  it('an order still waiting for payment is shown instead of a bare empty cart', async () => {
    localStorage.setItem(PENDING_KEY, JSON.stringify({ orderId: ORDER, url: `/order/${ORDER}` }));
    H.replies.order = { body: { id: ORDER, status: 'pending', paidAt: null } };
    render(<CheckoutPage />);
    expect(await screen.findByText('You have an order waiting for payment.')).toBeTruthy();
    expect(screen.getByRole('link', { name: 'Pay now or cancel it' }).getAttribute('href')).toBe(`/order/${ORDER}`);
    expect(screen.queryByText('Your cart is empty.')).toBeNull();
    expect(sent(`/api/web-shop/order/${ORDER}`)).toHaveLength(1);
    expect(localStorage.getItem(PENDING_KEY)).not.toBeNull();
  });

  it('a paid order clears the saved key and shows the empty cart', async () => {
    localStorage.setItem(PENDING_KEY, JSON.stringify({ orderId: ORDER, url: `/order/${ORDER}` }));
    H.replies.order = { body: { id: ORDER, status: 'confirmed', paidAt: '2026-12-16T10:05:00Z' } };
    render(<CheckoutPage />);
    expect(await screen.findByText('Your cart is empty.')).toBeTruthy();
    await waitFor(() => expect(localStorage.getItem(PENDING_KEY)).toBeNull());
    expect(screen.queryByText('You have an order waiting for payment.')).toBeNull();
  });
});
