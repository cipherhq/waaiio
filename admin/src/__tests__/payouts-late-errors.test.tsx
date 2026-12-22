/**
 * Refund fix PR 6b (R8.4), rendered: the Payouts step-up callbacks run after the
 * code is entered, outside the handlers' own try. A network failure there now
 * shows the approved words (Approve and Reject: "The decision was not saved.
 * Please try again."; Confirm Settlement: its own existing server-error
 * message) and the payouts are read again. A server refusal still shows its
 * own error.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';

type Row = Record<string, unknown>;
const m = vi.hoisted(() => ({
  fetch: vi.fn(), execute: vi.fn(), routes: {} as Record<string, { status?: number; body: unknown }>,
  rejectPath: '' as string,
}));
vi.mock('@/lib/supabase', () => {
  const from = () => {
    const q: Record<string, unknown> = {};
    for (const k of ['select', 'eq', 'in', 'order', 'not', 'limit', 'is', 'gt', 'gte', 'lte', 'update']) q[k] = () => q;
    q.then = (resolve: (v: unknown) => unknown) => Promise.resolve({ data: [], error: null }).then(resolve);
    q.single = async () => ({ data: null, error: null });
    q.maybeSingle = q.single;
    return q;
  };
  return {
    supabase: { from, auth: { getSession: async () => ({ data: { session: { access_token: 'qa-bearer', user: { id: 'admin-1' } } } }) } },
    adminDb: { from },
  };
});
vi.mock('@/components/AdminLayout', () => ({ useAdminSession: () => ({ role: 'admin', userId: 'admin-1' }) }));
vi.mock('@/lib/countries', () => ({ loadCountries: async () => {}, getCountryCurrencyDetailMap: () => ({}) }));
vi.mock('@/lib/auditLog', () => ({ logAudit: vi.fn() }));
vi.mock('@/hooks/useStepUp', () => ({ useStepUp: () => ({
  execute: m.execute, state: { phase: 'idle', description: '', error: '' }, reset: vi.fn(), submitCode: vi.fn(),
}) }));

import Payouts from '../pages/Payouts';

const DECISION_NOT_SAVED = 'The decision was not saved. Please try again.';

const payout = (over: Row = {}) => ({
  id: 'p1', business_id: 'b1', business_name: 'Mama Put', country_code: 'NG', currency: 'NGN', payout_account_id: null,
  period_start: '2026-11-02', period_end: '2026-11-08', gross_amount: 100000, platform_fee: 3000, gateway_fee: 1600,
  net_amount: 95400, status: 'pending', flags: [], approved_by: null, approved_at: null, rejected_reason: null,
  transfer_method: null, transfer_reference: null, gateway_transfer_code: null, paid_at: null, notes: null,
  created_at: '2026-11-10T10:00:00Z', ...over,
});

/** The payouts list reads (not the split, quiet-debt or figures reads). */
const listReads = () => m.fetch.mock.calls.filter(([u]) => /\/api\/admin\/payouts(\?|$)/.test(String(u))).length;

beforeEach(() => {
  vi.clearAllMocks();
  m.routes = {}; m.rejectPath = '';
  vi.spyOn(window, 'alert').mockImplementation(() => {});
  // The real step-up hook runs the callback after the code and keeps a thrown error to itself.
  m.execute.mockImplementation(async ({ onAuthorized }: { onAuthorized: (id: string) => Promise<void> }) => { onAuthorized('qa-step-up').catch(() => {}); });
  m.fetch.mockImplementation(async (url: string) => {
    const path = String(url).replace(/^[^/]*\/\/[^/]+/, '').split('?')[0];
    if (m.rejectPath && path.endsWith(m.rejectPath)) throw new TypeError('Failed to fetch');
    const key = Object.keys(m.routes).find(k => path.endsWith(k));
    if (key) return new Response(JSON.stringify(m.routes[key].body), { status: m.routes[key].status ?? 200 });
    return new Response(JSON.stringify({ payouts: [], total_pages: 1 }), { status: 200 });
  });
  vi.stubGlobal('fetch', m.fetch);
});
afterEach(() => { cleanup(); vi.unstubAllGlobals(); vi.restoreAllMocks(); });

describe('Temporary staging week-close sandbox copy', () => {
  const flags = [{ type: 'staging_week_close_qa', message: 'Sandbox only', severity: 'info' }];

  it('shows the held test approval as manual-only, without transfer reference or automated transfer methods', async () => {
    m.routes['/api/admin/payouts'] = { body: { payouts: [payout({ status: 'held', flags })], total_pages: 1 } };
    render(<Payouts />);
    fireEvent.click(await screen.findByRole('button', { name: /Needs Review/ }));
    fireEvent.click(await screen.findByRole('button', { name: 'Approve' }));
    expect(await screen.findByText(/Simulated week close in staging/)).toBeInTheDocument();
    expect(screen.getByRole('option', { name: 'Manual Sandbox Settlement' })).toBeInTheDocument();
    expect(screen.queryByRole('option', { name: /Paystack Transfer/ })).not.toBeInTheDocument();
    expect(screen.queryByRole('option', { name: /Stripe Transfer/ })).not.toBeInTheDocument();
    expect(screen.queryByText('Transfer Reference')).not.toBeInTheDocument();
    expect(m.execute).not.toHaveBeenCalled();
  });

  it('requires truthful sandbox attestation and uses the existing native confirmation step-up', async () => {
    m.routes['/api/admin/payouts'] = { body: { payouts: [payout({ status: 'approved', transfer_method: 'manual_bank', flags })], total_pages: 1 } };
    m.routes['/p1/confirm-settlement'] = { body: { success: true, status: 'paid', sandbox_simulation: true } };
    render(<Payouts />);
    fireEvent.click(await screen.findByRole('button', { name: 'Confirm Settlement' }));
    expect(screen.getByText(/no real bank funds moved/)).toBeInTheDocument();
    expect(screen.queryByText(/funds have left the platform account/)).not.toBeInTheDocument();
    fireEvent.change(screen.getByPlaceholderText(/NIP/), { target: { value: 'SANDBOX-REF' } });
    fireEvent.click(screen.getByRole('checkbox'));
    fireEvent.click(screen.getAllByRole('button', { name: 'Confirm Settlement' }).at(-1)!);
    await waitFor(() => expect(m.execute).toHaveBeenCalledWith(expect.objectContaining({ actionType: 'payout_confirm_settlement', targetId: 'p1', params: { transfer_reference: 'SANDBOX-REF', attestation: true } })));
    expect(m.fetch.mock.calls.filter(([url]) => String(url).endsWith('/p1/confirm-settlement'))).toHaveLength(1);
  });
});

