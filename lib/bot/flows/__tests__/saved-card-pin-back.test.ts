import { describe, expect, it, vi } from 'vitest';
import { createMockContext } from './helpers';
import { FlowExecutor } from '../executor';

// Back is handled by the real shared executor before process-step validation.
// These are only the non-financial history destinations supported by the fix.
const journeys = [
  ['payment', 'process_payment', 'confirm_amount'],
  ['reservation', 'create_reservation', 'collect_email'],
  ['ticketing', 'process_tickets', 'collect_name'],
  ['crowdfunding', 'donation_payment', 'confirm_donation'],
  ['invoice', 'invoice_pay', 'invoice_detail'],
] as const;

describe('shared saved-card PIN Back navigation', () => {
  it.each(journeys)('%s clears only the unsubmitted PIN selection on Back', async (capability, current, previous) => {
    const ctx = createMockContext();
    ctx.business!.flow_type = capability === 'crowdfunding' || capability === 'invoice' ? 'payment' : capability;
    const rpc = vi.mocked(ctx.supabase.rpc);
    rpc.mockImplementation((async (name: string) => ({ data: name === 'update_session_cas' ? { success: true, version: 2 } : null, error: null })) as unknown as Parameters<typeof rpc.mockImplementation>[0]);
    const session = { ...ctx.session, current_step: current, conversation_log: [], session_data: {
      active_capability: capability, capabilities: [capability], _step_history: [previous, current], _awaiting_card_pin: true,
      _saved_method_id: 'synthetic-card', amount: 5000, donation_amount: 5000, campaign_name: 'Synthetic campaign',
      order_id: 'retained-order', reference_code: 'retained-reference', first_name: 'Test', _selected_invoice_id: 'synthetic-invoice',
    } };
    await new FlowExecutor(ctx.supabase, ctx.sender, ctx.standalone, ctx.intelligence).execute(ctx.from, 'Back', session, ctx.business, undefined, 'text');
    expect(session.current_step).toBe(previous);
    expect(session.session_data._awaiting_card_pin).toBeUndefined();
    expect(session.session_data._saved_method_id).toBeUndefined();
    expect(session.session_data).toMatchObject({ reference_code: 'retained-reference', order_id: 'retained-order', amount: 5000 });
    expect(rpc).toHaveBeenCalledWith('update_session_cas', expect.objectContaining({ p_current_step: previous }));
  });

  it('does not consume the PIN when the previous history entry is the same step', async () => {
    const ctx = createMockContext();
    ctx.business!.flow_type = 'ordering';
    vi.mocked(ctx.supabase.rpc).mockResolvedValue({ data: { success: true, version: 2 }, error: null } as never);
    const session = { ...ctx.session, current_step: 'process_order', conversation_log: [], session_data: {
      active_capability: 'ordering', capabilities: ['ordering'], _step_history: ['process_order', 'process_order'],
      _awaiting_card_pin: true, _saved_method_id: 'synthetic-card',
    } };
    await new FlowExecutor(ctx.supabase, ctx.sender, ctx.standalone, ctx.intelligence).execute(ctx.from, 'Back', session, ctx.business, undefined, 'text');
    expect(session.current_step).toBe('process_order');
    expect(session.session_data).toMatchObject({ _awaiting_card_pin: true, _saved_method_id: 'synthetic-card' });
  });
});
