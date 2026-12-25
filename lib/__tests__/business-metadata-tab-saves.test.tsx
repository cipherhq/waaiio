// @vitest-environment jsdom
/**
 * businesses.metadata saves change only their own keys (reviewer-b finding on PR #1198).
 *
 * Rendered tests: each dashboard screen that saves businesses.metadata is
 * rendered with a page-load copy that holds other keys (alert switches, the
 * onboarding checklist). Its save must send only its own keys to
 * /api/business/metadata and must never write the businesses row directly.
 */
import React from 'react';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const state = vi.hoisted(() => ({
  directWrites: [] as Array<{ table: string; payload: unknown }>,
  saves: [] as Array<Record<string, unknown>>,
  business: null as null | Record<string, unknown>,
  bankAccounts: [] as unknown[],
}));

vi.mock('next/navigation', () => ({ useRouter: () => ({ refresh: vi.fn(), replace: vi.fn(), push: vi.fn() }), useSearchParams: () => new URLSearchParams() }));
vi.mock('@/lib/supabase/client', () => ({
  createClient: () => ({
    from: (table: string) => {
      const chain: Record<string, any> = {};
      for (const key of ['select', 'eq', 'neq', 'is', 'in', 'gte', 'lte', 'order', 'limit', 'range']) chain[key] = () => chain;
      chain.maybeSingle = () => Promise.resolve({ data: null, error: null });
      chain.single = chain.maybeSingle;
      chain.update = (payload: unknown) => { state.directWrites.push({ table, payload }); return chain; };
      chain.upsert = (payload: unknown) => { state.directWrites.push({ table, payload }); return chain; };
      chain.then = (resolve: (v: unknown) => unknown) => Promise.resolve({ data: [], error: null, count: 0 }).then(resolve);
      return chain;
    },
    channel: () => ({ on: () => ({ subscribe: () => ({}) }) }),
    removeChannel: () => {},
  }),
}));
vi.mock('@/components/dashboard/DashboardProvider', () => ({
  useBusiness: () => state.business,
  useRequireCapability: () => true,
  useDashboard: () => ({ isImpersonating: false }),
  useCapabilities: () => ({ capabilities: [] }),
}));
vi.mock('@/components/dashboard/PageHelp', () => ({ PageHelp: () => null }));
vi.mock('@/components/dashboard/WhatsAppAlertsCard', () => ({ WhatsAppAlertsCard: () => null }));
vi.mock('@/components/dashboard/MerchantNotificationRecipients', () => ({ MerchantNotificationRecipients: () => null }));
vi.mock('@/hooks/useCategoryConfig', () => ({ useCategoryConfig: () => ({ labels: { personLabel: 'guest', entityNamePlural: 'bookings' } }) }));
vi.mock('@/components/auth/PhoneInput', () => ({ PhoneInput: () => null }));
vi.mock('@/components/ui/PlacesAutocomplete', () => ({ default: () => null }));
vi.mock('next/image', () => ({ default: () => null }));

import { NotificationsTab } from '@/app/dashboard/settings/tabs/NotificationsTab';
import { FeaturesTab } from '@/app/dashboard/settings/tabs/FeaturesTab';
import { BusinessTab } from '@/app/dashboard/settings/tabs/BusinessTab';
import { PaymentsTab } from '@/app/dashboard/settings/tabs/PaymentsTab';
import WaitlistPage from '@/app/dashboard/waitlist/page';
import ReferralsPage from '@/app/dashboard/referrals/page';
import LoyaltyPage from '@/app/dashboard/loyalty/page';

const BIZ = 'business-1';
/** The page-load copy: keys written elsewhere that a save must never send back. */
const PAGE_LOAD_METADATA = {
  notification_preferences: { new_order: { whatsapp: false, email: true } },
  onboarding_checklist: { skipped: { address: '2026-11-28T09:00:00Z' } },
  customer_daily_reply_limit: 40,
  time_format: '12hr',
};

function makeBusiness(extra: Record<string, unknown> = {}) {
  return {
    id: BIZ, name: 'Citadel', slug: 'citadel', bot_code: 'CITADEL', status: 'active', address: '', city: '', phone: '', email: '', description: '',
    subscription_tier: 'growth', category: 'restaurant', flow_type: 'scheduling', country_code: 'NG', timezone: 'Africa/Lagos',
    metadata: structuredClone(PAGE_LOAD_METADATA), ...extra,
  };
}

function tabProps(capabilities: string[], openSections: string[]) {
  return {
    business: state.business, capabilities, country: 'NG', curr: '₦', saving: false, saved: false,
    setSaving: vi.fn(), setSaved: vi.fn(), openSections, toggleSection: vi.fn(),
  } as any;
}