describe('Payouts: plain-word tags only (F12; Owner Q3 "Tags only for now")', () => {
  it('statuses read in plain words, and the money buttons stay in the table', async () => {
    m.routes['/api/admin/payouts'] = { body: { payouts: [payout(), payout({ id: 'p2', status: 'approved', transfer_method: 'manual_bank' })], total_pages: 1 } };
    render(<Payouts />);
    expect(await screen.findByText('Waiting')).toBeInTheDocument();
    expect(screen.getByText('Approved, not yet paid')).toBeInTheDocument();
    expect(screen.queryByText('pending')).not.toBeInTheDocument();
    // Tags only: no side panel; the actions are where they were.
    expect(screen.getByRole('button', { name: 'Approve' })).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Confirm Settlement' })).toBeInTheDocument();
    expect(screen.queryByRole('dialog')).not.toBeInTheDocument();
  });
});

describe('Payouts: a failure after the step-up code (R8.4)', () => {
  it('Approve: a network failure shows "The decision was not saved." and reads the payouts again', async () => {
    m.routes['/api/admin/payouts'] = { body: { payouts: [payout()], total_pages: 1 } };
    m.rejectPath = '/p1/approve';
    render(<Payouts />);
    fireEvent.click(await screen.findByRole('button', { name: 'Approve' }));
    const before = listReads();
    fireEvent.click(screen.getByRole('button', { name: 'Approve Payout' }));
    await waitFor(() => expect(window.alert).toHaveBeenCalledWith(DECISION_NOT_SAVED));
    expect(listReads()).toBeGreaterThan(before);
    expect(m.execute).toHaveBeenCalledWith(expect.objectContaining({ actionType: 'payout_approve', targetId: 'p1' }));
  });

  it('Reject: a network failure shows "The decision was not saved." and reads the payouts again', async () => {
    m.routes['/api/admin/payouts'] = { body: { payouts: [payout()], total_pages: 1 } };
    m.rejectPath = '/p1/reject';
    render(<Payouts />);
    fireEvent.click(await screen.findByRole('button', { name: 'Reject' }));
    fireEvent.change(screen.getByPlaceholderText(/Explain why/), { target: { value: 'Wrong bank' } });
    fireEvent.click(screen.getByLabelText('Pay in a later payout once fixed'));
    const before = listReads();
    fireEvent.click(screen.getByRole('button', { name: 'Reject Payout' }));
    await waitFor(() => expect(window.alert).toHaveBeenCalledWith(DECISION_NOT_SAVED));
    expect(listReads()).toBeGreaterThan(before);
  });

  it('Confirm Settlement: a network failure shows its own existing message and reads the payouts again', async () => {
    m.routes['/api/admin/payouts'] = { body: { payouts: [payout({ status: 'approved', transfer_method: 'manual_bank' })], total_pages: 1 } };
    m.rejectPath = '/p1/confirm-settlement';
    render(<Payouts />);
    fireEvent.click(await screen.findByRole('button', { name: 'Confirm Settlement' }));
    fireEvent.change(screen.getByPlaceholderText(/NIP/), { target: { value: 'BANK-1' } });
    fireEvent.click(screen.getByRole('checkbox'));
    const before = listReads();
    fireEvent.click(screen.getAllByRole('button', { name: 'Confirm Settlement' }).at(-1)!);
    expect(await screen.findByText('Failed to confirm settlement')).toBeInTheDocument();
    expect(listReads()).toBeGreaterThan(before);
    expect(window.alert).not.toHaveBeenCalledWith(DECISION_NOT_SAVED);
  });

  it('a server refusal still shows its own error, not "not saved"', async () => {
    m.routes['/api/admin/payouts'] = { body: { payouts: [payout()], total_pages: 1 } };
    m.routes['/p1/approve'] = { status: 409, body: { error: 'Payout is not pending' } };
    m.routes['/p1/reject'] = { status: 409, body: { error: 'Payout already rejected' } };
    render(<Payouts />);
    fireEvent.click(await screen.findByRole('button', { name: 'Approve' }));
    fireEvent.click(screen.getByRole('button', { name: 'Approve Payout' }));
    await waitFor(() => expect(window.alert).toHaveBeenCalledWith('Payout is not pending'));
    fireEvent.click(screen.getByRole('button', { name: 'Cancel' }));
    fireEvent.click(screen.getByRole('button', { name: 'Reject' }));
    fireEvent.change(screen.getByPlaceholderText(/Explain why/), { target: { value: 'Wrong bank' } });
    fireEvent.click(screen.getByLabelText('Pay in a later payout once fixed'));
    fireEvent.click(screen.getByRole('button', { name: 'Reject Payout' }));
    await waitFor(() => expect(window.alert).toHaveBeenCalledWith('Payout already rejected'));
    expect(window.alert).not.toHaveBeenCalledWith(DECISION_NOT_SAVED);
  });
});
