/**
 * sendProactiveConfirmation → handlePostCompletion — executable boundary tests.
 *
 * Mocks handlePostCompletion, executes real sendProactiveConfirmation,
 * and asserts the intercepted call args for Booking, Reservation, and Order.
 *
 * Proves the exact amountPaid, skipCustomerSpend, and skipAutomation values
 * that send-confirmation passes to post-completion for each payment type.
 */
import { describe, it, expect, vi, beforeEach } from 'vitest';

// ── Static dependency mocks ──
vi.mock('@sentry/nextjs', () => ({ captureException: vi.fn() }));
vi.mock('@/lib/logger', () => ({
  logger: {
    info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn(),
    withContext: () => ({ error: vi.fn(), warn: vi.fn(), info: vi.fn() }),
  },
}));
vi.mock('@/lib/errors', () => ({ safeLogErrorContext: () => ({}) }));
vi.mock('@/lib/utils/phone', () => ({
  stripPlus: (p: string) => p.replace(/^\+/, ''),
}));
vi.mock('@/lib/calendar/generate-links', () => ({
  getCalendarLinksText: vi.fn().mockReturnValue(null),
}));
vi.mock('@/lib/utils/sanitize', () => ({
  sanitizeFilterValue: (v: string) => v,
}));
vi.mock('@/lib/constants', () => ({
  formatCurrency: vi.fn().mockReturnValue('₦8,000'),
}));

// ── Dynamic dependency mocks ──
vi.mock('@/lib/whitelabel', () => ({
  isWhiteLabel: vi.fn().mockReturnValue(false),
}));
vi.mock('@/lib/bot/flows/shared/user', () => ({
  getCustomerName: vi.fn().mockResolvedValue('Jane Doe'),
}));
const { dvaSend } = vi.hoisted(() => ({dvaSend: vi.fn().mockResolvedValue({messageId:'test-receipt'})}));
vi.mock('@/lib/channels/channel-resolver', () => {
  const MockChannelResolver = class {
    resolveByChannelId = vi.fn().mockResolvedValue(null);
    resolveByChannelIdForBusiness = vi.fn().mockResolvedValue({channel:{id:'original-channel',channel_type:'shared'},sender:{sendText:dvaSend}});
    resolveByBusinessId = vi.fn().mockResolvedValue({
      channel: { id: 'ch-dedicated', channel_type: 'dedicated' },
      sender: {
        sendText: vi.fn().mockResolvedValue(undefined),
        sendDocument: vi.fn().mockResolvedValue(undefined),
      },
    });
  };
  return { ChannelResolver: MockChannelResolver };
});
vi.mock('@/lib/bot/flows/shared/notify-owner', () => ({
  notifyOwnerNewBooking: vi.fn().mockResolvedValue(undefined),
  notifyOwnerNewOrder: vi.fn().mockResolvedValue(undefined),
  notifyOwnerNewInvoicePayment: vi.fn().mockResolvedValue(undefined),
  notifyOwnerNewDonation: vi.fn().mockResolvedValue(undefined),
}));
vi.mock('@/lib/email/client', () => ({
  sendEmail: vi.fn().mockResolvedValue(undefined),
}));
vi.mock('@/lib/email/templates', () => ({
  paymentReceivedEmail: vi.fn().mockReturnValue({ subject: 't', html: '<p/>' }),
  bookingConfirmationEmail: vi.fn().mockReturnValue({ subject: 't', html: '<p/>' }),
  donationReceiptEmail: vi.fn().mockReturnValue({ subject: 't', html: '<p/>' }),
}));
vi.mock('@/lib/bot/flows/shared/send-tickets', () => ({
  sendTicketsAfterPurchase: vi.fn().mockResolvedValue({ success: true, tickets: [] }),
}));