beforeEach(() => {
  state.directWrites = [];
  state.saves = [];
  state.bankAccounts = [];
  state.business = makeBusiness();
  vi.stubGlobal('fetch', vi.fn(async (url: string, init?: { body?: string }) => {
    if (url === '/api/business/metadata') {
      state.saves.push(JSON.parse(init!.body!));
      return { ok: true, json: async () => ({ saved: true }) };
    }
    if (String(url).startsWith('/api/dashboard/bank-account')) return { ok: true, json: async () => ({ accounts: state.bankAccounts }) };
    return { ok: true, json: async () => ({}) };
  }));
});
afterEach(() => { cleanup(); vi.unstubAllGlobals(); });

/** The one save sent, with no direct businesses write. */
async function onlySave() {
  await waitFor(() => expect(state.saves.length).toBe(1));
  expect(state.directWrites.filter(w => w.table === 'businesses')).toEqual([]);
  const body = state.saves[0];
  expect(body.business_id).toBe(BIZ);
  return body;
}

describe('Settings → Notifications', () => {
  it('Save Preferences sends only notification_preferences', async () => {
    render(<NotificationsTab {...tabProps([], ['notification_preferences'])} />);
    fireEvent.click(screen.getByRole('button', { name: 'Save Preferences' }));
    const body = await onlySave();
    expect(Object.keys(body.set as object)).toEqual(['notification_preferences']);
    expect(body.unset).toBeUndefined();
    // The switch the page loaded as off stays off.
    expect((body.set as any).notification_preferences.new_order).toEqual({ whatsapp: false, email: true });
  });
});

describe('Settings → Features', () => {
  it('Save Queue Settings sends only the three queue keys', async () => {
    render(<FeaturesTab {...tabProps(['queue'], ['queue'])} />);
    fireEvent.click(screen.getByRole('button', { name: 'Save Queue Settings' }));
    const body = await onlySave();
    expect(body.set).toEqual({ queue_avg_service_minutes: 10, queue_notify_staff: true, queue_paused: false });
  });

  it('Save Ordering Settings sends only the ordering keys', async () => {
    render(<FeaturesTab {...tabProps(['ordering'], ['ordering'])} />);
    fireEvent.click(screen.getByRole('button', { name: 'Save Ordering Settings' }));
    const body = await onlySave();
    expect(Object.keys(body.set as object).sort()).toEqual(['custom_order_config', 'custom_order_mode', 'logistics_mode', 'ordering_browse_by_category', 'ordering_quick_add', 'web_shop_enabled']);
  });

  // #1557: the switch was renamed "Web shop page" → "Web storefront" (Owner 2026-12-24); the stored
  // key (web_shop_enabled) and default-on behaviour are unchanged.
  it('#1201/#1557 web storefront switch: on by default, saved as web_shop_enabled', async () => {
    render(<FeaturesTab {...tabProps(['ordering'], ['ordering'])} />);
    const sw = screen.getByRole('switch', { name: 'Web storefront' });
    expect(sw.getAttribute('aria-checked')).toBe('true');
    fireEvent.click(sw);
    fireEvent.click(screen.getByRole('button', { name: 'Save Ordering Settings' }));
    expect((await onlySave()).set).toMatchObject({ web_shop_enabled: false });
  });

  it('#1201/#1557 web storefront switch: an explicit false loads as off', async () => {
    state.business = makeBusiness({ metadata: { ...structuredClone(PAGE_LOAD_METADATA), web_shop_enabled: false } });
    render(<FeaturesTab {...tabProps(['ordering'], ['ordering'])} />);
    expect(screen.getByRole('switch', { name: 'Web storefront' }).getAttribute('aria-checked')).toBe('false');
  });

  it('daily reply limit: a number sets only that key', async () => {
    render(<FeaturesTab {...tabProps([], ['message_protection'])} />);
    fireEvent.change(screen.getByLabelText('Replies per customer per day'), { target: { value: '25' } });
    fireEvent.click(screen.getByRole('button', { name: 'Save' }));
    const body = await onlySave();
    expect(body).toEqual({ business_id: BIZ, set: { customer_daily_reply_limit: 25 } });
  });

  it('daily reply limit: blank removes only that key', async () => {
    render(<FeaturesTab {...tabProps([], ['message_protection'])} />);
    fireEvent.change(screen.getByLabelText('Replies per customer per day'), { target: { value: '' } });
    fireEvent.click(screen.getByRole('button', { name: 'Save' }));
    const body = await onlySave();
    expect(body).toEqual({ business_id: BIZ, unset: ['customer_daily_reply_limit'] });
  });

  // C28 (D4, Owner 2026-12-08): shared shops are told bot replies are free; own-number shops get no price line.
  const C28_REST = 'When one customer reaches this many replies in a day, the bot stops answering them until tomorrow and tells them once.';
  it('C28 shared shop: "Bot replies to customers are free." before the limit text', async () => {
    render(<FeaturesTab {...tabProps([], ['message_protection'])} />);
    const p = await screen.findByText((_t, el) => el?.tagName === 'P' && !!el.textContent?.includes(C28_REST));
    await waitFor(() => expect(p.textContent!.startsWith(`Bot replies to customers are free. ${C28_REST}`)).toBe(true));
    expect(p.textContent).not.toContain('messaging credit');
  });
  it('C28 own-number shop: the limit text with no price line', async () => {
    vi.stubGlobal('fetch', vi.fn(async (url: string) => (String(url).startsWith('/api/own-number/in-use')
      ? { ok: true, json: async () => ({ in_use: true }) } : { ok: true, json: async () => ({}) })));
    render(<FeaturesTab {...tabProps([], ['message_protection'])} />);
    const p = await screen.findByText((_t, el) => el?.tagName === 'P' && !!el.textContent?.includes(C28_REST));
    await waitFor(() => expect(p.textContent!.startsWith(C28_REST)).toBe(true));
    expect(p.textContent).not.toMatch(/free|messaging credit/);
  });

  it('daily reply limit: a failed save shows the existing message', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => ({ ok: false, status: 503, json: async () => ({}) })));
    render(<FeaturesTab {...tabProps([], ['message_protection'])} />);
    fireEvent.change(screen.getByLabelText('Replies per customer per day'), { target: { value: '25' } });
    fireEvent.click(screen.getByRole('button', { name: 'Save' }));
    expect((await screen.findByRole('alert')).textContent).toBe('Could not save. Please try again.');
  });
});

