// @vitest-environment jsdom
/**
 * Waaiio Delivery shop card (M603, WD-F1–F5, OL-T2), rendered with only fetch and the address search stubbed.
 * Hidden while the platform switch is off; "not available" outside a plan or an open area; the switch can't be
 * turned on until the current terms (with the prohibited items) are accepted and a pickup location exists; the
 * confirm step sends only the place id and pin — the server geocodes and checks them.
 */
import React from 'react';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const m = vi.hoisted(() => ({ fetch: vi.fn(), state: {} as Record<string, unknown>, post: { status: 200, body: {} as Record<string, unknown> } }));
vi.mock('@/components/ui/AddressAutocomplete', () => ({
  default: ({ onSelect }: { onSelect: (r: Record<string, unknown>) => void }) => (
    <button type="button" onClick={() => onSelect({ address: '12 Allen Ave', placeId: 'pid-1', latitude: 6.6, longitude: 3.35,
      formattedAddress: '12 Allen Ave, Ikeja, Lagos', city: '', state: '', zipCode: '', country: 'NG' })}>pick address</button>
  ),
}));
import { WaaiioDeliveryCard } from '@/components/dashboard/WaaiioDeliveryCard';

const TERMS = { version: 2, body: 'Riders collect only from your pickup point.', prohibited_items: ['Cash', 'Weapons'] };
const base = {
  platform_enabled: true, plan_ok: true, area_open: true, enabled: false, accepted_terms_version: null, terms: TERMS,
  approved: null, pending: null, last_rejected_reason: null, profile_lat: 6.5244, profile_lng: 3.3792, business_phone: '+2348000000001',
};
const PICKUP = { id: 'loc', version: 1, formatted_address: '12 Allen Ave, Ikeja, Lagos', lat: 6.5244, lng: 3.3792, notes: null,
  pickup_phone: '+2348000000001', geocode_distance_m: 10 };
const posts = () => m.fetch.mock.calls.filter(c => (c[1] as RequestInit | undefined)?.method === 'POST').map(c => JSON.parse(String((c[1] as RequestInit).body)));

beforeEach(() => {
  m.state = { ...base };
  m.post = { status: 200, body: {} };
  m.fetch.mockReset();
  m.fetch.mockImplementation(async (url: string, init?: RequestInit) => {
    if (!init?.method || init.method === 'GET') return Response.json({ state: m.state });
    return Response.json(m.post.body, { status: m.post.status });
  });
  vi.stubGlobal('fetch', m.fetch);
});
afterEach(() => { cleanup(); vi.unstubAllGlobals(); });