vi.mock('@/lib/bot/transaction-followups', () => ({ startTransactionFollowup: vi.fn().mockResolvedValue(undefined) }));
vi.mock('@/lib/payments/transaction-followup', () => ({ resumePaidTransactionFollowup: vi.fn().mockResolvedValue(undefined) }));

// ── TARGET: intercept handlePostCompletion ──
vi.mock('@/lib/bot/flows/shared/post-completion', () => ({
  handlePostCompletion: vi.fn().mockResolvedValue(undefined),
}));

// Post-finalization Save Card is a separate non-blocking lifecycle.
vi.mock('@/lib/payments/saved-card-offer', () => ({
  checkAndOfferSavedCard: vi.fn().mockResolvedValue(undefined),
  retryPendingSavedCardOffer: vi.fn().mockResolvedValue(undefined),
}));

vi.mock('@/lib/merchant-notifications/compatibility', () => ({ hasMerchantNotificationIntent: vi.fn().mockResolvedValue(false) }));

// ── Mock Supabase factory ──
function buildSupabase(paymentType: 'booking' | 'reservation' | 'order', dva?: {allowed:boolean | boolean[]; origin?:string; noPhone?:boolean}) {
  // eslint-disable-next-line
  function chain(): Record<string, any> {
    // eslint-disable-next-line
    const c: Record<string, any> = {};
    ['select', 'eq', 'neq', 'not', 'is', 'in', 'or', 'order', 'limit', 'update', 'insert', 'delete'].forEach(
      m => c[m] = vi.fn().mockReturnValue(c),
    );
    c.single = vi.fn().mockResolvedValue({ data: null, error: null });
    c.maybeSingle = vi.fn().mockResolvedValue({ data: null, error: null });
    return c;
  }

  return {
    rpc: vi.fn().mockImplementation((name: string) => {
      if (name === 'claim_payment_confirmation') {
        return Promise.resolve({
          data: {
            claimed: true, claim_token: 'tok-1',
            payment_id: 'p1', amount: 8000,
            booking_id: paymentType === 'booking' ? 'bk-1' : null,
            reservation_id: paymentType === 'reservation' ? 'res-1' : null,
            invoice_id: null, campaign_id: null,
            order_id: paymentType === 'order' ? 'ord-1' : null,
          },
          error: null,
        });
      }
      if (dva && name === 'svc_dva_confirmation_recipient') return Promise.resolve({data:{allowed:Array.isArray(dva.allowed) ? dva.allowed.shift() ?? false : dva.allowed},error:null});
      if (dva && name === 'claim_confirmation_delivery') return Promise.resolve({data:{claimed:true,attempt_id:'attempt',claim_token:'delivery'},error:null});
      if (dva && name === 'begin_confirmation_send') return Promise.resolve({data:{authorized:true},error:null});
      if (dva && name === 'complete_confirmation_send') return Promise.resolve({data:{completed:true},error:null});
      if (name === 'renew_payment_confirmation_claim') {
        return Promise.resolve({ data: { renewed: true }, error: null });
      }
      if (name === 'finalize_payment_confirmation') {
        return Promise.resolve({ data: { finalized: true }, error: null });
      }
      if (name === 'release_payment_confirmation') {
        return Promise.resolve({ data: { released: true }, error: null });
      }
      if (name === 'terminate_payment_confirmation') {
        return Promise.resolve({data:{terminated:true},error:null});
      }
      return Promise.resolve({ data: null, error: null });
    }),
    from: vi.fn().mockImplementation((table: string) => {
      const c = chain();

      if (table === 'bookings') {
        c.single = vi.fn().mockResolvedValue({
          data: paymentType === 'booking' ? {
            guest_phone: '+2341234567890', guest_email: null,
            guest_name: 'Jane Doe', reference_code: 'BK-001',
            business_id: 'biz-1', date: '2025-01-15', time: '10:00',
            flow_type: 'scheduling', total_amount: 8000, deposit_amount: 0,
            party_size: 1, bot_session_id: null, event_id: null, notes: null,
            businesses: { name: 'Test Biz', country_code: 'NG', address: null, payment_gateway: 'paystack' },
            services: { name: 'Haircut', duration_minutes: 30 },
          } : null,
          error: null,
        });
      }

      if (table === 'reservations') {
        c.single = vi.fn().mockResolvedValue({
          data: paymentType === 'reservation' ? {
            guest_phone: '+2341234567890', guest_name: 'Jane Doe',
            reference_code: 'RES-001', business_id: 'biz-1',
            check_in: '2025-01-20', check_out: '2025-01-22',
            total_amount: 8000, deposit_amount: 0,
            businesses: { name: 'Test Biz', country_code: 'NG', payment_gateway: 'paystack' },
          } : null,
          error: null,
        });
      }

      if (table === 'payments') {
        c.single = vi.fn().mockResolvedValue({
          data: {
            user_id: null, gateway: 'paystack',
            payment_method: dva ? 'dedicated_nuban' : null,
            metadata: dva ? {order_id:'ord-1',_confirmation_origin:dva.origin ?? 'whatsapp',_inbound_channel_id:'original-channel'} : paymentType === 'order' ? { order_id: 'ord-1' } : {},
          },
          error: null,
        });
      }

      if (table === 'orders') {
        const orderData = paymentType === 'order' ? {
          delivery_phone: dva?.noPhone ? null : '+2341234567890', delivery_name: 'Jane Doe',
          delivery_address: null, reference_code: 'ORD-001',
          business_id: 'biz-1', order_items: [],
          businesses: { name: 'Test Biz', country_code: 'NG' },
        } : null;
        c.single = vi.fn().mockResolvedValue({ data: orderData, error: null });
        c.maybeSingle = vi.fn().mockResolvedValue({ data: orderData, error: null });
      }

      if (table === 'businesses') {
        c.single = vi.fn().mockResolvedValue({
          data: { subscription_tier: 'free', owner_id: null },
          error: null,
        });
      }

      return c;
    }),
  };
}

