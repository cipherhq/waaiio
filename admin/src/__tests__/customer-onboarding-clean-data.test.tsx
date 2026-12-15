/**
 * Owner request 2026-12-15 ("make sure the data request fields are proper"):
 * the Admin form applies the same clean-data rules as the server
 * (shared/onboarding-fields), shows each problem next to its field, gives
 * every input proper type/autocomplete hints and a format example, sends
 * cleaned values, and checks the WhatsApp Name is free before moving on.
 */
import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';

const provider = vi.hoisted(() => ({ create: vi.fn() }));
vi.mock('@/lib/googlePlaces', () => ({ createGooglePlacesServices: provider.create }));
const api = vi.hoisted(() => ({ get: vi.fn(), post: vi.fn(), nameCheck: vi.fn() }));
vi.mock('@/lib/adminApi', () => ({ adminApiGet: api.get, adminApiFetch: api.post }));

import CustomerOnboarding from '@/pages/CustomerOnboarding';

const queue = () => new Response(JSON.stringify({ onboardings: [], options: {
  countries: [{ code: 'NG', name: 'Nigeria', dialing_code: '+234', phone_digits: 10, phone_placeholder: '8012345678' }],
  categories: [{ key: 'restaurant', name: 'Restaurant' }],
} }), { status: 200 });

beforeEach(() => {
  vi.clearAllMocks();
  provider.create.mockReset().mockRejectedValue(new Error('Places unavailable'));
  vi.stubGlobal('crypto', { randomUUID: () => '9f96271c-6715-4e20-ab96-fce6409ed4cd' });
  api.nameCheck.mockReset().mockImplementation(async (name: string) => new Response(JSON.stringify({ whatsapp_name: name, available: true }), { status: 200 }));
  api.get.mockImplementation(async (path: string) => {
    const name = new URL(path, 'https://api.test').searchParams.get('whatsapp_name');
    return name === null ? queue() : api.nameCheck(name);
  });
  api.post.mockImplementation(async () => new Response(JSON.stringify({ onboarding: { id: 'onboarding-1' } }), { status: 201 }));
});

async function fillOwner(owner: Record<string, string> = {}) {
  render(<CustomerOnboarding />);
  await screen.findByLabelText('Owner email');
  for (const [label, value] of Object.entries({ 'Owner first name': 'Ada', 'Owner last name': 'Okafor', 'Owner email': 'ada@example.test', ...owner })) {
    fireEvent.change(screen.getByLabelText(label), { target: { value } });
  }
  fireEvent.click(screen.getByRole('button', { name: 'Continue' }));
}

async function fillBusiness(business: Record<string, string> = {}) {
  await screen.findByLabelText('Address');
  const fields = { 'Business name': "Lolah's Kitchen", 'Business phone': '08031234567', City: 'Lagos', Address: '1 Test Street', 'Your WhatsApp Name': 'LOLAH', ...business };
  for (const [label, value] of Object.entries(fields)) fireEvent.change(screen.getByLabelText(label), { target: { value } });
  fireEvent.click(screen.getByRole('button', { name: 'Continue' }));
}

async function expectOwnerError(label: string, message: string) {
  const field = screen.getByLabelText(label);
  await waitFor(() => expect(field).toHaveFocus());
  expect(field).toHaveAccessibleDescription(message);
  expect(screen.queryByLabelText('Address')).not.toBeInTheDocument();
}

describe('Owner name and email', () => {
  it.each([
    ['Owner first name', '   ', 'Owner first name is required'],
    ['Owner first name', '!!!', 'Owner first name must contain letters'],
    ['Owner last name', 'x'.repeat(101), 'Owner last name must be 100 characters or fewer'],
    ['Owner email', 'ada@example', 'Owner email is invalid'],
    ['Owner email', `${'a'.repeat(250)}@x.co`, 'Owner email must be 254 characters or fewer'],
  ])('%s "%s" is refused next to the field', async (label, value, message) => {
    await fillOwner({ [label]: value });
    await expectOwnerError(label, message);
  });
});

describe('Business name', () => {
  it.each([
    ['  ', 'Business name is required'],
    ['***', 'Business name must contain letters or numbers'],
    ['b'.repeat(201), 'Business name must be 200 characters or fewer'],
  ])('"%s" is refused next to the field', async (value, message) => {
    await fillOwner();
    await fillBusiness({ 'Business name': value });
    const field = screen.getByLabelText('Business name');
    await waitFor(() => expect(field).toHaveFocus());
    expect(field).toHaveAccessibleDescription(message);
  });
});

