/**
 * Late payment part 4 (L4), admin actions on one case, rendered: who sees what, and that each
 * change goes through a step-up whose parameters are exactly the trimmed values the database
 * binds, then posts to the route with the step-up id. The server side is proven in
 * lib/__tests__/late-payment-l4-routes.test.ts.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';

type Row = Record<string, unknown>;
const m = vi.hoisted(() => ({ post: vi.fn(), execute: vi.fn(), reset: vi.fn(),
  state: { phase: 'idle', description: '', error: '', method: 'totp' } }));
vi.mock('@/lib/adminApi', () => ({
  adminApiFetch: (path: string, body: Row) => m.post(path, body),
}));
vi.mock('@/hooks/useStepUp', () => ({ useStepUp: () => ({
  execute: m.execute, state: m.state, reset: m.reset, submitCode: vi.fn(),
}) }));

import { LatePaymentActions, type LateCase } from '../components/LatePaymentActions';

const ID = '3f1c2b9a-1111-4222-8333-444455556666';
const PATH = `/api/admin/late-payments/${ID}`;
const row = (over: Partial<LateCase> = {}): LateCase => ({
  id: ID, kind: 'late', reason: 'order_closed', state: 'open', custody_label: 'Held by Waaiio', ...over,
});
const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status });
const onChanged = vi.fn();

beforeEach(() => {
  vi.clearAllMocks();
  Object.assign(m.state, { phase: 'idle', description: '', error: '' });
  m.post.mockImplementation(async () => json({ success: true }));
  m.execute.mockImplementation(async ({ onAuthorized }: { onAuthorized: (id: string) => Promise<void> }) => onAuthorized('qa-step-up'));
});
afterEach(() => { cleanup(); });

describe('LatePaymentActions — visibility', () => {
  it('renders nothing for a case that is not open', () => {
    for (const state of ['refund_started', 'refunded', 'closed_by_hand']) {
      const { container } = render(<LatePaymentActions row={row({ state })} role="admin" onChanged={onChanged} />);
      expect(container.innerHTML).toBe('');
      cleanup();
    }
  });

  it('renders nothing for a role without access', () => {
    for (const role of ['support', 'operations', undefined]) {
      const { container } = render(<LatePaymentActions row={row()} role={role} onChanged={onChanged} />);
      expect(container.innerHTML).toBe('');
      cleanup();
    }
  });

  it('finance sees only Acknowledge, which posts without a step-up', async () => {
    render(<LatePaymentActions row={row({ kind: 'payment_review', custody_label: 'Not known' })} role="finance" onChanged={onChanged} />);
    expect(screen.getByText('Acknowledge')).toBeTruthy();
    expect(screen.queryByText('Close by hand')).toBeNull();
    expect(screen.queryByText('Change kind')).toBeNull();
    expect(screen.queryByText('Who holds the money')).toBeNull();
    fireEvent.click(screen.getByText('Acknowledge'));
    await waitFor(() => expect(m.post).toHaveBeenCalledWith(PATH, { action: 'acknowledge' }));
    expect(m.execute).not.toHaveBeenCalled();
    expect(await screen.findByText('Saved.')).toBeTruthy();
    expect(onChanged).toHaveBeenCalledTimes(1);
  });

  it('admin sees Acknowledge and Close; Change kind only for review kinds; custody only when "Not known"', () => {
    render(<LatePaymentActions row={row()} role="admin" onChanged={onChanged} />);
    expect(screen.getByText('Acknowledge')).toBeTruthy();
    expect(screen.getByText('Close by hand')).toBeTruthy();
    expect(screen.queryByText('Change kind')).toBeNull();
    expect(screen.queryByText('Who holds the money')).toBeNull();
    cleanup();
    render(<LatePaymentActions row={row({ kind: 'payment_review', custody_label: 'Not known' })} role="admin" onChanged={onChanged} />);
    expect(screen.getByText('Change kind')).toBeTruthy();
    expect(screen.getByText('Who holds the money')).toBeTruthy();
  });
});

describe('LatePaymentActions — hand-close', () => {
  it('"No action": step-up with the trimmed reason and null evidence, then posted with the step-up id', async () => {
    render(<LatePaymentActions row={row()} role="admin" onChanged={onChanged} />);
    fireEvent.change(screen.getByLabelText('Close reason'), { target: { value: '  Customer never paid twice \t' } });
    fireEvent.click(screen.getByText('Close'));
    await waitFor(() => expect(m.post).toHaveBeenCalled());
    expect(m.execute).toHaveBeenCalledWith(expect.objectContaining({
      actionType: 'late_payment_hand_close', targetId: ID,
      params: { reason: 'Customer never paid twice', reference: null, refund_date: null, result: 'no_action' },
    }));
    expect(m.post).toHaveBeenCalledWith(PATH, {
      action: 'hand_close', result: 'no_action', reference: null, refundDate: null, reason: 'Customer never paid twice', stepUpId: 'qa-step-up',
    });
    expect(await screen.findByText('Saved.')).toBeTruthy();
    expect(onChanged).toHaveBeenCalledTimes(1);
  });

  it('a short reason is refused before any step-up', async () => {
    render(<LatePaymentActions row={row()} role="admin" onChanged={onChanged} />);
    fireEvent.change(screen.getByLabelText('Close reason'), { target: { value: ' ab ' } });
    fireEvent.click(screen.getByText('Close'));
    expect(await screen.findByText('Enter a reason of 3 to 500 characters.')).toBeTruthy();
    expect(m.execute).not.toHaveBeenCalled();
  });

  it('"Money returned" needs a reference and a date', async () => {
    render(<LatePaymentActions row={row()} role="admin" onChanged={onChanged} />);
    fireEvent.change(screen.getByLabelText('Close result'), { target: { value: 'money_returned' } });
    fireEvent.change(screen.getByLabelText('Close reason'), { target: { value: 'Shop refunded' } });
    fireEvent.click(screen.getByText('Close'));
    expect(await screen.findByText("Enter the shop's refund reference and the refund date.")).toBeTruthy();
    fireEvent.change(screen.getByLabelText('Refund reference'), { target: { value: ' RF-1 ' } });
    fireEvent.click(screen.getByText('Close'));
    expect(m.execute).not.toHaveBeenCalled();

    fireEvent.change(screen.getByLabelText('Refund date'), { target: { value: '2026-12-12' } });
    fireEvent.click(screen.getByText('Close'));
    await waitFor(() => expect(m.post).toHaveBeenCalled());
    expect(m.execute).toHaveBeenCalledWith(expect.objectContaining({
      actionType: 'late_payment_hand_close', targetId: ID,
      params: { reason: 'Shop refunded', reference: 'RF-1', refund_date: '2026-12-12', result: 'money_returned' },
    }));
    expect(m.post).toHaveBeenCalledWith(PATH, {
      action: 'hand_close', result: 'money_returned', reference: 'RF-1', refundDate: '2026-12-12', reason: 'Shop refunded', stepUpId: 'qa-step-up',
    });
  });

  it('a server refusal is shown in its own words and nothing reloads', async () => {
    m.post.mockImplementation(async () => json({ error: 'Correct who holds the money first.' }, 400));
    render(<LatePaymentActions row={row()} role="admin" onChanged={onChanged} />);
    fireEvent.change(screen.getByLabelText('Close reason'), { target: { value: 'Nothing to do' } });
    fireEvent.click(screen.getByText('Close'));
    expect(await screen.findByText('Correct who holds the money first.')).toBeTruthy();
    expect(onChanged).not.toHaveBeenCalled();
  });

  it('a step-up failure shows its message and resets the step-up', async () => {
    m.execute.mockRejectedValue(new Error('Authorization failed: wrong code'));
    render(<LatePaymentActions row={row()} role="admin" onChanged={onChanged} />);
    fireEvent.change(screen.getByLabelText('Close reason'), { target: { value: 'Nothing to do' } });
    fireEvent.click(screen.getByText('Close'));
    expect(await screen.findByText('Authorization failed: wrong code')).toBeTruthy();
    expect(m.reset).toHaveBeenCalled();
    expect(m.post).not.toHaveBeenCalled();
  });
});

describe('LatePaymentActions — reclassify and custody', () => {
  it('reclassify: params {new_kind, reason}, posted with newKind', async () => {
    render(<LatePaymentActions row={row({ kind: 'payment_review' })} role="admin" onChanged={onChanged} />);
    fireEvent.change(screen.getByLabelText('Kind reason'), { target: { value: ' Arrived after close ' } });
    fireEvent.click(screen.getByText('Change'));
    await waitFor(() => expect(m.post).toHaveBeenCalled());
    expect(m.execute).toHaveBeenCalledWith(expect.objectContaining({
      actionType: 'late_payment_reclassify', targetId: ID, params: { new_kind: 'late', reason: 'Arrived after close' },
    }));
    expect(m.post).toHaveBeenCalledWith(PATH, { action: 'reclassify', newKind: 'late', reason: 'Arrived after close', stepUpId: 'qa-step-up' });
  });

  it('internal_review can be moved to payment_review', async () => {
    render(<LatePaymentActions row={row({ kind: 'internal_review' })} role="admin" onChanged={onChanged} />);
    fireEvent.change(screen.getByLabelText('New kind'), { target: { value: 'payment_review' } });
    fireEvent.change(screen.getByLabelText('Kind reason'), { target: { value: 'Needs a check' } });
    fireEvent.click(screen.getByText('Change'));
    await waitFor(() => expect(m.post).toHaveBeenCalled());
    expect(m.execute).toHaveBeenCalledWith(expect.objectContaining({ params: { new_kind: 'payment_review', reason: 'Needs a check' } }));
  });

  it('custody: fields only when "Not known"; params {custody, provider_reference, reason}', async () => {
    render(<LatePaymentActions row={row({ custody_label: 'Not known' })} role="admin" onChanged={onChanged} />);
    fireEvent.change(screen.getByLabelText('Custody'), { target: { value: 'waaiio_held' } });
    fireEvent.change(screen.getByLabelText('Custody reason'), { target: { value: 'Checked Paystack' } });
    fireEvent.click(screen.getByText('Save'));
    expect(await screen.findByText("Enter the provider's reference.")).toBeTruthy();
    expect(m.execute).not.toHaveBeenCalled();

    fireEvent.change(screen.getByLabelText('Provider reference'), { target: { value: '  PSK-9 ' } });
    fireEvent.click(screen.getByText('Save'));
    await waitFor(() => expect(m.post).toHaveBeenCalled());
    expect(m.execute).toHaveBeenCalledWith(expect.objectContaining({
      actionType: 'late_payment_custody_correct', targetId: ID,
      params: { custody: 'waaiio_held', provider_reference: 'PSK-9', reason: 'Checked Paystack' },
      description: 'Set who holds the money: Waaiio holds it, provider reference PSK-9: Checked Paystack',
    }));
    expect(m.post).toHaveBeenCalledWith(PATH, {
      action: 'correct_custody', custody: 'waaiio_held', providerReference: 'PSK-9', reason: 'Checked Paystack', stepUpId: 'qa-step-up',
    });
  });

  it('custody options use the admin words, never the shop labels or raw codes', () => {
    render(<LatePaymentActions row={row({ custody_label: 'Not known' })} role="admin" onChanged={onChanged} />);
    const options = Array.from((screen.getByLabelText('Custody') as HTMLSelectElement).options).map(o => [o.value, o.textContent]);
    expect(options).toEqual([
      ['merchant_own', "Shop's own account"], ['merchant_split', 'Split payment'], ['waaiio_held', 'Waaiio holds it'],
    ]);
    expect(screen.queryByText(/Held by you|Shared by the payment company|Held by Waaiio/)).toBeNull();
  });

  it.each([
    ['merchant_own', "Shop's own account"], ['merchant_split', 'Split payment'], ['waaiio_held', 'Waaiio holds it'],
  ])('the step-up description for %s shows "%s", not the code', async (value, words) => {
    render(<LatePaymentActions row={row({ custody_label: 'Not known' })} role="admin" onChanged={onChanged} />);
    fireEvent.change(screen.getByLabelText('Custody'), { target: { value } });
    fireEvent.change(screen.getByLabelText('Provider reference'), { target: { value: 'REF-1' } });
    fireEvent.change(screen.getByLabelText('Custody reason'), { target: { value: 'Checked' } });
    fireEvent.click(screen.getByRole('button', { name: 'Save' }));
    await waitFor(() => expect(m.execute).toHaveBeenCalled());
    const description = m.execute.mock.calls.at(-1)[0].description as string;
    expect(description).toBe(`Set who holds the money: ${words}, provider reference REF-1: Checked`);
    expect(description).not.toContain(value);
  });

  it('custody fields are hidden for a known custody', () => {
    for (const label of ['Held by you', 'Shared by the payment company', 'Held by Waaiio', null]) {
      render(<LatePaymentActions row={row({ custody_label: label })} role="admin" onChanged={onChanged} />);
      expect(screen.queryByLabelText('Custody')).toBeNull();
      cleanup();
    }
  });
});
