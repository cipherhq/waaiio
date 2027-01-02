/**
 * #1712 (Owner 2026-12-31, "Fix it"): when a shop confirms a bank-transfer ticket payment, the
 * tickets are created and sent to the customer the same as a card payment.
 *
 * Real modules: the pending-transfers confirm and approve routes, Payment Authority, the shared
 * sendProactiveConfirmation, send-tickets, terminal-effects and sendOrEmail. Faked: the database
 * (tables and RPCs, with a stateful confirmation claim), the WhatsApp sender, PDF rendering, and
 * modules that only notify the owner or start the follow-up.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';

const h = vi.hoisted(() => ({
  sends: [] as string[],
  rpcs: [] as Array<{ name: string; args: Record<string, unknown> }>,
  inserts: [] as string[],
  state: {
    transferStatus: 'pending',
    flowType: 'ticketing',
    confirmResult: { confirmed: true, approved: true, payment_id: 'pay-1712' } as Record<string, unknown>,
    payment: {} as Record<string, unknown>,
    confirmationSent: false,
  },
}));

vi.mock('@/lib/logger', () => {
  const quiet = { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() };
  return { logger: { ...quiet, withContext: () => quiet } };
});
vi.mock('@sentry/nextjs', () => ({ captureException: vi.fn(), captureMessage: vi.fn() }));
vi.mock('@/lib/payments/proactive-localization', () => ({
  resolveProactiveLocalization: vi.fn(async () => ({ language: 'en', translate: async (t: string) => t })),
}));
vi.mock('@/lib/capabilities/service', () => ({ getEnabledCapabilities: vi.fn(async () => []) }));
vi.mock('@/lib/pdf/ticket-generator', () => ({ generateTicketsPdf: vi.fn(async () => Buffer.from('%PDF-ticket')) }));
vi.mock('@/lib/pdf/receipt-generator', () => ({ generateReceiptPdf: vi.fn(async () => Buffer.from('%PDF-receipt')) }));
vi.mock('@/lib/bot/flows/shared/notify-owner', () => ({
  notifyOwnerNewPayment: vi.fn(async () => undefined),
  notifyOwnerNewBooking: vi.fn(async () => undefined),
}));
vi.mock('@/lib/email/client', () => ({ sendEmail: vi.fn(async () => ({ success: true, id: 'e1' })) }));
vi.mock('@/lib/merchant-notifications/compatibility', () => ({ hasMerchantNotificationIntent: vi.fn(async () => false) }));
vi.mock('@/lib/bot/automation/sequence-service', () => ({ triggerSequences: vi.fn(async () => undefined) }));
vi.mock('@/lib/bot/automation/rules-engine', () => ({ evaluateRules: vi.fn(async () => undefined) }));
vi.mock('@/lib/bot/automation/sealed-rule-actions', () => ({ runSealedRuleActions: vi.fn(async () => undefined) }));
vi.mock('@/lib/intake/send', () => ({ deliverAfterBookingIntake: vi.fn(async () => undefined) }));
vi.mock('@/lib/bot/transaction-followups', () => ({ startTransactionFollowup: vi.fn(async () => undefined) }));
vi.mock('@/lib/payments/transaction-followup', () => ({ resumePaidTransactionFollowup: vi.fn(async () => undefined) }));
vi.mock('@/lib/payments/session-terminalization', () => ({ terminalizeOriginatingSession: vi.fn(async () => ({ status: 'deactivated' })) }));
vi.mock('@/lib/sms/send', () => ({ sendBusinessSms: vi.fn(async () => ({ status: 'skipped', reason: 'business_not_eligible' })) }));
vi.mock('@/lib/customer-block', () => ({ customerEmailSendBlocked: vi.fn(async () => false) }));
vi.mock('@/lib/shop/web-bank-merchant', () => ({
  classifyManagedTransfer: vi.fn(async () => ({ kind: 'legacy' })),
  resumeManagedFulfillment: vi.fn(),
}));
vi.mock('@/lib/payments/transfer-link-check', () => ({
  alreadyPaidOnline: vi.fn(async () => null),
  checkOpenLink: vi.fn(async () => null),
  REFUSED_BY_DATABASE: {},
}));
vi.mock('@/lib/bot/flows/shared/notifications', () => ({ createNotification: vi.fn(async () => undefined) }));

const seq = { n: 0 };
const sender = {
  sendText: vi.fn(async (m: { text: string }) => { h.sends.push(`text:${m.text.split('\n')[0]}`); return { success: true, messageId: `wamid.${++seq.n}` }; }),
  sendImage: vi.fn(async (m: { caption?: string }) => { h.sends.push(`image:${/TK-\d+/.exec(m.caption || '')?.[0]}`); return { success: true, messageId: `wamid.${++seq.n}` }; }),
  sendDocument: vi.fn(async (m: { filename: string }) => { h.sends.push(`document:${m.filename}`); return { success: true, messageId: `wamid.${++seq.n}` }; }),
  sendButtons: vi.fn(async () => ({ success: true, messageId: `wamid.${++seq.n}` })),
  sendList: vi.fn(async () => ({ success: true, messageId: `wamid.${++seq.n}` })),
};
vi.mock('@/lib/channels/channel-resolver', () => ({
  ChannelResolver: class {
    async resolveByChannelIdForBusiness() { return { channel: { id: 'ch-1' }, channelId: 'ch-1', sender }; }
    async resolveByBusinessId() { return { channel: { id: 'ch-1' }, channelId: 'ch-1', sender }; }
  },
}));

const BUSINESS_ID = 'biz-1712';
const PAYMENT_ID = 'pay-1712';
function booking() {
  return {
    id: 'bk-1712', payment_id: PAYMENT_ID, guest_phone: '+2348000001712', guest_email: null, guest_name: 'Ada',
    quantity: 2, party_size: 2, event_id: 'ev-1', reference_code: 'WA-TK-4641', business_id: BUSINESS_ID,
    date: '2027-01-10', time: '18:00', flow_type: h.state.flowType, total_amount: 6000, deposit_amount: null,
    bot_session_id: null, notes: null, metadata: null,
    businesses: { name: 'TestBiz', country_code: 'NG', address: 'Lagos', payment_gateway: 'paystack' }, services: null,
  };
}
function directPayment() {
  return {
    id: PAYMENT_ID, amount: 6000, currency: 'NGN', gateway: 'direct', status: 'success', booking_id: 'bk-1712',
    invoice_id: null, campaign_id: null, reservation_id: null, order_id: null, gateway_fee: 0,
    payment_method: 'bank_transfer', finalization_completed_at: '2026-12-31T15:11:00Z', payment_authority_version: 1,
    fee_policy_version: 0, metadata: { _direct_transfer: true, pending_transfer_id: 'xf-1712', customer_phone: '+2348000001712' },
  };
}
function transfer() {
  return {
    id: 'xf-1712', order_id: null, booking_id: 'bk-1712', invoice_id: null, reservation_id: null, business_id: BUSINESS_ID,
    customer_phone: '+2348000001712', status: h.state.transferStatus, metadata: {}, reference_code: 'WA-7420',
    expected_amount: 600000, currency: 'NGN',
  };
}

function tableData(table: string, sel: string): unknown {
  switch (table) {
    case 'pending_transfers': return transfer();
    case 'bookings': return booking();
    case 'payments':
      if (sel.includes('finalization_completed_at')) return h.state.payment;
      if (sel.includes('currency')) return { currency: 'NGN', campaign_id: null };
      if (sel.includes('refund_amount')) return [{ amount: 6000, refund_amount: 0 }];
      return { gateway: 'direct', payment_method: 'bank_transfer', metadata: h.state.payment.metadata };
    case 'businesses': return { name: 'TestBiz', country_code: 'NG', subscription_tier: 'pro', is_whitelabel: false, logo_url: null, owner_id: null, metadata: {} };
    case 'event_ticket_types': return [];
    case 'events': return { id: 'ev-1', name: 'Tech Meetup', date: '2027-01-10', time: '18:00', venue: 'Lagos', image_url: null, price: 3000 };
    case 'payment_receipt_applications': return { file_path: `receipts/${BUSINESS_ID}/${PAYMENT_ID}.pdf`, generation_state: 'completed' };
    case 'payment_confirmation_deliveries': return [{ delivery_status: 'accepted' }];
    default: return null;
  }
}

function from(table: string) {
  let op = 'select';
  let sel = '';
  let ids: string[] = [];
  const b: Record<string, unknown> = {};
  for (const m of ['eq', 'neq', 'is', 'not', 'or', 'order', 'limit', 'like', 'gte', 'lte', 'gt', 'lt', 'filter', 'match', 'range', 'contains']) b[m] = () => b;
  b.in = (_c: string, v: string[]) => { ids = v; return b; };
  b.select = (s = '') => { if (op === 'select' || op === 'update') sel = s; return b; };
  b.insert = () => { op = 'insert'; h.inserts.push(table); return b; };
  b.update = () => { op = 'update'; return b; };
  b.upsert = () => { op = 'upsert'; return b; };
  b.delete = () => { op = 'delete'; return b; };
  const resolve = () => {
    if (table === 'whatsapp_delivery_waits') {
      return { data: op === 'select' ? ids.map(id => ({ wamid: id, status: 'delivered' })) : null, error: null };
    }
    // Customer email lookups (sendOrEmail's findCustomerEmail) find none.
    if (table === 'customer_profiles' || (table === 'bookings' && sel === 'guest_email')) return { data: [], error: null };
    return { data: tableData(table, sel), error: null };
  };
  b.single = () => Promise.resolve(resolve());
  b.maybeSingle = () => Promise.resolve(resolve());
  b.then = (ok: (v: unknown) => unknown, ko: (e: unknown) => unknown) => Promise.resolve(resolve()).then(ok, ko);
  return b;
}

const fixedRpc: Record<string, unknown> = {
  renew_payment_confirmation_claim: { renewed: true },
  release_payment_confirmation: { released: true },
  terminate_cancelled_event_confirmation: { terminated: false, reason: 'not_cancelled' },
  initialize_terminal_effects: { initialized: true },
  reserve_terminal_effect: { reserved: true, effect_token: 'eff-tok' },
  begin_terminal_external_emission: { authorized: true },
  complete_internal_effect: { completed: true },
  complete_external_effect: { completed: true },
  skip_optional_effect: { skipped: true },
  claim_confirmation_delivery: { claimed: true, attempt_id: 'att-1', claim_token: 'del-tok' },
  begin_confirmation_send: { authorized: true },
  complete_confirmation_send: { completed: true },
  finalize_free_ticket_booking: { success: true },
  authorize_event_ticket_emission: { authorized: true, emission_id: 'em-1' },
  finalize_event_ticket_emission: { finalized: true },
  apply_payment_customer_visit_once: { applied: false },
  apply_payment_loyalty_once: { applied: false },
};

async function rpc(name: string, args: Record<string, unknown> = {}) {
  h.rpcs.push({ name, args });
  switch (name) {
    case 'confirm_nonorder_transfer_atomic': return { data: h.state.confirmResult, error: null };
    // The shared confirmation claim: a payment whose confirmation was sent is never claimed again.
    case 'claim_payment_confirmation':
      return h.state.confirmationSent
        ? { data: { claimed: false, already_completed: true, reason: 'already_sent' }, error: null }
        : { data: { claimed: true, claim_token: 'tok-1712', payment_id: PAYMENT_ID, amount: 6000, booking_id: 'bk-1712', order_id: null, payment_authority_version: 1 }, error: null };
    case 'finalize_payment_confirmation':
      h.state.confirmationSent = true;
      return { data: { finalized: true }, error: null };
    case 'converge_event_ticket_booking': {
      const n = Number(args.p_quantity);
      const tickets = Array.from({ length: n }, (_, i) => ({ ticketCode: `TK-${i + 1}`, ticketNumber: i + 1, totalTickets: n }));
      return { data: { success: true, outcome: 'issued', tickets }, error: null };
    }
    default: return { data: fixedRpc[name] ?? null, error: null };
  }
}

const service = {
  from, rpc: vi.fn(rpc),
  storage: { from: (bucket: string) => ({ upload: async () => ({ error: null }), createSignedUrl: async (p: string) => ({ data: { signedUrl: `https://storage.invalid/${bucket}/${p}` }, error: null }) }) },
};
vi.mock('@/lib/supabase/service', () => ({ createServiceClient: () => service }));
vi.mock('@/lib/supabase/server', () => ({
  createClient: async () => ({
    auth: { getUser: async () => ({ data: { user: { id: 'owner-1' } }, error: null }) },
    from: () => {
      const q: Record<string, unknown> = {};
      q.select = () => q;
      q.eq = () => q;
      q.maybeSingle = async () => ({ data: { id: BUSINESS_ID, subscription_tier: 'pro' }, error: null });
      return q;
    },
  }),
}));

import { PATCH } from '@/app/api/dashboard/pending-transfers/[id]/route';
import { POST as APPROVE } from '@/app/api/dashboard/pending-transfers/[id]/approve/route';

const confirm = (approve: boolean) => PATCH(new Request('http://x', {
  method: 'PATCH', body: JSON.stringify({ action: 'confirm', business_id: BUSINESS_ID, approve_fulfillment: approve }),
}) as never, { params: Promise.resolve({ id: 'xf-1712' }) });
const approveBooking = () => APPROVE(new Request('http://x', {
  method: 'POST', body: JSON.stringify({ action: 'approve_booking', business_id: BUSINESS_ID }),
}) as never, { params: Promise.resolve({ id: 'xf-1712' }) });

const rpcCalls = (name: string) => h.rpcs.filter(r => r.name === name);
const ticketImages = () => h.sends.filter(s => s.startsWith('image:'));

beforeEach(() => {
  h.sends.length = 0;
  h.rpcs.length = 0;
  h.inserts.length = 0;
  seq.n = 0;
  h.state.transferStatus = 'pending';
  h.state.flowType = 'ticketing';
  h.state.confirmResult = { confirmed: true, approved: true, payment_id: PAYMENT_ID };
  h.state.payment = directPayment();
  h.state.confirmationSent = false;
});

describe('#1712 bank-transfer ticket payment confirmed: tickets created and sent like a card payment', () => {
  it('Confirm & Approve: the purchased quantity (2) is finalized, created and sent once, then the receipt', async () => {
    const res = await confirm(true);
    expect(res.status).toBe(200);

    expect(rpcCalls('confirm_nonorder_transfer_atomic')).toHaveLength(1);
    expect(rpcCalls('finalize_free_ticket_booking')).toHaveLength(1);
    expect(rpcCalls('finalize_free_ticket_booking')[0].args).toMatchObject({ p_booking_id: 'bk-1712', p_quantity: 2 });
    expect(rpcCalls('converge_event_ticket_booking')).toHaveLength(1);
    expect(rpcCalls('converge_event_ticket_booking')[0].args).toMatchObject({ p_booking_id: 'bk-1712', p_quantity: 2 });
    expect(ticketImages()).toEqual(['image:TK-1', 'image:TK-2']);
    expect(h.sends).toContain('document:Tech Meetup - Tickets.pdf');
    expect(h.sends).toContain('document:receipt-WA-TK-4641.pdf');
    expect(rpcCalls('finalize_payment_confirmation')).toHaveLength(1);

    // One confirmation: the card-payment "Ticket Confirmed", not also the plain transfer notice.
    expect(h.sends.filter(s => s.startsWith('text:✅ *Ticket Confirmed'))).toHaveLength(1);
    expect(h.sends.some(s => s.includes('Booking Confirmed'))).toBe(false);
    // No fee is recorded here: Stage 2 (payment and zero-fee row) already ran in the confirm RPC.
    expect(h.inserts).not.toContain('platform_fees');
    expect(h.rpcs.some(r => /fee|claim_payment_finalization/.test(r.name))).toBe(false);
  });

  it('#1813 (Owner 2027-01-02): no owner "new booking" alert for a ticket transfer the shop just confirmed', async () => {
    const notify = await import('@/lib/bot/flows/shared/notify-owner');
    vi.mocked(notify.notifyOwnerNewBooking).mockClear();
    vi.mocked(notify.notifyOwnerNewPayment).mockClear();
    expect((await confirm(true)).status).toBe(200);
    expect(rpcCalls('finalize_payment_confirmation')).toHaveLength(1);
    expect(notify.notifyOwnerNewBooking).not.toHaveBeenCalled();
    expect(notify.notifyOwnerNewPayment).not.toHaveBeenCalled();
  });

  it('a second click on the confirmed transfer issues and sends nothing', async () => {
    await confirm(true);
    h.sends.length = 0;
    h.rpcs.length = 0;
    h.state.transferStatus = 'confirmed';
    const res = await confirm(true);
    expect(res.status).toBe(409);
    expect(h.rpcs).toEqual([]);
    expect(h.sends).toEqual([]);
  });

  it('the shared claim stops a repeated confirmation of the same payment: no second ticket set or send', async () => {
    await confirm(true);
    h.sends.length = 0;
    h.rpcs.length = 0;
    const { confirmDirectTicketPayment } = await import('@/lib/payments/direct-ticket-confirmation');
    expect(await confirmDirectTicketPayment(service as never, PAYMENT_ID, '[TEST]')).toBe('already_completed');
    expect(rpcCalls('finalize_free_ticket_booking')).toHaveLength(0);
    expect(rpcCalls('converge_event_ticket_booking')).toHaveLength(0);
    expect(h.sends).toEqual([]);
  });

  it('a confirm the database refuses issues and sends nothing', async () => {
    h.state.confirmResult = { confirmed: false, reason: 'booking_not_pending_or_mismatch' };
    const res = await confirm(true);
    expect(res.status).toBe(409);
    expect(rpcCalls('claim_payment_confirmation')).toHaveLength(0);
    expect(rpcCalls('converge_event_ticket_booking')).toHaveLength(0);
    expect(h.sends).toEqual([]);
  });

  it('Confirm without approval: only "Payment Received"; tickets come once at Approve', async () => {
    h.state.confirmResult = { confirmed: true, approved: false, payment_id: PAYMENT_ID };
    expect((await confirm(false)).status).toBe(200);
    expect(rpcCalls('converge_event_ticket_booking')).toHaveLength(0);
    expect(h.sends).toEqual(['text:✅ *Payment Received!*']);

    h.sends.length = 0;
    expect((await approveBooking()).status).toBe(200);
    expect(rpcCalls('converge_event_ticket_booking')).toHaveLength(1);
    expect(rpcCalls('converge_event_ticket_booking')[0].args).toMatchObject({ p_quantity: 2 });
    expect(ticketImages()).toEqual(['image:TK-1', 'image:TK-2']);
    expect(h.sends.filter(s => s.startsWith('text:✅ *Ticket Confirmed'))).toHaveLength(1);
    expect(h.sends.some(s => s.includes('Booking Confirmed'))).toBe(false);
  });
});

describe('#1712 other bookings: their own card confirmation since #1813 (bank-transfer-confirm-per-kind-1813.test.ts)', () => {
  it('a confirmed service booking gets the card "Appointment Confirmed", not the plain transfer notice, and no tickets', async () => {
    h.state.flowType = 'scheduling';
    expect((await confirm(true)).status).toBe(200);
    expect(h.sends).toContain('text:✅ *Appointment Confirmed!*');
    expect(h.sends.some(s => s.includes('Booking Confirmed'))).toBe(false);
    expect(rpcCalls('converge_event_ticket_booking')).toHaveLength(0);
  });

  it('an approved service booking gets the card "Appointment Confirmed", not the plain approve notice, and no tickets', async () => {
    h.state.flowType = 'scheduling';
    expect((await approveBooking()).status).toBe(200);
    expect(h.sends).toContain('text:✅ *Appointment Confirmed!*');
    expect(h.sends.some(s => s.includes('Booking Confirmed'))).toBe(false);
    expect(rpcCalls('converge_event_ticket_booking')).toHaveLength(0);
  });
});

describe('#1712 resumeDirectNonOrderConfirmation fails closed', () => {
  it.each([
    ['an order payment', { order_id: 'ord-1' }, 'has_order_id'],
    ['a card payment', { gateway: 'paystack' }, 'not_direct_gateway'],
    ['a payment not yet finalized', { finalization_completed_at: null }, 'not_finalized'],
    ['a payment without transfer provenance', { metadata: {} }, 'no_direct_transfer_provenance'],
    ['a payment that is not successful', { status: 'pending' }, 'not_successful'],
  ])('%s is refused before any confirmation is claimed', async (_label, override, code) => {
    h.state.payment = { ...directPayment(), ...override };
    const { resumeDirectNonOrderConfirmation } = await import('@/lib/payments/authority');
    const send = vi.fn();
    const result = await resumeDirectNonOrderConfirmation(service as never, PAYMENT_ID, send);
    expect(result.status).toBe('rejected');
    expect(result.reason).toContain(code);
    expect(send).not.toHaveBeenCalled();
  });
});
