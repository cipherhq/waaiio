/**
 * Admin redesign step 6, PR-5b (r5 F22–F26, S9; Owner Q3; coordinator Q4, D2):
 * the payment panel rendered on the real Payments page for each role. The panel
 * values come from the route (stubbed here); the page only shows them, and
 * calls the payout figures route once on panel open for admin and finance only.
 */
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { MemoryRouter } from 'react-router';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const P1 = '11111111-1111-4111-8111-111111111111';
const P2 = '22222222-2222-4222-8222-222222222222';
const h = vi.hoisted(() => ({ role: 'support', get: vi.fn(), figures: [] as string[], adminRows: {} as Record<string, unknown[]>, holdFigures: null as null | ((r: Response) => void) }));
vi.mock('@/lib/supabase', () => {
  const from = (table: string) => {
    const q: any = {};
    for (const m of ['select', 'eq', 'in', 'is', 'not', 'order', 'limit', 'range', 'neq']) q[m] = () => q;
    q.maybeSingle = async () => ({ data: null, error: null });
    q.then = (resolve: (v: unknown) => unknown) => Promise.resolve({ data: h.adminRows[table] || [], error: null }).then(resolve);
    return q;
  };
  const auth = { getSession: async () => ({ data: { session: { access_token: 'synthetic', user: { id: 'me' } } } }) };
  return { adminDb: { from, auth }, supabase: { from, auth } };
});
vi.mock('@/lib/adminApi', () => ({ adminApiGet: h.get, adminApiFetch: vi.fn(async () => { throw new Error('no writes'); }) }));
vi.mock('@/components/AdminLayout', () => ({ useAdminSession: () => ({ userId: 'me', email: 'me@example.test', role: h.role }) }));
vi.mock('@/hooks/useStepUp', () => ({ useStepUp: () => ({ execute: vi.fn(), reset: vi.fn(), submitCode: vi.fn(), isPending: false, state: { phase: 'idle' } }) }));
vi.mock('@/components/StepUpDialog', () => ({ StepUpDialog: () => null }));
vi.mock('@/lib/tax/refund-ui', async orig => ({ ...(await orig() as object), loadTaxRefundLines: vi.fn(async () => []) }));

import Payments from '@/pages/Payments';

const reply = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } });
const row = (id: string, ref: string) => ({ id, business_id: 'biz', booking_id: id === P1 ? 'bk1' : 'bk2', order_id: null, reservation_id: null, amount: 100, refund_amount: 0, refunded_at: null, currency: 'GBP', gateway: 'stripe',
  gateway_reference: `pi_${ref}`, status: 'success', payment_method: 'card', created_at: '2026-11-01T00:00:00Z', business_name: 'Ayodeji', business_category: 'salon', ref });
const heldPanel = (role: string) => ({
  route: { kind: 'held', label: 'Held by Waaiio — owed to shop' }, received: 100,
  waaiio_fee: { amount: 5, label: null, after_refund: false }, provider_fee: { amount: 2, label: null }, shop_gets: { amount: 93, label: null },
  refunded: null, tax: 16.67, refund_words: role === 'admin' ? ['Refund in progress'] : [],
  balance: role === 'admin' || role === 'finance'
    ? { visible: true, applies: true, shop_id: 'biz', currency: 'GBP', last_payout: { label: 'Marked paid — no reference recorded (check)', reference: null, paid_at: '2026-11-08T00:00:00Z' } }
    : { visible: false, label: 'Admins and finance only' },
});

beforeEach(() => {
  h.figures = []; h.holdFigures = null;
  h.adminRows = { payments: [row(P1, 'WA-BK-1'), row(P2, 'WA-BK-2')], businesses: [{ id: 'biz', name: 'Ayodeji', category: 'salon' }], bookings: [{ id: 'bk1', business_id: 'biz', reference_code: 'WA-BK-1' }, { id: 'bk2', business_id: 'biz', reference_code: 'WA-BK-2' }], refund_requests: [], refunds: [] };
  h.get.mockReset().mockImplementation(async (path: string) => {
    if (path === '/api/admin/payments') return reply({ data: [row(P1, 'WA-BK-1'), row(P2, 'WA-BK-2')], truncated: false });
    if (path === '/api/admin/payments?queue=waiting') return reply({ data: [] });
    if (path.startsWith('/api/admin/payments?id=')) return reply({ data: { ...row(path.endsWith(P1) ? P1 : P2, 'x'), customer: { name: 'Guest One', email: 'g@example.invalid' }, panel: heldPanel(h.role) } });
    if (path.startsWith('/api/admin/payouts/figures')) {
      h.figures.push(path);
      if (h.holdFigures) return new Promise<Response>(resolve => { h.holdFigures = resolve; });
      return reply({ figures: { owed_now: 120.5 } });
    }
    throw new Error(`unexpected read ${path}`);
  });
  vi.stubGlobal('fetch', vi.fn(async () => reply({})));
  vi.spyOn(console, 'error').mockImplementation(() => {});
});
afterEach(() => { cleanup(); vi.restoreAllMocks(); vi.unstubAllGlobals(); });

async function open(ref: string) {
  fireEvent.click(await screen.findByText(ref));
  const dialog = await screen.findByRole('dialog', { name: 'Payment Details' });
  return within(dialog).findByRole('region', { name: 'What was paid to who' });
}

