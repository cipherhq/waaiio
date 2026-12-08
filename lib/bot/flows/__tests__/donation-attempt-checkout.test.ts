/**
 * Bot donations: each donation attempt gets its own checkout.
 * Runs the real crowdfunding steps and the real initializePayment against an
 * in-memory database; only the provider, routing and bank-transfer helpers are stubbed.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { SupabaseClient } from '@supabase/supabase-js';

const mock = vi.hoisted(() => ({
  dispatch: vi.fn(), routing: vi.fn(), gateway: 'paystack', bankAccount: null as null | Record<string, unknown>,
  createPendingTransfer: vi.fn(),
}));
vi.mock('@/lib/payments/factory', () => ({ getPaymentGatewayByName: () => ({ name: mock.gateway, initializePayment: mock.dispatch }), getPaymentGateway: vi.fn() }));
vi.mock('@/lib/payments/gateway-resolver', () => ({ resolveCountryGateway: vi.fn(), resolveBusinessGateway: async () => ({ gateway: mock.gateway, currency: 'NGN' }) }));
vi.mock('@/lib/payments/resolve-stripe-routing', () => ({ resolvePaymentRoutingAuthority: mock.routing }));
vi.mock('@/lib/observability', () => ({ observe: (_n: unknown, _a: unknown, run: () => unknown) => run() }));
vi.mock('@/lib/trial-status', () => ({ resolveTrialStatus: async () => false }));
vi.mock('@/lib/logger', () => ({ logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), withContext: vi.fn().mockReturnThis() } }));
vi.mock('../shared/capability-guard', () => ({ requireCurrentCapability: async () => ({ allowed: true }) }));
vi.mock('@/lib/tier-limits', () => ({ checkTierLimit: async () => ({ allowed: true }) }));
vi.mock('../shared/saved-card-flow', () => ({ buildSavedCardOffer: async () => null, handleSavedCardInput: async () => null }));
vi.mock('../shared/bank-transfer', async (original) => ({
  ...(await original<typeof import('../shared/bank-transfer')>()),
  checkBankTransferEligibility: async () => ({ qualifies: !!mock.bankAccount, bankAccount: mock.bankAccount, platformSettings: { transfer_expiry_hours: 24 } }),
  createPendingTransfer: mock.createPendingTransfer,
  formatBankTransferBlock: () => 'BANK DETAILS',
}));

import { crowdfundingFlow } from '../crowdfunding.flow';
import { createMockContext, getStep } from './helpers';
import { campaignAttemptPaymentId, campaignAttemptShortReference } from '@/lib/campaigns/donation-attempt-ref';
import { encodePaymentId } from '@/lib/payments/pay-link-code';
import type { FlowContext } from '../types';

type Row = Record<string, any>;
const BUSINESS = 'test-business-id';
const CAMPAIGN = 'campaign-1';

function database(v1: boolean) {
  const payments: Row[] = [];
  const donations: Row[] = [];
  const db = {
    from(table: string) {
      let mode = 'read'; let payload: Row = {}; const filters: Array<(row: Row) => boolean> = [];
      const query: any = {
        select: () => query, order: () => query, limit: () => query, lte: () => query,
        like: (key: string, value: string) => { filters.push(row => typeof row[key] === 'string' && row[key].startsWith(value.replace('%', ''))); return query; },
        is: (key: string, value: unknown) => { filters.push(row => (key === 'metadata->>campaign_web_attempt' ? row.metadata?.campaign_web_attempt ?? null : row[key]) === value); return query; },
        eq: (key: string, value: unknown) => { filters.push(row => row[key] === value); return query; },
        in: (key: string, values: unknown[]) => { filters.push(row => values.includes(row[key])); return query; },
        insert: (row: Row) => { mode = 'insert'; payload = row; return query; },
        update: (row: Row) => { mode = 'update'; payload = row; return query; },
        single: () => execute(true), maybeSingle: () => execute(true),
        then: (resolve: (value: unknown) => unknown) => Promise.resolve(execute(false)).then(resolve),
      };
      function execute(single: boolean) {
        if (table === 'platform_config_versions') return { data: { id: 'config', config_snapshot: {
          fee_policy_enabled: v1, pricing_tiers: { starter: { feePercentage: 3, feeFlat: 0 } }, category_fee_rates: {},
        } }, error: null };
        if (table === 'businesses') return { data: { subscription_tier: 'starter', payment_channels: null }, error: null };
        if (table === 'bot_sessions') return { data: null, error: null };
        const rows = table === 'payments' ? payments : table === 'campaign_donations' ? donations : null;
        if (!rows) throw new Error(`Unexpected table ${table}`);
        if (mode === 'insert') {
          if (rows.some(row => row.id === payload.id || (row.gateway_reference && row.gateway_reference === payload.gateway_reference))) return { data: null, error: { code: '23505' } };
          rows.push(structuredClone(payload));
          return { data: single ? payload : [payload], error: null };
        }
        const selected = rows.filter(row => filters.every(filter => filter(row)));
        if (mode === 'update') selected.forEach(row => Object.assign(row, structuredClone(payload)));
        return { data: single ? selected[0] || null : selected, error: null };
      }
      return query;
    },
    // Same contract as M400 ensure_campaign_donation_intent_for_payment.
    async rpc(name: string, input: Row) {
      expect(name).toBe('ensure_campaign_donation_intent_for_payment');
      const payment = payments.find(row => row.id === input.p_payment_id);
      if (!payment) return { data: { created: false, reason: 'payment_not_found' }, error: null };
      const old = donations.find(row => row.payment_id === input.p_payment_id);
      if (old && (old.donor_phone !== input.p_donor_phone || old.donor_name !== input.p_donor_name)) return { data: { created: false, reason: 'donor_identity_mismatch' }, error: null };
      if (!old) donations.push({ id: `don-${donations.length + 1}`, payment_id: payment.id, business_id: payment.business_id, campaign_id: payment.campaign_id,
        donor_phone: input.p_donor_phone, donor_name: input.p_donor_name, reference_code: input.p_reference_code, status: 'pending', amount: payment.amount });
      return { data: { donation_id: 'donation', created: !old, already_existed: !!old }, error: null };
    },
  };
  return { db: db as unknown as SupabaseClient, payments, donations };
}

function donor(db: SupabaseClient, phone: string, name: string, amount = 5000): FlowContext {
  const ctx = createMockContext({ supabase: db as any, from: phone });
  ctx.business = { ...ctx.business!, country_code: 'NG' } as FlowContext['business'];
  ctx.session.session_data = {
    campaign_id: CAMPAIGN, campaign_title: 'Roof', donation_amount: amount, donor_display_name: name, _inbound_channel_id: 'channel-1',
  };
  return ctx;
}

/** The donor taps Confirm (new attempt), then the payment step runs. */
async function confirmAndPay(ctx: FlowContext) {
  const confirm = getStep(crowdfundingFlow, 'confirm_donation');
  const v = await confirm.validate!('confirm_yes', ctx);
  Object.assign(ctx.session.session_data, (v as Row).data);
  return payAgain(ctx);
}
async function payAgain(ctx: FlowContext) {
  const messages = await getStep(crowdfundingFlow, 'donation_payment').prompt(ctx);
  return messages.map(m => (m as Row).text || (m as Row).body || '').join('\n');
}

