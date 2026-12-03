/**
 * Refund fix PR 5c (AT-18b, AT-23a, AT-34b, AT-35b, AT-36), rendered: the admin
 * Payouts and Payments screens show the approved words and send exactly what
 * the database functions consume (step-up parameters in their canonical keys,
 * reasons trimmed of spaces only). The server side is proven in the 5a route
 * tests and on real PostgreSQL.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';

type Row = Record<string, unknown>;
const m = vi.hoisted(() => ({
  fetch: vi.fn(), execute: vi.fn(), tables: {} as Record<string, Row[]>, routes: {} as Record<string, { status?: number; body: unknown }>,
  posts: [] as { url: string; body: Row }[], failed: new Set<string>(),
}));
vi.mock('@/lib/supabase', () => {
  const from = (table: string) => {
    const q: Record<string, unknown> = {};
    for (const k of ['select', 'eq', 'in', 'order', 'not', 'limit', 'is', 'gt', 'gte', 'lte', 'update']) q[k] = () => q;
    q.then = (resolve: (v: unknown) => unknown) => Promise.resolve(m.failed.has(table)
      ? { data: null, error: { message: 'read failed' } }
      : { data: m.tables[table] ?? [], error: null }).then(resolve);
    q.single = async () => ({ data: (m.tables[table] ?? [])[0] ?? null, error: null });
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
import Payments from '../pages/Payments';
import { RefundApprovalQueue, RefundApprovalNote, APPROVE_AUDIT_REASON } from '../components/RefundApprovalQueue';
import { adminRefusal, payoutMarks, w17Reason } from '../lib/payoutWords';

const payout = (over: Row = {}) => ({
  id: 'p1', business_id: 'b1', business_name: 'Mama Put', country_code: 'NG', currency: 'NGN', payout_account_id: 'pa',
  period_start: '2026-11-02', period_end: '2026-11-08', gross_amount: 100000, platform_fee: 3000, gateway_fee: 1600,
  net_amount: 190800, status: 'pending', flags: [], approved_by: null, approved_at: null, rejected_reason: null,
  transfer_method: null, transfer_reference: null, gateway_transfer_code: null, paid_at: null, notes: null,
  created_at: '2026-11-10T10:00:00Z', ...over,
});

beforeEach(() => {
  vi.clearAllMocks();
  m.tables = {}; m.routes = {}; m.posts = []; m.failed = new Set();
  vi.spyOn(window, 'confirm').mockReturnValue(true);
  vi.spyOn(window, 'alert').mockImplementation(() => {});
  m.execute.mockImplementation(async ({ onAuthorized }: { onAuthorized: (id: string) => Promise<void> }) => onAuthorized('qa-step-up'));
  m.fetch.mockImplementation(async (url: string, init?: { method?: string; body?: string }) => {
    const path = String(url).replace(/^[^/]*\/\/[^/]+/, '').split('?')[0];
    if (init?.method === 'POST') m.posts.push({ url: path, body: JSON.parse(init.body || '{}') });
    const key = Object.keys(m.routes).find(k => path.endsWith(k));
    if (key) return new Response(JSON.stringify(m.routes[key].body), { status: m.routes[key].status ?? 200 });
    return new Response(JSON.stringify({ payouts: [], total_pages: 1 }), { status: 200 });
  });
  vi.stubGlobal('fetch', m.fetch);
});
afterEach(() => { cleanup(); vi.unstubAllGlobals(); vi.restoreAllMocks(); });

describe('approved word maps', () => {
  it('W17 reasons: N7 words, the Owner-approved seven, and the plain code only as a fallback', () => {
    expect(w17Reason('below_minimum')).toBe('below the minimum');
    expect(w17Reason('shop_owes_money')).toBe('shop owes money');
    expect(w17Reason('no_active_bank_account')).toBe('no active bank account');
    expect(w17Reason('refund_unfinished')).toBe('refund still finishing');
    expect(w17Reason('week_exists')).toBe('this week already has a payout');
    expect(w17Reason('invalid_timezone')).toBe('shop time zone needs fixing');
    expect(w17Reason('account_read_failed')).toBe('bank account could not be read');
    expect(w17Reason('error')).toBe('error, see logs');
    expect(w17Reason('held_payouts_read_failed')).toBe('held payouts could not be read');
    expect(w17Reason('release_refused:over_owed_now')).toBe('kept on hold by the database');
    expect(w17Reason('something_new')).toBe('something_new');
  });
  it('admin refusals (Owner-approved 2026-12-03, wording card B1-B7): words by code; else the route text, the plain code, the fallback', () => {
    const words: [string, string][] = [
      ['refund_not_waiting', 'This refund was already decided.'],
      ['refund_not_found', 'Refund not found.'],
      ['refund_reason_required', 'Enter a reason (up to 500 characters).'],
      ['reason_required', 'Enter a reason (up to 500 characters).'],
      ['refund_invalid_decision', 'Choose approve or decline.'],
      ['invalid_decision', 'Choose approve or decline.'],
      ['release_not_withheld', 'This payout is no longer withheld.'],
      ['release_not_found', 'Payout not found.'],
      ['attestation_required', 'Tick the box to confirm.'],
      ['transfer_reference_required', 'Enter the transfer reference (up to 100 characters).'],
      ['payout_not_found', 'Payout not found.'],
      ['payout_not_approved_bank', 'This payout has changed. Reload the page.'],
      ['merchant_accounting_held', 'This shop is on accounting hold.'],
      ['payout_confirm_would_pass', 'No refund changed this payout. Use Confirm Settlement.'],
    ];
    for (const [code, text] of words) expect(adminRefusal({ code, error: 'old server text' }, 'fallback')).toBe(text);
    expect(adminRefusal({ code: 'step_up_stale', error: 'Step-up authorization expired. Please confirm again.' }, 'fallback')).toBe('Step-up authorization expired. Please confirm again.');
    expect(adminRefusal({ code: 'refund_something_new' }, 'fallback')).toBe('refund_something_new');
    expect(adminRefusal({}, 'fallback')).toBe('fallback');
  });
  it('W15 marks', () => {
    expect(payoutMarks({ stopped: true })).toEqual(['Stopped by refund']);
    expect(payoutMarks({ replaces_stopped: true, hold_reason: 'first_payout_new_sum' })).toEqual(['Replaces a stopped payout', 'First payout under the new sum']);
    expect(payoutMarks({ hold_reason: 'payout_did_not_go_through' })).toEqual(['Includes money from a payout that did not go through']);
    expect(payoutMarks({})).toEqual([]);
  });
});

describe('Admin Payouts (AT-23a, AT-35b, AT-36, AT-18b)', () => {
  it('W15 marks show on every tab', async () => {
    m.routes['/api/admin/payouts'] = { body: { payouts: [
      payout({ id: 'a', hold_reason: 'first_payout_new_sum' }),
      payout({ id: 'b', status: 'held', replaces_stopped: true, hold_reason: 'payout_did_not_go_through' }),
      payout({ id: 'c', status: 'rejected', stopped: true }),
    ], total_pages: 1 } };
    render(<Payouts />);
    expect(await screen.findByText('First payout under the new sum')).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: /Needs Review/ }));
    expect(await screen.findByText('Replaces a stopped payout')).toBeInTheDocument();
    expect(screen.getByText('Includes money from a payout that did not go through')).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'Payout History' }));
    expect(await screen.findByText('Stopped by refund')).toBeInTheDocument();
  });

  it('W17: after Generate, each shop with no payout is listed by name with its reason', async () => {
    m.tables.businesses = [{ id: 'b2', name: 'Bole Spot' }];
    m.routes['/api/admin/payouts'] = { body: { payouts: [payout()], total_pages: 1 } };
    m.routes['/api/admin/payouts/generate'] = { status: 207, body: { created: 0, held: 0, skipped: 2, failed: 1, error: 'Payout generation completed with failures',
      needs_attention: [
        { business_id: 'b1', currency: 'NGN', reason: 'below_minimum' },
        { business_id: 'b2', currency: 'NGN', reason: 'week_exists' },
        { business_id: 'b2', currency: 'USD', reason: 'currency_review' },
        // Made, but without an active bank account: not "not made" (its row shows it).
        { business_id: 'b3', currency: 'NGN', reason: 'no_active_bank_account' },
      ] } };
    render(<Payouts />);
    fireEvent.click(await screen.findByRole('button', { name: 'Generate Weekly Payouts' }));
    // The page reloads after Generate (spinner); read the list once it is back.
    await waitFor(() => expect(screen.getByTestId('payouts-not-made')).toHaveTextContent('Bole Spot, currency needs review'));
    const list = screen.getByTestId('payouts-not-made');
    expect(within(list).getByText('Payouts not made this week:')).toBeInTheDocument();
    expect(list).toHaveTextContent('Mama Put, below the minimum');
    expect(list).toHaveTextContent('Bole Spot, this week already has a payout');
    expect(list).toHaveTextContent('Bole Spot, currency needs review');
    expect(list).not.toHaveTextContent('[object Object]');
    expect(list).not.toHaveTextContent('no active bank account');
    expect(list.querySelectorAll('li')).toHaveLength(3);
    expect(window.alert).toHaveBeenCalledWith(expect.stringContaining('Payouts not made this week: 3'));
  });

  it('N7 "no active bank account" shows on an open payout made without one, not on a paid one', async () => {
    m.routes['/api/admin/payouts'] = { body: { payouts: [
      payout({ id: 'open', payout_account_id: null }),
      payout({ id: 'with-account' }),
      payout({ id: 'paid', status: 'paid', payout_account_id: null }),
    ], total_pages: 1 } };
    render(<Payouts />);
    await waitFor(() => expect(screen.getAllByTestId('payout-marks')).toHaveLength(1));
    expect(screen.getByTestId('payout-marks')).toHaveTextContent('no active bank account');
    // History lists every status: the open payout keeps its mark, the paid one has none.
    fireEvent.click(screen.getByRole('button', { name: 'Payout History' }));
    await waitFor(() => expect(screen.getAllByTestId('payout-marks')).toHaveLength(1));
  });

  it('N18: split shops with a balance (owes / is owed); refused shops with N7 reason words; even shops are not listed', async () => {
    m.routes['/api/admin/payouts/split-balances'] = { body: { shops: [
      { business_id: 'x', name: 'Owes Shop', currency: 'NGN', owed_now: -97000, debt: 97000 },
      { business_id: 'y', name: 'Owed Shop', currency: 'NGN', owed_now: 95400, debt: 0 },
      { business_id: 'z', name: 'Refused Shop', currency: 'NGN', refused: 'currency_review' },
      { business_id: 'e', name: 'Even Shop', currency: 'NGN', owed_now: 0, debt: 0 },
    ] } };
    render(<Payouts />);
    const list = await screen.findByTestId('split-shops');
    expect(within(list).getByText('Shops on split payments with a balance:')).toBeInTheDocument();
    expect(list.textContent).toMatch(/Owes Shop, owes NGN\s97,000/);
    expect(list.textContent).toMatch(/Owed Shop, is owed NGN\s95,400/);
    expect(list).toHaveTextContent('Refused Shop, currency needs review');
    expect(list).not.toHaveTextContent('Even Shop');
    expect(screen.queryByTestId('split-shops-error')).toBeNull();
  });

  it('N18: a failed split read shows the read error, not an empty list', async () => {
    m.routes['/api/admin/payouts/split-balances'] = { status: 500, body: { error: 'anything' } };
    render(<Payouts />);
    expect(await screen.findByTestId('split-shops-error')).toHaveTextContent('Split shop balances could not be read.');
    expect(screen.queryByTestId('split-shops')).toBeNull();
  });

  it('the reject window clears its reason when closed', async () => {
    m.routes['/api/admin/payouts'] = { body: { payouts: [payout()], total_pages: 1 } };
    render(<Payouts />);
    fireEvent.click(await screen.findByRole('button', { name: 'Reject' }));
    fireEvent.change(screen.getByPlaceholderText(/Explain why/), { target: { value: 'Typed then cancelled' } });
    fireEvent.click(screen.getByRole('button', { name: 'Cancel' }));
    fireEvent.click(screen.getByRole('button', { name: 'Reject' }));
    expect((screen.getByPlaceholderText(/Explain why/) as HTMLTextAreaElement).value).toBe('');
  });

  it('N15: reject needs a choice; the step-up is bound to {reason, withhold} and withhold is sent', async () => {
    m.routes['/api/admin/payouts'] = { body: { payouts: [payout()], total_pages: 1 } };
    m.routes['/reject'] = { body: { success: true } };
    render(<Payouts />);
    fireEvent.click(await screen.findByRole('button', { name: 'Reject' }));
    fireEvent.change(screen.getByPlaceholderText(/Explain why/), { target: { value: 'Fraud check' } });
    const submit = screen.getByRole('button', { name: 'Reject Payout' }) as HTMLButtonElement;
    expect(submit.disabled).toBe(true);
    fireEvent.click(screen.getByLabelText('Withhold until an admin releases it (fraud)'));
    expect(screen.getByLabelText('Pay in a later payout once fixed')).toBeInTheDocument();
    fireEvent.click(submit);
    await waitFor(() => expect(m.posts.find(p => p.url.endsWith('/reject'))).toBeTruthy());
    expect(m.execute).toHaveBeenCalledWith(expect.objectContaining({ actionType: 'payout_reject', targetId: 'p1', params: { reason: 'Fraud check', withhold: true } }));
    expect(m.posts.find(p => p.url.endsWith('/reject'))!.body).toEqual({ reason: 'Fraud check', withhold: true, stepUpId: 'qa-step-up' });
  });

  it('N17: release withheld money after the approved confirmation; the step-up is bound to the amount', async () => {
    m.routes['/api/admin/payouts'] = { body: { payouts: [payout({ status: 'rejected', withheld_at: '2026-11-12T10:00:00Z', net_amount: 95400 })], total_pages: 1 } };
    m.routes['/release-withheld'] = { body: { success: true, status: 'released', amount: 95400 } };
    render(<Payouts />);
    fireEvent.click(await screen.findByRole('button', { name: 'Payout History' }));
    fireEvent.click(await screen.findByRole('button', { name: 'Release withheld money' }));
    expect(window.confirm).toHaveBeenCalledWith("This money will go into the shop's next payout, held for a check.");
    await waitFor(() => expect(m.posts.find(p => p.url.endsWith('/release-withheld'))).toBeTruthy());
    expect(m.execute).toHaveBeenCalledWith(expect.objectContaining({ actionType: 'payout_release_withheld', targetId: 'p1', params: { amount: '95400.00' } }));
  });

  it.each([
    [409, { error: 'Only an approved bank payout can be answered here', code: 'payout_not_approved_bank' }, 'This payout has changed. Reload the page.'],
    [409, { error: 'Settlement is held pending accounting reconciliation', code: 'merchant_accounting_held' }, 'This shop is on accounting hold.'],
    [500, {}, 'The answer was not saved. Please try again.'],
  ] as [number, Row, string][])('W16 answer refused (%s): the approved words show in the window', async (status, body, words) => {
    m.routes['/api/admin/payouts'] = { body: { payouts: [payout({ status: 'approved', transfer_method: 'manual_bank' })], total_pages: 1 } };
    m.routes['/confirm-settlement'] = { status: 409, body: { error: 'payout_exceeds_owed_now', code: 'confirm_refused_owed_now' } };
    m.routes['/api/admin/payouts/figures'] = { body: { figures: { owed_now_without_payout: 93800 } } };
    m.routes['/record-sent'] = { status, body };
    render(<Payouts />);
    fireEvent.click(await screen.findByRole('button', { name: 'Confirm Settlement' }));
    fireEvent.change(screen.getByPlaceholderText(/NIP/), { target: { value: 'BANK-1' } });
    fireEvent.click(screen.getByRole('checkbox'));
    fireEvent.click(screen.getAllByRole('button', { name: 'Confirm Settlement' }).at(-1)!);
    const w16 = await screen.findByTestId('w16');
    fireEvent.click(within(w16).getAllByRole('button', { name: 'I already sent it' })[0]);
    fireEvent.change(within(w16).getByRole('textbox'), { target: { value: 'BANK-1' } });
    fireEvent.click(within(w16).getByRole('checkbox'));
    fireEvent.click(within(w16).getAllByRole('button', { name: 'I already sent it' }).at(-1)!);
    expect(await screen.findByText(words)).toBeInTheDocument();
  });

  it.each([
    [409, { error: 'Cannot release this payout: not_withheld', code: 'release_not_withheld' }, 'This payout is no longer withheld.'],
    [404, { error: 'Cannot release this payout: not_found', code: 'release_not_found' }, 'Payout not found.'],
    [500, {}, 'The money was not released. Please try again.'],
  ] as [number, Row, string][])('N17 release refused (%s): the approved words', async (status, body, words) => {
    m.routes['/api/admin/payouts'] = { body: { payouts: [payout({ status: 'rejected', withheld_at: '2026-11-12T10:00:00Z', net_amount: 95400 })], total_pages: 1 } };
    m.routes['/release-withheld'] = { status, body };
    render(<Payouts />);
    fireEvent.click(await screen.findByRole('button', { name: 'Payout History' }));
    fireEvent.click(await screen.findByRole('button', { name: 'Release withheld money' }));
    await waitFor(() => expect(window.alert).toHaveBeenCalledWith(words));
  });

  // The real step-up hook runs the callback after the code and keeps a thrown error to itself.
  const deferredStepUp = () => m.execute.mockImplementation(async ({ onAuthorized }: { onAuthorized: (id: string) => Promise<void> }) => { onAuthorized('qa-step-up').catch(() => {}); });
  const listReads = () => m.fetch.mock.calls.filter(([u]) => /\/api\/admin\/payouts(\?|$)/.test(String(u))).length;

  it('W16 answer: a network failure after the code shows "not saved" and reads the payouts again', async () => {
    m.routes['/api/admin/payouts'] = { body: { payouts: [payout({ status: 'approved', transfer_method: 'manual_bank' })], total_pages: 1 } };
    m.routes['/confirm-settlement'] = { status: 409, body: { error: 'payout_exceeds_owed_now', code: 'confirm_refused_owed_now' } };
    m.routes['/api/admin/payouts/figures'] = { body: { figures: { owed_now_without_payout: 93800 } } };
    render(<Payouts />);
    fireEvent.click(await screen.findByRole('button', { name: 'Confirm Settlement' }));
    fireEvent.change(screen.getByPlaceholderText(/NIP/), { target: { value: 'BANK-1' } });
    fireEvent.click(screen.getByRole('checkbox'));
    fireEvent.click(screen.getAllByRole('button', { name: 'Confirm Settlement' }).at(-1)!);
    const w16 = await screen.findByTestId('w16');
    fireEvent.click(within(w16).getAllByRole('button', { name: 'I already sent it' })[0]);
    fireEvent.change(within(w16).getByRole('textbox'), { target: { value: 'BANK-1' } });
    fireEvent.click(within(w16).getByRole('checkbox'));
    deferredStepUp();
    const normal = m.fetch.getMockImplementation()!;
    m.fetch.mockImplementation(async (url: string, init?: unknown) => String(url).includes('/record-sent') ? Promise.reject(new TypeError('Failed to fetch')) : normal(url, init));
    const before = listReads();
    fireEvent.click(within(w16).getAllByRole('button', { name: 'I already sent it' }).at(-1)!);
    expect(await screen.findByText('The answer was not saved. Please try again.')).toBeInTheDocument();
    expect(listReads()).toBeGreaterThan(before);
  });

  it('N17 release: a network failure after the code says the money was not released and reads the payouts again', async () => {
    m.routes['/api/admin/payouts'] = { body: { payouts: [payout({ status: 'rejected', withheld_at: '2026-11-12T10:00:00Z', net_amount: 95400 })], total_pages: 1 } };
    render(<Payouts />);
    fireEvent.click(await screen.findByRole('button', { name: 'Payout History' }));
    deferredStepUp();
    const normal = m.fetch.getMockImplementation()!;
    m.fetch.mockImplementation(async (url: string, init?: unknown) => String(url).includes('/release-withheld') ? Promise.reject(new TypeError('Failed to fetch')) : normal(url, init));
    const before = listReads();
    fireEvent.click(await screen.findByRole('button', { name: 'Release withheld money' }));
    await waitFor(() => expect(window.alert).toHaveBeenCalledWith('The money was not released. Please try again.'));
    expect(listReads()).toBeGreaterThan(before);
  });

  it('W16: confirm refused because a refund changed the payout asks the question; "I already sent it" records it (N5, N6)', async () => {
    m.routes['/api/admin/payouts'] = { body: { payouts: [payout({ status: 'approved', transfer_method: 'manual_bank' })], total_pages: 1 } };
    m.routes['/confirm-settlement'] = { status: 409, body: { error: 'payout_exceeds_owed_now', code: 'confirm_refused_owed_now' } };
    m.routes['/api/admin/payouts/figures'] = { body: { figures: { owed_now_without_payout: 93800 } } };
    m.routes['/record-sent'] = { body: { success: true, status: 'paid', shortfall: 97000 } };
    render(<Payouts />);
    fireEvent.click(await screen.findByRole('button', { name: 'Confirm Settlement' }));
    fireEvent.change(screen.getByPlaceholderText(/NIP/), { target: { value: 'BANK-1' } });
    fireEvent.click(screen.getByRole('checkbox'));
    fireEvent.click(screen.getAllByRole('button', { name: 'Confirm Settlement' }).at(-1)!);
    const w16 = await screen.findByTestId('w16');
    expect(w16.textContent?.replace(/\s/g, ' ')).toMatch(/A refund changed this payout\. Owed now: NGN 93,800\. Have you already sent NGN 190,800\?/);
    fireEvent.click(within(w16).getAllByRole('button', { name: 'I already sent it' })[0]);
    expect(within(w16).getByText('Transfer reference')).toBeInTheDocument();
    expect(within(w16).getByText('I confirm this bank transfer has been sent.')).toBeInTheDocument();
    fireEvent.change(within(w16).getByRole('textbox'), { target: { value: '  BANK-1\t ' } });
    fireEvent.click(within(w16).getByRole('checkbox'));
    fireEvent.click(within(w16).getAllByRole('button', { name: 'I already sent it' }).at(-1)!);
    await waitFor(() => expect(m.posts.find(p => p.url.endsWith('/record-sent'))).toBeTruthy());
    // Spaces trimmed only (as SQL btrim): the tab stays, so the hash matches the database's.
    expect(m.execute).toHaveBeenCalledWith(expect.objectContaining({ actionType: 'payout_record_sent', targetId: 'p1', params: { attestation: true, reference: 'BANK-1\t' } }));
    expect(m.posts.find(p => p.url.endsWith('/record-sent'))!.body).toEqual({ reference: 'BANK-1\t', attestation: true, stepUpId: 'qa-step-up' });
    expect((await screen.findByTestId('payout-notice')).textContent).toMatch(/Recorded as paid\. NGN\s97,000 will come out of this shop's next payouts\./);
  });

  it('W16 "I have not sent it" asks for a reason (N5); a currency refusal shows its error, not W16', async () => {
    m.routes['/api/admin/payouts'] = { body: { payouts: [payout({ status: 'approved', transfer_method: 'manual_bank' })], total_pages: 1 } };
    m.routes['/confirm-settlement'] = { status: 409, body: { error: 'payout_exceeds_owed_now', code: 'confirm_refused_owed_now' } };
    m.routes['/api/admin/payouts/figures'] = { body: { figures: { owed_now_without_payout: 93800 } } };
    m.routes['/cancel-unsent'] = { body: { success: true, status: 'rejected' } };
    render(<Payouts />);
    fireEvent.click(await screen.findByRole('button', { name: 'Confirm Settlement' }));
    fireEvent.change(screen.getByPlaceholderText(/NIP/), { target: { value: 'BANK-1' } });
    fireEvent.click(screen.getByRole('checkbox'));
    fireEvent.click(screen.getAllByRole('button', { name: 'Confirm Settlement' }).at(-1)!);
    const w16 = await screen.findByTestId('w16');
    fireEvent.click(within(w16).getAllByRole('button', { name: 'I have not sent it' })[0]);
    expect(within(w16).getByText('Reason')).toBeInTheDocument();
    expect(within(w16).getByText('I confirm this money has not been sent and will not be sent.')).toBeInTheDocument();
    fireEvent.change(within(w16).getByRole('textbox'), { target: { value: 'Not sent' } });
    fireEvent.click(within(w16).getByRole('checkbox'));
    fireEvent.click(within(w16).getAllByRole('button', { name: 'I have not sent it' }).at(-1)!);
    await waitFor(() => expect(m.posts.find(p => p.url.endsWith('/cancel-unsent'))).toBeTruthy());
    expect(m.execute).toHaveBeenCalledWith(expect.objectContaining({ actionType: 'payout_cancel_unsent', params: { attestation: true, reason: 'Not sent' } }));

    cleanup();
    m.routes['/confirm-settlement'] = { status: 409, body: { error: 'currency_reconciliation_required: mixed', code: 'confirm_refused_currency' } };
    render(<Payouts />);
    fireEvent.click(await screen.findByRole('button', { name: 'Confirm Settlement' }));
    fireEvent.change(screen.getByPlaceholderText(/NIP/), { target: { value: 'BANK-1' } });
    fireEvent.click(screen.getByRole('checkbox'));
    fireEvent.click(screen.getAllByRole('button', { name: 'Confirm Settlement' }).at(-1)!);
    expect(await screen.findByText('currency_reconciliation_required: mixed')).toBeInTheDocument();
    expect(screen.queryByTestId('w16')).toBeNull();
  });
});

describe('Admin Payments: refunds waiting for approval (AT-34b)', () => {
  beforeEach(() => {
    m.tables.refunds = [{ id: 'r1', amount: 100000, business_id: 'b1', payment_id: 'pay-1', created_at: '2026-12-02T10:00:00Z' }];
    m.tables.businesses = [{ id: 'b1', name: 'Mama Put' }];
    m.tables.payments = [{ id: 'pay-1', currency: 'NGN' }];
    m.routes['/api/admin/payouts/figures'] = { body: { figures: { debt_view: -97000 } } };
    m.routes['/decide'] = { body: { success: true, status: 'approved', owing_now: 97000, state: 'success' } };
  });

  it('N29 heading apart from customer requests, N13 with the debt from the one sum, N22 status', async () => {
    render(<RefundApprovalQueue canDecide />);
    const queue = await screen.findByTestId('refund-approval-queue');
    expect(within(queue).getByText("Refunds waiting for Waaiio's approval")).toBeInTheDocument();
    expect(within(queue).getByText('Refunds a shop made that would leave it owing money. Not customer requests.')).toBeInTheDocument();
    const row = await within(queue).findByTestId('refund-approval-row');
    expect(row.textContent?.replace(/\s/g, ' ')).toContain('Refunds waiting for approval: Mama Put, NGN 100,000, would leave the shop owing NGN 97,000.');
    expect(within(row).getByText('Waiting for approval')).toBeInTheDocument();
  });

  it('approve: the step-up is bound to the amount (2 decimals), the decision and the reason; the decide route gets the same', async () => {
    render(<RefundApprovalQueue canDecide />);
    fireEvent.click(await screen.findByRole('button', { name: 'Approve refund' }));
    await waitFor(() => expect(m.posts.find(p => p.url.endsWith('/r1/decide'))).toBeTruthy());
    expect(m.execute).toHaveBeenCalledWith(expect.objectContaining({ actionType: 'refund_debt_approve', targetId: 'r1',
      params: { amount: '100000.00', decision: 'approve', reason: APPROVE_AUDIT_REASON } }));
    expect(m.posts.find(p => p.url.endsWith('/r1/decide'))!.body).toEqual({ decision: 'approve', reason: APPROVE_AUDIT_REASON, stepUpId: 'qa-step-up' });
  });

  it('decline: needs N33 "Reason (sent to the shop)"; bound to the decision and the spaces-trimmed reason', async () => {
    m.routes['/decide'] = { body: { success: true, status: 'declined', owing_now: 0 } };
    render(<RefundApprovalQueue canDecide />);
    fireEvent.click(await screen.findByRole('button', { name: 'Decline' }));
    expect(screen.getByText('Reason (sent to the shop)')).toBeInTheDocument();
    const confirmDecline = screen.getAllByRole('button', { name: 'Decline' }).at(-1)! as HTMLButtonElement;
    expect(confirmDecline.disabled).toBe(true);
    expect(screen.getByRole('textbox')).toHaveAttribute('maxLength', '500');
    fireEvent.change(screen.getByRole('textbox'), { target: { value: '  Not a real return  ' } });
    fireEvent.click(confirmDecline);
    await waitFor(() => expect(m.posts.find(p => p.url.endsWith('/r1/decide'))).toBeTruthy());
    expect(m.execute).toHaveBeenCalledWith(expect.objectContaining({ params: { decision: 'decline', reason: 'Not a real return' } }));
  });

  it('nothing waiting: the section is not shown; finance (no decide) sees no buttons', async () => {
    const { unmount } = render(<RefundApprovalQueue canDecide={false} />);
    await screen.findByTestId('refund-approval-row');
    expect(screen.queryByRole('button', { name: 'Approve refund' })).toBeNull();
    unmount();
    m.tables.refunds = [];
    const { container } = render(<RefundApprovalQueue canDecide />);
    await waitFor(() => expect(container.textContent).toBe(''));
  });

  const W4 = 'Your payment provider has accepted the refund. We check it every hour. The amount is kept back from your payouts until it is finished.';
  const W5 = 'We could not confirm this refund. Please do not refund again. Our team will check it.';
  const N1 = 'Your payment provider has confirmed the refund. We are finishing it on our side within the hour.';
  it.each([
    ['provider_pending', {}, W4],
    ['provider_ambiguous', {}, W5],
    ['provider_success_unfinalized', {}, N1],
    ['failed', { message: 'Card issuer refused the refund' }, 'Card issuer refused the refund'],
    ['pending', {}, 'Approved, not sent yet.'],
    ['failed', {}, 'Approved, but the refund failed.'],
    ['something_new', {}, 'something_new'],
  ] as [string, Row, string][])('approve answered %s: says what happened and keeps it on screen after the reload', async (state, extra, words) => {
    m.routes['/decide'] = { body: { success: true, status: 'approved', owing_now: 97000, state, ...extra } };
    render(<RefundApprovalQueue canDecide />);
    fireEvent.click(await screen.findByRole('button', { name: 'Approve refund' }));
    const notice = await screen.findByTestId('refund-approval-notices');
    expect(notice).toHaveTextContent(`Mama Put, NGN 100,000: ${words}`);
    // The reload after the decision does not clear it; only Dismiss does.
    await waitFor(() => expect(m.posts.filter(p => p.url.endsWith('/r1/decide'))).toHaveLength(1));
    expect(screen.getByTestId('refund-approval-notices')).toBeInTheDocument();
    fireEvent.click(within(notice).getByRole('button', { name: 'Dismiss' }));
    expect(screen.queryByTestId('refund-approval-notices')).toBeNull();
  });

  it('approve answered success: no note', async () => {
    render(<RefundApprovalQueue canDecide />);
    fireEvent.click(await screen.findByRole('button', { name: 'Approve refund' }));
    await waitFor(() => expect(m.posts.find(p => p.url.endsWith('/r1/decide'))).toBeTruthy());
    expect(screen.queryByTestId('refund-approval-notices')).toBeNull();
  });

  it.each([
    [409, { error: 'Cannot approve this refund: not_waiting', code: 'refund_not_waiting' }, 'This refund was already decided.'],
    [404, { error: 'Cannot approve this refund: not_found', code: 'refund_not_found' }, 'Refund not found.'],
    [409, { error: 'refund_something_new', code: 'refund_something_new' }, 'refund_something_new'],
    [500, {}, 'The decision was not saved. Please try again.'],
  ] as [number, Row, string][])('a refused decision (%s) shows the approved words', async (status, body, words) => {
    m.routes['/decide'] = { status, body };
    render(<RefundApprovalQueue canDecide />);
    fireEvent.click(await screen.findByRole('button', { name: 'Approve refund' }));
    expect(await screen.findByRole('alert')).toHaveTextContent(words);
  });

  it('a network failure after the code is entered (the step-up dialog runs the callback) shows "not saved"', async () => {
    // The real hook runs the callback after the code and keeps a thrown error to itself.
    m.execute.mockImplementation(async ({ onAuthorized }: { onAuthorized: (id: string) => Promise<void> }) => { onAuthorized('qa-step-up').catch(() => {}); });
    m.fetch.mockImplementation(async (url: string) => {
      // The server recorded the decision, then the connection dropped.
      if (String(url).includes('/decide')) { m.tables.refunds = []; throw new TypeError('Failed to fetch'); }
      if (String(url).includes('/payouts/figures')) return new Response(JSON.stringify({ figures: { debt_view: -97000 } }), { status: 200 });
      return new Response(JSON.stringify({}), { status: 200 });
    });
    render(<RefundApprovalQueue canDecide />);
    fireEvent.click(await screen.findByRole('button', { name: 'Approve refund' }));
    expect(await screen.findByRole('alert')).toHaveTextContent('The decision was not saved. Please try again.');
    // Read again, so the decided refund is no longer listed as waiting.
    await waitFor(() => expect(screen.queryByTestId('refund-approval-row')).toBeNull());
  });

  it('Cancel closes the decline field and clears the reason', async () => {
    render(<RefundApprovalQueue canDecide />);
    fireEvent.click(await screen.findByRole('button', { name: 'Decline' }));
    fireEvent.change(screen.getByRole('textbox'), { target: { value: 'Not this one' } });
    fireEvent.click(screen.getByRole('button', { name: 'Cancel' }));
    expect(screen.queryByRole('textbox')).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: 'Decline' }));
    expect((screen.getByRole('textbox') as HTMLInputElement).value).toBe('');
  });

  it('a refused decision reads the list again: a refund already decided leaves it, with the approved words', async () => {
    m.routes['/decide'] = { status: 409, body: { error: 'This refund was already decided.', code: 'refund_not_waiting' } };
    render(<RefundApprovalQueue canDecide />);
    await screen.findByTestId('refund-approval-row');
    m.tables.refunds = []; // another admin decided it meanwhile
    fireEvent.click(screen.getByRole('button', { name: 'Approve refund' }));
    expect(await screen.findByRole('alert')).toHaveTextContent('This refund was already decided.');
    await waitFor(() => expect(screen.queryByTestId('refund-approval-row')).toBeNull());
  });

  it('the payment currency cannot be read: the read error shows, no assumed currency, "—" and Approve disabled', async () => {
    m.failed.add('payments');
    render(<RefundApprovalQueue canDecide />);
    const row = await screen.findByTestId('refund-approval-row');
    expect(screen.getByRole('alert')).toHaveTextContent('Refunds waiting for approval could not be read.');
    expect(row.textContent?.replace(/\s/g, ' ')).toContain('Refunds waiting for approval: Mama Put, —, would leave the shop owing —.');
    expect(row.textContent).not.toContain('NGN');
    expect((within(row).getByRole('button', { name: 'Approve refund' }) as HTMLButtonElement).disabled).toBe(true);
    expect(m.fetch.mock.calls.some(([u]) => String(u).includes('/payouts/figures'))).toBe(false);
  });

  it('the shop names cannot be read: the read error shows', async () => {
    m.failed.add('businesses');
    render(<RefundApprovalQueue canDecide />);
    await screen.findByTestId('refund-approval-row');
    expect(screen.getByRole('alert')).toHaveTextContent('Refunds waiting for approval could not be read.');
  });

  it('N37: "Approved by {admin} on {date}" on a payment with an approved refund', async () => {
    m.tables.refunds = [{ approved_by: 'admin-1', approved_at: '2026-12-02T10:00:00Z' }];
    m.tables.profiles = [{ id: 'admin-1', first_name: 'Ada', last_name: 'Obi', email: 'ada@waaiio.test' }];
    render(<RefundApprovalNote paymentId="pay-1" />);
    expect((await screen.findByTestId('refund-approved-note')).textContent).toBe('Approved by Ada Obi on 2 Dec 2026');
  });
});

describe('refund fix PR 6b: the approval queue (R8.1-R8.3, R8.5)', () => {
  const r1 = { id: 'r1', amount: 100000, business_id: 'b1', payment_id: 'pay-1', created_at: '2026-12-02T10:00:00Z' };
  const r2 = { id: 'r2', amount: 5000, business_id: 'b1', payment_id: 'pay-1', created_at: '2026-12-02T11:00:00Z' };
  const UNREAD = 'Refunds waiting for approval could not be read.';
  beforeEach(() => {
    m.tables.refunds = [r1];
    m.tables.businesses = [{ id: 'b1', name: 'Mama Put' }];
    m.tables.payments = [{ id: 'pay-1', currency: 'NGN' }];
    m.routes['/api/admin/payouts/figures'] = { body: { figures: { debt_view: -97000 } } };
  });
  const queue = (signal: number) => <RefundApprovalQueue canDecide refreshSignal={signal} />;
  const refundReads = () => m.fetch.mock.calls.filter(([u]) => String(u).includes('/payouts/figures')).length;

  // R8.1: no change needed. While the page's own read fails, Admin Payments shows its
  // error view instead of the page, so the queue (and its Approve / Decline) is not on
  // screen at all; when the page is back, the queue reads again. This pins that.
  it('R8.1 (no change needed): during a page outage no queue buttons are on screen; the queue reads again once the page is back', async () => {
    // Admin Payments' 30-second refresh, run by hand.
    let refresh: (() => Promise<void>) | null = null;
    const native = globalThis.setInterval.bind(globalThis);
    vi.spyOn(globalThis, 'setInterval').mockImplementation(((cb: () => Promise<void>, delay?: number) => {
      if (delay === 30_000) { refresh = cb; return 0 as unknown as ReturnType<typeof setInterval>; }
      return native(cb, delay);
    }) as typeof setInterval);
    m.tables.refund_requests = [];
    render(<Payments />);
    expect(await screen.findAllByTestId('refund-approval-row')).toHaveLength(1);
    // The page's own read fails (the queue's tables still answer): the page says so.
    m.failed.add('refund_requests');
    await act(async () => { await refresh!(); });
    expect(await screen.findByText(/Payment data unavailable/)).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Approve refund' })).toBeNull();
    expect(screen.queryByRole('button', { name: 'Decline' })).toBeNull();
    // A second refund starts waiting during the outage; the page comes back and the queue reads again.
    m.tables.refunds = [r1, r2];
    m.failed.delete('refund_requests');
    await act(async () => { await refresh!(); });
    await waitFor(() => expect(screen.getAllByTestId('refund-approval-row')).toHaveLength(2));
  });

  it('R8.2: a failed read keeps the rows and the typed decline reason, says so, and disables Approve and Decline until a read succeeds', async () => {
    const { rerender } = render(queue(1));
    await screen.findByTestId('refund-approval-row');
    fireEvent.click(screen.getByRole('button', { name: 'Decline' }));
    fireEvent.change(screen.getByRole('textbox'), { target: { value: 'Not a real return' } });

    m.failed.add('refunds');
    rerender(queue(2));
    expect(await screen.findByTestId('refund-approval-read-error')).toHaveTextContent(UNREAD);
    const row = screen.getByTestId('refund-approval-row');
    expect(row.textContent?.replace(/\s/g, ' ')).toContain('Mama Put, NGN 100,000');
    expect((screen.getByRole('textbox') as HTMLInputElement).value).toBe('Not a real return');
    expect((within(row).getByRole('button', { name: 'Approve refund' }) as HTMLButtonElement).disabled).toBe(true);
    for (const b of within(row).getAllByRole('button', { name: 'Decline' })) expect((b as HTMLButtonElement).disabled).toBe(true);

    // The next read succeeds: the error goes, the buttons come back, the reason is still there.
    m.failed.delete('refunds');
    rerender(queue(3));
    await waitFor(() => expect(screen.queryByTestId('refund-approval-read-error')).toBeNull());
    expect((screen.getByRole('textbox') as HTMLInputElement).value).toBe('Not a real return');
    expect((screen.getByRole('button', { name: 'Approve refund' }) as HTMLButtonElement).disabled).toBe(false);
    for (const b of screen.getAllByRole('button', { name: 'Decline' })) expect((b as HTMLButtonElement).disabled).toBe(false);

    // The field closes only when its refund has left the list after a successful read.
    m.tables.refunds = [];
    rerender(queue(4));
    await waitFor(() => expect(screen.queryByRole('textbox')).toBeNull());
  });

  it('R8.2: a refresh during a queue outage reads again and recovers', async () => {
    m.failed.add('refunds');
    const { rerender } = render(queue(1));
    expect(await screen.findByTestId('refund-approval-read-error')).toHaveTextContent(UNREAD);
    expect(screen.queryByTestId('refund-approval-row')).toBeNull();
    m.failed.delete('refunds');
    rerender(queue(2));
    expect(await screen.findByTestId('refund-approval-row')).toBeInTheDocument();
    expect(screen.queryByTestId('refund-approval-read-error')).toBeNull();
    expect(refundReads()).toBeGreaterThan(0);
  });

  it('R8.3: a refusal survives a refresh; only the admin\'s next decision or Dismiss clears it', async () => {
    m.routes['/decide'] = { status: 409, body: { error: 'refund_something_new', code: 'refund_something_new' } };
    const { rerender } = render(queue(1));
    fireEvent.click(await screen.findByRole('button', { name: 'Approve refund' }));
    expect(await screen.findByTestId('refund-approval-action-error')).toHaveTextContent('refund_something_new');
    // A refresh, then a refresh that fails and one that succeeds: the refusal stays; the read error comes and goes.
    rerender(queue(2));
    m.failed.add('refunds');
    rerender(queue(3));
    expect(await screen.findByTestId('refund-approval-read-error')).toHaveTextContent(UNREAD);
    expect(screen.getByTestId('refund-approval-action-error')).toHaveTextContent('refund_something_new');
    m.failed.delete('refunds');
    rerender(queue(4));
    await waitFor(() => expect(screen.queryByTestId('refund-approval-read-error')).toBeNull());
    expect(screen.getByTestId('refund-approval-action-error')).toHaveTextContent('refund_something_new');
    // Dismiss clears it.
    fireEvent.click(within(screen.getByTestId('refund-approval-action-error')).getByRole('button', { name: 'Dismiss' }));
    expect(screen.queryByTestId('refund-approval-action-error')).toBeNull();
    // A new refusal, then the admin's next decision clears it.
    fireEvent.click(screen.getByRole('button', { name: 'Approve refund' }));
    expect(await screen.findByTestId('refund-approval-action-error')).toBeInTheDocument();
    m.routes['/decide'] = { body: { success: true, status: 'approved', owing_now: 97000, state: 'success' } };
    fireEvent.click(screen.getByRole('button', { name: 'Approve refund' }));
    await waitFor(() => expect(screen.queryByTestId('refund-approval-action-error')).toBeNull());
  });

  it.each([
    ['pending', 'Payment not found', 'Approved, not sent yet.'],
    ['pending', 'Failed to claim refund for dispatch', 'Approved, not sent yet.'],
    ['provider_ambiguous', 'Refund outcome unknown', 'We could not confirm this refund. Please do not refund again. Our team will check it.'],
    ['provider_pending', 'internal', 'Your payment provider has accepted the refund. We check it every hour. The amount is kept back from your payouts until it is finished.'],
  ] as [string, string, string][])('R8.5: approve answered %s with an internal message ("%s"): B10/B11 or the state words show, never the message', async (state, message, words) => {
    m.routes['/decide'] = { body: { success: true, status: 'approved', owing_now: 97000, state, message } };
    render(queue(1));
    fireEvent.click(await screen.findByRole('button', { name: 'Approve refund' }));
    const notice = await screen.findByTestId('refund-approval-notices');
    expect(notice).toHaveTextContent(`Mama Put, NGN 100,000: ${words}`);
    expect(notice).not.toHaveTextContent(message);
  });
});
