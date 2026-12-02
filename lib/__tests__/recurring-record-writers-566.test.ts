/**
 * The routes that hold both a session and a service client (sign-up, account)
 * change recurring records with the service client only; their session client
 * cannot write here. The bot and the reminder worker are given their client by
 * the caller, so for them this proves behaviour, not which client is used.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { NextRequest } from 'next/server';
import { createRecurringStore, type Row } from './helpers/recurring-store';
import { createMockContext, getStep } from '@/lib/bot/flows/__tests__/helpers';

const m = vi.hoisted(() => ({
  store: null as any,
  cancel: vi.fn(), enable: vi.fn(), sPause: vi.fn(), sResume: vi.fn(), sCancel: vi.fn(), country: 'NG',
}));
vi.mock('@/lib/supabase/server', () => ({ createClient: async () => m.store.session }));
vi.mock('@/lib/supabase/service', () => ({ createServiceClient: () => m.store.service }));
vi.mock('@/lib/capabilities/api-guard', () => ({ requireCapability: async () => ({ allowed: true }) }));
vi.mock('@/lib/api-auth', () => ({ authenticateRequest: async () => ({ user: { id: 'owner-1' } }) }));
vi.mock('@/lib/rate-limit', () => ({ rateLimitResponseAsync: async () => null, getRateLimitKey: () => 'k' }));
vi.mock('@/lib/customer-block', async orig => ({ ...(await orig<object>()), webCheckoutBlocked: async () => false }));
vi.mock('@/lib/payments/factory', () => ({ getPaymentGateway: () => ({ initializePayment: async () => ({ url: 'https://pay', reference: 'REF' }) }) }));
vi.mock('@/lib/payments/paystack-recurring', () => ({ cancelSubscription: m.cancel, enableSubscription: m.enable, getSubscriptionStatus: vi.fn() }));
vi.mock('@/lib/payments/stripe-recurring', () => ({
  pauseSubscription: m.sPause, resumeSubscription: m.sResume, cancelSubscription: m.sCancel, getSubscriptionStatus: vi.fn(),
  createRecurringCheckout: async () => ({ url: 'https://stripe', sessionId: 'cs_1' }),
}));
vi.mock('@/lib/otp-challenge', async orig => ({ ...(await orig<object>()), verifyRecurringCancellationProof: () => true }));
vi.mock('@/lib/email/client', () => ({ sendEmail: async () => ({}) }));
vi.mock('@/lib/admin-audit', () => ({ logAdminAudit: async () => undefined }));
vi.mock('@/lib/cron-auth', () => ({ verifyCronAuth: () => null }));
vi.mock('@/lib/channels/channel-resolver', () => ({ ChannelResolver: class { async resolveByBusinessId() { return null; } } }));
vi.mock('@/lib/logger', () => {
  const l = { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() };
  return { logger: { ...l, withContext: () => l } };
});

import * as setup from '@/app/api/recurring/setup/route';
import * as cancelRoute from '@/app/api/recurring/cancel/route';
import * as account from '@/app/api/account/route';
import * as exportRoute from '@/app/api/account/export/route';
import * as remindersCron from '@/app/api/cron/subscription-reminders/route';
import * as reminderWorker from '@/lib/recurring/reminder-worker';
import * as manageFlow from '@/lib/bot/flows/recurring-manage.flow';

const sub = (over: Row = {}): Row => ({
  id: 'sub-1', business_id: 'biz-1', gateway: 'paystack', gateway_subscription_code: 'SUB_1', status: 'active',
  customer_phone: '+2348000000001', cancellation_requested_at: null, metadata: { email_token: 'tok' },
  amount: 50, currency: 'NGN', frequency: 'monthly', service_id: 'svc-1', ...over,
});
function seed(...rows: Row[]) {
  m.store = createRecurringStore(rows, {
    businesses: [{ id: 'biz-1', name: 'Shop', slug: 'shop', owner_id: 'owner-1', country_code: m.country, recurring_enabled: true }],
    services: [{ id: 'svc-1', business_id: 'biz-1', name: 'Giving', billing_type: 'recurring' }],
  });
}
const post = (body: unknown) => new NextRequest('http://localhost/x', { method: 'POST', body: JSON.stringify(body) });
const clients = () => [...new Set(m.store.state.writes.map((w: { client: string }) => w.client))];

beforeEach(() => {
  m.country = 'NG';
  for (const f of [m.cancel, m.enable, m.sPause, m.sResume, m.sCancel]) { f.mockReset(); f.mockResolvedValue(true); }
});

it('the store refuses a session write, so a route using the wrong client would fail here', async () => {
  seed(sub());
  const { error } = await m.store.session.from('customer_subscriptions').update({ amount: 1 }).eq('id', 'sub-1');
  expect(error.code).toBe('42501');
  expect(m.store.state.rows[0].amount).toBe(50);
});

describe('web sign-up', () => {
  it.each([['NG', 'paystack'], ['US', 'stripe']])('%s inserts one pending %s record with the service client', async (country, gateway) => {
    m.country = country;
    seed();
    const res = await setup.POST(post({ businessId: 'biz-1', serviceId: 'svc-1', amount: '25', frequency: 'weekly', customerName: 'A', customerEmail: 'a@example.com', customerPhone: '+2348000000001' }));
    expect(res.status).toBe(200);
    expect(m.store.state.rows).toEqual([expect.objectContaining({ status: 'pending', gateway, amount: 25 })]);
    expect(clients()).toEqual(['service']);
  });
});

describe('customer web link', () => {
  it.each(['paystack', 'stripe', 'flutterwave'])('cancels a %s plan with the service client', async gateway => {
    const id = '11111111-1111-4111-8111-111111111111';
    seed(sub({ id, gateway }));
    const res = await cancelRoute.POST(post({ subscriptionId: id, phone: '+2348000000001', cancellationProof: 'proof' }));
    expect(await res.json()).toEqual({ success: true });
    expect(m.store.state.rows[0].status).toBe('cancelled');
    expect(m.store.state.rows[0].cancellation_requested_at).toBeTruthy();
    expect(clients()).toEqual(['service']);
  });
});

describe('account deletion and export', () => {
  it('deletion cancels active and past due plans only, with the service client', async () => {
    seed(sub(), sub({ id: 's2', status: 'past_due' }), sub({ id: 's3', status: 'paused' }));
    const res = await account.DELETE(new NextRequest('http://localhost/api/account', { method: 'DELETE', body: '{}' }));
    expect(res.status).toBe(200);
    expect(m.store.state.rows.map((r: Row) => r.status)).toEqual(['cancelled', 'cancelled', 'paused']);
    expect(clients()).toEqual(['service']);
  });

  it('export reads and never writes', async () => {
    seed(sub());
    const res = await exportRoute.POST(new NextRequest('http://localhost/api/account/export', { method: 'POST' }));
    expect(res.status).toBe(200);
    expect(await res.text()).toContain('sub-1');
    expect(m.store.state.writes).toEqual([]);
  });
});

describe('scheduled jobs', () => {
  it('an unfinished sign-up expires with the service client', async () => {
    seed(sub({ status: 'pending', gateway: 'stripe', created_at: '2020-01-01T00:00:00Z', businesses: { name: 'Shop' } }));
    const res = await remindersCron.GET(new NextRequest('http://localhost/api/cron/subscription-reminders'));
    expect(res.status).toBe(200);
    expect(m.store.state.rows[0].status).toBe('failed');
    expect(clients()).toEqual(['service']);
  });

  it('a reminder moves the next date through the client it is given', async () => {
    seed(sub({ authorization_code: null, next_charge_at: '2020-01-01T00:00:00Z', businesses: { name: 'Shop', slug: 'shop', country_code: 'NG' } }));
    const r = await reminderWorker.processRecurringReminders(m.store.service, async () => true);
    expect(r).toMatchObject({ processed: 1, reminded: 1, errors: 0 });
    expect(m.store.state.rows[0].next_charge_at > '2020-01-02').toBe(true);
  });
});

describe('WhatsApp bot', () => {
  async function step(stepId: string, row: Row) {
    seed(row, sub({ id: 'other-customer', customer_phone: '+2348000000099' }));
    const ctx = createMockContext({ supabase: m.store.service, from: '+2348000000001' });
    ctx.business!.id = 'biz-1';
    ctx.session.session_data._selected_sub_id = 'sub-1';
    return getStep(manageFlow.recurringManageFlow, stepId).prompt!(ctx);
  }

  it('lists the customer’s own plans', async () => {
    const messages = await step('list_subscriptions', sub());
    expect(JSON.stringify(messages)).toContain('sub-1');
    expect(JSON.stringify(messages)).not.toContain('other-customer');
    expect(m.store.state.writes).toEqual([]);
  });

  it.each([
    ['process_cancel', 'active', 'cancelled'], ['process_pause', 'active', 'paused'], ['process_resume', 'paused', 'active'],
  ])('%s works as before', async (stepId, from, to) => {
    for (const gateway of ['paystack', 'stripe', 'flutterwave']) {
      await step(stepId, sub({ gateway, status: from }));
      expect(m.store.state.rows[0].status, gateway).toBe(to);
      expect(clients(), gateway).toEqual(['service']);
    }
  });
});
