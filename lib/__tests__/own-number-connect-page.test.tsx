// @vitest-environment jsdom
/** Connect page: every state, off and open. */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
vi.mock('@/components/dashboard/DashboardProvider', () => ({ useBusiness: () => ({ id: shop.id, name: 'Merchant', country_code: 'US' }) }));
const shop = vi.hoisted(() => ({ id: 'biz-1' }));
vi.mock('next/navigation', () => ({ useRouter: () => ({ push: vi.fn() }) }));
vi.mock('@/lib/supabase/client', () => ({ createClient: vi.fn() }));
import ConnectWhatsAppPage from '@/app/dashboard/whatsapp/connect/page';

let statusReply: () => Promise<Response>;
let emailReply: (init?: RequestInit) => Promise<Response>;
beforeEach(() => {
  shop.id = 'biz-1';
  emailReply = async () => Response.json({ state: 'confirmed', email: 'owner@test.example' });
  vi.stubEnv('NEXT_PUBLIC_META_APP_ID', 'app-1');
  vi.stubEnv('NEXT_PUBLIC_META_EMBEDDED_SIGNUP_CONFIG_ID', 'config-1');
  vi.stubGlobal('fetch', vi.fn(async (url: string, init?: RequestInit) => {
    if (url.includes('connection-status')) return statusReply();
    if (url === '/api/account/notice-email') return emailReply(init);
    if (url.endsWith('/discover')) return discoverReply(JSON.parse(String(init!.body)));
    if (url.endsWith('/callback')) return callbackReply(JSON.parse(String(init!.body)));
    throw new Error('Unexpected URL ' + url);
  }));
});
afterEach(() => { cleanup(); vi.unstubAllEnvs(); vi.unstubAllGlobals(); });

describe('connect page: nothing but "Coming soon" unless the server says available', () => {
  it.each([
    ['off', async () => Response.json({ available: false, active_channel: null, candidate: null })],
    ['older server without the field', async () => Response.json({ active_channel: null, candidate: null })],
    ['email step off', async () => Response.json({ available: false, email_step: false, active_channel: null, candidate: null })],
    ['email step not a boolean', async () => Response.json({ available: false, email_step: 'true', active_channel: null, candidate: null })],
    ['not a boolean', async () => Response.json({ available: 'true', active_channel: null, candidate: null })],
    ['a refusal, but off', async () => Response.json({ available: false, refusal: 'x', active_channel: null, candidate: null })],
    ['an earlier failed attempt', async () => Response.json({ available: false, active_channel: null, candidate: { id: 'c', status: 'failed', connection_source: 'embedded_signup' } })],
    ['an earlier typed-number attempt', async () => Response.json({ available: false, active_channel: null, candidate: { id: 'c', status: 'validating', connection_source: 'waaiio_hosted' } })],
  ] as const)('%s', async (_name, reply) => {
    statusReply = reply;
    const { container } = render(<ConnectWhatsAppPage />);
    expect(await screen.findByText('Coming soon')).toBeTruthy();
    expect(screen.getByText('You can’t connect one yet, so there’s no need to buy a new SIM. Nothing has changed for your shop.')).toBeTruthy();
    expect(screen.getAllByRole('button').map(b => b.textContent)).toEqual(['Back to Dashboard']);
    expect(container.textContent).not.toMatch(/Facebook|Enter Phone Number|coexistence|verify with a code/i);
    expect(container.querySelector('input, a')).toBeNull();
    expect(document.getElementById('facebook-jssdk')).toBeNull();
    expect(document.querySelector('script[src*="facebook"]')).toBeNull();
    expect(vi.mocked(fetch).mock.calls.map(c => c[0])).not.toContain('/api/account/notice-email');
  });

  it('a shop that already has its own number keeps its card, with no way into connecting', async () => {
    statusReply = async () => Response.json({ available: false, candidate: { id: 'c', status: 'failed', connection_source: 'embedded_signup' },
      active_channel: { id: 'a', phone_number: '+2348000000000', display_name: 'Shop', connection_status: 'active', connection_method: 'embedded_signup' } });
    render(<ConnectWhatsAppPage />);
    expect(await screen.findByText('+2348000000000')).toBeTruthy();
    expect(screen.getAllByRole('button').map(b => b.textContent)).toEqual(['Back to Dashboard']);
  });

  it('shows the Facebook choice, and never the typed-number one, when the server says available', async () => {
    statusReply = async () => Response.json({ available: true, active_channel: null, candidate: null });
    render(<ConnectWhatsAppPage />);
    await waitFor(() => expect(screen.getByRole('button', { name: /Connect via Facebook/ })).toBeTruthy());
    expect(screen.queryByRole('button', { name: /Enter Phone Number/ })).toBeNull();
    expect(screen.queryByText('Coming soon')).toBeNull();
  });
});

