/**
 * Owner request 2026-12-15 for Onboard Customer: make clear what is required,
 * phone numbers in the exact format with country flags, and Google address
 * search that fills City, State and Postcode.
 */
import { fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';

const provider = vi.hoisted(() => ({ create: vi.fn(), predict: vi.fn(), details: vi.fn() }));
vi.mock('@/lib/googlePlaces', () => ({ createGooglePlacesServices: provider.create }));
const api = vi.hoisted(() => ({ get: vi.fn(), post: vi.fn() }));
vi.mock('@/lib/adminApi', () => ({ adminApiGet: api.get, adminApiFetch: api.post }));

import CustomerOnboarding from '@/pages/CustomerOnboarding';
import { flagEmoji, phoneToE164 } from '@/components/PhoneNumberInput';

const countries = [
  { code: 'NG', name: 'Nigeria', dialing_code: '+234', phone_digits: 10 },
  { code: 'GB', name: 'United Kingdom', dialing_code: '+44', phone_digits: 10 },
];

beforeEach(() => {
  vi.clearAllMocks();
  provider.create.mockReset().mockRejectedValue(new Error('Places unavailable'));
  provider.predict.mockReset(); provider.details.mockReset();
  vi.stubGlobal('crypto', { randomUUID: () => '9f96271c-6715-4e20-ab96-fce6409ed4cd' });
  api.get.mockImplementation(async () => new Response(JSON.stringify({ onboardings: [], options: {
    countries, categories: [{ key: 'restaurant', name: 'Restaurant' }],
  } }), { status: 200 }));
  api.post.mockImplementation(async () => new Response(JSON.stringify({ onboarding: { id: 'onboarding-1' } }), { status: 201 }));
});

const markOf = (label: string) => screen.getByText(label, { selector: 'label' }).parentElement!.querySelector('[data-required-mark]');

async function fillOwner(owner: Record<string, string> = {}) {
  render(<CustomerOnboarding />);
  await screen.findByLabelText('Owner email');
  for (const [label, value] of Object.entries({ 'Owner first name': 'Ada', 'Owner last name': 'Lovelace', 'Owner email': 'ada@example.test', ...owner })) {
    fireEvent.change(screen.getByLabelText(label), { target: { value } });
  }
}

async function openBusiness() {
  await fillOwner();
  fireEvent.click(screen.getByRole('button', { name: 'Continue' }));
  await screen.findByLabelText('Address');
}

function fillBusiness(business: Record<string, string> = {}) {
  const fields = { 'Business name': 'Lagos Kitchen', 'Business phone': '08031234567', City: 'Lagos', Address: '1 Test Street', 'Your WhatsApp Name': 'LAGOS-KITCHEN', ...business };
  for (const [label, value] of Object.entries(fields)) fireEvent.change(screen.getByLabelText(label), { target: { value } });
}

async function finish() {
  fireEvent.click(screen.getByRole('button', { name: 'Continue' }));
  fireEvent.click(await screen.findByRole('checkbox', { name: 'Online Store' }));
  fireEvent.click(screen.getByRole('button', { name: 'Review onboarding' }));
  fireEvent.click(screen.getByRole('button', { name: 'Create and send invite' }));
  await waitFor(() => expect(api.post).toHaveBeenCalledOnce());
}

describe('Required marks match what the server requires', () => {
  it('marks the owner fields the server requires, and only those, with a "* required" note', async () => {
    await fillOwner();
    expect(screen.getByText(/required/, { selector: 'p' })).toHaveTextContent('* required');
    for (const label of ['Owner first name', 'Owner last name', 'Owner email']) {
      expect(markOf(label)).toHaveTextContent('*');
      expect(screen.getByLabelText(label)).toBeRequired();
    }
    expect(markOf('Owner phone')).toBeNull();
    expect(screen.getByLabelText('Owner phone')).not.toBeRequired();
  });

  it('marks the business fields the server requires; state and postcode stay optional', async () => {
    await openBusiness();
    expect(screen.getByText(/required/, { selector: 'p' })).toHaveTextContent('* required');
    for (const label of ['Business name', 'Business phone', 'Country', 'Address', 'Category', 'City', 'Your WhatsApp Name']) {
      expect(markOf(label)).toHaveTextContent('*');
    }
    for (const label of ['Business name', 'Business phone', 'Address', 'City', 'Your WhatsApp Name']) expect(screen.getByLabelText(label)).toBeRequired();
    expect(markOf('State')).toBeNull();
    expect(markOf('Postcode')).toBeNull();
    expect(screen.getByLabelText('State')).not.toBeRequired();
    expect(screen.getByLabelText('Postcode')).not.toBeRequired();
  });

  it('marks Capabilities as required on the plan step', async () => {
    await openBusiness();
    fillBusiness();
    fireEvent.click(screen.getByRole('button', { name: 'Continue' }));
    const group = await screen.findByRole('group', { name: 'Capabilities' });
    expect(group.querySelector('legend [data-required-mark]')).toHaveTextContent('*');
    expect(screen.getByText(/required/, { selector: 'p' })).toHaveTextContent('* required');
  });

  it('shows owner-step errors next to each field and focuses the first one', async () => {
    await fillOwner({ 'Owner first name': '', 'Owner email': 'not-an-email' });
    fireEvent.click(screen.getByRole('button', { name: 'Continue' }));
    const first = screen.getByLabelText('Owner first name');
    await waitFor(() => expect(first).toHaveFocus());
    expect(first).toHaveAccessibleDescription('Owner first name is required');
    expect(screen.getByLabelText('Owner email')).toHaveAccessibleDescription('Owner email is invalid');
    expect(screen.queryByLabelText('Address')).not.toBeInTheDocument();
  });
});

describe('Phone numbers with a country flag, stored as E.164', () => {
  it('reads national, leading-0 and country-code forms the way the merchant PhoneInput does', () => {
    const ng = countries[0];
    for (const typed of ['8031234567', '08031234567', '+234 803 123 4567', '2348031234567', '0803-123-4567']) {
      expect(phoneToE164(typed, ng)).toBe('+2348031234567');
    }
    for (const typed of ['', '803123456', '080312345678', '+44 7911 123456']) expect(phoneToE164(typed, ng)).toBeNull();
    expect(flagEmoji('NG')).toBe('🇳🇬');
  });

  it('shows the flag and dialling code in the picker, and sends both phones as E.164', async () => {
    await fillOwner({ 'Owner phone': '0803 999 8888' });
    const ownerPicker = screen.getByLabelText('Owner phone country');
    expect(within(ownerPicker).getByRole('option', { name: '🇳🇬 +234' })).toBeInTheDocument();
    expect(within(ownerPicker).getByRole('option', { name: '🇬🇧 +44' })).toBeInTheDocument();
    expect(ownerPicker).toHaveValue('NG');
    fireEvent.click(screen.getByRole('button', { name: 'Continue' }));
    await screen.findByLabelText('Address');
    expect(screen.getByLabelText('Business phone country')).toHaveValue('NG');
    fillBusiness();
    await finish();
    expect(api.post).toHaveBeenCalledWith('/api/admin/onboarding', expect.objectContaining({ owner_phone: '+2348039998888', business_phone: '+2348031234567', country: 'NG' }));
  });

  it("keeps the business phone's flag and the business country together", async () => {
    await openBusiness();
    fireEvent.change(screen.getByLabelText('Business phone country'), { target: { value: 'GB' } });
    expect(screen.getByLabelText('Country code')).toHaveValue('GB');
    fireEvent.change(screen.getByLabelText('Country code'), { target: { value: 'NG' } });
    expect(screen.getByLabelText('Business phone country')).toHaveValue('NG');
    fireEvent.change(screen.getByLabelText('Country code'), { target: { value: 'GB' } });
    fillBusiness({ 'Business phone': '07911 123456', City: 'London' });
    await finish();
    expect(api.post).toHaveBeenCalledWith('/api/admin/onboarding', expect.objectContaining({ country: 'GB', business_phone: '+447911123456' }));
  });

  it('stops on an incomplete owner phone, next to the field', async () => {
    await fillOwner({ 'Owner phone': '0803' });
    fireEvent.click(screen.getByRole('button', { name: 'Continue' }));
    const phone = screen.getByLabelText('Owner phone');
    await waitFor(() => expect(phone).toHaveFocus());
    expect(phone).toHaveAccessibleDescription(/Owner phone must be the full number: \+234 followed by 10 digits/);
    expect(screen.queryByLabelText('Address')).not.toBeInTheDocument();
  });

  it("sends the admin back to an owner phone outside the business's country, as the server would refuse it", async () => {
    await fillOwner();
    fireEvent.change(screen.getByLabelText('Owner phone country'), { target: { value: 'GB' } });
    fireEvent.change(screen.getByLabelText('Owner phone'), { target: { value: '07911 123456' } });
    fireEvent.click(screen.getByRole('button', { name: 'Continue' }));
    await screen.findByLabelText('Address');
    fillBusiness();
    fireEvent.click(screen.getByRole('button', { name: 'Continue' }));
    const phone = await screen.findByLabelText('Owner phone');
    await waitFor(() => expect(phone).toHaveFocus());
    expect(phone).toHaveAccessibleDescription(/Owner phone must be a Nigeria number \(\+234\), the business's country/);
    expect(api.post).not.toHaveBeenCalled();
  });
});

describe('Google address search', () => {
  it('fills City, State and Postcode from the picked Google address', async () => {
    provider.create.mockResolvedValue({ predictions: { getPlacePredictions: provider.predict }, details: { getDetails: provider.details }, reset: vi.fn() });
    provider.predict.mockImplementation((_request, callback) => callback([{
      place_id: 'one', description: '10 Main Street, Lagos', structured_formatting: { main_text: '10 Main Street', secondary_text: 'Lagos' },
    }], 'OK'));
    provider.details.mockImplementation((_request, callback) => callback({ formatted_address: '10 Main Street, Lagos', address_components: [
      { long_name: '10', short_name: '10', types: ['street_number'] }, { long_name: 'Main Street', short_name: 'Main St', types: ['route'] },
      { long_name: 'Lagos', short_name: 'Lagos', types: ['locality'] }, { long_name: 'Lagos State', short_name: 'LA', types: ['administrative_area_level_1'] },
      { long_name: '100001', short_name: '100001', types: ['postal_code'] },
    ] }, 'OK'));
    await openBusiness();
    await waitFor(() => expect(screen.getByLabelText('Address')).toHaveAccessibleDescription(/pick the address from the Google suggestions/));
    fireEvent.change(screen.getByLabelText('Address'), { target: { value: 'Main' } });
    fireEvent.click(await screen.findByRole('option', { name: /10 Main Street/ }));
    expect(screen.getByLabelText('Address')).toHaveValue('10 Main Street');
    expect(screen.getByLabelText('City')).toHaveValue('Lagos');
    expect(screen.getByLabelText('State')).toHaveValue('Lagos State');
    expect(screen.getByLabelText('Postcode')).toHaveValue('100001');
  });

  it('when Google loaded, refuses a typed address next to the field and accepts it once picked', async () => {
    provider.create.mockResolvedValue({ predictions: { getPlacePredictions: provider.predict }, details: { getDetails: provider.details }, reset: vi.fn() });
    provider.predict.mockImplementation((_request, callback) => callback([{
      place_id: 'one', description: '10 Main Street, Lagos', structured_formatting: { main_text: '10 Main Street', secondary_text: 'Lagos' },
    }], 'OK'));
    provider.details.mockImplementation((_request, callback) => callback({ formatted_address: '10 Main Street, Lagos', address_components: [
      { long_name: '10 Main Street', short_name: '10 Main Street', types: ['route'] }, { long_name: 'Lagos', short_name: 'Lagos', types: ['locality'] },
    ] }, 'OK'));
    await openBusiness();
    await waitFor(() => expect(screen.getByLabelText('Address')).toHaveAccessibleDescription(/Google suggestions/));
    fillBusiness({ Address: '1 Typed Street' });
    fireEvent.click(screen.getByRole('button', { name: 'Continue' }));
    const address = screen.getByLabelText('Address');
    await waitFor(() => expect(address).toHaveFocus());
    expect(address).toHaveAccessibleDescription(/Pick the address from the Google suggestions$/);
    expect(screen.queryByRole('group', { name: /Capabilities/ })).not.toBeInTheDocument();
    fireEvent.change(address, { target: { value: 'Main' } });
    fireEvent.click(await screen.findByRole('option', { name: /10 Main Street/ }));
    expect(screen.getByLabelText('City')).toHaveValue('Lagos');
    await finish();
    expect(api.post).toHaveBeenCalledWith('/api/admin/onboarding', expect.objectContaining({ address: '10 Main Street', city: 'Lagos' }));
  });

  const places = () => provider.create.mockResolvedValue({ predictions: { getPlacePredictions: provider.predict }, details: { getDetails: provider.details }, reset: vi.fn() });
  const suggestion = [{ place_id: 'one', description: '10 Main Street, Lagos', structured_formatting: { main_text: '10 Main Street', secondary_text: 'Lagos' } }];

  it('opens manual entry when Google loads but its suggestions call fails', async () => {
    places();
    provider.predict.mockImplementation((_request, callback) => callback(null, 'ERROR'));
    await openBusiness();
    await waitFor(() => expect(screen.getByLabelText('Address')).toHaveAccessibleDescription(/pick the address from the Google suggestions/));
    fireEvent.change(screen.getByLabelText('Address'), { target: { value: '1 Typed Street' } });
    await waitFor(() => expect(screen.getByLabelText('Address')).toHaveAccessibleDescription(/Google address search isn't available right now/));
    fillBusiness({ Address: '1 Typed Street', City: 'Lagos' });
    await finish();
    expect(api.post).toHaveBeenCalledWith('/api/admin/onboarding', expect.objectContaining({ address: '1 Typed Street', city: 'Lagos' }));
  });

  it('opens manual entry when the details call fails after a pick', async () => {
    places();
    provider.predict.mockImplementation((_request, callback) => callback(suggestion, 'OK'));
    provider.details.mockImplementation((_request, callback) => callback(null, 'NOT_FOUND'));
    await openBusiness();
    fireEvent.change(screen.getByLabelText('Address'), { target: { value: 'Main' } });
    fireEvent.click(await screen.findByRole('option', { name: /10 Main Street/ }));
    await waitFor(() => expect(screen.getByLabelText('Address')).toHaveAccessibleDescription(/Google address search isn't available right now/));
    expect(screen.getByLabelText('Address')).toHaveValue('10 Main Street, Lagos');
    for (const [label, value] of Object.entries({ 'Business name': 'Lagos Kitchen', 'Business phone': '08031234567', City: 'Lagos', 'Your WhatsApp Name': 'LAGOS-KITCHEN' })) {
      fireEvent.change(screen.getByLabelText(label), { target: { value } });
    }
    await finish();
    expect(api.post).toHaveBeenCalledWith('/api/admin/onboarding', expect.objectContaining({ address: '10 Main Street, Lagos', city: 'Lagos' }));
  });

  it('allows a typed address Google does not know (ZERO_RESULTS), with City, and says so beside the field', async () => {
    places();
    provider.predict.mockImplementation((_request, callback) => callback(null, 'ZERO_RESULTS'));
    await openBusiness();
    await waitFor(() => expect(screen.getByLabelText('Address')).toHaveAccessibleDescription(/pick the address from the Google suggestions/));
    fillBusiness({ Address: '1 Unknown Street', City: '' });
    await waitFor(() => expect(screen.getByLabelText('Address')).toHaveAccessibleDescription(/Google couldn't find this address\. Check it, then fill in City/));
    fireEvent.click(screen.getByRole('button', { name: 'Continue' }));
    const city = screen.getByLabelText('City');
    await waitFor(() => expect(city).toHaveFocus());
    expect(screen.getByLabelText('Address')).not.toHaveAttribute('aria-invalid');
    fireEvent.change(city, { target: { value: 'Lagos' } });
    await finish();
    expect(api.post).toHaveBeenCalledWith('/api/admin/onboarding', expect.objectContaining({ address: '1 Unknown Street', city: 'Lagos' }));
  });

  it('still refuses a typed address when Google offered suggestions and none was picked', async () => {
    places();
    provider.predict.mockImplementation((_request, callback) => callback(suggestion, 'OK'));
    await openBusiness();
    fillBusiness({ Address: '10 Main' });
    expect(await screen.findByRole('option', { name: /10 Main Street/ })).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'Continue' }));
    const address = screen.getByLabelText('Address');
    await waitFor(() => expect(address).toHaveFocus());
    expect(address).toHaveAccessibleDescription(/Pick the address from the Google suggestions$/);
    expect(screen.queryByRole('group', { name: /Capabilities/ })).not.toBeInTheDocument();
  });

  it('does not let an earlier no-match carry over to new text that Google has not checked yet', async () => {
    places();
    provider.predict.mockImplementation((request, callback) => callback(request.input === '1 Unknown Street' ? null : suggestion, request.input === '1 Unknown Street' ? 'ZERO_RESULTS' : 'OK'));
    await openBusiness();
    fillBusiness({ Address: '1 Unknown Street' });
    await waitFor(() => expect(screen.getByLabelText('Address')).toHaveAccessibleDescription(/Google couldn't find this address/));
    fireEvent.change(screen.getByLabelText('Address'), { target: { value: '10 Main' } });
    fireEvent.click(screen.getByRole('button', { name: 'Continue' }));
    await waitFor(() => expect(screen.getByLabelText('Address')).toHaveAccessibleDescription(/Pick the address from the Google suggestions$/));
    expect(screen.queryByRole('group', { name: /Capabilities/ })).not.toBeInTheDocument();
  });

  it('does not accept a typed address while Google is still loading, and moves on once it resolves', async () => {
    let settle: (error: Error) => void = () => {};
    provider.create.mockImplementation(() => new Promise((_resolve, reject) => { settle = reject; }));
    await openBusiness();
    fillBusiness({ Address: '1 Typed Street' });
    fireEvent.click(screen.getByRole('button', { name: 'Continue' }));
    const address = screen.getByLabelText('Address');
    await waitFor(() => expect(address).toHaveFocus());
    expect(address).toHaveAccessibleDescription(/Google address search is still loading/);
    expect(screen.queryByRole('group', { name: /Capabilities/ })).not.toBeInTheDocument();
    settle(new Error('Places unavailable'));
    await waitFor(() => expect(address).toHaveAccessibleDescription(/Google address search isn't available right now/));
    await finish();
    expect(api.post).toHaveBeenCalledWith('/api/admin/onboarding', expect.objectContaining({ address: '1 Typed Street' }));
  });

  it('says so beside the field when Google address search cannot load', async () => {
    await openBusiness();
    await waitFor(() => expect(screen.getByLabelText('Address')).toHaveAccessibleDescription(/Google address search isn't available right now/));
  });
});
