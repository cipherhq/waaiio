// @vitest-environment jsdom
/** #1641 F1–F9: the shared "Draft with Ace" panel, rendered. */
import React from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { DraftWithAce } from './DraftWithAce';

const fetchMock = vi.fn();
const json = (status: number, body: unknown) => Promise.resolve({ ok: status < 400, status, json: async () => body });

beforeEach(() => {
  fetchMock.mockReset();
  vi.stubGlobal('fetch', fetchMock);
});
afterEach(() => { cleanup(); vi.unstubAllGlobals(); });

function setup(onDraft = vi.fn(), frame?: (c: React.ReactNode) => React.ReactNode) {
  render(<DraftWithAce businessId="biz-1" skill="broadcast_message" kind="promo" buttonLabel="Ace, write it for me"
    example="20% off all braids this Saturday only" onDraft={onDraft} frame={frame} />);
  return onDraft;
}

describe('DraftWithAce', () => {
  it('shows nothing (not even its frame) when Ace is off for the shop', async () => {
    fetchMock.mockReturnValueOnce(json(200, { enabled: false }));
    setup(vi.fn(), c => <div data-testid="card">Describe your flow{c}</div>);
    await waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(1));
    expect(screen.queryByTestId('card')).toBeNull();
    expect(screen.queryByRole('button')).toBeNull();
  });

  it('drafts: approved words, the allowance line, and the draft handed back', async () => {
    fetchMock.mockReturnValueOnce(json(200, { enabled: true, allowance: { used: 1, limit: 3 } }));
    const onDraft = setup();
    fireEvent.click(await screen.findByRole('button', { name: /Ace, write it for me/ }));
    expect(screen.getByLabelText('Tell Ace what you want')).toBeTruthy();
    expect(screen.getByPlaceholderText('20% off all braids this Saturday only')).toBeTruthy();
    expect(screen.getByText('2 of 3 Ace drafts left this month')).toBeTruthy();
    const make = screen.getByRole('button', { name: 'Make draft' }) as HTMLButtonElement;
    expect(make.disabled).toBe(true);
    fireEvent.change(screen.getByLabelText('Tell Ace what you want'), { target: { value: '20% off braids Saturday' } });
    let resolve!: (v: unknown) => void;
    fetchMock.mockReturnValueOnce(new Promise(r => { resolve = r; }));
    fireEvent.click(make);
    expect(await screen.findByText('Ace is drafting…')).toBeTruthy();
    resolve({ ok: true, status: 200, json: async () => ({ draft: { message: 'Saturday: 20% off braids.' }, allowance: { used: 2, limit: 3 } }) });
    await waitFor(() => expect(onDraft).toHaveBeenCalledWith({ message: 'Saturday: 20% off braids.' }));
    const sent = JSON.parse(fetchMock.mock.calls[1][1].body);
    expect(sent).toEqual({ business_id: 'biz-1', skill: 'broadcast_message', text: '20% off braids Saturday', kind: 'promo' });
  });

  it('at the limit: approved message and an Upgrade link to billing', async () => {
    fetchMock.mockReturnValueOnce(json(200, { enabled: true, allowance: { used: 3, limit: 3 } }));
    setup();
    fireEvent.click(await screen.findByRole('button', { name: /Ace, write it for me/ }));
    fireEvent.change(screen.getByLabelText('Tell Ace what you want'), { target: { value: 'sale' } });
    fetchMock.mockReturnValueOnce(json(403, { error: 'limit' }));
    fireEvent.click(screen.getByRole('button', { name: 'Make draft' }));
    expect(await screen.findByRole('alert')).toHaveProperty('textContent', "You've used this month's Ace drafts. They come back on the 1st, or upgrade for more.");
    expect(screen.getByRole('link', { name: 'Upgrade' }).getAttribute('href')).toBe('/dashboard/billing');
  });

  it('a failed draft shows the approved message and offers Start again', async () => {
    fetchMock.mockReturnValueOnce(json(200, { enabled: true, allowance: { used: 0, limit: 3 } }));
    setup();
    fireEvent.click(await screen.findByRole('button', { name: /Ace, write it for me/ }));
    fireEvent.change(screen.getByLabelText('Tell Ace what you want'), { target: { value: 'sale' } });
    fetchMock.mockReturnValueOnce(json(422, { error: 'draft_failed' }));
    fireEvent.click(screen.getByRole('button', { name: 'Make draft' }));
    expect((await screen.findByRole('alert')).textContent).toBe("Ace couldn't make a draft this time. Try saying it another way, or fill the form yourself.");
    expect(screen.getByRole('button', { name: 'Start again' })).toBeTruthy();
  });

  it('switched off between load and draft: the panel goes away', async () => {
    fetchMock.mockReturnValueOnce(json(200, { enabled: true, allowance: { used: 0, limit: 3 } }));
    setup();
    fireEvent.click(await screen.findByRole('button', { name: /Ace, write it for me/ }));
    fireEvent.change(screen.getByLabelText('Tell Ace what you want'), { target: { value: 'sale' } });
    fetchMock.mockReturnValueOnce(json(403, { error: 'ace_off' }));
    fireEvent.click(screen.getByRole('button', { name: 'Make draft' }));
    await waitFor(() => expect(screen.queryByLabelText('Tell Ace what you want')).toBeNull());
  });
});
