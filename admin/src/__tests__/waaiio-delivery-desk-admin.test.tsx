// Waaiio Delivery PR-5a dispatch desk admin page (M617), rendered with the real useStepUp hook and StepUpDialog. Only
// fetch and the Supabase client are stubbed. Proves: tasks and live jobs show; each job offers only its stage's actions
// (a courier's pickup, claims on ended jobs, goods back); an offer posts its note without a step-up; "Rider confirmed by
// phone" and a cancel ask for a step-up bound to exactly { action, job_id, note } the route sends (AT-21); open claims
// and holds have their own controls (holds: admin and finance); reveal never shows a delivery code; finance sees the
// desk but no job actions; the browser never writes a table.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';

const JOB = '11111111-1111-4111-8111-111111111111';
const JOB2 = '22222222-2222-4222-8222-222222222222';
const TASK = '33333333-3333-4333-8333-333333333333';
const RIDER = '44444444-4444-4444-8444-444444444444';
const JOB3 = '55555555-5555-4555-8555-555555555555';
const CLAIM = '66666666-6666-4666-8666-666666666666';
const HOLD = '77777777-7777-4777-8777-777777777777';
const HOLD2 = '77777777-7777-4777-8777-777777777778';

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

import { deskStepUpParams } from '../../../lib/waaiio-delivery/desk-step-up';
import WaaiioDeliveryDesk, { actionsFor } from '@/pages/WaaiioDeliveryDesk';

const DESK = {
  tasks: [{ id: TASK, job_id: JOB, order_id: 'o1', business_id: 'b1', kind: 'release_late', details: {}, status: 'open', created_at: '2026-12-14T10:00:00Z' }],
  jobs: [
    { id: JOB, order_id: 'o1', business_id: 'b1', status: 'searching', rider_name: null, ready_at: '2026-12-14T10:20:00Z', updated_at: '2026-12-14T10:00:00Z',
      waaiio: { fee_minor: 145000, rider_pay_minor: 116000, no_rider_reason: null } },
    { id: JOB2, order_id: 'o2', business_id: 'b1', status: 'picked_up', rider_name: 'Ada', ready_at: null, updated_at: '2026-12-14T10:00:00Z',
      waaiio: { fee_minor: 145000, rider_pay_minor: 116000, no_rider_reason: null } },
    { id: JOB3, order_id: 'o3', business_id: 'b1', status: 'courier_booked', rider_name: 'Gokada', ready_at: null, updated_at: '2026-12-14T10:00:00Z',
      waaiio: { fee_minor: 145000, rider_pay_minor: 116000, no_rider_reason: null, assignment: 'courier' } },
  ],
  claims: [{ id: CLAIM, job_id: JOB2, kind: 'damaged', reported_by: 'customer', goods_value_minor: 500000, created_at: '2026-12-14T11:00:00Z' }],
  holds: [{ id: HOLD, job_id: JOB3, kind: 'courier_cost', reason: 'courier', created_at: '2026-12-14T11:00:00Z' },
    { id: HOLD2, job_id: JOB2, kind: 'rider_pay', reason: 'claim_not_delivered', created_at: '2026-12-14T12:00:00Z' }],
};

const API = '/api/admin/waaiio-delivery/desk';
const json = (body: unknown, status = 200) => Response.json(body, { status });
const posts = () => m.fetch.mock.calls.filter(([url, init]) => String(url).endsWith(API) && init?.method === 'POST')
  .map(c => JSON.parse(String((c[1] as RequestInit).body)));
const prepares = () => m.fetch.mock.calls.filter(([url]) => String(url).endsWith('/step-up/prepare'))
  .map(c => JSON.parse(String((c[1] as RequestInit).body)));

