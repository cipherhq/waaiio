// @vitest-environment jsdom
/**
 * Connect page, connect again after leaving (M596): the Facebook sign-in sets the number up, then the emailed code
 * (S7b box, action 'connect_again', target = the ready attempt) connects it. Rendered; the server is a stand-in.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
vi.mock('@/components/dashboard/DashboardProvider', () => ({ useBusiness: () => ({ id: 'biz-1', name: 'Merchant', country_code: 'US', bot_code: 'TEST-SHOP' }) }));
vi.mock('next/navigation', () => ({ useRouter: () => ({ push: vi.fn() }) }));
vi.mock('@/lib/supabase/client', () => ({ createClient: vi.fn() }));
import ConnectWhatsAppPage from '@/app/dashboard/whatsapp/connect/page';
import { CONNECT_AGAIN_WORDS } from '@/lib/own-number-setup-words';

const ATTEMPT = '11111111-1111-4111-8111-111111111111';
const ACCOUNTS = [{ waba_id: '7001', waba_name: 'Account', phones: [{ id: '8001', display_phone_number: '+2348000000000', verified_name: 'Shop', quality_rating: '' }] }];
const OPEN = { available: true, refresh: false, refusal: null, email_step: true, active_channel: null, candidate: null };
const READY = { id: ATTEMPT, connection_source: 'embedded_signup', status: 'ready', own: true, again: true, attempt: 'open', phone_number_display: '234****0000', failure_message: null, retry_at: null };

type Reply = (body: Record<string, unknown>) => Response | Promise<Response>;
let statusReply: () => Promise<Response>;
let callbackReply: Reply, codeReply: Reply, againReply: Reply;
const sent = (end: string) => vi.mocked(fetch).mock.calls.filter(c => String(c[0]).endsWith(end)).map(c => JSON.parse(String(c[1]!.body)));

beforeEach(() => {
  vi.stubEnv('NEXT_PUBLIC_META_APP_ID', 'app-1');
  vi.stubEnv('NEXT_PUBLIC_META_EMBEDDED_SIGNUP_CONFIG_ID', 'config-1');
  statusReply = async () => Response.json(OPEN);
  callbackReply = () => Response.json({ again: true, attempt_id: ATTEMPT, phone_number: '+2348000000000' });
  codeReply = body => Response.json(body.step === 'send' ? { step_up_id: 'step-1', email: 'o***@test.example' } : { confirmed: true });
  againReply = () => Response.json({ ok: true, channel_id: 'ch-1', number: '+2348000000000' });
  vi.stubGlobal('fetch', vi.fn(async (url: string, init?: RequestInit) => {
    if (url.includes('connection-status')) return statusReply();
    if (url === '/api/account/notice-email') return Response.json({ state: 'confirmed', email: 'owner@test.example' });
    if (url.endsWith('/discover')) return Response.json({ connection_id: 'h', wabas: ACCOUNTS, refresh: false });
    const body = JSON.parse(String(init!.body));
    if (url.endsWith('/callback')) return callbackReply(body);
    if (url === '/api/whatsapp/own-number-code') return codeReply(body);
    if (url === '/api/whatsapp/own-number-again') return againReply(body);
    throw new Error('Unexpected URL ' + url);
  }));
});
afterEach(() => { cleanup(); vi.unstubAllEnvs(); vi.unstubAllGlobals(); document.getElementById('facebook-jssdk')?.remove(); Reflect.deleteProperty(window, 'FB'); });

async function signInAndChoose() {
  render(<ConnectWhatsAppPage />);
  fireEvent.click(await screen.findByRole('button', { name: /Connect via Facebook/ }));
  act(() => {
    window.FB = { init: vi.fn(), login: (done: (r: object) => void) => done({ authResponse: { code: 'meta-code' } }) };
    window.fbAsyncInit();
  });
  await act(async () => { fireEvent.click(screen.getByRole('button', { name: 'Connect with Facebook' })); });
  fireEvent.change(await screen.findByLabelText('WhatsApp account'), { target: { value: '7001' } });
  fireEvent.change(screen.getByLabelText('WhatsApp number'), { target: { value: '8001' } });
  await act(async () => { fireEvent.click(screen.getByRole('button', { name: 'Connect selected number' })); });
}
async function enterCode(code = '123456') {
  await act(async () => { fireEvent.click(await screen.findByRole('button', { name: 'Send code' })); });
  fireEvent.change(await screen.findByLabelText('Code from the email'), { target: { value: code } });
  await act(async () => { fireEvent.click(screen.getByRole('button', { name: 'Confirm' })); });
}

describe('connect again: after Facebook, the emailed code connects the number', () => {
  it('asks for the code for that attempt, then connects and says so', async () => {
    await signInAndChoose();
    expect(await screen.findByText(CONNECT_AGAIN_WORDS.code)).toBeTruthy();
    // The method chooser and the Facebook button are gone while the code is asked for.
    expect(screen.queryByRole('button', { name: 'Connect with Facebook' })).toBeNull();
    expect(screen.queryByText('WhatsApp Connected!')).toBeNull();
    expect(sent('/own-number-again')).toEqual([]);
    await enterCode();
    expect(await screen.findByText('WhatsApp Connected!')).toBeTruthy();
    expect(screen.getByText('+2348000000000')).toBeTruthy();
    expect(sent('/own-number-code')).toEqual([
      { business_id: 'biz-1', step: 'send', action: 'connect_again', target_id: ATTEMPT },
      { business_id: 'biz-1', step: 'confirm', step_up_id: 'step-1', code: '123456' },
    ]);
    expect(sent('/own-number-again')).toEqual([{ business_id: 'biz-1', attempt_id: ATTEMPT, step_up_id: 'step-1' }]);
  });

  it('a first connect still connects at once, with no code', async () => {
    callbackReply = () => Response.json({ connection_status: 'active', phone_number: '+2348000000000' });
    await signInAndChoose();
    expect(await screen.findByText('WhatsApp Connected!')).toBeTruthy();
    expect(screen.queryByText(CONNECT_AGAIN_WORDS.code)).toBeNull();
    expect(sent('/own-number-code')).toEqual([]);
  });

  it('a wrong or used code: the refusal is shown and a new code can be asked for', async () => {
    againReply = () => Response.json({ code: 'step_up_invalid', error: 'That code is wrong or has expired. Check it or ask for a new one.' }, { status: 400 });
    await signInAndChoose();
    await enterCode();
    expect((await screen.findByRole('alert')).textContent).toBe('That code is wrong or has expired. Check it or ask for a new one.');
    // A fresh code step: nothing sent yet, nothing confirmed.
    expect(screen.getByRole('button', { name: 'Send code' })).toBeTruthy();
    expect(screen.queryByLabelText('Code from the email')).toBeNull();
    againReply = () => Response.json({ ok: true, channel_id: 'ch-1', number: '+2348000000000' });
    await enterCode();
    expect(await screen.findByText('WhatsApp Connected!')).toBeTruthy();
    expect(sent('/own-number-again')).toHaveLength(2);
  });

  it('a refusal a code cannot fix ends the code step and shows why', async () => {
    againReply = () => Response.json({ code: 'attempt_expired', error: 'This took too long. Please connect with Facebook again.' }, { status: 409 });
    await signInAndChoose();
    await enterCode();
    expect((await screen.findByRole('alert')).textContent).toBe('This took too long. Please connect with Facebook again.');
    expect(screen.queryByText(CONNECT_AGAIN_WORDS.code)).toBeNull();
    expect(screen.queryByRole('button', { name: 'Send code' })).toBeNull();
    expect(screen.queryByText('WhatsApp Connected!')).toBeNull();
  });

  it('a lost answer is settled by the server: connected shows the number', async () => {
    const CHANNEL = { id: 'ch-1', phone_number: '2348000000000', display_name: 'Shop', connection_status: 'active', connection_method: 'embedded_signup' };
    againReply = () => { statusReply = async () => Response.json({ ...OPEN, available: false, refresh: true, active_channel: CHANNEL }); throw new Error('lost'); };
    await signInAndChoose();
    await enterCode();
    expect(await screen.findByText(CHANNEL.phone_number)).toBeTruthy();
    expect(screen.queryByRole('alert')).toBeNull();
  });

  it('a lost answer while the attempt still waits: a new code step, with the error', async () => {
    againReply = () => { statusReply = async () => Response.json({ ...OPEN, candidate: READY }); throw new Error('lost'); };
    await signInAndChoose();
    await enterCode();
    expect((await screen.findByRole('alert')).textContent).toBe('Something went wrong. Please try again.');
    expect(await screen.findByRole('button', { name: 'Send code' })).toBeTruthy();
    expect(screen.queryByLabelText('Code from the email')).toBeNull();
  });

  it('after a reload, a ready attempt that waits for its code shows the code step again', async () => {
    statusReply = async () => Response.json({ ...OPEN, candidate: READY });
    render(<ConnectWhatsAppPage />);
    expect(await screen.findByText(CONNECT_AGAIN_WORDS.code)).toBeTruthy();
    expect(screen.queryByText('Facebook connection in progress')).toBeNull();
    await enterCode();
    await waitFor(() => expect(sent('/own-number-again')).toEqual([{ business_id: 'biz-1', attempt_id: ATTEMPT, step_up_id: 'step-1' }]));
    expect(await screen.findByText('WhatsApp Connected!')).toBeTruthy();
  });

  it('an attempt that is not an "again" one, or not ready, never shows the code step', async () => {
    for (const candidate of [{ ...READY, again: false }, { ...READY, status: 'validating' }, { ...READY, attempt: 'ended' }]) {
      statusReply = async () => Response.json({ ...OPEN, candidate });
      render(<ConnectWhatsAppPage />);
      await waitFor(() => expect(vi.mocked(fetch).mock.calls.some(c => String(c[0]).includes('connection-status'))).toBe(true));
      await act(async () => {});
      expect(screen.queryByText(CONNECT_AGAIN_WORDS.code)).toBeNull();
      cleanup();
    }
  });
});
