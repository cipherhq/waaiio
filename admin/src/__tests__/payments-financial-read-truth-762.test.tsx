import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const h = vi.hoisted(() => ({
  taxLines:vi.fn(), from: vi.fn(), getSession: vi.fn(), setSession: vi.fn(), fetch: vi.fn(), audit: vi.fn(),
  role: 'admin', token: 'synthetic-before-mfa', refresh: null as null | (() => Promise<void>),
}));
vi.mock('@/lib/supabase', () => ({ adminDb: { from: h.from }, supabase: { auth: { getSession: h.getSession, setSession: h.setSession } } }));
vi.mock('@/components/AdminLayout', () => ({ useAdminSession: () => ({ role: h.role, userId: 'synthetic-admin' }) }));
vi.mock('@/lib/auditLog', () => ({ logAudit: h.audit }));
vi.mock('../../../lib/tax/refund-ui',async()=>({...await vi.importActual('../../../lib/tax/refund-ui'),loadTaxRefundLines:h.taxLines}));
import Payments from '@/pages/Payments';
import { refundDisplayDb, secondDinner } from '../../../lib/tax/__tests__/refund-display-fixture';

type Result = { data: unknown[] | null; error: unknown };
const plans: Record<string, () => Promise<Result>> = {};
const updates: string[] = [];
const sources = ['payments', 'bookings', 'orders', 'businesses', 'refund_requests'];
const original = {
  id: 'payment-ordinary', business_id: 'ordinary', amount: 100, refund_amount: 0, currency: 'USD',
  gateway: 'stripe', gateway_reference: 'reference-ordinary', status: 'success', payment_method: 'card',
  booking_id: 'booking-1', order_id: 'order-1', customer_id: null, metadata: null,
  created_at: '2026-10-01T12:00:00Z',
};
const request = { id: 'request-ordinary', payment_id: original.id, business_id: 'ordinary', customer_name: 'Synthetic Customer', customer_phone: '', amount: 25, reason: 'Synthetic reason', status: 'pending', created_at: original.created_at };
function rows(table: string, data: unknown[]) { plans[table] = async () => ({ data, error: null }); }
function failed(table: string, mode: string) {
  plans[table] = async () => {
    if (mode === 'rejected') throw new Error('Synthetic network failure');
    return { data: mode === 'null' ? null : [], error: mode === 'returned' ? { message: 'Synthetic read error' } : null };
  };
}
function response(data: unknown) { return new Response(JSON.stringify(data), { status: 200 }); }
function calls(path: string) { return h.fetch.mock.calls.filter(([url]) => String(url).endsWith(path)); }
async function ready() { await screen.findByRole('button', { name: 'Export CSV' }); expect(screen.queryByRole('alert')).not.toBeInTheDocument(); }
async function refresh() { await act(async () => { await h.refresh!(); }); }

beforeEach(() => {
  vi.clearAllMocks(); h.taxLines.mockResolvedValue([{id:'item-a',label:'Appointment',remainingMinor:10000}]); h.role = 'admin'; h.token = 'synthetic-before-mfa'; h.refresh = null; updates.length = 0;
  Object.keys(plans).forEach(k => delete plans[k]);
  rows('payments', [original]); rows('bookings', [{ id: 'booking-1', business_id: 'ordinary', reference_code: 'ORDINARY-REF' }]);
  rows('orders', [{ id: 'order-1', business_id: 'ordinary', reference_code: 'ORDER-REF' }]);
  rows('businesses', [{ id: 'ordinary', name: 'Synthetic Store', category: 'retail' }]); rows('refund_requests', [request]);
  rows('refunds', []); // refund fix PR 5c: the approval queue's own read (none waiting here)
  h.from.mockImplementation((table: string) => {
    let mutation = false;
    const q: any = {
      select: () => q, order: () => q, in: () => q, eq: () => q, not: () => q,
      update: () => { mutation = true; updates.push(table); return q; },
      then: (resolve: any, reject: any) => (mutation ? Promise.resolve({ data: [], error: null }) : plans[table]()).then(resolve, reject),
    }; return q;
  });
  const nativeSetInterval = globalThis.setInterval.bind(globalThis);
  const nativeClearInterval = globalThis.clearInterval.bind(globalThis);
  const ownedInterval = Symbol('Payments refresh interval') as unknown as ReturnType<typeof setInterval>;
  vi.spyOn(globalThis, 'setInterval').mockImplementation(((...args: Parameters<typeof setInterval>) => {
    const [callback, delay] = args;
    if (delay === 30_000) {
      h.refresh = callback as () => Promise<void>;
      return ownedInterval;
    }
    return nativeSetInterval(...args);
  }) as typeof setInterval);
  vi.spyOn(globalThis, 'clearInterval').mockImplementation(handle => {
    if (handle !== ownedInterval) nativeClearInterval(handle);
  });
  vi.spyOn(window, 'confirm').mockReturnValue(true); vi.spyOn(window, 'alert').mockImplementation(() => {});
  h.getSession.mockImplementation(async () => ({ data: { session: { access_token: h.token, user: { id: 'synthetic-admin' } } } }));
  h.setSession.mockImplementation(async ({ access_token }) => { h.token = access_token; return { error: null }; });
  h.fetch.mockImplementation(async (url: string) => {
    if (url.endsWith('/step-up/prepare')) return response({ stepUpId: 'synthetic-step-up', factorId: 'synthetic-factor', challengeId: 'synthetic-challenge' });
    if (url.endsWith('/step-up/verify')) return response({ session: { access_token: 'synthetic-after-mfa', refresh_token: 'synthetic-refresh' } });
    if (url.endsWith('/payments/refund')) return response({ refundId: 'synthetic-refund', state: 'success' });
    // The panel's customer (F28, read-only route) for every role.
    if (url.includes('/api/admin/payments?id=')) return response({ data: { customer: { name: 'Synthetic Customer', email: null, phone: null } } });
    throw new Error('Unexpected synthetic endpoint: ' + url);
  });
  vi.stubGlobal('fetch', h.fetch);
});
afterEach(() => { cleanup(); vi.restoreAllMocks(); vi.unstubAllGlobals(); });

