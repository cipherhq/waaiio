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
  });
  it('a wrong code is said, cleared and not confirmed', async () => {
    await send();
    answer = async () => Response.json({ error: 'That code is wrong or has expired. Check it or ask for a new one.' }, { status: 400 });
    fireEvent.change(box(), { target: { value: '111111' } });
    press('Confirm');
    expect((await screen.findByRole('alert')).textContent).toBe('That code is wrong or has expired. Check it or ask for a new one.');
    expect(box().value).toBe('');
    expect(onConfirmed).not.toHaveBeenCalled();
  });
  it('a new code replaces the id', async () => {
    await send();
    press('Send a new code');
    await waitFor(() => expect(calls).toHaveLength(2));
    await waitFor(() => expect((screen.getByRole('button', { name: 'Send a new code' }) as HTMLButtonElement).disabled).toBe(false));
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
});
