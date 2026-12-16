// Waaiio Delivery rider payments by bank transfer (M631), rendered on the real riders page with the real useStepUp hook
// and StepUpDialog. Only fetch and the Supabase client are stubbed. Proves: admin and finance see the section, operations
// does not; a rider's unpaid earnings show, a blocked earning cannot be ticked; recording asks for a step-up bound to
// exactly what the route sends (sorted earning ids, kobo, reference and note with end spaces trimmed); a refusal shows in plain words
// with the unpaid total; the recorder sees no Confirm on their own payment while another admin can confirm; cancel and
// reverse need a reason; the browser never writes a table.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';

const RIDER = '22222222-2222-4222-8222-222222222222';
const E1 = 'bbbbbbbb-1111-4111-8111-111111111111';
const E2 = 'aaaaaaaa-2222-4222-8222-222222222222';
const E3 = 'cccccccc-3333-4333-8333-333333333333';
const PAY = '44444444-4444-4444-8444-444444444444';
const MINE = '55555555-5555-4555-8555-555555555555';
const OLD = '66666666-6666-4666-8666-666666666666';
const ME = '77777777-7777-4777-8777-777777777777';
const OTHER = '88888888-8888-4888-8888-888888888888';

const m = vi.hoisted(() => ({ role: 'admin', fetch: vi.fn(), directWrites: [] as string[], actionStatus: 200, actionBody: { success: true, result: { ok: true } } as Record<string, unknown> }));

vi.mock('@/lib/supabase', () => {
  const from = (table: string) => {
    const q: any = {};
    for (const k of ['select', 'order', 'eq', 'in', 'gte', 'limit']) q[k] = () => q;
    for (const kind of ['update', 'insert', 'upsert', 'delete']) q[kind] = () => { m.directWrites.push(`${kind}:${table}`); return q; };
    q.then = (r: (v: unknown) => unknown) => Promise.resolve({ data: [], error: null }).then(r);
    return q;
  };
  const auth = { getSession: async () => ({ data: { session: { access_token: 'token' } } }), setSession: async () => ({ error: null }) };
  return { supabase: { from, auth }, adminDb: { from, auth } };
});
vi.mock('@/components/AdminLayout', () => ({ useAdminSession: () => ({ role: m.role }) }));

import { manualPayDecideStepUpParams, manualPayRecordStepUpParams, manualPayReverseStepUpParams } from '../../../lib/waaiio-delivery/payouts/manual-step-up';
import WaaiioDeliveryRiders from '@/pages/WaaiioDeliveryRiders';
import { lagosToday, nairaToMinor } from '@/components/WaaiioDeliveryManualPayments';

const OVERVIEW = {
  role: 'admin', applications: [], bankChanges: [], earnings: [], terms: null, cities: [],
  members: [{ rider_id: RIDER, status: 'approved', phone: '2348031234567', name: 'Ada Obi', account: null }],
};
const payment = (id: string, recordedBy: string, extra = {}) => ({
  id, rider_id: RIDER, kind: 'payment', reverses_payment_id: null, amount_minor: 350000, currency: 'NGN', bank_reference: 'GTB-0001',
  paid_on: '2026-12-14', note: null, status: 'awaiting_confirmation', recorded_by: recordedBy, recorded_at: '2026-12-14T10:00:00Z',
  decided_by: null, decided_at: null, decide_note: null, recorded_by_name: recordedBy === ME ? 'Me Admin' : 'Other Admin',
  decided_by_name: null, rider_name: 'Ada Obi', ...extra,
});
const WAITING = { you: ME, earnings: [], payments: [payment(PAY, OTHER), payment(MINE, ME, { bank_reference: 'GTB-0002' })] };
const earning = (id: string, unpaid: number, extra = {}) => ({
  earning_id: id, job_id: 'j', kind: 'job', currency: 'NGN', earned_at: '2026-12-13T10:00:00Z', net_minor: unpaid, auto_paid_minor: 0,
  confirmed_minor: 0, pending_minor: 0, unpaid_minor: unpaid, blocked: null, order_ref: `ORD-${id.slice(0, 4)}`, ...extra,
});
const RIDER_VIEW = {
  you: ME,
  earnings: [earning(E1, 150000), earning(E2, 200000), earning(E3, 90000, { blocked: 'auto_payout_open' })],
  payments: [payment(OLD, OTHER, { status: 'confirmed', decided_by: ME, decided_by_name: 'Me Admin', reversed: false, items: [] })],
};