describe('#762 mounted Payments read truth', () => {
  for (const mode of ['returned', 'null', 'rejected']) {
    it.each(sources)('%s ' + mode + ' read hides incomplete data and retries', async table => {
      const prior = plans[table]; failed(table, mode);
      render(<Payments />);
      expect(await screen.findByRole('alert')).toHaveTextContent('Payment data unavailable');
      expect(screen.queryByText('No payments found')).not.toBeInTheDocument();
      expect(screen.queryByText('Synthetic Store')).not.toBeInTheDocument();
      expect(screen.queryByText('Synthetic Customer')).not.toBeInTheDocument();
      expect(screen.getByRole('button', { name: 'Export CSV' })).toBeDisabled();
      expect(screen.queryByRole('button', { name: 'Approve & Refund' })).not.toBeInTheDocument();
      expect(h.fetch).not.toHaveBeenCalled(); expect(updates).toEqual([]);
      plans[table] = prior;
      fireEvent.click(screen.getByRole('button', { name: 'Retry payment data' }));
      await screen.findByText('Synthetic Store'); await ready();
      expect(screen.getByText('Synthetic Customer')).toBeInTheDocument();
    });
  }
  it('renders true empty only after successful reads and skips unneeded relation queries', async () => {
    rows('payments', []); rows('refund_requests', []);
    render(<Payments />); await ready();
    expect(screen.getByText('No payments found')).toBeInTheDocument();
    // The page's own reads; the approval queue (refund fix PR 5c) reads refunds separately.
    expect(h.from.mock.calls.map(([table]) => table).filter(t => t !== 'refunds')).toEqual(['payments', 'refund_requests']);
    expect(h.from.mock.calls.filter(([table]) => table === 'refunds')).toHaveLength(1);
  });
  it('does not publish payments while the final refund-request read is pending', async () => {
    let release!: (r: Result) => void;
    plans.refund_requests = () => new Promise(resolve => { release = resolve; });
    render(<Payments />);
    await waitFor(() => expect(h.from).toHaveBeenCalledWith('refund_requests'));
    expect(screen.queryByText('Synthetic Store')).not.toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Export CSV' })).not.toBeInTheDocument();
    await act(async () => { release({ data: [], error: { message: 'Synthetic late error' } }); });
    expect(await screen.findByRole('alert')).toBeInTheDocument();
    expect(screen.queryByText('Synthetic Store')).not.toBeInTheDocument();
  });
  it.each(['returned', 'null', 'rejected'])('failed refresh (%s) hides stale results, cancels pending MFA and denies refund actions', async mode => {
    render(<Payments />); await ready();
    fireEvent.click(screen.getByRole('button', { name: 'Approve & Refund' }));
    await screen.findByText('Confirm operation');
    const before = h.fetch.mock.calls.length;
    failed('refund_requests', mode); await refresh();
    expect(screen.getByRole('alert')).toHaveTextContent('Previous results are stale');
    expect(screen.queryByText('Synthetic Store')).not.toBeInTheDocument();
    expect(screen.queryByText('Confirm operation')).not.toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Confirm Refund' })).not.toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Approve & Refund' })).not.toBeInTheDocument();
    expect(h.fetch).toHaveBeenCalledTimes(before); expect(updates).toEqual([]);
    rows('refund_requests', [request]); fireEvent.click(screen.getByRole('button', { name: 'Retry payment data' }));
    await screen.findByText('Synthetic Store'); await ready();
  });
  it('denies an already-verifying refund when a read fails before MFA completes', async () => {
    render(<Payments />); await ready();
    fireEvent.click(screen.getByRole('button', { name: 'Approve & Refund' })); await screen.findByText('Confirm operation');
    let release!: (r: Response) => void;
    const normal = h.fetch.getMockImplementation()!;
    h.fetch.mockImplementation((url: string, init: RequestInit) => url.endsWith('/step-up/verify') ? new Promise(resolve => { release = resolve; }) : normal(url, init));
    fireEvent.change(screen.getByPlaceholderText('000000'), { target: { value: '123456' } });
    fireEvent.click(screen.getByRole('button', { name: 'Authorize' }));
    await waitFor(() => expect(calls('/step-up/verify')).toHaveLength(1));
    failed('payments', 'returned'); await refresh();
    await act(async () => { release(response({ session: { access_token: 'synthetic-after-mfa', refresh_token: 'synthetic-refresh' } })); });
    expect(screen.getByRole('alert')).toBeInTheDocument();
    expect(calls('/payments/refund')).toHaveLength(0); expect(updates).toEqual([]);
  });
  it.each(['retail', 'church', 'mosque', 'ngo', 'crowdfunding_org'])('keeps canonical USD for %s refund row, confirmation and real MFA dialog', async category => {
    rows('businesses', [{ id: 'ordinary', name: 'Synthetic Store', category }]);
    render(<Payments />); await ready();
    const row = screen.getByText('Synthetic Customer').parentElement!;
    expect(row).toHaveTextContent('$25'); expect(row).not.toHaveTextContent('₦');
    if (category === 'retail') expect(screen.getByText('Synthetic Store')).toBeInTheDocument();
    else expect(screen.queryByText('Synthetic Store')).not.toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'Approve & Refund' }));
    expect(window.confirm).toHaveBeenCalledWith(expect.stringContaining('$25'));
    expect(await screen.findByText('Approve refund request of $25 for Synthetic Customer')).toBeInTheDocument();
    const prepare = calls('/step-up/prepare')[0][1];
    // The customer's request is bound into the refund step-up (M588 follow-up).
    expect(JSON.parse(prepare.body)).toEqual({ actionType: 'refund', targetId: original.id, params: { businessId: 'ordinary', amount: 25, reason: 'Synthetic reason', refundRequestId: request.id } });
    expect(calls('/payments/refund')).toHaveLength(0);
  });
  it.each(['missing currency', 'missing payment'])('shows unknown without inventing NGN when %s', async kind => {
    rows('payments', kind === 'missing payment' ? [] : [{ ...original, currency: null }]);
    render(<Payments />); await ready();
    expect(screen.getByText('Synthetic Customer').parentElement).toHaveTextContent('UNKNOWN 25');
    expect(document.body).not.toHaveTextContent('₦');
    fireEvent.click(screen.getByRole('button', { name: 'Approve & Refund' }));
    expect(window.confirm).toHaveBeenCalledWith(expect.stringContaining('UNKNOWN 25'));
    expect(await screen.findByText('Approve refund request of UNKNOWN 25 for Synthetic Customer')).toBeInTheDocument();
  });
  it('uses canonical GBP through ordinary detail refund and refreshed-token execution', async () => {
    rows('payments', [{ ...original, currency: 'GBP' }]); rows('refund_requests', []);
    render(<Payments />); await ready();
    const row = screen.getByText('Synthetic Store').closest('tr')!;
    expect(row).toHaveTextContent('£100');
    fireEvent.click(row);
    fireEvent.change(screen.getByRole('spinbutton'), { target: { value: '25' } });
    fireEvent.click(screen.getByRole('button', { name: 'Confirm Refund' }));
    expect(await screen.findByText('Refund £25 for payment payment-...')).toBeInTheDocument();
    fireEvent.change(screen.getByPlaceholderText('000000'), { target: { value: '123456' } });
    fireEvent.click(screen.getByRole('button', { name: 'Authorize' }));
    await waitFor(() => expect(calls('/payments/refund')).toHaveLength(1));
    const sent = calls('/payments/refund')[0][1];
    expect(sent.headers.Authorization).toBe('Bearer synthetic-after-mfa');
    expect(JSON.parse(sent.body)).toMatchObject({ paymentId: original.id, businessId: 'ordinary', amount: 25, stepUpId: 'synthetic-step-up' });
    expect(h.setSession).toHaveBeenCalledWith({ access_token: 'synthetic-after-mfa', refresh_token: 'synthetic-refresh' });
  });
  it('preserves request approval step-up and refreshed token before its synthetic mutation', async () => {
    render(<Payments />); await ready();
    fireEvent.click(screen.getByRole('button', { name: 'Approve & Refund' })); await screen.findByText('Confirm operation');
    fireEvent.change(screen.getByPlaceholderText('000000'), { target: { value: '123456' } });
    fireEvent.click(screen.getByRole('button', { name: 'Authorize' }));
    await waitFor(() => expect(calls('/payments/refund')).toHaveLength(1));
    const sent = calls('/payments/refund')[0][1];
    expect(sent.headers.Authorization).toBe('Bearer synthetic-after-mfa');
    expect(JSON.parse(sent.body)).toEqual({ paymentId: original.id, businessId: 'ordinary', amount: 25, reason: 'Synthetic reason', stepUpId: 'synthetic-step-up', refundRequestId: request.id });
    // The server approves the request after the refund; the browser never writes refund_requests.
    expect(updates).toEqual([]);
  });
  // Refund fix PR 5c: only a finished refund (state "success") is a success. A refund waiting
  // for Waaiio's approval (409 from PR 5a, or a 200) shows N22; one the provider has not
  // finished shows W4, W5 or N1. None marks a customer request approved or writes an audit.
  const W4 = 'Your payment provider has accepted the refund. We check it every hour. The amount is kept back from your payouts until it is finished.';
  const W5 = 'We could not confirm this refund. Please do not refund again. Our team will check it.';
  const N1 = 'Your payment provider has confirmed the refund. We are finishing it on our side within the hour.';
  const NOT_FINISHED: [string, number, Record<string, unknown>, string][] = [
    ['waiting for approval (409)', 409, { error: 'Waiting for approval', code: 'refund_waiting_for_approval', state: 'awaiting_approval' }, 'Waiting for approval'],
    ['waiting for approval (200)', 200, { success: true, state: 'awaiting_approval', refundId: 'r1' }, 'Waiting for approval'],
    ['provider_pending (400)', 400, { error: 'Refund pending', state: 'provider_pending' }, W4],
    ['provider_pending (200)', 200, { refundId: 'r1', state: 'provider_pending' }, W4],
    ['provider_ambiguous (400)', 400, { error: 'Unknown', state: 'provider_ambiguous' }, W5],
    ['provider_success_unfinalized (400)', 400, { error: 'Not finalized', state: 'provider_success_unfinalized' }, N1],
    ['provider_success_unfinalized (200)', 200, { refundId: 'r1', state: 'provider_success_unfinalized' }, N1],
  ];
  const answer = (status: number, body: Record<string, unknown>) => {
    const inner = h.fetch.getMockImplementation()!;
    h.fetch.mockImplementation(async (url: string, init?: unknown) => url.endsWith('/payments/refund')
      ? new Response(JSON.stringify(body), { status })
      : inner(url, init));
  };
  it.each(NOT_FINISHED)('Approve & Refund, %s: shows the words, the request stays pending, no audit', async (_name, status, body, words) => {
    answer(status, body);
    render(<Payments />); await ready();
    fireEvent.click(screen.getByRole('button', { name: 'Approve & Refund' })); await screen.findByText('Confirm operation');
    fireEvent.change(screen.getByPlaceholderText('000000'), { target: { value: '123456' } });
    fireEvent.click(screen.getByRole('button', { name: 'Authorize' }));
    await waitFor(() => expect(window.alert).toHaveBeenCalledWith(words));
    expect(updates).toEqual([]);
    expect(h.audit).not.toHaveBeenCalled();
  });
  it.each(NOT_FINISHED)('detail refund form, %s: shows the words, no success, no request approved, no audit', async (_name, status, body, words) => {
    answer(status, body);
    render(<Payments />); await ready();
    fireEvent.click(screen.getByText('Synthetic Store').closest('tr')!);
    fireEvent.change(screen.getByRole('spinbutton'), { target: { value: '25' } });
    fireEvent.click(screen.getByRole('button', { name: 'Confirm Refund' }));
    fireEvent.change(await screen.findByPlaceholderText('000000'), { target: { value: '123456' } });
    fireEvent.click(screen.getByRole('button', { name: 'Authorize' }));
    expect(await screen.findByTestId('refund-state-note')).toHaveTextContent(words);
    expect(screen.queryByText('Refund processed successfully')).not.toBeInTheDocument();
    expect(updates).toEqual([]);
    expect(h.audit).not.toHaveBeenCalled();
  });
  it('a 200 with no state (a main app without #1250) is a success: the server approved the request; no browser write', async () => {
    answer(200, { refundId: 'r1', refundRequest: 'approved' });
    render(<Payments />); await ready();
    fireEvent.click(screen.getByRole('button', { name: 'Approve & Refund' })); await screen.findByText('Confirm operation');
    fireEvent.change(screen.getByPlaceholderText('000000'), { target: { value: '123456' } });
    fireEvent.click(screen.getByRole('button', { name: 'Authorize' }));
    await waitFor(() => expect(calls('/payments/refund')).toHaveLength(1));
    await waitFor(() => expect(h.from.mock.calls.filter(([t]) => t === 'refund_requests').length).toBeGreaterThan(1));
    expect(updates).toEqual([]);
    expect(window.alert).not.toHaveBeenCalled();
  });

  it('Reject: a step-up bound to this request and the decision, then the server route; never a browser write', async () => {
    const inner = h.fetch.getMockImplementation()!;
    h.fetch.mockImplementation(async (url: string, init?: unknown) => String(url).endsWith(`/refund-requests/${request.id}/decide`)
      ? response({ success: true, status: 'rejected' })
      : inner(url, init));
    render(<Payments />); await ready();
    // Reject needs a reason (Owner 2026-12-06): off until one is typed, blank counts as none.
    const rejectButton = screen.getByRole('button', { name: 'Reject' });
    const reasonBox = screen.getByLabelText('Reason for rejection (required)');
    expect(reasonBox).toHaveAttribute('placeholder', 'Reason for rejection (required)');
    expect(rejectButton).toBeDisabled();
    fireEvent.change(reasonBox, { target: { value: '   ' } });
    expect(rejectButton).toBeDisabled();
    fireEvent.click(rejectButton);
    expect(calls('/step-up/prepare')).toHaveLength(0);
    fireEvent.change(reasonBox, { target: { value: '  Duplicate request  ' } });
    expect(rejectButton).toBeEnabled();
    fireEvent.click(rejectButton);
    expect(await screen.findByText('Reject refund request of $25 for Synthetic Customer')).toBeInTheDocument();
    expect(JSON.parse(calls('/step-up/prepare')[0][1].body)).toEqual({ actionType: 'refund_request_decide', targetId: request.id, params: { decision: 'reject', reason: 'Duplicate request' } });
    fireEvent.change(screen.getByPlaceholderText('000000'), { target: { value: '123456' } });
    fireEvent.click(screen.getByRole('button', { name: 'Authorize' }));
    await waitFor(() => expect(calls(`/refund-requests/${request.id}/decide`)).toHaveLength(1));
    expect(JSON.parse(calls(`/refund-requests/${request.id}/decide`)[0][1].body)).toEqual({ decision: 'reject', reason: 'Duplicate request', stepUpId: 'synthetic-step-up' });
    expect(updates).toEqual([]);
    expect(calls('/payments/refund')).toHaveLength(0);
  });

  it('a request an admin refund holds (processing) shows "Refund in progress" with no actions (Owner D2)', async () => {
    rows('refund_requests', [{ ...request, status: 'processing' }]);
    render(<Payments />); await ready();
    expect(screen.getByText('Pending Refund Requests (1)')).toBeInTheDocument();
    expect(screen.getByText('Refund in progress')).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Approve & Refund' })).toBeNull();
    expect(screen.queryByRole('button', { name: 'Reject' })).toBeNull();
    expect(screen.queryByLabelText('Reason for rejection (required)')).toBeNull();
  });

  it('pending requests come first: requests in progress never push one that needs a decision out of the five shown', async () => {
    const inProgress = Array.from({ length: 5 }, (_, i) => ({ ...request, id: `request-processing-${i}`, customer_name: `In Progress ${i}`, status: 'processing' }));
    rows('refund_requests', [...inProgress, { ...request, customer_name: 'Needs Decision' }]);
    render(<Payments />); await ready();
    expect(screen.getByText('Pending Refund Requests (6)')).toBeInTheDocument();
    expect(screen.getByText('Needs Decision')).toBeInTheDocument();
    expect(screen.getAllByRole('button', { name: 'Reject' })).toHaveLength(1);
    expect(screen.getAllByText('Refund in progress')).toHaveLength(4);
  });

  it('Approve & Refund and Reject are not offered to a role that cannot decide (finance)', async () => {
    h.role = 'finance';
    const inner = h.fetch.getMockImplementation()!;
    h.fetch.mockImplementation(async (url: string, init?: unknown) => String(url).endsWith('/api/admin/payments')
      ? response({ data: [{ ...original, ref: 'WA-BK-1', business_name: 'Synthetic Store', business_category: 'retail' }], truncated: false,
        refundRequests: [{ id: request.id, payment_id: original.id, business_id: 'ordinary', customer_name: 'Synthetic Customer', amount: 25, reason: 'Synthetic reason', status: 'pending', created_at: original.created_at, currency: 'USD' }] })
      : String(url).includes('/api/admin/payments?queue=waiting') ? response({ data: [] }) : inner(url, init));
    render(<Payments />);
    expect(await screen.findByText('Synthetic Customer')).toBeInTheDocument();   // finance sees the request (view only)
    expect(screen.queryByRole('button', { name: 'Reject' })).toBeNull();
    expect(screen.queryByLabelText('Reason for rejection (required)')).toBeNull();
    expect(screen.queryByRole('button', { name: 'Approve & Refund' })).toBeNull();
    expect(calls('/step-up/prepare')).toHaveLength(0);
    expect(updates).toEqual([]);
  });

  it('an approval answered 409 "already being refunded" reloads the list so the request shows as in progress', async () => {
    answer(409, { error: 'This refund request is already being refunded.', code: 'refund_request_processing' });
    render(<Payments />); await ready();
    const reads = () => h.from.mock.calls.filter(([t]) => t === 'refund_requests').length;
    const before = reads();
    fireEvent.click(screen.getByRole('button', { name: 'Approve & Refund' })); await screen.findByText('Confirm operation');
    fireEvent.change(screen.getByPlaceholderText('000000'), { target: { value: '123456' } });
    fireEvent.click(screen.getByRole('button', { name: 'Authorize' }));
    await waitFor(() => expect(window.alert).toHaveBeenCalledWith('This refund request is already being refunded.'));
    await waitFor(() => expect(reads()).toBeGreaterThan(before));
    expect(updates).toEqual([]);
  });

  it('a success where the server did not mark the request approved says so', async () => {
    answer(200, { refundId: 'r1', state: 'success' });
    render(<Payments />); await ready();
    fireEvent.click(screen.getByRole('button', { name: 'Approve & Refund' })); await screen.findByText('Confirm operation');
    fireEvent.change(screen.getByPlaceholderText('000000'), { target: { value: '123456' } });
    fireEvent.click(screen.getByRole('button', { name: 'Authorize' }));
    await waitFor(() => expect(window.alert).toHaveBeenCalledWith('Refund processed; the refund request was not marked approved. Reload to check it.'));
    expect(updates).toEqual([]);
  });
  it('detail refund form: a 200 with no state shows "Refund processed successfully"', async () => {
    answer(200, { refundId: 'r1' });
    render(<Payments />); await ready();
    fireEvent.click(screen.getByText('Synthetic Store').closest('tr')!);
    fireEvent.change(screen.getByRole('spinbutton'), { target: { value: '25' } });
    fireEvent.click(screen.getByRole('button', { name: 'Confirm Refund' }));
    fireEvent.change(await screen.findByPlaceholderText('000000'), { target: { value: '123456' } });
    fireEvent.click(screen.getByRole('button', { name: 'Authorize' }));
    expect(await screen.findByText('Refund processed successfully')).toBeInTheDocument();
    expect(h.audit).toHaveBeenCalled();
  });
  it('a 200 with any other state is not a success: an unknown state shows the server error, nothing is approved', async () => {
    answer(200, { refundId: 'r1', state: 'failed', error: 'Provider refused' });
    render(<Payments />); await ready();
    fireEvent.click(screen.getByRole('button', { name: 'Approve & Refund' })); await screen.findByText('Confirm operation');
    fireEvent.change(screen.getByPlaceholderText('000000'), { target: { value: '123456' } });
    fireEvent.click(screen.getByRole('button', { name: 'Authorize' }));
    await waitFor(() => expect(window.alert).toHaveBeenCalledWith('Provider refused'));
    expect(updates).toEqual([]);
    expect(h.audit).not.toHaveBeenCalled();
  });
});

