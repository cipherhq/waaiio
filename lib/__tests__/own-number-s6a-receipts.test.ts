/**
 * Own number S6a: a WhatsApp-origin receipt for a payment that started on an own number its shop has since
 * left (r5 §6.1). Real modules: send-confirmation, post-completion, send-tickets, terminal-effects (effect
 * manifest drivers), delivery-wait, and the receipt-window reads of own-number-receipt. Faked: the database
 * (tables, RPCs, storage), the channel resolver's answer, the WhatsApp sender, PDF rendering, the owner/Waaiio
 * alert (its real behaviour is proven on PostgreSQL in own-number-s6a-pass-db.test.ts) and owner notices.
 *
 *   pass open      the receipt, ticket and receipt PDF go out; no loyalty note, intake form or follow-up;
 *                  the effect manifest is the same as on any number; finalized once
 *   origin         only a WhatsApp-origin confirmation asks for the left number (web never does)
 *   closed         no customer message; owner and Waaiio told; ended not_deliverable, never finalized
 *   refused        Meta refused every receipt attempt on the left number for good: told, ended not_deliverable;
 *                  a rate limit is not a refusal; an open window with the number unresolved is retried
 *   none           no retirement record: today's release-and-retry, unchanged
 *   alert pending  telling failed with tries left: claim released, retried later, not ended
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';

const { events, effects, rpcNames, rpcCalls, resolverCalls, state, tell } = vi.hoisted(() => ({
  events: [] as string[],
  effects: [] as string[],
  rpcNames: [] as string[],
  rpcCalls: [] as { name: string; args: Record<string, unknown> }[],
  resolverCalls: [] as unknown[][],
  state: { confirmationOrigin: 'whatsapp', window: 'none' as string, resolved: 'pass' as 'pass' | 'none', deliveries: ['accepted'] as string[],
    sendError: null as null | { status: number; code?: number; gate?: true } },
  tell: { result: 'told' as 'told' | 'retry' | 'gave_up', calls: [] as unknown[] },
}));

const dbg = (...a: unknown[]) => { if (process.env.DEBUG_S6A) console.log(...a); };
const quiet = { info: vi.fn(), warn: vi.fn(dbg), error: vi.fn(dbg), debug: vi.fn() };
vi.mock('@/lib/logger', () => ({ logger: { ...quiet, withContext: () => quiet } }));
vi.mock('@sentry/nextjs', () => ({ captureException: vi.fn((e: unknown) => dbg('SENTRY', e)), captureMessage: vi.fn() }));
vi.mock('@/lib/payments/proactive-localization', () => ({
  resolveProactiveLocalization: vi.fn(async () => ({ language: 'en', translate: async (t: string) => t })),
}));
vi.mock('@/lib/capabilities/service', () => ({ getEnabledCapabilities: vi.fn(async () => ['loyalty']) }));
vi.mock('@/lib/pdf/ticket-generator', () => ({ generateTicketsPdf: vi.fn(async () => Buffer.from('%PDF-ticket')) }));
vi.mock('@/lib/pdf/receipt-generator', () => ({ generateReceiptPdf: vi.fn(async () => Buffer.from('%PDF-receipt')) }));
vi.mock('@/lib/bot/flows/shared/notify-owner', () => ({
  notifyOwnerNewPayment: vi.fn(async () => { events.push('owner:notified'); }),
  notifyOwnerNewBooking: vi.fn(async () => { events.push('owner:notified'); }),
}));
vi.mock('@/lib/email/client', () => ({ sendEmail: vi.fn(async () => ({ success: true })) }));
vi.mock('@/lib/merchant-notifications/compatibility', () => ({ hasMerchantNotificationIntent: vi.fn(async () => false) }));
vi.mock('@/lib/bot/automation/sequence-service', () => ({ triggerSequences: vi.fn(async () => undefined) }));
vi.mock('@/lib/bot/automation/rules-engine', () => ({ evaluateRules: vi.fn(async () => undefined) }));
vi.mock('@/lib/bot/automation/sealed-rule-actions', () => ({ runSealedRuleActions: vi.fn(async () => undefined) }));
vi.mock('@/lib/intake/send', () => ({ deliverAfterBookingIntake: vi.fn(async () => { events.push('intake'); }) }));
vi.mock('@/lib/bot/transaction-followups', () => ({
  startTransactionFollowup: vi.fn(async () => { events.push('followup:start'); }),
}));
vi.mock('@/lib/payments/transaction-followup', () => ({
  resumePaidTransactionFollowup: vi.fn(async () => { events.push('followup:resume (card step, opt-in, menu)'); }),
}));

/** Customer WhatsApp sender: records each send and returns a Meta-style WAMID. */
let wamidSeq = 0;
const customerSender = {
  sendText: vi.fn(async (m: { text: string }) => {
    if (state.sendError?.gate) {
      const { GateBlockError } = await import('@/lib/channels/attempt-recording');
      throw new GateBlockError('Own number receipt window is not usable now — zero Meta emission');
    }
    if (state.sendError) {
      const { MetaApiError } = await import('@/lib/channels/meta-api-error');
      throw new MetaApiError('Meta said no', state.sendError.status, state.sendError.code);
    }
    events.push(`text:${m.text.split('\n')[0]}`);
    return { success: true, messageId: `wamid.text${++wamidSeq}` };
  }),
  sendDocument: vi.fn(async (m: { filename: string }) => {
    events.push(`document:${m.filename}`);
    return { success: true, messageId: `wamid.doc${++wamidSeq}` };
  }),
  sendImage: vi.fn(async (m: { caption?: string }) => {
    events.push(`image:${/TK-\w+/.exec(m.caption || '')?.[0]}`);
    return { success: true, messageId: `wamid.img${++wamidSeq}` };
  }),
  sendButtons: vi.fn(async () => ({ success: true, messageId: `wamid.btn${++wamidSeq}` })),
  sendList: vi.fn(async () => ({ success: true, messageId: `wamid.list${++wamidSeq}` })),
};
vi.mock('@/lib/channels/channel-resolver', () => ({
  ChannelResolver: class {
    async resolveByChannelIdForBusiness(...args: unknown[]) {
      resolverCalls.push(args);
      return state.resolved === 'pass' ? { channel: { id: 'ch-1' }, channelId: 'ch-1', sender: customerSender, retiredPass: true } : null;
    }
    async resolveByBusinessId() { events.push('resolveByBusinessId'); return null; }
  },
}));
vi.mock('@/lib/channels/own-number-receipt', async importOriginal => ({
  ...(await importOriginal<typeof import('@/lib/channels/own-number-receipt')>()),
  tellReceiptNotSent: vi.fn(async (_db: unknown, r: unknown) => { tell.calls.push(r); return tell.result; }),
}));

