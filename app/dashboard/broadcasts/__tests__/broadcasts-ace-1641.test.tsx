// @vitest-environment jsdom
/**
 * #1641 F20–F22, F6: ready-made messages and Ace on the real Broadcasts page.
 * Send stays disabled while a [blank] is unfilled; the warning is announced and
 * tied to the Send button; a kind with no messages for the shop has no toggle.
 */
import React from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';

const state = vi.hoisted(() => ({
  business: { id: 'biz-ace', name: 'Bolu Braids', category: 'salon', subscription_tier: 'growth', country_code: 'NG', capabilities: ['broadcast'] } as Record<string, unknown>,
  aceEnabled: false,
}));

vi.mock('@/components/dashboard/DashboardProvider', () => ({ useBusiness: () => state.business, useRequireCapability: () => true }));
vi.mock('@/components/dashboard/PageHelp', () => ({ PageHelp: () => null }));
vi.mock('next/navigation', () => ({ useSearchParams: () => new URLSearchParams() }));
vi.mock('next/link', () => ({ default: ({ children, href }: { children: React.ReactNode; href: string }) => <a href={href}>{children}</a> }));
vi.mock('@/lib/supabase/client', () => ({
  createClient: () => ({
    from: () => {
      const q: Record<string, unknown> = {};
      for (const k of ['select', 'eq', 'order', 'limit', 'in', 'gte', 'lte', 'contains']) q[k] = () => q;
      q.then = (resolve: (v: unknown) => unknown) => Promise.resolve({ data: [], error: null }).then(resolve);
      return q;
    },
  }),
}));

import BroadcastsPage from '../page';

const json = (status: number, body: unknown) => new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } });
let fetchMock: ReturnType<typeof vi.fn<typeof fetch>>;

beforeEach(() => {
  state.business = { ...state.business, category: 'salon' };
  state.aceEnabled = false;
  fetchMock = vi.fn<typeof fetch>(async (input, init) => {
    const url = String(input);
    if (url.startsWith('/api/broadcasts/usage')) return json(200, { broadcast_count: 0, recipient_count: 0, limits: { maxBroadcasts: 100, maxRecipients: 1000 }, tier: 'growth' });
    if (url.startsWith('/api/broadcasts/recipients')) return json(200, { recipients: [{ phone: '+2348031111111', name: 'Ada', tags: [], total_spent: 0, last_seen_at: null }], truncated: false });
    if (url.startsWith('/api/broadcasts/schedule')) return json(200, { broadcasts: [] });
    if (url.startsWith('/api/ace/draft?')) return json(200, state.aceEnabled ? { enabled: true, allowance: { used: 0, limit: 3 } } : { enabled: false });
    if (url === '/api/ace/draft' && init?.method === 'POST') return json(200, { draft: { message: 'This Saturday: 20% off braids.' }, allowance: { used: 1, limit: 3 } });
    return json(404, {});
  });
  global.fetch = fetchMock;
});
afterEach(() => { cleanup(); vi.restoreAllMocks(); });

const sendButton = () => screen.getByText(/Send to 1 contact/).closest('button') as HTMLButtonElement;
const messageBox = () => screen.getByPlaceholderText(/Type your broadcast message here/) as HTMLTextAreaElement;

describe('Broadcasts: ready-made messages and blanks', () => {
  it('a ready-made message with blanks keeps Send disabled until every blank is filled', async () => {
    render(<BroadcastsPage />);
    await waitFor(() => screen.getByText(/Sending to 1 recipient/));
    fireEvent.click(screen.getByText('Promotion'));
    fireEvent.click(screen.getByRole('button', { name: 'Ready-made messages' }));
    fireEvent.click(screen.getByRole('button', { name: 'Good news: [offer] on [item], until [date].' }));
    expect(messageBox().value).toBe('Good news: [offer] on [item], until [date].');
    const note = screen.getByText('Fill in the parts in [brackets] before sending.');
    expect(note.getAttribute('aria-live')).toBe('polite');
    expect(sendButton().disabled).toBe(true);
    expect(sendButton().getAttribute('aria-describedby')).toBe(note.id);
    fireEvent.change(messageBox(), { target: { value: 'Good news: 10% off rice, until Friday.' } });
    expect(screen.queryByText('Fill in the parts in [brackets] before sending.')).toBeNull();
    expect(sendButton().disabled).toBe(false);
    expect(sendButton().getAttribute('aria-describedby')).toBeNull();
  });

  it('a shop that does not sell sees no ready-made toggle for Promotion, but does for Update', async () => {
    state.business = { ...state.business, category: 'church' };
    render(<BroadcastsPage />);
    await waitFor(() => screen.getByText(/Sending to 1 recipient/));
    fireEvent.click(screen.getByText('Promotion'));
    expect(screen.queryByRole('button', { name: 'Ready-made messages' })).toBeNull();
    fireEvent.click(screen.getByText('Update'));
    expect(screen.getByRole('button', { name: 'Ready-made messages' })).toBeTruthy();
  });

  it('Ace fills the message with the note; Start again clears it without a new request', async () => {
    state.aceEnabled = true;
    render(<BroadcastsPage />);
    await waitFor(() => screen.getByText(/Sending to 1 recipient/));
    fireEvent.click(screen.getByText('Promotion'));
    fireEvent.click(await screen.findByRole('button', { name: /Ace, write it for me/ }));
    fireEvent.change(screen.getByLabelText('Tell Ace what you want'), { target: { value: '20% off braids Saturday' } });
    fireEvent.click(screen.getByRole('button', { name: 'Make draft' }));
    await waitFor(() => expect(messageBox().value).toBe('This Saturday: 20% off braids.'));
    expect(screen.getByText('Suggested by Ace — check before saving')).toBeTruthy();
    const posts = () => fetchMock.mock.calls.filter(([u, i]) => u === '/api/ace/draft' && i?.method === 'POST').length;
    expect(posts()).toBe(1);
    fireEvent.click(screen.getByRole('button', { name: 'Start again' }));
    expect(messageBox().value).toBe('');
    expect(screen.queryByText('Suggested by Ace — check before saving')).toBeNull();
    expect(posts()).toBe(1);
  });
});
