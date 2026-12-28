/**
 * Chargeback pickup (r8), the admin "Provider refunds & disputes" page, rendered:
 * the list and filter, the F13 possible-double warning, Record refund only once
 * the provider shows the money as taken, the taxed hint, Close with a reason, and
 * that each action goes through a step-up bound exactly as the database binds it
 * ({"amount":"x.xx"} / the reason trimmed of spaces), then posts with the step-up
 * id. The server side is proven in lib/__tests__/outside-refunds-admin-routes.test.ts.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';

type Row = Record<string, unknown>;
const m = vi.hoisted(() => ({ get: vi.fn(), post: vi.fn(), execute: vi.fn(), reset: vi.fn(),
  state: { phase: 'idle', description: '', error: '', method: 'totp' } }));
vi.mock('@/lib/adminApi', () => ({
  adminApiGet: (path: string) => m.get(path),
  adminApiFetch: (path: string, body: Row) => m.post(path, body),
}));
vi.mock('@/hooks/useStepUp', () => ({ useStepUp: () => ({
  execute: m.execute, state: m.state, reset: m.reset, submitCode: vi.fn(),
}) }));
vi.mock('@/components/StepUpDialog', () => ({ StepUpDialog: () => null }));

import ProviderRefunds, { PAGE_TITLE, POSSIBLE_DOUBLE, TAXED_HINT, type OutsideEvent } from '../pages/ProviderRefunds';

const ID = '3f1c2b9a-1111-4222-8333-444455556666';
const event = (over: Partial<OutsideEvent> = {}): OutsideEvent => ({
  id: ID, gateway: 'paystack', provider_refund_id: '7001', payment_id: 'pay-1', business_id: 'b1', shop: 'Mama Put',
  currency: 'NGN', amount: 250, taxed: false, state: 'reported', matched_refund_id: null, recorded_refund_id: null,
  decided_by: null, decided_by_name: null, decided_at: null, close_reason: null,
  reported_at: '2026-12-28T10:00:00Z', created_at: '2026-12-28T10:00:00Z', warning: false, siblings: [], refunds: [], ...over,
});
const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status });
let listed: OutsideEvent[];

beforeEach(() => {
  vi.clearAllMocks();
  Object.assign(m.state, { phase: 'idle', description: '', error: '' });
  listed = [event()];
  m.get.mockImplementation(async () => json({ events: listed }));
  m.post.mockImplementation(async () => json({ success: true }));
  m.execute.mockImplementation(async ({ onAuthorized }: { onAuthorized: (id: string) => Promise<void> }) => onAuthorized('qa-step-up'));
});
afterEach(() => { cleanup(); });

async function openRow() {
  render(<ProviderRefunds />);
  fireEvent.click(await screen.findByText('Mama Put'));
  return screen.getByTestId('provider-refund-detail');
}

describe('Provider refunds & disputes page', () => {
  it('lists open events by default and refetches when the filter changes', async () => {
    render(<ProviderRefunds />);
    expect(screen.getByText(PAGE_TITLE)).toBeTruthy();
    expect(await screen.findByText('Mama Put')).toBeTruthy();
    expect(m.get).toHaveBeenCalledWith('/api/admin/outside-refunds?state=reported');
    fireEvent.change(screen.getByLabelText('Show'), { target: { value: 'all' } });
    await waitFor(() => expect(m.get).toHaveBeenCalledWith('/api/admin/outside-refunds?state=all'));
  });

  it('a read failure shows the approved words', async () => {
    m.get.mockImplementation(async () => json({ error: 'x' }, 500));
    render(<ProviderRefunds />);
    expect((await screen.findByTestId('provider-refunds-read-error')).textContent).toBe('Provider refunds could not be read.');
  });

  it('F13: a possible double shows a badge and, opened, the warning', async () => {
    listed = [event({ warning: true })];
    await openRow();
    expect(screen.getByTestId('possible-double-badge')).toBeTruthy();
    expect(screen.getByTestId('possible-double-warning').textContent).toBe(POSSIBLE_DOUBLE);
  });

  it('Record refund stays off until the provider shows the money as taken; pending shows its hint', async () => {
    await openRow();
    const button = screen.getByRole('button', { name: 'Record refund' }) as HTMLButtonElement;
    expect(button.disabled).toBe(true);
    fireEvent.click(screen.getByLabelText(/Still pending at the provider/));
    expect(screen.getByTestId('provider-choice-hint').textContent).toBe('Wait until the provider shows the refund or chargeback as final.');
    expect(button.disabled).toBe(true);
    fireEvent.click(screen.getByLabelText(/Shop won/));
    expect(button.disabled).toBe(true);
    fireEvent.click(screen.getByLabelText(/Provider confirms the money was taken/));
    expect(button.disabled).toBe(false);
  });

  it('Record refund: a step-up bound to the event\'s amount, then the post with its id; the list reloads', async () => {
    await openRow();
    fireEvent.click(screen.getByLabelText(/Provider confirms the money was taken/));
    fireEvent.click(screen.getByRole('button', { name: 'Record refund' }));
    await waitFor(() => expect(m.post).toHaveBeenCalledWith(`/api/admin/outside-refunds/${ID}/record`, { stepUpId: 'qa-step-up', providerStatus: 'succeeded' }));
    expect(m.execute.mock.calls[0][0]).toMatchObject({ actionType: 'refund_record_outside', targetId: ID, params: { amount: '250.00' } });
    expect(m.get).toHaveBeenCalledTimes(2);
  });

  it('Close: the reason trimmed of spaces only, the same text bound and sent', async () => {
    await openRow();
    const close = screen.getByRole('button', { name: 'Close — not a refund' }) as HTMLButtonElement;
    expect(close.disabled).toBe(true);
    fireEvent.change(screen.getByPlaceholderText('Reason (up to 500 characters)'), { target: { value: '   ' } });
    expect(close.disabled).toBe(true);
    fireEvent.change(screen.getByPlaceholderText('Reason (up to 500 characters)'), { target: { value: '  Provider test event  ' } });
    fireEvent.click(close);
    await waitFor(() => expect(m.post).toHaveBeenCalledWith(`/api/admin/outside-refunds/${ID}/close`, { stepUpId: 'qa-step-up', reason: 'Provider test event' }));
    expect(m.execute.mock.calls[0][0]).toMatchObject({ actionType: 'refund_outside_close', targetId: ID, params: { reason: 'Provider test event' } });
  });

  it('a taxed event cannot be recorded here: the hint, and Close only', async () => {
    listed = [event({ taxed: true })];
    await openRow();
    expect(screen.getByTestId('taxed-hint').textContent).toBe(TAXED_HINT);
    expect(screen.queryByRole('button', { name: 'Record refund' })).toBeNull();
    expect(screen.getByRole('button', { name: 'Close — not a refund' })).toBeTruthy();
  });

  it('a refusal shows the server\'s words', async () => {
    m.post.mockImplementation(async () => json({ error: 'This event was already decided.', code: 'outside_refund_not_reported' }, 409));
    await openRow();
    fireEvent.click(screen.getByLabelText(/Provider confirms the money was taken/));
    fireEvent.click(screen.getByRole('button', { name: 'Record refund' }));
    expect((await screen.findByTestId('provider-refunds-action-error')).textContent).toContain('This event was already decided.');
  });

  it('a decided event is read only: who, when, why; no actions', async () => {
    listed = [event({ state: 'closed', decided_by: 'a1', decided_by_name: 'Ada Admin', decided_at: '2026-12-28T11:00:00Z', close_reason: 'Provider test event' })];
    await openRow();
    const ro = screen.getByTestId('provider-refund-readonly');
    expect(ro.textContent).toContain('Ada Admin');
    expect(ro.textContent).toContain('Reason: Provider test event');
    expect(screen.queryByRole('button', { name: 'Record refund' })).toBeNull();
    expect(screen.queryByRole('button', { name: 'Close — not a refund' })).toBeNull();
  });

  it('the row toggle says whether its detail is open and which region it controls; the pending hint describes its choice', async () => {
    render(<ProviderRefunds />);
    const toggle = (await screen.findByText('Mama Put')).closest('button') as HTMLButtonElement;
    expect(toggle.getAttribute('aria-expanded')).toBe('false');
    fireEvent.click(toggle);
    expect(toggle.getAttribute('aria-expanded')).toBe('true');
    expect(screen.getByTestId('provider-refund-detail').id).toBe(toggle.getAttribute('aria-controls'));
    const pending = screen.getByLabelText(/Still pending at the provider/);
    fireEvent.click(pending);
    expect(pending.getAttribute('aria-describedby')).toBe(screen.getByTestId('provider-choice-hint').id);
    expect((screen.getByLabelText(/Provider confirms the money was taken/)).getAttribute('aria-describedby')).toBeNull();
  });
});