const BUSINESS_ID = 'biz-s6a';
const BOOKING = {
  guest_phone: '+2348000001070', guest_email: null, guest_name: 'Ada', quantity: 1, party_size: 1,
  event_id: 'ev-1', reference_code: 'WA-TK-9318', business_id: BUSINESS_ID, date: '2026-12-01', time: '18:00',
  flow_type: 'ticketing', total_amount: 5000, deposit_amount: null, bot_session_id: null, notes: null,
  businesses: { name: 'BalaShop', country_code: 'NG', address: 'Lagos', payment_gateway: 'paystack' },
  services: null,
};


/** In-memory database. Statuses of awaited WAMIDs are delivered by the time they are read. */
function fakeDb(gateway: string, origin: string, amount = 5000) {
  const st = state;
  const waits = new Map<string, string>();
  const tableData = (table: string, op: string, sel: string): unknown => {
    switch (table) {
      case 'payments':
        if (sel.includes('currency')) return { currency: 'NGN', campaign_id: null };
        if (sel.includes('refund_amount')) return [{ amount: 5000, refund_amount: 0 }]; // fully paid
        return { gateway, metadata: { _inbound_channel_id: 'ch-1', _confirmation_origin: st.confirmationOrigin, payment_origin: origin } };
      case 'bookings': return BOOKING;
      case 'businesses': return {
        name: 'BalaShop', subscription_tier: 'free', is_whitelabel: false, country_code: 'NG', logo_url: null, owner_id: null,
        metadata: { loyalty_earning_enabled: true, loyalty_reward_threshold: 100 },
      };
      case 'event_ticket_types': return [];
      case 'events': return { id: 'ev-1', name: 'AfroFest', date: '2026-12-01', time: '18:00', venue: 'Lagos', image_url: null, price: 5000 };
      case 'payment_receipt_applications':
        return op === 'select' ? { file_path: `receipts/${BUSINESS_ID}/pay-s6a.pdf`, generation_state: 'completed' } : null;
      case 'payment_loyalty_applications': return { points_awarded: 10 };
      case 'loyalty_points': return { points_balance: 10 };
      // 'refused': failed and marked refused for good on the left number; 'retry': failed and marked to try again
      // (rate limit or pass block, S6a follow-up 1); 'failed': failed, not so marked.
      case 'payment_confirmation_deliveries': return st.deliveries.map((d, i) => d === 'refused'
        ? { delivery_status: 'failed', failure_reason: 'left_number_refused: Meta said no', attempt_number: i + 1 }
        : d === 'retry'
          ? { delivery_status: 'failed', failure_reason: 'left_number_retry: Meta said no', attempt_number: i + 1 }
          : { delivery_status: d, failure_reason: d === 'failed' ? 'claim_expired_before_send' : null, attempt_number: i + 1 });
      default: return null;
    }
  };

  function from(table: string) {
    let op = 'select';
    let sel = '';
    let ids: string[] = [];
    let payload: Record<string, unknown> | undefined;
    const b: Record<string, unknown> = {};
    for (const m of ['eq', 'neq', 'is', 'not', 'or', 'order', 'limit', 'like', 'gte', 'lte', 'gt', 'lt', 'filter', 'match', 'range', 'contains']) {
      b[m] = () => b;
    }
    b.in = (_c: string, v: string[]) => { ids = v; return b; };
    b.select = (s = '') => { if (op === 'select') sel = s; return b; };
    b.insert = (p: Record<string, unknown>) => { op = 'insert'; payload = p; return b; };
    b.update = (p: Record<string, unknown>) => { op = 'update'; payload = p; return b; };
    b.upsert = (p: Record<string, unknown>) => { op = 'upsert'; payload = p; return b; };
    b.delete = () => { op = 'delete'; return b; };
    const resolve = () => {
      if (table === 'whatsapp_delivery_waits') {
        if (op === 'upsert') { const w = String(payload!.wamid); if (!waits.has(w)) waits.set(w, 'sent'); }
        if (op === 'select') {
          // The Meta status webhook has delivered them by the time we read.
          return { data: ids.filter(id => waits.has(id)).map(id => ({ wamid: id, status: 'delivered' })), error: null };
        }
        if (op === 'delete') { events.push(`delivered:${ids.join(',')}`); ids.forEach(id => waits.delete(id)); }
        return { data: null, error: null };
      }
      return { data: tableData(table, op, sel), error: null };
    };
    b.single = () => Promise.resolve(resolve());
    b.maybeSingle = () => Promise.resolve(resolve());
    b.then = (ok: (v: unknown) => unknown, ko: (e: unknown) => unknown) => Promise.resolve(resolve()).then(ok, ko);
    return b;
  }

  const rpcData: Record<string, unknown> = {
    claim_payment_confirmation: { claimed: true, claim_token: 'tok-1070', payment_id: 'pay-s6a', amount, booking_id: 'bk-s6a', payment_authority_version: 1 },
    renew_payment_confirmation_claim: { renewed: true },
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
    converge_event_ticket_booking: { success: true, outcome: 'issued', tickets: [{ ticketCode: 'TK-1', ticketNumber: 1, totalTickets: 1 }] },
    authorize_event_ticket_emission: { authorized: true, emission_id: 'em-1' },
    finalize_event_ticket_emission: { finalized: true },
    apply_payment_customer_visit_once: { applied: false },
    apply_payment_loyalty_once: { applied: true, points_awarded: 10 },
    finalize_payment_confirmation: { finalized: true },
  };

  return {
    from,
    rpc: vi.fn(async (name: string, args: Record<string, unknown>) => {
      rpcNames.push(name);
      rpcCalls.push({ name, args });
      if (name === 'svc_own_number_pass') return { data: st.window, error: null };
      if (name === 'terminate_payment_confirmation') return { data: { terminated: true }, error: null };
      if (name === 'release_payment_confirmation') return { data: { released: true }, error: null };
      if (name === 'reserve_terminal_effect') effects.push(String(args.p_effect_key));
      return { data: rpcData[name] ?? null, error: null };
    }),
    storage: {
      from: (bucket: string) => ({
        upload: async () => ({ error: null }),
        createSignedUrl: async (path: string) => ({ data: { signedUrl: `https://storage.invalid/${bucket}/${path}` }, error: null }),
      }),
    },
  };
}

