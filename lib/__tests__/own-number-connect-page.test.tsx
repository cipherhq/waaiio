// @vitest-environment jsdom
/** Connect page while own numbers are off. */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { cleanup, render, screen, waitFor } from '@testing-library/react';
vi.mock('@/components/dashboard/DashboardProvider', () => ({ useBusiness: () => ({ id: 'biz-1', name: 'Merchant', country_code: 'US' }) }));
vi.mock('next/navigation', () => ({ useRouter: () => ({ push: vi.fn() }) }));
vi.mock('@/lib/supabase/client', () => ({ createClient: vi.fn() }));
import ConnectWhatsAppPage from '@/app/dashboard/whatsapp/connect/page';

let statusReply: () => Promise<Response>;
beforeEach(() => {
  vi.stubEnv('NEXT_PUBLIC_META_APP_ID', 'app-1');
  vi.stubEnv('NEXT_PUBLIC_META_EMBEDDED_SIGNUP_CONFIG_ID', 'config-1');
  vi.stubGlobal('fetch', vi.fn(async (url: string) => {
    if (url.includes('connection-status')) return statusReply();
    if (url.includes('readiness')) return Response.json({ message: 'Not enabled' });
    throw new Error('Unexpected URL ' + url);
  }));
});
afterEach(() => { cleanup(); vi.unstubAllEnvs(); vi.unstubAllGlobals(); });

describe('connect page: nothing but "Coming soon" unless the server says available', () => {
  it.each([
    ['off', async () => Response.json({ available: false, active_channel: null, candidate: null })],
    ['older server without the field', async () => Response.json({ active_channel: null, candidate: null })],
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
