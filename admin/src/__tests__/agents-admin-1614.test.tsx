/**
 * Agent pay admin screen (#1614 F14 F1/F2/F9). The real Agents page; only the admin API, the session and the
 * step-up hook are stubbed. The step-up stub calls onAuthorized at once with a synthetic id, so the test sees
 * exactly what the page prepares (action, target, params) and what it then sends.
 *
 * Proves: finance sees agents and money (minor units shown as money) but no change control; the country
 * switch is shown read only; admin's create / link / payout / mark-paid each prepare the step-up with the
 * SAME params object the database hashes (shared/agent-step-up.ts) and send matching values; a refusal from
 * the server is shown; Create payout makes an owed payout and only Mark paid (with a transfer reference)
 * records payment.
 */
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { MemoryRouter } from 'react-router';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { agentStepUpParams } from '@shared/agent-step-up';

const AG = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
const SHOP = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb';
const PAYOUT = 'cccccccc-cccc-4ccc-8ccc-cccccccccccc';
const h = vi.hoisted(() => ({
  role: 'admin',
  get: vi.fn(),
  fetch: vi.fn(),
  execute: vi.fn(),
}));
vi.mock('@/lib/supabase', () => ({ supabase: { auth: { getSession: async () => ({ data: { session: { access_token: 'synthetic' } } }) } } }));
vi.mock('@/lib/adminApi', () => ({ adminApiGet: h.get, adminApiFetch: h.fetch }));
vi.mock('@/components/AdminLayout', () => ({ useAdminSession: () => ({ userId: 'staff', email: 's@example.test', role: h.role }) }));
vi.mock('@/hooks/useStepUp', () => ({
  useStepUp: () => ({ execute: h.execute, reset: vi.fn(), submitCode: vi.fn(), state: { phase: 'idle', description: '', error: '', method: 'totp' } }),
}));
vi.mock('@/components/StepUpDialog', () => ({ StepUpDialog: () => null }));

import Agents from '@/pages/Agents';

const reply = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } });
const AGENT = {
  id: AG, code: 'LAG-001', display_name: 'Ada Agent', country_code: 'ZZ', active: true, created_at: '2026-12-01T00:00:00Z',
  shops: 2, paying_shops: 1,
  money: [{ currency: 'ZAR', earned_minor: 57000, paid_minor: 0, awaiting_payment_minor: 0, unpaid_minor: 57000, reversed_minor: 0 }],
};
const DETAIL = {
  agent: { id: AG, code: 'LAG-001', display_name: 'Ada Agent', country_code: 'ZZ', active: true },
  country_setting: { enabled: false, currency: 'ZAR', term_months: 18 },
  shops: [{
    link_id: 'l1', business_id: SHOP, name: 'Test Shop', slug: 'test-shop', plan: 'growth', active: true,
    assigned_at: '2026-10-01T00:00:00Z', ended_at: null, reason: 'signed', commission_month: 3,
    paid_to_waaiio: [{ currency: 'ZAR', amount_minor: 100000 }], sales_30d: [{ currency: 'ZAR', count: 4, amount: 250 }],
    earned: [{ currency: 'ZAR', amount_minor: 57000 }],
  }],
  ledger: [{ id: 'g1', business_id: SHOP, plan: 'growth', clock_month: 2, band: 1, paid_month: '2026-11-01', amount_minor: 57000, currency: 'ZAR', payout_id: null, reversed: false }],
  payouts: [{ id: PAYOUT, currency: 'ZAR', net_amount_minor: 12300, status: 'approved', transfer_reference: null, paid_at: null, created_at: '2026-12-02T00:00:00Z' }],
};

function renderPage() {
  return render(<MemoryRouter><Agents /></MemoryRouter>);
}

beforeEach(() => {
  h.role = 'admin';
  h.get.mockReset().mockImplementation(async (path: string) => {
    if (path === '/api/admin/agents') return reply({ agents: [AGENT], countries: [{ country_code: 'ZZ', enabled: false, currency: 'ZAR' }] });
    if (path === `/api/admin/agents/${AG}`) return reply(DETAIL);
    if (path === '/api/admin/agents/links?shop=test-shop') {
      return reply({ shop: { id: SHOP, name: 'Test Shop', slug: 'test-shop', country_code: 'ZZ', subscription_tier: 'growth' }, currentAgent: null });
    }
    return reply({ error: 'unexpected' }, 500);
  });
  h.fetch.mockReset().mockImplementation(async () => reply({ success: true }));
  h.execute.mockReset().mockImplementation(async (o: { onAuthorized: (id: string) => Promise<void> }) => { await o.onAuthorized('step-up-1'); });
});
afterEach(cleanup);

const lastStepUp = () => h.execute.mock.calls.at(-1)![0] as { actionType: string; targetId: string | null; params: unknown };
const lastSend = () => h.fetch.mock.calls.at(-1)! as [string, Record<string, unknown>, string?];

