// @vitest-environment jsdom
/**
 * Own number S7a, rendered: the Leave screen (W1–W9, Owner-approved 2026-12-08). Leave → what changes → the emailed
 * code → done, with the server's answers stood in by fetch. The routes themselves run on real PostgreSQL in
 * own-number-s7-app-db.test.ts.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { OwnNumberLeave } from '@/components/whatsapp/OwnNumberLeave';
import { LEAVE_WORDS } from '@/lib/own-number-setup-words';

type Answer = { status?: number; body: unknown };
let summary: Answer;
let leave: Answer;
let posts: Record<string, unknown>[];

beforeEach(() => {
  posts = [];
  summary = { body: { channel_id: 'ch-1', number: '+2348012345678', recipients: 0, shared_available: true } };
  leave = { body: { ok: true, transfers: 0, recipients: 0 } };
  vi.stubGlobal('fetch', vi.fn(async (url: string, init?: RequestInit) => {
    const answer = (a: Answer) => new Response(JSON.stringify(a.body), { status: a.status ?? 200 });
    if (url.startsWith('/api/whatsapp/own-number-leave?')) return answer(summary);
    const body = JSON.parse(String(init?.body ?? '{}'));
    posts.push({ url, ...body });
    if (url === '/api/whatsapp/own-number-code') {
      return answer({ body: body.step === 'send' ? { step_up_id: 'su-1', email: 'o***@test.example' } : { confirmed: true } });
    }
    return answer(leave);
  }));
});
afterEach(() => { cleanup(); vi.unstubAllGlobals(); });

async function toCode() {
  render(<OwnNumberLeave businessId="biz-1" />);
  fireEvent.click(screen.getByRole('button', { name: 'Leave' }));
  await screen.findByRole('heading', { name: LEAVE_WORDS.title });
}
async function enterCode() {
  fireEvent.click(screen.getByRole('button', { name: LEAVE_WORDS.confirm }));
  fireEvent.click(await screen.findByRole('button', { name: 'Send code' }));
  fireEvent.change(await screen.findByLabelText('Code from the email'), { target: { value: '123456' } });
  fireEvent.click(screen.getByRole('button', { name: 'Confirm' }));
}

describe('Leave screen', () => {
  it('shows the approved words with the number, then leaves with the code and says it is done', async () => {
    await toCode();
    expect(screen.getByText(LEAVE_WORDS.what('+2348012345678'))).toBeTruthy();
    expect(screen.getByText(LEAVE_WORDS.meta('+2348012345678'))).toBeTruthy();
    expect(screen.queryByText(/people in your broadcast/)).toBeNull();
    await enterCode();
    await screen.findByText(LEAVE_WORDS.done);
    expect(posts.at(-1)).toEqual({ url: '/api/whatsapp/own-number-leave', business_id: 'biz-1', channel_id: 'ch-1', step_up_id: 'su-1' });
    expect(posts.find(p => p.step === 'send')).toMatchObject({ action: 'leave', target_id: 'ch-1' });
    expect(screen.queryByText(/bank transfers/)).toBeNull();
  });
  it('says how many broadcast recipients will not be messaged, and how many transfers are not confirmed', async () => {
    summary = { body: { channel_id: 'ch-1', number: '+2348012345678', recipients: 12, shared_available: true } };
    leave = { body: { ok: true, transfers: 2, recipients: 12 } };
    await toCode();
    expect(screen.getByText('12 people in your broadcast won’t be messaged.')).toBeTruthy();
    await enterCode();
    await screen.findByText('2 bank transfers aren’t confirmed. Check your bank. You have 7 days to confirm or reject them in Waaiio.');
  });
  it('no shared number: W9 and no way to continue', async () => {
    summary = { body: { channel_id: 'ch-1', number: '+2348012345678', recipients: 0, shared_available: false } };
    await toCode();
    expect(screen.getByRole('alert').textContent).toBe(LEAVE_WORDS.noShared);
    expect(screen.queryByRole('button', { name: LEAVE_WORDS.confirm })).toBeNull();
  });
  it('a refused leave shows the server text and asks for a new code', async () => {
    leave = { status: 400, body: { code: 'step_up_invalid', error: 'That code is wrong or has expired. Check it or ask for a new one.' } };
    await toCode();
    await enterCode();
    await waitFor(() => expect(screen.getByRole('alert').textContent).toBe('That code is wrong or has expired. Check it or ask for a new one.'));
    expect(screen.getByRole('button', { name: 'Send code' })).toBeTruthy();
    expect(screen.queryByText(LEAVE_WORDS.done)).toBeNull();
  });
});
