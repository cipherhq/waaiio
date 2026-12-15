// @vitest-environment jsdom
/**
 * Owner decision 2026-12-14: the rule builder must not let a merchant pick
 * "Update Status" for Payment Failed, Order/Booking Cancelled, No-Show or Order
 * Delivered. The runtime side (the engine skips it) is in rules-engine-actions.test.ts.
 */
import { afterEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';

const h = vi.hoisted(() => ({ rules: [] as Array<Record<string, unknown>>, writes: [] as string[] }));
vi.mock('@/components/dashboard/DashboardProvider', () => ({ useBusiness: () => ({ id: 'biz-1' }) }));
vi.mock('@/lib/supabase/client', () => ({
  createClient: () => ({
    from: () => {
      const chain: Record<string, unknown> = {
        select: () => chain, eq: () => chain,
        order: async () => ({ data: h.rules, error: null }),
        insert: async () => { h.writes.push('insert'); return { error: null }; },
        update: () => { h.writes.push('update'); return chain; },
      };
      return chain;
    },
  }),
}));

import RulesPage from '@/app/dashboard/rules/page';
import { UPDATE_STATUS_BLOCKED_TRIGGERS } from '@/lib/bot/automation/rule-action-policy';

afterEach(() => { cleanup(); h.rules = []; h.writes = []; });

const selects = () => screen.getAllByRole('combobox') as HTMLSelectElement[];
const triggerSelect = () => selects().find(s => [...s.options].some(o => o.value === 'payment_failed'))!;
const actionSelect = () => selects().find(s => [...s.options].some(o => o.value === 'update_status'))!;
const updateStatusOption = () => [...actionSelect().options].find(o => o.value === 'update_status')!;

async function openNewRule() {
  render(<RulesPage />);
  const add = await screen.findAllByText('+ New Rule');
  fireEvent.click(add[0]);
}

describe('rule builder: Update Status on blocked triggers', () => {
  it.each(UPDATE_STATUS_BLOCKED_TRIGGERS)('greys out Update Status with a reason for %s', async (trigger) => {
    await openNewRule();
    fireEvent.change(triggerSelect(), { target: { value: trigger } });
    expect(updateStatusOption().disabled).toBe(true);
    expect(updateStatusOption().textContent).toContain('not available for this trigger');
    expect(screen.getByText(/the status was just set by the event itself/)).toBeTruthy();
  });

  it('keeps Update Status available on other triggers', async () => {
    await openNewRule();
    fireEvent.change(triggerSelect(), { target: { value: 'booking_created' } });
    expect(updateStatusOption().disabled).toBe(false);
    expect(screen.queryByText(/the status was just set by the event itself/)).toBeNull();
  });

  it('switching to a blocked trigger drops an Update Status action', async () => {
    await openNewRule();
    fireEvent.change(triggerSelect(), { target: { value: 'booking_created' } });
    fireEvent.change(actionSelect(), { target: { value: 'update_status' } });
    expect(actionSelect().value).toBe('update_status');
    fireEvent.change(triggerSelect(), { target: { value: 'order_delivered' } });
    expect(actionSelect().value).toBe('send_message');
  });

  it('an existing blocked rule cannot be saved until another action is chosen', async () => {
    h.rules = [{
      id: 'r1', business_id: 'biz-1', name: 'Old rule', trigger_event: 'booking_no_show', conditions: [],
      action_type: 'update_status', action_payload: { status: 'confirmed' }, is_active: true, priority: 1, created_at: '2026-12-01',
    }];
    render(<RulesPage />);
    fireEvent.click(await screen.findByText('Old rule'));
    const save = await screen.findByText('Save Changes');
    expect((save as HTMLButtonElement).disabled).toBe(true);
    expect(screen.getByText(/Choose another action to save this rule/)).toBeTruthy();
    fireEvent.click(save);
    await waitFor(() => expect(h.writes).toEqual([]));
  });
});
