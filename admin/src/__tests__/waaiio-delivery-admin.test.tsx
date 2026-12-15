// Waaiio Delivery PR-1 admin page (M603), rendered with the real useStepUp hook and StepUpDialog. Only fetch and
// the Supabase client are stubbed. Proves: each role sees only its sections; a pickup decision posts to the server
// route; a tariff or setting change asks for a step-up bound to exactly the values sent (the same builders the
// database checks against); the server's refusal is shown in plain words; the browser never writes a table.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';

const LAGOS = '11111111-1111-4111-8111-111111111111';
const LOC = '22222222-2222-4222-8222-222222222222';

const m = vi.hoisted(() => ({
  role: 'admin', fetch: vi.fn(), directWrites: [] as string[],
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

import { settingStepUpParams, tariffStepUpParams } from '../../../lib/waaiio-delivery/step-up-params';
import WaaiioDelivery from '@/pages/WaaiioDelivery';

const LAGOS_V1 = { id: 't1', city_id: LAGOS, version: 1, base_fee_minor: 80000, per_km_minor: 15000, minimum_fee_minor: 120000,
  maximum_fee_minor: null, max_distance_km: '25.0', rounding_step_minor: 5000, rider_share_bps: 8000, min_rider_pay_minor: 80000, reason: 'Owner Q3/Q4' };
const OVERVIEW = {
  cities: [{ id: LAGOS, name: 'Lagos', active: false, centre_lat: null, centre_lng: null, radius_km: null }],
  tariffs: [LAGOS_V1],
  settings: [
    { key: 'waaiio_delivery_enabled', value: false, rule: 'true_is_looser', description: 'Platform switch' },
    { key: 'max_goods_value_minor', value: 10000000, rule: 'higher_is_looser', description: 'Most an order may be worth' },
  ],
  changes: [], terms: null, onCall: [],
  pendingPickups: [{ id: LOC, business_id: 'b1', business_name: 'Mama Put', version: 1, formatted_address: '12 Allen Ave, Ikeja',
    lat: 6.6, lng: 3.35, geocode_distance_m: 400, needs_review: true, profile_distance_m: 1800, notes: 'Blue gate', pickup_phone: '+2348000000001' }],
  admins: [{ id: 'a1', email: 'ops@waaiio.test', role: 'operations' }],
  role: 'admin',
};

const json = (body: unknown, status = 200) => Response.json(body, { status });
const posts = () => m.fetch.mock.calls.filter(([url, init]) => String(url).endsWith('/api/admin/waaiio-delivery') && init?.method === 'POST')
  .map(c => JSON.parse(String((c[1] as RequestInit).body)));
const prepares = () => m.fetch.mock.calls.filter(([url]) => String(url).endsWith('/step-up/prepare'))
  .map(c => JSON.parse(String((c[1] as RequestInit).body)));

beforeEach(() => {
  m.role = 'admin'; m.directWrites = []; m.actionStatus = 200; m.actionBody = { success: true };
  m.fetch.mockReset();
  m.fetch.mockImplementation(async (url: string, init?: RequestInit) => {
    if (url.endsWith('/api/admin/waaiio-delivery') && (init?.method || 'GET') === 'GET') return json(OVERVIEW);
    if (url.endsWith('/step-up/prepare')) return json({ stepUpId: 'grant-1', factorId: 'factor', challengeId: '' });
    if (url.endsWith('/step-up/verify')) return json({ session: { access_token: 'after-mfa', refresh_token: 'r' } });
    if (url.endsWith('/api/admin/waaiio-delivery')) {
      const body = JSON.parse(String(init?.body));
      if (body.action === 'quote') return json({ quote: { offered: true, feeMinor: 230000, riderPayMinor: 184000, waaiioShareMinor: 46000, roadTenthsKm: 100 } });
      return json(m.actionBody, m.actionStatus);
    }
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

describe('Waaiio Delivery admin page', () => {
  it('shows it is OFF; each role sees only its sections', async () => {
    render(<WaaiioDelivery />);
    expect(await screen.findByText('Waaiio Delivery is OFF')).toBeTruthy();
    for (const name of ['Pickup approvals', 'On-call admin', 'Tariffs', 'Delivery settings']) expect(screen.getByRole('region', { name })).toBeTruthy();
    cleanup();
    m.role = 'finance';
    render(<WaaiioDelivery />);
    await screen.findByRole('region', { name: 'Tariffs' });
    expect(screen.queryByRole('region', { name: 'Pickup approvals' })).toBeNull();
    expect(screen.queryByRole('region', { name: 'Delivery settings' })).toBeNull();
    cleanup();
    m.role = 'operations';
    render(<WaaiioDelivery />);
    await screen.findByRole('region', { name: 'Pickup approvals' });
    expect(screen.queryByRole('region', { name: 'Tariffs' })).toBeNull();
    expect(screen.queryByRole('region', { name: 'Delivery settings' })).toBeNull();
  });

  it('a far pin is approved with the override reason the admin wrote; a rejection sends the reason', async () => {
    render(<WaaiioDelivery />);
    const region = await screen.findByRole('region', { name: 'Pickup approvals' });
    expect(within(region).getByText(/Pin 400 m from the address · shop asked us to check · 1\.8 km from the shop's profile location/)).toBeTruthy();
    fireEvent.change(within(region).getByPlaceholderText(/Why the pin is right/), { target: { value: 'Called the shop: back gate' } });
    fireEvent.click(within(region).getByRole('button', { name: 'Approve' }));
    await waitFor(() => expect(posts()).toEqual([{ action: 'decide_pickup', locationId: LOC, decision: 'approve', overrideReason: 'Called the shop: back gate' }]));
    expect(await screen.findByText('Pickup location approved.')).toBeTruthy();
    m.actionStatus = 409; m.actionBody = { error: 'reason_required', code: 'pickup_decide_reason_required' };
    fireEvent.change(within(region).getByPlaceholderText(/Why the pin is right/), { target: { value: '' } });
    fireEvent.click(within(region).getByRole('button', { name: 'Reject' }));
    expect(await screen.findByRole('alert')).toHaveProperty('textContent', 'Write a reason (10 to 500 characters).');
    expect(m.directWrites).toEqual([]);
  });

  it('a new tariff version asks for a step-up bound to exactly the values the route sends', async () => {
    render(<WaaiioDelivery />);
    const region = await screen.findByRole('region', { name: 'Tariffs' });
    fireEvent.change(within(region).getByLabelText('Per km (₦)'), { target: { value: '160' } });
    fireEvent.change(within(region).getByLabelText('Tariff reason'), { target: { value: 'Fuel price rise, Owner asked' } });
    fireEvent.click(within(region).getByRole('button', { name: 'Save new version' }));
    await screen.findByPlaceholderText('000000');
    const expectedTariff = { base_fee_minor: 80000, per_km_minor: 16000, minimum_fee_minor: 120000, maximum_fee_minor: null,
      max_distance_km: 25, rounding_step_minor: 5000, rider_share_bps: 8000, min_rider_pay_minor: 80000 };
    expect(prepares()).toEqual([{ actionType: 'delivery_tariff_create', targetId: LAGOS,
      params: tariffStepUpParams(expectedTariff, 'Fuel price rise, Owner asked') }]);
    authorize();
    await waitFor(() => expect(posts()).toEqual([{ action: 'create_tariff', cityId: LAGOS, tariff: expectedTariff,
      reason: 'Fuel price rise, Owner asked', ownerOkRef: '', stepUpId: 'grant-1' }]));
    expect(await screen.findByText('New tariff version saved.')).toBeTruthy();
  });

  it('the calculator prices with the current tariff without a step-up', async () => {
    render(<WaaiioDelivery />);
    const region = await screen.findByRole('region', { name: 'Tariffs' });
    fireEvent.click(within(region).getByRole('button', { name: 'Price with the current tariff' }));
    expect((await screen.findByTestId('quote-result')).textContent).toBe('Customer pays ₦2,300 · rider gets ₦1,840 · Waaiio keeps ₦460 (10.0 km)');
    expect(posts()).toEqual([{ action: 'quote', cityId: LAGOS, km: 10 }]);
    expect(prepares()).toEqual([]);
  });

  it('turning the platform switch on is step-up bound and refused in plain words without the Owner OK', async () => {
    m.actionStatus = 409; m.actionBody = { error: 'owner_ok_required', code: 'setting_owner_ok_required' };
    render(<WaaiioDelivery />);
    const region = await screen.findByRole('region', { name: 'Delivery settings' });
    fireEvent.change(within(region).getByLabelText('Reason'), { target: { value: 'Pilot start test run' } });
    fireEvent.change(within(region).getByLabelText('waaiio_delivery_enabled'), { target: { value: 'true' } });
    fireEvent.click(within(region).getAllByRole('button', { name: 'Save' })[0]);
    await screen.findByPlaceholderText('000000');
    expect(prepares()).toEqual([{ actionType: 'delivery_setting_change', targetId: 'waaiio_delivery_enabled',
      params: settingStepUpParams(true, 'Pilot start test run', null) }]);
    authorize();
    await waitFor(() => expect(posts()).toEqual([{ action: 'set_setting', key: 'waaiio_delivery_enabled', value: true,
      reason: 'Pilot start test run', ownerOkRef: null, stepUpId: 'grant-1' }]));
    expect(await screen.findByText(/Record the Owner’s OK/)).toBeTruthy();
  });

  it('M619: the sign-up-only switch shows in the header and saves step-up bound to its own key', async () => {
    const signup = { key: 'waaiio_delivery_rider_signup_enabled', value: true, rule: 'true_is_looser',
      description: 'Rider sign-up only (customers can\'t order yet).' };
    const overview = { ...OVERVIEW, settings: [OVERVIEW.settings[0], signup, OVERVIEW.settings[1]] };
    const base = m.fetch.getMockImplementation()!;
    m.fetch.mockImplementation(async (url: string, init?: RequestInit) =>
      (url.endsWith('/api/admin/waaiio-delivery') && (init?.method || 'GET') === 'GET' ? json(overview) : base(url, init)));
    render(<WaaiioDelivery />);
    expect(await screen.findByText('Rider sign-up only (customers can’t order yet)')).toBeTruthy();
    expect(screen.queryByText('Waaiio Delivery is OFF')).toBeNull();
    const region = screen.getByRole('region', { name: 'Delivery settings' });
    expect(within(region).getByText(/Rider sign-up only \(customers can't order yet\)/)).toBeTruthy();
    fireEvent.change(within(region).getByLabelText('Reason'), { target: { value: 'Close sign-up for a check' } });
    fireEvent.change(within(region).getByLabelText('waaiio_delivery_rider_signup_enabled'), { target: { value: 'false' } });
    fireEvent.click(within(region).getAllByRole('button', { name: 'Save' })[1]);
    await screen.findByPlaceholderText('000000');
    expect(prepares()).toEqual([{ actionType: 'delivery_setting_change', targetId: 'waaiio_delivery_rider_signup_enabled',
      params: settingStepUpParams(false, 'Close sign-up for a check', null) }]);
    authorize();
    await waitFor(() => expect(posts()).toEqual([{ action: 'set_setting', key: 'waaiio_delivery_rider_signup_enabled', value: false,
      reason: 'Close sign-up for a check', ownerOkRef: null, stepUpId: 'grant-1' }]));
  });
});
