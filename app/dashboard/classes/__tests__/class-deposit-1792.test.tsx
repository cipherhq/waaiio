// @vitest-environment jsdom
/**
 * #1792: classes get the Services "deposit / pay at booking" setting on the Classes page (F1–F4).
 * Renders the real page: the create and edit fields, their label, tooltip and hint, the Services deposit rule,
 * and the list line, in the business's own currency (Nigeria and the US).
 */
import React from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';

const h = vi.hoisted(() => ({ country: 'NG', cls: {} as Record<string, unknown> }));
vi.mock('@/components/dashboard/DashboardProvider', () => ({
  useBusiness: () => ({ id: 'biz-1', name: 'Yoga Place', slug: 'yoga', country_code: h.country, category: 'fitness' }),
  useDashboard: () => ({ isImpersonating: false }),
}));
vi.mock('@/components/dashboard/PageHelp', () => ({ PageHelp: () => null }));
vi.mock('@/components/dashboard/EmptyState', () => ({ default: () => null }));
vi.mock('@/components/dashboard/Tooltip', () => ({ Tooltip: ({ text }: { text: string }) => <span data-testid="tip">{text}</span> }));
vi.mock('@/lib/supabase/client', () => ({
  createClient: () => {
    let table = '';
    const chain: Record<string, unknown> = {};
    for (const m of ['select', 'eq', 'neq', 'is', 'in', 'or', 'gte', 'lte', 'order', 'limit']) chain[m] = () => chain;
    chain.maybeSingle = async () => ({ data: null, error: null });
    chain.single = async () => ({ data: null, error: null });
    chain.then = (r: (v: unknown) => unknown) => Promise.resolve({ data: table === 'services' ? [h.cls] : [], error: null }).then(r);
    return { from: (t: string) => { table = t; return chain; } };
  },
}));

const BASE = { id: 'cls-1', name: 'Morning Yoga', description: null, price: 1000, duration_minutes: 60, max_capacity: 10, is_active: true, is_class: true };
const TIP = 'Amount each customer pays upfront for every spot they book. Set it to the class price to take full payment at booking.';
const calls: Array<{ url: string; method: string; body: Record<string, unknown> }> = [];
beforeEach(() => {
  calls.length = 0;
  h.country = 'NG';
  h.cls = { ...BASE, deposit_amount: 0, price_is_variable: false };
  vi.stubGlobal('fetch', vi.fn(async (url: string, init?: RequestInit) => {
    calls.push({ url: String(url), method: init?.method || 'GET', body: init?.body ? JSON.parse(String(init.body)) : {} });
    return new Response(JSON.stringify({ data: [], success: true }), { status: 200, headers: { 'Content-Type': 'application/json' } });
  }));
});
afterEach(() => { cleanup(); vi.unstubAllGlobals(); });

async function renderPage() {
  const { default: ClassesPage } = await import('@/app/dashboard/classes/page');
  render(<ClassesPage />);
  await screen.findByText('Morning Yoga');
}
async function openCreate() {
  await renderPage();
  fireEvent.click(screen.getByRole('button', { name: 'Create Class' }));
  fireEvent.change(screen.getByPlaceholderText('e.g. Morning Yoga'), { target: { value: 'Evening Pilates' } });
}
function submitCreate() {
  const buttons = screen.getAllByRole('button', { name: 'Create Class' });
  fireEvent.click(buttons[buttons.length - 1]);
}
async function openEdit() {
  await renderPage();
  fireEvent.click(screen.getByLabelText('Class actions'));
  fireEvent.click(screen.getByRole('button', { name: 'Edit Class' }));
  await screen.findByRole('heading', { name: 'Edit Class' });
}
const createCall = () => calls.find(c => c.url.includes('/api/classes/create'));