describe('connect page: the status cannot be read', () => {
  it.each([
    ['500', async () => Response.json({ available: true, refresh: true }, { status: 500 })],
    ['503', async () => Response.json({ error: 'x' }, { status: 503 })],
    ['401', async () => Response.json({ available: true }, { status: 401 })],
    ['network failure', async () => { throw new Error('offline'); }],
    ['not JSON', async () => new Response('<html>')],
  ] as const)('%s: says nothing about the number, opens nothing, and can be tried again', async (_name, reply) => {
    statusReply = reply;
    const { container } = render(<ConnectWhatsAppPage />);
    expect((await screen.findByRole('alert')).textContent).toBe('Something went wrong. Please try again.');
    expect(screen.getAllByRole('button').map(b => b.textContent)).toEqual(['Try again', 'Back to Dashboard']);
    expect(container.textContent).not.toMatch(/Coming soon|Facebook|connected/i);
    expect(document.querySelector('script[src*="facebook"]')).toBeNull();
    expect(vi.mocked(fetch).mock.calls.map(c => c[0])).not.toContain('/api/account/notice-email');
    statusReply = async () => Response.json({ available: false, refresh: true, active_channel: CHANNEL, candidate: null });
    fireEvent.click(screen.getByRole('button', { name: 'Try again' }));
    expect(await screen.findByText(CHANNEL.phone_number)).toBeTruthy();
  });
});

const CHANNEL = { id: 'a', phone_number: '2348000000000', display_name: 'Shop', connection_status: 'active', connection_method: 'embedded_signup' };
const ATTEMPT = { id: 'c', connection_source: 'embedded_signup', own: true, phone_number_display: '234****0000', failure_message: null, retry_at: null };
const ACCOUNTS = [{ waba_id: '7001', waba_name: 'Account', phones: [{ id: '8001', display_phone_number: '+2348000000000', verified_name: 'Shop', quality_rating: '' }] }];
const OPEN = { available: true, refresh: false, refusal: null, email_step: true, active_channel: null, candidate: null };
type Reply = (body: Record<string, unknown>) => Response | Promise<Response>;
let discoverReply: Reply, callbackReply: Reply;
const sent = (end: string) => vi.mocked(fetch).mock.calls.filter(c => String(c[0]).endsWith(end));
/** The Facebook script answers with a code at once. */
async function facebook(answer: object = { authResponse: { code: 'meta-code' } }) {
  act(() => {
    window.FB = { init: vi.fn(), login: (done: (r: object) => void) => done(answer) };
    window.fbAsyncInit();
  });
  await act(async () => { fireEvent.click(screen.getByRole('button', { name: 'Connect with Facebook' })); });
}
async function choose() {
  fireEvent.change(await screen.findByLabelText('WhatsApp account'), { target: { value: '7001' } });
  fireEvent.change(screen.getByLabelText('WhatsApp number'), { target: { value: '8001' } });
  await act(async () => { fireEvent.click(screen.getByRole('button', { name: 'Connect selected number' })); });
}
async function openFirst() {
  render(<ConnectWhatsAppPage />);
  fireEvent.click(await screen.findByRole('button', { name: /Connect via Facebook/ }));
  await facebook();
}
beforeEach(() => {
  discoverReply = () => Response.json({ connection_id: 'h', wabas: ACCOUNTS, refresh: false });
  callbackReply = () => Response.json({ connection_status: 'active', phone_number: '+2348000000000', refreshed: false });
});
afterEach(() => { document.getElementById('facebook-jssdk')?.remove(); Reflect.deleteProperty(window, 'FB'); });