it('each page refresh re-reads the approval queue: a newly waiting refund and a new debt figure show (refund fix PR 5c)', async () => {
  let debt = -97;
  const inner = h.fetch.getMockImplementation()!;
  h.fetch.mockImplementation(async (url: string, init?: unknown) => String(url).includes('/api/admin/payouts/figures')
    ? response({ figures: { debt_view: debt } }) : inner(url, init));
  const waiting = { id: 'waiting-1', amount: 25, business_id: 'ordinary', payment_id: original.id, created_at: original.created_at };
  rows('refunds', [waiting]);
  render(<Payments />); await screen.findByRole('button', { name: 'Export CSV' });
  await waitFor(() => expect(screen.getAllByTestId('refund-approval-row')).toHaveLength(1));
  expect(screen.getByTestId('refund-approval-row').textContent).toMatch(/would leave the shop owing USD\s97/);
  rows('refunds', [waiting, { ...waiting, id: 'waiting-2', amount: 30, created_at: '2026-10-02T12:00:00Z' }]);
  debt = -150;
  await refresh();
  await waitFor(() => expect(screen.getAllByTestId('refund-approval-row')).toHaveLength(2));
  for (const row of screen.getAllByTestId('refund-approval-row')) expect(row.textContent).toMatch(/would leave the shop owing USD\s150/);
});

