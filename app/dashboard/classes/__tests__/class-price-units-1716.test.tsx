// @vitest-environment jsdom
/**
 * #1716: class prices are whole currency units, like every other service price (the Services
 * page, the WhatsApp flows and checkout use services.price as-is). The Classes page used to
 * multiply by 100 on save and divide on display, so customers were offered 100× the price.
 * Renders the real page: the price shown, the edit form, and what create and edit send.
 */
import React from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';

vi.mock('@/components/dashboard/DashboardProvider', () => ({
  useBusiness: () => ({ id: 'biz-1', name: 'Yoga Place', slug: 'yoga', country_code: 'NG', category: 'fitness' }),
  useDashboard: () => ({ isImpersonating: false }),
}));
vi.mock('@/components/dashboard/PageHelp', () => ({ PageHelp: () => null }));
vi.mock('@/components/dashboard/EmptyState', () => ({ default: () => null }));

const CLASS = { id: 'cls-1', name: 'Morning Yoga', description: null, price: 10000, duration_minutes: 60, max_capacity: 10, is_active: true, is_class: true };
vi.mock('@/lib/supabase/client', () => ({
  createClient: () => {
    let table = '';
    const chain: Record<string, unknown> = {};
    for (const m of ['select', 'eq', 'neq', 'is', 'in', 'or', 'gte', 'lte', 'order', 'limit']) chain[m] = () => chain;
    chain.maybeSingle = async () => ({ data: null, error: null });
    chain.single = async () => ({ data: null, error: null });
    chain.then = (r: (v: unknown) => unknown) => Promise.resolve({ data: table === 'services' ? [CLASS] : [], error: null }).then(r);
    return { from: (t: string) => { table = t; return chain; } };
  },
}));

const SESSION = { id: 's-1', service_id: 'cls-1', business_id: 'biz-1', recurrence_rule_id: null, date: '2027-01-02', start_time: '09:00', end_time: '10:00',
  staff_id: null, location_id: null, capacity: 10, status: 'scheduled', cancellation_reason: null, created_at: '2026-12-31T00:00:00Z',
  attendee_count: 0, services: { id: 'cls-1', name: 'Morning Yoga', price: 10000, duration_minutes: 60 } };
const calls: Array<{ url: string; method: string; body: Record<string, unknown> }> = [];
beforeEach(() => {
  calls.length = 0;
  vi.stubGlobal('fetch', vi.fn(async (url: string, init?: RequestInit) => {
    calls.push({ url: String(url), method: init?.method || 'GET', body: init?.body ? JSON.parse(String(init.body)) : {} });
    const data = String(url).startsWith('/api/classes/sessions/s-1') ? { ...SESSION, attendees: [] }
      : String(url).startsWith('/api/classes/sessions?') ? [SESSION] : [];
    return new Response(JSON.stringify({ data, success: true }), { status: 200, headers: { 'Content-Type': 'application/json' } });
  }));
});
afterEach(() => { cleanup(); vi.unstubAllGlobals(); });

async function renderPage() {
  const { default: ClassesPage } = await import('@/app/dashboard/classes/page');
  render(<ClassesPage />);
  await screen.findByText('Morning Yoga');
}

describe('#1716 Classes page prices are whole currency units', () => {
  it('shows the stored price as it is', async () => {
    await renderPage();
    expect(screen.getByText(/10,000/)).toBeTruthy();
    expect(screen.queryByText(/₦100(\.00)?$/)).toBeNull();
  });

  it('edit opens with the stored price and saves what the merchant typed', async () => {
    await renderPage();
    fireEvent.click(screen.getByLabelText('Class actions'));
    fireEvent.click(screen.getByRole('button', { name: 'Edit Class' }));
    await screen.findByRole('heading', { name: 'Edit Class' });
    const price = screen.getByDisplayValue('10000') as HTMLInputElement;
    fireEvent.change(price, { target: { value: '12500' } });
    fireEvent.click(screen.getByText('Save Changes'));
    await waitFor(() => expect(calls.some(c => c.method === 'PATCH')).toBe(true));
    expect(calls.find(c => c.method === 'PATCH')!.body.price).toBe(12500);
  });

  it('create sends the price the merchant typed', async () => {
    await renderPage();
    fireEvent.click(screen.getByRole('button', { name: 'Create Class' }));
    fireEvent.change(screen.getByPlaceholderText('e.g. Morning Yoga'), { target: { value: 'Evening Pilates' } });
    fireEvent.change(screen.getByPlaceholderText('0.00'), { target: { value: '2500' } });
    const buttons = screen.getAllByRole('button', { name: 'Create Class' });
    fireEvent.click(buttons[buttons.length - 1]);
    await waitFor(() => expect(calls.some(c => c.url.includes('/api/classes/create'))).toBe(true));
    expect(calls.find(c => c.url.includes('/api/classes/create'))!.body.price).toBe(2500);
  });

  it('the session detail shows the stored price as it is', async () => {
    await renderPage();
    fireEvent.click(screen.getByRole('button', { name: 'Upcoming Sessions' }));
    fireEvent.click((await screen.findByText('Scheduled')).closest('tr')!);
    await waitFor(() => expect(calls.some(c => c.url.startsWith('/api/classes/sessions/s-1'))).toBe(true));
    expect(await screen.findByText(/10,000/)).toBeTruthy();
  });
});

describe('#1716 class prices save as whole units', () => {
  it('a typed fraction is rounded, as on the Services page (services.price is an integer)', async () => {
    await renderPage();
    fireEvent.click(screen.getByLabelText('Class actions'));
    fireEvent.click(screen.getByRole('button', { name: 'Edit Class' }));
    await screen.findByRole('heading', { name: 'Edit Class' });
    fireEvent.change(screen.getByDisplayValue('10000'), { target: { value: '2499.6' } });
    fireEvent.click(screen.getByText('Save Changes'));
    await waitFor(() => expect(calls.some(c => c.method === 'PATCH')).toBe(true));
    expect(calls.find(c => c.method === 'PATCH')!.body.price).toBe(2500);
  });
});