const API = '/api/admin/waaiio-delivery/manual-payments';
const json = (body: unknown, status = 200) => Response.json(body, { status });
const posts = () => m.fetch.mock.calls.filter(([url, init]) => String(url).endsWith(API) && init?.method === 'POST')
  .map(c => JSON.parse(String((c[1] as RequestInit).body)));
const prepares = () => m.fetch.mock.calls.filter(([url]) => String(url).endsWith('/step-up/prepare'))
  .map(c => JSON.parse(String((c[1] as RequestInit).body)));

beforeEach(() => {
  m.role = 'admin'; m.directWrites = []; m.actionStatus = 200; m.actionBody = { success: true, result: { ok: true } };
  m.fetch.mockReset();
  m.fetch.mockImplementation(async (url: string, init?: RequestInit) => {
    const get = (init?.method || 'GET') === 'GET';
    if (url.endsWith('/api/admin/waaiio-delivery/riders') && get) return json(OVERVIEW);
    if (url.endsWith(`${API}?riderId=${RIDER}`) && get) return json(RIDER_VIEW);
    if (url.endsWith(API) && get) return json(WAITING);
    if (url.endsWith('/step-up/prepare')) return json({ stepUpId: 'grant-1', factorId: 'factor', challengeId: '' });
    if (url.endsWith('/step-up/verify')) return json({ session: { access_token: 'after-mfa', refresh_token: 'r' } });
    if (url.endsWith(API)) return json(m.actionBody, m.actionStatus);
    throw new Error(`unexpected fetch ${url}`);
  });
  vi.stubEnv('VITE_API_URL', 'https://api.example.test');
  vi.stubGlobal('fetch', m.fetch);
  Element.prototype.scrollIntoView = vi.fn();
  vi.spyOn(console, 'error').mockImplementation(() => {});
});
afterEach(() => { cleanup(); vi.restoreAllMocks(); vi.unstubAllGlobals(); vi.unstubAllEnvs(); });

function authorize() {
  fireEvent.change(screen.getByPlaceholderText('000000'), { target: { value: '123456' } });
  fireEvent.click(screen.getByRole('button', { name: 'Authorize' }));
}
const section = () => screen.findByRole('region', { name: 'Rider payments by bank transfer' });
async function pickRider() {
  const s = await section();
  fireEvent.change(within(s).getByLabelText('Rider to pay'), { target: { value: RIDER } });
  return within(s).findByRole('group', { name: 'Unpaid earnings' });
}

describe('nairaToMinor', () => {
  it('turns naira into kobo and refuses anything else', () => {
    expect(nairaToMinor('3,500')).toBe(350000);
    expect(nairaToMinor('₦ 12.5')).toBe(1250);
    for (const bad of ['', '0', '-5', '1.234', 'abc']) expect(nairaToMinor(bad)).toBeNull();
  });
});