describe('sendProactiveConfirmation → handlePostCompletion call boundary', () => {
  beforeEach(() => { vi.clearAllMocks(); });

  it('Booking: passes real amountPaid + skipCustomerSpend=true', async () => {
    const { sendProactiveConfirmation } = await import('../send-confirmation');
    const { handlePostCompletion } = await import('@/lib/bot/flows/shared/post-completion');
    const { resumePaidTransactionFollowup } = await import('@/lib/payments/transaction-followup');
    const supabase = buildSupabase('booking');

    const result = await sendProactiveConfirmation(
      supabase as never,
      { id: 'p1', amount: 8000, booking_id: 'bk-1', invoice_id: null, campaign_id: null, reservation_id: null, order_id: null },
    );

    expect(result.status).toBe('completed');
    expect(handlePostCompletion).toHaveBeenCalledOnce();
    const args = (handlePostCompletion as ReturnType<typeof vi.fn>).mock.calls[0][0];
    expect(args.amountPaid).toBe(8000);           // Real amount for receipts/loyalty
    expect(args.skipCustomerSpend).toBe(true);    // Stage 2 owns durable spend
    expect(args.businessId).toBe('biz-1');
    expect(args.customerPhone).toBe('+2341234567890');

    // Save Card is reached only after confirmation finalizes successfully.
    const finalizeCallIndex = (supabase.rpc as ReturnType<typeof vi.fn>).mock.calls
      .findIndex(([name]) => name === 'finalize_payment_confirmation');
    expect(finalizeCallIndex).toBeGreaterThanOrEqual(0);
    expect(resumePaidTransactionFollowup).toHaveBeenCalledWith(supabase, 'p1');
    const finalizeOrder = (supabase.rpc as ReturnType<typeof vi.fn>).mock.invocationCallOrder
      [finalizeCallIndex];
    const offerOrder = (resumePaidTransactionFollowup as ReturnType<typeof vi.fn>).mock.invocationCallOrder[0];
    expect(offerOrder).toBeGreaterThan(finalizeOrder);
  });

  it('Reservation: passes real amountPaid + skipCustomerSpend=true', async () => {
    const { sendProactiveConfirmation } = await import('../send-confirmation');
    const { handlePostCompletion } = await import('@/lib/bot/flows/shared/post-completion');
    const supabase = buildSupabase('reservation');

    const result = await sendProactiveConfirmation(
      supabase as never,
      { id: 'p1', amount: 8000, booking_id: null, invoice_id: null, campaign_id: null, reservation_id: 'res-1', order_id: null },
    );

    expect(result.status).toBe('completed');
    expect(handlePostCompletion).toHaveBeenCalledOnce();
    const args = (handlePostCompletion as ReturnType<typeof vi.fn>).mock.calls[0][0];
    expect(args.amountPaid).toBe(8000);           // Real amount for receipts/loyalty
    expect(args.skipCustomerSpend).toBe(true);    // Stage 2 owns durable spend
    expect(args.businessId).toBe('biz-1');
    expect(args.customerPhone).toBe('+2341234567890');
  });

  it('Order: passes real amountPaid + skipCustomerSpend=true (#630 fix)', async () => {
    const { sendProactiveConfirmation } = await import('../send-confirmation');
    const { handlePostCompletion } = await import('@/lib/bot/flows/shared/post-completion');
    const supabase = buildSupabase('order');

    const result = await sendProactiveConfirmation(
      supabase as never,
      { id: 'p1', amount: 8000, booking_id: null, invoice_id: null, campaign_id: null, reservation_id: null, order_id: 'ord-1' },
    );

    expect(result.status).toBe('completed');
    expect(handlePostCompletion).toHaveBeenCalledOnce();
    const args = (handlePostCompletion as ReturnType<typeof vi.fn>).mock.calls[0][0];
    expect(args.amountPaid).toBe(8000);           // Orders: real amount for receipts
    expect(args.skipCustomerSpend).toBe(true);    // Stage 2 owns durable spend
    expect(args.skipAutomation).toBe(true);       // Orders skip automation at webhook
  });
});


