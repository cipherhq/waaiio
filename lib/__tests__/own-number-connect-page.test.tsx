// @vitest-environment jsdom
/** Connect page while own numbers are off. */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
vi.mock('@/components/dashboard/DashboardProvider', () => ({ useBusiness: () => ({ id: 'biz-1', name: 'Merchant', country_code: 'US' }) }));
vi.mock('next/navigation', () => ({ useRouter: () => ({ push: vi.fn() }) }));
vi.mock('@/lib/supabase/client', () => ({ createClient: vi.fn() }));
import ConnectWhatsAppPage from '@/app/dashboard/whatsapp/connect/page';

let statusReply: () => Promise<Response>;
let emailReply: (init?: RequestInit) => Promise<Response>;
beforeEach(() => {
  emailReply = async () => Response.json({ state: 'confirmed', email: 'owner@test.example' });
  vi.stubEnv('NEXT_PUBLIC_META_APP_ID', 'app-1');
  vi.stubEnv('NEXT_PUBLIC_META_EMBEDDED_SIGNUP_CONFIG_ID', 'config-1');
  vi.stubGlobal('fetch', vi.fn(async (url: string, init?: RequestInit) => {
    if (url.includes('connection-status')) return statusReply();
    if (url === '/api/account/notice-email') return emailReply(init);
    if (url.includes('readiness')) return Response.json({ message: 'Not enabled' });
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
    ['500', async () => Response.json({ available: true }, { status: 500 })],
    ['401', async () => Response.json({ available: true }, { status: 401 })],
    ['network failure', async () => { throw new Error('offline'); }],
    ['not JSON', async () => new Response('<html>')],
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
    await screen.findByText('Coming soon');
    expect(vi.mocked(fetch).mock.calls.map(c => c[0])).not.toContain('/api/account/notice-email');
  });

  it('a shop that already has its own number keeps its card and gets no email step', async () => {
    statusReply = async () => Response.json({ ...OFF, active_channel: { id: 'a', phone_number: '+2348000000000', display_name: 'Shop', connection_status: 'active', connection_method: 'embedded_signup' } });
    render(<ConnectWhatsAppPage />);
    await screen.findByText('+2348000000000');
    expect(vi.mocked(fetch).mock.calls.map(c => c[0])).not.toContain('/api/account/notice-email');
  });
});