it('a background refresh keeps the approval queue mounted: with the decline field open, the rows and the N13 figure update and the typed reason survives (refund fix PR 5c)', async () => {
  let debt = -97;
  const inner = h.fetch.getMockImplementation()!;
  h.fetch.mockImplementation(async (url: string, init?: unknown) => String(url).includes('/api/admin/payouts/figures')
    ? response({ figures: { debt_view: debt } }) : inner(url, init));
  const waiting = { id: 'waiting-1', amount: 25, business_id: 'ordinary', payment_id: original.id, created_at: original.created_at };
  rows('refunds', [waiting]);
  render(<Payments />); await screen.findByRole('button', { name: 'Export CSV' });
  const queue = await screen.findByTestId('refund-approval-queue');
  await waitFor(() => expect(within(queue).getByTestId('refund-approval-row').textContent).toMatch(/owing USD\s97/));
  fireEvent.click(within(queue).getByRole('button', { name: 'Decline' }));
  fireEvent.change(within(queue).getByRole('textbox'), { target: { value: 'Typed before the refresh' } });
  // A new refund starts waiting and the debt grows while the field is open.
  rows('refunds', [waiting, { ...waiting, id: 'waiting-2', amount: 30, created_at: '2026-10-02T12:00:00Z' }]);
  debt = -150;
  // Hold the refresh's read open so the page is really refreshing.
  let release!: () => void;
  const held = new Promise<void>(r => { release = r; });
  const payments = plans.payments;
  plans.payments = async () => { await held; return payments(); };
  let polling!: Promise<void>;
  await act(async () => { polling = h.refresh!(); });
  // Mid-refresh the page is hidden behind the spinner, but the queue is still mounted.
  expect(queue.isConnected).toBe(true);
  await act(async () => { release(); await polling; });
  expect(screen.getByTestId('refund-approval-queue')).toBe(queue);
  await waitFor(() => expect(within(queue).getAllByTestId('refund-approval-row')).toHaveLength(2));
  for (const row of within(queue).getAllByTestId('refund-approval-row')) expect(row.textContent).toMatch(/owing USD\s150/);
  expect((within(queue).getByRole('textbox') as HTMLInputElement).value).toBe('Typed before the refresh');
});

