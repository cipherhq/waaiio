// Waaiio Delivery PR-4 riders admin page (M605), rendered with the real useStepUp hook and StepUpDialog. Only fetch
// and the Supabase client are stubbed. Proves: each role sees only its sections (OL6); approve / ask for more /
// reject post exactly what the admin chose (OL-T4); a name mismatch shows and needs the override reason; a bank
// change decision and an earning correction ask for a step-up bound to exactly the values the route sends (AT-27);
// a photo opens only through the 60-second link the server gives (AT-27f); the browser never writes a table.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';

const APP = '11111111-1111-4111-8111-111111111111';
const RIDER = '22222222-2222-4222-8222-222222222222';
const CHANGE = '33333333-3333-4333-8333-333333333333';
const EARN = '44444444-4444-4444-8444-444444444444';
const DOC = '55555555-5555-4555-8555-555555555555';
const LAGOS = '66666666-6666-4666-8666-666666666666';

const m = vi.hoisted(() => ({
  role: 'admin', fetch: vi.fn(), directWrites: [] as string[], open: vi.fn(),
  actionStatus: 200, actionBody: { success: true } as Record<string, unknown>,
}));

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

import { adjustStepUpParams, approveStepUpParams, bankDecisionStepUpParams } from '../../../lib/waaiio-delivery/riders/step-up-params';
import WaaiioDeliveryRiders from '@/pages/WaaiioDeliveryRiders';

const OVERVIEW = {
  role: 'admin',
  applications: [{ id: APP, rider_id: RIDER, channel: 'whatsapp', status: 'submitted', full_name: 'Ada Obi', city_id: LAGOS,
    vehicle_type: 'bike', submitted_at: '2026-12-09T09:00:00Z', phone: '2348031234567' }],
  members: [{ rider_id: RIDER, status: 'approved', status_at: '2026-12-01T00:00:00Z', status_reason: null, phone: '2348031234567', name: 'Ada Obi',
    account: { bank_name: 'Access Bank', account_last4: '0004', status: 'active', hold_until: null } }],
  bankChanges: [{ id: CHANGE, rider_id: RIDER, purpose: 'change', bank_name: 'GTBank', account_last4: '6789', resolved_name: 'ADA OBI',
    name_match: 'pass', status: 'awaiting_admin', phone: '2348031234567' }],
  earnings: [{ id: EARN, rider_id: RIDER, job_id: 'j1', amount_minor: 184000, currency: 'NGN', kind: 'job', reason: null, created_at: '2026-12-08T10:00:00Z' }],
  terms: { version: 1, body: 'Rider terms v1', owner_ok_ref: 'Owner 12-08', published_at: '2026-12-08T00:00:00Z' },
  cities: [{ id: LAGOS, name: 'Lagos', active: true }],
};
const DETAIL = {
  application: { id: APP, rider_id: RIDER, status: 'submitted', full_name: 'Ada Obi', phone: '2348031234567', date_of_birth: '1995-12-25',
    city_id: LAGOS, vehicle_type: 'bike', plate_number: 'LAG 123', id_type: 'nin', id_number_last4: '8901', nin_last4: '8901',
    lasrra_held: true, lasdri_held: false, emergency_name: 'Obi', emergency_phone: '2348000000000', orientation_passed_at: '2026-12-09T08:00:00Z',
    terms_version: 1, nin_check: null },
  documents: [{ id: DOC, kind: 'selfie', content_type: 'image/jpeg', size_bytes: 1000, uploaded_via: 'whatsapp', uploaded_at: '2026-12-09T08:00:00Z',
    superseded_at: null, deleted_at: null }],
  accounts: [{ id: 'acct', purpose: 'signup', bank_name: 'Access Bank', account_last4: '0004', resolved_name: 'JOHN DOE', name_match: 'mismatch', status: 'awaiting_admin' }],
  duplicates: [{ rider_id: null, what: 'shop_phone', member_status: null }],
};

