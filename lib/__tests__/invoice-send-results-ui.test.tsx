// @vitest-environment jsdom
import React from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';

const mock = vi.hoisted(() => ({ fetch: vi.fn(), invoices: [] as Record<string, unknown>[] }));
vi.mock('@/components/dashboard/DashboardProvider', () => ({ useDashboard: () => ({ userId: 'owner', business: { id: 'biz', owner_id: 'owner', country_code: 'NG', name: 'Synthetic Shop', logo_url: 'synthetic-logo' } }) }));
vi.mock('@/lib/supabase/client', () => ({ createClient: () => ({}) }));
vi.mock('@/lib/countries', () => ({ loadCountries: async () => [] }));
vi.mock('@/components/dashboard/PageHelp', () => ({ PageHelp: () => null }));
vi.mock('@/components/ui/PlacesAutocomplete', () => ({ default: () => null }));
vi.mock('@/components/dashboard/CsvExportButton', () => ({ CsvExportButton: () => null }));
vi.mock('@/components/dashboard/ItemTaxFields', () => ({ ItemTaxFields: () => null }));
vi.mock('@/components/dashboard/TaxRateInput', () => ({ TaxRateInput: () => null }));
vi.mock('@/components/auth/PhoneInput', () => ({ PhoneInput: () => null }));

import InvoicesPage from '@/app/dashboard/invoices/page';

function invoice(id: string) {
  return { id, reference_code: `INV-${id}`, customer_name: `Buyer ${id}`, customer_phone: '+2348012340000',
    customer_email: 'buyer@example.invalid', total_amount: 1000, currency: 'NGN', status: 'draft',
    tax_snapshot: null, tax_terms_locked_at: '2026-12-19T00:00:00.000Z',
    created_at: '2026-12-19T00:00:00.000Z', due_date: null, invoice_items: [] };
}
const response = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status });
function useSend(outcome: (id: string) => Promise<Response> | Response) {
  mock.fetch.mockImplementation(async (url: string, options?: RequestInit) => {
    if (url.startsWith('/api/invoices?')) return response({ invoices: mock.invoices });
    if (url === '/api/invoices/send') return outcome(JSON.parse(String(options?.body)).invoice_id);
    throw new Error('Unexpected test request');
  });
}
const sendCalls = () => mock.fetch.mock.calls.filter(([url]) => url === '/api/invoices/send');

beforeEach(() => { mock.invoices = [invoice('1')]; mock.fetch.mockReset(); vi.stubGlobal('fetch',mock.fetch); });
afterEach(() => { cleanup(); vi.unstubAllGlobals(); });

async function openSingle() {
  render(<InvoicesPage />);
  const row = (await screen.findByText('INV-1')).closest('tr')!;
  expect(within(row).queryByRole('button',{name:'Edit'})).toBeNull();
  fireEvent.click(within(row).getByRole('button',{name:/^Send$/}));
  const modal = (await screen.findByRole('heading',{name:'Send Invoice'})).parentElement!;
  fireEvent.click(within(modal).getByRole('button',{name:/^Send$/}));
  return modal;
}

describe('Invoice dashboard delivery results and deliberate retries', () => {
  it('counts a normal accepted result, closes the modal and permits locked draft Send without Edit', async () => {
    useSend(() => response({ success: true }));
    await openSingle();
    await screen.findByText('Invoice sent');
    expect(screen.queryByRole('heading',{name:'Send Invoice'})).toBeNull();
    expect(sendCalls()).toHaveLength(1);
    expect(JSON.parse(String(sendCalls()[0][1]?.body))).toMatchObject({ invoice_id:'1', expected_tax_snapshot:null });
  });

  it.each(['uncertain', 'network', 'malformed', 'server500'])('normal %s result keeps the merchant informed before deliberate resend', async kind => {
    useSend(() => {
      if (kind === 'network') throw new Error('synthetic connection loss');
      if (kind === 'malformed') return new Response('invalid-json');
      if (kind === 'server500') return response({error:'Generic server error'},500);
      return response({success:false, wa_delivery_uncertain:true});
    });
    const modal=await openSingle();
    await screen.findByText(/check with the recipient before resending/i);
    expect(screen.getByRole('heading',{name:'Send Invoice'})).toBeTruthy();
    await waitFor(()=>expect((within(modal).getByRole('button',{name:/^Send$/}) as HTMLButtonElement).disabled).toBe(false));
    expect(sendCalls()).toHaveLength(1);
  });

  it('uses actual success for bulk totals, handles every distinct failed/uncertain result once and clears the busy state', async () => {
    mock.invoices = ['1','2','3','4','5'].map(invoice);
    useSend(id => {
      if (id==='1') return response({success:true});
      if (id==='2') return response({success:false,wa_delivery_uncertain:true});
      if (id==='3') throw new Error('synthetic connection loss');
      if (id==='4') return new Response('invalid-json');
      return response({success:false,error:'Not eligible'});
    });
    render(<InvoicesPage />);
    await screen.findByText('INV-1');
    fireEvent.click(screen.getAllByRole('checkbox')[0]);
    fireEvent.click(screen.getByRole('button',{name:'Send All'}));
    await screen.findByText('Sent 1 of 5 invoices. 3 unconfirmed. Check with recipients before resending. Review remaining drafts.');
    expect(sendCalls().map(call=>JSON.parse(String(call[1]?.body)).invoice_id).sort()).toEqual(['1','2','3','4','5']);
    await waitFor(()=>expect(screen.queryByRole('button',{name:'Sending...'})).toBeNull());
    // Selecting again does not auto-send and the explicit action is available for merchant review.
    fireEvent.click(screen.getAllByRole('checkbox')[0]);
    expect((screen.getByRole('button',{name:'Send All'}) as HTMLButtonElement).disabled).toBe(false);
    expect(sendCalls()).toHaveLength(5);
  });
});
