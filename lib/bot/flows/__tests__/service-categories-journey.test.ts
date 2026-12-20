import { beforeEach, describe, expect, it, vi } from 'vitest';
import { FlowExecutor } from '../executor';

// The executor, catalog, availability, quote validation and booking flow are real.
// Database reads/claims, WhatsApp delivery and the payment-authority boundary are fixtures.
const payment = vi.hoisted(() => ({ initialize: vi.fn(), verify: vi.fn() }));
vi.mock('../shared/payment', async importOriginal => ({
  ...await importOriginal<typeof import('../shared/payment')>(),
  initializePayment: payment.initialize,
}));
vi.mock('@/lib/payments/bot-recovery', async importOriginal => ({
  ...await importOriginal<typeof import('@/lib/payments/bot-recovery')>(),
  verifyAndReconcilePayment: payment.verify,
}));
vi.mock('@sentry/nextjs', () => ({ captureMessage: vi.fn(), captureException: vi.fn() }));
vi.mock('../shared/capability-guard', () => ({ requireCurrentCapability: vi.fn().mockResolvedValue({ allowed: true }) }));
vi.mock('@/lib/tier-limits', async importOriginal => ({
  ...await importOriginal<typeof import('@/lib/tier-limits')>(),
  checkTierLimit: vi.fn().mockResolvedValue({ allowed: true }),
}));
vi.mock('@/lib/bot/conversation-guard', async importOriginal => ({
  ...await importOriginal<typeof import('@/lib/bot/conversation-guard')>(),
  checkConversationLimit: vi.fn().mockResolvedValue({ allowed: true }),
  trackOutboundMessage: vi.fn().mockResolvedValue(undefined),
  checkSpendThresholds: vi.fn().mockResolvedValue(undefined),
}));
vi.mock('@/lib/messaging/low-balance-alerts', () => ({ checkLowBalanceAlerts: vi.fn().mockResolvedValue(undefined) }));
vi.mock('@/lib/capabilities/service', async importOriginal => ({
  ...await importOriginal<typeof import('@/lib/capabilities/service')>(),
  getEnabledCapabilities: vi.fn().mockResolvedValue(['scheduling', 'class_booking', 'staff']),
}));
vi.mock('@/lib/bot/automation/rules-engine', () => ({ evaluateRules: vi.fn().mockResolvedValue(undefined) }));
vi.mock('@/lib/bot/automation/sequence-service', () => ({ triggerSequences: vi.fn().mockResolvedValue(undefined) }));
vi.mock('@/lib/supabase/service', () => ({ createServiceClient: () => ({
  from: () => ({ select: () => ({ eq: () => ({ maybeSingle: async () => ({ data: null, error: null }) }) }) }),
}) }));

const businessId = '00000000-0000-4000-8000-000000000001';
const foreignBusiness = '00000000-0000-4000-8000-000000000002';
const bookingId = '00000000-0000-4000-8000-000000000003';
const channelId = '00000000-0000-4000-8000-000000000004';
const userId = '00000000-0000-4000-8000-000000000005';
const chosenStaff = '00000000-0000-4000-8000-000000000006';
const otherStaff = '00000000-0000-4000-8000-000000000007';
const classSession = '00000000-0000-4000-8000-000000000008';
const phone = '+2348012345678';
const reference = 'REF-CATEGORY';

type Row = Record<string, any>;

