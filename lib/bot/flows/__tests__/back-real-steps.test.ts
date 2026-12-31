import { afterEach, describe, expect, it, vi } from 'vitest';
import { createMockContext, getStep } from './helpers';
import { FlowExecutor } from '../executor';
import { orderingFlow } from '../ordering.flow';
import { ticketingFlow } from '../ticketing.flow';
import { schedulingFlow } from '../scheduling.flow';

vi.mock('@/lib/bot/flow-analytics', async importOriginal => ({
  ...(await importOriginal<typeof import('@/lib/bot/flow-analytics')>()),
  logDropoff: vi.fn(),
}));

// The steps whose skipIf decides whether they apply or loads their data are NOT
// opted in to reshowAfterBack, so after "back, back" and a change their real
// skipIf still runs (#1725 reviewer A P1-1 and P1-2). These use the REAL
// ordering select_addons and ticketing select_ticket_type steps over an
// in-memory table fake; only the steps before them are stubbed.

type Row = Record<string, unknown>;

/** Minimal in-memory query builder: select/eq/is/order/limit, awaited or maybeSingle/single. */
function fakeSupabase(tables: Record<string, Row[]>) {
  const query = (table: string) => {
    let rows = [...(tables[table] ?? [])];
    let max: number | undefined;
    const q: Record<string, unknown> = {};
    const self = () => q;
    Object.assign(q, {
      select: self, order: self, in: self, gte: self, lte: self, neq: self, or: self, not: self, ilike: self,
      insert: () => q, update: () => q, delete: () => q,
      eq: (col: string, val: unknown) => { rows = rows.filter(r => r[col] === val); return q; },
      is: (col: string, val: unknown) => { rows = rows.filter(r => (r[col] ?? null) === val); return q; },
      limit: (n: number) => { max = n; return q; },
      maybeSingle: async () => ({ data: rows[0] ?? null, error: null }),
      single: async () => ({ data: rows[0] ?? null, error: null }),
      then: (resolve: (v: unknown) => unknown, reject?: (e: unknown) => unknown) =>
        Promise.resolve({ data: max === undefined ? rows : rows.slice(0, max), error: null }).then(resolve, reject),
    });
    return q;
  };
  let version = 1;
  return {
    from: vi.fn((table: string) => query(table)),
    rpc: vi.fn(async (name: string) => ({
      data: name === 'update_session_cas' ? { success: true, version: ++version } : null, error: null,
    })),
  };
}

function harness(flowType: string, capability: string, currentStep: string, history: string[], data: Row, tables: Record<string, Row[]>) {
  const ctx = createMockContext();
  ctx.business!.flow_type = flowType as never;
  const supabase = fakeSupabase(tables);
  const session = { ...ctx.session, current_step: currentStep, conversation_log: [], session_data: {
    active_capability: capability, capabilities: [capability], _step_history: history, ...data,
  } as Row };
  const executor = new FlowExecutor(supabase as never, ctx.sender, ctx.standalone, ctx.intelligence);
  const send = (input: string) => executor.execute(ctx.from, input, session, ctx.business, undefined, 'text');
  return { ctx, session, send };
}

afterEach(() => { vi.restoreAllMocks(); });

