// @vitest-environment jsdom
/**
 * Rider dispatch slice D, rendered: the rider web page (components/rider/RiderWeb.tsx) with the server's
 * answers stood in by fetch (the routes run on real PostgreSQL in rider-web-session.pg.test.ts). Every screen
 * S-W60 – S-W75 renders, plus S-W47, S-W49, S-W50 and S-W51 as the page shows them:
 *   S-W60/61    sign-in form, number label; S-W61b malformed number
 *   S-W62       code, check phrase, Open WhatsApp (the waaiio.com platform link), waiting, expiry
 *   S-W63–65    expired, too many tries, cancelled in WhatsApp (each with Start again)
 *   S-W66–68    signed in as …last4, sign out, session ended
 *   S-W69–71    sections, empty states (incl. off duty), shop status
 *   S-W72       offer line with Accept / Can't take it; S-W74 taken
 *   S-W73/75    job card: pickup code, Delivered → code box (numeric, 4 digits), wrong code, locked
 *   S-W47/51    On duty needs WhatsApp first; Leave asks first
 *   S-W49b      code time up → Delivered again; a failed sign-out stays signed in; the page re-reads itself
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { RiderWeb } from '@/components/rider/RiderWeb';
import { RIDER_WEB as W } from '@/lib/rider-dispatch/web-copy';
import type { RiderOverview, WebJob } from '@/lib/rider-dispatch/web';

type Answer = { status?: number; body: unknown };
let answers: Record<string, (body?: Record<string, unknown>) => Answer>;
let calls: { method: string; path: string; body?: Record<string, unknown> }[];

beforeEach(() => {
  calls = [];
  answers = {};
  vi.stubGlobal('fetch', vi.fn(async (url: string, init?: RequestInit) => {
    const method = init?.method ?? 'GET';
    const path = url.split('?')[0];
    const body = init?.body ? JSON.parse(String(init.body)) : undefined;
    calls.push({ method, path: url, body });
    const a = answers[`${method} ${path}`]?.(body) ?? { status: 404, body: {} };
    return { ok: (a.status ?? 200) < 400, status: a.status ?? 200, json: async () => a.body } as Response;
  }));
});
afterEach(() => { cleanup(); vi.unstubAllGlobals(); vi.useRealTimers(); });

const SHOP = { linkId: '11111111-1111-4111-8111-111111111111', shop: 'Mama Put', status: 'off' as const, link: 'https://www.waaiio.com/m/MAMA' };
const overview = (o: Partial<RiderOverview> = {}): RiderOverview => ({ last4: '5678', invites: [], shops: [SHOP], offers: [], jobs: [], delivered: [], moreDelivered: 0, maxJobs: 1, ...o });
const JOB: WebJob = {
  jobId: '99999999-9999-4999-8999-999999999999', offerToken: '22222222-2222-4222-8222-222222222222', shop: 'Mama Put', ref: 'OR-1234', status: 'accepted',
  pickup: '1 Test Road', pickupMap: null, dropoff: '12 Road', dropoffMap: null, customer: 'Bola', customerPhone: '+2348012345678',
  items: '2 × Jollof', pkg: null, note: null, ready: W.readyNow, shopPhone: '+2348011111111', pickupCode: '4821', photo: null,
};
const signedIn = (o: Partial<RiderOverview> = {}) => { answers['GET /api/rider/session'] = () => ({ body: { state: 'signed_in', ...overview(o) } }); };
const signedOut = () => { answers['GET /api/rider/session'] = () => ({ status: 401, body: { state: 'signed_out' } }); };

describe('sign-in screens (S-W60 – S-W65)', () => {
  it('S-W60/61/61b: the form, its label, and a malformed number', async () => {
    signedOut();
    answers['POST /api/rider/login'] = () => ({ status: 400, body: { state: 'invalid_phone' } });
    render(<RiderWeb />);
    expect(await screen.findByRole('heading', { name: W.title })).toBeTruthy();
    const input = screen.getByLabelText(W.numberLabel) as HTMLInputElement;
    expect(input.type).toBe('tel');
    fireEvent.change(input, { target: { value: '0801' } });
    fireEvent.click(screen.getByRole('button', { name: W.continue }));
    expect((await screen.findByRole('alert')).textContent).toBe(W.numberInvalid);
    expect(input.getAttribute('aria-invalid')).toBe('true');
    expect(calls.find(c => c.path === '/api/rider/login')?.body).toEqual({ phone: '0801' });
  });

  it('S-W62: code, check phrase, Open WhatsApp on waaiio.com, waiting; then signed in after Yes', async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    signedOut();
    answers['POST /api/rider/login'] = () => ({ body: { state: 'started', code: '123456', phrase: 'blue mango', expiresInMinutes: 10,
      whatsappUrl: 'https://waaiio.com/m/rider.login/NG/123456' } });
    let confirmed = false;
    answers['POST /api/rider/login/status'] = () => ({ body: { state: confirmed ? 'signed_in' : 'waiting' } });
    render(<RiderWeb />);
    fireEvent.change(await screen.findByLabelText(W.numberLabel), { target: { value: '+2348012345678' } });
    fireEvent.click(screen.getByRole('button', { name: W.continue }));
    expect(await screen.findByText(W.yourCode('123456'))).toBeTruthy();
    expect(screen.getByText(W.checkPhrase('blue mango'))).toBeTruthy();
    expect(screen.getByText(W.waiting)).toBeTruthy();
    expect(screen.getByText(W.expiresIn(10))).toBeTruthy();
    expect(screen.getByText('Yes').tagName).toBe('STRONG');
    const open = screen.getByRole('link', { name: W.openWhatsApp });
    expect(open.getAttribute('href')).toBe('https://waaiio.com/m/rider.login/NG/123456');
    expect(open.getAttribute('href')).not.toContain('wa.me');
    await act(async () => { await vi.advanceTimersByTimeAsync(3_100); });
    expect(screen.getByText(W.waiting)).toBeTruthy();
    confirmed = true;
    signedIn();
    await act(async () => { await vi.advanceTimersByTimeAsync(3_100); });
    expect(await screen.findByText(W.signedInAs('5678'))).toBeTruthy();
  });

  it.each([
    ['expired', W.expired], ['cancelled', W.cancelled], ['too_many', W.tooMany], ['no_links', W.empty.shops],
  ])('S-W63/64/65: a sign-in that ends as %s shows its message and Start again', async (state, text) => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    signedOut();
    answers['POST /api/rider/login'] = () => ({ body: { state: 'started', code: '123456', phrase: 'red lime', expiresInMinutes: 10, whatsappUrl: null } });
    answers['POST /api/rider/login/status'] = () => ({ body: { state } });
    render(<RiderWeb />);
    fireEvent.change(await screen.findByLabelText(W.numberLabel), { target: { value: '+2348012345678' } });
    fireEvent.click(screen.getByRole('button', { name: W.continue }));
    await screen.findByText(W.yourCode('123456'));
    await act(async () => { await vi.advanceTimersByTimeAsync(3_100); });
    expect((await screen.findByRole('alert')).textContent).toBe(text);
    fireEvent.click(screen.getByRole('button', { name: W.startAgain }));
    expect(screen.getByLabelText(W.numberLabel)).toBeTruthy();
  });

  it('S-W64 at the start: too many tries', async () => {
    signedOut();
    answers['POST /api/rider/login'] = () => ({ status: 429, body: { state: 'too_many' } });
    render(<RiderWeb />);
    fireEvent.change(await screen.findByLabelText(W.numberLabel), { target: { value: '+2348012345678' } });
    fireEvent.click(screen.getByRole('button', { name: W.continue }));
    expect((await screen.findByRole('alert')).textContent).toBe(W.tooMany);
  });
});

describe('signed in (S-W66 – S-W75)', () => {
  it('S-W66/67: signed in as …last4; sign out', async () => {
    signedIn();
    answers['DELETE /api/rider/session'] = () => ({ status: 401, body: { state: 'signed_out' } });
    render(<RiderWeb />);
    expect(await screen.findByText(W.signedInAs('5678'))).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: W.signOut }));
    expect(await screen.findByText(W.signedOut)).toBeTruthy();
    expect(calls.some(c => c.method === 'DELETE' && c.path === '/api/rider/session')).toBe(true);
  });

  it('S-W68: an ended session goes back to sign-in with its notice', async () => {
    answers['GET /api/rider/session'] = () => ({ status: 401, body: { state: 'ended' } });
    render(<RiderWeb />);
    expect(await screen.findByText(W.sessionEnded)).toBeTruthy();
    expect(screen.getByLabelText(W.numberLabel)).toBeTruthy();
  });

  it('S-W68 after an action: the session ended between page and tap', async () => {
    signedIn();
    answers['POST /api/rider/action'] = () => ({ status: 401, body: { state: 'ended' } });
    render(<RiderWeb />);
    fireEvent.click(await screen.findByRole('button', { name: W.buttons.onDuty }));
    expect(await screen.findByText(W.sessionEnded)).toBeTruthy();
  });

  it('S-W69/70/71: sections, empty states, off duty, and every shop status', async () => {
    signedIn({ shops: [] });
    render(<RiderWeb />);
    for (const h of [W.sections.offers, W.sections.invites, W.sections.shops]) expect(await screen.findByRole('heading', { name: h })).toBeTruthy();
    expect(screen.getByRole('heading', { name: W.sections.jobs })).toBeTruthy(); // F22: always there, with Jobs at once
    expect(screen.getByText(W.noJobs)).toBeTruthy();
    expect(screen.getByText(W.empty.invites)).toBeTruthy();
    expect(screen.getByText(W.empty.shops)).toBeTruthy();
    expect(screen.getByText(W.empty.offDuty)).toBeTruthy();
    cleanup();
    signedIn({ shops: [SHOP, { ...SHOP, linkId: '33333333-3333-4333-8333-333333333333', shop: 'Bukka', status: 'on' },
      { ...SHOP, linkId: '44444444-4444-4444-8444-444444444444', shop: 'Suya Spot', status: 'paused' }] });
    render(<RiderWeb />);
    expect(await screen.findByText(`Mama Put · ${W.shopStatus.off}`)).toBeTruthy();
    expect(screen.getByText(`Bukka · ${W.shopStatus.on}`)).toBeTruthy();
    expect(screen.getByText(`Suya Spot · ${W.shopStatus.paused}`)).toBeTruthy();
    expect(screen.getByText(W.empty.offers)).toBeTruthy();
    expect(screen.queryByText(W.empty.offDuty)).toBeNull();
    // Paused by the shop: neither On nor Off duty, only Leave.
    expect(screen.getAllByRole('button', { name: W.buttons.onDuty })).toHaveLength(1);
    expect(screen.getAllByRole('button', { name: W.buttons.offDuty })).toHaveLength(1);
    expect(screen.getAllByRole('button', { name: W.buttons.leave })).toHaveLength(3);
  });

  it('invites: Accept, No thanks, Stop all invites send the invite id only', async () => {
    signedIn({ invites: [{ inviteId: '55555555-5555-4555-8555-555555555555', shop: 'Bukka' }] });
    answers['POST /api/rider/action'] = () => ({ body: { ok: true, message: null } });
    render(<RiderWeb />);
    expect(await screen.findByText('Bukka')).toBeTruthy();
    for (const [name, choice] of [[W.buttons.noThanks, 'decline'], [W.buttons.stopInvites, 'block'], [W.buttons.accept, 'accept']] as const) {
      fireEvent.click(screen.getByRole('button', { name }));
      await waitFor(() => expect(calls.at(-1)?.path).toBe('/api/rider/session'));
      expect(calls.filter(c => c.path === '/api/rider/action').at(-1)?.body).toEqual({ type: 'invite', inviteId: '55555555-5555-4555-8555-555555555555', choice });
    }
  });

  it('S-W47: On duty answers with the WhatsApp step first (bold On duty, the shop link)', async () => {
    signedIn();
    answers['POST /api/rider/action'] = () => ({ body: { ok: false, message: W.needWhatsApp('Mama Put', SHOP.link), link: SHOP.link } });
    render(<RiderWeb />);
    fireEvent.click(await screen.findByRole('button', { name: W.buttons.onDuty }));
    const alert = await screen.findByRole('alert');
    expect(alert.textContent).toBe(W.needWhatsApp('Mama Put', SHOP.link).replace(/\*/g, ''));
    expect(alert.querySelector('strong')?.textContent).toBe('On duty');
    // The shop link is tappable.
    expect(screen.getByRole('link', { name: SHOP.link }).getAttribute('href')).toBe(SHOP.link);
    expect(calls.find(c => c.path === '/api/rider/action')?.body).toEqual({ type: 'on_duty', linkId: SHOP.linkId });
  });

  it('S-W51: Leave asks first; No keeps the shop; Yes, leave sends the link id', async () => {
    signedIn();
    answers['POST /api/rider/action'] = () => ({ body: { ok: true, message: null } });
    render(<RiderWeb />);
    fireEvent.click(await screen.findByRole('button', { name: W.buttons.leave }));
    expect(screen.getByText(W.leaveAsk('Mama Put'))).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: W.buttons.no }));
    expect(screen.queryByText(W.leaveAsk('Mama Put'))).toBeNull();
    expect(calls.some(c => c.path === '/api/rider/action')).toBe(false);
    fireEvent.click(screen.getByRole('button', { name: W.buttons.leave }));
    fireEvent.click(screen.getByRole('button', { name: W.buttons.yesLeave }));
    await waitFor(() => expect(calls.find(c => c.path === '/api/rider/action')?.body).toEqual({ type: 'leave', linkId: SHOP.linkId }));
  });

  it('M614 W9/W8: the offer line carries size and weight after the item count; the job card shows the package line', async () => {
    const offer = { offerToken: '66666666-6666-4666-8666-666666666666', shop: 'Mama Put', pickupArea: 'Yaba', dropoffArea: 'Lekki', items: 3, pkg: 'Medium · 4.5 kg', ref: 'OR-1234' };
    signedIn({ shops: [{ ...SHOP, status: 'on' }], offers: [offer], jobs: [{ ...JOB, pkg: 'Large · 1,250 kg' }] });
    render(<RiderWeb />);
    expect(await screen.findByText('Mama Put · Yaba → Lekki · 3 items · Medium · 4.5 kg · OR-1234')).toBeTruthy();
    expect(screen.getByText('📦 Large · 1,250 kg')).toBeTruthy();
  });

  it('M614: no package line and an unchanged offer line when neither size nor weight is known', async () => {
    const offer = { offerToken: '66666666-6666-4666-8666-666666666666', shop: 'Mama Put', pickupArea: 'Yaba', dropoffArea: 'Lekki', items: 3, pkg: null, ref: 'OR-1234' };
    signedIn({ shops: [{ ...SHOP, status: 'on' }], offers: [offer], jobs: [JOB] });
    render(<RiderWeb />);
    expect(await screen.findByText('Mama Put · Yaba → Lekki · 3 items · OR-1234')).toBeTruthy();
    expect(screen.queryByText(/📦/)).toBeNull();
  });

  it('S-W72/S-W74: the offer line, Accept / Can\'t take it, and a taken job', async () => {
    const offer = { offerToken: '66666666-6666-4666-8666-666666666666', shop: 'Mama Put', pickupArea: 'Yaba, Lagos', dropoffArea: 'Admiralty Way, Lekki (Island)', items: 3, pkg: null, ref: 'OR-9999' };
    signedIn({ shops: [{ ...SHOP, status: 'on' }], offers: [offer] });
    answers['POST /api/rider/action'] = () => ({ body: { ok: false, message: W.taken } });
    render(<RiderWeb />);
    expect(await screen.findByText(W.offerLine('Mama Put', 'Yaba, Lagos', 'Admiralty Way, Lekki (Island)', 3, 'OR-9999'))).toBeTruthy();
    expect(W.offerLine('Mama Put', 'Yaba, Lagos', 'Admiralty Way, Lekki (Island)', 3, 'OR-9999'))
      .toBe('Mama Put · Yaba, Lagos → Admiralty Way, Lekki (Island) · 3 items · OR-9999');
    // A missing area is left out (Owner 2026-12-10: lines hidden when their data is missing).
    expect(W.offerLine('Mama Put', null, 'Island', 1, 'OR-5')).toBe('Mama Put · → Island · 1 items · OR-5');
    expect(W.offerLine('Mama Put', 'Yaba', null, 1, 'OR-5')).toBe('Mama Put · Yaba · 1 items · OR-5');
    fireEvent.click(screen.getByRole('button', { name: W.buttons.accept }));
    expect((await screen.findByRole('alert')).textContent).toBe(W.taken);
    expect(calls.find(c => c.path === '/api/rider/action')?.body).toEqual({ type: 'job', offerToken: offer.offerToken, choice: 'accept' });
    fireEvent.click(screen.getByRole('button', { name: W.buttons.cantTake }));
    await waitFor(() => expect(calls.filter(c => c.path === '/api/rider/action').at(-1)?.body).toEqual({ type: 'job', offerToken: offer.offerToken, choice: 'decline' }));
  });

  it('S-W75: the accepted job card with the customer details and the pickup code', async () => {
    signedIn({ shops: [{ ...SHOP, status: 'on' }], jobs: [JOB] });
    render(<RiderWeb />);
    expect(await screen.findByRole('heading', { name: W.sections.jobs })).toBeTruthy();
    for (const t of ['Mama Put · OR-1234', '📍 1 Test Road', '🏠 12 Road', '👤 Bola · +2348012345678', '🛍️ 2 × Jollof', W.readyNow, '📞 +2348011111111']) {
      expect(screen.getByText(t)).toBeTruthy();
    }
    expect(screen.getByText(`🔑 ${W.pickupCode('4821')}`)).toBeTruthy();
    expect(screen.getByRole('button', { name: W.buttons.showCode })).toBeTruthy();
    expect(screen.queryByRole('button', { name: W.buttons.delivered })).toBeNull();
    expect(screen.queryByLabelText(W.codeLabel)).toBeNull();
  });

  it('S-W73/S-W49/S-W50: Delivered → numeric code box; a wrong code; locked', async () => {
    signedIn({ shops: [{ ...SHOP, status: 'on' }], jobs: [{ ...JOB, status: 'picked_up', pickupCode: null }] });
    let reply: Answer = { body: { ok: true, message: null, askCode: true } };
    // Delivered moves the job to awaiting_code on the server; the page shows what it reads back.
    answers['POST /api/rider/action'] = () => {
      signedIn({ shops: [{ ...SHOP, status: 'on' }], jobs: [{ ...JOB, status: 'awaiting_code', pickupCode: null }] });
      return reply;
    };
    render(<RiderWeb />);
    expect(screen.queryByText(/Your pickup code/)).toBeNull();
    fireEvent.click(await screen.findByRole('button', { name: W.buttons.delivered }));
    const box = await screen.findByLabelText(W.codeLabel) as HTMLInputElement;
    expect(box.getAttribute('inputmode')).toBe('numeric');
    expect(box.maxLength).toBe(4);
    const confirm = screen.getByRole('button', { name: W.buttons.confirmDelivery }) as HTMLButtonElement;
    expect(confirm.disabled).toBe(true);
    fireEvent.change(box, { target: { value: '12a3456' } });
    expect(box.value).toBe('1234');
    expect(confirm.disabled).toBe(false);
    reply = { body: { ok: false, message: W.codeWrong('OR-1234', 4) } };
    fireEvent.click(confirm);
    expect((await screen.findByRole('alert')).textContent).toBe(W.codeWrong('OR-1234', 4));
    expect(calls.filter(c => c.path === '/api/rider/action').at(-1)?.body).toEqual({ type: 'code', code: '1234', jobId: JOB.jobId });
    expect(box.value).toBe('');
    reply = { body: { ok: false, message: W.codeLocked('OR-1234', 'Mama Put') } };
    fireEvent.change(box, { target: { value: '9999' } });
    fireEvent.click(confirm);
    expect(await screen.findByText(W.codeLocked('OR-1234', 'Mama Put'))).toBeTruthy();
  });

  it('S-W49b: when the code time runs out the job is back to picked up and Delivered shows again', async () => {
    signedIn({ shops: [{ ...SHOP, status: 'on' }], jobs: [{ ...JOB, status: 'awaiting_code', pickupCode: null }] });
    answers['POST /api/rider/action'] = () => {
      signedIn({ shops: [{ ...SHOP, status: 'on' }], jobs: [{ ...JOB, status: 'picked_up', pickupCode: null }] });
      return { body: { ok: false, message: W.codeTimeUp('OR-1234') } };
    };
    render(<RiderWeb />);
    fireEvent.change(await screen.findByLabelText(W.codeLabel), { target: { value: '1234' } });
    fireEvent.click(screen.getByRole('button', { name: W.buttons.confirmDelivery }));
    expect(await screen.findByRole('button', { name: W.buttons.delivered })).toBeTruthy();
    expect(screen.queryByLabelText(W.codeLabel)).toBeNull();
    expect(screen.getByRole('alert').textContent).toBe(W.codeTimeUp('OR-1234').replace(/\*/g, ''));
  });

  it('a sign-out the server did not complete keeps the rider signed in', async () => {
    signedIn();
    answers['DELETE /api/rider/session'] = () => ({ status: 503, body: { error: 'unavailable' } });
    render(<RiderWeb />);
    fireEvent.click(await screen.findByRole('button', { name: W.signOut }));
    await waitFor(() => expect(calls.filter(c => c.method === 'GET' && c.path === '/api/rider/session')).toHaveLength(2));
    expect(screen.queryByText(W.signedOut)).toBeNull();
    expect(screen.getByText(W.signedInAs('5678'))).toBeTruthy();
  });

  it('an open page re-reads itself, so a hand-over or a new offer shows without a reload', async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    signedIn({ shops: [{ ...SHOP, status: 'on' }], jobs: [JOB] });
    render(<RiderWeb />);
    expect(await screen.findByText(`🔑 ${W.pickupCode('4821')}`)).toBeTruthy();
    // The shop hands over: the next read has the job picked up.
    signedIn({ shops: [{ ...SHOP, status: 'on' }], jobs: [{ ...JOB, status: 'picked_up', pickupCode: null }] });
    await act(async () => { await vi.advanceTimersByTimeAsync(15_100); });
    expect(await screen.findByRole('button', { name: W.buttons.delivered })).toBeTruthy();
    expect(screen.queryByText(/Your pickup code/)).toBeNull();
    // Coming back to the tab reads again at once (once the last read is more than 2 s old).
    await act(async () => { await vi.advanceTimersByTimeAsync(2_100); });
    signedIn({ shops: [{ ...SHOP, status: 'on' }], offers: [{ offerToken: '77777777-7777-4777-8777-777777777777', shop: 'Mama Put', pickupArea: null, dropoffArea: null, items: 1, pkg: null, ref: 'OR-5' }] });
    await act(async () => { window.dispatchEvent(new Event('focus')); });
    expect(await screen.findByText(W.offerLine('Mama Put', null, null, 1, 'OR-5'))).toBeTruthy();
  });

  it('a busy or failed refresh keeps the signed-in page; the next refresh recovers', async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    signedIn({ shops: [{ ...SHOP, status: 'on' }], jobs: [JOB] });
    render(<RiderWeb />);
    expect(await screen.findByText(`🔑 ${W.pickupCode('4821')}`)).toBeTruthy();
    for (const status of [503, 429]) {
      answers['GET /api/rider/session'] = () => ({ status, body: { error: 'unavailable' } });
      await act(async () => { await vi.advanceTimersByTimeAsync(15_100); });
      expect(screen.getByText(W.signedInAs('5678'))).toBeTruthy();
      expect(screen.getByText(`🔑 ${W.pickupCode('4821')}`)).toBeTruthy();
    }
    vi.stubGlobal('fetch', vi.fn(async () => { throw new TypeError('offline'); }));
    await act(async () => { await vi.advanceTimersByTimeAsync(15_100); });
    expect(screen.getByText(W.signedInAs('5678'))).toBeTruthy();
    vi.stubGlobal('fetch', vi.fn(async () => ({ ok: true, status: 200, json: async () => ({ state: 'signed_in',
      ...overview({ shops: [{ ...SHOP, status: 'on' }], jobs: [{ ...JOB, status: 'picked_up', pickupCode: null }] }) }) }) as Response));
    await act(async () => { await vi.advanceTimersByTimeAsync(15_100); });
    expect(await screen.findByRole('button', { name: W.buttons.delivered })).toBeTruthy();
  });

  it('a job awaiting its code opens the code box at once', async () => {
    signedIn({ shops: [{ ...SHOP, status: 'on' }], jobs: [{ ...JOB, status: 'awaiting_code', pickupCode: null }] });
    render(<RiderWeb />);
    expect(await screen.findByLabelText(W.codeLabel)).toBeTruthy();
  });
});