it('a slow, stale queue read that finishes last is ignored (refund fix PR 5c)', async () => {
  const waiting = { id: 'waiting-1', amount: 25, business_id: 'ordinary', payment_id: original.id, created_at: original.created_at };
  const fresh = { ...waiting, id: 'waiting-new', amount: 40, created_at: '2026-10-03T12:00:00Z' };
  rows('refunds', [waiting]);
  render(<Payments />); await screen.findByRole('button', { name: 'Export CSV' });
  await waitFor(() => expect(screen.getAllByTestId('refund-approval-row')).toHaveLength(1));
  // The next queue read is slow and returns the old list; the one after is quick and current.
  let releaseSlow!: () => void;
  const slow = new Promise<void>(r => { releaseSlow = r; });
  let reads = 0;
  plans.refunds = async () => {
    reads += 1;
    if (reads === 1) { await slow; return { data: [waiting], error: null }; }
    return { data: [fresh], error: null };
  };
  await refresh();
  await refresh();
  await waitFor(() => expect(screen.getByTestId('refund-approval-row').textContent).toMatch(/USD\s40/));
  await act(async () => { releaseSlow(); await slow; });
  await act(async () => { await new Promise(r => setTimeout(r, 0)); });
  expect(screen.getAllByTestId('refund-approval-row')).toHaveLength(1);
  expect(screen.getByTestId('refund-approval-row').textContent).toMatch(/USD\s40/);
});

it('keeps unknown currency explicit in ordinary detail and MFA cues', async () => {
  rows('payments', [{ ...original, currency: null }]); rows('refund_requests', []);
  render(<Payments />); await ready();
  const row = screen.getByText('Synthetic Store').closest('tr')!;
  expect(row).toHaveTextContent('UNKNOWN 100');
  fireEvent.click(row);
  expect(screen.getByRole('spinbutton')).toHaveAttribute('placeholder', 'Amount (max UNKNOWN 100)');
  fireEvent.change(screen.getByRole('spinbutton'), { target: { value: '25' } });
  fireEvent.click(screen.getByRole('button', { name: 'Confirm Refund' }));
  expect(await screen.findByText('Refund UNKNOWN 25 for payment payment-...')).toBeInTheDocument();
  expect(document.body).not.toHaveTextContent('₦');
  expect(calls('/payments/refund')).toHaveLength(0);
});