function fixture(isClass: boolean) {
  const tomorrow = new Date();
  tomorrow.setDate(tomorrow.getDate() + 1);
  const classDate = tomorrow.toISOString().slice(0, 10);
  const service = (index: number, category: string, business_id = businessId) => ({
    id: `00000000-0000-4000-8000-${String(100 + index).padStart(12, '0')}`,
    name: `Service ${index}`, category, business_id, sort_order: index,
    price: 12000 + index, deposit_amount: 3000 + index,
    duration_minutes: 45, buffer_minutes: 10, max_capacity: isClass ? 6 : 1,
    metadata: { skip_quantity: !isClass, custom_marker: 'selected-service-metadata' },
    is_class: isClass, is_active: true, deleted_at: null, service_type: 'booking',
    auto_approve: true, requires_staff: !isClass, allow_staff_selection: true,
    staff_ids: isClass ? [] : [chosenStaff, otherStaff], class_schedule: [],
  });
  // Twelve service rows force the second page while a second populated group
  // makes the category picker necessary. Foreign and inactive rows are eligible-looking decoys.
  const selected = service(12, 'Treatments');
  const foreign = service(30, 'Foreign', foreignBusiness);
  const services = [...Array.from({ length: 11 }, (_, i) => service(i + 1, 'Treatments')),
    selected, service(13, 'Consultations'), { ...service(14, 'Inactive'), is_active: false }, foreign];
  let committed: Row | null = null;
  const mutations: { table: string; values: Row }[] = [];
  const serviceReads: Row[] = [];
  const records: Record<string, Row[]> = {
    services,
    businesses: [{ id: businessId, deposit_per_guest: 0 }],
    profiles: [{ id: userId, first_name: 'Ada', last_name: 'Test', phone }],
    business_staff: [chosenStaff, otherStaff].map((id, i) => ({ id, name: `Staff ${i + 1}`, business_id: businessId, is_active: true, is_rider: false, schedule: {} })),
    class_sessions: [{ id: classSession, service_id: selected.id, date: classDate, start_time: '10:00:00', capacity: 6, status: 'scheduled', staff_id: null, location_id: null }],
  };
  const supabase = {
    from: vi.fn((table: string) => {
      const filters: Array<(row: Row) => boolean> = [];
      const filterArgs: Row = {};
      let limit = Infinity;
      let mutation: Row | undefined;
      const chain: Row = {};
      chain.select = vi.fn(() => chain);
      chain.eq = vi.fn((key: string, value: unknown) => { filterArgs[key] = value; filters.push(row => row[key] === value); return chain; });
      chain.neq = vi.fn((key: string, value: unknown) => { filters.push(row => row[key] !== value); return chain; });
      chain.is = chain.eq;
      chain.in = vi.fn((key: string, values: unknown[]) => { filters.push(row => values.includes(row[key])); return chain; });
      chain.or = vi.fn((value: string) => {
        if (table === 'services' && value === 'is_class.is.null,is_class.eq.false') filters.push(row => !row.is_class);
        return chain;
      });
      for (const method of ['order', 'not', 'gte', 'lte', 'gt', 'lt', 'ilike', 'like', 'range', 'upsert', 'delete']) chain[method] = vi.fn(() => chain);
      chain.limit = vi.fn((value: number) => { limit = value; return chain; });
      chain.update = vi.fn((values: Row) => { mutation = values; return chain; });
      chain.insert = vi.fn((values: Row) => { mutation = values; return chain; });
      const read = () => {
        if (table === 'services') serviceReads.push({ ...filterArgs });
        if (mutation) mutations.push({ table, values: mutation });
        const rows = (table === 'bookings' && committed ? [committed] : records[table] || []).filter(row => filters.every(filter => filter(row))).slice(0, limit);
        return { data: rows, count: rows.length, error: null };
      };
      chain.single = chain.maybeSingle = vi.fn(async () => { const result = read(); return { ...result, data: result.data[0] ?? null }; });
      chain.then = (resolve: any, reject: any) => Promise.resolve(read()).then(resolve, reject);
      return chain;
    }),
    rpc: vi.fn((name: string, params: Row) => {
      if (name === 'update_session_cas') return Promise.resolve({ data: { success: true, version: params.p_expected_version + 1 }, error: null });
      if (name === 'get_upcoming_class_sessions') return Promise.resolve({ data: [{ session_id: classSession, session_date: classDate, start_time: '10:00:00', capacity: 6, spots_taken: 0 }], error: null });
      if (name === 'quote_booking_tax_980') {
        const svc = services.find(s => s.id === params.p_service && s.business_id === params.p_business);
        return Promise.resolve({ data: svc ? { total: svc.price * params.p_party, deposit: svc.deposit_amount, tax_snapshot: null } : null, error: null });
      }
      if (name === 'book_slot_authoritative_604') {
        committed = { id: bookingId, business_id: params.p_business_id, user_id: params.p_user_id,
          bot_session_id: params.p_bot_session_id, service_id: params.p_service_id, status: params.p_status,
          appointment_id: params.p_appointment_id, class_session_id: params.p_class_session_id,
          date: params.p_date, time: params.p_time, staff_id: params.p_staff_id, party_size: params.p_party_size,
          total_amount: params.p_total_amount, deposit_amount: params.p_deposit_amount, tax_snapshot: null };
        return { single: async () => ({ data: { booking_id: bookingId, reference_code: reference, slot_available: true }, error: null }) };
      }
      return Promise.resolve({ data: null, error: null });
    }),
  };
  const sender = {
    sendText: vi.fn().mockResolvedValue({ success: true }),
    sendButtons: vi.fn().mockResolvedValue({ success: true }),
    sendList: vi.fn().mockResolvedValue({ success: true }),
    sendImage: vi.fn().mockResolvedValue({ success: true }),
    sendDocument: vi.fn().mockResolvedValue({ success: true }),
  };
  const capability = isClass ? 'class_booking' : 'scheduling';
  const session = { id: 'category-journey-session', user_id: userId, business_id: businessId,
    current_step: 'select_service', version: 1,
    session_data: { capabilities: [capability, 'staff'], active_capability: capability, _inbound_channel_id: channelId } as Row };
  const business = { id: businessId, name: 'Example Studio', slug: 'example-studio', category: 'salon', flow_type: 'scheduling',
    subscription_tier: 'growth', trial_ends_at: null, country_code: 'NG', metadata: { prepay_mode: 'deposit_only' } };
  const executor = new FlowExecutor(supabase as any, sender as any, {} as any, { resetAbuse: vi.fn() } as any);
  const execute = (input = '') => executor.execute(phone, input, session, business as any, undefined, undefined, undefined, true);
  const listRows = () => {
    const last = sender.sendList.mock.lastCall?.[0];
    return (last?.items ?? last?.sections?.flatMap((s: any) => s.rows) ?? []) as Row[];
  };
  const rowId = (title: string) => {
    const result = listRows().find(row => row.title === title);
    expect(result, `expected row: ${title}`).toBeDefined();
    return result!.postbackText ?? result!.id;
  };
  const claims = () => supabase.rpc.mock.calls.filter(([name]) => name === 'book_slot_authoritative_604');
  const noTransaction = () => {
    expect(claims()).toHaveLength(0);
    expect(payment.initialize).not.toHaveBeenCalled();
    expect(mutations.filter(m => ['bookings', 'payments'].includes(m.table))).toHaveLength(0);
  };
  return { supabase, sender, session, execute, listRows, rowId, noTransaction, claims, selected, foreign, serviceReads };
}

