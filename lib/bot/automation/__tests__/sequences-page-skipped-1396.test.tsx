// @vitest-environment jsdom
/**
 * #1396 AT18: the Sequences page shows skipped steps and the STOP reason, in the Owner-approved words,
 * as plain text. Renders the real page with the enrollments the cron writes.
 */
import { afterEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen, within } from '@testing-library/react';

type Row = Record<string, unknown>;
const h = vi.hoisted(() => ({ enrollments: [] as Row[] }));
vi.mock('@/components/dashboard/DashboardProvider', () => ({ useBusiness: () => ({ id: 'biz-1', country_code: 'NG' }) }));
vi.mock('@/components/dashboard/PageHelp', () => ({ PageHelp: () => null }));
vi.mock('@/lib/supabase/client', () => ({
  createClient: () => ({
    from: (table: string) => {
      const data = table === 'bot_sequences'
        ? [{ id: 'seq-1', business_id: 'biz-1', name: 'Welcome series', trigger_event: 'after_order', is_active: true, created_at: '2026-12-01T00:00:00Z' }]
        : table === 'bot_sequence_enrollments' ? h.enrollments : [];
      const chain: Row = {};
      for (const m of ['select', 'eq', 'in', 'order', 'limit']) chain[m] = () => chain;
      chain.then = (ok: (v: unknown) => unknown) => Promise.resolve({ data, error: null }).then(ok);
      return chain;
    },
  }),
}));

import SequencesPage from '@/app/dashboard/sequences/page';
import { SKIPPED_EXPLANATION } from '@/lib/bot/automation/sequence-display';

afterEach(() => { cleanup(); h.enrollments = []; });

function enrollment(id: string, phone: string, status: string, context: Row): Row {
  return { id, sequence_id: 'seq-1', business_id: 'biz-1', customer_phone: phone, current_step: 1, status,
    next_send_at: '2026-12-15T10:00:00Z', created_at: '2026-12-14T10:00:00Z', context };
}

async function openEnrollments() {
  render(<SequencesPage />);
  fireEvent.click(await screen.findByText('Edit'));
  fireEvent.click(await screen.findByRole('button', { name: 'Enrollments' }));
  await screen.findByText('Skipped');
}
const rowOf = (phone: string) => screen.getByText(phone).closest('tr') as HTMLElement;

describe('Sequences page: Skipped column and STOP badge (AT18)', () => {
  it('shows "{n} skipped", the explanation line, and "Stopped — replied STOP"; other rows keep their words', async () => {
    h.enrollments = [
      enrollment('e1', '2348011110001', 'active', { _skipped_steps: [
        { step: 0, at: '2026-12-14T10:00:00Z', reason: 'outside_service_window' },
        { step: 1, at: '2026-12-14T11:00:00Z', reason: 'possibly_sent' }] }),
      enrollment('e2', '2348011110002', 'cancelled', { _cancel_reason: 'opted_out' }),
      enrollment('e3', '2348011110003', 'cancelled', { _cancel_reason: 'duplicate' }),
      enrollment('e4', '2348011110004', 'completed', {}),
    ];
    await openEnrollments();
    expect(screen.getByText(SKIPPED_EXPLANATION)).toBeTruthy();
    expect(SKIPPED_EXPLANATION).toBe("Some messages were skipped because the customer hadn't messaged you in the last 24 hours. WhatsApp only lets these free messages reach a customer within 24 hours of their last message to you.");
    expect(screen.getByRole('columnheader', { name: 'Skipped' })).toBeTruthy();
    expect(within(rowOf('2348011110001')).getByText('2 skipped')).toBeTruthy();
    expect(within(rowOf('2348011110002')).getByText('Stopped — replied STOP')).toBeTruthy();
    expect(within(rowOf('2348011110002')).getByText('—')).toBeTruthy();
    expect(within(rowOf('2348011110003')).getByText('cancelled')).toBeTruthy();
    expect(within(rowOf('2348011110003')).queryByText('Stopped — replied STOP')).toBeNull();
    expect(within(rowOf('2348011110004')).getByText('completed')).toBeTruthy();
  });

  it('with nothing skipped: every cell shows "—" and the explanation line is hidden', async () => {
    h.enrollments = [enrollment('e1', '2348011110001', 'active', {}), enrollment('e2', '2348011110002', 'active', { _skipped_steps: [] })];
    await openEnrollments();
    expect(screen.queryByText(SKIPPED_EXPLANATION)).toBeNull();
    expect(within(rowOf('2348011110001')).getByText('—')).toBeTruthy();
    expect(within(rowOf('2348011110002')).getByText('—')).toBeTruthy();
  });

  it('renders stored text as text, never as markup', async () => {
    h.enrollments = [enrollment('e1', '<img src=x onerror=alert(1)>', 'cancelled', { _cancel_reason: '<b>x</b>' })];
    await openEnrollments();
    expect(screen.getByText('<img src=x onerror=alert(1)>')).toBeTruthy();
    expect(document.querySelector('img[src="x"]')).toBeNull();
    expect(within(rowOf('<img src=x onerror=alert(1)>')).getByText('cancelled')).toBeTruthy();
  });
});
