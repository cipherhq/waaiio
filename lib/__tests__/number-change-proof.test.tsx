// @vitest-environment jsdom
/** Own number S8: the waiting screen of a change of number, and what counts as a message from a customer. */
import { act } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { NumberChangeProof } from '@/components/whatsapp/NumberChangeProof';
import { recordInboundReceipt } from '@/lib/channels/inbound-receipts';

const props = { onReady: vi.fn(), onGone: vi.fn(), onStartAgain: vi.fn(), onCancel: vi.fn(async () => true) };
let answer: () => Promise<Response>;
let asked: unknown[];
const state = (s: string, over: object = {}) => async () => Response.json({ state: s, attemptId: 'att', number: '2348012345678', endsAt: '2026-12-02T10:00:00Z', returning: false, ...over });
const none = (connected: string | null) => async () => Response.json({ state: 'none', connected });
const tick = (ms = 0) => act(async () => { await vi.advanceTimersByTimeAsync(ms); });
const open = async () => { render(<NumberChangeProof businessId="biz" {...props} />); await tick(); };
const text = () => screen.getByRole('status').textContent;
const button = (name: string) => screen.queryByRole('button', { name });

beforeEach(() => {
  vi.useFakeTimers();
  asked = [];
  Object.values(props).forEach(f => f.mockClear());
  props.onCancel.mockImplementation(async () => true);
  answer = state('waiting');
  vi.stubGlobal('fetch', vi.fn(async (url: string, init: RequestInit) => { asked.push([url, JSON.parse(String(init.body))]); return answer(); }));
});
afterEach(() => { cleanup(); vi.unstubAllGlobals(); vi.useRealTimers(); });

describe('waiting for the message', () => {
  it('says what to do, that nobody is answered, and until when', async () => {
    await open();
    expect(asked).toEqual([['/api/whatsapp/number-change', { business_id: 'biz' }]]);
    expect(text()).toContain('Message +2348012345678 from another phone.');
    expect(text()).toContain('The person who sent it won’t get a reply.');
    expect(text()).toContain(`You have until ${new Date('2026-12-02T10:00:00Z').toLocaleString()}.`);
    expect(props.onReady).not.toHaveBeenCalled();
  });
  it.each([['the server says so', true], ['the server does not say', undefined]])('going back to a number the shop left (%s): no promise that nobody is answered', async (_n, returning) => {
    answer = state('waiting', { returning });
    await open();
    expect(text()).toContain('Message +2348012345678 from another phone.');
    expect(text()).not.toContain('reply');
  });
  it('looks again every 10 seconds, and goes on once when the message arrived', async () => {
    await open();
    await tick(20_000);
    expect(asked).toHaveLength(3);
    answer = state('ready');
    await tick(10_000);
    expect(props.onReady.mock.calls).toEqual([['att']]);
    expect(text()).toBe('We got the message on +2348012345678.');
    await tick(60_000);
    expect(asked).toHaveLength(4);
  });
  it('preparing, then waiting', async () => {
    answer = state('preparing');
    await open();
    expect(text()).toBe('Getting the new number ready.');
    answer = state('waiting');
    await tick(10_000);
    expect(text()).toContain('Message +2348012345678');
  });
  it('opened again after the message: goes straight on', async () => {
    answer = state('ready');
    await open();
    expect(props.onReady).toHaveBeenCalledWith('att');
  });
  it('stops when the page is left', async () => {
    await open();
    cleanup();
    await tick(60_000);
    expect(asked).toHaveLength(1);
  });
});

describe('it ended', () => {
  it.each([['said by the server', state('ended')], ['gone', none('2340000000000')], ['gone, no number', none(null)]])('%s: says so and offers a new start', async (_n, next) => {
    await open();
    answer = next;
    await tick(10_000);
    expect(text()).toBe('This change ended before it was finished.');
    expect(button('Cancel the change')).toBeNull();
    fireEvent.click(button('Start again')!);
    expect(props.onStartAgain).toHaveBeenCalledOnce();
    await tick(60_000);
    expect(asked).toHaveLength(2);
  });
  it('the change was made and its answer lost: connected', async () => {
    await open();
    answer = none('2348012345678');
    await tick(10_000);
    expect(text()).toBe('+2348012345678 is connected.');
    expect(button('Start again')).toBeNull();
    expect(props.onGone).not.toHaveBeenCalled();
  });
  it('opened with nothing waiting: tells the page, says nothing', async () => {
    answer = none('2348012345678');
    await open();
    expect(props.onGone).toHaveBeenCalledOnce();
    expect(text()).toBe('');
    expect(button('Start again')).toBeNull();
  });
});

describe('cancel', () => {
  it('done by the server: says so, stops looking', async () => {
    await open();
    fireEvent.click(button('Cancel the change')!);
    await tick();
    expect(text()).toBe('You cancelled the change. Your number stays the same.');
    await tick(60_000);
    expect(asked).toHaveLength(1);
    fireEvent.click(button('Start again')!);
    expect(props.onStartAgain).toHaveBeenCalledOnce();
  });
  it.each([['refused', async () => false], ['broken', async () => { throw new Error('offline'); }]])('%s: not shown as cancelled', async (_n, cancel) => {
    props.onCancel.mockImplementation(cancel);
    await open();
    fireEvent.click(button('Cancel the change')!);
    await tick();
    expect(screen.getByRole('alert').textContent).toBe('Something went wrong. Please try again.');
    expect(text()).toContain('Message +2348012345678');
  });
});

describe('errors', () => {
  it.each([
    ['said by the server', async () => Response.json({ error: 'Only the shop owner can do this.' }, { status: 403 }), 'Only the shop owner can do this.'],
    ['unreadable', async () => new Response('x', { status: 500 }), 'Something went wrong. Please try again.'],
    ['offline', async () => { throw new Error('offline'); }, 'Something went wrong. Please try again.'],
  ])('%s: shown, what was there stays, and it looks again', async (_n, broken, said) => {
    await open();
    answer = broken as typeof answer;
    await tick(10_000);
    expect(screen.getByRole('alert').textContent).toBe(said);
    expect(text()).toContain('Message +2348012345678');
    answer = state('ready');
    await tick(10_000);
    expect(screen.queryByRole('alert')).toBeNull();
    expect(props.onReady).toHaveBeenCalledWith('att');
  });
});

describe('inbound receipts keep their rule', () => {
  const now = () => Math.floor(Date.now() / 1000);
  const rows = async (message: object) => {
    const insert = vi.fn(async () => ({ error: null }));
    await recordInboundReceipt({ from: () => ({ insert }) } as never, { id: 'ch', phone_number: '+234 800 000 0000' }, message);
    return insert.mock.calls.map(c => (c as unknown[])[0]);
  };
  it('a message from a customer is kept as before', async () => {
    const t = now();
    expect(await rows({ id: 'w', from: '+2348099990001', timestamp: String(t), type: 'text' }))
      .toEqual([{ channel_id: 'ch', message_id: 'w', sender_phone: '2348099990001', provider_timestamp: new Date(t * 1000).toISOString() }]);
  });
  it.each<[string, object]>([['a system notice', { type: 'system' }], ['the number itself', { from: '2348000000000' }], ['no id', { id: '' }], ['a long id', { id: 'x'.repeat(513) }],
    ['no time', { timestamp: '0' }], ['the future', { timestamp: '99999999999' }], ['no phone', { from: '0800' }]])('not: %s', async (_n, over) => {
    expect(await rows({ id: 'w', from: '2348099990001', timestamp: String(now()), type: 'text', ...over })).toEqual([]);
  });
});