describe('Waaiio Delivery card', () => {
  it('renders nothing while the platform switch is off', async () => {
    m.state = { ...base, platform_enabled: false };
    const { container } = render(<WaaiioDeliveryCard businessId="b1" />);
    await waitFor(() => expect(m.fetch).toHaveBeenCalled());
    expect(container.innerHTML).toBe('');
  });

  it('says "not available in your area yet" outside a plan or an open area', async () => {
    for (const s of [{ plan_ok: false }, { area_open: false }]) {
      m.state = { ...base, ...s };
      render(<WaaiioDeliveryCard businessId="b1" />);
      expect(await screen.findByText('Waaiio Delivery is not available in your area yet.')).toBeTruthy();
      expect(screen.queryByRole('switch')).toBeNull();
      cleanup();
    }
  });

  it('OL-T2: the switch stays off until the current terms are accepted and a pickup location exists', async () => {
    render(<WaaiioDeliveryCard businessId="b1" />);
    const toggle = await screen.findByRole('switch', { name: 'Use Waaiio Delivery' }) as HTMLInputElement;
    expect(screen.getByText('Cash')).toBeTruthy();
    expect(screen.getByText('Weapons')).toBeTruthy();
    expect(toggle.disabled).toBe(true); // no pickup, terms not accepted
    cleanup();
    m.state = { ...base, approved: PICKUP };
    render(<WaaiioDeliveryCard businessId="b1" />);
    const t2 = await screen.findByRole('switch', { name: 'Use Waaiio Delivery' }) as HTMLInputElement;
    expect(t2.disabled).toBe(true); // terms not accepted
    fireEvent.click(screen.getByLabelText('I accept the Waaiio Delivery shop terms'));
    expect(t2.disabled).toBe(false);
    m.post = { status: 200, body: { shop: { enabled: true, terms_version: 2 } } };
    fireEvent.click(t2);
    await waitFor(() => expect(posts()).toEqual([{ businessId: 'b1', action: 'set_enabled', enabled: true, termsVersion: 2 }]));
  });

  it('shows the server refusal in plain words; no published terms keeps it off', async () => {
    m.state = { ...base, approved: PICKUP, accepted_terms_version: 1 };
    render(<WaaiioDeliveryCard businessId="b1" />);
    fireEvent.click(await screen.findByLabelText('I accept the Waaiio Delivery shop terms'));
    m.post = { status: 409, body: { error: 'terms_not_accepted', code: 'terms_not_accepted' } };
    fireEvent.click(screen.getByRole('switch', { name: 'Use Waaiio Delivery' }));
    expect((await screen.findByRole('alert')).textContent).toBe('Accept the Waaiio Delivery shop terms first.');
    cleanup();
    m.state = { ...base, approved: PICKUP, terms: null };
    render(<WaaiioDeliveryCard businessId="b1" />);
    expect(((await screen.findByRole('switch', { name: 'Use Waaiio Delivery' })) as HTMLInputElement).disabled).toBe(true);
  });

  it('a raw refusal code never reaches the shop: invalid_location, not_owner and unknown codes read "Something went wrong. Please try again."', async () => {
    for (const code of ['invalid_location', 'not_owner', 'some_new_code']) {
      render(<WaaiioDeliveryCard businessId="b1" />);
      fireEvent.click(await screen.findByText('pick address'));
      m.post = { status: 409, body: { error: code, code } };
      fireEvent.click(screen.getByRole('button', { name: 'Yes, this is right' }));
      const alert = await screen.findByRole('alert');
      expect(alert.textContent).toBe('Something went wrong. Please try again.');
      expect(alert.textContent).not.toContain(code);
      cleanup();
    }
  });

  it('confirming a pickup sends the place id and pin only; a far pin can be sent for a check', async () => {
    render(<WaaiioDeliveryCard businessId="b1" />);
    fireEvent.click(await screen.findByText('pick address'));
    expect(screen.getByText('Is this exactly where riders collect orders?')).toBeTruthy();
    fireEvent.change(screen.getByLabelText('Pickup notes'), { target: { value: 'Blue gate' } });
    m.post = { status: 409, body: { error: 'pin_too_far', code: 'pin_too_far', distanceM: 400 } };
    fireEvent.click(screen.getByRole('button', { name: 'Yes, this is right' }));
    expect((await screen.findByRole('alert')).textContent).toBe('Your pin is more than 150 m from the address we found.');
    m.post = { status: 200, body: { pickup: { status: 'pending' } } };
    fireEvent.click(screen.getByRole('button', { name: 'Ask Waaiio to check my pin' }));
    await waitFor(() => expect(posts()).toEqual([
      { businessId: 'b1', action: 'submit_pickup', placeId: 'pid-1', pinLat: null, pinLng: null, notes: 'Blue gate', phone: '', requestReview: false },
      { businessId: 'b1', action: 'submit_pickup', placeId: 'pid-1', pinLat: null, pinLng: null, notes: 'Blue gate', phone: '', requestReview: true },
    ]));
  });

  it('pending and differing-address notices (W-D42, WD-F4, W-D43)', async () => {
    m.state = { ...base, pending: { ...PICKUP, lat: 6.6, lng: 3.35 } };
    render(<WaaiioDeliveryCard businessId="b1" />);
    expect(await screen.findByText('Waiting for Waaiio to approve your pickup location.')).toBeTruthy();
    expect(screen.getByText('Your business address and your pickup location are different. Riders go to the pickup location.')).toBeTruthy();
    cleanup();
    m.state = { ...base, approved: PICKUP, pending: { ...PICKUP, id: 'loc2', version: 2 } };
    render(<WaaiioDeliveryCard businessId="b1" />);
    expect(await screen.findByText('Waiting for Waaiio to approve your new pickup location.')).toBeTruthy();
    expect(screen.queryByText(/are different/)).toBeNull();
  });
});
