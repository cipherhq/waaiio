/**
 * Owner report 2026-12-15: "continue button on Business and country did not work".
 *
 * Root cause: step 2 only accepted a business phone typed as the country code
 * followed by exactly phone_digits digits (+2348031234567). A number typed the
 * usual local way (08031234567) failed, and the only error went into the banner
 * at the top of the page, off screen above the long step-2 form. The click
 * looked dead. These tests reproduce that and pin the fix: a local number is
 * accepted and sent as E.164, and every error sits next to its field, which
 * gets focus.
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
    countries: [{ code: 'NG', name: 'Nigeria', dialing_code: '+234', phone_digits: 10 }],
    categories: [{ key: 'restaurant', name: 'Restaurant' }],
  } }), { status: 200 }));
  api.post.mockImplementation(async () => new Response(JSON.stringify({ onboarding: { id: 'onboarding-1' } }), { status: 201 }));
});

async function openBusiness(business: Record<string, string> = {}) {
  render(<CustomerOnboarding />);
  await screen.findByLabelText('Owner email');
  for (const [label, value] of Object.entries({ 'Owner first name': 'Ada', 'Owner last name': 'Lovelace', 'Owner email': 'ada@example.test' })) {
    fireEvent.change(screen.getByLabelText(label), { target: { value } });
  }
  fireEvent.click(screen.getByRole('button', { name: 'Continue' }));
  await screen.findByLabelText('Address');
  const fields = { 'Business name': 'Lagos Kitchen', 'Business phone': '08031234567', City: 'Lagos', Address: '1 Test Street', 'Your WhatsApp Name': 'LAGOS-KITCHEN', ...business };
  for (const [label, value] of Object.entries(fields)) fireEvent.change(screen.getByLabelText(label), { target: { value } });
}

describe('Step 2 "Business & country" Continue', () => {
  it('moves on when the business phone is typed the local way, and sends it as E.164', async () => {
    await openBusiness();
    fireEvent.click(screen.getByRole('button', { name: 'Continue' }));
    expect(await screen.findByRole('group', { name: /Capabilities/ })).toBeInTheDocument();
    fireEvent.click(screen.getByRole('checkbox', { name: 'Online Store' }));
    fireEvent.click(screen.getByRole('button', { name: 'Review onboarding' }));
    fireEvent.click(screen.getByRole('button', { name: 'Create and send invite' }));
    await waitFor(() => expect(api.post).toHaveBeenCalledOnce());
    expect(api.post).toHaveBeenCalledWith('/api/admin/onboarding', expect.objectContaining({ business_phone: '+2348031234567' }));
  });

  it('shows a wrong phone number next to the field and focuses it, instead of looking dead', async () => {
    await openBusiness({ 'Business phone': '80312' });
    fireEvent.click(screen.getByRole('button', { name: 'Continue' }));
    const phone = screen.getByLabelText('Business phone');
    await waitFor(() => expect(phone).toHaveAttribute('aria-invalid', 'true'));
    expect(phone).toHaveAccessibleDescription(/Business phone must be the full number: \+234 followed by 10 digits/);
    expect(phone).toHaveFocus();
    expect(screen.queryByRole('group', { name: /Capabilities/ })).not.toBeInTheDocument();
  });

  it('shows every missing required field next to that field and focuses the first one', async () => {
    await openBusiness({ 'Business name': '', City: '', Address: '' });
    fireEvent.click(screen.getByRole('button', { name: 'Continue' }));
    const name = screen.getByLabelText('Business name');
    await waitFor(() => expect(name).toHaveFocus());
    expect(name).toHaveAccessibleDescription('Business name is required');
    expect(screen.getByLabelText('Address')).toHaveAccessibleDescription(/Address is required$/);
    expect(screen.getByLabelText('City')).toHaveAccessibleDescription('City is required');
    expect(screen.queryByRole('group', { name: /Capabilities/ })).not.toBeInTheDocument();
    // An error clears as soon as the field is corrected.
    fireEvent.change(name, { target: { value: 'Lagos Kitchen' } });
    expect(name).not.toHaveAttribute('aria-invalid', 'true');
  });
});