describe('#779 pending refund authorization across refreshes', () => {
  async function begin(kind: 'detail' | 'request') {
    render(<Payments />); await ready();
    if (kind === 'detail') {
      fireEvent.click(screen.getByText('Synthetic Store').closest('tr')!);
      fireEvent.change(screen.getByRole('spinbutton'), { target: { value: '25' } });
      fireEvent.click(screen.getByRole('button', { name: 'Confirm Refund' }));
    } else fireEvent.click(screen.getByRole('button', { name: 'Approve & Refund' }));
    await screen.findByText('Confirm operation');
  }
  function authorize() {
    fireEvent.change(screen.getByPlaceholderText('000000'), { target: { value: '123456' } });
    fireEvent.click(screen.getByRole('button', { name: 'Authorize' }));
  }
  function deferred<T>() {
    let resolve!: (value: T) => void;
    const promise = new Promise<T>(r => { resolve = r; });
    return { promise, resolve };
  }
  const verified = () => response({ session: { access_token: 'synthetic-after-mfa', refresh_token: 'synthetic-refresh' } });
  for (const kind of ['detail', 'request'] as const) {
    it(kind + ': unchanged successful poll preserves exact bound authorization and latest token', async () => {
      await begin(kind);
      const prepared = JSON.parse(calls('/step-up/prepare')[0][1].body);
      await refresh(); await screen.findByText('Confirm operation'); authorize();
      await waitFor(() => expect(calls('/payments/refund')).toHaveLength(1));
      const sent = calls('/payments/refund')[0][1];
      expect(sent.headers.Authorization).toBe('Bearer synthetic-after-mfa');
      expect(JSON.parse(sent.body)).toEqual({ paymentId: original.id, businessId: 'ordinary', amount: 25,
        ...(kind === 'request' ? { reason: 'Synthetic reason' } : {}), stepUpId: 'synthetic-step-up',
        ...(kind === 'request' ? { refundRequestId: request.id } : {}) });
      expect(prepared).toEqual({ actionType: 'refund', targetId: original.id,
        params: { businessId: 'ordinary', amount: 25, reason: kind === 'request' ? 'Synthetic reason' : null,
          ...(kind === 'request' ? { refundRequestId: request.id } : {}) } });
      expect(h.setSession).toHaveBeenCalledTimes(1);
    });
    it(kind + ': unrelated rows and presentation-only changes preserve target authorization', async () => {
      await begin(kind);
      rows('payments', [{ ...original, metadata: { note: 'presentation' }, updated_at: 'later' },
        { ...original, id: 'unrelated-payment', amount: 999, status: 'pending' }]);
      rows('businesses', [{ id: 'ordinary', name: 'Renamed presentation', category: 'retail' }]);
      rows('refund_requests', [request, { ...request, id: 'unrelated-request', amount: 99 }]);
      await refresh(); authorize();
      await waitFor(() => expect(calls('/payments/refund')).toHaveLength(1));
    });
    it.each(['missing', 'business', 'currency', 'status', 'amount', 'refund_amount'])(
      kind + ': changed payment %s denies with visible reason', async field => {
        await begin(kind);
        const changed = { ...original, ...(field === 'business' ? { business_id: 'different-business' }
          : field === 'currency' ? { currency: 'GBP' }
          : field === 'status' ? { status: 'refunded' }
          : field === 'amount' ? { amount: 101 } : { refund_amount: 10 }) };
        rows('payments', field === 'missing' ? [] : [changed]);
        await refresh();
        expect(screen.getByRole('alert')).toHaveTextContent('Refund details changed');
        authorize();
        await waitFor(() => expect(screen.getByRole('alert')).toHaveTextContent('Restart the refund authorization'));
        expect(calls('/payments/refund')).toHaveLength(0); expect(updates).toEqual([]);
      });
    it(kind + ': failure then recovery cannot revive an already-verifying callback', async () => {
      await begin(kind);
      const pending = deferred<Response>(); const normal = h.fetch.getMockImplementation()!;
      h.fetch.mockImplementation((url: string, init: RequestInit) => url.endsWith('/step-up/verify') ? pending.promise : normal(url, init));
      authorize(); await waitFor(() => expect(calls('/step-up/verify')).toHaveLength(1));
      failed('payments', 'returned'); await refresh();
      rows('payments', [original]); await refresh();
      await act(async () => { pending.resolve(verified()); await pending.promise; });
      await waitFor(() => expect(screen.getByRole('alert')).toHaveTextContent('Restart the refund authorization'));
      expect(calls('/payments/refund')).toHaveLength(0); expect(updates).toEqual([]);
    });
    it(kind + ': relevant change then recovery cannot revive an already-verifying callback', async () => {
      await begin(kind);
      const pending = deferred<Response>(); const normal = h.fetch.getMockImplementation()!;
      h.fetch.mockImplementation((url: string, init: RequestInit) => url.endsWith('/step-up/verify') ? pending.promise : normal(url, init));
      authorize(); await waitFor(() => expect(calls('/step-up/verify')).toHaveLength(1));
      rows('payments', [{ ...original, refund_amount: 10 }]); await refresh();
      rows('payments', [original]); await refresh();
      await act(async () => { pending.resolve(verified()); await pending.promise; });
      await waitFor(() => expect(screen.getByRole('alert')).toHaveTextContent('Restart the refund authorization'));
      expect(calls('/payments/refund')).toHaveLength(0); expect(updates).toEqual([]);
    });
    it(kind + ': unresolved reads deny dispatch and expose a restart outcome after loading', async () => {
      await begin(kind);
      const verification = deferred<Response>(); const read = deferred<Result>(); const normal = h.fetch.getMockImplementation()!;
      h.fetch.mockImplementation((url: string, init: RequestInit) => url.endsWith('/step-up/verify') ? verification.promise : normal(url, init));
      authorize(); await waitFor(() => expect(calls('/step-up/verify')).toHaveLength(1));
      plans.refund_requests = () => read.promise;
      let polling!: Promise<void>;
      await act(async () => { polling = h.refresh!(); });
      await act(async () => { verification.resolve(verified()); await verification.promise; });
      expect(calls('/payments/refund')).toHaveLength(0);
      await waitFor(() => expect(screen.getByRole('alert')).toHaveTextContent('Retry the refund after reads complete'));
      await act(async () => { read.resolve({ data: [request], error: null }); await polling; });
      await waitFor(() => expect(screen.getByRole('alert')).toHaveTextContent('Retry the refund after reads complete'));
      expect(calls('/payments/refund')).toHaveLength(0); expect(updates).toEqual([]);
    });
    it.each(['unchanged', 'changed', 'failed'])(
      kind + ': rechecks %s poll after deferred current-token retrieval', async mode => {
        await begin(kind);
        const pending = deferred<any>(); let waiting = false;
        h.getSession.mockImplementation(async () => {
          if (h.token === 'synthetic-after-mfa' && !waiting) { waiting = true; return pending.promise; }
          return { data: { session: { access_token: h.token, user: { id: 'synthetic-admin' } } } };
        });
        authorize(); await waitFor(() => expect(waiting).toBe(true));
        if (mode === 'changed') rows('payments', [{ ...original, refund_amount: 10 }]);
        if (mode === 'failed') failed('payments', 'returned');
        await refresh();
        if (mode === 'failed') { rows('payments', [original]); await refresh(); }
        await act(async () => { pending.resolve({ data: { session: { access_token: 'synthetic-latest-token', user: { id: 'synthetic-admin' } } } }); await pending.promise; });
        if (mode === 'unchanged') {
          await waitFor(() => expect(calls('/payments/refund')).toHaveLength(1));
          expect(calls('/payments/refund')[0][1].headers.Authorization).toBe('Bearer synthetic-latest-token');
        } else {
          await waitFor(() => expect(screen.getByRole('alert')).toHaveTextContent('Restart the refund authorization'));
          expect(calls('/payments/refund')).toHaveLength(0); expect(updates).toEqual([]);
        }
      });
  }
  it.each(['missing', 'payment_id', 'business_id', 'status', 'amount', 'reason'])('request context %s change denies approval', async field => {
    await begin('request');
    rows('refund_requests', field === 'missing' ? [] : [{ ...request, [field]: field === 'amount' ? 26 : 'changed' }]);
    await refresh(); expect(screen.getByRole('alert')).toHaveTextContent('Refund details changed');
    authorize(); await waitFor(() => expect(screen.getByRole('alert')).toHaveTextContent('Restart the refund authorization'));
    expect(calls('/payments/refund')).toHaveLength(0); expect(updates).toEqual([]);
  });
});