beforeEach(() => {
  events.length = 0; effects.length = 0; rpcNames.length = 0; rpcCalls.length = 0; resolverCalls.length = 0;
  tell.calls.length = 0; tell.result = 'told';
  Object.assign(state, { confirmationOrigin: 'whatsapp', window: 'none', resolved: 'pass', deliveries: ['accepted'], sendError: null });
  wamidSeq = 0;
  vi.clearAllMocks();
});

const run = async (gateway = 'paystack', origin = 'platform') => {
  const { sendProactiveConfirmation } = await import('@/lib/payments/send-confirmation');
  return sendProactiveConfirmation(fakeDb(gateway, origin) as never, { id: 'pay-s6a', amount: 5000, booking_id: 'bk-s6a' } as never);
};
const customer = () => events.filter(e => e !== 'owner:notified');
const terminations = () => rpcCalls.filter(c => c.name === 'terminate_payment_confirmation');
const RECEIPT = [
  'text:✅ *Ticket Confirmed!*',
  'image:TK-1',
  'document:AfroFest - Tickets.pdf',
  'delivered:wamid.img2,wamid.doc3',
  'document:receipt-WA-TK-9318.pdf',
  'delivered:wamid.doc4',
];
// Both custody routes and every gateway reach the same shared confirmation.
const ROUTES = [['paystack', 'platform'], ['paystack', 'connect'], ['paystack', 'byo'], ['stripe', 'platform'], ['stripe', 'connect']] as const;

