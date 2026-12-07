/**
 * Refund requests (Owner 2026-12-07, D1): while an admin's refund holds a request
 * ('processing'), it is still open, so the customer cannot file a second request
 * for the same payment; the duplicate check asks for pending or processing.
 */
import { describe, expect, it, vi } from 'vitest';
import { getFlowCopy } from '@/lib/bot/flows/flow-localization';
import { handleRefundRequest } from '@/lib/bot/handlers/refund-request';

function supabaseWith(existing: { id: string } | null) {
  const calls: Array<{ table: string; method: string; args: unknown[] }> = [];
  const chain = (table: string): Record<string, unknown> => {
    const c: Record<string, unknown> = {};
    for (const m of ['select', 'eq', 'in', 'or', 'order', 'limit']) {
      c[m] = vi.fn((...args: unknown[]) => { calls.push({ table, method: m, args }); return c; });
    }
    c.maybeSingle = vi.fn(async () => ({ data: table === 'refund_requests' ? existing : null, error: null }));
    c.insert = vi.fn((...args: unknown[]) => { calls.push({ table, method: 'insert', args }); return c; });
    c.single = vi.fn(async () => ({ data: { id: 'new-request' }, error: null }));
    return c;
  };
  const supabase = {
    from: vi.fn((table: string) => chain(table)),
    rpc: vi.fn(async () => ({ data: { success: true, version: 2 }, error: null })),
  };
  return { supabase, calls };
}

const session = {
  id: 's1', user_id: 'u1', business_id: 'biz-1', current_step: 'refund_reason', version: 1,
  session_data: { refund_selected: { id: 'pay-1', amount: 5000, currency: 'NGN', refundAmount: 5000, businessId: 'biz-1', bookingId: null } },
};

describe('refund request duplicate check counts an in-progress refund as open', () => {
  it('asks for pending or processing requests on the same payment', async () => {
    const { supabase, calls } = supabaseWith({ id: 'existing' });
    const sent: string[] = [];
    await handleRefundRequest(supabase as never, {} as never, async (_to, text) => { sent.push(text); }, structuredClone(session) as never, '+2348000000000', 'Changed my mind', 'en');
    const statusFilter = calls.filter(c => c.table === 'refund_requests' && (c.method === 'in' || (c.method === 'eq' && c.args[0] === 'status')));
    expect(statusFilter).toEqual([{ table: 'refund_requests', method: 'in', args: ['status', ['pending', 'processing']] }]);
    expect(calls.filter(c => c.method === 'insert')).toEqual([]);
    expect(sent).toEqual([getFlowCopy('en', 'refund.already_pending')]);
  });
});