describe('#811 owner email handoff', () => {
  it.each([true,false])('suppresses payment email only with exact durable intent: %s', async (hasIntent) => {
    vi.clearAllMocks();
    const { hasMerchantNotificationIntent } = await import('@/lib/merchant-notifications/compatibility');
    const { sendEmail } = await import('@/lib/email/client');
    const { sendProactiveConfirmation } = await import('../send-confirmation');
    vi.mocked(hasMerchantNotificationIntent).mockResolvedValue(hasIntent);
    const db=buildSupabase('booking');
    const original=db.from.getMockImplementation()!;
    db.from.mockImplementation((table:string)=>{
      const query=original(table);
      if(table==='businesses') query.single.mockResolvedValue({data:{subscription_tier:'free',owner_id:'owner-1'},error:null});
      if(table==='profiles') query.single.mockResolvedValue({data:{email:'owner@example.com'},error:null});
      return query;
    });
    await sendProactiveConfirmation(db as never,{id:'p1',amount:8000,booking_id:'bk-1',invoice_id:null,campaign_id:null,reservation_id:null,order_id:null});
    expect(hasMerchantNotificationIntent).toHaveBeenCalledWith(db,{businessId:'biz-1',channel:'email',address:'owner@example.com',event:'payment',sourceTable:'payments',sourceId:'p1'});
    const ownerSends=vi.mocked(sendEmail).mock.calls.filter(([args])=>args.to==='owner@example.com');
    expect(ownerSends).toHaveLength(hasIntent ? 0 : 1);
    vi.mocked(hasMerchantNotificationIntent).mockResolvedValue(false);
  });
});

