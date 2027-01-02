// @vitest-environment jsdom
/**
 * Own number S4 part B, rendered (AC5): the "Your WhatsApp number" card (C8), the connect page words and help
 * line (D2–D24, I5), the number chooser (D12–D13) and Growth campaigns hidden on an own number (I7).
 * Off = today's words; open = the switch is on. The switch itself stays off in production.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import type { ReactNode } from 'react';

const shop = vi.hoisted(() => ({ id: 'biz-1', country_code: 'US' as string | null, bot_code: 'SHOP1' }));
const router = vi.hoisted(() => ({ push: vi.fn(), replace: vi.fn() }));
vi.mock('@/components/dashboard/DashboardProvider', () => ({ useBusiness: () => ({ ...shop, name: 'Merchant' }) }));
vi.mock('next/navigation', () => ({ useRouter: () => router }));
vi.mock('next/link', () => ({ default: ({ children, href, className }: { children: ReactNode; href: string; className?: string }) => <a href={href} className={className}>{children}</a> }));
vi.mock('@/components/dashboard/PageHelp', () => ({ PageHelp: () => null }));
vi.mock('@/lib/supabase/client', () => {
  // Every query answers "nothing", whatever its shape.
  const chain: any = new Proxy({}, { get: (_t, key) => key === 'then'
    ? (resolve: (value: unknown) => void) => resolve({ data: null, count: 0, error: null })
    : () => chain });
  return { createClient: () => chain };
});
import { YourWhatsAppNumberCard } from '@/components/whatsapp/YourWhatsAppNumberCard';
import ConnectWhatsAppPage from '@/app/dashboard/whatsapp/connect/page';
import { EmbeddedSignupSelection } from '@/components/whatsapp/EmbeddedSignupSelection';
import GrowthOverviewPage from '@/app/dashboard/growth/page';
import GrowthCampaignsPage from '@/app/dashboard/growth/campaigns/page';
import { botCodeWords } from '@/lib/own-number-setup-words';

let status: () => Promise<Response>;
let everyone: boolean;
let inUse: boolean;
beforeEach(() => {
  shop.id = 'biz-1'; shop.country_code = 'US'; everyone = false; inUse = false;
  router.push.mockReset(); router.replace.mockReset();
  vi.stubEnv('NEXT_PUBLIC_META_APP_ID', 'app-1');
  vi.stubEnv('NEXT_PUBLIC_META_EMBEDDED_SIGNUP_CONFIG_ID', 'config-1');
  vi.stubGlobal('fetch', vi.fn(async (url: string) => {
    if (url.includes('connection-status')) return status();
    if (url.includes('/api/own-number/open')) return Response.json({ open: everyone });
    if (url.includes('/api/own-number/in-use')) return Response.json({ in_use: inUse });
    if (url === '/api/account/notice-email') return Response.json({ state: 'confirmed', email: 'owner@test.example' });
    throw new Error('Unexpected URL ' + url);
  }));
});
afterEach(() => { cleanup(); vi.unstubAllEnvs(); vi.unstubAllGlobals(); });

const own = { id: 'a', phone_number: '+2348000000000', display_name: 'Shop', connection_status: 'active', connection_method: 'embedded_signup' };

describe('C8: "Your WhatsApp number" card', () => {
  const shared = (available: boolean) => async () => Response.json({ available, refresh: false, active_channel: null });

  it('shared, switch off: coming soon, no button', async () => {
    status = shared(false);
    render(<YourWhatsAppNumberCard businessId="biz-1" />);
    expect(await screen.findByText("You're on Waaiio's shared number. Your own number is coming soon.")).toBeTruthy();
    expect(screen.queryByRole('link')).toBeNull();
  });

  it('one-shop live test (connecting on for this shop, not open to everyone): off words, button usable', async () => {
    status = shared(true);
    render(<YourWhatsAppNumberCard businessId="biz-1" />);
    expect(await screen.findByText("You're on Waaiio's shared number. Your own number is coming soon.")).toBeTruthy();
    expect(screen.queryByText(/You can connect your own/)).toBeNull();
    expect(screen.getByRole('link', { name: 'Connect my own number' }).getAttribute('href')).toBe('/dashboard/whatsapp/connect');
  });

  it('shared, open to everyone: the open line and Connect my own number', async () => {
    everyone = true; status = shared(true);
    render(<YourWhatsAppNumberCard businessId="biz-1" />);
    expect(await screen.findByText("You're on Waaiio's shared number. You can connect your own.")).toBeTruthy();
    expect(screen.getByRole('link', { name: 'Connect my own number' }).getAttribute('href')).toBe('/dashboard/whatsapp/connect');
  });

  it.each([false, true])('own number (refresh offered), open=%s: the number and Reconnect', async isOpen => {
    everyone = isOpen;
    status = async () => Response.json({ available: false, refresh: true, active_channel: own });
    render(<YourWhatsAppNumberCard businessId="biz-1" />);
    expect(await screen.findByText("You're on your own number, +2348000000000.")).toBeTruthy();
    expect(screen.getByRole('link', { name: 'Reconnect' }).getAttribute('href')).toBe('/dashboard/whatsapp/connect');
  });

  it('own number in use, no refresh: the number, no Reconnect', async () => {
    inUse = true;
    status = async () => Response.json({ available: false, refresh: false, active_channel: own });
    render(<YourWhatsAppNumberCard businessId="biz-1" />);
    expect(await screen.findByText("You're on your own number, +2348000000000.")).toBeTruthy();
    expect(screen.queryByRole('link')).toBeNull();
  });

  it('a dedicated row that is not the shop\'s own number: no card', async () => {
    status = async () => Response.json({ available: false, refresh: false, active_channel: { ...own, connection_method: 'waaiio_hosted' } });
    const { container } = render(<YourWhatsAppNumberCard businessId="biz-1" />);
    await waitFor(() => expect(vi.mocked(fetch).mock.calls.some(call => String(call[0]).includes('/in-use'))).toBe(true));
    await new Promise(resolve => setTimeout(resolve, 0));
    expect(container.innerHTML).toBe('');
  });

  it.each([404, 401, 503])('not the owner, or unreadable (%s): no card at all', async code => {
    status = async () => Response.json({ error: 'x' }, { status: code });
    const { container } = render(<YourWhatsAppNumberCard businessId="biz-1" />);
    await waitFor(() => expect(vi.mocked(fetch)).toHaveBeenCalled());
    await new Promise(resolve => setTimeout(resolve, 0));
    expect(container.innerHTML).toBe('');
  });
});

describe('C9: Bot Code lines', () => {
  it('off keeps today\'s link line and adds nothing', () => {
    expect(botCodeWords(false)).toEqual({ ownNumberCode: null, link: 'This link stays the same even if your connected WhatsApp number changes.' });
  });
  it('open: approved lines', () => {
    expect(botCodeWords(true)).toEqual({
      ownNumberCode: "Customers don't need this code on your own number.",
      link: 'This link stays the same even if your WhatsApp number changes.',
    });
  });
});

describe('connect page (D2–D24, I5)', () => {
  it('one-shop live test (connecting on for this shop only): today\'s words, Facebook choice usable', async () => {
    status = async () => Response.json({ available: true, active_channel: null, candidate: null });
    const { container } = render(<ConnectWhatsAppPage />);
    expect(await screen.findByText('Connect Your WhatsApp Number')).toBeTruthy();
    const choice = await screen.findByRole('button', { name: /Connect via Facebook/ });
    expect((choice as HTMLButtonElement).disabled).toBe(false);
    fireEvent.click(choice);
    expect(await screen.findByRole('button', { name: 'Connect with Facebook' })).toBeTruthy();
    expect(container.textContent).not.toContain('An email you confirm with a code we send.');
    expect(container.textContent).not.toContain('Keep a phone you use as your business phone');
  });

  it('open to everyone: approved words, the confirmed-email and phone lines', async () => {
    everyone = true;
    status = async () => Response.json({ available: true, active_channel: null, candidate: null });
    const { container } = render(<ConnectWhatsAppPage />);
    expect(await screen.findByText('Connect your own number')).toBeTruthy();
    for (const text of [
      'Customers will message your shop on its own WhatsApp number.',
      'Connect your number through Facebook',
      'Meta links your number to Waaiio. It stays on your Meta account.',
      'Customers message your number and your bot replies',
      'An email you confirm with a code we send.',
      'Your Waaiio plan and transaction fees still apply. WhatsApp alerts Waaiio sends you, and SMS, are charged as before.',
      'Keep a phone you use as your business phone, not this number.',
    ]) expect(screen.getByText(text)).toBeTruthy();
    expect(await screen.findByText("Use a new number that has never had WhatsApp, for example a new SIM. A number that already has WhatsApp or WhatsApp Business won't connect.")).toBeTruthy();
    expect(screen.getByText("Sign in to Facebook and follow Meta's steps.")).toBeTruthy();
    expect(container.textContent).not.toMatch(/dedicated|Embedded Signup|Waaiio's WhatsApp platform|handles everything/);
  });

  it.each([
    ['NG', 'https://wa.me/2349066270361?'],
    ['ng', 'https://wa.me/2349066270361?'],
    ['US', 'https://wa.me/15712746425?'],
    ['GH', 'https://wa.me/15712746425?'],
    ['GB', 'https://wa.me/15712746425?'],
    [null, 'https://wa.me/15712746425?'],
  ])('help for country %s opens the right team line, same button and text', async (country, prefix) => {
    shop.country_code = country;
    status = async () => Response.json({ available: true, active_channel: null, candidate: null });
    render(<ConnectWhatsAppPage />);
    const help = await screen.findByRole('link', { name: /Chat with Support on WhatsApp/ });
    const href = help.getAttribute('href')!;
    expect(href.startsWith(prefix)).toBe(true);
    expect(href).toContain('text=Hi%2C%20I%20need%20help%20connecting%20my%20WhatsApp%20number%20to%20Waaiio');
    expect(href).not.toContain('12029226251');
  });

  it('connected own number, switch off: today\'s words', async () => {
    status = async () => Response.json({ available: false, refresh: true, active_channel: { ...own, connection_status: 'verifying' }, candidate: { id: 'c', status: 'pending', connection_source: 'embedded_signup', own: true, attempt: 'open' } });
    const { container } = render(<ConnectWhatsAppPage />);
    expect(await screen.findByText('Your business has a dedicated WhatsApp number.')).toBeTruthy();
    expect(screen.getByText('embedded signup')).toBeTruthy();
    expect(container.textContent).toContain('This typically takes a few minutes to 24 hours.');
    expect(screen.getByText('New WhatsApp connection in progress')).toBeTruthy();
  });

  it('connected own number, open to everyone: approved words', async () => {
    everyone = true;
    status = async () => Response.json({ available: false, refresh: true, active_channel: { ...own, connection_status: 'verifying' }, candidate: { id: 'c', status: 'pending', connection_source: 'embedded_signup', own: true, attempt: 'open' } });
    const { container } = render(<ConnectWhatsAppPage />);
    expect(await screen.findByText('Your shop uses its own WhatsApp number.')).toBeTruthy();
    expect(screen.getByText('Facebook')).toBeTruthy();
    expect(screen.getByText('Meta is reviewing your display name.')).toBeTruthy();
    expect(container.textContent).not.toContain('24 hours');
    expect(screen.getByText('A new number is being connected')).toBeTruthy();
  });

  it('an older set-up shows "Set up by Waaiio" when open', async () => {
    everyone = true;
    status = async () => Response.json({ available: false, refresh: false, active_channel: { ...own, connection_method: 'waaiio_hosted' }, candidate: null });
    render(<ConnectWhatsAppPage />);
    expect(await screen.findByText('Set up by Waaiio')).toBeTruthy();
  });
});

describe('D12–D13: choosing the number', () => {
  const accounts = [
    { waba_id: '7001', waba_name: 'Shop', phones: [] },
    { waba_id: '7002', waba_name: 'Shop', phones: [] },
    { waba_id: '7003', waba_name: 'Other', phones: [] },
  ];
  it('off: today\'s words and ids', () => {
    render(<EmbeddedSignupSelection accounts={accounts} busy={false} onConfirm={vi.fn()} onCancel={vi.fn()} />);
    expect(screen.getByText(/Meta manages your WhatsApp account and billing settings/)).toBeTruthy();
    expect(screen.getByRole('option', { name: 'Other (7003)' })).toBeTruthy();
    fireEvent.change(screen.getByLabelText('WhatsApp account'), { target: { value: '7003' } });
    expect(screen.getByRole('status').textContent).toBe('No numbers were shared for this account. Cancel and reconnect with Meta to add or share a number.');
  });
  it('open: approved words; the id only where two names match', () => {
    render(<EmbeddedSignupSelection open accounts={accounts} busy={false} onConfirm={vi.fn()} onCancel={vi.fn()} />);
    expect(screen.getByText("Your WhatsApp account stays yours, and Meta bills you for messages. Connecting it doesn't move it to Waaiio.")).toBeTruthy();
    expect(screen.getByText('Choose the number for this business')).toBeTruthy();
    expect(screen.getByRole('option', { name: 'Shop (7001)' })).toBeTruthy();
    expect(screen.getByRole('option', { name: 'Shop (7002)' })).toBeTruthy();
    expect(screen.getByRole('option', { name: 'Other' })).toBeTruthy();
    fireEvent.change(screen.getByLabelText('WhatsApp account'), { target: { value: '7003' } });
    expect(screen.getByRole('status').textContent).toBe("We can't see a number on this account. Cancel, connect with Facebook again, and add or share one.");
  });
});

describe('I7: Growth campaigns hidden on an own number', () => {
  it('shared shop: Create Campaign link and page as today', async () => {
    render(<GrowthOverviewPage />);
    expect(await screen.findByRole('link', { name: 'Create Campaign' })).toBeTruthy();
    cleanup();
    render(<GrowthCampaignsPage />);
    await waitFor(() => expect(vi.mocked(fetch).mock.calls.some(call => String(call[0]).includes('/in-use'))).toBe(true));
    expect(router.replace).not.toHaveBeenCalled();
  });
  it('the campaigns page shows nothing until the answer is known', async () => {
    let answer!: (response: Response) => void;
    vi.mocked(fetch).mockImplementation(async (url: string | URL | Request) => {
      if (String(url).includes('/in-use')) return new Promise<Response>(resolve => { answer = resolve; });
      return Response.json({});
    });
    const { container } = render(<GrowthCampaignsPage />);
    await waitFor(() => expect(answer).toBeTypeOf('function'));
    expect(container.innerHTML).toBe('');
    answer(Response.json({ in_use: false }));
    // #1776: Create Campaign is hidden (Owner decision 2027-01-02), so the page heading marks that it rendered.
    expect(await screen.findByRole('heading', { name: 'Campaigns' })).toBeTruthy();
    expect(screen.queryByText('Create Campaign')).toBeNull();
    expect(router.replace).not.toHaveBeenCalled();
  });
  it('own-number shop: no link, and the page sends the owner back to Growth', async () => {
    inUse = true;
    render(<GrowthOverviewPage />);
    await screen.findByText('No activity yet');
    await waitFor(() => expect(screen.queryByRole('link', { name: 'Create Campaign' })).toBeNull());
    cleanup();
    const { container } = render(<GrowthCampaignsPage />);
    await waitFor(() => expect(router.replace).toHaveBeenCalledWith('/dashboard/growth'));
    expect(container.innerHTML).toBe('');
  });
});