describe('Settings → Business', () => {
  it('time format sends only time_format', async () => {
    render(<BusinessTab {...tabProps(['scheduling'], ['booking'])} />);
    fireEvent.click(screen.getByRole('button', { name: '24-hour (14:00)' }));
    const body = await onlySave();
    expect(body).toEqual({ business_id: BIZ, set: { time_format: '24hr' } });
  });

  it('Save Booking Settings sends only the booking keys', async () => {
    render(<BusinessTab {...tabProps(['scheduling'], ['booking'])} />);
    fireEvent.click(screen.getByRole('button', { name: 'Save Booking Settings' }));
    const body = await onlySave();
    expect(Object.keys(body.set as object).sort()).toEqual([
      'date_range_days', 'max_advance_days', 'max_party_size', 'max_ticket_quantity', 'pre_booking_questions', 'prepay_mode',
      'reminder_hours', 'slot_interval_minutes', 'special_request_options', 'special_requests_enabled',
    ]);
  });
});

describe('Settings → Payments', () => {
  it('Save Checkout Settings sends only the checkout keys', async () => {
    render(<PaymentsTab {...tabProps(['payment', 'ordering'], ['gateway', 'payment_methods'])} />);
    fireEvent.click(await screen.findByRole('button', { name: 'Save Checkout Settings' }));
    const body = await onlySave();
    expect(Object.keys(body.set as object).sort()).toEqual(['max_payment_amount', 'require_terms_before_payment', 'terms_text']);
  });

  it('Save Shipping Settings sends only the shipping keys', async () => {
    render(<PaymentsTab {...tabProps(['payment', 'ordering'], ['shipping'])} />);
    fireEvent.click(await screen.findByRole('button', { name: 'Save Shipping Settings' }));
    const body = await onlySave();
    expect(Object.keys(body.set as object).sort()).toEqual(['default_shipping_fee', 'min_order_amount', 'shipping_mode']);
  });

  it('the bank transfer switch sends only bank_transfer_enabled', async () => {
    state.bankAccounts = [{ id: 'acct-1', bank_name: 'GTBank', account_number: '0123456789', account_name: 'Citadel Ltd', is_default: true }];
    render(<PaymentsTab {...tabProps(['payment'], ['payment_methods', 'bank_account'])} />);
    const label = await screen.findByText('Enable Direct Bank Transfer');
    fireEvent.click(label.parentElement!.nextElementSibling as HTMLElement);
    const body = await onlySave();
    expect(body).toEqual({ business_id: BIZ, set: { bank_transfer_enabled: true } });
  });
});

describe('Waitlist, Referrals and Loyalty pages', () => {
  it('Auto-notify waitlist sends only waitlist_auto_notify', async () => {
    render(<WaitlistPage />);
    fireEvent.click(await screen.findByRole('switch'));
    const body = await onlySave();
    expect(Object.keys(body.set as object)).toEqual(['waitlist_auto_notify']);
  });

  it('Referrals Save Settings sends only the referral keys', async () => {
    render(<ReferralsPage />);
    fireEvent.click(await screen.findByRole('button', { name: 'Save Settings' }));
    const body = await onlySave();
    expect(body.set).toEqual({ referral_reward_type: 'points', referral_reward_amount: 50, referral_reward_description: 'Earn 50 bonus loyalty points' });
  });

  it('Loyalty Save Settings sends only the loyalty keys', async () => {
    render(<LoyaltyPage />);
    fireEvent.click(await screen.findByRole('button', { name: 'Save Settings' }));
    const body = await onlySave();
    expect(Object.keys(body.set as object).sort()).toEqual([
      'loyalty_earning_enabled', 'loyalty_points_mode', 'loyalty_points_per_currency', 'loyalty_points_per_visit',
      'loyalty_reward_description', 'loyalty_reward_threshold',
    ]);
  });
});
