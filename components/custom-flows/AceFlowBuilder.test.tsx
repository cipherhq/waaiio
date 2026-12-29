// @vitest-environment jsdom
/**
 * #1641 F12–F13a in the real Custom Flows builder: the "Describe your flow"
 * card shows only when Ace is on for the shop, and Cancel on Ace's plan
 * preview discards it without a single write.
 */
import React from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { FlowBuilder } from './FlowBuilder';
import { WALKTHROUGH_KEY } from './Walkthrough';

const plan = {
  name: 'Youth retreat', menu_text: 'Welcome. What would you like?',
  sections: [{ kind: 'message', label: 'Questions', text: '' }],
};
let aceEnabled = false;
let calls: Array<{ url: string; method: string }>;

beforeEach(() => {
  try { window.localStorage.setItem(WALKTHROUGH_KEY, 'done'); } catch { /* ignore */ }
  calls = [];
  vi.stubGlobal('fetch', vi.fn(async (url: string, options?: RequestInit) => {
    const method = options?.method ?? 'GET';
    calls.push({ url, method });
    const ok = (body: unknown, status = 200) => ({ ok: status < 400, status, json: async () => structuredClone(body) });
    if (url.startsWith('/api/ace/draft?')) return ok(aceEnabled ? { enabled: true, allowance: { used: 0, limit: 30 } } : { enabled: false });
    if (url === '/api/ace/draft' && method === 'POST') return ok({ draft: plan, allowance: { used: 1, limit: 30 } });
    if (url.startsWith('/api/custom-flows/data')) return ok({ tables: [], rows: [] });
    if (method === 'GET') return ok({ flows: [] });
    return ok({});
  }));
});
afterEach(() => { cleanup(); vi.unstubAllGlobals(); try { window.localStorage.clear(); } catch { /* ignore */ } });

describe('Describe your flow card', () => {
  it('is not shown when Ace drafts are off for the shop', async () => {
    aceEnabled = false;
    render(<FlowBuilder businessId="business" />);
    await waitFor(() => expect(calls.some(c => c.url.startsWith('/api/ace/draft?'))).toBe(true));
    await new Promise(resolve => setTimeout(resolve, 0));
    expect(screen.queryByText('Describe your flow')).toBeNull();
    expect(screen.queryByRole('button', { name: /Draft with Ace/ })).toBeNull();
  });

  it('is shown when Ace is on; Cancel on the plan preview makes no write request', async () => {
    aceEnabled = true;
    render(<FlowBuilder businessId="business" />);
    expect(await screen.findByText('Describe your flow')).toBeTruthy();
    expect(screen.getByText('Tell Ace what you want. You see the plan before anything is made.')).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: /Draft with Ace/ }));
    fireEvent.change(screen.getByLabelText('Tell Ace what you want'), { target: { value: 'A retreat menu' } });
    fireEvent.click(screen.getByRole('button', { name: 'Make draft' }));
    expect(await screen.findByRole('heading', { name: "Here's Ace's plan for your flow" })).toBeTruthy();
    const before = calls.length;
    // FlowSetup's existing "Discard unsaved changes?" confirmation.
    const confirm = vi.spyOn(window, 'confirm').mockReturnValue(true);
    fireEvent.click(screen.getByRole('button', { name: 'Cancel' }));
    expect(confirm).toHaveBeenCalledWith('Discard unsaved changes?');
    await waitFor(() => expect(screen.queryByRole('heading', { name: "Here's Ace's plan for your flow" })).toBeNull());
    const writes = calls.slice(before).filter(c => c.method !== 'GET');
    expect(writes).toEqual([]);
    expect(calls.some(c => c.url === '/api/custom-flows/setup')).toBe(false);
  });
});
