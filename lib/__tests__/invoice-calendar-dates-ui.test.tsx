// @vitest-environment jsdom
import React from 'react';
import { afterEach, expect, it, vi } from 'vitest';
import { cleanup, render, screen, within } from '@testing-library/react';

vi.mock('next/navigation', () => ({ useParams: () => ({ token: 'synthetic-token' }) }));
vi.mock('@/components/ReturnToShop', () => ({ ReturnToShop: () => null }));
vi.mock('@/components/dashboard/DashboardProvider', () => ({ useDashboard: () => ({ userId: 'synthetic-owner', business: { id: 'shop', owner_id: 'synthetic-owner', country_code: 'NG' } }) }));
vi.mock('@/lib/supabase/client', () => ({ createClient: () => ({}) }));
vi.mock('@/lib/countries', () => ({ loadCountries: async () => {} }));
vi.mock('@/components/ui/PlacesAutocomplete', () => ({ default: () => null }));
vi.mock('@/components/auth/PhoneInput', () => ({ PhoneInput: () => null }));
vi.mock('@/components/dashboard/CsvExportButton', () => ({ CsvExportButton: () => null }));
import InvoicePage from '@/app/invoice/[token]/page';
import InvoicesPage from '@/app/dashboard/invoices/page';

const invoice = {
  id: 'invoice', reference_code: 'TEST-INVOICE', customer_name: 'Buyer', status: 'sent',
  subtotal: 1000, tax_rate: 0, tax_amount: 0, discount_amount: 0, total_amount: 1000,
  amount_paid: 0, currency: 'NGN', issue_date: '2026-12-21', due_date: '2026-12-23',
  created_at: '2026-12-21T00:15:00Z', business_name: 'Test Shop', items: [], invoice_items: [],
};

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

it('renders the actual issue and due calendar dates on the customer invoice', async () => {
  vi.stubGlobal('fetch', vi.fn(async () => new Response(JSON.stringify(invoice))));
  render(<InvoicePage />);
  await screen.findByText('TEST-INVOICE');
  expect(screen.getByText(/Issued:/).closest('span')?.parentElement?.textContent).toContain('21 Dec 2026');
  expect(screen.getByText(/Due:/).closest('span')?.parentElement?.textContent).toContain('23 Dec 2026');
});

it('shows no Balance Due on a paid invoice once a bank transfer is counted with the part paid online (M700)', async () => {
  const show = async (amount_paid: number) => {
    vi.stubGlobal('fetch', vi.fn(async () => new Response(JSON.stringify({ ...invoice, status: 'paid', amount_paid }))));
    render(<InvoicePage />);
    await screen.findByText('TEST-INVOICE');
    const shown = screen.queryByText('Balance Due') !== null;
    cleanup();
    return shown;
  };
  expect(await show(400)).toBe(true); // before M700: only the part paid online was recorded
  expect(await show(1000)).toBe(false);
});

it('renders the due calendar date and retains the existing created timestamp display on the merchant list', async () => {
  vi.stubGlobal('fetch', vi.fn(async () => new Response(JSON.stringify({ invoices: [invoice] }))));
  render(<InvoicesPage />);
  const row = (await screen.findByText('TEST-INVOICE')).closest('tr')!;
  expect(within(row).getByText('23 Dec 2026')).toBeTruthy();
  expect(within(row).getByText(new Date(invoice.created_at).toLocaleDateString())).toBeTruthy();
});
