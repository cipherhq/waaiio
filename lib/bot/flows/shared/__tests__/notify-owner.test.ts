import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';

vi.mock('@/lib/merchant-notifications/compatibility', () => ({ hasMerchantNotificationIntent: vi.fn().mockResolvedValue(false), hasStoppedMerchantNotifications: vi.fn().mockResolvedValue(false) }));
import { hasMerchantNotificationIntent, hasStoppedMerchantNotifications } from '@/lib/merchant-notifications/compatibility';
afterEach(() => { vi.unstubAllEnvs(); vi.mocked(hasMerchantNotificationIntent).mockResolvedValue(false); vi.mocked(hasStoppedMerchantNotifications).mockResolvedValue(false); });

// Mock email client
vi.mock('@/lib/email/client', () => ({
  sendEmail: vi.fn().mockResolvedValue({}),
}));

vi.mock('@/lib/email/templates', () => ({
  newOrderEmail: vi.fn().mockReturnValue({ subject: 'New Order', html: '<p>order</p>' }),
  newBookingOwnerEmail: vi.fn().mockReturnValue({ subject: 'New Booking', html: '<p>booking</p>' }),
}));

vi.mock('@/lib/logger', () => ({
  logger: { debug: vi.fn(), error: vi.fn(), info: vi.fn(), warn: vi.fn() },
}));

vi.mock('@/lib/constants', async () => {
  const actual = await vi.importActual<Record<string, unknown>>('@/lib/constants');
  return {
    ...actual,
    formatCurrency: vi.fn().mockReturnValue('NGN 5,000'),
  };
});

import { notifyOwnerNewOrder, notifyOwnerNewBooking, notifyOwnerNewTicketSale, notifyOwnerNewDonation, notifyOwnerNewInvoicePayment } from '../notify-owner';
import { sendEmail } from '@/lib/email/client';

const mockSendEmail = sendEmail as ReturnType<typeof vi.fn>;

function createMockSender() {
  return {
    sendText: vi.fn().mockResolvedValue({}),
    sendButtons: vi.fn().mockResolvedValue({}),
    sendList: vi.fn().mockResolvedValue({}),
    sendImage: vi.fn().mockResolvedValue({}),
    sendDocument: vi.fn().mockResolvedValue({}),
    sendAudio: vi.fn().mockResolvedValue({}),
  };
}

interface MockFetchOwnerConfig {
  ownerEmail?: string | null;
  ownerPhone?: string | null;
  waMethod?: string;
  wabaChannelId?: string | null;
  wabaPhone?: string | null;
  subscriptionTier?: string;
  notifyEmailEnabled?: boolean;
  notifySoundEnabled?: boolean;
  notifyWhatsappEnabled?: boolean;
  notifyWhatsappPhone?: string | null;
  notifyMonthlyCount?: number;
  notifyMonthReset?: string | null;
}

function createMockSupabase(cfg: MockFetchOwnerConfig = {}) {
  const {
    ownerEmail = 'owner@test.com',
    ownerPhone = '+2341234567890',
    waMethod = 'shared',
    wabaChannelId = null,
    wabaPhone = null,
    subscriptionTier = 'free',
    notifyEmailEnabled = true,
    notifySoundEnabled = true,
    notifyWhatsappEnabled = false,
    notifyWhatsappPhone = null,
    notifyMonthlyCount = 0,
    notifyMonthReset = null,
  } = cfg;

  return {
    from: vi.fn((table: string) => {
      if (table === 'businesses') {
        return {
          select: vi.fn().mockReturnValue({
            eq: vi.fn().mockReturnValue({
              single: vi.fn().mockResolvedValue({
                data: {
                  phone: '+234000000000',
                  owner_id: 'owner-1',
                  wa_method: waMethod,
                  whatsapp_channel_id: wabaChannelId,
                  subscription_tier: subscriptionTier,
                  profiles: { email: ownerEmail, phone: ownerPhone },
                },
                error: null,
              }),
            }),
          }),
        };
      }
      if (table === 'whatsapp_channels') {
        return {
          select: vi.fn().mockReturnValue({
            eq: vi.fn().mockReturnValue({
              maybeSingle: vi.fn().mockResolvedValue({
                data: wabaPhone ? { phone_number: wabaPhone } : null,
                error: null,
              }),
            }),
          }),
        };
      }
      if (table === 'whatsapp_config') {
        return {
          select: vi.fn().mockReturnValue({
            eq: vi.fn().mockReturnValue({
              maybeSingle: vi.fn().mockResolvedValue({
                data: {
                  notify_email_enabled: notifyEmailEnabled,
                  notify_sound_enabled: notifySoundEnabled,
                  notify_whatsapp_enabled: notifyWhatsappEnabled,
                  notify_whatsapp_phone: notifyWhatsappPhone,
                  notify_monthly_count: notifyMonthlyCount,
                  notify_month_reset: notifyMonthReset,
                },
                error: null,
              }),
            }),
          }),
          update: vi.fn().mockReturnValue({
            eq: vi.fn().mockResolvedValue({ data: null }),
          }),
        };
      }
      return {
        select: vi.fn().mockReturnThis(),
        eq: vi.fn().mockReturnThis(),
        single: vi.fn().mockResolvedValue({ data: null, error: null }),
        maybeSingle: vi.fn().mockResolvedValue({ data: null, error: null }),
        update: vi.fn().mockReturnValue({ eq: vi.fn().mockResolvedValue({ data: null }) }),
      };
    }),
  };
}