describe('rider web hardening', () => {
  it('a failed refresh says so (W1) and the note goes once a read succeeds', async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    signedIn();
    render(<RiderWeb />);
    expect(await screen.findByText(W.signedInAs('5678'))).toBeTruthy();
    expect(screen.queryByText(W.refreshFailed)).toBeNull();
    answers['GET /api/rider/session'] = () => ({ status: 429, body: { state: 'slow_down' } });
    await act(async () => { await vi.advanceTimersByTimeAsync(15_100); });
    expect(screen.getByText(W.refreshFailed)).toBeTruthy();
    expect(screen.getByText(W.signedInAs('5678'))).toBeTruthy();
    signedIn();
    await act(async () => { await vi.advanceTimersByTimeAsync(15_100); });
    await waitFor(() => expect(screen.queryByText(W.refreshFailed)).toBeNull());
  });

  it('a tap refused as busy, unavailable or offline is never silent (W2)', async () => {
    signedIn();
    render(<RiderWeb />);
    const onDuty = await screen.findByRole('button', { name: W.buttons.onDuty });
    for (const status of [429, 503, 403, 404, 400]) {
      answers['POST /api/rider/action'] = () => ({ status, body: status === 429 ? { state: 'slow_down' } : { error: 'x' } });
      fireEvent.click(onDuty);
      expect((await screen.findByRole('alert')).textContent).toBe(W.tapFailed);
      signedIn();
    }
    expect(screen.getByText(W.signedInAs('5678'))).toBeTruthy();
  });

  it('job card (Owner 2026-12-10): Open map links, the note and the item photo; none of them when missing', async () => {
    const pickupMap = 'https://www.google.com/maps/search/?api=1&query=1%20Test%20Road';
    const dropoffMap = 'https://www.google.com/maps/search/?api=1&query=12%20Road';
    signedIn({ shops: [{ ...SHOP, status: 'on' }], jobs: [{ ...JOB, pickupMap, dropoffMap, note: 'Gate code 1234',
      photo: { url: 'https://cdn.example.test/rice.jpg', caption: '2 × Jollof' } }] });
    render(<RiderWeb />);
    const links = await screen.findAllByRole('link', { name: W.openMap });
    expect(links.map(a => a.getAttribute('href'))).toEqual([pickupMap, dropoffMap]);
    for (const a of links) { expect(a.getAttribute('target')).toBe('_blank'); expect(a.getAttribute('rel')).toBe('noopener noreferrer'); }
    expect(screen.getByText(W.note('Gate code 1234'))).toBeTruthy();
    expect(screen.getByRole('img', { name: '2 × Jollof' }).getAttribute('src')).toBe('https://cdn.example.test/rice.jpg');
    cleanup();
    signedIn({ shops: [{ ...SHOP, status: 'on' }], jobs: [JOB] });
    render(<RiderWeb />);
    expect(await screen.findByText('📍 1 Test Road')).toBeTruthy();
    expect(screen.queryByRole('link', { name: W.openMap })).toBeNull();
    expect(screen.queryByText(/📝 Note/)).toBeNull();
    expect(screen.queryByRole('img')).toBeNull();
  });

  it('only the server-built link is tappable; a URL inside other text is plain text (P3-D)', async () => {
    signedIn();
    answers['POST /api/rider/action'] = () => ({ body: { ok: false, message: W.codeLocked('OR-1', 'Call https://phish.example now') } });
    render(<RiderWeb />);
    fireEvent.click(await screen.findByRole('button', { name: W.buttons.onDuty }));
    const alert = await screen.findByRole('alert');
    expect(alert.textContent).toContain('https://phish.example');
    expect(alert.querySelector('a')).toBeNull();
  });

  it('coming back to the tab fires focus and visibilitychange but reads once (P3-B)', async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    signedIn();
    render(<RiderWeb />);
    expect(await screen.findByText(W.signedInAs('5678'))).toBeTruthy();
    await act(async () => { await vi.advanceTimersByTimeAsync(5_000); });
    const before = calls.filter(c => c.method === 'GET').length;
    await act(async () => {
      document.dispatchEvent(new Event('visibilitychange'));
      window.dispatchEvent(new Event('focus'));
    });
    await waitFor(() => expect(calls.filter(c => c.method === 'GET').length).toBe(before + 1));
    await act(async () => { await vi.advanceTimersByTimeAsync(500); });
    expect(calls.filter(c => c.method === 'GET').length).toBe(before + 1);
  });

  it('sign-in polling: one request at a time, and a 429 or 503 keeps waiting', async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    signedOut();
    answers['POST /api/rider/login'] = () => ({ body: { state: 'started', code: '123456', phrase: 'blue mango', expiresInMinutes: 10, whatsappUrl: null } });
    let release: (() => void) | null = null;
    let inFlight = 0;
    let most = 0;
    const realFetch = globalThis.fetch;
    vi.stubGlobal('fetch', vi.fn(async (url: string, init?: RequestInit) => {
      if (url !== '/api/rider/login/status') return realFetch(url, init);
      inFlight += 1; most = Math.max(most, inFlight);
      calls.push({ method: 'POST', path: url });
      await new Promise<void>(r => { release = r; });
      inFlight -= 1;
      return { ok: false, status: 429, json: async () => ({ state: 'slow_down' }) } as Response;
    }));
    render(<RiderWeb />);
    fireEvent.change(await screen.findByLabelText(W.numberLabel), { target: { value: '+2348012345678' } });
    fireEvent.click(screen.getByRole('button', { name: W.continue }));
    expect(await screen.findByText(W.yourCode('123456'))).toBeTruthy();
    // A slow status answer: the timers run on, but no second request starts.
    await act(async () => { await vi.advanceTimersByTimeAsync(12_000); });
    expect(calls.filter(c => c.path === '/api/rider/login/status')).toHaveLength(1);
    await act(async () => { release?.(); });
    await act(async () => { await vi.advanceTimersByTimeAsync(3_100); });
    expect(calls.filter(c => c.path === '/api/rider/login/status')).toHaveLength(2);
    expect(most).toBe(1);
    // The 429 did not end the sign-in.
    expect(screen.getByText(W.waiting)).toBeTruthy();
    expect(screen.queryByText(W.tooMany)).toBeNull();
    await act(async () => { release?.(); });
  });

  it('a status answer that arrives after the page moved on is ignored', async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    signedOut();
    answers['POST /api/rider/login'] = () => ({ body: { state: 'started', code: '123456', phrase: 'blue mango', expiresInMinutes: 10, whatsappUrl: null } });
    let release: (() => void) | null = null;
    const realFetch = globalThis.fetch;
    vi.stubGlobal('fetch', vi.fn(async (url: string, init?: RequestInit) => {
      if (url !== '/api/rider/login/status') return realFetch(url, init);
      await new Promise<void>(r => { release = r; });
      return { ok: true, status: 200, json: async () => ({ state: 'cancelled' }) } as Response;
    }));
    const view = render(<RiderWeb />);
    fireEvent.change(await screen.findByLabelText(W.numberLabel), { target: { value: '+2348012345678' } });
    fireEvent.click(screen.getByRole('button', { name: W.continue }));
    expect(await screen.findByText(W.yourCode('123456'))).toBeTruthy();
    await act(async () => { await vi.advanceTimersByTimeAsync(3_100); });
    view.unmount();
    await act(async () => { release?.(); });
    expect(screen.queryByText(W.cancelled)).toBeNull();
  });

  it('the per-minute limit at the start says a minute (W3), not S-W64\'s hour', async () => {
    signedOut();
    answers['POST /api/rider/login'] = () => ({ status: 429, body: { state: 'slow_down' } });
    render(<RiderWeb />);
    fireEvent.change(await screen.findByLabelText(W.numberLabel), { target: { value: '+2348012345678' } });
    fireEvent.click(screen.getByRole('button', { name: W.continue }));
    expect((await screen.findByRole('alert')).textContent).toBe(W.slowDown);
  });
});

