// Waaiio Delivery PR-6 rider payouts admin page (M624), rendered with the real useStepUp hook and StepUpDialog. Only
// fetch and the Supabase client are stubbed. Proves: the float, today's total and the cap show, with a low-float warning;
// a payout waiting for a desk check offers "Checked, send it" and a failed one "Try again", each asking for a step-up
// bound to exactly { action, note, payout_id } the route sends; a new-rider adjusted-down payout offers nothing;
// a payout at the daily cap offers "Release over the cap" (Owner Q1 = B); a top-up is recorded and approved with its own
// step-ups; operations sees the page but no money actions; the browser
// never writes a table.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';

const P1 = '11111111-1111-4111-8111-111111111111';
const P2 = '22222222-2222-4222-8222-222222222222';
const P3 = '33333333-3333-4333-8333-333333333333';
const T1 = '44444444-4444-4444-8444-444444444444';
const P4 = '55555555-5555-4555-8555-555555555555';

const m = vi.hoisted(() => ({ role: 'admin', fetch: vi.fn(), directWrites: [] as string[] }));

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

import { payoutStepUpParams, topUpDecideStepUpParams, topUpRecordStepUpParams } from '../../../lib/waaiio-delivery/payouts/step-up';
import WaaiioDeliveryPayouts from '@/pages/WaaiioDeliveryPayouts';

const row = (id: string, status: string, wait_reason: string | null, extra = {}) => ({
  id, rider_id: 'r1', job_id: 'j1', kind: 'job', amount_minor: 116000, currency: 'NGN', status, wait_reason, failed_attempts: 0,
  earned_at: '2026-12-14T10:00:00Z', updated_at: '2026-12-14T10:00:00Z', rider_name: 'Ada Obi', attempts: [], ...extra,
});
const DATA = {
  summary: { enabled: true, float_available_minor: 4000000, float_low_water_minor: 5000000, platform_today_minor: 116000,
    platform_daily_cap_minor: 100000000, by_status: {}, top_ups_awaiting: 1, adjusted_after_paid: 0 },
  attention: [
    row(P1, 'waiting_check', 'first_jobs'),
    row(P2, 'failed_final', null, { failed_attempts: 3, attempts: [{ attempt_no: 3, reference: `rdrpay_${P2}_3`, status: 'failed', failure_reason: 'Account closed' }] }),
    row(P3, 'waiting_check', 'adjusted_down'),
    row(P4, 'waiting_cap', 'platform_daily_cap'),
  ],
  recent: [],
  topUps: [{ id: T1, amount_minor: 15000000, bank_reference: 'GTB-REF-0001', note: 'Morning top-up', status: 'awaiting_approval', recorded_at: '2026-12-14T09:00:00Z' }],
};

const API = '/api/admin/waaiio-delivery/payouts';
const json = (body: unknown, status = 200) => Response.json(body, { status });
const posts = () => m.fetch.mock.calls.filter(([url, init]) => String(url).endsWith(API) && init?.method === 'POST')
  .map(c => JSON.parse(String((c[1] as RequestInit).body)));
const prepares = () => m.fetch.mock.calls.filter(([url]) => String(url).endsWith('/step-up/prepare'))
  .map(c => JSON.parse(String((c[1] as RequestInit).body)));