const baseOpts = {
  businessId: 'biz-1',
  businessName: 'Test Biz',
  countryCode: 'NG' as const,
  referenceCode: 'REF-001',
  customerName: 'John Doe',
  items: [{ name: 'Widget', quantity: 2, price: 2500 }],
  totalAmount: 5000,
};

describe('notifyOwnerNewOrder', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    process.env.NEXT_PUBLIC_APP_URL = 'https://www.waaiio.com';
  });

  it('sends email when email notifications are enabled', async () => {
    const supabase = createMockSupabase({ notifyEmailEnabled: true });
    const sender = createMockSender();

    await notifyOwnerNewOrder({ supabase: supabase as any, sender: sender as any, ...baseOpts });

    expect(mockSendEmail).toHaveBeenCalledWith(
      expect.objectContaining({ to: 'owner@test.com' }),
    );
  });

  it('does NOT send email when email notifications are disabled', async () => {
    const supabase = createMockSupabase({ notifyEmailEnabled: false });
    const sender = createMockSender();

    await notifyOwnerNewOrder({ supabase: supabase as any, sender: sender as any, ...baseOpts });

    expect(mockSendEmail).not.toHaveBeenCalled();
  });

  it('does NOT send email when owner has no email', async () => {
    const supabase = createMockSupabase({ ownerEmail: null });
    const sender = createMockSender();

    await notifyOwnerNewOrder({ supabase: supabase as any, sender: sender as any, ...baseOpts });

    expect(mockSendEmail).not.toHaveBeenCalled();
  });

  // #1193 F14/F29 (Owner approval 2026-11-29): owner WhatsApp alerts are paid template alerts from
  // the #511 queue. No free text at any plan or count, and no 50/month counter.
  it.each([
    ['free tier under the old limit', 'free', 5],
    ['free tier at the old 50 limit', 'free', 50],
    ['growth tier', 'growth', 999],
  ])('never sends free-form WhatsApp text (%s) and keeps no monthly counter', async (_label, tier, count) => {
    const supabase = createMockSupabase({
      subscriptionTier: tier, notifyWhatsappEnabled: true, notifyWhatsappPhone: '+2349876543210', notifyMonthlyCount: count,
      notifyMonthReset: `${new Date().getFullYear()}-${String(new Date().getMonth() + 1).padStart(2, '0')}-01`,
    });
    const sender = createMockSender();
    await notifyOwnerNewOrder({ supabase: supabase as any, sender: sender as any, ...baseOpts });
    expect(sender.sendText).not.toHaveBeenCalled();
    expect(mockSendEmail).toHaveBeenCalledWith(expect.objectContaining({ to: 'owner@test.com' }));
  });

  it('does nothing when business is not found', async () => {
    const supabase = {
      from: vi.fn(() => ({
        select: vi.fn().mockReturnValue({
          eq: vi.fn().mockReturnValue({
            single: vi.fn().mockResolvedValue({ data: null, error: null }),
          }),
        }),
      })),
    };
    const sender = createMockSender();

    await notifyOwnerNewOrder({ supabase: supabase as any, sender: sender as any, ...baseOpts });

    expect(mockSendEmail).not.toHaveBeenCalled();
    expect(sender.sendText).not.toHaveBeenCalled();
  });
});