const API = '/api/admin/waaiio-delivery/riders';
const json = (body: unknown, status = 200) => Response.json(body, { status });
const posts = () => m.fetch.mock.calls.filter(([url, init]) => String(url).endsWith(API) && init?.method === 'POST')
  .map(c => JSON.parse(String((c[1] as RequestInit).body)));
const prepares = () => m.fetch.mock.calls.filter(([url]) => String(url).endsWith('/step-up/prepare'))
  .map(c => JSON.parse(String((c[1] as RequestInit).body)));

beforeEach(() => {
  m.role = 'admin'; m.directWrites = []; m.actionStatus = 200; m.actionBody = { success: true };
  m.fetch.mockReset(); m.open.mockReset();
  m.fetch.mockImplementation(async (url: string, init?: RequestInit) => {
    if (url.endsWith(`${API}?application=${APP}`)) return json(DETAIL);
    // M631: the bank-transfer section (admin and finance) loads its own list; covered in waaiio-delivery-manual-payments-admin.test.tsx.
    if (url.endsWith('/api/admin/waaiio-delivery/manual-payments')) return json({ you: 'me', earnings: [], payments: [] });
    if (url.endsWith(API) && (init?.method || 'GET') === 'GET') return json(OVERVIEW);
    if (url.endsWith('/step-up/prepare')) return json({ stepUpId: 'grant-1', factorId: 'factor', challengeId: '' });
    if (url.endsWith('/step-up/verify')) return json({ session: { access_token: 'after-mfa', refresh_token: 'r' } });
    if (url.endsWith(API)) {
      const body = JSON.parse(String(init?.body));
      if (body.action === 'view_document') return json({ url: 'https://storage.test/signed?token=t', expiresIn: 60, kind: 'selfie' });
      return json(m.actionBody, m.actionStatus);
    }
    throw new Error(`unexpected fetch ${url}`);
  });
  vi.stubEnv('VITE_API_URL', 'https://api.example.test');
  vi.stubGlobal('fetch', m.fetch);
  vi.stubGlobal('open', m.open);
  Element.prototype.scrollIntoView = vi.fn();
  vi.spyOn(console, 'error').mockImplementation(() => {});
});
afterEach(() => { cleanup(); vi.restoreAllMocks(); vi.unstubAllGlobals(); vi.unstubAllEnvs(); });

function authorize() {
  fireEvent.change(screen.getByPlaceholderText('000000'), { target: { value: '123456' } });
  fireEvent.click(screen.getByRole('button', { name: 'Authorize' }));
}

async function openApplication() {
  const region = await screen.findByRole('region', { name: 'Sign-ups' });
  fireEvent.click(within(region).getByRole('button', { name: 'Open' }));
  return screen.findByRole('region', { name: 'Sign-up details' });
}