describe('S6a left number, window open: the receipt only', () => {
  it.each(ROUTES)('%s/%s: receipt, ticket and receipt PDF; no loyalty note, intake form or follow-up; finalized once', async (gateway, origin) => {
    const result = await run(gateway, origin);
    expect(result).toEqual({ status: 'completed' });
    expect(customer()).toEqual(RECEIPT);
    expect(events).not.toContain('intake');
    expect(events).not.toContain('followup:start');
    expect(customerSender.sendText).toHaveBeenCalledTimes(1); // the receipt text only: no loyalty note
    // Loyalty note skipped with its own reason; the manifest's effects are the same as on any number.
    expect(rpcCalls.filter(c => c.name === 'skip_optional_effect' && c.args.p_effect_key === 'customer_loyalty_whatsapp')
      .map(c => c.args.p_suppression_reason)).toEqual(['left_number_receipt_only']);
    expect(new Set(effects).size).toBe(effects.length);
    expect(rpcNames.filter(n => n === 'finalize_payment_confirmation')).toHaveLength(1);
    expect(terminations()).toEqual([]);
    expect(tell.calls).toEqual([]);
  });

  it('asks the resolver for the left number only for a WhatsApp-origin confirmation', async () => {
    await run();
    expect(resolverCalls).toEqual([['ch-1', 'biz-s6a', { allowRetired: true }]]);
    resolverCalls.length = 0;
    state.confirmationOrigin = 'web';
    await run();
    expect(resolverCalls).toEqual([['ch-1', 'biz-s6a', { allowRetired: false }]]);
  });
});