beforeEach(() => {
  m.role = 'admin'; m.directWrites = [];
  m.fetch.mockReset();
  m.fetch.mockImplementation(async (url: string, init?: RequestInit) => {
    if (url.endsWith(API) && (init?.method || 'GET') === 'GET') return json(DESK);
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
const job = (id: string) => screen.findByRole('region', { name: `Job ${id}` });

describe('Waaiio Delivery desk admin page', () => {
  it('shows open tasks and live jobs; each stage offers only its actions', async () => {
    render(<WaaiioDeliveryDesk />);
    const tasks = await screen.findByRole('region', { name: 'Desk tasks' });
    expect(within(tasks).getByText(/Shop has not released the order/)).toBeTruthy();
    const options = (id: string) => within(screen.getByRole('region', { name: `Job ${id}` })).getAllByRole('option').map(o => o.getAttribute('value')).filter(Boolean);
    await job(JOB);
    expect(options(JOB)).toEqual(actionsFor('searching'));
    expect(options(JOB2)).toEqual(['delivered_code', 'delivered_phone', 'cancel', 'reveal']);
    // A courier's pickup is confirmed by the desk; ended jobs take claims, and a cancelled one its goods back.
    expect(options(JOB3)).toEqual(['picked_up', 'cancel', 'reveal']);
    expect(actionsFor('delivered')).toEqual(['claim_open']);
    expect(actionsFor('cancelled', { goods_back_due_from: '2026-12-14T10:00:00Z', goods_back_at: null })).toEqual(['goods_back', 'claim_open']);
    expect(actionsFor('cancelled', {})).toEqual(['claim_open']);
    expect(actionsFor('searching')).toContain('extend_wait');
  });

  it('an offer posts the rider with no step-up', async () => {
    render(<WaaiioDeliveryDesk />);
    const r = await job(JOB);
    fireEvent.change(within(r).getByLabelText('Action'), { target: { value: 'offer' } });
    fireEvent.change(within(r).getByLabelText('Rider id'), { target: { value: RIDER } });
    fireEvent.change(within(r).getByLabelText('Note'), { target: { value: 'Rider called the desk' } });
    fireEvent.click(within(r).getByRole('button', { name: 'Do it' }));
    await waitFor(() => expect(posts()).toHaveLength(1));
    expect(posts()[0]).toEqual({ action: 'offer', jobId: JOB, args: { rider_id: RIDER }, note: 'Rider called the desk' });
    expect(prepares()).toEqual([]);
  });

  it('an open claim is decided with a note and a step-up bound to the claim and the decision', async () => {
    render(<WaaiioDeliveryDesk />);
    const c = await screen.findByLabelText(`Claim ${CLAIM}`);
    fireEvent.change(within(c).getByLabelText('Decision'), { target: { value: 'accepted' } });
    fireEvent.change(within(c).getByLabelText('Decision note'), { target: { value: 'Photos confirm the damage' } });
    fireEvent.click(within(c).getByRole('button', { name: 'Save decision' }));
    await waitFor(() => expect(prepares()).toHaveLength(1));
    expect(prepares()[0].params).toEqual(deskStepUpParams('claim_decide', JOB2, 'Photos confirm the damage', { claim_id: CLAIM, decision: 'accepted' }));
    authorize();
    await waitFor(() => expect(posts()).toHaveLength(1));
    expect(posts()[0]).toMatchObject({ action: 'claim_decide', jobId: JOB2, args: { claim_id: CLAIM, decision: 'accepted' }, stepUpId: 'grant-1' });
  });

  it('finance clears a hold with a note and a step-up bound to the hold; operations sees no clear control', async () => {
    m.role = 'finance';
    render(<WaaiioDeliveryDesk />);
    const h = await screen.findByLabelText(`Hold ${HOLD}`);
    fireEvent.change(within(h).getByLabelText('Clear note'), { target: { value: 'Receipt matches the cost' } });
    fireEvent.click(within(h).getByRole('button', { name: 'Clear hold' }));
    await waitFor(() => expect(prepares()).toHaveLength(1));
    expect(prepares()[0].params).toEqual(deskStepUpParams('clear_hold', JOB3, 'Receipt matches the cost', { hold_id: HOLD }));
    cleanup();
    m.role = 'operations';
    render(<WaaiioDeliveryDesk />);
    const h2 = await screen.findByLabelText(`Hold ${HOLD}`);
    expect(within(h2).queryByRole('button', { name: 'Clear hold' })).toBeNull();
  });

  it('a "not delivered" claim\'s pay hold: release or cancel the pay, each bound to the decision', async () => {
    m.role = 'finance';
    render(<WaaiioDeliveryDesk />);
    const h = await screen.findByLabelText(`Hold ${HOLD2}`);
    expect(within(h).getByRole('button', { name: 'Release pay' })).toBeTruthy();
    fireEvent.change(within(h).getByLabelText('Clear note'), { target: { value: 'Rider left it at the wrong gate' } });
    fireEvent.click(within(h).getByRole('button', { name: 'Cancel pay' }));
    await waitFor(() => expect(prepares()).toHaveLength(1));
    expect(prepares()[0].params).toEqual(deskStepUpParams('clear_hold', JOB2, 'Rider left it at the wrong gate',
      { hold_id: HOLD2, decision: 'cancel_pay' }));
    authorize();
    await waitFor(() => expect(posts()).toHaveLength(1));
    expect(posts()[0]).toMatchObject({ action: 'clear_hold', jobId: JOB2, args: { hold_id: HOLD2, decision: 'cancel_pay' } });
    // A courier cost has no "Cancel pay".
    expect(within(await screen.findByLabelText(`Hold ${HOLD}`)).queryByRole('button', { name: 'Cancel pay' })).toBeNull();
  });

  it('reveal shows phones and a courier\'s pickup code, never a delivery code', async () => {
    m.fetch.mockImplementation(async (url: string, init?: RequestInit) => {
      if (url.endsWith(API) && (init?.method || 'GET') === 'GET') return json(DESK);
      if (url.endsWith(API)) return json({ success: true, result: { ok: true, pickup_code: '4321', delivery_code: '9876', rider_phone: '2348011112222' } });
      throw new Error(`unexpected fetch ${url}`);
    });
    render(<WaaiioDeliveryDesk />);
    const r = await job(JOB3);
    fireEvent.change(within(r).getByLabelText('Action'), { target: { value: 'reveal' } });
    fireEvent.change(within(r).getByLabelText('Show'), { target: { value: 'codes' } });
    expect(within(r).queryByLabelText('Note')).toBeNull();
    fireEvent.click(within(r).getByRole('button', { name: 'Do it' }));
    await within(r).findByText('4321');
    expect(within(r).queryByText(/9876/)).toBeNull();
  });

  it('"Rider confirmed by phone" asks for a step-up bound to exactly what the route sends (AT-21)', async () => {
    render(<WaaiioDeliveryDesk />);
    const r = await job(JOB);
    fireEvent.change(within(r).getByLabelText('Action'), { target: { value: 'confirm_by_phone' } });
    fireEvent.change(within(r).getByLabelText('Rider id'), { target: { value: RIDER } });
    fireEvent.change(within(r).getByLabelText('Note'), { target: { value: '  Rider called the desk  ' } });
    fireEvent.click(within(r).getByRole('button', { name: 'Do it' }));
    await waitFor(() => expect(prepares()).toHaveLength(1));
    expect(prepares()[0]).toMatchObject({ actionType: 'delivery_desk_action', targetId: JOB,
      params: deskStepUpParams('confirm_by_phone', JOB, '  Rider called the desk  ', { rider_id: RIDER }) });
    expect(prepares()[0].params.note).toBe('Rider called the desk');
    // The step-up is bound to the rider it assigns (M617: private.wdj_desk_step_up_text).
    expect(prepares()[0].params.rider_id).toBe(RIDER);
    authorize();
    await waitFor(() => expect(posts()).toHaveLength(1));
    expect(posts()[0]).toEqual({ action: 'confirm_by_phone', jobId: JOB, args: { rider_id: RIDER }, note: '  Rider called the desk  ', stepUpId: 'grant-1' });
  });

  it('a cancel after pickup sends its kind with the step-up', async () => {
    render(<WaaiioDeliveryDesk />);
    const r = await job(JOB2);
    fireEvent.change(within(r).getByLabelText('Action'), { target: { value: 'cancel' } });
    fireEvent.change(within(r).getByLabelText('Cancel reason'), { target: { value: 'door_refused' } });
    fireEvent.change(within(r).getByLabelText('Note'), { target: { value: 'Customer refused at the door' } });
    fireEvent.click(within(r).getByRole('button', { name: 'Do it' }));
    await waitFor(() => expect(prepares()).toHaveLength(1));
    expect(prepares()[0].params).toEqual({ action: 'cancel', job_id: JOB2, note: 'Customer refused at the door', kind: 'door_refused' });
    authorize();
    await waitFor(() => expect(posts()).toHaveLength(1));
    expect(posts()[0]).toMatchObject({ action: 'cancel', jobId: JOB2, args: { kind: 'door_refused' }, stepUpId: 'grant-1' });
  });

  it('finance sees the desk but no job actions; the browser never writes a table', async () => {
    m.role = 'finance';
    render(<WaaiioDeliveryDesk />);
    const r = await job(JOB);
    expect(within(r).queryByLabelText('Action')).toBeNull();
    expect(m.directWrites).toEqual([]);
  });
});
