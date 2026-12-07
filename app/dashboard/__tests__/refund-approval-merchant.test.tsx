// @vitest-environment jsdom
/**
 * AT-34c (refund fix PR 5), rendered: the shop owner sees N12 (with N22) in the
 * refund window when a refund needs Waaiio's approval, never "Refund processed
 * successfully"; N30 after a decline; and N22 / N30 in the order and
 * reservation detail panels, read from the latest refund row.
 */
import { afterEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen } from '@testing-library/react';

const db = vi.hoisted(() => ({ refundStatus: null as string | null, paymentIds: ['pay-1'] as string[], queries: [] as unknown[][] }));
vi.mock('@/lib/supabase/client', () => ({
  createClient: () => ({
    from: (table: string) => {
      const filters: unknown[] = [];
      const q: Record<string, any> = {};
      for (const m of ['select', 'eq', 'in', 'order', 'limit']) q[m] = (...a: unknown[]) => { filters.push([m, ...a]); return q; };
      q.maybeSingle = async () => {
        db.queries.push([table, ...filters]);
        return { data: db.refundStatus ? { status: db.refundStatus } : null, error: null };
      };
      // The order's payments are read as a list (an order may have several).
      q.then = (resolve: (v: unknown) => unknown) => {
        db.queries.push([table, ...filters]);
        return Promise.resolve({ data: db.paymentIds.map(id => ({ id })), error: null }).then(resolve);
      };
      return q;
    },
  }),
}));
vi.mock('@/lib/tax/refund-ui', () => ({ loadTaxRefundLines: async () => null, refundLineSelection: vi.fn(), zeroValueReturnSelection: vi.fn() }));

import { RefundModal } from '@/components/dashboard/RefundModal';
import { RefundApprovalStatus } from '@/components/dashboard/RefundApprovalStatus';

afterEach(() => { cleanup(); vi.unstubAllGlobals(); db.refundStatus = null; db.paymentIds = ['pay-1']; db.queries = []; });

const N12 = "This refund needs Waaiio's approval because it is more than your balance. We will tell you when it is done.";

async function submit(answer: { ok: boolean; body: Record<string, unknown> }) {
  const onSuccess = vi.fn();
  vi.stubGlobal('fetch', vi.fn(async () => ({ ok: answer.ok, json: async () => answer.body })));
  render(<RefundModal open onClose={() => {}} paymentId="pay-1" paymentAmount={100000} existingRefundAmount={0} currency="NGN"
    businessId="b1" isDirectSplit={false} countryCode="NG" onSuccess={onSuccess} />);
  const confirm = screen.getByText('Confirm Refund') as HTMLButtonElement;
  await vi.waitFor(() => expect(confirm.disabled).toBe(false));
  fireEvent.click(confirm);
  return onSuccess;
}

describe('refund window (N12, N22, N30)', () => {
  it('a refund waiting for approval shows N22 and N12, not "Refund processed successfully"', async () => {
    const onSuccess = await submit({ ok: true, body: { success: true, refundId: 'r1', state: 'awaiting_approval' } });
    expect(await screen.findByText(N12)).toBeTruthy();
    expect(screen.getByText('Waiting for approval')).toBeTruthy();
    expect(screen.queryByText('Refund processed successfully')).toBeNull();
    expect(onSuccess).toHaveBeenCalledTimes(1); // the lists refresh and show N22
  });

  it('a declined refund shows N30, not "Refund failed"', async () => {
    const onSuccess = await submit({ ok: false, body: { error: 'Not approved', state: 'declined' } });
    expect(await screen.findByTestId('refund-declined')).toBeTruthy();
    expect(screen.getByText('Not approved')).toBeTruthy();
    expect(screen.queryByText('Refund failed')).toBeNull();
    expect(onSuccess).not.toHaveBeenCalled();
  });

  it('control: a refund that went through still says so', async () => {
    await submit({ ok: true, body: { success: true, refundId: 'r1', state: 'success' } });
    expect(await screen.findByText('Refund processed successfully')).toBeTruthy();
    expect(screen.queryByText(N12)).toBeNull();
  });
});

describe('order and reservation panels (N22, N30)', () => {
  it('reservation (payment id): N22 while waiting, N30 after a decline, nothing otherwise; read from refunds.status', async () => {
    db.refundStatus = 'awaiting_approval';
    render(<RefundApprovalStatus businessId="b1" paymentId="pay-1" />);
    expect(await screen.findByTestId('refund-status-waiting')).toHaveProperty('textContent', 'Waiting for approval');
    expect(db.queries.at(-1)).toEqual(['refunds', ['select', 'status'], ['eq', 'business_id', 'b1'], ['in', 'payment_id', ['pay-1']],
      ['order', 'created_at', { ascending: false }], ['order', 'id', { ascending: false }], ['limit', 1]]);
    cleanup();
    db.refundStatus = 'declined';
    render(<RefundApprovalStatus businessId="b1" paymentId="pay-1" />);
    expect(await screen.findByTestId('refund-status-declined')).toHaveProperty('textContent', 'Not approved');
    cleanup();
    db.refundStatus = 'success';
    const { container } = render(<RefundApprovalStatus businessId="b1" paymentId="pay-1" />);
    await vi.waitFor(() => expect(db.queries.length).toBeGreaterThan(2));
    expect(container.textContent).toBe('');
  });

  it('order (order id) with two payments: the latest refund across both, shown as N22 (no single-payment read)', async () => {
    db.refundStatus = 'awaiting_approval'; db.paymentIds = ['pay-1', 'pay-2'];
    render(<RefundApprovalStatus businessId="b1" orderId="order-1" />);
    expect(await screen.findByText('Waiting for approval')).toBeTruthy();
    expect(db.queries[0][0]).toBe('payments');
    expect(db.queries.at(-1)).toContainEqual(['in', 'payment_id', ['pay-1', 'pay-2']]);
  });
});