describe('Rider payments by bank transfer (admin)', () => {
  it('admin and finance see the section; operations does not', async () => {
    render(<WaaiioDeliveryRiders />);
    expect(await section()).toBeTruthy();
    cleanup();
    m.role = 'finance';
    render(<WaaiioDeliveryRiders />);
    expect(await section()).toBeTruthy();
    cleanup();
    m.role = 'operations';
    render(<WaaiioDeliveryRiders />);
    await screen.findByRole('region', { name: 'Riders' });
    expect(screen.queryByRole('region', { name: 'Rider payments by bank transfer' })).toBeNull();
    expect(m.fetch.mock.calls.some(([url]) => String(url).includes(API))).toBe(true); // only from the admin/finance renders above
  });

  it('records a payment with a step-up bound to exactly what the route sends; a blocked earning cannot be ticked', async () => {
    render(<WaaiioDeliveryRiders />);
    const g = await pickRider();
    expect(within(g).getByText(/automatic payout is sending/)).toBeTruthy();
    expect(within(g).queryByLabelText(`Pay earning ${E3}`)).toBeNull();
    fireEvent.click(within(g).getByLabelText(`Pay earning ${E1}`));
    fireEvent.click(within(g).getByLabelText(`Pay earning ${E2}`));
    expect(within(g).getByText('₦3,500')).toBeTruthy();
    fireEvent.change(within(g).getByLabelText('Amount paid in naira'), { target: { value: '3,500' } });
    fireEvent.change(within(g).getByLabelText('Bank reference'), { target: { value: ' GTB-0009 ' } });
    fireEvent.change(within(g).getByLabelText('Date paid'), { target: { value: '2026-12-14' } });
    fireEvent.change(within(g).getByLabelText('Payment note'), { target: { value: '  Paid  from Zenith ' } });
    fireEvent.click(within(g).getByRole('button', { name: 'Record payment' }));
    await waitFor(() => expect(prepares()).toHaveLength(1));
    const expected = manualPayRecordStepUpParams({ riderId: RIDER, earningIds: [E1, E2], amountMinor: 350000, bankReference: 'GTB-0009', paidOn: '2026-12-14', note: '  Paid  from Zenith ' });
    expect(prepares()[0]).toMatchObject({ actionType: 'delivery_desk_action', targetId: RIDER, params: expected });
    expect(prepares()[0].params.earning_ids).toEqual([E2, E1]);
    expect(prepares()[0].params.note).toBe('Paid  from Zenith');
    authorize();
    await waitFor(() => expect(posts()).toHaveLength(1));
    expect(posts()[0]).toEqual({ action: 'record', riderId: RIDER, earningIds: [E1, E2], amountMinor: 350000, bankReference: 'GTB-0009',
      paidOn: '2026-12-14', note: '  Paid  from Zenith ', overReason: '', stepUpId: 'grant-1' });
    expect(await screen.findByText('Recorded. A different staff member must now confirm it.')).toBeTruthy();
  });

  it('more than owed needs a reason: the warning shows the difference, the reason is bound into the step-up; less cannot be sent', async () => {
    m.actionStatus = 409;
    m.actionBody = { error: 'over_reason_required', code: 'over_reason_required', detail: { ok: false, reason: 'over_reason_required', unpaid_minor: 150000 } };
    render(<WaaiioDeliveryRiders />);
    const g = await pickRider();
    fireEvent.click(within(g).getByLabelText(`Pay earning ${E1}`));
    fireEvent.change(within(g).getByLabelText('Bank reference'), { target: { value: 'GTB-0010' } });
    const recordButton = within(g).getByRole('button', { name: 'Record payment' }) as HTMLButtonElement;
    fireEvent.change(within(g).getByLabelText('Amount paid in naira'), { target: { value: '1,000' } });
    expect(recordButton.disabled).toBe(true); // less than the ticked earnings owe
    fireEvent.change(within(g).getByLabelText('Amount paid in naira'), { target: { value: '33,000' } });
    expect(within(g).getByRole('alert').textContent).toBe('₦31,500 more than the ticked earnings owe. Write why.');
    expect(recordButton.disabled).toBe(true);
    fireEvent.change(within(g).getByLabelText('Why more than owed (needed)'), { target: { value: ' Advance agreed with ops ' } });
    expect(recordButton.disabled).toBe(false);
    fireEvent.click(recordButton);
    await waitFor(() => expect(prepares()).toHaveLength(1));
    expect(prepares()[0].params).toEqual(manualPayRecordStepUpParams({ riderId: RIDER, earningIds: [E1], amountMinor: 3300000,
      bankReference: 'GTB-0010', paidOn: lagosToday(), note: '', overReason: ' Advance agreed with ops ' }));
    expect(prepares()[0].params.over_reason).toBe('Advance agreed with ops');
    authorize();
    await waitFor(() => expect(posts()).toHaveLength(1));
    expect(posts()[0]).toMatchObject({ amountMinor: 3300000, overReason: ' Advance agreed with ops ' });
    const s = await section();
    await waitFor(() => expect(within(s).getAllByRole('alert').map(e => e.textContent)).toContain(
      'The amount is more than the ticked earnings owe. Write why (3 to 300 characters), or record exactly what they owe. Still unpaid on the ticked earnings: ₦1,500.'));
  });

  it('the confirmer sees the extra and the reason, in the list and in the step-up box, and the step-up is bound to it', async () => {
    const over = payment(PAY, OTHER, { amount_minor: 3300000, over_minor: 3150000, over_reason: 'Advance agreed with ops' });
    m.fetch.mockImplementation(async (url: string, init?: RequestInit) => {
      const get = (init?.method || 'GET') === 'GET';
      if (url.endsWith('/api/admin/waaiio-delivery/riders') && get) return json(OVERVIEW);
      if (url.endsWith(API) && get) return json({ you: ME, earnings: [], payments: [over] });
      if (url.endsWith('/step-up/prepare')) return json({ stepUpId: 'grant-1', factorId: 'factor', challengeId: '' });
      if (url.endsWith('/step-up/verify')) return json({ session: { access_token: 'after-mfa', refresh_token: 'r' } });
      if (url.endsWith(API)) return json(m.actionBody, m.actionStatus);
      throw new Error(`unexpected fetch ${url}`);
    });
    render(<WaaiioDeliveryRiders />);
    const s = await section();
    const row = await within(s).findByLabelText(`Rider payment ${PAY}`);
    expect(within(row).getByText('₦31,500 more than earned. Reason: Advance agreed with ops')).toBeTruthy();
    fireEvent.click(within(row).getByRole('button', { name: 'Confirm' }));
    await waitFor(() => expect(prepares()).toHaveLength(1));
    expect(prepares()[0]).toMatchObject({ targetId: PAY, params: manualPayDecideStepUpParams('confirm', PAY, '', 3150000) });
    expect(await screen.findByText('Confirm this rider payment of ₦33,000. It is ₦31,500 more than earned. Reason: Advance agreed with ops')).toBeTruthy();
  });

  it('the recorder cannot confirm their own payment; another payment can be confirmed; cancel needs a reason', async () => {
    render(<WaaiioDeliveryRiders />);
    const s = await section();
    const mine = await within(s).findByLabelText(`Rider payment ${MINE}`);
    expect(within(mine).queryByRole('button', { name: 'Confirm' })).toBeNull();
    expect(within(mine).getByText(/A different staff member must confirm it/)).toBeTruthy();
    expect((within(mine).getByRole('button', { name: 'Cancel it' }) as HTMLButtonElement).disabled).toBe(true);

    const other = within(s).getByLabelText(`Rider payment ${PAY}`);
    fireEvent.click(within(other).getByRole('button', { name: 'Confirm' }));
    await waitFor(() => expect(prepares()).toHaveLength(1));
    expect(prepares()[0]).toMatchObject({ targetId: PAY, params: manualPayDecideStepUpParams('confirm', PAY, '') });
    authorize();
    await waitFor(() => expect(posts()).toHaveLength(1));
    expect(posts()[0]).toEqual({ action: 'confirm', paymentId: PAY, note: '', stepUpId: 'grant-1' });

    fireEvent.change(within(mine).getByLabelText('Confirm or cancel note'), { target: { value: 'Wrong rider' } });
    fireEvent.click(within(mine).getByRole('button', { name: 'Cancel it' }));
    await waitFor(() => expect(prepares()).toHaveLength(2));
    expect(prepares()[1]).toMatchObject({ targetId: MINE, params: manualPayDecideStepUpParams('cancel', MINE, 'Wrong rider') });
  });

  it('a confirmed payment is reversed with a reason and its own step-up; the browser never writes a table', async () => {
    render(<WaaiioDeliveryRiders />);
    await pickRider();
    const s = await section();
    const past = await within(s).findByLabelText(`Payment record ${OLD}`);
    expect(within(past).getByText('Confirmed')).toBeTruthy();
    const reverse = within(past).getByRole('button', { name: 'Record a reversal' }) as HTMLButtonElement;
    expect(reverse.disabled).toBe(true);
    fireEvent.change(within(past).getByLabelText('Reversal reason'), { target: { value: 'Bank returned it' } });
    fireEvent.click(reverse);
    await waitFor(() => expect(prepares()).toHaveLength(1));
    expect(prepares()[0]).toMatchObject({ targetId: OLD, params: manualPayReverseStepUpParams(OLD, 'Bank returned it') });
    authorize();
    await waitFor(() => expect(posts()).toHaveLength(1));
    expect(posts()[0]).toEqual({ action: 'reverse', paymentId: OLD, note: 'Bank returned it', stepUpId: 'grant-1' });
    expect(m.directWrites).toEqual([]);
  });

  it('the date defaults to today in Lagos', async () => {
    render(<WaaiioDeliveryRiders />);
    const g = await pickRider();
    expect((within(g).getByLabelText('Date paid') as HTMLInputElement).value).toBe(lagosToday());
  });
});
