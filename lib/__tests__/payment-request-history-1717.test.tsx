// @vitest-environment jsdom
/**
 * #1717: the Payment Requests history list. bookings and payments are linked
 * both ways (payments.booking_id, bookings.payment_id), so an embed that does
 * not name the link is ambiguous and PostgREST refuses it (PGRST201, HTTP 300).
 * The stub below refuses it the same way. Renders the real page; only the
 * database client and dashboard context are stubbed.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { cleanup, render, screen } from '@testing-library/react';

const m = vi.hoisted(() => ({
  selects: [] as string[],
  rows: [] as unknown[],
  fail: false,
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
        if (m.fail) return resolve({ data: null, error: { code: '500', message: 'down' } });
        if (table === 'bookings' && /(^|[ ,])payments\(/.test(cols)) {
          return resolve({ data: null, error: { code: 'PGRST201', message: 'Could not embed because more than one relationship was found for bookings and payments' } });
        }
        return resolve({ data: m.rows, error: null });
      };
      return q;
    },
    channel: () => { const c = { on: () => c, subscribe: () => c }; return c; },
    removeChannel: () => undefined,
  }),
}));

import PaymentRequestPage from '@/app/dashboard/payment-request/page';

beforeEach(() => {
  m.selects = [];
  m.fail = false;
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

  it('no requests yet still shows the empty state', async () => {
    m.rows = [];
    render(<PaymentRequestPage />);
    expect(await screen.findByText('No payment requests yet')).toBeTruthy();
    expect(screen.queryByRole('alert')).toBeNull();
  });
});