describe('M672 DVA exact customer emission boundary', () => {
  beforeEach(() => { vi.clearAllMocks(); });
  it('does not call the provider if the recipient changes after the initial check and records definite no-send', async () => {
    const { sendProactiveConfirmation } = await import('../send-confirmation');
    const db=buildSupabase('order',{allowed:[true,false]});
    const result=await sendProactiveConfirmation(db as never,{id:'p1',amount:8000,booking_id:null,invoice_id:null,campaign_id:null,reservation_id:null,order_id:'ord-1'},{titanDva:true});
    expect(dvaSend).not.toHaveBeenCalled();
    expect(db.rpc).toHaveBeenCalledWith('fail_confirmation_send',{
      p_attempt_id:'attempt',p_claim_token:'delivery',p_failure_type:'failed',p_failure_reason:'dva_recipient_not_authorized',
    });
    expect(result.status).toBe('retryable_failed');
    expect(db.rpc.mock.calls.some(([name])=>name==='finalize_payment_confirmation')).toBe(false);
  });
  it('preserves the non-WhatsApp DVA confirmation path without imposing the WhatsApp-only validator', async () => {
    const { sendProactiveConfirmation } = await import('../send-confirmation');
    const db=buildSupabase('order',{allowed:false,origin:'web'});
    const result=await sendProactiveConfirmation(db as never,{id:'p1',amount:8000,booking_id:null,invoice_id:null,campaign_id:null,reservation_id:null,order_id:'ord-1'},{titanDva:true});
    expect(dvaSend).toHaveBeenCalledTimes(1);
    expect(db.rpc.mock.calls.some(([name])=>name==='svc_dva_confirmation_recipient')).toBe(false);
    expect(result.status).toBe('completed');
  });
  it.each(['web','whatsapp'])('preserves the expected %s DVA outcome when there is no customer phone',async(origin)=>{
    const {sendProactiveConfirmation}=await import('../send-confirmation');
    const db=buildSupabase('order',{allowed:false,origin,noPhone:true});
    const result=await sendProactiveConfirmation(db as never,{id:'p1',amount:8000,booking_id:null,invoice_id:null,campaign_id:null,reservation_id:null,order_id:'ord-1'},{titanDva:true});
    expect(dvaSend).not.toHaveBeenCalled();
    expect(db.rpc.mock.calls.some(([name])=>name==='svc_dva_confirmation_recipient')).toBe(false);
    expect(result.status).toBe(origin==='web'?'not_deliverable':'retryable_failed');
    expect(db.rpc.mock.calls.some(([name])=>name==='terminate_payment_confirmation')).toBe(origin==='web');
  });
  it.each([false,true])('uses original scoped recipient and sender proof before actual confirmation (%s)', async allowed => {
    const { sendProactiveConfirmation } = await import('../send-confirmation');
    const { handlePostCompletion } = await import('@/lib/bot/flows/shared/post-completion');
    const db=buildSupabase('order',{allowed});
    const result=await sendProactiveConfirmation(db as never,{id:'p1',amount:8000,booking_id:null,invoice_id:null,campaign_id:null,reservation_id:null,order_id:'ord-1'},{titanDva:true});
    expect(db.rpc).toHaveBeenCalledWith('svc_dva_confirmation_recipient',{
      p_payment_id:'p1',p_recipient:'+2341234567890',p_channel_id:'original-channel',p_claim_token:'tok-1',p_followup_id:null,
    });
    expect(dvaSend).toHaveBeenCalledTimes(allowed?1:0);
    expect(db.rpc.mock.calls.some(([name])=>name==='begin_confirmation_send')).toBe(allowed);
    const args=vi.mocked(handlePostCompletion).mock.calls[0][0];
    expect(await args.authorizeCustomerSend?.('2341234567890')).toBe(allowed);
    expect(result.status).toBe(allowed?'completed':'retryable_failed');
    expect(db.rpc.mock.calls.some(([name])=>name==='finalize_payment_confirmation')).toBe(allowed);
  });
});
