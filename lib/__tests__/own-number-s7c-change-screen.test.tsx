// @vitest-environment jsdom
/**
 * Own number S7c, rendered, with the server's answers stood in by fetch (the routes run on real PostgreSQL in
 * own-number-s7c-change-db.test.ts and own-number-connect-routes-db.test.ts):
 * - the change: "Use a different number" → the Facebook sign-in in change mode; a proved change → the emailed code →
 *   "{number} is connected." (S8 text 6); a refusal a new code cannot fix gives no new code;
 * - the leave screen (S7a review P3-2): a refusal a new code cannot fix gives no new code; an unknown answer reads
 *   the card again;
 * - the card (S7a review P2-2): after a leave it reads the shop again and shows the shared view with W7;
 * - "Use a different number" on the card and the connect page, from the status answer the real route gives a
 *   connected shop (`available: false, refresh: true, change`) (review B P1-1);
 * - the Owner-approved words as literal text (review B P2-1).
 */
import type { ReactNode } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';

vi.mock('next/link', () => ({ default: ({ children, href, className }: { children: ReactNode; href: string; className?: string }) => <a href={href} className={className}>{children}</a> }));
vi.mock('@/components/dashboard/DashboardProvider', () => ({ useBusiness: () => ({ id: 'biz-1', name: 'Merchant', country_code: 'NG' }) }));
vi.mock('next/navigation', () => ({ useRouter: () => ({ push: vi.fn() }) }));
vi.mock('@/lib/supabase/client', () => ({ createClient: vi.fn() }));

import { OwnNumberChange } from '@/components/whatsapp/OwnNumberChange';
import { OwnNumberLeave } from '@/components/whatsapp/OwnNumberLeave';
import { YourWhatsAppNumberCard } from '@/components/whatsapp/YourWhatsAppNumberCard';
import ConnectWhatsAppPage from '@/app/dashboard/whatsapp/connect/page';
import { CHANGE_WORDS, LEAVE_WORDS, NUMBER_CARD } from '@/lib/own-number-setup-words';

type Answer = { status?: number; body: unknown };
const NEW = '+2348099990000';
/** What connection-status answers for a shop with its own number (own-number-connect-routes-db.test.ts, B P1-1). */
const CONNECTED = { available: false, refresh: true, change: true, refusal: null, email_step: false, candidate: null,
  active_channel: { id: 'ch-1', phone_number: '+2348012345678', display_name: 'Shop', connection_status: 'active', connection_method: 'embedded_signup' } };
/** Owner-approved 2026-12-08: the exact words, written out here so a change to the words file fails a test. */
const APPROVED_BUTTON = 'Use a different number';
const APPROVED_W3 = (number: string) => `Customers who use your Waaiio link reach you as normal. Customers who message ${number} directly get one short reply with your new Waaiio link, at most once a day, for 30 days.`;
let answers: Record<string, () => Answer>;
let posts: Record<string, unknown>[];
let gets: string[];

beforeEach(() => {
  posts = []; gets = [];
  answers = {
    '/api/whatsapp/number-change': () => ({ body: { state: 'none', connected: '2348012345678' } }),
    '/api/whatsapp/own-number-change': () => ({ body: { ok: true, channel_id: 'ch-2', number: NEW } }),
    '/api/whatsapp/own-number-leave': () => ({ body: { ok: true, transfers: 0, recipients: 0 } }),
    '/api/whatsapp/own-number-leave?': () => ({ body: { channel_id: 'ch-1', number: '+2348012345678', recipients: 0, shared_available: true } }),
    '/api/whatsapp/connection-status?': () => ({ body: CONNECTED }),
    '/api/own-number/in-use?': () => ({ body: { in_use: true } }),
    '/api/own-number/open': () => ({ body: { open: true } }),
  };
  vi.stubGlobal('fetch', vi.fn(async (url: string, init?: RequestInit) => {
    const answer = (a: Answer) => new Response(JSON.stringify(a.body), { status: a.status ?? 200 });
    if (url === '/api/whatsapp/own-number-code') {
      const body = JSON.parse(String(init?.body ?? '{}'));
      posts.push({ url, ...body });
      return answer({ body: body.step === 'send' ? { step_up_id: 'su-1', email: 'o***@test.example' } : { confirmed: true } });
    }
    if (init?.method === 'POST') {
      posts.push({ url, ...JSON.parse(String(init.body ?? '{}')) });
      return answer(answers[url]());
    }
    gets.push(url);
    const key = Object.keys(answers).find(k => k.endsWith('?') && url.startsWith(k)) ?? url;
    return answer(answers[key]());
  }));
});
afterEach(() => { cleanup(); vi.unstubAllGlobals(); });

