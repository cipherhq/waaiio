// @vitest-environment jsdom
/**
 * #1193 slice 2 rendered UI: the WhatsApp alerts card in Settings and the staff-number tick.
 * Real components; only fetch (the server routes) is a double. Covers F4–F6 (tick, exact price,
 * one agreement on double click), F13/W9, F16/Q18 off, F28/W12, F34/W13, W1, W2, W2b, W10,
 * W14, W15, W16, W17, W18, F11 (subscription switch).
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { WhatsAppAlertsCard } from '@/components/dashboard/WhatsAppAlertsCard';
import { MerchantNotificationRecipients } from '@/components/dashboard/MerchantNotificationRecipients';
import { NotificationsTab } from '@/app/dashboard/settings/tabs/NotificationsTab';
import type { SettingsTabProps } from '@/app/dashboard/settings/tabs/types';

vi.mock('@/lib/supabase/client', () => ({ createClient: () => ({ from: () => ({ update: () => ({ eq: async () => ({ error: null }) }) }) }) }));
vi.mock('@/components/ui/StyledQRCode', () => ({ StyledQRCode: ({ value }: { value: string }) => <svg data-testid="alert-qr" data-value={value} /> }));

const ownerLink = 'https://wa.me/2340000000000?text=WAAIIO%20ALERTS%20' + 'x'.repeat(43);
const fetcher = vi.fn();
const json = (data: unknown, ok = true) => Promise.resolve({ ok, json: async () => data });
const base = {
  enabled: true, available: true, price: { cost_minor: 1300, currency: 'NGN', gate_on: true }, paused: false,
  owner: null, agreement: null, price_change: null,
  stats: { sent_this_month: 0, charged_minor: 0, balance_minor: 0 }, legacy: null, default_number: '+2348012345678',
};
function serve(status: Record<string, unknown>, post: (body: Record<string, unknown>) => unknown = () => ({ on: true, confirmed: true })) {
  fetcher.mockImplementation((url: string, init?: RequestInit) => {
    if (init?.method === 'POST') return json(post(JSON.parse(String(init.body))));
    if (String(url).startsWith('/api/settings/whatsapp-alerts')) return json({ ...base, ...status });
    return json({ recipients: [], enabled: true, readiness: { whatsapp: true, email: true } });
  });
}
const posts = () => fetcher.mock.calls.filter(([, init]) => init?.method === 'POST').map(([url, init]) => ({ url, body: JSON.parse(String(init.body)) }));
const card = () => render(<WhatsAppAlertsCard businessId="biz" businessName="Mama Put" />);

beforeEach(() => { vi.stubGlobal('fetch', fetcher); fetcher.mockReset(); });
afterEach(() => { cleanup(); vi.unstubAllGlobals(); });

describe('#1193 WhatsApp alerts card', () => {
  it('W14/W1/W2: shows the exact live price; the switch cannot be used until the tick', async () => {
    serve({});
    card();
    expect(await screen.findByText('Get a WhatsApp message for every new order, booking and payment. ₦13.00 per alert from your messaging balance.')).toBeTruthy();
    expect(screen.getByText(/Each WhatsApp alert costs ₦13.00 and comes from your messaging balance. Alerts come from the Waaiio WhatsApp number./)).toBeTruthy();
    expect(screen.getByText(/I agree to pay ₦13.00 per WhatsApp alert from my messaging balance, and I agree to receive WhatsApp alerts from Waaiio about new orders, bookings and payments for Mama Put on \+2348012345678/)).toBeTruthy();
    const button = screen.getByRole('button', { name: 'Turn on WhatsApp alerts' }) as HTMLButtonElement;
    expect(button.disabled).toBe(true);
    expect(screen.queryByText(/Not charged yet/)).toBeNull();
  });

  it('F6/S9: a double click makes one request carrying the tick and the price shown', async () => {
    serve({});
    card();
    fireEvent.click(await screen.findByRole('checkbox'));
    const button = screen.getByRole('button', { name: 'Turn on WhatsApp alerts' });
    fireEvent.click(button); fireEvent.click(button);
    await waitFor(() => expect(posts().length).toBe(1));
    expect(posts()[0]).toEqual({ url: '/api/settings/whatsapp-alerts', body: { business_id: 'biz', action: 'on', number: '+2348012345678', agreed: true, price_minor: 1300, currency: 'NGN' } });
  });

  it('W15: with billing off the price shows with the not-charged note', async () => {
    serve({ price: { cost_minor: 1300, currency: 'NGN', gate_on: false } });
    card();
    expect(await screen.findByText('Not charged yet — charging starts when messaging billing is switched on.')).toBeTruthy();
  });

  it('Q18/F16: while alerts are temporarily unavailable, existing numbers can still be switched off (not resumed)', async () => {
    serve({ available: false, active_whatsapp_numbers: 1, owner: { id: 'o', address: '+2348012345678', confirmed: true, stopped: false }, agreement: { price_minor: 1300, currency: 'NGN' } }, () => ({ off: true }));
    card();
    fireEvent.click(await screen.findByRole('button', { name: 'Turn off WhatsApp alerts for everyone' }));
    await waitFor(() => expect(posts()[0].body).toEqual({ business_id: 'biz', action: 'off' }));
    cleanup(); fetcher.mockReset();
    serve({ available: false, active_whatsapp_numbers: 1, paused: true });
    card();
    await screen.findByText(/WhatsApp alerts aren.t available/);
    expect(screen.queryByRole('button', { name: 'Turn WhatsApp alerts back on for your team' })).toBeNull();
  });

  it('F13: the monthly alerts, charges and balance also show for a staff-only or switched-off business', async () => {
    serve({ active_whatsapp_numbers: 1, paused: true, stats: { sent_this_month: 3, charged_minor: 3900, balance_minor: 50000 } });
    card();
    expect(await screen.findByText(/3 WhatsApp alerts this month · ₦39.00 charged · Balance ₦500.00/)).toBeTruthy();
  });

  it('F34/W13: no shared Waaiio number → email only, no switch', async () => {
    serve({ available: false });
    card();
    expect(await screen.findByText(/WhatsApp alerts aren.t available for your business right now. You.ll keep getting alerts by email./)).toBeTruthy();
    expect(screen.queryByRole('button', { name: 'Turn on WhatsApp alerts' })).toBeNull();
  });

  it('W18/W9: switched on shows the confirmation, this month\'s alerts, charges, balance and a top-up link', async () => {
    serve({ owner: { address: '+2348012345678', confirmed: true, stopped: false }, agreement: { price_minor: 1300, currency: 'NGN' },
      stats: { sent_this_month: 4, charged_minor: 5200, balance_minor: 120000 } });
    card();
    expect(await screen.findByText('WhatsApp alerts are on for +2348012345678. Each alert costs ₦13.00 from your messaging balance.')).toBeTruthy();
    expect(screen.getByText(/4 WhatsApp alerts this month · ₦52.00 charged · Balance ₦1,200.00/)).toBeTruthy();
    expect(screen.getByRole('link', { name: 'Top up' }).getAttribute('href')).toBe('/dashboard/billing');
  });

  it('F16/Q18: turning off is sent to the server', async () => {
    serve({ owner: { address: '+2348012345678', confirmed: true, stopped: false }, agreement: { price_minor: 1300, currency: 'NGN' } }, () => ({ off: true }));
    card();
    fireEvent.click(await screen.findByRole('button', { name: 'Turn off WhatsApp alerts' }));
    await waitFor(() => expect(posts()).toEqual([{ url: '/api/settings/whatsapp-alerts', body: { business_id: 'biz', action: 'off' } }]));
  });

  it('Q18: when switched off for everyone the card explains staff stay listed, and offers to switch back on', async () => {
    serve({ paused: true, owner: { address: '+2348012345678', confirmed: true, stopped: false }, agreement: { price_minor: 1300, currency: 'NGN' } });
    card();
    expect(await screen.findByText(/WhatsApp alerts are off for everyone on your team/)).toBeTruthy();
    expect(screen.getByRole('button', { name: 'Turn on WhatsApp alerts' })).toBeTruthy();
  });

  it('Q18: with staff numbers only, the switch-off for everyone is shown, and resume when paused', async () => {
    serve({ active_whatsapp_numbers: 2 }, () => ({ off: true }));
    card();
    fireEvent.click(await screen.findByRole('button', { name: 'Turn off WhatsApp alerts for everyone' }));
    await waitFor(() => expect(posts()[0].body).toEqual({ business_id: 'biz', action: 'off' }));
    cleanup(); fetcher.mockReset();
    serve({ active_whatsapp_numbers: 2, paused: true }, () => ({ resumed: true }));
    card();
    fireEvent.click(await screen.findByRole('button', { name: 'Turn WhatsApp alerts back on for your team' }));
    await waitFor(() => expect(posts()[0].body).toEqual({ business_id: 'biz', action: 'resume' }));
  });

  it('W16: a price rise pauses alerts and asks to confirm the new price', async () => {
    serve({ price: { cost_minor: 1500, currency: 'NGN', gate_on: true }, owner: { address: '+2348012345678', confirmed: true, stopped: false },
      agreement: { price_minor: 1300, currency: 'NGN' }, price_change: { direction: 'up', old_minor: 1300, new_minor: 1500 } });
    card();
    expect(await screen.findByText(/The price of a WhatsApp alert has gone up from ₦13.00 to ₦15.00. We.ve paused WhatsApp alerts for Mama Put until you confirm the new price. Email alerts are still on./)).toBeTruthy();
    fireEvent.click(screen.getByRole('checkbox'));
    fireEvent.click(screen.getByRole('button', { name: 'Confirm new price' }));
    await waitFor(() => expect(posts()[0].body).toMatchObject({ action: 'on', agreed: true, price_minor: 1500 }));
  });

  it('W17: a price drop is a note and alerts stay on', async () => {
    serve({ price: { cost_minor: 1000, currency: 'NGN', gate_on: true }, owner: { address: '+2348012345678', confirmed: true, stopped: false },
      agreement: { price_minor: 1300, currency: 'NGN' }, price_change: { direction: 'down', old_minor: 1300, new_minor: 1000 } });
    card();
    expect(await screen.findByText('Good news: WhatsApp alerts now cost ₦10.00 each (was ₦13.00).')).toBeTruthy();
    expect(screen.getByRole('button', { name: 'Turn off WhatsApp alerts' })).toBeTruthy();
  });

  it('F28/W12: a merchant with the old WhatsApp alerts on sees the confirm banner', async () => {
    serve({ legacy: { number: '+2348033333333' } });
    card();
    expect(await screen.findByText('WhatsApp alerts now cost ₦13.00 each from your messaging balance. Confirm to keep getting them on +2348033333333. Until you confirm, we\'ll only send alerts by email.')).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: 'Confirm WhatsApp alerts' }));
    expect((screen.getByLabelText('Your personal WhatsApp number') as HTMLInputElement).value).toBe('8033333333');
  });

  it('shows the first invitation and QR for a formatted legacy international phone', async () => {
    let switchedOn = false;
    const address = '+2348033333333';
    fetcher.mockImplementation((_url: string, init?: RequestInit) => {
      if (init?.method === 'POST') {
        switchedOn = true;
        return json({ on: true, invitation: { url: ownerLink, expires_at: '2099-01-01T00:00:00Z' } });
      }
      return json({ ...base, ...(switchedOn
        ? { owner: { id: 'owner-r', address, confirmed: false, stopped: false }, agreement: { price_minor: 1300, currency: 'NGN' } }
        : { legacy: { number: '+234 803 333 3333' } }) });
    });
    card();
    fireEvent.click(await screen.findByRole('checkbox'));
    fireEvent.click(screen.getByRole('button', { name: 'Turn on WhatsApp alerts' }));
    expect((await screen.findByRole('link', { name: 'Open WhatsApp to confirm' })).getAttribute('href')).toBe(ownerLink);
    expect(screen.getByTestId('alert-qr').getAttribute('data-value')).toBe(ownerLink);
    expect(posts()).toHaveLength(1);
    expect(posts()[0].body).toMatchObject({ number: address });
  });

  it('F7: an unconfirmed owner number can get a new confirmation link after leaving Settings', async () => {
    fetcher.mockImplementation((url: string, init?: RequestInit) => {
      if (init?.method === 'POST') return json({ url: ownerLink, expires_at: '2099-01-01T00:00:00Z' });
      return json({ ...base, owner: { id: 'owner-r', address: '+2348087654321', confirmed: false, stopped: false }, agreement: { price_minor: 1300, currency: 'NGN' } });
    });
    card();
    fireEvent.click(await screen.findByRole('button', { name: 'Get a new confirmation link' }));
    expect((await screen.findByRole('link', { name: 'Open WhatsApp to confirm' })).getAttribute('href')).toBe(ownerLink);
    expect(screen.getByTestId('alert-qr').getAttribute('data-value')).toBe(ownerLink);
    expect(screen.getByText('Show QR code')).toBeTruthy();
    expect(screen.getByText(/Scanning or opening alone does not activate alerts/)).toBeTruthy();
    const writeText = vi.fn().mockResolvedValue(undefined);
    const previousClipboard = Object.getOwnPropertyDescriptor(navigator, 'clipboard');
    Object.defineProperty(navigator, 'clipboard', { configurable: true, value: { writeText } });
    try {
      fireEvent.click(screen.getByRole('button', { name: 'Copy confirmation link' }));
      await waitFor(() => expect(writeText).toHaveBeenCalledWith(ownerLink));
      expect(await screen.findByText(/Confirmation link copied/)).toBeTruthy();
    } finally {
      if (previousClipboard) Object.defineProperty(navigator, 'clipboard', previousClipboard);
      else Reflect.deleteProperty(navigator, 'clipboard');
    }
    expect(posts()).toEqual([{ url: '/api/settings/merchant-notifications/enrollment', body: { business_id: 'biz', id: 'owner-r' } }]);
  });

  it('does not expose a malformed owner confirmation link or QR code', async () => {
    fetcher.mockImplementation((_url: string, init?: RequestInit) => init?.method === 'POST'
      ? json({ url: 'https://wa.me/2340000000000?text=unexpected' })
      : json({ ...base, owner: { id: 'owner-r', address: '+2348087654321', confirmed: false, stopped: false }, agreement: { price_minor: 1300, currency: 'NGN' } }));
    card();
    fireEvent.click(await screen.findByRole('button', { name: 'Get a new confirmation link' }));
    expect(await screen.findByRole('alert')).toBeTruthy();
    expect(screen.queryByRole('link', { name: 'Open WhatsApp to confirm' })).toBeNull();
    expect(screen.queryByTestId('alert-qr')).toBeNull();
  });

  it('defaults new personal alerts to the merchant country and clears consent on country change', async () => {
    serve({ default_number: null });
    render(<WhatsAppAlertsCard businessId="biz" businessName="Church" countryCode="US" />);
    const country = await screen.findByRole('combobox', { name: 'Country code' }) as HTMLSelectElement;
    expect(country.value).toBe('US');
    fireEvent.change(screen.getByLabelText('Your personal WhatsApp number'), { target: { value: '2025550123' } });
    fireEvent.click(screen.getByRole('checkbox'));
    expect((screen.getByRole('button', { name: 'Turn on WhatsApp alerts' }) as HTMLButtonElement).disabled).toBe(false);
    fireEvent.change(country, { target: { value: 'GB' } });
    expect((screen.getByRole('checkbox') as HTMLInputElement).checked).toBe(false);
    expect((screen.getByRole('button', { name: 'Turn on WhatsApp alerts' }) as HTMLButtonElement).disabled).toBe(true);
  });

  it('W10: a number that replied STOP shows as stopped', async () => {
    serve({ owner: { address: '+2348012345678', confirmed: false, stopped: true }, agreement: { price_minor: 1300, currency: 'NGN' } });
    card();
    expect(await screen.findByText('+2348012345678: Stopped — they replied STOP')).toBeTruthy();
    // Re-enabling a STOPped number goes through "Change number" + the tick, not a bare link.
    expect(screen.queryByRole('button', { name: 'Get a new confirmation link' })).toBeNull();
    expect(screen.getByRole('button', { name: 'Change number' })).toBeTruthy();
  });

  it('shows the new invitation and QR after explicitly re-ticking a stopped number', async () => {
    const stopped = { id: 'owner-r', address: '+2348012345678', confirmed: false, stopped: true };
    fetcher.mockImplementation((_url: string, init?: RequestInit) => init?.method === 'POST'
      ? json({ on: true, confirmed: false, invitation: { url: ownerLink, expires_at: '2099-01-01T00:00:00Z' } })
      : json({ ...base, owner: stopped, agreement: { price_minor: 1300, currency: 'NGN' } }));
    card();
    expect(await screen.findByText(/Stopped — they replied STOP/)).toBeTruthy();
    expect(screen.queryByRole('link', { name: 'Open WhatsApp to confirm' })).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: 'Change number' }));
    fireEvent.click(screen.getByRole('checkbox'));
    fireEvent.click(screen.getByRole('button', { name: 'Turn on WhatsApp alerts' }));
    expect((await screen.findByRole('link', { name: 'Open WhatsApp to confirm' })).getAttribute('href')).toBe(ownerLink);
    expect(screen.getByTestId('alert-qr').getAttribute('data-value')).toBe(ownerLink);
    expect(posts()[0].body).toMatchObject({ action: 'on', number: stopped.address, agreed: true });
    expect(screen.queryByRole('button', { name: 'Get a new confirmation link' })).toBeNull();
  });

  it('a typed number gets the WhatsApp confirmation link (F7); editing the number clears the tick', async () => {
    let switchedOn = false;
    fetcher.mockImplementation((url: string, init?: RequestInit) => {
      if (init?.method === 'POST') { switchedOn = true; return json({ on: true, confirmed: false, invitation: { url: ownerLink } }); }
      return json({ ...base, default_number: null, ...(switchedOn ? { owner: { address: '+2348087654321', confirmed: false, stopped: false }, agreement: { price_minor: 1300, currency: 'NGN' } } : {}) });
    });
    card();
    const input = await screen.findByLabelText('Your personal WhatsApp number');
    fireEvent.change(input, { target: { value: '+2348087654320' } });
    fireEvent.click(screen.getByRole('checkbox'));
    fireEvent.change(input, { target: { value: '+2348087654321' } });
    expect((screen.getByRole('checkbox') as HTMLInputElement).checked).toBe(false);
    fireEvent.click(screen.getByRole('checkbox'));
    fireEvent.click(screen.getByRole('button', { name: 'Turn on WhatsApp alerts' }));
    expect((await screen.findByRole('link', { name: 'Open WhatsApp to confirm' })).getAttribute('href')).toBe(ownerLink);
    expect(posts()[0].body).toMatchObject({ number: '+2348087654321' });
    expect(screen.getByText('Confirm +2348087654321 on WhatsApp to start your alerts.')).toBeTruthy();
  });
});

describe('#1193 staff WhatsApp number tick (W2b, F8)', () => {
  it('adding a staff WhatsApp number needs the W2b tick and sends the exact price', async () => {
    serve({}, () => ({ recipient: { id: 'r' } }));
    render(<MerchantNotificationRecipients businessId="biz" />);
    fireEvent.change(await screen.findByLabelText('Name or team'), { target: { value: 'Manager' } });
    fireEvent.change(screen.getByLabelText('Personal WhatsApp number'), { target: { value: '+2348099999999' } });
    expect(await screen.findByText(/I agree to pay ₦13.00 from my messaging balance for each WhatsApp alert sent to \+2348099999999. Each number is charged for every alert it receives./)).toBeTruthy();
    const add = screen.getByRole('button', { name: 'Add recipient' }) as HTMLButtonElement;
    expect(add.disabled).toBe(true);
    fireEvent.click(screen.getByRole('checkbox', { name: /I agree to pay/ }));
    fireEvent.click(add);
    await waitFor(() => expect(posts()[0].body).toMatchObject({ channel: 'whatsapp', address: '+2348099999999', agreed: true, price_minor: 1300, currency: 'NGN' }));
  });

  it('F6/Q1b: after a price rise each staff number can be re-confirmed at the new price (W2b)', async () => {
    fetcher.mockImplementation((url: string, init?: RequestInit) => {
      if (init?.method === 'PATCH') return json({ reconfirmed: true });
      if (String(url).startsWith('/api/settings/whatsapp-alerts')) return json({ ...base, price: { cost_minor: 1500, currency: 'NGN', gate_on: true } });
      return json({ enabled: true, readiness: { whatsapp: true, email: true }, agreements: { '+2348099999999': { price_minor: 1300, currency: 'NGN' } }, recipients: [
        { id: 's', business_id: 'biz', label: 'Manager', channel: 'whatsapp', address: '+2348099999999', events: ['sale'], enabled: true, verified_at: '2026-11-29', revoked_at: null },
      ] });
    });
    render(<MerchantNotificationRecipients businessId="biz" />);
    expect(await screen.findByText('The price of a WhatsApp alert has gone up from ₦13.00 to ₦15.00. Alerts to this number are paused until you confirm the new price.')).toBeTruthy();
    const confirm = screen.getByRole('button', { name: 'Confirm new price' }) as HTMLButtonElement;
    expect(confirm.disabled).toBe(true);
    fireEvent.click(screen.getByRole('checkbox', { name: /I agree to pay ₦15.00 .* sent to \+2348099999999/ }));
    fireEvent.click(confirm);
    await waitFor(() => expect(fetcher.mock.calls.some(([, init]) => init?.method === 'PATCH')).toBe(true));
    const patch = fetcher.mock.calls.find(([, init]) => init?.method === 'PATCH')!;
    expect(JSON.parse(String(patch[1].body))).toEqual({ business_id: 'biz', id: 's', reconfirm: true, agreed: true, price_minor: 1500, currency: 'NGN' });
  });

  it('S9: a new live price on refresh clears a ticked staff agreement', async () => {
    let cost = 1300;
    fetcher.mockImplementation((url: string) => String(url).startsWith('/api/settings/whatsapp-alerts')
      ? json({ ...base, price: { cost_minor: cost, currency: 'NGN', gate_on: true } })
      : json({ recipients: [], enabled: true, readiness: { whatsapp: true, email: true } }));
    render(<MerchantNotificationRecipients businessId="biz" />);
    fireEvent.change(await screen.findByLabelText('Personal WhatsApp number'), { target: { value: '+2348099999999' } });
    const tick = await screen.findByRole('checkbox', { name: /I agree to pay ₦13.00/ });
    fireEvent.click(tick);
    expect((tick as HTMLInputElement).checked).toBe(true);
    cost = 1500;
    fireEvent.click(screen.getByRole('button', { name: 'Refresh status' }));
    const fresh = await screen.findByRole('checkbox', { name: /I agree to pay ₦15.00/ });
    expect((fresh as HTMLInputElement).checked).toBe(false);
  });

  it('a staff number that replied STOP shows W10; the owner number is not listed here', async () => {
    fetcher.mockImplementation((url: string) => String(url).startsWith('/api/settings/whatsapp-alerts') ? json(base) : json({ enabled: true, readiness: { whatsapp: true, email: true }, recipients: [
      { id: 's', business_id: 'biz', label: 'Manager', channel: 'whatsapp', address: '+2348099999999', events: ['sale'], enabled: true, verified_at: null, revoked_at: null, stopped_at: '2026-11-29' },
      { id: 'o', business_id: 'biz', label: 'Owner', channel: 'whatsapp', address: '+2348012345678', events: ['sale'], enabled: true, verified_at: '2026-11-29', revoked_at: null, is_owner: true },
    ] }));
    render(<MerchantNotificationRecipients businessId="biz" />);
    expect(await screen.findByText('Stopped — they replied STOP')).toBeTruthy();
    expect(screen.queryByText(/\+2348012345678/)).toBeNull();
  });
});

describe('#1193 F11 subscription switch', () => {
  it('Settings → Notifications has a Subscriptions and Memberships row', () => {
    const props = { business: { id: 'biz', metadata: {} }, saving: false, setSaving: vi.fn(), saved: false, setSaved: vi.fn(),
      openSections: ['notification_preferences'], toggleSection: vi.fn() } as unknown as SettingsTabProps;
    render(<NotificationsTab {...props} />);
    expect(screen.getByText('Subscriptions and Memberships')).toBeTruthy();
  });
});
