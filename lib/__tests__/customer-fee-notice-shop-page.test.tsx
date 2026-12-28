// @vitest-environment jsdom
/**
 * Fee pass-on S31: the shop's own Notifications page does not list the payment fee notice's
 * bookkeeping rows (the "started" and result rows staff use to decide who has been told), and
 * never asks for `failed_reason`. The shop gets the notice itself as an email and a dashboard alert.
 *
 * The real page, rendered with the browser Supabase client mocked to record the query it builds.
 */
import { afterEach, describe, expect, it, vi } from 'vitest';
import { cleanup, render, screen, waitFor } from '@testing-library/react';

const q = vi.hoisted(() => ({ calls: [] as Array<[string, unknown[]]> }));

vi.mock('@/components/dashboard/DashboardProvider', () => ({ useBusiness: () => ({ id: 'biz-1' }) }));
vi.mock('@/components/dashboard/PageHelp', () => ({ PageHelp: () => null }));
vi.mock('@/lib/supabase/client', () => ({
  createClient: () => ({
    from: (table: string) => {
      q.calls.push(['from', [table]]);
      const chain: Record<string, unknown> = {};
      for (const m of ['select', 'eq', 'not', 'is', 'order', 'range']) {
        chain[m] = (...args: unknown[]) => { q.calls.push([m, args]); return chain; };
      }
      chain.then = (resolve: (v: unknown) => unknown) => resolve({
        data: [{ id: 'n1', business_id: 'biz-1', subject: 'Booking confirmed', body: 'See you soon', type: 'booking_confirmation', channel: 'whatsapp', status: 'sent', read_at: null, created_at: new Date().toISOString() }],
        count: 1, error: null,
      });
      return chain;
    },
  }),
}));

import NotificationsPage from '@/app/dashboard/notifications/page';
import { CUSTOMER_FEE_NOTICE_KIND } from '@/lib/payments/customerFeeNotice';

afterEach(() => { cleanup(); q.calls.length = 0; });

describe("the shop's Notifications page and the payment fee notice", () => {
  it('leaves out the notice bookkeeping rows and never asks for failed_reason', async () => {
    render(<NotificationsPage />);
    await waitFor(() => expect(screen.getByText('Booking confirmed')).toBeTruthy());
    expect(q.calls.find(([m]) => m === 'from')![1]).toEqual(['notifications']);
    expect(q.calls).toContainEqual(['eq', ['business_id', 'biz-1']]);
    expect(q.calls).toContainEqual(['not', ['metadata', 'cs', JSON.stringify({ kind: CUSTOMER_FEE_NOTICE_KIND })]]);
    const columns = String(q.calls.find(([m]) => m === 'select')![1][0]);
    expect(columns).not.toContain('*');
    expect(columns).not.toContain('failed_reason');
    expect(columns).not.toContain('metadata');
  });
});
