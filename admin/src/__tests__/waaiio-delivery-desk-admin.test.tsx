// Waaiio Delivery PR-5a dispatch desk admin page (M617), rendered with the real useStepUp hook and StepUpDialog. Only
// fetch and the Supabase client are stubbed. Proves: tasks and live jobs show; each job offers only its stage's actions;
// an offer posts without a step-up; "Rider confirmed by phone" and a cancel ask for a step-up bound to exactly
// { action, job_id, note } the route sends (AT-21); finance sees the desk but no job actions; the browser never writes a table.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';

const JOB = '11111111-1111-4111-8111-111111111111';
const JOB2 = '22222222-2222-4222-8222-222222222222';
const TASK = '33333333-3333-4333-8333-333333333333';
const RIDER = '44444444-4444-4444-8444-444444444444';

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
  ],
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
    expect(actionsFor('delivered')).toEqual([]);
  });

  it('an offer posts the rider with no step-up', async () => {
    render(<WaaiioDeliveryDesk />);
    const r = await job(JOB);
    fireEvent.change(within(r).getByLabelText('Action'), { target: { value: 'offer' } });
    fireEvent.change(within(r).getByLabelText('Rider id'), { target: { value: RIDER } });
    fireEvent.click(within(r).getByRole('button', { name: 'Do it' }));
    await waitFor(() => expect(posts()).toHaveLength(1));
    expect(posts()[0]).toEqual({ action: 'offer', jobId: JOB, args: { rider_id: RIDER }, note: '' });
    expect(prepares()).toEqual([]);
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