describe('S6a left number that cannot carry the receipt', () => {
  it.each(ROUTES)('%s/%s window closed: nothing to the customer; owner and Waaiio told; ended not_deliverable, never finalized', async (gateway, origin) => {
    Object.assign(state, { resolved: 'none', window: 'closed' });
    const result = await run(gateway, origin);
    expect(result).toEqual({ status: 'not_deliverable', retryable: false, reason: 'left_number_receipt_not_sent' });
    expect(customer().filter(e => /^(text|image|document):/.test(e))).toEqual([]);
    expect(events).not.toContain('resolveByBusinessId'); // never another number
    expect(tell.calls).toEqual([{ paymentId: 'pay-s6a', businessId: 'biz-s6a', customer: '+2348000001070', amount: expect.stringContaining('5,000'), reference: 'WA-TK-9318' }]);
    expect(terminations()).toEqual([{ name: 'terminate_payment_confirmation', args: { p_payment_id: 'pay-s6a', p_claim_token: 'tok-1070', p_terminal_reason: 'not_deliverable' } }]);
    expect(rpcNames).not.toContain('finalize_payment_confirmation');
    expect(rpcNames).not.toContain('release_payment_confirmation');
  });

  it('window open but the number unresolved (maybe a passing read error): retried as today, not ended (P2-2)', async () => {
    Object.assign(state, { resolved: 'none', window: 'open' });
    expect(await run()).toEqual({ status: 'retryable_failed', retryable: true, reason: 'whatsapp_origin_missing_channel' });
    expect(rpcNames).toContain('release_payment_confirmation');
    expect(tell.calls).toEqual([]);
    expect(terminations()).toEqual([]);
  });

  const failReasons = () => rpcCalls.filter(c => c.name === 'fail_confirmation_send').map(c => String(c.args.p_failure_reason));

  it('Meta refused the receipt for good on the left number: marked, told, ended not_deliverable', async () => {
    Object.assign(state, { sendError: { status: 400, code: 131026 }, deliveries: ['refused'] });
    expect(await run()).toMatchObject({ status: 'not_deliverable', reason: 'left_number_receipt_not_sent' });
    expect(failReasons()).toEqual(['left_number_refused: Meta said no']);
    expect(tell.calls).toHaveLength(1);
    expect(terminations()).toHaveLength(1);
    expect(rpcNames).not.toContain('finalize_payment_confirmation');
  });

  it('a later run (alert retry) still knows an earlier refusal for good: told, ended', async () => {
    state.deliveries = ['refused']; // the earlier run's attempt; no new send this run
    expect(await run()).toMatchObject({ status: 'not_deliverable', reason: 'left_number_receipt_not_sent' });
    expect(terminations()).toHaveLength(1);
  });

  it.each([
    ['HTTP 429', { status: 429 }],
    ['rate-limit code 130429', { status: 400, code: 130429 }],
    ['pair rate limit 131056', { status: 400, code: 131056 }],
    ['spam rate limit 131048', { status: 400, code: 131048 }],
  ])('%s is not a refusal (P2-3) and is tried again, never finalized without the receipt (follow-up 1)', async (_name, sendError) => {
    Object.assign(state, { sendError, deliveries: ['retry'] });
    expect(await run()).toEqual({ status: 'retryable_failed', retryable: true, reason: 'left_number_receipt_retry' });
    expect(failReasons()).toEqual(['left_number_retry: Meta said no']);
    expect(rpcNames).toContain('release_payment_confirmation');
    expect(rpcNames).not.toContain('finalize_payment_confirmation');
    expect(tell.calls).toEqual([]);
    expect(terminations()).toEqual([]);
  });

  it('the pass check blocked the send before any Meta call: failed (not unclear), tried again (follow-up 1)', async () => {
    Object.assign(state, { sendError: { status: 0, gate: true }, deliveries: ['retry'] });
    expect(await run()).toEqual({ status: 'retryable_failed', retryable: true, reason: 'left_number_receipt_retry' });
    const fail = rpcCalls.filter(c => c.name === 'fail_confirmation_send');
    expect(fail.map(c => [c.args.p_failure_type, String(c.args.p_failure_reason).slice(0, 19)])).toEqual([['failed', 'left_number_retry: ']]);
    expect(rpcNames).not.toContain('finalize_payment_confirmation');
    expect(terminations()).toEqual([]);
  });

  it('rate-limited on every attempt allowed: the owner and Waaiio are told and it ends not_deliverable (follow-up 1)', async () => {
    Object.assign(state, { sendError: { status: 429 }, deliveries: ['retry', 'retry', 'retry'] });
    expect(await run()).toMatchObject({ status: 'not_deliverable', reason: 'left_number_receipt_not_sent' });
    expect(tell.calls).toHaveLength(1);
    expect(terminations()).toHaveLength(1);
    expect(rpcNames).not.toContain('finalize_payment_confirmation');
  });

  it('a failure not marked for the left number (an expired claim): finalized as today', async () => {
    state.deliveries = ['failed'];
    expect(await run()).toEqual({ status: 'completed' });
    expect(tell.calls).toEqual([]);
    expect(terminations()).toEqual([]);
  });

  it.each([[['accepted']], [['failed', 'accepted']], [['failed', 'sending']]])('receipt sent or unclear (%j): finalized as today', async deliveries => {
    state.deliveries = deliveries;
    expect(await run()).toEqual({ status: 'completed' });
    expect(terminations()).toEqual([]);
  });

  it('telling failed, tries left: claim released, retried later, not ended', async () => {
    Object.assign(state, { resolved: 'none', window: 'closed' });
    tell.result = 'retry';
    expect(await run()).toEqual({ status: 'retryable_failed', retryable: true, reason: 'left_number_alert_pending' });
    expect(rpcNames).toContain('release_payment_confirmation');
    expect(terminations()).toEqual([]);
  });

  it('telling gave up after its tries: ended anyway', async () => {
    Object.assign(state, { resolved: 'none', window: 'closed' });
    tell.result = 'gave_up';
    expect(await run()).toMatchObject({ status: 'not_deliverable' });
    expect(terminations()).toHaveLength(1);
  });
});

describe('S6a: no retirement record — today\'s behaviour unchanged', () => {
  it('WhatsApp-origin, channel missing: released for retry, nothing told, nothing ended', async () => {
    Object.assign(state, { resolved: 'none', window: 'none' });
    expect(await run()).toEqual({ status: 'retryable_failed', retryable: true, reason: 'whatsapp_origin_missing_channel' });
    expect(rpcNames).toContain('release_payment_confirmation');
    expect(tell.calls).toEqual([]);
    expect(terminations()).toEqual([]);
  });
});
