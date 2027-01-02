// @vitest-environment jsdom
/**
 * #1717: the Payment Requests history list. bookings and payments are linked
 * both ways (payments.booking_id, bookings.payment_id), so an embed that does
 * not name the link is ambiguous and PostgREST refuses it (PGRST201, HTTP 300).
 * The stub below refuses it the same way. Renders the real page; only the
 * database client and dashboard context are stubbed.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, cleanup, render, screen, within } from '@testing-library/react';

const m = vi.hoisted(() => ({
  selects: [] as string[],
  rows: [] as unknown[],
  fail: false,
  // Optional per-read plan for bookings reads: fail or not, and a delay in ms.
  plan: [] as Array<{ fail: boolean; ms: number }>,
  onUpdate: null as null | (() => void),
}));

vi.mock('@/components/dashboard/DashboardProvider', () => ({
  useBusiness: () => ({ id: 'biz-1', name: 'TestBiz', country_code: 'NG' }),
}));
vi.mock('@/components/dashboard/PageHelp', () => ({ PageHelp: () => null }));
vi.mock('@/components/dashboard/ConsentedCustomerPicker', () => ({ ConsentedCustomerPicker: () => null }));
vi.mock('@/lib/supabase/client', () => ({
  createClient: () => ({
    from: (table: string) => {
      const q: Record<string, unknown> = {};
      let cols = '';
      for (const k of ['eq', 'order', 'limit']) q[k] = () => q;
      q.select = (c: string) => { cols = c; m.selects.push(`${table}: ${c}`); return q; };
      q.then = (resolve: (v: unknown) => void) => {
        const step = table === 'bookings' ? m.plan.shift() : undefined;
        if (step) {
          const v = step.fail ? { data: null, error: { code: '500', message: 'down' } } : { data: m.rows, error: null };
          setTimeout(() => resolve(v), step.ms);
          return;
        }
        if (m.fail) return resolve({ data: null, error: { code: '500', message: 'down' } });
        if (table === 'bookings' && /(^|[ ,])payments\(/.test(cols)) {
          return resolve({ data: null, error: { code: 'PGRST201', message: 'Could not embed because more than one relationship was found for bookings and payments' } });
        }
        return resolve({ data: m.rows, error: null });
      };
      return q;
    },
    channel: () => {
      const c = { on: (_e: string, _f: unknown, cb: () => void) => { m.onUpdate = cb; return c; }, subscribe: () => c };
      return c;
    },
    removeChannel: () => undefined,
  }),
}));

import PaymentRequestPage from '@/app/dashboard/payment-request/page';

beforeEach(() => {
  m.selects = [];
  m.fail = false;
  m.plan = [];
  m.onUpdate = null;
  m.rows = [{
    id: 'bk-1', reference_code: 'PAY-1', guest_name: 'Ada', guest_phone: '2348000000001', total_amount: 2000,
    status: 'pending', notes: 'Hair', created_at: '2026-12-31T10:00:00Z', channel: 'whatsapp', payment_source: 'payment_request',
    payments: [{ status: 'success', gateway: 'paystack' }],
  }];
});
afterEach(cleanup);

describe('Payment Requests history (#1717)', () => {
  it('names the bookings-payments link, so sent requests load and show', async () => {
    render(<PaymentRequestPage />);
    expect(await screen.findByText('Ada')).toBeTruthy();
    expect(screen.queryByText('No payment requests yet')).toBeNull();
    expect(m.selects.find(s => s.startsWith('bookings:'))).toContain('payments!payments_reservation_id_fkey(status, gateway)');
  });

  it('a failed read shows an error, not "No payment requests yet"', async () => {
    m.fail = true;
    render(<PaymentRequestPage />);
    expect((await screen.findByRole('alert')).textContent).toContain('Failed to load payments');
    expect(screen.queryByText('No payment requests yet')).toBeNull();
  });

  it('a failed refresh keeps the loaded list on screen, with the error above it', async () => {
    render(<PaymentRequestPage />);
    expect(await screen.findByText('Ada')).toBeTruthy();
    m.fail = true;
    await act(async () => { m.onUpdate?.(); });
    expect((await screen.findByRole('alert')).textContent).toContain('Failed to load payments');
    expect(screen.getByText('Ada')).toBeTruthy();
  });

  it('an older failed load that finishes last does not override a newer successful one', async () => {
    render(<PaymentRequestPage />);
    expect(await screen.findByText('Ada')).toBeTruthy();
    m.plan = [{ fail: true, ms: 40 }, { fail: false, ms: 0 }];
    await act(async () => { m.onUpdate?.(); m.onUpdate?.(); });
    await act(async () => { await new Promise(r => setTimeout(r, 80)); });
    expect(screen.queryByRole('alert')).toBeNull();
    expect(screen.getByText('Ada')).toBeTruthy();
  });

  it.each([
    ['success', 'Paid'],
    ['failed', 'Failed'],
    ['refunded', 'Refunded'],
    ['pending', 'Pending'],
  ])('a %s payment shows "%s" (payment_status enum)', async (status, label) => {
    m.rows = [{ ...(m.rows[0] as object), created_at: new Date().toISOString(), payments: [{ status, gateway: 'paystack' }] }];
    render(<PaymentRequestPage />);
    const row = (await screen.findByText('Ada')).closest('tr') as HTMLElement;
    expect(within(row).getByText(label)).toBeTruthy();
  });

  it('a failed attempt followed by a successful retry shows "Paid"', async () => {
    m.rows = [{ ...(m.rows[0] as object), created_at: new Date().toISOString(), payments: [{ status: 'failed', gateway: 'paystack' }, { status: 'success', gateway: 'paystack' }] }];
    render(<PaymentRequestPage />);
    const row = (await screen.findByText('Ada')).closest('tr') as HTMLElement;
    expect(within(row).getByText('Paid')).toBeTruthy();
  });

  it('no requests yet still shows the empty state', async () => {
    m.rows = [];
    render(<PaymentRequestPage />);
    expect(await screen.findByText('No payment requests yet')).toBeTruthy();
    expect(screen.queryByRole('alert')).toBeNull();
  });
});
