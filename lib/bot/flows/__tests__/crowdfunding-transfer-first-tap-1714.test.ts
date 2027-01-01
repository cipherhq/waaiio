/**
 * #1714: the donor's first "I've Sent Transfer" (or "I've Paid") tap reaches await_donation_payment.
 * donation_payment's prompt used to write bot_sessions.current_step itself, which the executor then overwrote with
 * its in-memory step; the move is now made by nextAfterPrompt (ACC-008), as in ordering and ticketing.
 * Runs the real crowdfunding steps against an in-memory database; only the provider, routing, saved-card and
 * bank-transfer helpers are stubbed (same harness as donation-attempt-checkout.test.ts).
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { SupabaseClient } from '@supabase/supabase-js';

const mock = vi.hoisted(() => ({
  dispatch: vi.fn(), routing: vi.fn(), bankAccount: null as null | Record<string, unknown>,
  createPendingTransfer: vi.fn(), savedOffer: null as null | Record<string, unknown>,
}));
vi.mock('@/lib/payments/factory', () => ({ getPaymentGatewayByName: () => ({ name: 'paystack', initializePayment: mock.dispatch }), getPaymentGateway: vi.fn() }));
vi.mock('@/lib/payments/gateway-resolver', () => ({ resolveCountryGateway: vi.fn(), resolveBusinessGateway: async () => ({ gateway: 'paystack', currency: 'NGN' }) }));
vi.mock('@/lib/payments/resolve-stripe-routing', () => ({ resolvePaymentRoutingAuthority: mock.routing }));
vi.mock('@/lib/observability', () => ({ observe: (_n: unknown, _a: unknown, run: () => unknown) => run() }));
vi.mock('@/lib/trial-status', () => ({ resolveTrialStatus: async () => false }));
vi.mock('@/lib/logger', () => ({ logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), withContext: vi.fn().mockReturnThis() } }));
vi.mock('../shared/capability-guard', () => ({ requireCurrentCapability: async () => ({ allowed: true }) }));
vi.mock('@/lib/tier-limits', () => ({ checkTierLimit: async () => ({ allowed: true }) }));
vi.mock('../shared/saved-card-flow', () => ({
  buildSavedCardOffer: async () => mock.savedOffer, handleSavedCardInput: async () => null,
}));
vi.mock('../shared/bank-transfer', async (original) => ({
  ...(await original<typeof import('../shared/bank-transfer')>()),
  checkBankTransferEligibility: async () => ({ qualifies: !!mock.bankAccount, bankAccount: mock.bankAccount, platformSettings: { transfer_expiry_hours: 24 } }),
  createPendingTransfer: mock.createPendingTransfer,
  formatBankTransferBlock: () => 'BANK DETAILS',
}));

import { crowdfundingFlow } from '../crowdfunding.flow';
import { createMockContext, getStep } from './helpers';
import type { FlowContext } from '../types';

type Row = Record<string, any>;

function database() {
  const payments: Row[] = [];
  const donations: Row[] = [];
  const tables: string[] = [];
  const db = {
    from(table: string) {
      tables.push(table);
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
          fee_policy_enabled: false, pricing_tiers: { starter: { feePercentage: 3, feeFlat: 0 } }, category_fee_rates: {},
        } }, error: null };
        if (table === 'businesses') return { data: { subscription_tier: 'starter', payment_channels: null }, error: null };
        if (table === 'bot_sessions') return { data: null, error: null };
        const rows = table === 'payments' ? payments : table === 'campaign_donations' ? donations : null;
        if (!rows) throw new Error(`Unexpected table ${table}`);
        if (mode === 'insert') { rows.push(structuredClone(payload)); return { data: single ? payload : [payload], error: null }; }
        const selected = rows.filter(row => filters.every(filter => filter(row)));
        if (mode === 'update') selected.forEach(row => Object.assign(row, structuredClone(payload)));
        return { data: single ? selected[0] || null : selected, error: null };
      }
      return query;
    },
    async rpc(_name: string, input: Row) {
      const payment = payments.find(row => row.id === input.p_payment_id);
      if (payment && !donations.some(row => row.payment_id === payment.id)) {
        donations.push({ id: 'don-1', payment_id: payment.id, business_id: payment.business_id, campaign_id: payment.campaign_id,
          donor_phone: input.p_donor_phone, donor_name: input.p_donor_name, reference_code: input.p_reference_code, status: 'pending', amount: payment.amount });
      }
      return { data: { donation_id: 'don-1', created: true }, error: null };
    },
  };
  return { db: db as unknown as SupabaseClient, tables, payments, donations };
}

function donor(db: SupabaseClient): FlowContext {
  const ctx = createMockContext({ supabase: db as any, from: '+2348000000001' });
  ctx.business = { ...ctx.business!, country_code: 'NG' } as FlowContext['business'];
  ctx.session.current_step = 'donation_payment';
  ctx.session.session_data = {
    campaign_id: 'campaign-1', campaign_title: 'Roof', donation_amount: 5000, donor_display_name: 'Ada', _inbound_channel_id: 'channel-1',
  };
  return ctx;
}

/** What the executor does after a step's prompt (ACC-008): run nextAfterPrompt, then save current_step. */
async function showPaymentStep(ctx: FlowContext) {
  const confirm = getStep(crowdfundingFlow, 'confirm_donation');
  const v = await confirm.validate!('confirm_yes', ctx);
  Object.assign(ctx.session.session_data, (v as Row).data);
  const step = getStep(crowdfundingFlow, 'donation_payment');
  const messages = await step.prompt(ctx);
  const nap = typeof step.nextAfterPrompt === 'function' ? step.nextAfterPrompt(ctx) : step.nextAfterPrompt;
  if (nap) ctx.session.current_step = nap;
  return JSON.stringify(messages);
}

