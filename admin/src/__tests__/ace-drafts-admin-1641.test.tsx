/** #1641 F31/F32: the Ace drafts card and the Ace spend totals. */
import { describe, it, expect, vi, beforeEach } from 'vitest';
import { render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import '@testing-library/jest-dom/vitest';

const h = vi.hoisted(() => ({ put: vi.fn(), post: vi.fn(), logRows: [] as unknown[], selects: [] as string[] }));
vi.mock('@/lib/adminApi', () => ({ adminApiPut: h.put, adminApiFetch: h.post }));
vi.mock('@/lib/supabase', () => ({
  supabase: {},
  adminDb: {
    from: (table: string) => {
      const q: Record<string, unknown> = {};
      q.select = (cols: string) => { h.selects.push(`${table}:${cols}`); return q; };
      q.eq = () => q;
      q.order = () => q;
      q.range = async () => ({ data: table === 'ace_draft_log' ? h.logRows : [], error: null });
      q.maybeSingle = async () => ({ data: { value: { prices: { 'claude-haiku-4-5-20251001': { input: 1, output: 5 } } } }, error: null });
      return q;
    },
  },
}));

import { AceDraftsCard } from '@/components/AceDraftsCard';
import AceSpend, { aceCountries, aceTotals } from '@/pages/AceSpend';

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
    // Averages are over the tries that recorded tokens (the pending one did not).
    expect(flow).toEqual({ skill: 'custom_flow', tries: 3, ok: 1, failed: 1, input: 1_000_000, output: 1_000_000, avgInput: 500_000, avgOutput: 500_000, spend: 6 });
    expect(chat.skill).toBe('setup_chat');
  });

  it('filters by the shop country and lists the countries present', () => {
    const rows = [
      { skill: 'custom_flow', model: MODEL, outcome: 'ok', input_tokens: 100, output_tokens: 10, country_code: 'NG' },
      { skill: 'custom_flow', model: MODEL, outcome: 'ok', input_tokens: 300, output_tokens: 30, country_code: 'GH' },
      { skill: 'custom_flow', model: MODEL, outcome: 'invalid', input_tokens: 200, output_tokens: 20, country_code: 'NG' },
    ];
    expect(aceCountries(rows)).toEqual(['GH', 'NG']);
    expect(aceTotals(rows, {}, 'NG')[0]).toMatchObject({ tries: 2, ok: 1, failed: 1, avgInput: 150, avgOutput: 15 });
    expect(aceTotals(rows, {}, 'GH')[0]).toMatchObject({ tries: 1, avgInput: 300 });
    expect(aceTotals(rows, {})[0]).toMatchObject({ tries: 3, avgInput: 200 });
  });

  it('spend is unknown (null) when a model has no saved price', () => {
    const [t] = aceTotals([{ skill: 'photo_reader', model: 'other-model', outcome: 'ok', input_tokens: 5, output_tokens: 5 }], {});
    expect(t.spend).toBeNull();
  });
});

describe('Ace spend page', () => {
  it('joins each row to its shop country, shows averages, and the country filter narrows the table', async () => {
    h.selects = [];
    h.logRows = [
      { skill: 'broadcast_message', model: MODEL, outcome: 'ok', input_tokens: 400, output_tokens: 40, businesses: { country_code: 'NG' } },
      { skill: 'broadcast_message', model: MODEL, outcome: 'ok', input_tokens: 800, output_tokens: 80, businesses: [{ country_code: 'GH' }] },
    ];
    render(<AceSpend />);
    expect(await screen.findByRole('cell', { name: 'Broadcast message' })).toBeInTheDocument();
    expect(h.selects).toContain('ace_draft_log:skill, model, outcome, input_tokens, output_tokens, businesses(country_code)');
    const row = () => screen.getByRole('cell', { name: 'Broadcast message' }).closest('tr')!;
    expect(within(row()).getAllByRole('cell').map(c => c.textContent)).toEqual(['Broadcast message', '2', '2', '0', '600', '60', '1,200', '120', '0.0018']);
    await userEvent.selectOptions(screen.getByRole('combobox', { name: 'Country' }), 'GH');
    expect(within(row()).getAllByRole('cell').map(c => c.textContent)).toEqual(['Broadcast message', '1', '1', '0', '800', '80', '800', '80', '0.0012']);
    expect(screen.queryByText(/merchant/i)).toBeNull();
  });
});