describe('Input hints', () => {
  it('gives every text input its type, autocomplete, length limit and an example', async () => {
    await fillOwner({ 'Owner first name': '' });
    const expectInput = (label: string, attrs: Record<string, string>) => {
      const input = screen.getByLabelText(label);
      for (const [name, value] of Object.entries(attrs)) expect(input).toHaveAttribute(name, value);
    };
    expectInput('Owner first name', { type: 'text', autocomplete: 'given-name', maxlength: '100', placeholder: 'e.g. Ada' });
    expectInput('Owner last name', { autocomplete: 'family-name', maxlength: '100' });
    expectInput('Owner email', { type: 'email', autocomplete: 'email', maxlength: '254', placeholder: 'e.g. ada@example.com' });
    expectInput('Owner phone', { type: 'tel', autocomplete: 'tel-national', placeholder: 'e.g. 8012345678' });
    fireEvent.change(screen.getByLabelText('Owner first name'), { target: { value: 'Ada' } });
    fireEvent.click(screen.getByRole('button', { name: 'Continue' }));
    await screen.findByLabelText('Address');
    expectInput('Business name', { autocomplete: 'organization', maxlength: '200' });
    expectInput('Business phone', { type: 'tel', placeholder: 'e.g. 8012345678' });
    expectInput('City', { autocomplete: 'address-level2' });
    expectInput('State', { autocomplete: 'address-level1' });
    expectInput('Postcode', { autocomplete: 'postal-code' });
    expectInput('Your WhatsApp Name', { placeholder: 'e.g. LOLAH-BEAUTY' });
  });
});

describe('Cleaned values are sent', () => {
  it('trims and single-spaces text and lower-cases the email, as the server stores them', async () => {
    await fillOwner({ 'Owner first name': '  Ada ', 'Owner last name': 'Okafor   Bello', 'Owner email': ' ADA@Example.TEST ' });
    await fillBusiness({ 'Business name': "  Lolah's   Kitchen ", City: ' Lagos ', Address: ' 1  Test Street ' });
    fireEvent.click(await screen.findByRole('checkbox', { name: 'Online Store' }));
    fireEvent.click(screen.getByRole('button', { name: 'Review onboarding' }));
    fireEvent.click(screen.getByRole('button', { name: 'Create and send invite' }));
    await waitFor(() => expect(api.post).toHaveBeenCalledOnce());
    expect(api.post).toHaveBeenCalledWith('/api/admin/onboarding', expect.objectContaining({
      owner_first_name: 'Ada', owner_last_name: 'Okafor Bello', owner_email: 'ada@example.test',
      business_name: "Lolah's Kitchen", city: 'Lagos', address: '1 Test Street', state: '', postcode: '',
    }));
  });
});

describe('WhatsApp Name availability', () => {
  it('checks the name with the server before moving on and shows "taken" next to the field', async () => {
    api.nameCheck.mockResolvedValueOnce(new Response(JSON.stringify({ whatsapp_name: 'LOLAH', available: false, error: 'Bot code is already taken. Please choose a different one.' }), { status: 200 }));
    await fillOwner();
    await fillBusiness();
    const name = screen.getByLabelText('Your WhatsApp Name');
    await waitFor(() => expect(name).toHaveFocus());
    expect(name).toHaveAccessibleDescription(/Bot code is already taken\. Please choose a different one\.$/);
    expect(api.nameCheck).toHaveBeenCalledWith('LOLAH');
    expect(screen.queryByRole('group', { name: 'Capabilities' })).not.toBeInTheDocument();
  });

  it('moves on when the name is free', async () => {
    await fillOwner();
    await fillBusiness();
    expect(await screen.findByRole('group', { name: 'Capabilities' })).toBeInTheDocument();
    expect(api.nameCheck).toHaveBeenCalledWith('LOLAH');
  });

  it('holds Continue and Back while the check runs, so the step cannot jump afterwards', async () => {
    let answer: (response: Response) => void = () => {};
    api.nameCheck.mockImplementationOnce(() => new Promise<Response>(resolve => { answer = resolve; }));
    await fillOwner();
    await fillBusiness();
    await waitFor(() => expect(screen.getByRole('button', { name: 'Back' })).toBeDisabled());
    expect(screen.getByRole('button', { name: 'Continue' })).toBeDisabled();
    answer(new Response(JSON.stringify({ whatsapp_name: 'LOLAH', available: true }), { status: 200 }));
    expect(await screen.findByRole('group', { name: 'Capabilities' })).toBeInTheDocument();
  });

  it('moves on when the check itself cannot run; create checks the name again', async () => {
    api.nameCheck.mockResolvedValueOnce(new Response(JSON.stringify({ error: 'Unable to check the WhatsApp Name. Please try again.' }), { status: 503 }));
    await fillOwner();
    await fillBusiness();
    expect(await screen.findByRole('group', { name: 'Capabilities' })).toBeInTheDocument();
  });
});
