/**
 * #1193 slice 2 server notices. Real raiseMerchantAlertNotice, real deliverMerchantNotification,
 * real handleMerchantAlertOptIn and real checkLowBalanceAlerts against in-memory databases that
 * behave like PostgREST for the calls they make (alerts primary key refuses a duplicate with 23505).
 * Email and WhatsApp are doubles at their boundaries.
 *   F18 / W4, W4b (Q14): one dashboard alert + email per paused episode, even for simultaneous refusals
 *   F32 / W11, F6 / W16: notices on fence refusals; F28 / W12 wording
 *   F8b / W3 (Q3b): owner link confirmation reply; staff reply unchanged
 *   F20 / W5, F21: low-balance warning mentions alerts and estimates with the utility rate
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';

const h = vi.hoisted(() => ({ sendEmail: vi.fn(), resolve: vi.fn(), sendTemplate: vi.fn() }));
vi.mock('@/lib/email/client', () => ({ sendEmail: (...a: unknown[]) => h.sendEmail(...a) }));
vi.mock('@/lib/channels/channel-resolver', () => ({ ChannelResolver: class { resolveByChannelIdForBusiness = h.resolve; } }));

import { merchantAlertNoticeId, merchantAlertNoticeText, raiseMerchantAlertNotice } from '@/lib/merchant-notifications/alert-notices';
import { deliverMerchantNotification } from '@/lib/merchant-notifications/delivery';
import { handleMerchantAlertOptIn } from '@/lib/bot/merchant-alert-optin';
import { checkLowBalanceAlerts, resetLowBalanceSettingsCache } from '@/lib/messaging/low-balance-alerts';
import type { MerchantNotificationDelivery } from '@/lib/merchant-notifications/types';
import { notifyOwnerGeneric } from '@/lib/bot/flows/shared/notify-owner';

/** In-memory tables; `alerts` enforces its primary key like PostgreSQL. */
function makeDb(tables: Record<string, unknown> = {}, rpc: Record<string, unknown> = {}) {
  const alerts = new Map<string, Record<string, unknown>>();
  const db: any = {
    alerts,
    from: vi.fn((table: string) => {
      const q: any = {};
      for (const m of ['select', 'eq', 'is', 'order', 'limit', 'lte', 'gte', 'in', 'not']) q[m] = vi.fn(() => q);
      q.insert = vi.fn(async (row: Record<string, unknown>) => {
        if (table !== 'alerts') return { error: null };
        await Promise.resolve(); // let a simultaneous caller interleave
        if (alerts.has(row.id as string)) return { error: { code: '23505', message: 'duplicate key' } };
        alerts.set(row.id as string, row);
        return { error: null };
      });
      q.update = vi.fn(() => q);
      const row = tables[table];
      q.maybeSingle = vi.fn(async () => ({ data: Array.isArray(row) ? row[0] ?? null : row ?? null, error: null }));
      q.single = q.maybeSingle;
      q.then = (r: (v: unknown) => unknown) => r({ data: Array.isArray(row) ? row : row ? [row] : [], error: null });
      return q;
    }),
    rpc: vi.fn(async (name: string) => ({ data: name in rpc ? rpc[name] : true, error: null })),
  };
  return db;
}
const biz = { name: 'Mama Put', profiles: { email: 'owner@test.com' } };

beforeEach(() => {
  vi.clearAllMocks();
  process.env.MERCHANT_NOTIFICATIONS_ENABLED = 'true';
  h.sendEmail.mockResolvedValue({ success: true, id: 'e1' });
});

