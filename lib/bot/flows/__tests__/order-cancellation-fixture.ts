import { vi } from 'vitest';
import { createMockContext } from './helpers';

export const CANCEL_IDS = {
  business: '20000000-0000-0000-0000-000000000001',
  otherBusiness: '20000000-0000-0000-0000-000000000002',
  order: '20000000-0000-0000-0000-000000000003',
  user: '20000000-0000-0000-0000-000000000004',
  otherUser: '20000000-0000-0000-0000-000000000005',
  session: '20000000-0000-0000-0000-000000000006',
  otherSession: '20000000-0000-0000-0000-000000000007',
};
const phone = '15550101234';
export const success = (data: unknown) => ({ data, error: null });
export const failure = () => ({ data: null, error: { message: 'test unavailable' } });
type Response = { data: unknown; error: unknown };

export function cancellationFixture(step: 'process_order' | 'await_order_payment' = 'process_order') {
  const { business, user, order: orderId, session } = CANCEL_IDS;
  const context = createMockContext();
  context.from = phone;
  context.business = { ...context.business!, id: business, name: 'Test Shop', flow_type: 'ordering' };
  context.session = {
    id: session, business_id: business, user_id: user, current_step: step, version: 7,
    session_data: { order_id: orderId, reference_code: 'WA-OR-TEST', cart: [{ product_id: 'widget', quantity: 1 }] },
  };
  const order = {
    id: orderId, business_id: business, user_id: user as string | null,
    bot_session_id: session, delivery_phone: '+' + phone, reference_code: 'WA-OR-TEST',
    channel: 'whatsapp' as string | null, payment_due: null as string | null,
    total_amount: 100,
  };
  const live = {
    ...context.session, session_data: { ...context.session.session_data },
    whatsapp_number: phone, expires_at: new Date(Date.now() + 60_000).toISOString(), is_active: true,
  };
  const state = {
    order, live,
    tender: success(null) as Response,
    payments: success([]) as Response,
    late: success([]) as Response,
    foreignLate: undefined as Response | undefined,
    dva: success({ status: 'none' }) as Response,
    cancel: success({ cancelled: true }) as Response,
    beforeRead: undefined as ((table: string, count: number) => void) | undefined,
    beforeRpc: undefined as ((name: string) => void) | undefined,
  };
  const reads: Array<{ table: string; filters: Record<string, unknown> }> = [];
  const from = vi.fn((table: string) => {
    const filters: Record<string, unknown> = {};
    const response = () => {
      reads.push({ table, filters: { ...filters } });
      state.beforeRead?.(table, reads.filter(r => r.table === table).length);
      switch (table) {
        case 'orders': {
          if (filters.id !== order.id || (filters.business_id && filters.business_id !== order.business_id)) return success(null);
          if (filters.user_id && filters.user_id !== order.user_id) return success(null);
          return success({ ...order });
        }
        case 'bot_sessions':
          return success({ ...live, session_data: { ...live.session_data } });
        case 'web_order_tenders': return state.tender;
        case 'payments': return state.payments;
        case 'late_payments': {
          if (!filters.business_id_neq) return state.late;
          if (state.foreignLate) return state.foreignLate;
          if (state.late.error) return state.late;
          const rows = Array.isArray(state.late.data) ? state.late.data : [];
          return success(rows.find(row => row.business_id !== filters.business_id_neq) || null);
        }
        case 'businesses': return success({ name: 'Test Shop' });
        default: return success([]);
      }
    };
    const query = {
      select: vi.fn(() => query),
      update: vi.fn((fields: Record<string, unknown>) => {
        if (table !== 'bot_sessions' || Object.keys(fields).some(key => key !== 'last_active_at')) {
          throw new Error('Unexpected direct write in cancellation fixture');
        }
        return query;
      }),
      eq: vi.fn((column: string, value: unknown) => { filters[column] = value; return query; }),
      neq: vi.fn((column: string, value: unknown) => { filters[column + '_neq'] = value; return query; }),
      in: vi.fn((column: string, value: unknown) => { filters[column] = value; return query; }),
      or: vi.fn((value: string) => { filters.or = value; return query; }),
      order: vi.fn(() => query),
      limit: vi.fn(() => query),
      maybeSingle: vi.fn(async () => response()),
      then: (resolve: (result: Response) => unknown) => Promise.resolve(response()).then(resolve),
    };
    return query;
  });
  const rpc = vi.fn(async (name: string, params: unknown) => {
    state.beforeRpc?.(name);
    if (name === 'update_session_cas') {
      const args = params as { p_expected_version: number; p_current_step: string; p_session_data: Record<string, unknown> };
      if (args.p_expected_version !== live.version) return success({ success: false });
      live.version += 1;
      live.current_step = args.p_current_step;
      live.session_data = { ...args.p_session_data };
      return success({ success: true, version: live.version });
    }
    if (name === 'deactivate_session_atomic') {
      live.is_active = false;
      return success(true);
    }
    if (name === 'record_customer_invalid_input') return success(1);
    if (name === 'svc_dva_ive_paid') return state.dva;
    if (name === 'cancel_order_immediate') return state.cancel;
    throw new Error('Unexpected RPC in explicit cancellation');
  });
  context.supabase = { from, rpc } as unknown as typeof context.supabase;
  return { context, state, reads, from, rpc };
}