describe('#779 retire authorization when its financial request dispatches', () => {
  for (const kind of ['detail', 'request'] as const) {
    it.each([false, true])(kind + ': stateful success/readback with in-flight poll=%s does not report stale MFA', async pollDuringRequest => {
      let release!: (r: Response) => void;
      const completion = new Promise<Response>(resolve => { release = resolve; });
      const normalFetch = h.fetch.getMockImplementation()!;
      h.fetch.mockImplementation(async (url: string, init: RequestInit) => {
        if (url.endsWith('/payments/refund')) {
          rows('payments', [{ ...original, status: 'refunded', refund_amount: 25 }]);
          // The server marks the request approved after the refund (M588 follow-up).
          if (kind === 'request') rows('refund_requests', [{ ...request, status: 'approved' }]);
          return pollDuringRequest ? completion : response({ refundId: 'synthetic-refund', state: 'success', ...(kind === 'request' ? { refundRequest: 'approved' } : {}) });
        }
        return normalFetch(url, init);
      });
      const normalFrom = h.from.getMockImplementation()!;
      h.from.mockImplementation((table: string) => {
        const q = normalFrom(table);
        if (table === 'refund_requests') {
          const update = q.update;
          q.update = (payload: { status?: string }) => {
            if (payload.status === 'approved') rows('refund_requests', [{ ...request, status: 'approved' }]);
            return update(payload);
          };
        }
        return q;
      });
      render(<Payments />); await ready();
      if (kind === 'detail') {
        fireEvent.click(screen.getByText('Synthetic Store').closest('tr')!);
        fireEvent.change(screen.getByRole('spinbutton'), { target: { value: '25' } });
        fireEvent.click(screen.getByRole('button', { name: 'Confirm Refund' }));
      } else fireEvent.click(screen.getByRole('button', { name: 'Approve & Refund' }));
      await screen.findByText('Confirm operation');
      fireEvent.change(screen.getByPlaceholderText('000000'), { target: { value: '123456' } });
      fireEvent.click(screen.getByRole('button', { name: 'Authorize' }));
      await waitFor(() => expect(calls('/payments/refund')).toHaveLength(1));
      if (pollDuringRequest) {
        await refresh();
        expect(screen.queryByRole('alert')).not.toBeInTheDocument();
        expect(document.body).not.toHaveTextContent('Restart the refund authorization');
        await act(async () => { release(response({ refundId: 'synthetic-refund', state: 'success', ...(kind === 'request' ? { refundRequest: 'approved' } : {}) })); await completion; });
      }
      if (kind === 'request') { await waitFor(() => expect(screen.queryByRole('button', { name: 'Approve & Refund' })).not.toBeInTheDocument()); expect(updates).toEqual([]); }
      else await screen.findByText('Refund processed successfully');
      await waitFor(() => expect(screen.queryByText('Confirm operation')).not.toBeInTheDocument());
      await refresh();
      await ready();
      expect(calls('/payments/refund')).toHaveLength(1);
      expect(document.body).not.toHaveTextContent('Restart the refund authorization');
      expect(screen.queryByRole('alert')).not.toBeInTheDocument();
      if (kind === 'request') expect(screen.queryByRole('button', { name: 'Approve & Refund' })).not.toBeInTheDocument();
      else expect(screen.getByText('Refund processed successfully')).toBeInTheDocument();
      expect(calls('/payments/refund')[0][1].headers.Authorization).toBe('Bearer synthetic-after-mfa');
    });
  }
});


describe('#980 tax refund selection and admin step-up',()=>{
 it('binds identical selected lines and request ID before and after MFA',async()=>{
  rows('payments',[{...original,tax_allocation:{version:1}}]);rows('refund_requests',[]);
  render(<Payments/>);await ready();fireEvent.click(screen.getByText('Synthetic Store').closest('tr')!);
  await screen.findByText('Choose item amounts');fireEvent.click(screen.getByLabelText('Choose item amounts'));
  fireEvent.change(screen.getByLabelText('Refund for Appointment'),{target:{value:'25.50'}});
  fireEvent.click(screen.getByRole('button',{name:'Confirm Refund'}));await screen.findByText('Confirm operation');
  const prepared=JSON.parse(calls('/step-up/prepare')[0][1].body);
  fireEvent.change(screen.getByPlaceholderText('000000'),{target:{value:'123456'}});
  fireEvent.click(screen.getByRole('button',{name:'Authorize'}));
  await waitFor(()=>expect(calls('/payments/refund')).toHaveLength(1));
  const sent=JSON.parse(calls('/payments/refund')[0][1].body);
  expect(sent).toMatchObject({amount:25.5,taxSelection:{mode:'lines',lines:[{id:'item-a',grossAmount:2550}]}});
  expect(sent.requestId).toMatch(/^[0-9a-f-]{36}$/);
  expect(prepared.params).toEqual({businessId:'ordinary',amount:25.5,reason:null,taxSelection:sent.taxSelection,requestId:sent.requestId});
 });
 it('distinguishes repeated refund items and binds the intended line through admin MFA',async()=>{
  const {loadTaxRefundLines}=await vi.importActual<typeof import('../../../lib/tax/refund-ui')>('../../../lib/tax/refund-ui');
  h.taxLines.mockResolvedValueOnce(await loadTaxRefundLines(refundDisplayDb(),'payment','ordinary'));
  rows('payments',[{...original,tax_allocation:{version:1}}]);rows('refund_requests',[]);
  render(<Payments/>);await ready();fireEvent.click(screen.getByText('Synthetic Store').closest('tr')!);
  await screen.findByText('Choose item amounts');fireEvent.click(screen.getByLabelText('Choose item amounts'));
  expect(screen.getByLabelText('Refund for Dinner — item 1 — with Extra')).toBeInTheDocument();
  fireEvent.change(screen.getByLabelText('Refund for Dinner — item 2 — with Extra'),{target:{value:'5.00'}});
  fireEvent.click(screen.getByRole('button',{name:'Confirm Refund'}));await screen.findByText('Confirm operation');
  const prepared=JSON.parse(calls('/step-up/prepare')[0][1].body);
  fireEvent.change(screen.getByPlaceholderText('000000'),{target:{value:'123456'}});
  fireEvent.click(screen.getByRole('button',{name:'Authorize'}));await waitFor(()=>expect(calls('/payments/refund')).toHaveLength(1));
  const sent=JSON.parse(calls('/payments/refund')[0][1].body);
  expect(sent).toMatchObject({amount:5,taxSelection:{mode:'lines',lines:[{id:secondDinner,grossAmount:500}]}});
  expect(prepared.params.taxSelection).toEqual(sent.taxSelection);
 });
 it('binds zero-value quantity returns through MFA without a positive amount',async()=>{
  rows('payments',[{...original,tax_allocation:{version:1}}]);rows('refund_requests',[]);
  h.taxLines.mockResolvedValueOnce([{id:'free',label:'Sample',remainingMinor:0,zeroValue:true,quantity:1}]);
  render(<Payments/>);await ready();fireEvent.click(screen.getByText('Synthetic Store').closest('tr')!);
  await screen.findByText('Record a no-value item return');fireEvent.click(screen.getByLabelText('Record a no-value item return'));
  fireEvent.change(screen.getByLabelText('Return quantity for Sample'),{target:{value:'1'}});
  fireEvent.click(screen.getByRole('button',{name:'Confirm Refund'}));await screen.findByText('Confirm operation');
  fireEvent.change(screen.getByPlaceholderText('000000'),{target:{value:'123456'}});fireEvent.click(screen.getByRole('button',{name:'Authorize'}));
  await waitFor(()=>expect(calls('/payments/refund')).toHaveLength(1));
  expect(JSON.parse(calls('/payments/refund')[0][1].body)).toMatchObject({amount:0,taxSelection:{mode:'items',items:[{id:'free',quantity:1}]}});
 });
 it('refuses a tax partial refund request until items are selected',async()=>{
  rows('payments',[{...original,tax_allocation:{version:1}}]);
  render(<Payments/>);await ready();fireEvent.click(screen.getByRole('button',{name:'Approve & Refund'}));
  await screen.findByText('This request needs item selection. Open the payment refund form and choose the item amounts before authorizing.');
  expect(calls('/step-up/prepare')).toHaveLength(0);expect(calls('/payments/refund')).toHaveLength(0);
 });
});