describe('#1193 one-time notices', () => {
  it('F18: two balance refusals at the same moment create exactly one dashboard alert and one email (W4)', async () => {
    const db = makeDb({ businesses: biz, messaging_allowances: { id: 'topup-1' } });
    const results = await Promise.all([raiseMerchantAlertNotice(db, 'biz', 'paused_balance'), raiseMerchantAlertNotice(db, 'biz', 'paused_balance')]);
    expect(results.filter(Boolean)).toHaveLength(1);
    expect(db.alerts.size).toBe(1);
    expect(h.sendEmail).toHaveBeenCalledTimes(1);
    expect(h.sendEmail.mock.calls[0][0]).toMatchObject({ to: 'owner@test.com', subject: 'WhatsApp alerts paused — Mama Put' });
    const [row] = [...db.alerts.values()];
    expect(row.message).toBe('Your messaging balance has run out, so WhatsApp alerts for Mama Put are paused. Email alerts are still on. Top up to turn WhatsApp alerts back on: https://www.waaiio.com/dashboard/billing');
  });

  it('F18: after a top-up (new allowance) a new run-out gives a second W4; the same episode never does', async () => {
    const tables: Record<string, unknown> = { businesses: biz, messaging_allowances: { id: 'topup-1' } };
    const db = makeDb(tables);
    expect(await raiseMerchantAlertNotice(db, 'biz', 'paused_balance')).toBe(true);
    expect(await raiseMerchantAlertNotice(db, 'biz', 'paused_balance')).toBe(false);
    tables.messaging_allowances = { id: 'topup-2' }; // the merchant tops up, then runs out again
    expect(await raiseMerchantAlertNotice(db, 'biz', 'paused_balance')).toBe(true);
    expect(db.alerts.size).toBe(2);
  });

  it('Q14 / W4b: one spending-limit notice per calendar month, with the reset date', () => {
    expect(merchantAlertNoticeId('biz', 'paused_cap', '2026-11')).toBe(merchantAlertNoticeId('biz', 'paused_cap', '2026-11'));
    expect(merchantAlertNoticeId('biz', 'paused_cap', '2026-11')).not.toBe(merchantAlertNoticeId('biz', 'paused_cap', '2026-12'));
    expect(merchantAlertNoticeText('paused_cap', 'Mama Put', {}, new Date('2026-11-29T10:00:00Z')).body)
      .toBe("You've reached this month's messaging spending limit, so WhatsApp alerts for Mama Put are paused until December 1, 2026 or until you raise the limit. Email alerts are still on.");
  });

  it('W11, W16 and W12 use the approved wording', () => {
    expect(merchantAlertNoticeText('number_now_bot', 'Mama Put', { number: '+2348012345678' })).toMatchObject({
      subject: 'WhatsApp alerts stopped for +2348012345678',
      body: "+2348012345678 is now connected as your business's WhatsApp bot number, so we've stopped sending alerts to it. Add a different number to keep getting WhatsApp alerts. Email alerts are still on." });
    expect(merchantAlertNoticeText('price_rise', 'Mama Put', { oldPrice: { minor: 1300, currency: 'NGN' }, newPrice: { minor: 1500, currency: 'NGN' } })).toMatchObject({
      subject: 'WhatsApp alert price changed — please confirm',
      body: "The price of a WhatsApp alert has gone up from ₦13.00 to ₦15.00. We've paused WhatsApp alerts for Mama Put until you confirm the new price. Email alerts are still on." });
    expect(merchantAlertNoticeText('existing_confirm', 'Mama Put', { number: '+2348033333333', newPrice: { minor: 1300, currency: 'NGN' } })).toMatchObject({
      subject: 'Confirm your WhatsApp alerts',
      body: "WhatsApp alerts now cost ₦13.00 each from your messaging balance. Confirm to keep getting them on +2348033333333. Until you confirm, we'll only send alerts by email." });
  });
});

