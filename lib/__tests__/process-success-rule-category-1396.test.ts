/**
 * #1396 AT19 through process-success.ts itself: the payment_received Rules message of a fresh order
 * payment goes out through the real proactiveRuleSender as a free 'service' reply, and a replay
 * (spend already applied) sends nothing.
 *
 * Runs the real processSuccessfulPayment with the Stage 2 harness from phase-2d-r13-stage2-recovery.
 * evaluateRules is replaced by a stand-in that calls the sendMessage process-success hands it (the
 * engine's own behaviour is covered in rules-engine-actions.test.ts); the channel, opt-out and window
 * lookups are synthetic.
 */
import { describe, it, expect, vi, beforeEach } from 'vitest';

const h = vi.hoisted(() => ({ sends: [] as Array<{ to: string; text: string; messageCategory?: string }>, sendErrors: [] as string[] }));

vi.mock('@sentry/nextjs', () => ({ captureException: vi.fn() }));
vi.mock('@/lib/logger', () => ({
  logger: {
    info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn(),
    withContext: vi.fn(() => ({ info: vi.fn(), warn: vi.fn(), error: vi.fn() })),
  },
}));
vi.mock('@/lib/errors', () => ({ safeLogErrorContext: () => ({}) }));
vi.mock('@/lib/redact', () => ({ isSafeIdentifier: () => true }));
vi.mock('@/lib/waitlist/auto-notify', () => ({ markWaitlistConverted: vi.fn() }));
vi.mock('@/lib/getPlatformFees', () => ({
  getPlatformFees: vi.fn().mockResolvedValue({ feePercentage: 2, feeFlat: 0, feeTotal: 100 }),
}));
vi.mock('@/lib/trial-status', () => ({
  resolveFeatureTrialEndsAt: vi.fn().mockResolvedValue(null),
  resolveLimitTier: vi.fn(async (_s: unknown, _b: unknown, t?: string | null) => (t === 'growth' || t === 'business' ? t : 'free')), resolveTrialStatus: vi.fn().mockResolvedValue(false) }));
vi.mock('@/lib/payments/session-terminalization', () => ({
  terminalizeOriginatingSession: vi.fn().mockResolvedValue({ status: 'no_origin' }),
}));
vi.mock('@/lib/bot/automation/rules-engine', () => ({
  evaluateRules: vi.fn(async (_db: unknown, _biz: string, event: string, ctx: { customer_phone: string }, sendMessage: (p: string, t: string) => Promise<void>) => {
    if (event !== 'payment_received') return;
    try { await sendMessage(ctx.customer_phone.replace(/^\+/, ''), 'Paid, thanks'); } catch (e) { h.sendErrors.push((e as Error).message); }
  }),
}));
vi.mock('@/lib/bot/automation/after-payment', () => ({ enrollAfterPaymentOnce: vi.fn(async () => {}) }));
vi.mock('@/lib/channels/channel-resolver', () => ({
  ChannelResolver: class {
    async resolveByBusinessId() {
      return { channel: { id: 'ch-1' }, sender: { sendText: async (m: { to: string; text: string; messageCategory?: string }) => { h.sends.push(m); return { success: true }; } } };
    }
  },
}));
vi.mock('@/lib/bot/automation/opt-out-state', () => ({ ruleOptOutState: vi.fn(async () => 'none') }));
vi.mock('@/lib/forms/form-send', () => ({ businessChatWindowState: vi.fn(async () => 'open') }));

type FeeRow = {
  payment_id: string;
  order_id: string;
  business_id: string;
  transaction_amount: number;
  fee_percentage: number;
  fee_flat: number;
  fee_total: number;
  gateway_fee: number;
  is_direct_transfer: boolean;
};

function chain(data: any = null, error: any = null): any {
  const c: any = {};
  for (const method of ['select', 'eq', 'neq', 'not', 'is', 'in', 'order', 'limit', 'like', 'update', 'or', 'lt', 'gt']) {
    c[method] = vi.fn(() => c);
  }
  c.single = vi.fn().mockResolvedValue({ data, error });
  c.maybeSingle = vi.fn().mockResolvedValue({ data, error });
  c.insert = vi.fn().mockResolvedValue({ data: null, error: null });
  c.then = (resolve: any) => resolve({ data: Array.isArray(data) ? data : (data == null ? [] : [data]), error });
  return c;
}

