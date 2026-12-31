import { afterEach, describe, expect, it, vi } from 'vitest';
import { createMockContext, getStep } from './helpers';
import { FlowExecutor } from '../executor';
import { schedulingFlow } from '../scheduling.flow';
import { tableReservationFlow } from '../table-reservation.flow';

// Table reservations run select_table, then the shared scheduling steps:
// select_date, select_time, then party size (select_quantity). "Back" re-shows
// the earlier step but keeps its saved answer, so that step's skipIf would see a
// valid answer and move forward again. A reply to a step that "back" re-showed
// must be handled by that step, not skipped.
const dateStep = getStep(schedulingFlow, 'select_date');
const timeStep = getStep(schedulingFlow, 'select_time');
const guestsStep = getStep(schedulingFlow, 'select_quantity');
const tableStep = getStep(tableReservationFlow, 'select_table');

function harness(currentStep: string, history: string[], extra: Record<string, unknown> = {}) {
  const ctx = createMockContext();
  ctx.business!.flow_type = 'scheduling';
  const rpc = vi.mocked(ctx.supabase.rpc);
  let version = 1;
  rpc.mockImplementation((async (name: string) => ({
    data: name === 'update_session_cas' ? { success: true, version: ++version } : null, error: null,
  })) as unknown as Parameters<typeof rpc.mockImplementation>[0]);
  const session = { ...ctx.session, current_step: currentStep, conversation_log: [], session_data: {
    active_capability: 'table_reservation', capabilities: ['table_reservation'],
    _is_table_reservation: true, seating_resource_id: 'synthetic-booth', seating_resource_name: 'Booth',
    date: '2099-01-10', time: '19:00', _step_history: history, ...extra,
  } as Record<string, unknown> };
  const executor = new FlowExecutor(ctx.supabase, ctx.sender, ctx.standalone, ctx.intelligence);
  const send = (input: string) => executor.execute(ctx.from, input, session, ctx.business, undefined, 'text');
  return { ctx, session, send };
}

function stubPrompts() {
  for (const step of [dateStep, timeStep, guestsStep, tableStep]) {
    vi.spyOn(step, 'prompt').mockResolvedValue([{ type: 'text', text: `prompt:${step.id}` }]);
  }
}

afterEach(() => { vi.restoreAllMocks(); });

describe('table reservation: "back" twice', () => {
  it('goes from guest count back to the time, then back to the date, never forward to guest count', async () => {
    stubPrompts();
    // The saved date and time are still valid, so the steps' own checks would skip them.
    vi.spyOn(dateStep, 'skipIf').mockResolvedValue(true);
    vi.spyOn(timeStep, 'skipIf').mockResolvedValue(true);
    vi.spyOn(guestsStep, 'skipIf').mockResolvedValue(false);
    const { session, send } = harness('select_quantity',
      ['select_capability', 'select_table', 'select_date', 'select_time', 'select_quantity']);

    await send('back');
    expect(session.current_step).toBe('select_time');

    await send('back');
    expect(session.current_step).toBe('select_date');
    expect(session.current_step).not.toBe('select_quantity');
    expect(session.session_data._step_history).toEqual(['select_capability', 'select_table', 'select_date']);
  });

  it('a date picked after going back is checked by the date step, not skipped with the old date', async () => {
    stubPrompts();
    const dateSkip = vi.spyOn(dateStep, 'skipIf').mockResolvedValue(true);
    vi.spyOn(timeStep, 'skipIf').mockResolvedValue(false);
    const validate = vi.spyOn(dateStep, 'validate').mockResolvedValue({ valid: true, data: { date: '2099-01-12' } });
    const { session, send } = harness('select_time',
      ['select_capability', 'select_table', 'select_date', 'select_time']);

    await send('back');
    expect(session.current_step).toBe('select_date');
    dateSkip.mockClear();

    await send('date_2099-01-12');
    expect(validate).toHaveBeenCalledWith('date_2099-01-12', expect.anything());
    expect(session.session_data.date).toBe('2099-01-12');
  });

  it('after back, back, the same date again shows the time list, not guest count with the old time', async () => {
    stubPrompts();
    vi.spyOn(dateStep, 'skipIf').mockResolvedValue(true);
    vi.spyOn(guestsStep, 'skipIf').mockResolvedValue(false);
    vi.spyOn(dateStep, 'validate').mockResolvedValue({ valid: true, data: { date: '2099-01-10' } });
    const { session, send } = harness('select_quantity',
      ['select_capability', 'select_table', 'select_date', 'select_time', 'select_quantity']);

    await send('back');
    expect(session.session_data.time).toBe('19:00'); // still shown on the time list
    await send('back');
    expect(session.current_step).toBe('select_date');
    expect(session.session_data.time).toBeUndefined();
    expect(session.session_data.date).toBe('2099-01-10');

    // Real select_time.skipIf: no saved time, so the time list is shown.
    await send('date_2099-01-10');
    expect(session.current_step).toBe('select_time');
    expect(timeStep.prompt).toHaveBeenCalled();
  });

  it('a single "back" still works, and "back" on the first step says it is the beginning', async () => {
    stubPrompts();
    vi.spyOn(timeStep, 'skipIf').mockResolvedValue(false);
    vi.spyOn(tableStep, 'skipIf').mockResolvedValue(false);
    const one = harness('select_time', ['select_table', 'select_date', 'select_time']);
    await one.send('back');
    expect(one.session.current_step).toBe('select_date');

    const first = harness('select_table', ['select_table']);
    await first.send('back');
    expect(first.session.current_step).toBe('select_table');
    expect(first.ctx.sender.sendText).toHaveBeenCalled();
  });

  it('steps that were not re-shown by "back" still skip as before', async () => {
    stubPrompts();
    const timeSkip = vi.spyOn(timeStep, 'skipIf').mockResolvedValue(true);
    const next = vi.spyOn(timeStep, 'next').mockResolvedValue(null);
    const { send } = harness('select_time', ['select_table', 'select_date', 'select_time']);
    await send('19:00');
    expect(timeSkip).toHaveBeenCalled();
    expect(next).toHaveBeenCalled();
  });
});