describe('"back" never re-shows a step whose skipIf decides whether it applies', () => {
  it('ordering: product A with add-ons, back, back, product B without add-ons: add-ons skipped, no dead end', async () => {
    const productStep = getStep(orderingFlow, 'browse_category_items');
    const quantityStep = getStep(orderingFlow, 'select_quantity');
    const addonsStep = getStep(orderingFlow, 'select_addons');
    const cartStep = getStep(orderingFlow, 'add_to_cart');
    vi.spyOn(productStep, 'prompt').mockResolvedValue([{ type: 'text', text: 'products' }]);
    vi.spyOn(quantityStep, 'prompt').mockResolvedValue([{ type: 'text', text: 'how many?' }]);
    vi.spyOn(cartStep, 'prompt').mockResolvedValue([{ type: 'text', text: 'added to cart' }]);
    vi.spyOn(productStep, 'validate').mockImplementation(async () =>
      ({ valid: true, data: { current_product_id: 'prod-B', current_product_name: 'B', current_product_has_variants: false } }));
    vi.spyOn(productStep, 'next').mockResolvedValue('select_quantity');
    vi.spyOn(quantityStep, 'validate').mockResolvedValue({ valid: true, data: { current_quantity: 1 } });
    const addonsSkip = vi.spyOn(addonsStep, 'skipIf'); // real
    const addonsPrompt = vi.spyOn(addonsStep, 'prompt'); // real, watched

    const { ctx, session, send } = harness('ordering', 'ordering', 'select_addons',
      ['select_capability', 'browse_catalog', 'browse_category_items', 'select_quantity', 'select_addons'],
      { current_product_id: 'prod-A', current_product_name: 'A', current_addons: [] },
      { product_addons: [{ id: 'addon-1', product_id: 'prod-A', is_active: true, name: 'Gift wrap', price: 500 }] });

    await send('back');
    expect(session.current_step).toBe('select_quantity');
    await send('back');
    expect(session.current_step).toBe('browse_category_items');
    expect(session.session_data._back_passed_steps).toBeUndefined(); // nothing opted in

    await send('prod-B');
    expect(session.current_step).toBe('select_quantity');
    await send('1');
    expect(addonsSkip).toHaveBeenCalled();
    expect(addonsPrompt).not.toHaveBeenCalled();
    expect(session.session_data._addon_action).toBe('skip');
    expect(session.current_step).not.toBe('select_addons');
    const texts = vi.mocked(ctx.sender.sendText).mock.calls.map(c => JSON.stringify(c[0]));
    expect(texts.some(t => /no add-ons/i.test(t))).toBe(false);
  });

  it('ticketing: event A, ticket type, quantity, back, back, event B: B\'s own tiers are shown', async () => {
    const eventStep = getStep(ticketingFlow, 'select_event');
    const typeStep = getStep(ticketingFlow, 'select_ticket_type');
    const qtyStep = getStep(ticketingFlow, 'select_quantity');
    vi.spyOn(eventStep, 'prompt').mockResolvedValue([{ type: 'text', text: 'events' }]);
    vi.spyOn(qtyStep, 'prompt').mockResolvedValue([{ type: 'text', text: 'how many tickets?' }]);
    vi.spyOn(eventStep, 'validate').mockResolvedValue({ valid: true, data: { event_id: 'event-B' } });
    const typeSkip = vi.spyOn(typeStep, 'skipIf'); // real
    const typePrompt = vi.spyOn(typeStep, 'prompt'); // real, watched
    const tierA = { id: 'tier-A', event_id: 'event-A', name: 'A VIP', price: 9000, total_tickets: 10, tickets_sold: 0, is_active: true };
    const tierB = { id: 'tier-B', event_id: 'event-B', name: 'B Regular', price: 2000, total_tickets: 10, tickets_sold: 0, is_active: true };

    const { session, send } = harness('ticketing', 'ticketing', 'select_quantity',
      ['select_capability', 'select_event', 'select_ticket_type', 'select_quantity'],
      { event_id: 'event-A', _ticket_types: [tierA], ticket_type_id: 'tier-A', ticket_type_name: 'A VIP', event_price: 9000 },
      { event_ticket_types: [tierA, tierB] });

    await send('back');
    expect(session.current_step).toBe('select_ticket_type');
    await send('back'); // a typed "back" on the re-shown step always goes back
    expect(session.current_step).toBe('select_event');

    await send('event-B');
    expect(typeSkip).toHaveBeenCalled();
    expect(session.current_step).toBe('select_ticket_type');
    expect(session.session_data._ticket_types).toEqual([tierB]);
    const shown = await typePrompt.mock.results.at(-1)!.value;
    expect(JSON.stringify(shown)).toContain('tier-B');
    expect(JSON.stringify(shown)).not.toContain('tier-A');
  });

  it('scheduling: a reply to add-ons re-shown by "back" still runs its skipIf, which resets to required add-ons', async () => {
    const addonsStep = getStep(schedulingFlow, 'select_addons');
    const promoStep = getStep(schedulingFlow, 'apply_promo');
    vi.spyOn(addonsStep, 'prompt').mockResolvedValue([{ type: 'text', text: 'add-ons' }]);
    vi.spyOn(promoStep, 'prompt').mockResolvedValue([{ type: 'text', text: 'promo?' }]);
    vi.spyOn(promoStep, 'skipIf').mockResolvedValue(false);
    const addonsSkip = vi.spyOn(addonsStep, 'skipIf'); // real
    const required = { id: 'addon-R', name: 'Wash', price: 1000, is_required: true, business_id: 'test-business-id', is_active: true };
    const optional = { id: 'addon-O', name: 'Oil', price: 500, is_required: false, business_id: 'test-business-id', is_active: true };

    const { session, send } = harness('scheduling', 'scheduling', 'apply_promo',
      ['select_capability', 'select_service', 'select_date', 'select_time', 'select_addons', 'apply_promo'],
      { service_id: 'svc-1', service_price: 5000,
        _selected_addons: [{ id: 'addon-R', name: 'Wash', price: 1000 }, { id: 'addon-O', name: 'Oil', price: 500 }] },
      { service_addons: [required, optional] });

    await send('back');
    expect(session.current_step).toBe('select_addons');
    await send('skip_addons');
    expect(addonsSkip).toHaveBeenCalled();
    expect(session.session_data._selected_addons).toEqual([{ id: 'addon-R', name: 'Wash', price: 1000 }]);
    expect(session.current_step).toBe('apply_promo');
  });
});