describe('#1193 delivery raises the notices', () => {
  const delivery = (): MerchantNotificationDelivery => ({ id: 'd', business_id: 'biz', recipient_id: 'r', channel: 'whatsapp', address: '+2348012345678',
    whatsapp_channel_id: 'c', event: 'payment', source_table: 'alert_events', source_id: 's', claim_token: 'k', payload: { title: 'T', reference: 'R', detail: 'D' } });
  beforeEach(() => {
    h.resolve.mockResolvedValue({ sender: { sendTemplate: h.sendTemplate }, cloud: { getTemplates: async () => ({ data: [{ name: 'name_waaiio_merchant_alert_v1', status: 'APPROVED', category: 'UTILITY', language: 'en' }] }) } });
  });

  it('F17/F18: a zero-balance refusal is stored as insufficient_balance and raises W4 once', async () => {
    h.sendTemplate.mockRejectedValue(new Error('Financial authorization denied: insufficient_allowance_balance'));
    const db = makeDb({ businesses: biz, messaging_allowances: { id: 'topup-1' } }, { svc_fence_merchant_alert: { dispatched: true, config_version_id: 'c', cost_minor: 1300, currency: 'NGN' } });
    expect(await deliverMerchantNotification(db, delivery())).toBe('failed');
    expect(db.rpc).toHaveBeenCalledWith('finish_merchant_notification', expect.objectContaining({ p_state: 'failed', p_reason: 'insufficient_balance' }));
    expect([...db.alerts.values()].map((a: any) => a.metadata.kind)).toEqual(['paused_balance']);
  });

  it('Q14: a spend-cap refusal raises W4b', async () => {
    h.sendTemplate.mockRejectedValue(new Error('Financial authorization denied: spend_cap_exceeded'));
    const db = makeDb({ businesses: biz }, { svc_fence_merchant_alert: { dispatched: true } });
    await deliverMerchantNotification(db, delivery());
    expect([...db.alerts.values()].map((a: any) => a.metadata.kind)).toEqual(['paused_cap']);
  });

  it('F32: a number now connected as a bot number raises W11 and sends nothing', async () => {
    const db = makeDb({ businesses: biz }, { svc_fence_merchant_alert: { dispatched: false, reason: 'recipient_is_bot_number' } });
    expect(await deliverMerchantNotification(db, delivery())).toBe('suppressed');
    expect(h.sendTemplate).not.toHaveBeenCalled();
    expect([...db.alerts.values()].map((a: any) => [a.metadata.kind, a.metadata.episode])).toEqual([['number_now_bot', '+2348012345678']]);
  });

  it('W16: two paused numbers for one price rise give one notice; W12 needs a price; email buttons use the approved labels', async () => {
    const db = makeDb({ businesses: biz, merchant_alert_agreements: { id: 'ag-owner', price_minor: 1300, currency: 'NGN' } },
      { svc_fence_merchant_alert: { dispatched: false, reason: 'price_above_agreed' }, svc_merchant_alert_price: { available: true, cost_minor: 1500, currency: 'NGN' } });
    await deliverMerchantNotification(db, delivery());
    db.from.mockClear();
    const staffDb = makeDb({ businesses: biz, merchant_alert_agreements: { id: 'ag-staff', price_minor: 1300, currency: 'NGN' } },
      { svc_fence_merchant_alert: { dispatched: false, reason: 'price_above_agreed' }, svc_merchant_alert_price: { available: true, cost_minor: 1500, currency: 'NGN' } });
    staffDb.alerts = db.alerts;
    const insert = staffDb.from; staffDb.from = vi.fn((t: string) => { const q = insert(t); if (t === 'alerts') q.insert = vi.fn(async (r: any) => db.alerts.has(r.id) ? { error: { code: '23505' } } : (db.alerts.set(r.id, r), { error: null })); return q; });
    await deliverMerchantNotification(staffDb, { ...delivery(), address: '+2348099999999', recipient_id: 'staff' });
    expect(db.alerts.size).toBe(1);
    expect(h.sendEmail).toHaveBeenCalledTimes(1);
    expect(h.sendEmail.mock.calls[0][0].html).toContain('>Confirm new price</a>');
    expect(await raiseMerchantAlertNotice(makeDb({ businesses: biz }), 'biz', 'existing_confirm', { number: '+2348033333333' })).toBe(false);
    const w12 = makeDb({ businesses: biz });
    await raiseMerchantAlertNotice(w12, 'biz', 'existing_confirm', { number: '+2348033333333', newPrice: { minor: 1300, currency: 'NGN' } });
    expect(h.sendEmail.mock.calls.at(-1)![0].html).toContain('>Confirm WhatsApp alerts</a>');
  });

  it('F6/Q1b: a price above the agreed price raises W16 once per rise', async () => {
    const db = makeDb({ businesses: biz, merchant_alert_agreements: { id: 'ag', price_minor: 1300, currency: 'NGN' } },
      { svc_fence_merchant_alert: { dispatched: false, reason: 'price_above_agreed' }, svc_merchant_alert_price: { available: true, cost_minor: 1500, currency: 'NGN' } });
    await deliverMerchantNotification(db, delivery());
    await deliverMerchantNotification(db, delivery());
    expect([...db.alerts.values()].map((a: any) => [a.metadata.kind, a.metadata.episode])).toEqual([['price_rise', 'NGN:1500']]);
    expect(h.sendEmail).toHaveBeenCalledTimes(1);
  });
});

