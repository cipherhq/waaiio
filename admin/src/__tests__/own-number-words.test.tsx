/** Own number, S4 staff words (F6 to F18, Owner-approved 2026-12-01): admin pages, switch off and open. */
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { readFileSync } from 'node:fs';

const H = vi.hoisted(() => ({ open: false as boolean | 'down' | 'bad', get: vi.fn(), post: vi.fn(), rows: {} as Record<string, unknown[]>, fetched: [] as unknown[][] }));
vi.mock('@/lib/adminApi', () => ({ adminApiGet: H.get, adminApiFetch: H.post, getAdminApiBase: () => 'https://api.test' }));
vi.mock('@/lib/supabase', () => ({ adminDb: { from: (t: string) => {
  const q: any = { then: (ok: (v: unknown) => unknown) => Promise.resolve({ data: H.rows[t] || [], error: null }).then(ok) };
  for (const m of ['select', 'order', 'in', 'eq']) q[m] = () => q;
  return q;
} }, supabase: {} }));
vi.mock('@/components/AdminLayout', () => ({ useAdminSession: () => ({ role: 'admin' }) }));
// A plain box stands in for Google address search, reporting Google as unavailable so typed
// entry is allowed; Address is a required field.
vi.mock('@/components/AddressAutocomplete', async () => {
  const { useEffect } = await import('react');
  return { default: (p: { id?: string; value: string; onChange: (v: string) => void; onAvailabilityChange?: (available: boolean) => void }) => {
    useEffect(() => { p.onAvailabilityChange?.(false); }, []);
    return <input id={p.id} aria-label="Address" value={p.value} onChange={e => p.onChange(e.target.value)} />;
  } };
});
vi.mock('@/components/StyledQRCode', () => ({ StyledQRCode: () => null }));
vi.mock('@/components/StepUpDialog', () => ({ StepUpDialog: () => null }));
vi.mock('@/hooks/useStepUp', () => ({ useStepUp: () => ({ state: { phase: 'idle' }, execute: vi.fn(), reset: vi.fn(), submitCode: vi.fn() }) }));
import CustomerOnboarding from '@/pages/CustomerOnboarding';
import WhatsAppAssistance from '@/pages/WhatsAppAssistance';
import WhatsAppChannels from '@/pages/WhatsAppChannels';
import { channelTypeLabel } from '@/lib/formatters';

const setup = (over: object) => ({ requested_method: 'dedicated', current_method: 'shared', business_status: 'active', messaging_suspended: false, country_code: 'NG', bot_code: 'SHOP', channel_ready: true, whatsapp_link: null, permanent_link: null, channel_type: 'shared', connection_status: 'active', owner_connection_required: true, ...over });
const row = (id: string, over: object) => ({ id, target_email: `${id}@example.test`, business_id: id, status: 'active', whatsapp_setup: setup(over) });

beforeEach(() => {
  H.open = false; H.fetched = []; H.rows = {}; H.post.mockReset(); H.get.mockReset();
  H.get.mockImplementation(async () => new Response(JSON.stringify({
    onboardings: [row('a', {})],
    options: { countries: [{ code: 'NG', name: 'Nigeria', dialing_code: '+234' }], categories: [{ key: 'other', name: 'Other' }] },
  })));
  H.post.mockImplementation(async () => new Response(JSON.stringify({ success: true })));
  vi.stubGlobal('fetch', vi.fn(async (...args: unknown[]) => {
    H.fetched.push(args);
    if (H.open === 'down') throw new Error('network');
    return H.open === 'bad' ? new Response('{"open":"yes"}') : new Response(JSON.stringify({ open: H.open }));
  }));
});
afterEach(() => { cleanup(); vi.unstubAllGlobals(); });
const text = () => (document.body.textContent || '').replace(/\s+/g, ' ');
const asked = () => waitFor(() => expect(H.fetched).toHaveLength(1));