describe('#811 durable recipient compatibility (email) after #1193', () => {
  const base = { businessId:'biz-1', businessName:'Shop', countryCode:'NG' as const, referenceCode:'ORD-123', customerName:'Customer', items:[], totalAmount:5000 };
  function dependencies() {
    const db = createMockSupabase({notifyWhatsappEnabled:true,notifyWhatsappPhone:'+2341234567890'});
    return {db: {...db,rpc:vi.fn().mockResolvedValue({data:true,error:null})}, sender:createMockSender()};
  }
  it('a matching #511 email intent still suppresses the legacy email; WhatsApp is never free text and spends no allowance', async () => {
    vi.stubEnv('MERCHANT_NOTIFICATIONS_ENABLED','true');
    const {db,sender}=dependencies(); mockSendEmail.mockClear();
    vi.mocked(hasMerchantNotificationIntent).mockImplementation(async (_db,input)=>input.channel==='email');
    await notifyOwnerNewOrder({...base,supabase:db as any,sender:sender as any});
    expect(mockSendEmail).not.toHaveBeenCalled(); expect(sender.sendText).not.toHaveBeenCalled();
    expect(db.rpc).not.toHaveBeenCalledWith('reserve_merchant_notification_allowance',expect.anything());
    expect(hasMerchantNotificationIntent).toHaveBeenCalledWith(db,expect.objectContaining({businessId:'biz-1',channel:'email',address:'owner@test.com',event:'sale',sourceTable:'orders',reference:'ORD-123'}));
  });
  it('appointment email intent suppresses the appointment email', async () => {
    vi.stubEnv('MERCHANT_NOTIFICATIONS_ENABLED','true');
    const {db,sender}=dependencies(); mockSendEmail.mockClear();
    vi.mocked(hasMerchantNotificationIntent).mockImplementation(async (_db,input)=>input.event==='appointment' && input.channel==='email');
    await notifyOwnerNewBooking({...base,supabase:db as any,sender:sender as any,date:'2026-11-01',time:'10:00',quantity:1,quantityLabel:'person'});
    expect(mockSendEmail).not.toHaveBeenCalled(); expect(sender.sendText).not.toHaveBeenCalled();
  });
  it('invoice, ticket and donation emails are kept; none sends WhatsApp text', async () => {
    vi.stubEnv('MERCHANT_NOTIFICATIONS_ENABLED','true');
    const {db,sender}=dependencies(); mockSendEmail.mockClear();
    vi.mocked(hasMerchantNotificationIntent).mockResolvedValue(true).mockClear();
    const opts={...base,supabase:db as any,sender:sender as any};
    await notifyOwnerNewTicketSale({...opts,eventName:'Event',quantity:1});
    await notifyOwnerNewDonation({...opts,donorName:'Donor',amount:5000});
    await notifyOwnerNewInvoicePayment({...opts,invoiceNumber:'INV-1',amount:5000});
    expect(hasMerchantNotificationIntent).not.toHaveBeenCalled();
    expect(mockSendEmail).toHaveBeenCalledTimes(3); expect(sender.sendText).not.toHaveBeenCalled();
  });
  it('payment-triggered invoice and donation emails hand off only for the matching payment intent', async () => {
    vi.stubEnv('MERCHANT_NOTIFICATIONS_ENABLED','true');
    const {db,sender}=dependencies(); mockSendEmail.mockClear();
    vi.mocked(hasMerchantNotificationIntent).mockClear().mockImplementation(async (_db,input)=>input.channel==='email');
    const opts={...base,paymentId:'payment-1',supabase:db as any,sender:sender as any,amount:5000};
    await notifyOwnerNewDonation({...opts,donorName:'Donor'});
    await notifyOwnerNewInvoicePayment({...opts,invoiceNumber:'INV-1'});
    expect(mockSendEmail).not.toHaveBeenCalled(); expect(sender.sendText).not.toHaveBeenCalled();
    expect(hasMerchantNotificationIntent).toHaveBeenCalledWith(db,expect.objectContaining({event:'payment',sourceTable:'payments',sourceId:'payment-1',channel:'email'}));
  });
});

describe('merchant STOP and legacy owner notifications', () => {
  it.each(['true', 'false'])('with rollout %s no WhatsApp text is sent and email is preserved (STOP is enforced at the paid-alert fence)', async (flag) => {
    mockSendEmail.mockClear();
    vi.stubEnv('MERCHANT_NOTIFICATIONS_ENABLED', flag);
    vi.mocked(hasStoppedMerchantNotifications).mockResolvedValue(true);
    const supabase = createMockSupabase({ notifyWhatsappEnabled: true, notifyWhatsappPhone: '+2341234567890' });
    const sender = createMockSender();
    await notifyOwnerNewOrder({ supabase: supabase as never, sender, businessId: 'biz-stop', businessName: 'Shop', countryCode: 'NG', referenceCode: 'NEW-AFTER-STOP', customerName: 'Customer', items: [], totalAmount: 1000 });
    expect(sender.sendText).not.toHaveBeenCalled();
    expect(mockSendEmail).toHaveBeenCalled();
  });
});
