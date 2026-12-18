/**
 * Owner decision 2026-12-17: a new business gets its time zone from its country.
 * The US and Canada span several zones, so Onboard Customer asks for one
 * (required); one-zone countries such as the UK show no picker (the server sets
 * Europe/London). Rendered form; the API boundary is a double.
 */
import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';

const provider = vi.hoisted(() => ({ create: vi.fn() }));
vi.mock('@/lib/googlePlaces', () => ({ createGooglePlacesServices: provider.create }));
const api = vi.hoisted(() => ({ get: vi.fn(), post: vi.fn() }));
vi.mock('@/lib/adminApi', () => ({ adminApiGet: api.get, adminApiFetch: api.post }));

import CustomerOnboarding from '@/pages/CustomerOnboarding';

beforeEach(() => {
  vi.clearAllMocks();
  provider.create.mockReset().mockRejectedValue(new Error('Places unavailable'));
  vi.stubGlobal('crypto', { randomUUID: () => '9f96271c-6715-4e20-ab96-fce6409ed4cd' });
  api.get.mockImplementation(async () => new Response(JSON.stringify({ onboardings: [], options: {
    countries: [
      { code: 'NG', name: 'Nigeria', dialing_code: '+234', phone_digits: 10 },
      { code: 'GB', name: 'United Kingdom', dialing_code: '+44', phone_digits: 10 },
      { code: 'US', name: 'United States', dialing_code: '+1', phone_digits: 10 },
    ],
    categories: [{ key: 'restaurant', name: 'Restaurant' }],
  } }), { status: 200 }));
  api.post.mockImplementation(async () => new Response(JSON.stringify({ onboarding: { id: 'onboarding-1' } }), { status: 201 }));
});

async function openBusiness(country: string, phone: string) {
  render(<CustomerOnboarding />);
  await screen.findByLabelText('Owner email');
  for (const [label, value] of Object.entries({ 'Owner first name': 'Ada', 'Owner last name': 'Lovelace', 'Owner email': 'ada@example.test' })) {
    fireEvent.change(screen.getByLabelText(label), { target: { value } });
  }
  fireEvent.click(screen.getByRole('button', { name: 'Continue' }));
  await screen.findByLabelText('Address');
  fireEvent.change(screen.getByLabelText('Country code'), { target: { value: country } });
  const fields = { 'Business name': 'Bliss Test', 'Business phone': phone, City: 'Springfield', Address: '1 Test Street', 'Your WhatsApp Name': 'BLISS-TEST' };
  for (const [label, value] of Object.entries(fields)) fireEvent.change(screen.getByLabelText(label), { target: { value } });
}

async function finish() {
  fireEvent.click(screen.getByRole('button', { name: 'Continue' }));
  expect(await screen.findByRole('group', { name: /Capabilities/ })).toBeInTheDocument();
  fireEvent.click(screen.getByRole('checkbox', { name: 'Online Store' }));
  fireEvent.click(screen.getByRole('button', { name: 'Review onboarding' }));
  fireEvent.click(screen.getByRole('button', { name: 'Create and send invite' }));
  await waitFor(() => expect(api.post).toHaveBeenCalledOnce());
}

describe('Onboard Customer time zone', () => {
  it('a US business must pick a time zone, and the choice is sent', async () => {
    await openBusiness('US', '2025550123');
    const zone = screen.getByLabelText('Time zone');
    fireEvent.click(screen.getByRole('button', { name: 'Continue' }));
    await waitFor(() => expect(zone).toHaveFocus());
    expect(zone).toHaveAccessibleDescription(/Choose the business time zone$/);
    expect(screen.queryByRole('group', { name: /Capabilities/ })).not.toBeInTheDocument();
    fireEvent.change(zone, { target: { value: 'America/Los_Angeles' } });
    await finish();
    expect(api.post).toHaveBeenCalledWith('/api/admin/onboarding', expect.objectContaining({ country: 'US', timezone: 'America/Los_Angeles' }));
  });

  it('a UK business shows no time zone picker (the server sets Europe/London)', async () => {
    await openBusiness('GB', '7700900123');
    expect(screen.queryByLabelText('Time zone')).not.toBeInTheDocument();
    await finish();
    expect(api.post).toHaveBeenCalledWith('/api/admin/onboarding', expect.objectContaining({ country: 'GB', timezone: '' }));
  });
});