describe('rider multi-job on the web (M613: F3, F16, F22, F23, Q8)', () => {
  const JOB2: WebJob = { ...JOB, jobId: '88888888-8888-4888-8888-888888888888', offerToken: '66666666-6666-4666-8666-666666666666',
    shop: "Bola's Kitchen", ref: 'OR-5678', status: 'awaiting_code', pickupCode: null };
  it('every live job has its own card in its group; each code box sends its own job id', async () => {
    signedIn({ shops: [{ ...SHOP, status: 'on' }], maxJobs: 3,
      jobs: [JOB, { ...JOB, jobId: '77777777-7777-4777-8777-777777777777', ref: 'OR-2222', status: 'awaiting_code', pickupCode: null }, JOB2] });
    answers['POST /api/rider/action'] = () => ({ body: { ok: true, message: null } });
    render(<RiderWeb />);
    expect(await screen.findByRole('heading', { name: W.sections.jobs })).toBeTruthy();
    expect(screen.getByRole('heading', { name: W.groups.toPickUp })).toBeTruthy();
    expect(screen.getByRole('heading', { name: W.groups.pickedUp })).toBeTruthy();
    expect(screen.getByText('Mama Put · OR-1234')).toBeTruthy();
    expect(screen.getByText("Bola's Kitchen · OR-5678")).toBeTruthy();
    const boxes = screen.getAllByLabelText(W.codeLabel) as HTMLInputElement[];
    expect(boxes).toHaveLength(2);
    expect(new Set(boxes.map(b => b.id)).size).toBe(2);
    fireEvent.change(boxes[1], { target: { value: '4321' } });
    fireEvent.click(screen.getAllByRole('button', { name: W.buttons.confirmDelivery })[1]);
    await waitFor(() => expect(calls.filter(c => c.path === '/api/rider/action').at(-1)?.body)
      .toEqual({ type: 'code', code: '4321', jobId: JOB2.jobId }));
    expect(screen.queryByText(W.noJobs)).toBeNull();
  });
  it('Jobs at once: ten choices, the current one selected; a change saves through the server (F3)', async () => {
    signedIn({ maxJobs: 2 });
    answers['POST /api/rider/action'] = () => ({ body: { ok: true, message: W.maxJobsSaved(5) } });
    render(<RiderWeb />);
    const picker = await screen.findByLabelText(W.jobsAtOnce) as HTMLSelectElement;
    expect(picker.value).toBe('2');
    expect(Array.from(picker.options).map(o => o.textContent)).toEqual(['1 job', '2 jobs', '3 jobs', '4 jobs', '5 jobs', '6 jobs', '7 jobs', '8 jobs', '9 jobs', '10 jobs']);
    expect(screen.queryByText(/carry more than one job/)).toBeNull();
    fireEvent.change(picker, { target: { value: '5' } });
    await waitFor(() => expect(calls.filter(c => c.path === '/api/rider/action').at(-1)?.body).toEqual({ type: 'max_jobs', n: 5 }));
    expect((await screen.findByRole('alert')).textContent).toBe('✅ Saved. You can hold up to 5 jobs at once.');
  });
  it('at one job at a time the hint shows (Q8)', async () => {
    signedIn({ maxJobs: 1 });
    render(<RiderWeb />);
    expect((await screen.findByText(/carry more than one job/)).textContent).toBe('Send Max jobs to carry more than one job.');
  });
  it('Delivered today: shop and order only, at most what the server sends, then "+n more" (F23)', async () => {
    signedIn({ delivered: [{ shop: 'Mama Put', ref: 'OR-1100' }, { shop: "Bola's Kitchen", ref: 'OR-1101' }], moreDelivered: 3 });
    render(<RiderWeb />);
    expect(await screen.findByRole('heading', { name: W.groups.deliveredToday })).toBeTruthy();
    expect(screen.getByText('Mama Put · OR-1100')).toBeTruthy();
    expect(screen.getByText("Bola's Kitchen · OR-1101")).toBeTruthy();
    expect(screen.getByText('+3 more')).toBeTruthy();
    expect(screen.queryByText(W.noJobs)).toBeNull();
  });
});