beforeEach(() => {
  vi.clearAllMocks(); mock.gateway = 'paystack'; mock.bankAccount = null;
  mock.routing.mockResolvedValue({ subaccountCode: 'ACCT_merchant' });
  mock.dispatch.mockImplementation(async (input: Row) => ({ url: `https://checkout.paystack.com/${input.existingPaymentId}`, reference: `PS-${input.existingPaymentId}` }));
  mock.createPendingTransfer.mockResolvedValue('TRF-1');
});

describe('short donation reference', () => {
  it('is DON- plus 8 unambiguous characters, stable per attempt and different across attempts', () => {
    const a = campaignAttemptPaymentId(BUSINESS, CAMPAIGN, 'key-a');
    const ref = campaignAttemptShortReference(a);
    expect(ref).toMatch(/^DON-[0-9A-HJKMNP-TV-Z]{8}$/);
    expect(campaignAttemptShortReference(campaignAttemptPaymentId(BUSINESS, CAMPAIGN, 'key-a'))).toBe(ref);
    const refs = new Set(Array.from({ length: 2000 }, (_, i) => campaignAttemptShortReference(campaignAttemptPaymentId(BUSINESS, CAMPAIGN, `k-${i}`))));
    expect(refs.size).toBe(2000);
  });
});

describe.each([false, true])('bot donation attempt, fee policy %s', v1 => {
  it('AC1: two donors to one campaign get their own payment, link, reference and donation record', async () => {
    const state = database(v1);
    const a = donor(state.db, '+2348000000001', 'Ada');
    const b = donor(state.db, '+2348000000002', 'Bola');
    const textA = await confirmAndPay(a);
    const textB = await confirmAndPay(b);

    expect(mock.dispatch).toHaveBeenCalledTimes(2);
    expect(state.payments).toHaveLength(2);
    expect(state.donations).toHaveLength(2);
    const [payA, payB] = [a, b].map(c => c.session.session_data.donation_attempt_payment_id as string);
    expect(payA).not.toBe(payB);
    expect(state.donations.find(d => d.payment_id === payA)?.donor_phone).toBe('+2348000000001');
    expect(state.donations.find(d => d.payment_id === payB)?.donor_phone).toBe('+2348000000002');
    // Short, distinct references, the same value everywhere.
    const [refA, refB] = [a, b].map(c => c.session.session_data.donation_ref_code as string);
    expect(refA).toMatch(/^DON-[0-9A-Z]{8}$/);
    expect(refA).not.toBe(refB);
    expect(state.donations.find(d => d.payment_id === payA)?.reference_code).toBe(refA);
    expect(state.donations.find(d => d.payment_id === payB)?.reference_code).toBe(refB);
    expect(textA).toContain(`*Ref:* ${refA}`);
    expect(textB).toContain(`*Ref:* ${refB}`);
    // Each donor gets the waaiio.com pay link for their own payment.
    expect(textA).toContain(`https://www.waaiio.com/api/pay?ref=${encodePaymentId(payA)}`);
    expect(textB).toContain(`https://www.waaiio.com/api/pay?ref=${encodePaymentId(payB)}`);
    expect(textA).not.toContain('checkout.paystack.com');
    expect(a.session.session_data.payment_reference).not.toBe(b.session.session_data.payment_reference);
  });

  it('AC2: the same attempt shown again gets the same link and one payment', async () => {
    const state = database(v1);
    const a = donor(state.db, '+2348000000001', 'Ada');
    const first = await confirmAndPay(a);
    const again = await payAgain(a);
    expect(again).toBe(first);
    expect(mock.dispatch).toHaveBeenCalledTimes(1);
    expect(state.payments).toHaveLength(1);
    expect(state.donations).toHaveLength(1);
  });

  it('AC3: a new donation by the same donor after the first is paid gets a new payment', async () => {
    const state = database(v1);
    const a = donor(state.db, '+2348000000001', 'Ada');
    await confirmAndPay(a);
    const firstPayment = a.session.session_data.donation_attempt_payment_id;
    state.payments[0].status = 'success';
    await confirmAndPay(a);
    expect(a.session.session_data.donation_attempt_payment_id).not.toBe(firstPayment);
    expect(state.payments).toHaveLength(2);
    expect(mock.dispatch).toHaveBeenCalledTimes(2);
  });

  it.each([
    ['stuck after dispatch', (row: Row) => { row.provider_init_state = 'dispatched'; }],
    ['under review', (row: Row) => { row.gateway_status = 'review_required:amount'; }],
    ['open with no checkout link', (row: Row) => { delete row.metadata.checkout_url; }],
  ])('AC4: one donor\'s payment %s does not block another donor', async (_label, spoil) => {
    const state = database(v1);
    await confirmAndPay(donor(state.db, '+2348000000001', 'Ada'));
    spoil(state.payments[0]);
    const b = donor(state.db, '+2348000000002', 'Bola');
    const text = await confirmAndPay(b);
    expect(text).toContain(`/api/pay?ref=${encodePaymentId(b.session.session_data.donation_attempt_payment_id as string)}`);
    expect(mock.dispatch).toHaveBeenCalledTimes(2);
  });

  it('AC5: the attempt id depends on business and campaign, so nothing crosses shops', () => {
    const ids = new Set([
      campaignAttemptPaymentId(BUSINESS, CAMPAIGN, 'k'),
      campaignAttemptPaymentId('other-business', CAMPAIGN, 'k'),
      campaignAttemptPaymentId(BUSINESS, 'other-campaign', 'k'),
    ]);
    expect(ids.size).toBe(3);
  });

  it('AC5: another donor cannot reuse an attempt by copying its key', async () => {
    const state = database(v1);
    const a = donor(state.db, '+2348000000001', 'Ada');
    await confirmAndPay(a);
    const b = donor(state.db, '+2348000000002', 'Bola');
    b.session.session_data.donation_attempt_key = a.session.session_data.donation_attempt_key;
    const text = await payAgain(b);
    expect(text).not.toContain(encodePaymentId(a.session.session_data.donation_attempt_payment_id as string));
    expect(state.donations).toHaveLength(1);
    expect(state.donations[0].donor_phone).toBe('+2348000000001');
  });

  it('AC6: cancel cancels only this donor\'s own donation record', async () => {
    const state = database(v1);
    const a = donor(state.db, '+2348000000001', 'Ada');
    const b = donor(state.db, '+2348000000002', 'Bola');
    await confirmAndPay(a);
    await confirmAndPay(b);
    const result = await getStep(crowdfundingFlow, 'await_donation_payment').validate!('go_back', a);
    expect((result as Row).valid).toBe(true);
    const payA = a.session.session_data.donation_attempt_payment_id;
    expect(state.donations.find(d => d.payment_id === payA)?.status).toBe('cancelled');
    expect(state.donations.find(d => d.payment_id !== payA)?.status).toBe('pending');
  });

  it('AC6: a reference clash with another payment draws a new attempt', async () => {
    const state = database(v1);
    const a = donor(state.db, '+2348000000001', 'Ada');
    const confirm = getStep(crowdfundingFlow, 'confirm_donation');
    Object.assign(a.session.session_data, ((await confirm.validate!('confirm_yes', a)) as Row).data);
    const clashingRef = campaignAttemptShortReference(campaignAttemptPaymentId(BUSINESS, CAMPAIGN, a.session.session_data.donation_attempt_key as string));
    state.donations.push({ id: 'old', payment_id: 'someone-else', business_id: BUSINESS, reference_code: clashingRef, status: 'success' });
    await payAgain(a);
    expect(a.session.session_data.donation_ref_code).not.toBe(clashingRef);
    expect(state.donations.filter(d => d.reference_code === a.session.session_data.donation_ref_code)).toHaveLength(1);
  });

  it('AC7: the bank transfer offered beside the link names this donor\'s own online payment', async () => {
    mock.bankAccount = { bank_name: 'Bank', account_number: '0123456789', account_name: 'Shop' };
    const state = database(v1);
    const a = donor(state.db, '+2348000000001', 'Ada');
    const b = donor(state.db, '+2348000000002', 'Bola');
    await confirmAndPay(a);
    await confirmAndPay(b);
    const refs = mock.createPendingTransfer.mock.calls.map(call => call[1].metadata.online_payment_reference);
    expect(refs).toEqual([a.session.session_data.payment_reference, b.session.session_data.payment_reference]);
    expect(refs[0]).not.toBe(refs[1]);
  });

  it('AC8: fee and custody routing match today\'s bot donation payment', async () => {
    const state = database(v1);
    await confirmAndPay(donor(state.db, '+2348000000001', 'Ada'));
    const call = mock.dispatch.mock.calls[0][0];
    expect(call.subaccountCode).toBe('ACCT_merchant');
    expect(call.campaignId).toBe(CAMPAIGN);
    const row = state.payments[0];
    expect(row.business_id).toBe(BUSINESS);
    expect(row.campaign_id).toBe(CAMPAIGN);
    expect(row.metadata._confirmation_origin).toBe('whatsapp');
    expect(row.metadata._inbound_channel_id).toBe('channel-1');
    expect(row.metadata.channel).toBe('whatsapp');
    if (v1) {
      expect(row.fee_policy_version).toBe(1);
      expect(row.transaction_category).toBe('giving');
      expect(call.platformFeeAmount).toBe(150); // 3% Starter fee on 5,000
    } else {
      expect(row.fee_policy_version).toBe(0);
    }
  });
});