describe('#1792 Create Class: deposit per spot (F1, F3)', () => {
  it('Nigeria: labelled "Deposit per spot (₦)" with the class.deposit tooltip and the 0 hint', async () => {
    await openCreate();
    expect(screen.getByText(/Deposit per spot \(₦\)/)).toBeTruthy();
    expect(screen.getAllByTestId('tip').map(t => t.textContent)).toContain(TIP);
    expect(screen.getByText('0 = no deposit required')).toBeTruthy();
  });

  it('US: labelled "Deposit per spot ($)"', async () => {
    h.country = 'US';
    await openCreate();
    expect(screen.getByText(/Deposit per spot \(\$\)/)).toBeTruthy();
  });

  it('sends the deposit in whole units, rounded as Price is', async () => {
    await openCreate();
    fireEvent.change(screen.getByPlaceholderText('0'), { target: { value: '1000' } });
    fireEvent.change(screen.getByPlaceholderText('Enter deposit'), { target: { value: '499.6' } });
    submitCreate();
    await waitFor(() => expect(createCall()).toBeTruthy());
    expect(createCall()!.body).toMatchObject({ price: 1000, depositAmount: 500 });
  });

  it('empty deposit sends 0', async () => {
    await openCreate();
    fireEvent.change(screen.getByPlaceholderText('0'), { target: { value: '1000' } });
    submitCreate();
    await waitFor(() => expect(createCall()).toBeTruthy());
    expect(createCall()!.body.depositAmount).toBe(0);
  });

  it('a deposit above the (fixed) price is refused with the Services message and nothing is sent', async () => {
    await openCreate();
    fireEvent.change(screen.getByPlaceholderText('0'), { target: { value: '1000' } });
    fireEvent.change(screen.getByPlaceholderText('Enter deposit'), { target: { value: '1500' } });
    submitCreate();
    expect(await screen.findByText('For fixed-price services and appointments, the deposit cannot exceed the price.')).toBeTruthy();
    expect(createCall()).toBeUndefined();
  });

  it('a free class accepts only 0', async () => {
    await openCreate();
    fireEvent.change(screen.getByPlaceholderText('0'), { target: { value: '0' } });
    fireEvent.change(screen.getByPlaceholderText('Enter deposit'), { target: { value: '100' } });
    submitCreate();
    expect(await screen.findByText(/cannot exceed the price/)).toBeTruthy();
    expect(createCall()).toBeUndefined();
  });
});

describe('#1792 Edit Class and the list (F2, F3, F4)', () => {
  it('edit pre-fills the stored deposit and saves the new one', async () => {
    h.cls = { ...BASE, deposit_amount: 300, price_is_variable: false };
    await openEdit();
    expect(screen.getByText(/Deposit per spot \(₦\)/)).toBeTruthy();
    const deposit = screen.getByDisplayValue('300');
    fireEvent.change(deposit, { target: { value: '400' } });
    fireEvent.click(screen.getByText('Save Changes'));
    await waitFor(() => expect(calls.some(c => c.method === 'PATCH')).toBe(true));
    expect(calls.find(c => c.method === 'PATCH')!.body).toMatchObject({ price: 1000, depositAmount: 400 });
  });

  it('a fixed-price class: a deposit above the price is refused and nothing is sent', async () => {
    await openEdit();
    fireEvent.change(screen.getByPlaceholderText('Enter deposit'), { target: { value: '1200' } });
    fireEvent.click(screen.getByText('Save Changes'));
    expect(await screen.findByText(/cannot exceed the price/)).toBeTruthy();
    expect(calls.some(c => c.method === 'PATCH')).toBe(false);
  });

  it('a variable-price class (set on the Services page) accepts a deposit above its price', async () => {
    h.cls = { ...BASE, deposit_amount: 0, price_is_variable: true };
    await openEdit();
    fireEvent.change(screen.getByPlaceholderText('Enter deposit'), { target: { value: '1500' } });
    fireEvent.click(screen.getByText('Save Changes'));
    await waitFor(() => expect(calls.some(c => c.method === 'PATCH')).toBe(true));
    expect(calls.find(c => c.method === 'PATCH')!.body.depositAmount).toBe(1500);
  });

  it('the list shows "Deposit: <amount> per spot" in the business currency (Nigeria)', async () => {
    h.cls = { ...BASE, deposit_amount: 500, price_is_variable: false };
    await renderPage();
    expect(screen.getByText(/Deposit: ₦500(\.00)? per spot/)).toBeTruthy();
  });

  it('the list shows "Deposit: <amount> per spot" in the business currency (US)', async () => {
    h.country = 'US';
    h.cls = { ...BASE, deposit_amount: 500, price_is_variable: false };
    await renderPage();
    expect(screen.getByText(/Deposit: \$500(\.00)? per spot/)).toBeTruthy();
  });

  it('no deposit: no deposit line', async () => {
    await renderPage();
    expect(screen.queryByText(/per spot/)).toBeNull();
  });
});