function buildStage2Supabase(opts: {
  feeInsertError?: any;
  verifyRow?: FeeRow | null;
  verifyError?: any;
  paymentRow?: any;
  finalizationInitiallyComplete?: boolean;
} = {}) {
  const insertedFees: any[] = [];
  const rpcCalls: Array<{ name: string; params: any }> = [];
  let finalizationOwned = false;
  let finalizationComplete = opts.finalizationInitiallyComplete === true;

  const expectedFee: FeeRow = opts.verifyRow === undefined ? {
    payment_id: 'pay-direct',
    order_id: 'ord-1',
    business_id: 'biz-1',
    transaction_amount: 5000,
    fee_percentage: 0,
    fee_flat: 0,
    fee_total: 0,
    gateway_fee: 0,
    is_direct_transfer: true,
  } : opts.verifyRow as FeeRow;

  const paymentRow = opts.paymentRow ?? {
    id: 'pay-direct',
    amount: 5000,
    currency: 'NGN',
    gateway: 'direct',
    status: 'success',
    booking_id: null,
    invoice_id: null,
    campaign_id: null,
    reservation_id: null,
    order_id: 'ord-1',
    metadata: { _direct_transfer: true, pending_transfer_id: 'xf-1' },
    gateway_fee: 0,
    finalization_completed_at: finalizationComplete ? '2026-09-22T00:00:00Z' : null,
    payment_authority_version: 1,
  };

  const from = vi.fn((table: string) => {
    if (table === 'payments') return chain({ ...paymentRow, finalization_completed_at: finalizationComplete ? '2026-09-22T00:00:00Z' : null });
    if (table === 'orders') return chain({
      business_id: 'biz-1', referral_id: null, delivery_phone: '+234900',
      reference_code: 'ORD-1', total_amount: 5000,
    });
    if (table === 'businesses') return chain({
      subscription_tier: 'growth', trial_ends_at: null, payout_mode: 'platform_managed',
      custom_fee_percentage: null, custom_fee_flat: null, reseller_id: null,
    });
    if (table === 'platform_fees') {
      const c = chain(expectedFee, opts.verifyError ?? null);
      c.insert = vi.fn((payload: any) => {
        insertedFees.push(payload);
        return Promise.resolve({ data: null, error: opts.feeInsertError ?? null });
      });
      c.single = vi.fn().mockResolvedValue({ data: opts.verifyRow === null ? null : expectedFee, error: opts.verifyError ?? null });
      return c;
    }
    if (table === 'referrals') return chain();
    if (table === 'resellers') return chain(null);
    return chain(null);
  });

  const rpc = vi.fn(async (name: string, params?: any) => {
    rpcCalls.push({ name, params });
    if (name === 'claim_payment_finalization') {
      if (finalizationComplete) return { data: { claimed: false, already_completed: true, reason: 'already_completed' }, error: null };
      if (finalizationOwned) return { data: { claimed: false, reason: 'processing_in_progress' }, error: null };
      finalizationOwned = true;
      return {
        data: {
          claimed: true, claim_token: 'claim-1', payment_id: paymentRow.id, amount: paymentRow.amount,
          booking_id: null, invoice_id: null, campaign_id: null, reservation_id: null,
          order_id: paymentRow.order_id, gateway_fee: 0,
        },
        error: null,
      };
    }
    if (name === 'complete_payment_finalization') {
      finalizationComplete = true;
      finalizationOwned = false;
      return { data: { completed: true }, error: null };
    }
    if (name === 'release_payment_finalization') {
      finalizationOwned = false;
      return { data: { released: true }, error: null };
    }
    if (name === 'apply_order_stock_once') return { data: { applied: true, already_applied: false }, error: null };
    if (name === 'finalize_promo_reservation') return { data: { reason: 'no_reservation' }, error: null };
    if (name === 'apply_customer_spend_once') return { data: { applied: true, already_applied: false }, error: null };
    return { data: null, error: null };
  });

  return { from, rpc, insertedFees, rpcCalls } as any;
}

const directPayment = {
  id: 'pay-direct', amount: 5000, booking_id: null, invoice_id: null, campaign_id: null,
  reservation_id: null, order_id: 'ord-1',
  metadata: { _direct_transfer: true, pending_transfer_id: 'xf-1' },
  gateway_fee: 0, gateway: 'direct', payment_authority_version: 1,
};

describe('#1396 AT19: process-success payment_received Rules message', () => {
  beforeEach(() => { vi.clearAllMocks(); h.sends = []; h.sendErrors = []; });

  it('a fresh order payment: the rule message goes out once through proactiveRuleSender as a service reply', async () => {
    const { processSuccessfulPayment } = await import('@/lib/payments/process-success');
    const sb = buildStage2Supabase();
    await processSuccessfulPayment(sb, directPayment);
    expect(h.sendErrors).toEqual([]);
    expect(h.sends).toEqual([{ to: '234900', text: 'Paid, thanks', messageCategory: 'service' }]);
  });

  it('a replay (spend already applied): nothing is sent', async () => {
    const { processSuccessfulPayment } = await import('@/lib/payments/process-success');
    const sb = buildStage2Supabase();
    const rpc = sb.rpc.getMockImplementation();
    sb.rpc.mockImplementation(async (name: string, params?: unknown) => name === 'apply_customer_spend_once'
      ? { data: { applied: true, already_applied: true }, error: null }
      : rpc(name, params));
    await processSuccessfulPayment(sb, directPayment);
    expect(h.sends).toEqual([]);
  });
});
