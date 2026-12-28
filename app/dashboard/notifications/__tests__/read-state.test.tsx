// @vitest-environment jsdom

/**
 * M620: the Notifications page reads its read/unread state from read_at, not from the delivery
 * status. A 'delivered' row the merchant has not opened is unread; opening it marks it read
 * through POST /api/notifications/mark-read; "Unread only" filters on read_at IS NULL.
 */
import React from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';

const h = vi.hoisted(() => ({
  rows: [] as Record<string, any>[],
  queries: [] as Array<Array<[string, string, unknown]>>,
}));

vi.mock('@/components/dashboard/DashboardProvider', () => ({ useBusiness: () => ({ id: 'biz-1', name: 'Biz' }) }));
vi.mock('@/lib/supabase/client', () => ({
  createClient: () => ({
    from: () => {
      const filters: Array<[string, string, unknown]> = [];
      const q: any = {};
      for (const m of ['select', 'order', 'range']) q[m] = () => q;
      q.eq = (col: string, val: unknown) => { filters.push(['eq', col, val]); return q; };
      q.is = (col: string, val: unknown) => { filters.push(['is', col, val]); return q; };
      q.not = (col: string, op: string, val: unknown) => { filters.push(['not', `${col} ${op}`, val]); return q; };
      q.update = () => { throw new Error('the page must not write notifications directly'); };
      q.then = (resolve: any) => {
        h.queries.push(filters);
        const data = h.rows.filter(r => filters.every(([kind, c, v]) => (kind === 'eq' ? r[c] === v : kind === 'is' ? (r[c] ?? null) === v : true)));
        return Promise.resolve({ data, count: data.length, error: null }).then(resolve);
      };
      return q;
    },
  }),
}));

import NotificationsPage from '../page';

const fetchMock = vi.fn();

function row(id: string, subject: string, read_at: string | null, status = 'delivered') {
  return { id, business_id: 'biz-1', subject, body: `${subject} body`, type: 'payment', channel: 'whatsapp', status, read_at, created_at: new Date().toISOString() };
}

/** The subject line is font-semibold while unread and font-medium once read. */
const isShownUnread = (subject: string) => screen.getByText(subject).className.includes('font-semibold');

beforeEach(() => {
  fetchMock.mockReset();
  fetchMock.mockResolvedValue({ ok: true, json: async () => ({ updated: 1 }) });
  vi.stubGlobal('fetch', fetchMock);
});
afterEach(() => { cleanup(); vi.unstubAllGlobals(); h.rows = []; h.queries = []; });

describe('Notifications page read state (M620)', () => {
  it("a delivered row the merchant has not opened shows unread; a row with read_at shows read", async () => {
    h.rows = [row('n-1', 'Payment received A', null, 'delivered'), row('n-2', 'Payment received B', '2026-12-14T10:00:00Z', 'delivered')];
    render(<NotificationsPage />);
    await screen.findByText('Payment received A');
    expect(isShownUnread('Payment received A')).toBe(true);
    expect(isShownUnread('Payment received B')).toBe(false);
    expect((screen.getByRole('button', { name: 'Mark all as read' }) as HTMLButtonElement).disabled).toBe(false);
  });

  it('opening an unread row posts its id to the mark-read route and shows it read', async () => {
    h.rows = [row('n-1', 'Payment received A', null)];
    render(<NotificationsPage />);
    fireEvent.click(await screen.findByText('Payment received A'));
    await waitFor(() => expect(isShownUnread('Payment received A')).toBe(false));
    expect(fetchMock).toHaveBeenCalledTimes(1);
    const [url, init] = fetchMock.mock.calls[0];
    expect(url).toBe('/api/notifications/mark-read');
    expect(init.method).toBe('POST');
    expect(JSON.parse(init.body)).toEqual({ businessId: 'biz-1', ids: ['n-1'] });
  });

  it('opening a row that is already read sends nothing', async () => {
    h.rows = [row('n-2', 'Payment received B', '2026-12-14T10:00:00Z')];
    render(<NotificationsPage />);
    fireEvent.click(await screen.findByText('Payment received B'));
    await screen.findByText('Payment received B body');
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('when the route refuses, the row stays unread', async () => {
    fetchMock.mockResolvedValue({ ok: false, status: 403, json: async () => ({}) });
    h.rows = [row('n-1', 'Payment received A', null)];
    render(<NotificationsPage />);
    fireEvent.click(await screen.findByText('Payment received A'));
    await waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(1));
    expect(isShownUnread('Payment received A')).toBe(true);
  });

  it('"Mark all as read" posts all: true for the business and shows every row read', async () => {
    h.rows = [row('n-1', 'Payment received A', null), row('n-3', 'Payment received C', null, 'sent')];
    render(<NotificationsPage />);
    await screen.findByText('Payment received A');
    fireEvent.click(screen.getByRole('button', { name: 'Mark all as read' }));
    await waitFor(() => expect(isShownUnread('Payment received A')).toBe(false));
    expect(isShownUnread('Payment received C')).toBe(false);
    expect(JSON.parse(fetchMock.mock.calls[0][1].body)).toEqual({ businessId: 'biz-1', all: true });
    expect((screen.getByRole('button', { name: 'Mark all as read' }) as HTMLButtonElement).disabled).toBe(true);
  });

  it('"Unread only" filters on read_at IS NULL, not on status', async () => {
    h.rows = [row('n-1', 'Payment received A', null), row('n-2', 'Payment received B', '2026-12-14T10:00:00Z')];
    render(<NotificationsPage />);
    await screen.findByText('Payment received B');
    fireEvent.click(screen.getByRole('button', { name: 'Unread only' }));
    await waitFor(() => expect(screen.queryByText('Payment received B')).toBeNull());
    expect(screen.getByText('Payment received A')).toBeTruthy();
    const last = h.queries.at(-1)!;
    expect(last).toContainEqual(['is', 'read_at', null]);
    expect(last).toContainEqual(['eq', 'business_id', 'biz-1']);
    // Never a delivery-status filter. (The payment fee notice's bookkeeping rows are left out by
    // their metadata, which is not a read-state filter.)
    expect(last.some(([kind, c]) => kind === 'not' && String(c).startsWith('status'))).toBe(false);
    expect(last).toContainEqual(['not', 'metadata cs', JSON.stringify({ kind: 'customer_fee_notice' })]);
  });
});