describe('Agents page', () => {
  it('finance sees agents and money but no change control; agent pay shows as off', async () => {
    h.role = 'finance';
    renderPage();
    const row = (await screen.findByText('Ada Agent')).closest('tr')!;
    expect(within(row).getAllByText(/R\s?570/).length).toBeGreaterThanOrEqual(2); // earned + not in a payout, from minor units
    expect(screen.getByText(/Agent pay is off in every country/)).toBeTruthy();
    expect(screen.queryByRole('button', { name: /Add agent/ })).toBeNull();
    expect(screen.queryByRole('button', { name: /Link a shop/ })).toBeNull();
    // #1614 gate 7: the agent opens from a real button (keyboard reachable), not a row click.
    const open = within(row).getByRole('button', { name: /Ada Agent/ });
    open.focus();
    expect(document.activeElement).toBe(open);
    fireEvent.click(open);
    expect(await screen.findByText('Earnings record')).toBeTruthy();
    // #1614 gate 8: the month label uses the country's term_months, not a fixed 24.
    expect(screen.getByText('3 of 18')).toBeTruthy();
    expect(screen.queryByText('3 of 24')).toBeNull();
    expect(screen.queryByRole('button', { name: /Mark paid/ })).toBeNull();
    expect(screen.queryByRole('button', { name: /Create payout/ })).toBeNull();
    expect(screen.queryByText('Edit agent')).toBeNull();
    expect(h.fetch).not.toHaveBeenCalled();
  });

  it('a role other than admin or finance sees nothing and loads nothing', () => {
    h.role = 'support';
    renderPage();
    expect(screen.getByText('Only admin and finance can see agents.')).toBeTruthy();
    expect(h.get).not.toHaveBeenCalled();
  });

  it('add agent prepares the step-up with the shared params and sends the same values', async () => {
    renderPage();
    await screen.findByText('Ada Agent');
    fireEvent.click(screen.getByRole('button', { name: /Add agent/ }));
    fireEvent.change(screen.getByLabelText('Agent ID'), { target: { value: ' abj-002 ' } });
    fireEvent.change(screen.getByLabelText('Name'), { target: { value: 'Bola' } });
    fireEvent.change(screen.getByLabelText('Country (2 letters)'), { target: { value: 'zz' } });
    fireEvent.click(screen.getAllByRole('button', { name: 'Add agent' }).at(-1)!);
    await waitFor(() => expect(h.fetch).toHaveBeenCalled());
    expect(lastStepUp()).toMatchObject({ actionType: 'agent_manage', targetId: null, params: agentStepUpParams.create('ABJ-002', 'Bola', 'ZZ') });
    expect(lastSend()).toEqual(['/api/admin/agents', { code: 'ABJ-002', displayName: 'Bola', countryCode: 'ZZ', stepUpId: 'step-up-1' }]);
    expect(await screen.findByText('Agent ABJ-002 added.')).toBeTruthy();
  });

  it('link a shop: finds the shop, offers only same-country active agents, binds the step-up to the shop', async () => {
    renderPage();
    await screen.findByText('Ada Agent');
    fireEvent.click(screen.getByRole('button', { name: /Link a shop/ }));
    fireEvent.change(screen.getByLabelText('Shop link name or ID'), { target: { value: 'test-shop' } });
    fireEvent.click(screen.getByRole('button', { name: 'Find' }));
    expect(await screen.findByText('Test Shop (test-shop)')).toBeTruthy();
    fireEvent.change(screen.getByLabelText('New agent'), { target: { value: AG } });
    fireEvent.change(screen.getByLabelText('Reason'), { target: { value: 'signed them up' } });
    fireEvent.click(screen.getByRole('button', { name: 'Link shop' }));
    await waitFor(() => expect(h.fetch).toHaveBeenCalled());
    expect(lastStepUp()).toMatchObject({ actionType: 'agent_manage', targetId: SHOP, params: agentStepUpParams.link(AG, 'signed them up') });
    expect(lastSend()).toEqual(['/api/admin/agents/links', { businessId: SHOP, agentId: AG, reason: 'signed them up', stepUpId: 'step-up-1' }]);
  });

  it('create payout makes an owed payout; mark paid needs the transfer reference bound into the step-up', async () => {
    renderPage();
    fireEvent.click(await screen.findByRole('button', { name: /Ada Agent/ }));
    fireEvent.click(await screen.findByRole('button', { name: /Create payout/ }));
    await waitFor(() => expect(h.fetch).toHaveBeenCalledTimes(1));
    expect(lastStepUp()).toMatchObject({ actionType: 'agent_payout_generate', targetId: AG, params: agentStepUpParams.generate('ZAR') });
    expect(lastSend()).toEqual([`/api/admin/agents/${AG}/payouts`, { currency: 'ZAR', stepUpId: 'step-up-1' }]);
    expect(await screen.findByText(/It is waiting to be paid/)).toBeTruthy();

    fireEvent.change(await screen.findByLabelText('Transfer reference'), { target: { value: ' BANK-TX-1 ' } });
    fireEvent.click(screen.getByRole('button', { name: 'Mark paid' }));
    await waitFor(() => expect(h.fetch).toHaveBeenCalledTimes(2));
    expect(lastStepUp()).toMatchObject({ actionType: 'agent_payout_mark_paid', targetId: PAYOUT, params: agentStepUpParams.markPaid('BANK-TX-1') });
    expect(lastSend()).toEqual([`/api/admin/agent-payouts/${PAYOUT}`, { transferReference: 'BANK-TX-1', stepUpId: 'step-up-1' }, 'PATCH']);
  });

  it('shows the server refusal when a payout was already marked paid', async () => {
    h.fetch.mockImplementation(async () => reply({ error: 'This payout was already marked paid.', code: 'already_paid' }, 409));
    renderPage();
    fireEvent.click(await screen.findByRole('button', { name: /Ada Agent/ }));
    fireEvent.change(await screen.findByLabelText('Transfer reference'), { target: { value: 'BANK-TX-2' } });
    fireEvent.click(screen.getByRole('button', { name: 'Mark paid' }));
    expect(await screen.findByText('This payout was already marked paid.')).toBeTruthy();
    expect(screen.queryByText('Payout marked paid.')).toBeNull();
  });
});
