/** #1641 F31/F32: the Ace drafts card and the Ace spend totals. */
import { describe, it, expect, vi, beforeEach } from 'vitest';
import { render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import '@testing-library/jest-dom/vitest';

const h = vi.hoisted(() => ({ put: vi.fn(), post: vi.fn() }));
vi.mock('@/lib/adminApi', () => ({ adminApiPut: h.put, adminApiFetch: h.post }));
vi.mock('@/lib/supabase', () => ({ adminDb: { from: vi.fn() }, supabase: {} }));

import { AceDraftsCard } from '@/components/AceDraftsCard';
import { aceTotals } from '@/pages/AceSpend';

const MODEL = 'claude-haiku-4-5-20251001';
const ok = () => Promise.resolve({ ok: true, json: async () => ({}) });

beforeEach(() => { h.put.mockReset().mockImplementation(ok); h.post.mockReset().mockImplementation(ok); });

describe('Ace drafts card', () => {
  it('with no saved setting: everything off, 3/30/100 shown, first save creates the key', async () => {
    const saved = vi.fn();
    render(<AceDraftsCard current={null} exists={false} onSaved={saved} />);
    const card = screen.getByRole('region', { name: 'Ace drafts' });
    expect(within(card).getAllByRole('checkbox').every(c => !(c as HTMLInputElement).checked)).toBe(true);
    await userEvent.click(screen.getByRole('button', { name: 'Save Ace drafts' }));
    await waitFor(() => expect(saved).toHaveBeenCalled());
    expect(h.put).not.toHaveBeenCalled();
    expect(h.post.mock.calls[0][1]).toMatchObject({
      key: 'ace_drafts',
      value: { enabled: false, monthly_limits: { free: 3, growth: 30, business: 100 },
        skills: { custom_flow: { enabled: false, plans: [], countries: [] }, broadcast_message: { enabled: false, plans: [], countries: [] } } },
    });
    expect(h.post.mock.calls[0][1].value).not.toHaveProperty('prices');
  });

  it('edits an existing setting with PUT, keeping countries and prices', async () => {
    const current = {
      enabled: true,
      skills: { custom_flow: { enabled: true, plans: ['growth'], countries: ['NG'] }, broadcast_message: { enabled: false, plans: [], countries: [] } },
      monthly_limits: { free: 5, growth: 50, business: 500 },
      prices: { [MODEL]: { input: 1, output: 5 } },
    };
    render(<AceDraftsCard current={current} exists onSaved={vi.fn()} />);
    await userEvent.click(screen.getByRole('button', { name: 'Save Ace drafts' }));
    await waitFor(() => expect(h.put).toHaveBeenCalled());
    expect(h.put.mock.calls[0][1]).toEqual({ key: 'ace_drafts', value: current });
  });

  it.each(['10001', '-1', '2.5', ''])('refuses a monthly number of "%s" without sending', async (bad) => {
    render(<AceDraftsCard current={null} exists={false} onSaved={vi.fn()} />);
    const starter = screen.getByRole('group', { name: 'Monthly Ace drafts per plan' }).querySelector('input')!;
    await userEvent.clear(starter);
    if (bad) await userEvent.type(starter, bad);
    await userEvent.click(screen.getByRole('button', { name: 'Save Ace drafts' }));
    expect(await screen.findByText('Monthly drafts must be whole numbers from 0 to 10000.')).toBeInTheDocument();
    expect(h.post).not.toHaveBeenCalled();
  });

  it('shows the server refusal', async () => {
    h.post.mockResolvedValue({ ok: false, json: async () => ({ error: 'Invalid Ace drafts setting' }) });
    render(<AceDraftsCard current={null} exists={false} onSaved={vi.fn()} />);
    await userEvent.click(screen.getByRole('button', { name: 'Save Ace drafts' }));
    expect(await screen.findByText('Invalid Ace drafts setting')).toBeInTheDocument();
  });
});

describe('Ace spend totals', () => {
  it('counts tries, successes and failures per skill; pending is neither', () => {
    const rows = [
      { skill: 'custom_flow', model: MODEL, outcome: 'ok', input_tokens: 1_000_000, output_tokens: 0 },
      { skill: 'custom_flow', model: MODEL, outcome: 'unsafe', input_tokens: 0, output_tokens: 1_000_000 },
      { skill: 'custom_flow', model: MODEL, outcome: 'pending', input_tokens: null, output_tokens: null },
      { skill: 'setup_chat', model: MODEL, outcome: 'ok', input_tokens: 10, output_tokens: 10 },
    ];
    const [flow, chat] = aceTotals(rows, { [MODEL]: { input: 2, output: 4 } });
    expect(flow).toEqual({ skill: 'custom_flow', tries: 3, ok: 1, failed: 1, input: 1_000_000, output: 1_000_000, spend: 6 });
    expect(chat.skill).toBe('setup_chat');
  });

  it('spend is unknown (null) when a model has no saved price', () => {
    const [t] = aceTotals([{ skill: 'photo_reader', model: 'other-model', outcome: 'ok', input_tokens: 5, output_tokens: 5 }], {});
    expect(t.spend).toBeNull();
  });
});
