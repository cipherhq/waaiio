// @vitest-environment jsdom
/** Own number S7b: the code box that the connect again, change and leave screens (S7) use. */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { OwnNumberCodeStep } from '@/components/whatsapp/OwnNumberCodeStep';

let calls: Record<string, string>[];
let answer: (body: Record<string, string>) => Promise<Response>;
const onConfirmed = vi.fn();
beforeEach(() => {
  calls = [];
  onConfirmed.mockClear();
  answer = async body => Response.json(body.step === 'send' ? { step_up_id: `su-${calls.length}`, email: 'a***@test.example' } : { confirmed: true });
  vi.stubGlobal('fetch', vi.fn(async (url: string, init: RequestInit) => {
    expect(url).toBe('/api/whatsapp/own-number-code');
    const body = JSON.parse(String(init.body));
    calls.push(body);
    return answer(body);
  }));
  render(<OwnNumberCodeStep businessId="biz" action="leave" targetId="ch" onConfirmed={onConfirmed} />);
});
afterEach(() => { cleanup(); vi.unstubAllGlobals(); });
const press = (name: string) => fireEvent.click(screen.getByRole('button', { name }));
const box = () => screen.getByLabelText('Code from the email') as HTMLInputElement;
const send = async () => { press('Send code'); await screen.findByLabelText('Code from the email'); };

describe('own-number code box', () => {
  it('sends only when asked, shows the masked address, and reports the confirmed id', async () => {
    expect(calls).toEqual([]);
    await send();
    expect(calls).toEqual([{ business_id: 'biz', step: 'send', action: 'leave', target_id: 'ch' }]);
    expect(screen.getByRole('status').textContent).toBe('We sent a code to a***@test.example.');
    fireEvent.change(box(), { target: { value: '12 34-56' } });
    expect(box().value).toBe('123456');
    press('Confirm');
    await waitFor(() => expect(onConfirmed).toHaveBeenCalledWith('su-1'));
    expect(calls[1]).toEqual({ business_id: 'biz', step: 'confirm', step_up_id: 'su-1', code: '123456' });
  });
  it('needs six digits', async () => {
    await send();
    fireEvent.change(box(), { target: { value: '12345' } });
    expect((screen.getByRole('button', { name: 'Confirm' }) as HTMLButtonElement).disabled).toBe(true);
    fireEvent.keyDown(box(), { key: 'Enter' });
    expect(calls).toHaveLength(1);
  });
  it('a wrong code is said, cleared and not confirmed', async () => {
    await send();
    answer = async () => Response.json({ error: 'That code is wrong or has expired. Check it or ask for a new one.' }, { status: 400 });
    fireEvent.change(box(), { target: { value: '111111' } });
    screen.getByRole('button', { name: 'Confirm' }).focus();
    press('Confirm');
    expect((await screen.findByRole('alert')).textContent).toBe('That code is wrong or has expired. Check it or ask for a new one.');
    expect(box().value).toBe('');
    await waitFor(() => expect(document.activeElement).toBe(box()));
    expect(onConfirmed).not.toHaveBeenCalled();
  });
  it('a new code replaces the id', async () => {
    await send();
    const first = answer;
    answer = async body => (body.step === 'send' ? Response.json({ step_up_id: 'su-2', email: 'b***@test.example' }) : first(body));
    press('Send a new code');
    // The new id is stored together with the new address.
    await waitFor(() => expect(screen.getByRole('status').textContent).toBe('We sent a code to b***@test.example.'));
    fireEvent.change(box(), { target: { value: '123456' } });
    press('Confirm');
    await waitFor(() => expect(onConfirmed).toHaveBeenCalledWith('su-2'));
  });
  it.each([
    ['support only', async () => Response.json({ error: 'Please contact Waaiio support to do this.' }, { status: 409 }), 'Please contact Waaiio support to do this.'],
    ['unreadable', async () => new Response('x', { status: 500 }), 'Something went wrong. Please try again.'],
    ['network', async () => { throw new Error('offline'); }, 'Something went wrong. Please try again.'],
  ])('a refused send shows why and no box: %s', async (_n, reply, text) => {
    answer = reply as typeof answer;
    press('Send code');
    expect((await screen.findByRole('alert')).textContent).toBe(text);
    expect(screen.queryByLabelText('Code from the email')).toBeNull();
  });
  it('two presses at once ask once, on both buttons', async () => {
    let free!: () => void;
    const held = answer;
    const hold = () => { const gate = new Promise<void>(f => { free = f; }); answer = async body => { await gate; return held(body); }; };
    hold();
    press('Send code'); press('Send code');
    expect((screen.getByRole('button', { name: 'Send code' }) as HTMLButtonElement).disabled).toBe(true);
    free();
    await screen.findByLabelText('Code from the email');
    expect(calls).toHaveLength(1);
    hold();
    fireEvent.change(box(), { target: { value: '123456' } });
    press('Confirm'); press('Confirm'); press('Send a new code');
    fireEvent.keyDown(box(), { key: 'Enter' });
    free();
    await waitFor(() => expect(onConfirmed).toHaveBeenCalledTimes(1));
    expect(calls).toHaveLength(2);
  });
  it('a failed resend keeps the box and the first id, and says why; the next try clears it', async () => {
    await send();
    const ok = answer;
    answer = async () => Response.json({ error: 'Too many tries. Please wait and try again.' }, { status: 429 });
    press('Send a new code');
    expect((await screen.findByRole('alert')).textContent).toBe('Too many tries. Please wait and try again.');
    expect(screen.getByRole('status').textContent).toBe('We sent a code to a***@test.example.');
    expect(box().getAttribute('aria-invalid')).toBe('true');
    expect(document.getElementById(box().getAttribute('aria-describedby')!)).toBe(screen.getByRole('alert'));
    answer = ok;
    fireEvent.change(box(), { target: { value: '123456' } });
    press('Confirm');
    expect(screen.queryByRole('alert')).toBeNull();
    await waitFor(() => expect(onConfirmed).toHaveBeenCalledWith('su-1'));
  });
  it('a resend empties and repeats the message, and focus goes to the box', async () => {
    const status = screen.getByRole('status');
    expect(status.textContent).toBe('');
    await send();
    await waitFor(() => expect(document.activeElement).toBe(box()));
    screen.getByRole('button', { name: 'Send a new code' }).focus();
    press('Send a new code');
    expect(status.textContent).toBe('');
    await waitFor(() => expect(status.textContent).toBe('We sent a code to a***@test.example.'));
    expect(screen.getByRole('status')).toBe(status);
    await waitFor(() => expect(document.activeElement).toBe(box()));
  });
  it('after the right code nothing can be pressed', async () => {
    await send();
    fireEvent.change(box(), { target: { value: '123456' } });
    fireEvent.keyDown(box(), { key: 'Enter' });
    await waitFor(() => expect(onConfirmed).toHaveBeenCalledTimes(1));
    await waitFor(() => expect(box().disabled).toBe(true));
    for (const b of screen.getAllByRole('button')) expect((b as HTMLButtonElement).disabled).toBe(true);
  });
  it('phone keyboard, one-time code, and no button submits a form around it', async () => {
    await send();
    expect([box().inputMode, box().autocomplete, box().maxLength]).toEqual(['numeric', 'one-time-code', 6]);
    for (const b of screen.getAllByRole('button')) expect(b.getAttribute('type')).toBe('button');
  });
});