async function enterCode() {
  fireEvent.click(await screen.findByRole('button', { name: 'Send code' }));
  fireEvent.change(await screen.findByLabelText('Code from the email'), { target: { value: '123456' } });
  fireEvent.click(screen.getByRole('button', { name: 'Confirm' }));
}
const ready = () => { answers['/api/whatsapp/number-change'] = () => ({ body: { state: 'ready', attemptId: 'att-1', number: '2348099990000',
  endsAt: new Date(Date.now() + 3_600_000).toISOString(), returning: false } }); };

describe('change of number', () => {
  it('no change open: "Use a different number" opens the Facebook sign-in in change mode', async () => {
    render(<OwnNumberChange businessId="biz-1" canStart onChanged={() => {}} />);
    const link = await screen.findByRole('link', { name: CHANGE_WORDS.button });
    expect(link.getAttribute('href')).toBe('/dashboard/whatsapp/connect?change=1');
  });
  it('connecting is off for this shop: no button', async () => {
    render(<OwnNumberChange businessId="biz-1" canStart={false} onChanged={() => {}} />);
    await waitFor(() => expect(posts.some(p => p.url === '/api/whatsapp/number-change')).toBe(true));
    expect(screen.queryByRole('link', { name: CHANGE_WORDS.button })).toBeNull();
  });
  it('a proved change: the emailed code makes it, "{number} is connected.", and the card reads again', async () => {
    ready();
    const changed = vi.fn();
    render(<OwnNumberChange businessId="biz-1" canStart onChanged={changed} />);
    await enterCode();
    await screen.findByText(`${NEW} is connected.`);
    expect(posts.find(p => p.step === 'send')).toMatchObject({ action: 'change', target_id: 'att-1', business_id: 'biz-1' });
    expect(posts.at(-1)).toEqual({ url: '/api/whatsapp/own-number-change', step: 'finish', business_id: 'biz-1', attempt_id: 'att-1', step_up_id: 'su-1' });
    expect(changed).toHaveBeenCalledTimes(1);
  });
  it('a wrong code: the server text and a new code', async () => {
    ready();
    answers['/api/whatsapp/own-number-change'] = () => ({ status: 400, body: { code: 'step_up_invalid', error: 'That code is wrong or has expired. Check it or ask for a new one.' } });
    render(<OwnNumberChange businessId="biz-1" canStart onChanged={() => {}} />);
    await enterCode();
    await waitFor(() => expect(screen.getByRole('alert').textContent).toBe('That code is wrong or has expired. Check it or ask for a new one.'));
    expect(screen.getByRole('button', { name: 'Send code' })).toBeTruthy();
  });
  it('a refusal a new code cannot fix: the server text and no new code', async () => {
    ready();
    answers['/api/whatsapp/own-number-change'] = () => ({ status: 409, body: { code: 'attempt_expired', error: 'This took too long. Please connect with Facebook again.' } });
    render(<OwnNumberChange businessId="biz-1" canStart onChanged={() => {}} />);
    await enterCode();
    await waitFor(() => expect(screen.getByRole('alert').textContent).toBe('This took too long. Please connect with Facebook again.'));
    expect(screen.queryByRole('button', { name: 'Send code' })).toBeNull();
    expect(screen.queryByText(`${NEW} is connected.`)).toBeNull();
  });
  it('an answer that did not arrive: the card reads again', async () => {
    ready();
    answers['/api/whatsapp/own-number-change'] = () => ({ status: 500, body: { code: 'failed', error: 'Something went wrong. Please try again.' } });
    const changed = vi.fn();
    render(<OwnNumberChange businessId="biz-1" canStart onChanged={changed} />);
    await enterCode();
    await waitFor(() => expect(changed).toHaveBeenCalledTimes(1));
  });
});

describe('leave screen refusals (S7a review P3-2)', () => {
  async function leaveWithCode(props: Partial<Parameters<typeof OwnNumberLeave>[0]> = {}) {
    render(<OwnNumberLeave businessId="biz-1" {...props} />);
    fireEvent.click(screen.getByRole('button', { name: 'Leave' }));
    fireEvent.click(await screen.findByRole('button', { name: LEAVE_WORDS.confirm }));
    await enterCode();
  }
  it('no shared number at the moment of leaving: the server text, and no loop back to a new code', async () => {
    answers['/api/whatsapp/own-number-leave'] = () => ({ status: 409, body: { code: 'no_shared_number', error: 'We can’t move you right now. Your number keeps working. Contact support.' } });
    await leaveWithCode();
    await waitFor(() => expect(screen.getByRole('alert').textContent).toBe('We can’t move you right now. Your number keeps working. Contact support.'));
    expect(screen.queryByRole('button', { name: 'Send code' })).toBeNull();
    expect(screen.queryByRole('button', { name: LEAVE_WORDS.confirm })).toBeNull();
  });
  it('an answer that did not arrive: the card is asked to read again', async () => {
    answers['/api/whatsapp/own-number-leave'] = () => ({ status: 500, body: { code: 'failed', error: 'Something went wrong. Please try again.' } });
    const unsure = vi.fn();
    await leaveWithCode({ onUnsure: unsure });
    await waitFor(() => expect(unsure).toHaveBeenCalledTimes(1));
  });
});