describe('Waaiio Delivery riders admin page', () => {
  it('each role sees only its sections', async () => {
    render(<WaaiioDeliveryRiders />);
    for (const name of ['Sign-ups', 'Riders', 'Bank changes', 'Earnings', 'Rider terms']) expect(await screen.findByRole('region', { name })).toBeTruthy();
    cleanup();
    m.role = 'operations';
    render(<WaaiioDeliveryRiders />);
    await screen.findByRole('region', { name: 'Sign-ups' });
    expect(screen.getByRole('region', { name: 'Riders' })).toBeTruthy();
    for (const name of ['Bank changes', 'Rider terms']) expect(screen.queryByRole('region', { name })).toBeNull();
    expect(within(screen.getByRole('region', { name: 'Earnings' })).queryByRole('button', { name: 'Correct' })).toBeNull();
    cleanup();
    m.role = 'finance';
    render(<WaaiioDeliveryRiders />);
    await screen.findByRole('region', { name: 'Bank changes' });
    for (const name of ['Sign-ups', 'Riders', 'Rider terms']) expect(screen.queryByRole('region', { name })).toBeNull();
  });

  it('an application shows masked numbers only, the name mismatch and the shop-phone flag; approve sends the override', async () => {
    render(<WaaiioDeliveryRiders />);
    const d = await openApplication();
    expect(within(d).getByText('nin ending 8901')).toBeTruthy();
    expect(within(d).getByText('name does NOT match the ID')).toBeTruthy();
    expect(within(d).getByText('This number is also a shop’s phone number.')).toBeTruthy();
    fireEvent.change(within(d).getByLabelText('Name override reason'), { target: { value: 'Married name, saw the marriage certificate' } });
    fireEvent.click(within(d).getByRole('button', { name: 'Approve' }));
    // Approval asks for a step-up bound to the decision and the override reason (PR #1318 review).
    await waitFor(() => expect(prepares()).toEqual([{ actionType: 'delivery_rider_approve', targetId: APP,
      params: approveStepUpParams('Married name, saw the marriage certificate') }]));
    expect(posts()).toEqual([]);
    authorize();
    await waitFor(() => expect(posts()).toEqual([{ action: 'decide', applicationId: APP, decision: 'approve',
      nameOverrideReason: 'Married name, saw the marriage certificate', stepUpId: 'grant-1' }]));
    expect(await screen.findByText('Rider approved.')).toBeTruthy();
    expect(m.directWrites).toEqual([]);
  });

  it('a WhatsApp sign-up: no name or bank entry for the desk; a desk-entered account shows it waits for the rider', async () => {
    const open = (application: Record<string, unknown>, accounts: unknown[]) => m.fetch.mockImplementation(async (url: string, init?: RequestInit) => {
      if (url.endsWith(`${API}?application=${APP}`)) return json({ ...DETAIL, application: { ...DETAIL.application, ...application }, accounts });
      if (url.endsWith(API) && (init?.method || 'GET') === 'GET') return json(OVERVIEW);
      return json({ success: true });
    });
    open({ status: 'in_progress', channel: 'whatsapp' }, []);
    render(<WaaiioDeliveryRiders />);
    let d = await openApplication();
    expect(within(d).getByText('For a WhatsApp sign-up, only the rider can enter the name and the bank account.')).toBeTruthy();
    expect(within(d).queryByRole('button', { name: 'Add bank account' })).toBeNull();
    expect(within(d).queryByRole('option', { name: 'Name on ID' })).toBeNull();
    cleanup();
    open({ status: 'in_progress', channel: 'desk' }, [{ id: 'acct', purpose: 'signup', bank_name: 'GTBank', account_last4: '7890',
      resolved_name: 'ADA OBI', name_match: 'pass', status: 'pending', rider_confirmed_at: null }]);
    render(<WaaiioDeliveryRiders />);
    d = await openApplication();
    expect(within(d).getByText('Waiting for the rider to confirm this account on WhatsApp.')).toBeTruthy();
    expect(within(d).getByRole('button', { name: 'Add bank account' })).toBeTruthy();
  });

  it('ask for more sends the ticked items; the refusal shows in plain words with the missing items', async () => {
    m.actionStatus = 409; m.actionBody = { error: 'incomplete', code: 'rider_decide_incomplete', detail: 'selfie,bank' };
    render(<WaaiioDeliveryRiders />);
    const d = await openApplication();
    fireEvent.change(within(d).getByLabelText('Decision reason'), { target: { value: 'The selfie is too dark, please retake' } });
    fireEvent.click(within(d).getByLabelText('Selfie'));
    fireEvent.click(within(d).getByLabelText('Bank account'));
    fireEvent.click(within(d).getByRole('button', { name: 'Ask for more' }));
    await waitFor(() => expect(posts()).toEqual([{ action: 'decide', applicationId: APP, decision: 'more_info',
      reason: 'The selfie is too dark, please retake', redo: ['selfie', 'bank'] }]));
    expect(await screen.findByRole('alert')).toHaveProperty('textContent', 'Some items are still missing. (Selfie, bank)');
  });

  it('a photo opens only through the 60-second link from the server', async () => {
    render(<WaaiioDeliveryRiders />);
    const d = await openApplication();
    fireEvent.click(within(d).getByRole('button', { name: 'View Selfie' }));
    await waitFor(() => expect(m.open).toHaveBeenCalledWith('https://storage.test/signed?token=t', '_blank', 'noopener,noreferrer'));
    expect(posts()).toEqual([{ action: 'view_document', documentId: DOC }]);
  });

  it('a bank change decision asks for a step-up bound to exactly the decision and reason', async () => {
    render(<WaaiioDeliveryRiders />);
    const region = await screen.findByRole('region', { name: 'Bank changes' });
    fireEvent.change(within(region).getByLabelText(`Bank change reason ${CHANGE}`), { target: { value: '  Called the rider  on 0803 ' } });
    fireEvent.click(within(region).getByRole('button', { name: 'Approve' }));
    await screen.findByPlaceholderText('000000');
    expect(prepares()).toEqual([{ actionType: 'delivery_rider_bank_approve', targetId: CHANGE,
      params: bankDecisionStepUpParams('approve', '  Called the rider  on 0803 ') }]);
    expect(prepares()[0].params).toEqual({ decision: 'approve', reason: 'Called the rider  on 0803' });
    authorize();
    await waitFor(() => expect(posts()).toEqual([{ action: 'bank_decide', accountId: CHANGE, decision: 'approve',
      reason: '  Called the rider  on 0803 ', stepUpId: 'grant-1' }]));
    expect(await screen.findByText('Bank change approved. It starts after the 48-hour hold.')).toBeTruthy();
  });

  it('an earning correction is step-up bound to the amount in kobo, its idempotency key and the reason', async () => {
    render(<WaaiioDeliveryRiders />);
    const region = await screen.findByRole('region', { name: 'Earnings' });
    fireEvent.click(within(region).getByRole('button', { name: 'Correct' }));
    fireEvent.change(within(region).getByLabelText('Correction (₦, minus to reduce)'), { target: { value: '-50' } });
    fireEvent.change(within(region).getByLabelText('Correction reason'), { target: { value: 'Trip counted twice' } });
    fireEvent.click(within(region).getByRole('button', { name: 'Save correction' }));
    await screen.findByPlaceholderText('000000');
    const [prep] = prepares();
    expect(prep.actionType).toBe('delivery_rider_adjust');
    expect(prep.targetId).toBe(EARN);
    expect(prep.params).toEqual(adjustStepUpParams(-5000, prep.params.idempotency_key, 'Trip counted twice'));
    authorize();
    await waitFor(() => expect(posts()).toEqual([{ action: 'adjust_earning', earningId: EARN, amountMinor: -5000, reason: 'Trip counted twice',
      idempotencyKey: prep.params.idempotency_key, stepUpId: 'grant-1' }]));
  });

  it('when the WhatsApp message could not be delivered, the desk is told to call the rider', async () => {
    m.actionBody = { success: true, riderNotified: false };
    render(<WaaiioDeliveryRiders />);
    const d = await openApplication();
    fireEvent.change(within(d).getByLabelText('Decision reason'), { target: { value: 'Documents are not readable at all' } });
    fireEvent.click(within(d).getByRole('button', { name: 'Reject' }));
    expect(await screen.findByText('Sign-up rejected. The WhatsApp message could not be delivered: please call the rider.')).toBeTruthy();
  });

  it('pausing a rider sends the status and reason', async () => {
    render(<WaaiioDeliveryRiders />);
    const region = await screen.findByRole('region', { name: 'Riders' });
    fireEvent.change(within(region).getByLabelText('Reason for 2348031234567'), { target: { value: 'Late to three pickups this week' } });
    fireEvent.click(within(region).getByRole('button', { name: 'Pause' }));
    await waitFor(() => expect(posts()).toEqual([{ action: 'set_status', riderId: RIDER, status: 'paused', reason: 'Late to three pickups this week' }]));
    expect(await screen.findByText('Rider paused.')).toBeTruthy();
  });
});