beforeEach(() => {
  m.role = 'admin'; m.directWrites = [];
  m.fetch.mockReset();
  m.fetch.mockImplementation(async (url: string, init?: RequestInit) => {
    if (url.endsWith(API) && (init?.method || 'GET') === 'GET') return json(DATA);
    if (url.endsWith('/step-up/prepare')) return json({ stepUpId: 'grant-1', factorId: 'factor', challengeId: '' });
    if (url.endsWith('/step-up/verify')) return json({ session: { access_token: 'after-mfa', refresh_token: 'r' } });
    if (url.endsWith(API)) return json({ success: true, result: { ok: true } });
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
const payout = (id: string) => screen.findByRole('region', { name: `Payout ${id}` });

describe('Waaiio Delivery rider payouts admin page', () => {
  it('shows the float, today against the cap and a low-float warning', async () => {
    render(<WaaiioDeliveryPayouts />);
    const f = await screen.findByRole('region', { name: 'Float' });
    expect(within(f).getByText('₦40,000')).toBeTruthy();
    expect(within(f).getByText('₦1,000,000')).toBeTruthy();
    expect(within(f).getByRole('alert').textContent).toMatch(/below the low-water line/);
  });

  it('"Checked, send it" asks for a step-up bound to exactly what the route sends', async () => {
    render(<WaaiioDeliveryPayouts />);
    const r = await payout(P1);
    expect(within(r).getByText("New rider's first jobs")).toBeTruthy();
    fireEvent.change(within(r).getByLabelText('Note'), { target: { value: '  Called the shop  ' } });
    fireEvent.click(within(r).getByRole('button', { name: 'Checked, send it' }));
    await waitFor(() => expect(prepares()).toHaveLength(1));
    expect(prepares()[0]).toMatchObject({ actionType: 'delivery_desk_action', targetId: P1, params: payoutStepUpParams('check', P1, '  Called the shop  ') });
    expect(prepares()[0].params.note).toBe('Called the shop');
    authorize();
    await waitFor(() => expect(posts()).toHaveLength(1));
    expect(posts()[0]).toEqual({ action: 'check', payoutId: P1, note: '  Called the shop  ', stepUpId: 'grant-1' });
  });

  it('a payout that failed 3 times offers "Try again"; an adjusted-down payout offers nothing', async () => {
    render(<WaaiioDeliveryPayouts />);
    const r = await payout(P2);
    expect(within(r).getByText(/Account closed/)).toBeTruthy();
    fireEvent.change(within(r).getByLabelText('Note'), { target: { value: 'New account confirmed' } });
    fireEvent.click(within(r).getByRole('button', { name: 'Try again' }));
    await waitFor(() => expect(prepares()).toHaveLength(1));
    expect(prepares()[0].params).toEqual(payoutStepUpParams('reopen', P2, 'New account confirmed'));
    const adj = await payout(P3);
    expect(within(adj).queryByRole('button')).toBeNull();
  });

  it('a payout at the daily cap offers "Release over the cap" with its own step-up (Owner Q1 = B)', async () => {
    render(<WaaiioDeliveryPayouts />);
    const r = await payout(P4);
    expect(within(r).getByText(/waits for a second admin to release it/)).toBeTruthy();
    fireEvent.change(within(r).getByLabelText('Note'), { target: { value: 'Owner asked to pay tonight' } });
    fireEvent.click(within(r).getByRole('button', { name: 'Release over the cap' }));
    await waitFor(() => expect(prepares()).toHaveLength(1));
    expect(prepares()[0]).toMatchObject({ targetId: P4, params: payoutStepUpParams('release_cap', P4, 'Owner asked to pay tonight') });
    authorize();
    await waitFor(() => expect(posts()).toHaveLength(1));
    expect(posts()[0]).toEqual({ action: 'release_cap', payoutId: P4, note: 'Owner asked to pay tonight', stepUpId: 'grant-1' });
  });

  it('a top-up is recorded and approved, each with its own step-up', async () => {
    render(<WaaiioDeliveryPayouts />);
    const t = await screen.findByRole('region', { name: 'Top-ups' });
    fireEvent.change(within(t).getByLabelText('Amount in naira'), { target: { value: '150000' } });
    fireEvent.change(within(t).getByLabelText('Bank reference'), { target: { value: 'GTB-REF-0002' } });
    fireEvent.change(within(t).getByLabelText('Top-up note'), { target: { value: 'Evening top-up' } });
    fireEvent.click(within(t).getByRole('button', { name: 'Record top-up' }));
    await waitFor(() => expect(prepares()).toHaveLength(1));
    expect(prepares()[0]).toMatchObject({ targetId: 'float', params: topUpRecordStepUpParams(15000000, 'GTB-REF-0002', 'Evening top-up') });
    authorize();
    await waitFor(() => expect(posts()).toHaveLength(1));
    expect(posts()[0]).toEqual({ action: 'top_up_record', amountMinor: 15000000, bankReference: 'GTB-REF-0002', note: 'Evening top-up', stepUpId: 'grant-1' });
    const item = within(t).getByLabelText(`Top-up ${T1}`);
    fireEvent.change(within(item).getByLabelText('Decision note'), { target: { value: 'Seen in the bank' } });
    fireEvent.click(within(item).getByRole('button', { name: 'Approve' }));
    await waitFor(() => expect(prepares()).toHaveLength(2));
    expect(prepares()[1]).toMatchObject({ targetId: T1, params: topUpDecideStepUpParams('approve', T1, 'Seen in the bank') });
  });

  it('operations sees payouts but no money actions; the browser never writes a table', async () => {
    m.role = 'operations';
    render(<WaaiioDeliveryPayouts />);
    const r = await payout(P1);
    expect(within(r).queryByRole('button')).toBeNull();
    expect(screen.queryByRole('button', { name: 'Record top-up' })).toBeNull();
    expect(m.directWrites).toEqual([]);
  });
});