describe('the card after a leave (S7a review P2-2)', () => {
  it('reads the shop again and shows the shared view with W7', async () => {
    render(<YourWhatsAppNumberCard businessId="biz-1" />);
    fireEvent.click(await screen.findByRole('button', { name: 'Leave' }));
    // The server now has the shop on the shared number.
    answers['/api/whatsapp/connection-status?'] = () => ({ body: { ...CONNECTED, active_channel: null, available: true, refresh: false, change: false } });
    answers['/api/own-number/in-use?'] = () => ({ body: { in_use: false } });
    fireEvent.click(await screen.findByRole('button', { name: LEAVE_WORDS.confirm }));
    await enterCode();
    await screen.findByText(NUMBER_CARD.sharedOpen);
    expect(screen.getByText(LEAVE_WORDS.done)).toBeTruthy();
    expect(gets.filter(u => u.startsWith('/api/whatsapp/connection-status?'))).toHaveLength(2);
    expect(screen.queryByRole('button', { name: 'Leave' })).toBeNull();
  });
});

describe('"Use a different number" from the real status answer (review B P1-1)', () => {
  it('the card: a connected shop with the switch on gets the button, to the Facebook sign-in in change mode', async () => {
    render(<YourWhatsAppNumberCard businessId="biz-1" />);
    const link = await screen.findByRole('link', { name: APPROVED_BUTTON });
    expect(link.getAttribute('href')).toBe('/dashboard/whatsapp/connect?change=1');
    expect(screen.getByRole('link', { name: NUMBER_CARD.reconnect })).toBeTruthy();
  });
  it('the card: the switch off for this shop, no button; the number, Reconnect and Leave stay', async () => {
    answers['/api/whatsapp/connection-status?'] = () => ({ body: { ...CONNECTED, change: false } });
    render(<YourWhatsAppNumberCard businessId="biz-1" />);
    await screen.findByRole('button', { name: 'Leave' });
    await waitFor(() => expect(posts.some(p => p.url === '/api/whatsapp/number-change')).toBe(true));
    expect(screen.queryByRole('link', { name: APPROVED_BUTTON })).toBeNull();
    expect(screen.getByRole('link', { name: NUMBER_CARD.reconnect })).toBeTruthy();
  });
  it('the connect page: the button next to Reconnect; it opens the Facebook sign-in', async () => {
    render(<ConnectWhatsAppPage />);
    await waitFor(() => expect(screen.getAllByRole('button').map(b => b.textContent)).toEqual([APPROVED_BUTTON, 'Reconnect', 'Back to Dashboard']));
    fireEvent.click(screen.getByRole('button', { name: APPROVED_BUTTON }));
    await waitFor(() => expect(screen.queryByRole('button', { name: APPROVED_BUTTON })).toBeNull());
    expect(screen.queryByRole('button', { name: 'Reconnect' })).toBeNull();
  });
  it('the connect page: the switch off for this shop, Reconnect only', async () => {
    answers['/api/whatsapp/connection-status?'] = () => ({ body: { ...CONNECTED, change: false } });
    render(<ConnectWhatsAppPage />);
    await waitFor(() => expect(screen.getAllByRole('button').map(b => b.textContent)).toEqual(['Reconnect', 'Back to Dashboard']));
  });
});

describe('Owner-approved words, as literal text (review B P2-1)', () => {
  it('the button words', () => {
    expect(CHANGE_WORDS.button).toBe(APPROVED_BUTTON);
  });
  it('W3 on the rendered leave screen: the approved third sentence, with the number', async () => {
    render(<OwnNumberLeave businessId="biz-1" />);
    fireEvent.click(screen.getByRole('button', { name: 'Leave' }));
    await screen.findByRole('button', { name: LEAVE_WORDS.confirm });
    expect(document.body.textContent).toContain(APPROVED_W3('+2348012345678'));
  });
});