describe('connect page, open for this shop', () => {
  beforeEach(() => { statusReply = async () => Response.json(OPEN); });

  it('two choices only: what is needed, who bills, and the quiet-time warning; no coexistence, no promise to leave or change', async () => {
    const { container } = render(<ConnectWhatsAppPage />);
    await screen.findByRole('button', { name: /Connect via Facebook/ });
    for (const text of [
      'A new SIM with a number that has never had WhatsApp. You can’t use the WhatsApp app on this number.',
      'A Facebook business account.',
      'A card on your Meta account. Meta bills you for WhatsApp messages. Waaiio charges no WhatsApp message fee.',
      'Connect at a quiet time. After you connect, customers you are chatting with now may miss your replies until they message your new number.',
    ]) expect(screen.getByText(text)).toBeTruthy();
    expect(container.textContent).not.toMatch(/coexistence|Google Voice|Landline|Coming soon|leave|different number|approved by Meta/i);
    expect(vi.mocked(fetch).mock.calls.map(c => String(c[0])).some(u => u.includes('readiness'))).toBe(false);
  });

  it('says how Meta\'s window ends (it has no Return to Waaiio button), until the number is being chosen', async () => {
    const FINISH = "When Facebook shows Finish, press it. The window will close and you'll come back here to choose your number.";
    render(<ConnectWhatsAppPage />);
    fireEvent.click(await screen.findByRole('button', { name: /Connect via Facebook/ }));
    expect(await screen.findByText(FINISH)).toBeTruthy();
    await facebook();
    await screen.findByLabelText('WhatsApp account');
    expect(screen.queryByText(FINISH)).toBeNull();
  });

  it('connects the chosen number and says so', async () => {
    await openFirst();
    await choose();
    expect(await screen.findByText('WhatsApp Connected!')).toBeTruthy();
    expect(JSON.parse(String(sent('/callback')[0][1]!.body))).toEqual({ business_id: 'biz-1', connection_id: 'h', waba_id: '7001', phone_number_id: '8001' });
  });

  it.each([
    [409, 'This number is already used on Waaiio. Choose another one.'],
    [422, 'Meta needs your number’s existing PIN. Reset it in WhatsApp Manager, then try again.'],
    [503, 'Connecting your own WhatsApp number is coming soon. Nothing has changed for your shop.'],
  ])('a refusal (%i) is shown as it is, and a new Meta sign-in is needed', async (status, message) => {
    callbackReply = () => Response.json({ code: 'x', message }, { status });
    await openFirst();
    await choose();
    expect((await screen.findByRole('alert')).textContent).toBe(message);
    expect(screen.queryByLabelText('WhatsApp account')).toBeNull();
    expect((screen.getByRole('button', { name: 'Connect with Facebook' }) as HTMLButtonElement).disabled).toBe(false);
    expect(screen.queryByText('WhatsApp Connected!')).toBeNull();
  });

  it('a refusal before the Meta sign-in was used keeps the choice, so it can be tried again', async () => {
    callbackReply = () => Response.json({ code: 'too_many_tries', message: 'Too many tries. Please wait and try again.', keep: true }, { status: 429 });
    await openFirst();
    await choose();
    expect((await screen.findByRole('alert')).textContent).toBe('Too many tries. Please wait and try again.');
    callbackReply = () => Response.json({ connection_status: 'active', phone_number: '+2348000000000' });
    await act(async () => { fireEvent.click(screen.getByRole('button', { name: 'Connect selected number' })); });
    expect(await screen.findByText('WhatsApp Connected!')).toBeTruthy();
    expect(sent('/discover')).toHaveLength(1);
  });

  it('a lost answer is settled by the server: connected shows the number, otherwise an error', async () => {
    callbackReply = () => { statusReply = async () => Response.json({ ...OPEN, available: false, refresh: true, active_channel: CHANNEL }); throw new Error('lost'); };
    await openFirst();
    await choose();
    expect(await screen.findByText(CHANNEL.phone_number)).toBeTruthy();
    expect(screen.queryByRole('alert')).toBeNull();
    cleanup();
    statusReply = async () => Response.json(OPEN);
    callbackReply = () => { throw new Error('lost'); };
    await openFirst();
    await choose();
    expect((await screen.findByRole('alert')).textContent).toMatch(/Unable to confirm the connection/);
  });

  it('a sign-in that is cancelled or refused changes nothing', async () => {
    render(<ConnectWhatsAppPage />);
    fireEvent.click(await screen.findByRole('button', { name: /Connect via Facebook/ }));
    await facebook({});
    expect((await screen.findByRole('alert')).textContent).toBe('Cancelled.');
    expect(sent('/discover')).toEqual([]);
    discoverReply = () => Response.json({ message: 'Too many tries. Please wait and try again.' }, { status: 429 });
    await facebook();
    expect((await screen.findByRole('alert')).textContent).toBe('Too many tries. Please wait and try again.');
    discoverReply = () => new Response('<html>', { status: 502 });
    await facebook();
    await waitFor(() => expect(screen.getByRole('alert').textContent).toBe('Failed. Try again.'));
    expect(sent('/callback')).toEqual([]);
  });

  it('a shop that cannot connect here sees why, and no way to start', async () => {
    statusReply = async () => Response.json({ ...OPEN, refusal: 'Messaging is paused for your shop. Please contact Waaiio support.' });
    render(<ConnectWhatsAppPage />);
    expect((await screen.findByRole('status')).textContent).toBe('Messaging is paused for your shop. Please contact Waaiio support.');
    expect(screen.getAllByRole('button').map(b => b.textContent)).toEqual(['Back to Dashboard']);
  });

  it('a failed attempt shows its words above the choice', async () => {
    statusReply = async () => Response.json({ ...OPEN, candidate: { ...ATTEMPT, status: 'failed', attempt: null, failure_message: 'Meta couldn’t link this number to Waaiio. Please try again.' } });
    render(<ConnectWhatsAppPage />);
    expect(await screen.findByText('Meta couldn’t link this number to Waaiio. Please try again.')).toBeTruthy();
    expect(await screen.findByRole('button', { name: /Connect via Facebook/ })).toBeTruthy();
  });

  it.each(['pending', 'validating', 'ready'])('an own-number attempt that is %s: in progress, with a time; never the authenticator screen', async status => {
    statusReply = async () => Response.json({ ...OPEN, candidate: { ...ATTEMPT, status, attempt: 'open', retry_at: '2026-11-30T12:34:00Z' } });
    render(<ConnectWhatsAppPage />);
    expect(await screen.findByText('Facebook connection in progress')).toBeTruthy();
    expect(screen.getByText(/If it doesn’t finish, you can try again after .*\d{1,2}[:.]\d{2}/)).toBeTruthy();
    expect(screen.queryByText('Verify Your Identity')).toBeNull();
    statusReply = async () => Response.json({ ...OPEN, candidate: { ...ATTEMPT, status, attempt: 'ended', failure_message: 'This took too long. Please connect with Facebook again.' } });
    fireEvent.click(screen.getByRole('button', { name: 'Check again' }));
    expect(await screen.findByText('This took too long. Please connect with Facebook again.')).toBeTruthy();
    expect(await screen.findByRole('button', { name: /Connect via Facebook/ })).toBeTruthy();
  });

  it('an old attempt that cannot end is sent to support', async () => {
    statusReply = async () => Response.json({ ...OPEN, refusal: 'Your number can’t be connected here. Please contact Waaiio support.', candidate: { ...ATTEMPT, own: false, status: 'validating', attempt: 'stuck' } });
    render(<ConnectWhatsAppPage />);
    expect((await screen.findByRole('status')).textContent).toBe('Your number can’t be connected here. Please contact Waaiio support.');
    expect(screen.queryByText('Facebook connection in progress')).toBeNull();
  });
});