describe('#1193 F8b / W3 owner welcome', () => {
  const channel = { id: 'ch', channel_type: 'shared', provider: 'meta_cloud', is_active: true };
  const confirm = (db: any, sendReply: (t: string) => Promise<unknown>) => handleMerchantAlertOptIn({ db, provenance: 'verified_meta_webhook',
    from: '2348012345678', text: `WAAIIO ALERTS ${'a'.repeat(43)}`, messageType: 'text', channel, sendReply });

  it('the owner confirming their own number gets W3 as the reply', async () => {
    const db = makeDb({ merchant_notification_recipients: { business_id: 'biz', is_owner: true }, businesses: { name: 'Mama Put' } },
      { consume_merchant_notification_invitation: { verified: true, recipient_id: 'r' }, svc_merchant_alert_price: { available: true, cost_minor: 1300, currency: 'NGN' } });
    const reply = vi.fn(async () => {});
    await confirm(db, reply);
    expect(reply).toHaveBeenCalledWith("Waaiio alerts are on for Mama Put. We'll message this number about new orders, bookings and payments. Each alert costs ₦13.00 from your messaging balance. Reply STOP to stop these alerts.");
  });

  it('a staff member confirming gets the existing reply, unchanged (B2)', async () => {
    const db = makeDb({ merchant_notification_recipients: { business_id: 'biz', is_owner: false } }, { consume_merchant_notification_invitation: { verified: true, recipient_id: 'r' } });
    const reply = vi.fn(async () => {});
    await confirm(db, reply);
    expect(reply).toHaveBeenCalledWith('Business notifications are now enabled for this number. Reply STOP at any time to stop these alerts.');
  });
});

describe('#1193 F20/F21 low-balance warning with WhatsApp alerts on', () => {
  it('adds W5 and estimates with the utility (alert) rate', async () => {
    resetLowBalanceSettingsCache();
    const db = makeDb({
      platform_config_versions: { config_snapshot: { messaging_financial_gate: true, messaging_pricing: { NGN: { rates: { NG: { service: 0, utility: 1300, '*': 500 } }, default_cost_minor: 500 } } } },
      platform_settings: [],
      businesses: { country_code: 'NG', name: 'Mama Put', profiles: { email: 'owner@test.com' } },
      messaging_allowances: [{ id: 'a1', currency_code: 'NGN', remaining_minor: 13000, expires_at: null, created_at: '2026-11-01T00:00:00Z' }],
      merchant_alert_agreements: [{ id: 'ag' }],
      merchant_alert_settings: null,
      alerts: null,
    });
    await checkLowBalanceAlerts(db, 'biz', new Date('2026-11-29T10:00:00Z'));
    const [alert] = [...db.alerts.values()] as any[];
    expect(String(alert.message).replace(/\u00a0/g, ' ')).toBe('Your messaging balance is NGN 130.00. It pays for SMS, campaigns and your WhatsApp alerts. Bot replies to customers are free. Your WhatsApp alerts use this balance too (₦13.00 each). They will pause if it runs out.');
    expect(alert.metadata).toMatchObject({ estimated_messages: 10 });
    expect(alert.message).toContain('Your WhatsApp alerts use this balance too (₦13.00 each). They will pause if it runs out.');
    expect(h.sendEmail.mock.calls[0][0].html).toContain('Your WhatsApp alerts use this balance too (₦13.00 each). They will pause if it runs out.');
  });
});

describe('#1193 F28 / W12 existing WhatsApp opt-in', () => {
  it('the first owner alert for a merchant with the old WhatsApp setting on raises W12 once; email still goes', async () => {
    const db = makeDb({
      businesses: { phone: '+1', owner_id: 'u', wa_method: 'shared', whatsapp_channel_id: null, metadata: null, name: 'Mama Put', profiles: { email: 'owner@test.com', phone: null } },
      whatsapp_config: { notify_email_enabled: true, notify_sound_enabled: true, notify_whatsapp_enabled: true, notify_whatsapp_phone: '+2348033333333' },
      merchant_alert_agreements: null,
    }, { svc_merchant_alert_price: { available: true, cost_minor: 1300, currency: 'NGN' } });
    await notifyOwnerGeneric({ supabase: db, businessId: 'biz', subject: 'New review', emailHtml: '<p>x</p>', whatsappText: 'x' });
    await notifyOwnerGeneric({ supabase: db, businessId: 'biz', subject: 'New review', emailHtml: '<p>x</p>', whatsappText: 'x' });
    await vi.waitFor(() => expect(db.alerts.size).toBe(1));
    const [row] = [...db.alerts.values()] as any[];
    expect(row.metadata.kind).toBe('existing_confirm');
    expect(row.message).toBe("WhatsApp alerts now cost ₦13.00 each from your messaging balance. Confirm to keep getting them on +2348033333333. Until you confirm, we'll only send alerts by email.");
    expect(h.sendEmail.mock.calls.filter((c: any[]) => c[0].subject === 'Confirm your WhatsApp alerts')).toHaveLength(1);
    expect(h.sendEmail.mock.calls.filter((c: any[]) => c[0].subject === 'New review')).toHaveLength(2);
  });
});
