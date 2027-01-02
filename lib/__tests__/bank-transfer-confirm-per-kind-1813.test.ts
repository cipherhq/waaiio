/**
 * #1813 (Owner 2027-01-02): when a shop confirms a bank transfer on Pending Transfers, the customer
 * gets the same confirmation a card payment sends for that kind (appointment, giving donation, stay,
 * campaign donation, invoice), in the customer's language, followed by the next-steps menu, not the
 * hard-coded "Booking Confirmed" notice. Tickets keep #1712 (bank-transfer-tickets-1712.test.ts).
 *
 * Real modules: both pending-transfers routes, Payment Authority, the shared sendProactiveConfirmation
 * and sendOrEmail. Faked as in #1712: the database, the WhatsApp sender, PDFs, owner notifications;
 * the next-steps follow-up start is recorded.
 */
import { beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

const h = vi.hoisted(() => ({
  sends: [] as string[],
  rpcs: [] as Array<{ name: string; args: Record<string, unknown> }>,
  inserts: [] as string[],
  state: {
    transferStatus: 'pending',
    flowType: 'scheduling',
    serviceType: 'booking',
    kind: 'booking' as 'booking' | 'reservation' | 'campaign' | 'invoice' | 'none',
    language: 'en',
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
  resolveProactiveLocalization: vi.fn(async () => ({ language: h.state.language, translate: async (t: string) => t })),
}));
vi.mock('@/lib/capabilities/service', () => ({ getEnabledCapabilities: vi.fn(async () => []) }));
vi.mock('@/lib/pdf/ticket-generator', () => ({ generateTicketsPdf: vi.fn(async () => Buffer.from('%PDF-ticket')) }));
vi.mock('@/lib/pdf/receipt-generator', () => ({ generateReceiptPdf: vi.fn(async () => Buffer.from('%PDF-receipt')) }));
vi.mock('@/lib/bot/flows/shared/notify-owner', () => ({
  notifyOwnerNewPayment: vi.fn(async () => undefined),
  notifyOwnerNewBooking: vi.fn(async () => undefined),
  notifyOwnerNewInvoicePayment: vi.fn(async () => undefined),
  notifyOwnerNewDonation: vi.fn(async () => undefined),
}));
vi.mock('@/lib/payments/payment-notification', () => ({ createPaymentNotification: vi.fn(async () => undefined) }));
vi.mock('@/lib/email/client', () => ({ sendEmail: vi.fn(async () => ({ success: true, id: 'e1' })) }));
vi.mock('@/lib/merchant-notifications/compatibility', () => ({ hasMerchantNotificationIntent: vi.fn(async () => false) }));
vi.mock('@/lib/bot/automation/sequence-service', () => ({ triggerSequences: vi.fn(async () => undefined) }));
vi.mock('@/lib/bot/automation/rules-engine', () => ({ evaluateRules: vi.fn(async () => undefined) }));
vi.mock('@/lib/bot/automation/sealed-rule-actions', () => ({ runSealedRuleActions: vi.fn(async () => undefined) }));
vi.mock('@/lib/intake/send', () => ({ deliverAfterBookingIntake: vi.fn(async () => undefined) }));
const startTransactionFollowup = vi.fn(async (..._args: unknown[]) => undefined);
vi.mock('@/lib/bot/transaction-followups', () => ({ startTransactionFollowup: (...args: unknown[]) => startTransactionFollowup(...args) }));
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
const OWNER_EMAIL = 'owner-1813@example.test';
function booking() {
  return {
    id: 'bk-1712', payment_id: PAYMENT_ID, guest_phone: '+2348000001712', guest_email: null, guest_name: 'Ada',
    quantity: 2, party_size: 2, event_id: 'ev-1', reference_code: 'WA-TK-4641', business_id: BUSINESS_ID,
    date: '2027-01-10', time: '18:00', flow_type: h.state.flowType, total_amount: 6000, deposit_amount: null,
    bot_session_id: null, notes: null, metadata: null,
    businesses: { name: 'TestBiz', country_code: 'NG', address: 'Lagos', payment_gateway: 'paystack' },
    services: { name: 'Haircut', duration_minutes: 30, service_type: h.state.serviceType },
  };
}
/** The entity this transfer (and so its payment) is linked to, by kind. */
function links() {
  const k = h.state.kind;
  return {
    booking_id: k === 'booking' ? 'bk-1712' : null, reservation_id: k === 'reservation' ? 'rs-1813' : null,
    campaign_id: k === 'campaign' ? 'cp-1813' : null, invoice_id: k === 'invoice' ? 'inv-1813' : null,
  };
}
function directPayment() {
  return {
    id: PAYMENT_ID, amount: 6000, currency: 'NGN', gateway: 'direct', status: 'success', ...links(), order_id: null, gateway_fee: 0,
    payment_method: 'bank_transfer', finalization_completed_at: '2026-12-31T15:11:00Z', payment_authority_version: 1,
    fee_policy_version: 0, metadata: { _direct_transfer: true, pending_transfer_id: 'xf-1712', customer_phone: '+2348000001712' },
  };
}
function transfer() {
  return {
    id: 'xf-1712', order_id: null, ...links(), business_id: BUSINESS_ID,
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
      if (sel.includes('currency')) return { currency: 'NGN', campaign_id: links().campaign_id };
      // The approve route's stay-payment lookup by this transfer's provenance.
      if (sel === 'id') return { id: PAYMENT_ID };
      if (sel.includes('refund_amount')) return [{ amount: 6000, refund_amount: 0 }];
      return { gateway: 'direct', payment_method: 'bank_transfer', metadata: h.state.payment.metadata };
    case 'businesses': return { name: 'TestBiz', country_code: 'NG', subscription_tier: 'pro', is_whitelabel: false, logo_url: null, owner_id: 'owner-1813', metadata: {} };
    case 'event_ticket_types': return [];
    case 'reservations': return { id: 'rs-1813', guest_phone: '+2348000001712', reference_code: 'WA-RS-1813', business_id: BUSINESS_ID,
      guest_name: 'Ada', check_in: '2027-02-01', check_out: '2027-02-03', total_amount: 0, deposit_amount: null,
      businesses: { name: 'TestBiz', country_code: 'NG', payment_gateway: 'paystack' } };
    case 'campaign_donations': return { donor_phone: '+2348000001712', donor_name: 'Ada', reference_code: 'WA-CP-1813', business_id: BUSINESS_ID,
      campaign_id: 'cp-1813', campaigns: { title: 'School Roof', business_id: BUSINESS_ID, businesses: { name: 'TestBiz', country_code: 'NG' } } };
    case 'invoices': return { customer_phone: '+2348000001712', customer_name: 'Ada', reference_code: 'INV-1813', business_id: BUSINESS_ID,
      businesses: { name: 'TestBiz', country_code: 'NG' } };
    case 'invoice_items': return [];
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
  let byId = '';
  const b: Record<string, unknown> = {};
  for (const m of ['neq', 'is', 'not', 'or', 'order', 'limit', 'like', 'gte', 'lte', 'gt', 'lt', 'filter', 'match', 'range', 'contains']) b[m] = () => b;
  b.in = (_c: string, v: string[]) => { ids = v; return b; };
  b.eq = (c: string, v: string) => { if (c === 'id') byId = v; return b; };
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
    // Only the shop owner's profile has an email (the owner alert's address).
    if (table === 'profiles') return { data: byId === 'owner-1813' && sel === 'email' ? { email: OWNER_EMAIL } : null, error: null };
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
        : { data: { claimed: true, claim_token: 'tok-1712', payment_id: PAYMENT_ID, amount: 6000, ...links(), order_id: null, payment_authority_version: 1 }, error: null };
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


// The routes load Payment Authority and Stage 3 lazily; load them once here so a cold
// first test does not spend its time budget on imports.
beforeAll(async () => {
  await Promise.all([import('@/lib/payments/authority'), import('@/lib/payments/send-confirmation'),
    import('@/lib/payments/direct-ticket-confirmation'), import('@/lib/channels/send-or-email')]);
}, 60_000);

const rpcCalls = (name: string) => h.rpcs.filter(r => r.name === name);
const texts = () => h.sends.filter(s => s.startsWith('text:'));

beforeEach(() => {
  h.sends.length = 0;
  h.rpcs.length = 0;
  h.inserts.length = 0;
  seq.n = 0;
  startTransactionFollowup.mockClear();
  h.state.transferStatus = 'pending';
  h.state.flowType = 'scheduling';
  h.state.serviceType = 'booking';
  h.state.kind = 'booking';
  h.state.language = 'en';
  h.state.confirmResult = { confirmed: true, approved: true, payment_id: PAYMENT_ID };
  h.state.payment = directPayment();
  h.state.confirmationSent = false;
});

function setKind(kind: typeof h.state.kind, flowType = 'scheduling', serviceType = 'booking') {
  h.state.kind = kind;
  h.state.flowType = flowType;
  h.state.serviceType = serviceType;
  h.state.payment = directPayment();
}

/** One card-payment confirmation, no plain transfer notice, and the next-steps menu started for that kind. */
function expectCardConfirmation(title: string, menuKind: string) {
  expect(texts().filter(s => s === `text:${title}`)).toHaveLength(1);
  expect(h.sends.some(s => s.includes('Booking Confirmed') || s.includes('Payment Received'))).toBe(false);
  expect(rpcCalls('finalize_payment_confirmation')).toHaveLength(1);
  expect(startTransactionFollowup).toHaveBeenCalledTimes(1);
  expect(startTransactionFollowup.mock.calls[0][1]).toMatchObject({ completionKey: `payment:${PAYMENT_ID}`, kind: menuKind, lang: h.state.language });
  // Stage 2 (payment and zero-fee row) already ran in the confirm RPC: no fee here.
  expect(h.inserts).not.toContain('platform_fees');
}

describe('#1813 Confirm & Approve sends that kind\'s card confirmation, then the next-steps menu', () => {
  it.each([
    ['a service booking', () => setKind('booking', 'scheduling'), '✅ *Appointment Confirmed!*', 'scheduling'],
    ['a giving payment', () => setKind('booking', 'payment', 'giving'), '✅ *Donation Confirmed!*', 'payment'],
    ['a stay', () => setKind('reservation'), '✅ *Reservation Confirmed!*', 'payment'],
    ['a campaign donation', () => setKind('campaign'), '✅ *Donation Confirmed!*', 'crowdfunding'],
    ['an invoice', () => setKind('invoice'), '✅ *Invoice Payment Confirmed!*', 'invoice'],
  ])('%s', async (_label, arrange, title, menuKind) => {
    arrange();
    expect((await confirm(true)).status).toBe(200);
    expectCardConfirmation(title, menuKind);
  });

  it('in the customer\'s language (Pidgin): the reviewed Pidgin confirmation, and the menu in Pidgin', async () => {
    h.state.language = 'pcm';
    expect((await confirm(true)).status).toBe(200);
    expectCardConfirmation('✅ *Appointment Don Confirm!*', 'scheduling');
  });

  it('a second confirmation of the same payment sends nothing more', async () => {
    await confirm(true);
    h.sends.length = 0;
    startTransactionFollowup.mockClear();
    const { confirmDirectTicketPayment } = await import('@/lib/payments/direct-ticket-confirmation');
    expect(await confirmDirectTicketPayment(service as never, PAYMENT_ID, '[TEST]')).toBe('already_completed');
    expect(h.sends).toEqual([]);
    expect(startTransactionFollowup).not.toHaveBeenCalled();
  });
});

describe('#1813 Confirm now, Approve later', () => {
  it.each([
    ['a service booking', () => setKind('booking', 'scheduling'), '✅ *Appointment Confirmed!*', 'scheduling'],
    ['a stay (payment found by this transfer\'s provenance)', () => setKind('reservation'), '✅ *Reservation Confirmed!*', 'payment'],
  ])('%s: "Payment Received" at confirm, the card confirmation once at Approve', async (_label, arrange, title, menuKind) => {
    arrange();
    h.state.confirmResult = { confirmed: true, approved: false, payment_id: PAYMENT_ID };
    expect((await confirm(false)).status).toBe(200);
    expect(h.sends).toEqual(['text:✅ *Payment Received!*']);
    expect(rpcCalls('claim_payment_confirmation')).toHaveLength(0);

    h.sends.length = 0;
    expect((await approveBooking()).status).toBe(200);
    expectCardConfirmation(title, menuKind);
  });
});

describe('#1813 unchanged', () => {
  it('a transfer linked to nothing keeps the existing notice and no card confirmation', async () => {
    setKind('none');
    expect((await confirm(true)).status).toBe(200);
    expect(h.sends).toEqual(['text:✅ *Booking Confirmed!*']);
    expect(rpcCalls('claim_payment_confirmation')).toHaveLength(0);
  });

  it('a confirm the database refuses sends nothing', async () => {
    h.state.confirmResult = { confirmed: false, reason: 'booking_not_pending_or_mismatch' };
    expect((await confirm(true)).status).toBe(409);
    expect(rpcCalls('claim_payment_confirmation')).toHaveLength(0);
    expect(h.sends).toEqual([]);
  });
});

// #1813 (Owner 2027-01-02, option C): a transfer the shop just confirmed gets everything a card payer
// gets except the owner "payment received" alert (in-app, WhatsApp, email).
describe('#1813 no owner alert on the transfer confirm and approve path; a card payment still alerts', () => {
  async function ownerAlerts() {
    const notify = await import('@/lib/bot/flows/shared/notify-owner');
    const { createNotification } = await import('@/lib/bot/flows/shared/notifications');
    const { createPaymentNotification } = await import('@/lib/payments/payment-notification');
    const { sendEmail } = await import('@/lib/email/client');
    return {
      whatsapp: [notify.notifyOwnerNewPayment, notify.notifyOwnerNewBooking, notify.notifyOwnerNewInvoicePayment, notify.notifyOwnerNewDonation]
        .reduce((n, f) => n + vi.mocked(f).mock.calls.length, 0),
      inApp: vi.mocked(createNotification).mock.calls.length + vi.mocked(createPaymentNotification).mock.calls.length
        + h.inserts.filter(t => t === 'notifications').length,
      email: vi.mocked(sendEmail).mock.calls.filter(c => (c[0] as { to?: string }).to === OWNER_EMAIL).length,
    };
  }
  beforeEach(async () => { vi.clearAllMocks(); });

  it.each([
    ['a service booking', () => setKind('booking', 'scheduling')],
    ['a giving payment', () => setKind('booking', 'payment', 'giving')],
    ['a stay', () => setKind('reservation')],
    ['a campaign donation', () => setKind('campaign')],
    ['an invoice', () => setKind('invoice')],
  ])('Confirm & Approve, %s: no owner alert of any kind, and the owner-alert steps still complete', async (_label, arrange) => {
    arrange();
    expect((await confirm(true)).status).toBe(200);
    expect(rpcCalls('finalize_payment_confirmation')).toHaveLength(1);
    // The route's own dashboard record is not a Stage 3 alert; Stage 3 adds none.
    const alerts = await ownerAlerts();
    expect(alerts.whatsapp).toBe(0);
    expect(alerts.email).toBe(0);
    const { createPaymentNotification } = await import('@/lib/payments/payment-notification');
    expect(createPaymentNotification).not.toHaveBeenCalled();
    expect(h.inserts.filter(t => t === 'notifications')).toHaveLength(0);
  });

  it('Approve later (a stay): no owner alert either', async () => {
    setKind('reservation');
    h.state.confirmResult = { confirmed: true, approved: false, payment_id: PAYMENT_ID };
    await confirm(false);
    vi.clearAllMocks();
    expect((await approveBooking()).status).toBe(200);
    const alerts = await ownerAlerts();
    expect([alerts.whatsapp, alerts.email, alerts.inApp]).toEqual([0, 0, 0]);
  });

  it('a card payment (the shared confirmation without the transfer flag, as the webhooks call it) still alerts the owner', async () => {
    setKind('booking', 'scheduling');
    const { sendProactiveConfirmation } = await import('@/lib/payments/send-confirmation');
    const result = await sendProactiveConfirmation(service as never, { id: PAYMENT_ID, amount: 6000, ...links(), order_id: null } as never,
      { logPrefix: '[WEBHOOK]', exactEntityFamily: true });
    expect(result.status).toBe('completed');
    const alerts = await ownerAlerts();
    expect(alerts.whatsapp).toBe(1);
    expect(alerts.email).toBe(1);
    const { createPaymentNotification } = await import('@/lib/payments/payment-notification');
    expect(createPaymentNotification).toHaveBeenCalledTimes(1);
  });
});