describe('connect page, the shop has its own number', () => {
  const CONNECTED = { available: false, refresh: true, refusal: null, email_step: false, active_channel: CHANNEL, candidate: null };
  beforeEach(() => {
    statusReply = async () => Response.json(CONNECTED);
    discoverReply = () => Response.json({ connection_id: 'h', wabas: ACCOUNTS, refresh: true });
    callbackReply = () => Response.json({ connection_status: 'active', refreshed: true });
  });

  it('Reconnect needs no choice: the same number, no code, no email step; no way to a different number', async () => {
    render(<ConnectWhatsAppPage />);
    expect((await screen.findAllByRole('button')).map(b => b.textContent)).toEqual(['Reconnect', 'Back to Dashboard']);
    expect(document.querySelector('script[src*="facebook"]')).toBeNull(); // not loaded until asked
    fireEvent.click(screen.getByRole('button', { name: 'Reconnect' }));
    expect(await screen.findByRole('button', { name: 'Connect with Facebook' })).toBeTruthy();
    expect(screen.queryByText(/When Facebook shows Finish/)).toBeNull(); // no chooser follows a Reconnect
    await facebook();
    expect(await screen.findByText('Your number was reconnected.')).toBeTruthy();
    expect(JSON.parse(String(sent('/callback')[0][1]!.body))).toEqual({ business_id: 'biz-1', connection_id: 'h', waba_id: '7001', phone_number_id: '8001' });
    expect(screen.getByText(CHANNEL.phone_number)).toBeTruthy();
    expect(screen.queryByText('WhatsApp Connected!')).toBeNull();
    expect(sent('/notice-email')).toEqual([]);
  });

  it.each(['That isn’t the number your shop uses. Choose the same number again.', 'Leave this number first, then connect it again.'])('wrong number: %s', async message => {
    discoverReply = () => Response.json({ message }, { status: 409 });
    render(<ConnectWhatsAppPage />);
    fireEvent.click(await screen.findByRole('button', { name: 'Reconnect' }));
    await facebook();
    expect((await screen.findByRole('alert')).textContent).toBe(message);
    expect(sent('/callback')).toEqual([]);
    expect(screen.getByText(CHANNEL.phone_number)).toBeTruthy();
  });

  it('a refused or lost refresh keeps the card and shows why', async () => {
    callbackReply = () => Response.json({ message: 'Meta couldn’t link this number to Waaiio. Please try again.' }, { status: 422 });
    render(<ConnectWhatsAppPage />);
    fireEvent.click(await screen.findByRole('button', { name: 'Reconnect' }));
    await facebook();
    expect((await screen.findByRole('alert')).textContent).toMatch(/couldn’t link this number/);
    callbackReply = () => { throw new Error('lost'); };
    await facebook();
    await waitFor(() => expect(screen.getByRole('alert').textContent).toMatch(/Unable to confirm the connection/));
    expect(screen.getByText(CHANNEL.phone_number)).toBeTruthy();
    expect(screen.queryByText('Your number was reconnected.')).toBeNull();
  });

  it('a shop that may not reconnect sees why, under its card', async () => {
    statusReply = async () => Response.json({ ...CONNECTED, refresh: false, refusal: 'Messaging is paused for your shop. Please contact Waaiio support.' });
    render(<ConnectWhatsAppPage />);
    expect((await screen.findByText('Messaging is paused for your shop. Please contact Waaiio support.')).getAttribute('role')).toBe('status');
    expect(screen.getByText(CHANNEL.phone_number)).toBeTruthy();
    expect(screen.getAllByRole('button').map(b => b.textContent)).toEqual(['Back to Dashboard']);
  });

  it('switching shop in the middle of a reconnect shows only the second shop', async () => {
    let answer!: (r: Response) => void;
    callbackReply = () => new Promise(r => { answer = r; });
    const view = render(<ConnectWhatsAppPage />);
    fireEvent.click(await screen.findByRole('button', { name: 'Reconnect' }));
    await facebook();
    shop.id = 'biz-2';
    statusReply = async () => Response.json({ ...CONNECTED, active_channel: { ...CHANNEL, phone_number: '2349999999999' } });
    view.rerender(<ConnectWhatsAppPage />);
    expect(await screen.findByText('2349999999999')).toBeTruthy();
    statusReply = async () => Response.json(CONNECTED);
    await act(async () => { answer(Response.json({ connection_status: 'active', refreshed: true })); });
    await act(async () => { await new Promise(r => setTimeout(r, 20)); });
    expect(screen.getByText('2349999999999')).toBeTruthy();
    expect(screen.queryByText(CHANNEL.phone_number)).toBeNull();
    expect(screen.queryByText('Your number was reconnected.')).toBeNull();
    expect(JSON.parse(String(sent('/callback')[0][1]!.body)).business_id).toBe('biz-1');
  });

  it.each([['refresh not allowed', { refresh: false }], ['refresh not a boolean', { refresh: 'true' }]])('%s: the card only', async (_n, over) => {
    statusReply = async () => Response.json({ ...CONNECTED, ...over });
    render(<ConnectWhatsAppPage />);
    await screen.findByText(CHANNEL.phone_number);
    expect(screen.getAllByRole('button').map(b => b.textContent)).toEqual(['Back to Dashboard']);
  });
});