beforeEach(() => {
  vi.clearAllMocks(); mock.bankAccount = null; mock.savedOffer = null;
  mock.routing.mockResolvedValue({ subaccountCode: 'ACCT_merchant' });
  mock.dispatch.mockImplementation(async (input: Row) => ({ url: `https://checkout.paystack.com/${input.existingPaymentId}`, reference: `PS-${input.existingPaymentId}` }));
  mock.createPendingTransfer.mockResolvedValue('TRF-1');
});

describe('#1714 donation payment moves to the await step after its prompt', () => {
  it('bank transfer on offer: the first "I\'ve Sent Transfer" tap asks for the receipt or reference', async () => {
    const state = database();
    mock.bankAccount = { bank_name: 'Bank', account_number: '0123456789', account_name: 'Shop' };
    const ctx = donor(state.db);
    const text = await showPaymentStep(ctx);
    expect(text).toContain('sent_transfer');
    // The bank details are shown once, with the payment step's prompt.
    expect(text.split('BANK DETAILS')).toHaveLength(2);
    expect(mock.createPendingTransfer).toHaveBeenCalledTimes(1);
    expect(ctx.session.current_step).toBe('await_donation_payment');
    expect(ctx.session.session_data._donation_await_next).toBeUndefined();
    // The step no longer writes bot_sessions itself; the executor saves current_step after the prompt.
    expect(state.tables).not.toContain('bot_sessions');

    const paymentsBefore = structuredClone(state.payments);
    const donationsBefore = structuredClone(state.donations);
    const tablesBefore = state.tables.length;
    const awaitStep = getStep(crowdfundingFlow, ctx.session.current_step);
    const tap = await awaitStep.validate!('sent_transfer', ctx);
    expect(tap).toEqual({ valid: false, persistSessionDataOnFailure: true });
    expect(ctx.session.session_data._awaiting_transfer_proof).toBe(true);
    // The first tap only records that proof is awaited: no payment, donation, amount or transfer changes.
    expect(state.tables.length).toBe(tablesBefore);
    expect(state.payments).toEqual(paymentsBefore);
    expect(state.donations).toEqual(donationsBefore);
    expect(mock.createPendingTransfer).toHaveBeenCalledTimes(1);
    expect(ctx.session.session_data.bank_transfer_amount).toBe(5000);
    // What the donor sees next (the executor re-prompts the await step): the receipt request, not the bank details.
    const next = JSON.stringify(await awaitStep.prompt(ctx));
    expect(next).toContain('screenshot');
    expect(next).toContain('TRF-1');
    expect(next).not.toContain('BANK DETAILS');
    expect(next).not.toContain('sent_transfer');
  });

  it('online only: the first "I\'ve Paid" tap is handled by the await step', async () => {
    const state = database();
    const ctx = donor(state.db);
    const text = await showPaymentStep(ctx);
    expect(text).toContain('i_paid_ref:');
    expect(ctx.session.current_step).toBe('await_donation_payment');
    expect(state.tables).not.toContain('bot_sessions');
  });

  it('saved-card offer: stays on donation_payment for the card answer', async () => {
    const state = database();
    mock.savedOffer = { display: { id: 'pm-1' }, prompt: { type: 'buttons', body: 'Use your saved card?', buttons: [] } };
    const ctx = donor(state.db);
    await showPaymentStep(ctx);
    expect(ctx.session.session_data._saved_method_id).toBe('pm-1');
    expect(ctx.session.current_step).toBe('donation_payment');
  });

  it('no payment could be started and no bank transfer: stays on donation_payment', async () => {
    const state = database();
    mock.dispatch.mockRejectedValue(new Error('provider down'));
    const ctx = donor(state.db);
    await showPaymentStep(ctx);
    expect(ctx.session.current_step).toBe('donation_payment');
  });
});