describe('WhatsApp Setup Assistance (F9 to F12)', () => {
  const OFF = ["Help a business use Waaiio's shared number. A business's own number is coming soon and can't be connected yet. Never request an owner password, one-time code, or access token.", "Own number: coming soon; owners can't connect one yet."];
  const OPEN = ["Help a business use Waaiio's shared number or connect its own. Only the owner can connect it. Never ask for a password or code.", 'Own number: send the owner the set-up email. They connect it with Facebook in their dashboard.'];
  it.each([false, 'down', 'bad'] as const)('off (%s): words, and no button that sends the email', async (open) => {
    H.open = open;
    render(<WhatsAppAssistance />);
    await screen.findByText('a@example.test'); await asked();
    for (const line of OFF) expect(text()).toContain(line);
    expect(screen.getByText('Own number: coming soon')).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: /set-up steps|setup link/i })).toBeNull();
    expect(text()).not.toMatch(/WABA|Coexistence/);
  });
  it('open: words, button and result', async () => {
    H.open = true;
    render(<WhatsAppAssistance />);
    fireEvent.click(await screen.findByRole('button', { name: 'Email owner the set-up steps' }));
    for (const line of OPEN) expect(text()).toContain(line);
    expect(await screen.findByText('Set-up email sent. The owner must connect it with Facebook.')).toBeInTheDocument();
    expect(H.post).toHaveBeenCalledWith('/api/admin/onboarding/a', { action: 'whatsapp_instructions' });
    expect(text()).not.toMatch(/WABA|Coexistence|coming soon/);
  });
  it('asks the public address, without signing in', async () => {
    render(<WhatsAppAssistance />);
    await asked();
    expect(H.fetched).toEqual([['https://api.test/api/own-number/open', { cache: 'no-store' }]]);
    await screen.findByText('a@example.test');
  });
  it.each([['shared', 'Current: Shared number'], ['dedicated', 'Current: Own number'], [null, 'Current: unassigned']])('channel %s', async (channel_type, label) => {
    H.get.mockImplementation(async () => new Response(JSON.stringify({ onboardings: [row('a', { channel_type, current_method: 'transfer' })] })));
    render(<WhatsAppAssistance />);
    expect(await screen.findByText(label)).toBeInTheDocument();
  });
});

describe('New customer (F6, F7)', () => {
  it.each([
    [false, "Business's own number — coming soon", "A business's own number is coming soon and can't be connected yet."],
    [true, "Business's own number (the owner connects it with Facebook)", "Every shop starts on the shared number where its country has one. The owner connects their own number later, with their own Meta account and card. This choice doesn't connect anything."],
  ])('open=%s', async (open, label, note) => {
    H.open = open;
    vi.stubGlobal('crypto', { randomUUID: () => 'k' });
    render(<CustomerOnboarding />);
    await screen.findByLabelText('Owner email'); await asked();
    for (const l of ['Owner first name', 'Owner last name', 'Owner email']) fireEvent.change(screen.getByLabelText(l), { target: { value: l.includes('email') ? 'a@example.test' : 'A' } });
    fireEvent.click(screen.getByRole('button', { name: 'Continue' }));
    for (const [l, v] of [['Business name', 'Shop'], ['Business phone', '+2348012345678'], ['City', 'Lagos'], ['Address', '1 Test Street'], ['Your WhatsApp Name', 'SHOP']]) fireEvent.change(await screen.findByLabelText(l), { target: { value: v } });
    fireEvent.submit(screen.getByLabelText('City').closest('form')!);
    const option = await screen.findByRole('option', { name: label }) as HTMLOptionElement;
    expect(option.disabled).toBe(!open);
    expect([...option.parentElement!.children].map((o) => o.textContent)).toEqual(['Shared number', label]);
    expect(text()).toContain(note);
    expect(text()).not.toMatch(/WABA|Coexistence/);
  });
});

describe('WhatsApp Channels (F13, F14)', () => {
  it.each([
    [false, "A business's own number is coming soon and can't be connected yet. New shared platform channels"],
    [true, "Only the owner can connect a business's own number, from their dashboard. New shared platform channels"],
  ])('open=%s', async (open, note) => {
    H.open = open;
    H.rows.whatsapp_channels = ['shared', 'dedicated'].map((channel_type) => ({ id: channel_type, phone_number: channel_type, channel_type, connection_status: 'active', created_at: '2026-11-01T00:00:00Z' }));
    render(<WhatsAppChannels />);
    await waitFor(() => expect(text()).toContain(note));
    expect(screen.getByRole('link', { name: 'WhatsApp Setup Assistance' })).toBeInTheDocument();
    expect(screen.getByText('Shared number')).toBeInTheDocument();
    expect(screen.getByText('Own number')).toBeInTheDocument();
    expect(text()).not.toMatch(/WABA|Help Business Connect/);
  });
  it('labels', () => {
    expect([channelTypeLabel('shared'), channelTypeLabel('dedicated'), channelTypeLabel('other'), channelTypeLabel(null)]).toEqual(['Shared number', 'Own number', 'other', '—']);
  });
});

it('F14, F15, F17, F18 on the larger pages (source)', () => {
  const src = (p: string) => readFileSync(`src/pages/${p}.tsx`, 'utf8');
  expect(src('ImpersonationMode')).toContain('{channelTypeLabel(whatsappConfig.channel_type)}');
  const businesses = src('Businesses');
  expect(businesses).toContain(`"Don't assign a number by hand. Use the shared-number button, or email the owner the set-up steps."`);
  expect(businesses).toContain(`"Use the audited shared-number allocator. A business's own number is coming soon."`);
  expect(businesses).not.toMatch(/Meta connection handoff|unrelated WABA/);
  expect(src('DemoRequests').match(/WhatsApp Business account\?/g)).toHaveLength(2);
  expect(src('WhatsAppTemplates')).toContain('Manage message templates on Waaiio&apos;s shared number');
});
