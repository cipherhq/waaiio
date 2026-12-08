// @vitest-environment jsdom
/**
 * Own-number S6b: the Pending Transfers page shows when each held transfer goes away (Owner Card A,
 * 2026-12-08, wording approved as written). Rendered with the real page; the list API is faked at fetch.
 */
import React from 'react';
import { cleanup, render, screen } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const h = vi.hoisted(() => ({ business: { id: 'biz-1', timezone: 'Africa/Lagos' } as Record<string, unknown>, transfers: [] as Record<string, unknown>[] }));
vi.mock('@/components/dashboard/DashboardProvider', () => ({ useBusiness: () => h.business }));
vi.mock('@/components/dashboard/PageHelp', () => ({ PageHelp: () => null }));

import PendingTransfersPage from '@/app/dashboard/payments/pending/page';

const NOTE = 'Because your WhatsApp number changed, some bank transfers are kept here for 7 days instead of expiring. Each one shows the exact date and time it will be removed. Check your bank and confirm or reject them before then. After that date they are cancelled automatically.';
const row = (over: Record<string, unknown>) => ({
  id: `t-${Math.random()}`, booking_id: 'b', order_id: null, invoice_id: null, reservation_id: null, customer_phone: '+2348012345678',
  customer_name: 'Ada', expected_amount: 500000, currency: 'NGN', reference_code: 'WA-1', proof_type: null, proof_text: null, proof_image_url: null,
  status: 'pending', confirmed_at: null, rejected_reason: null, created_at: '2026-12-01T09:00:00Z',
  expires_at: '2026-12-02T09:00:00Z', held_until: null, ...over,
});

beforeEach(() => {
  h.business = { id: 'biz-1', timezone: 'Africa/Lagos' };
  vi.stubGlobal('fetch', vi.fn(async () => ({ ok: true, json: async () => ({ transfers: h.transfers }) })));
});
afterEach(() => { cleanup(); vi.unstubAllGlobals(); });

describe('Pending Transfers page — own-number hold', () => {
  it('a held row shows "Until {date}" in the shop\'s time zone with its name, the approved label, and never "Expired"; the note shows', async () => {
    h.transfers = [row({ reference_code: 'WA-HELD', held_until: '2026-12-15T13:30:00Z' })];
    render(<PendingTransfersPage />);
    // 13:30 UTC is 14:30 in Lagos (UTC+1).
    const date = new Intl.DateTimeFormat('en-GB', { day: 'numeric', month: 'short', year: 'numeric', hour: 'numeric', minute: '2-digit', timeZoneName: 'short', timeZone: 'Africa/Lagos' })
      .format(new Date('2026-12-15T13:30:00Z'));
    expect(date).toMatch(/^15 Dec 2026, 14:30 (WAT|GMT\+1)$/);
    expect(await screen.findByText(`Until ${date}`)).toBeTruthy();
    expect(screen.getByText(`Unconfirmed transfer — check your bank. You can confirm or reject it until ${date}.`)).toBeTruthy();
    expect(screen.getByRole('note').textContent).toBe(NOTE);
    // "Expired" is only the tab's name, never the held row's time left.
    expect(screen.getAllByText('Expired')).toHaveLength(1);
  });

  it('rows not held are unchanged: past deadline still says "Expired"; no note, no label', async () => {
    h.transfers = [row({ reference_code: 'WA-OLD' }), row({ reference_code: 'WA-NEW', expires_at: new Date(Date.now() + 5 * 3600_000).toISOString() })];
    render(<PendingTransfersPage />);
    await vi.waitFor(() => expect(screen.getAllByText('Expired')).toHaveLength(2)); // the tab and the old row
    expect(screen.getByText(/^4h|^5h/)).toBeTruthy();
    expect(screen.queryByRole('note')).toBeNull();
    expect(screen.queryByText(/Unconfirmed transfer/)).toBeNull();
    expect(screen.queryByText(/^Until /)).toBeNull();
  });

  it('a shop with no or a bad time zone falls back to UTC, still with the zone name', async () => {
    h.business = { id: 'biz-1', timezone: 'Not/AZone' };
    h.transfers = [row({ held_until: '2026-12-15T13:30:00Z' })];
    render(<PendingTransfersPage />);
    expect(await screen.findByText(/^Until 15 Dec 2026, 13:30 UTC$/)).toBeTruthy();
  });
});