describe('Payments headline counts successful payments only (#1108)', () => {
  it('excludes failed and pending amounts from the collected total, per currency', async () => {
    rows('payments', [
      { ...original, id: 'ngn-success', currency: 'NGN', amount: 7_689_741, status: 'success' },
      { ...original, id: 'ngn-failed', currency: 'NGN', amount: 2_750_000, status: 'failed' },
      { ...original, id: 'ngn-pending', currency: 'NGN', amount: 97_000, status: 'pending' },
      { ...original, id: 'usd-success', currency: 'USD', amount: 100, status: 'success' },
      { ...original, id: 'usd-failed', currency: 'USD', amount: 900, status: 'failed' },
    ]);
    render(<Payments />);
    await ready();
    const card = screen.getByText('Collected: successful payments only').parentElement!;
    expect(card).toHaveTextContent('7,689,741');
    expect(card).toHaveTextContent('$100');
    // The old card added every status: NGN 10,536,741 and USD 1,000.
    expect(card).not.toHaveTextContent('10,536,741');
    expect(card).not.toHaveTextContent('1,000');
    expect(screen.getByText('Successful (of 5)').parentElement!).toHaveTextContent('2');
  });
});

// Item 4 (M597): refund request amounts keep pence and cents, and the page compares money
// in whole pence or cents. 20.15 - 5.10 is 15.049999999999999 in floats, not 15.05.
describe('refund request amounts with pence and cents (M597)', () => {
  const left = { amount: 20.15, refund_amount: 5.10 };
  const ITEMS = 'Choose item amounts that match the refund request before approving it.';
  it('the float leftover these cases rely on is real', () => {
    expect(left.amount - left.refund_amount).not.toBe(15.05);
    expect(left.amount - left.refund_amount > 15.05).toBe(false);
  });
  async function authorize() {
    await screen.findByText('Confirm operation');
    fireEvent.change(screen.getByPlaceholderText('000000'), { target: { value: '123456' } });
    fireEvent.click(screen.getByRole('button', { name: 'Authorize' }));
    await waitFor(() => expect(calls('/payments/refund')).toHaveLength(1));
    return JSON.parse(calls('/payments/refund')[0][1].body);
  }
  it('a £15.50 request is listed and confirmed as £15.50, and approved at 15.5', async () => {
    rows('payments', [{ ...original, currency: 'GBP', amount: 15.5 }]); rows('refund_requests', [{ ...request, amount: 15.5 }]);
    render(<Payments />); await ready();
    expect(screen.getByText('Synthetic Customer').parentElement).toHaveTextContent('£15.50');
    fireEvent.click(screen.getByRole('button', { name: 'Approve & Refund' }));
    expect(window.confirm).toHaveBeenCalledWith(expect.stringContaining('£15.50'));
    expect(await authorize()).toMatchObject({ amount: 15.5, refundRequestId: request.id });
  });
  it('taxed: a 15.05 request for the 15.05 left of 20.15 (5.10 refunded) is approved directly, with no item selection', async () => {
    rows('payments', [{ ...original, ...left, currency: 'GBP', tax_allocation: { version: 1 } }]); rows('refund_requests', [{ ...request, amount: 15.05 }]);
    render(<Payments />); await ready();
    fireEvent.click(screen.getByRole('button', { name: 'Approve & Refund' }));
    expect(await authorize()).toMatchObject({ amount: 15.05, refundRequestId: request.id });
    expect(screen.queryByText(/needs item selection/)).not.toBeInTheDocument();
  });
  it('manual refund: the full 15.05 left of 20.15 (5.10 refunded) is accepted, not "Maximum refundable"', async () => {
    rows('payments', [{ ...original, ...left, currency: 'GBP' }]); rows('refund_requests', []);
    render(<Payments />); await ready();
    fireEvent.click(screen.getByText('Synthetic Store').closest('tr')!);
    fireEvent.change(screen.getByRole('spinbutton'), { target: { value: '15.05' } });
    fireEvent.click(screen.getByRole('button', { name: 'Confirm Refund' }));
    expect(await authorize()).toMatchObject({ amount: 15.05 });
    expect(screen.queryByText(/Maximum refundable/)).not.toBeInTheDocument();
  });
  it('manual taxed refund: selecting every item (15.05) against the 15.05 left is accepted', async () => {
    h.taxLines.mockResolvedValue([{ id: 'item-a', label: 'Appointment', remainingMinor: 1505 }]);
    rows('payments', [{ ...original, ...left, currency: 'GBP', tax_allocation: { version: 1 } }]); rows('refund_requests', []);
    render(<Payments />); await ready();
    fireEvent.click(screen.getByText('Synthetic Store').closest('tr')!);
    await screen.findByText('Choose item amounts'); fireEvent.click(screen.getByLabelText('Choose item amounts'));
    fireEvent.change(screen.getByLabelText('Refund for Appointment'), { target: { value: '15.05' } });
    fireEvent.click(screen.getByRole('button', { name: 'Confirm Refund' }));
    expect(await authorize()).toMatchObject({ amount: 15.05, taxSelection: { mode: 'lines', lines: [{ id: 'item-a', grossAmount: 1505 }] } });
    expect(screen.queryByText(/Maximum refundable/)).not.toBeInTheDocument();
  });
  it('taxed request smaller than what is left: a matching selection is approved; one 1p short is refused', async () => {
    rows('payments', [{ ...original, ...left, currency: 'GBP', tax_allocation: { version: 1 } }]); rows('refund_requests', [{ ...request, amount: 10.05 }]);
    render(<Payments />); await ready();
    fireEvent.click(screen.getByRole('button', { name: 'Approve & Refund' }));
    await screen.findByText(/needs item selection/);
    await screen.findByText('Choose item amounts'); fireEvent.click(screen.getByLabelText('Choose item amounts'));
    fireEvent.change(screen.getByLabelText('Refund for Appointment'), { target: { value: '10.04' } });
    fireEvent.click(screen.getByRole('button', { name: 'Confirm Refund' }));
    expect(await screen.findByText(ITEMS)).toBeInTheDocument();
    expect(calls('/step-up/prepare')).toHaveLength(0);
    fireEvent.change(screen.getByLabelText('Refund for Appointment'), { target: { value: '10.05' } });
    fireEvent.click(screen.getByRole('button', { name: 'Confirm Refund' }));
    expect(await authorize()).toMatchObject({ amount: 10.05, refundRequestId: request.id });
  });
});