for (const role of ['admin', 'finance']) describe(`${role}`, () => {
  beforeEach(() => { h.role = role; });

  it('shows who holds the money, the amounts, the tax line and the shop balance box with owed now and the last payout', async () => {
    render(<MemoryRouter><Payments /></MemoryRouter>);
    const panel = await open('WA-BK-1');
    expect(within(panel).getByText('Held by Waaiio — owed to shop')).toBeInTheDocument();
    expect(within(panel).getByText('Shop gets from this payment (before tax, refunds and adjustments)')).toBeInTheDocument();
    expect(within(panel).getByText(/£93/)).toBeInTheDocument();
    expect(within(panel).getByText(/£16\.67/)).toBeInTheDocument();
    const box = within(panel).getByLabelText('Shop balance (all Waaiio-held sales)');
    expect(await within(box).findByText(/£120\.5/)).toBeInTheDocument();
    expect(within(box).getByText('Marked paid — no reference recorded (check)')).toBeInTheDocument();
    expect(h.figures).toEqual(['/api/admin/payouts/figures?businessId=biz&currency=GBP']);
  });
});

for (const role of ['support', 'operations']) it(`${role}: the panel, "Admins and finance only" for the balance, and no figures call`, async () => {
  h.role = role;
  render(<MemoryRouter><Payments /></MemoryRouter>);
  const panel = await open('WA-BK-1');
  expect(within(panel).getByText('Held by Waaiio — owed to shop')).toBeInTheDocument();
  expect(within(panel).getByText('Admins and finance only')).toBeInTheDocument();
  expect(within(panel).queryByText('Refund in progress')).toBeNull();
  expect(h.figures).toEqual([]);
});

it('shows connected verified fee and merchant allocation without calling the payout balance', async () => {
  h.role = 'admin';
  const base = h.get.getMockImplementation()!;
  h.get.mockImplementation(async (path: string) => {
    if (path.startsWith('/api/admin/payments?id=')) return reply({ data: { ...row(P1, 'x'), customer: { name: 'Guest One' }, panel: {
      ...heldPanel('admin'), route: { kind: 'own_account', label: 'Shop own account' }, received: 1000,
      waaiio_fee: { amount: 10, label: null, after_refund: false }, provider_fee: { amount: 15, label: null, proof: 'verified' }, shop_gets: { amount: 975, label: null, proof: 'verified' },
      tax: null, refund_words: [], balance: { visible: true, applies: false, shop_id: null, currency: null, last_payout: null },
    } } });
    return base(path);
  });
  render(<MemoryRouter><Payments /></MemoryRouter>);
  const panel = await open('WA-BK-1');
  expect(within(panel).getByText('Shop own account')).toBeInTheDocument();
  expect(within(panel).getByText(/£975/)).toBeInTheDocument();
  expect(within(panel).getByText(/£15/)).toBeInTheDocument();
  expect(within(panel).getByText('This payment is excluded from Waaiio-held payouts.')).toBeInTheDocument();
  expect(h.figures).toEqual([]);
});

it('the list makes no figures call; only opening a panel does', async () => {
  h.role = 'admin';
  render(<MemoryRouter><Payments /></MemoryRouter>);
  await screen.findByText('WA-BK-2');
  expect(h.figures).toEqual([]);
});

it('a figures reply for an earlier payment is dropped', async () => {
  h.role = 'finance';
  h.holdFigures = () => {};
  render(<MemoryRouter><Payments /></MemoryRouter>);
  await open('WA-BK-1');
  // Wait until the first payment's figures request is in flight, then hold its reply.
  await waitFor(() => expect(h.figures).toHaveLength(1));
  const late = h.holdFigures as unknown as (r: Response) => void;
  // Switch to the second payment before the first figures reply arrives.
  h.holdFigures = null;
  fireEvent.click(screen.getAllByText('WA-BK-2')[0]);
  const second = await screen.findByRole('region', { name: 'What was paid to who' });
  expect(await within(second).findByText(/£120\.5/)).toBeInTheDocument();
  await act(async () => { late(reply({ figures: { owed_now: 999 } })); await new Promise(r => setTimeout(r, 30)); });
  expect(screen.queryByText(/£999/)).toBeNull();
  // The current payment's figure stays; the late reply does not replace it.
  expect(within(second).getByText(/£120\.5/)).toBeInTheDocument();
});

it('the panel reloads when the open payment is refunded (its refund amount or status changes)', async () => {
  vi.useFakeTimers({ shouldAdvanceTime: true });
  try {
    h.role = 'finance';
    let refunded = false;
    const base = h.get.getMockImplementation()!;
    h.get.mockImplementation(async (path: string) => {
      if (path === '/api/admin/payments') return reply({ data: [{ ...row(P1, 'WA-BK-1'), ...(refunded ? { refund_amount: 100, status: 'refunded' } : {}) }, row(P2, 'WA-BK-2')], truncated: false });
      if (path.startsWith('/api/admin/payments?id=') && refunded) {
        return reply({ data: { ...row(P1, 'x'), customer: { name: 'Guest One' }, panel: { ...heldPanel('finance'), refunded: { amount: 100, full: true }, shop_gets: { amount: null, label: 'Refunded — not in shop balance' } } } });
      }
      return base(path);
    });
    render(<MemoryRouter><Payments /></MemoryRouter>);
    const first = await open('WA-BK-1');
    expect(within(first).getByText(/£93/)).toBeInTheDocument();
    refunded = true;
    // The page reads its list again (as after a refund); the open payment now carries the refund.
    await act(async () => { vi.advanceTimersByTime(30_000); });
    expect(await screen.findByText('Refunded — not in shop balance')).toBeInTheDocument();
    expect(h.get.mock.calls.filter(([p]) => p === `/api/admin/payments?id=${P1}`)).toHaveLength(2);
  } finally { vi.useRealTimers(); }
});