describe('connect page: light, dark, phone width and keyboard, in every state', () => {
  const STATES: [string, Record<string, unknown>][] = [
    ['coming soon', { ...OPEN, available: false, email_step: false }],
    ['choice', OPEN],
    ['refused', { ...OPEN, refusal: 'Why' }],
    ['in progress', { ...OPEN, candidate: { ...ATTEMPT, status: 'validating', attempt: 'open', retry_at: '2026-11-30T12:34:00Z' } }],
    ['failed before', { ...OPEN, candidate: { ...ATTEMPT, status: 'failed', failure_message: 'Words' } }],
    ['connected', { ...OPEN, available: false, refresh: true, active_channel: CHANNEL }],
    ['error', { __status: 500 }],
  ];
  it.each(STATES)('%s', async (_name, body) => {
    statusReply = async () => Response.json(body, { status: (body.__status as number) ?? 200 });
    const { container } = render(<ConnectWhatsAppPage />);
    await screen.findByRole('heading', { level: 1 });
    if (_name === 'choice') await screen.findByRole('button', { name: /Connect via Facebook/ });
    // One heading, and it is readable on a dark page.
    expect(screen.getAllByRole('heading', { level: 1 })).toHaveLength(1);
    for (const el of container.querySelectorAll<HTMLElement>('[class]')) {
      const c = el.getAttribute('class') ?? '';
      const words = [...el.childNodes].some(n => n.nodeType === 3 && n.textContent!.trim());
      if (words && /(^|\s)text-(gray|amber|red|blue|green)-(5|6|7|8|9)00(\s|$)/.test(c) && !/Coming soon/.test(el.textContent ?? '')) expect(c, el.textContent ?? '').toMatch(/dark:text-/);
      if (/(^|\s)bg-(white|amber-50|red-50|blue-50|green-50)(\/\d+)?(\s|$)/.test(c)) expect(c).toMatch(/dark:bg-/);
      // Nothing is wider than a phone.
      expect(c).not.toMatch(/(^|\s)(min-w-\[|w-\[\d{3,}px|whitespace-nowrap)/);
    }
    expect(container.firstElementChild!.className).toMatch(/max-w-lg/);
    // Every control is a real button or link, reachable by keyboard and with words.
    for (const el of container.querySelectorAll<HTMLElement>('button, a, select, input')) {
      expect(el.tabIndex).toBe(0);
      expect(within(el.parentElement!).getAllByRole(el.tagName === 'A' ? 'link' : 'button').length).toBeGreaterThan(0);
      expect(el.textContent!.trim()).not.toBe('');
    }
    expect(container.querySelector('[onclick], div[role="button"]')).toBeNull();
  });
  it('the number choice has labels, works by keyboard and wraps its buttons', async () => {
    statusReply = async () => Response.json(OPEN);
    await openFirst();
    const account = await screen.findByLabelText('WhatsApp account') as HTMLSelectElement;
    account.focus();
    expect(document.activeElement).toBe(account);
    for (const name of ['WhatsApp account', 'WhatsApp number']) expect(screen.getByLabelText(name).className).toMatch(/w-full.*dark:bg-/);
    const connect = screen.getByRole('button', { name: 'Connect selected number' }) as HTMLButtonElement;
    expect(connect.disabled).toBe(true);
    expect(connect.parentElement!.className).toContain('flex-wrap');
  });
});

describe('connect page, available: the owner confirms an email first', () => {
  const facebook = () => screen.queryByRole('button', { name: /Connect via Facebook/ });
  const APPROVED = 'Add and confirm an email first, so we can tell you if your number changes.';
  beforeEach(() => { statusReply = async () => Response.json({ available: true, active_channel: null, candidate: null }); });

  it('no way to connect until the code is confirmed; a wrong code shows the server text', async () => {
    const calls: unknown[] = [];
    emailReply = async init => {
      if (!init?.method) return Response.json({ state: 'needed', email: 'owner@test.example' });
      const body = JSON.parse(String(init.body));
      calls.push(body);
      if (body.action === 'send') return Response.json({ challengeId: 'id-1', email: 'owner@test.example' });
      return body.code === '123456' ? Response.json({ state: 'confirmed' }) : Response.json({ error: 'Wrong code text' }, { status: 400 });
    };
    render(<ConnectWhatsAppPage />);
    expect(await screen.findByText(APPROVED)).toBeTruthy();
    expect(screen.getByText('owner@test.example')).toBeTruthy();
    expect(facebook()).toBeNull();
    expect(calls).toEqual([]); // nothing is sent before the owner asks
    fireEvent.click(screen.getByRole('button', { name: 'Send code' }));
    const input = await screen.findByLabelText('Code from the email') as HTMLInputElement;
    const confirm = screen.getByRole('button', { name: 'Confirm email' }) as HTMLButtonElement;
    expect(confirm.disabled).toBe(true);
    fireEvent.change(input, { target: { value: '99 99x99' } });
    expect(input.value).toBe('999999');
    fireEvent.click(confirm);
    expect((await screen.findByRole('alert')).textContent).toBe('Wrong code text');
    expect(facebook()).toBeNull();
    fireEvent.change(input, { target: { value: '123456' } });
    fireEvent.click(confirm);
    await waitFor(() => expect(facebook()).toBeTruthy());
    expect(screen.queryByText(APPROVED)).toBeNull();
    expect(calls).toEqual([
      { action: 'send' }, { action: 'verify', code: '999999', challengeId: 'id-1' }, { action: 'verify', code: '123456', challengeId: 'id-1' },
    ]);
  });

  it('a code that could not be sent shows the reason and no code box', async () => {
    emailReply = async init => (init?.method ? Response.json({ error: 'Not sent' }, { status: 503 }) : Response.json({ state: 'needed', email: 'a@b.example' }));
    render(<ConnectWhatsAppPage />);
    fireEvent.click(await screen.findByRole('button', { name: 'Send code' }));
    expect((await screen.findByRole('alert')).textContent).toBe('Not sent');
    expect(screen.queryByLabelText('Code from the email')).toBeNull();
  });

  it('an account with no email is pointed to Settings', async () => {
    emailReply = async () => Response.json({ state: 'no_email', email: null });
    render(<ConnectWhatsAppPage />);
    expect(await screen.findByText(APPROVED)).toBeTruthy();
    expect(screen.getByRole('link', { name: 'Add an email in Settings' }).getAttribute('href')).toBe('/dashboard/settings?tab=account');
    expect(facebook()).toBeNull();
    expect(screen.queryByRole('button', { name: 'Send code' })).toBeNull();
  });

  it.each([
    ['server error', async () => Response.json({ state: 'confirmed' }, { status: 503 })],
    ['network failure', async () => { throw new Error('offline'); }],
    ['unknown state', async () => Response.json({ state: 'something' })],
    ['no state', async () => Response.json({})],
    ['not JSON', async () => new Response('<html>')],
  ] as const)('stays closed: %s', async (_n, reply) => {
    emailReply = reply as typeof emailReply;
    render(<ConnectWhatsAppPage />);
    await waitFor(() => expect(vi.mocked(fetch).mock.calls.map(c => c[0])).toContain('/api/account/notice-email'));
    await new Promise(r => setTimeout(r, 20));
    expect(facebook()).toBeNull();
  });

  it('a failed read can be tried again', async () => {
    emailReply = async () => { throw new Error('offline'); };
    render(<ConnectWhatsAppPage />);
    const again = await screen.findByRole('button', { name: 'Try again' });
    emailReply = async () => Response.json({ state: 'confirmed', email: 'a@b.example' });
    fireEvent.click(again);
    await waitFor(() => expect(facebook()).toBeTruthy());
  });

  it.each([['confirm_new', 'Send code'], ['waiting', null]] as const)('%s: the confirmed email still lets the owner connect', async (state, button) => {
    emailReply = async () => Response.json({ state, email: 'new@test.example' });
    render(<ConnectWhatsAppPage />);
    await waitFor(() => expect(facebook()).toBeTruthy());
    expect(!!screen.queryByRole('button', { name: 'Send code' })).toBe(button !== null);
  });
});

describe('connect page, coming soon with the env switch on: the owner can confirm early, and nothing else opens', () => {
  const OFF = { available: false, email_step: true, active_channel: null, candidate: null };
  const closed = () => {
    expect(screen.getByText('Coming soon')).toBeTruthy();
    expect(screen.queryByRole('button', { name: /Facebook/ })).toBeNull();
    expect(document.getElementById('facebook-jssdk')).toBeNull();
  };
  beforeEach(() => { statusReply = async () => Response.json(OFF); });

  it('code sent, entered and confirmed, with no way to connect before or after', async () => {
    emailReply = async init => {
      if (!init?.method) return Response.json({ state: 'needed', email: 'owner@test.example' });
      return JSON.parse(String(init.body)).action === 'send'
        ? Response.json({ challengeId: 'id-1', email: 'owner@test.example' }) : Response.json({ state: 'confirmed' });
    };
    render(<ConnectWhatsAppPage />);
    fireEvent.click(await screen.findByRole('button', { name: 'Send code' }));
    closed();
    fireEvent.change(await screen.findByLabelText('Code from the email'), { target: { value: '123456' } });
    fireEvent.click(screen.getByRole('button', { name: 'Confirm email' }));
    await waitFor(() => expect(screen.queryByLabelText('Code from the email')).toBeNull());
    closed();
    expect(screen.getAllByRole('button').map(b => b.textContent)).toEqual(['Back to Dashboard']);
  });

  it('an email already confirmed shows nothing more, and a failed read opens nothing', async () => {
    const view = render(<ConnectWhatsAppPage />);
    await waitFor(() => expect(vi.mocked(fetch).mock.calls.map(c => c[0])).toContain('/api/account/notice-email'));
    expect(screen.getAllByRole('button').map(b => b.textContent)).toEqual(['Back to Dashboard']);
    view.unmount();
    emailReply = async () => { throw new Error('offline'); };
    render(<ConnectWhatsAppPage />);
    await screen.findByRole('button', { name: 'Try again' });
    closed();
  });

  it('a status call that fails shows no email step', async () => {
    statusReply = async () => Response.json(OFF, { status: 500 });
    render(<ConnectWhatsAppPage />);
    await screen.findByRole('alert');
    expect(vi.mocked(fetch).mock.calls.map(c => c[0])).not.toContain('/api/account/notice-email');
  });

  it('a shop that already has its own number keeps its card and gets no email step', async () => {
    statusReply = async () => Response.json({ ...OFF, active_channel: { id: 'a', phone_number: '+2348000000000', display_name: 'Shop', connection_status: 'active', connection_method: 'embedded_signup' } });
    render(<ConnectWhatsAppPage />);
    await screen.findByText('+2348000000000');
    expect(vi.mocked(fetch).mock.calls.map(c => c[0])).not.toContain('/api/account/notice-email');
  });
});