beforeEach(() => {
  vi.clearAllMocks();
  payment.initialize.mockResolvedValue({ url: 'https://checkout.example.test/deposit', reference: 'deposit-category-ref' });
  payment.verify.mockResolvedValue({ outcome: 'completed' });
});

describe('categorized service selection through booking and payment (F11)', () => {
  it.each([false, true])('preserves ordinary booking authority and navigation (class=%s)', async isClass => {
    const f = fixture(isClass);
    await f.execute();
    expect(f.listRows().map(r => r.title)).toEqual(['Back to Menu', 'Treatments', 'Consultations']);
    f.noTransaction();
    await f.execute(f.rowId('Treatments'));
    expect(f.session.current_step).toBe('select_service');
    f.noTransaction();
    const nextPage = f.listRows().find(r => /more options/i.test(r.title));
    expect(nextPage).toBeDefined();
    await f.execute(nextPage!.postbackText ?? nextPage!.id);
    expect(f.session.current_step).toBe('select_service');
    f.noTransaction();
    await f.execute(f.foreign.id);
    expect(f.session.current_step).toBe('select_service');
    f.noTransaction();
    // Stale/foreign taps refresh current menu; re-enter the category and page if necessary.
    if (f.listRows().some(r => r.title === 'Treatments')) await f.execute(f.rowId('Treatments'));
    if (!f.listRows().some(r => r.title === f.selected.name)) {
      const more = f.listRows().find(r => /more options/i.test(r.title));
      expect(more).toBeDefined();
      await f.execute(more!.postbackText ?? more!.id);
    }
    await f.execute(f.rowId(f.selected.name));
    expect(f.session.session_data).toMatchObject({ service_id: f.selected.id, service_price: f.selected.price,
      service_deposit: f.selected.deposit_amount, _service_metadata: f.selected.metadata });
    expect(f.serviceReads).toContainEqual(expect.objectContaining({ business_id: businessId, id: f.selected.id, is_active: true, deleted_at: null }));
    f.noTransaction();
    if (isClass) {
      expect(f.session.current_step).toBe('select_class_session');
      expect(f.supabase.rpc).toHaveBeenCalledWith('get_upcoming_class_sessions', { p_service_id: f.selected.id, p_limit: 10 });
      await f.execute(`class_session_${classSession}`);
      expect(f.session.current_step).toBe('select_quantity');
      await f.execute('1');
    } else {
      expect(f.session.current_step).toBe('select_date');
      if (f.sender.sendButtons.mock.lastCall?.[0].buttons?.some((b: Row) => b.id === 'pick_date')) await f.execute('pick_date');
      const date = f.listRows().find(r => /^\d{4}-\d{2}-\d{2}$/.test(r.postbackText ?? r.id));
      expect(date).toBeDefined();
      await f.execute(date!.postbackText ?? date!.id);
      expect(f.session.current_step).toBe('select_staff');
      await f.execute(`staff_${chosenStaff}`);
      expect(f.session.current_step).toBe('select_time');
      const time = f.listRows().find(r => /^\d{2}:\d{2}$/.test(r.postbackText ?? r.id));
      expect(time).toBeDefined();
      await f.execute(time!.postbackText ?? time!.id);
    }
    expect(f.session.current_step).toBe('confirmation');
    expect(f.sender.sendButtons.mock.lastCall?.[0].body).toContain(f.selected.name);
    expect(f.supabase.rpc).toHaveBeenCalledWith('quote_booking_tax_980', expect.objectContaining({
      p_business: businessId, p_service: f.selected.id, p_party: 1,
      p_expected: expect.objectContaining({ price: f.selected.price, deposit: f.selected.deposit_amount }),
    }));
    f.noTransaction();
    await f.execute('confirm');
    if (f.session.current_step === 'collect_name') await f.execute('Ada Test');
    if (f.session.current_step === 'collect_email') await f.execute('skip_email');
    expect(f.session.current_step).toBe('payment');
    expect(f.claims()).toHaveLength(1);
    expect(f.claims()[0][1]).toMatchObject({ p_business_id: businessId, p_service_id: f.selected.id,
      p_staff_id: isClass ? null : chosenStaff, p_class_session_id: isClass ? classSession : null,
      p_total_amount: f.selected.price, p_deposit_amount: f.selected.deposit_amount, p_status: 'pending',
      p_expected_terms: { service: f.selected.id, price: f.selected.price, deposit: f.selected.deposit_amount },
      p_duration: f.selected.duration_minutes, p_buffer_minutes: f.selected.buffer_minutes });
    expect(payment.initialize).toHaveBeenCalledOnce();
    expect(payment.initialize).toHaveBeenCalledWith(f.supabase, expect.objectContaining({ bookingId, businessId,
      amount: f.selected.deposit_amount, inboundChannelId: channelId, confirmationOrigin: 'whatsapp', transactionCategory: 'scheduling' }));
    expect(f.sender.sendButtons.mock.lastCall?.[0].body).toContain('https://checkout.example.test/deposit');
    expect(f.sender.sendButtons.mock.lastCall?.[0].footer).not.toContain('Powered by Waaiio.com');
    payment.verify.mockResolvedValueOnce({ outcome: 'not_paid' });
    await f.execute('i_paid_ref:deposit-category-ref');
    expect(f.session.current_step).toBe('payment');
    expect(f.supabase.rpc).not.toHaveBeenCalledWith('update_session_cas', expect.objectContaining({ p_current_step: 'post_completion' }));
    await f.execute('i_paid_ref:deposit-category-ref');
    expect(payment.verify).toHaveBeenCalledTimes(2);
    expect(payment.verify).toHaveBeenCalledWith(f.supabase, 'deposit-category-ref');
    expect(f.supabase.rpc).toHaveBeenCalledWith('update_session_cas', expect.objectContaining({ p_current_step: 'post_completion', p_session_data: expect.objectContaining({ _action: 'payment_confirmed' }) }));
    expect(f.sender.sendButtons.mock.lastCall?.[0]).toMatchObject({ footer: expect.stringContaining('Powered by Waaiio.com'),
      buttons: expect.arrayContaining([expect.objectContaining({ id: 'pc_again' })]) });
    expect(f.claims()).toHaveLength(1);
    expect(payment.initialize).toHaveBeenCalledOnce();
  });
});
