/**
 * Late payment part 2: custody of a late payment (S4) from stored evidence only,
 * the provider fee stored on the record (F15), and the retry rule for the locked
 * database steps (S8).
 */
import { describe, expect, it, vi } from 'vitest';
import type { SupabaseClient } from '@supabase/supabase-js';
import { decideLateCustody } from '../late-payment-custody';
import { callLateStep, lateProviderFee, latePaymentInfo, linkedOrderId, LATE_RPC_ATTEMPTS } from '../late-payment-record';
import type { VerifiedPaymentResult } from '../authority';

const BIZ = '11111111-1111-1111-1111-111111111111';
const OTHER = '22222222-2222-2222-2222-222222222222';

function creds(row: Record<string, unknown> | null, opts: { error?: boolean; throws?: boolean } = {}): SupabaseClient {
  const chain = {
    select: () => chain,
    eq: () => chain,
    maybeSingle: async () => {
      if (opts.throws) throw new Error('network');
      return { data: opts.error ? null : row, error: opts.error ? { message: 'x' } : null };
    },
  };
  return { from: () => chain } as unknown as SupabaseClient;
}
const none = creds(null);

describe('decideLateCustody (S4)', () => {
  it('Paystack split marker → merchant_split', async () => {
    expect(await decideLateCustody(none, { gateway: 'paystack', business_id: BIZ, metadata: { payment_origin: 'platform', provider_split: 'paystack_subaccount' } }))
      .toEqual({ custody: 'merchant_split', evidence: { rule: 'paystack_split' } });
  });
  it('older ACCT_ subaccount evidence → merchant_split with the account id', async () => {
    expect(await decideLateCustody(none, { gateway: 'paystack', metadata: { payment_origin: 'platform', provider_account_id: 'ACCT_abc' } }))
      .toEqual({ custody: 'merchant_split', evidence: { rule: 'paystack_split', provider_account_id: 'ACCT_abc' } });
  });
  it('own Paystack connection of the same business, verified → merchant_own', async () => {
    const sb = creds({ id: 'c1', business_id: BIZ, gateway: 'paystack', verified_at: '2026-12-01T00:00:00Z' });
    expect(await decideLateCustody(sb, { gateway: 'paystack', business_id: BIZ, metadata: { payment_origin: 'byo', provider_connection_id: 'c1' } }))
      .toEqual({ custody: 'merchant_own', evidence: { rule: 'own_paystack_connection', connection_id: 'c1' } });
  });
  it.each([
    ['another business', { id: 'c1', business_id: OTHER, gateway: 'paystack', verified_at: '2026-12-01' }],
    ['not verified', { id: 'c1', business_id: BIZ, gateway: 'paystack', verified_at: null }],
    ['another gateway', { id: 'c1', business_id: BIZ, gateway: 'stripe', verified_at: '2026-12-01' }],
    ['missing', null],
  ])('own connection not proven (%s) → unknown', async (_label, row) => {
    expect(await decideLateCustody(creds(row), { gateway: 'paystack', business_id: BIZ, metadata: { payment_origin: 'byo', provider_connection_id: 'c1' } }))
      .toEqual({ custody: 'unknown', evidence: { rule: 'own_account_connection_not_proven' } });
  });
  it('own account with no pinned connection → unknown', async () => {
    expect((await decideLateCustody(none, { gateway: 'paystack', business_id: BIZ, metadata: { payment_origin: 'byo' } })).custody).toBe('unknown');
  });
  it('a failed read → unknown, never thrown', async () => {
    const meta = { payment_origin: 'byo', provider_connection_id: 'c1' };
    expect(await decideLateCustody(creds(null, { throws: true }), { gateway: 'paystack', business_id: BIZ, metadata: meta }))
      .toEqual({ custody: 'unknown', evidence: { rule: 'own_account_read_failed' } });
    expect((await decideLateCustody(creds(null, { error: true }), { gateway: 'paystack', business_id: BIZ, metadata: meta })).custody).toBe('unknown');
  });
  it.each(['paystack', 'stripe'])('%s on Waaiio\'s own account → waaiio_held', async gateway => {
    expect(await decideLateCustody(none, { gateway, metadata: { payment_origin: 'platform' } }))
      .toEqual({ custody: 'waaiio_held', evidence: { rule: 'platform_account', gateway } });
    expect((await decideLateCustody(none, { gateway, metadata: {}, fee_basis: { payment_routing: 'platform' } })).custody).toBe('waaiio_held');
  });
  it.each([
    ['a destination account', { payment_origin: 'platform', provider_account_id: 'acct_123' }],
    ['a payout connection', { payment_origin: 'platform', provider_connection_id: 'po_1' }],
  ])('Stripe "platform" payment with %s stored (direct_split destination charge) → unknown, never waaiio_held', async (_label, metadata) => {
    expect(await decideLateCustody(none, { gateway: 'stripe', metadata, fee_basis: { payment_routing: 'platform' } }))
      .toEqual({ custody: 'unknown', evidence: { rule: 'stripe_destination_possible' } });
  });
  it.each([
    ['stripe connect', { gateway: 'stripe', metadata: { payment_origin: 'connect' } }],
    ['stripe own account', { gateway: 'stripe', metadata: { payment_origin: 'byo' } }],
    ['flutterwave platform', { gateway: 'flutterwave', metadata: { payment_origin: 'platform' } }],
    ['square', { gateway: 'square', metadata: {} }],
    ['paypal', { gateway: 'paypal', metadata: {} }],
    ['legacy paystack, no routing', { gateway: 'paystack', metadata: {} }],
  ])('%s → unknown (no positive proof)', async (_label, p) => {
    expect((await decideLateCustody(none, p)).custody).toBe('unknown');
  });
});

describe('lateProviderFee (F15)', () => {
  const base = { waaiioReference: 'r', providerTransactionId: 't', amount: 100, currency: 'NGN', paymentMethod: 'card', providerStatus: 'success', verifiedAt: 'now' };
  it('Paystack verified fee, to the cent', () => {
    expect(lateProviderFee({ ...base, provider: 'paystack', verifiedGatewayFee: { version: 1, supplied: true, value: 151.5 } } as VerifiedPaymentResult)).toBe(151.5);
  });
  it('Stripe fee from the balance transaction, rounded to the cent', () => {
    expect(lateProviderFee({ ...base, provider: 'stripe', gatewayFee: 0.594 } as VerifiedPaymentResult)).toBe(0.59);
  });
  it('missing, not supplied, negative or another provider → null (never guessed)', () => {
    expect(lateProviderFee(undefined)).toBeNull();
    expect(lateProviderFee({ ...base, provider: 'paystack' } as VerifiedPaymentResult)).toBeNull();
    expect(lateProviderFee({ ...base, provider: 'paystack', verifiedGatewayFee: { version: 1, supplied: false } } as VerifiedPaymentResult)).toBeNull();
    expect(lateProviderFee({ ...base, provider: 'stripe', gatewayFee: -1 } as VerifiedPaymentResult)).toBeNull();
    expect(lateProviderFee({ ...base, provider: 'flutterwave', gatewayFee: 5 } as VerifiedPaymentResult)).toBeNull();
    expect(lateProviderFee({ ...base, provider: 'square', gatewayFee: 5 } as VerifiedPaymentResult)).toBeNull();
  });
});

describe('callLateStep (S8)', () => {
  const rpcSeq = (answers: Array<{ data?: unknown; error?: { code?: string } | null } | Error>) => {
    const rpc = vi.fn(async () => { const a = answers.shift()!; if (a instanceof Error) throw a; return { data: a.data ?? null, error: a.error ?? null }; });
    return { sb: { rpc } as unknown as SupabaseClient, rpc };
  };
  const noWait = async () => {};
  it('deadlock, then serialization failure, then success → answered on the third try', async () => {
    const { sb, rpc } = rpcSeq([{ error: { code: '40P01' } }, { error: { code: '40001' } }, { data: { outcome: 'paid' } }]);
    expect(await callLateStep(sb, 'svc_record_order_payment_stage1', {}, noWait)).toEqual({ data: { outcome: 'paid' }, error: null });
    expect(rpc).toHaveBeenCalledTimes(3);
  });
  it('three deadlocks → the error is answered (caller says retry later)', async () => {
    const { sb, rpc } = rpcSeq([{ error: { code: '40P01' } }, { error: { code: '40P01' } }, { error: { code: '40P01' } }, { data: {} }]);
    expect((await callLateStep(sb, 'svc_record_order_payment_stage2', {}, noWait)).error?.code).toBe('40P01');
    expect(rpc).toHaveBeenCalledTimes(LATE_RPC_ATTEMPTS);
  });
  it('any other error is not retried; a throw is returned, never rethrown', async () => {
    const a = rpcSeq([{ error: { code: '23505' } }]);
    expect((await callLateStep(a.sb, 'svc_record_order_payment_stage1', {}, noWait)).error?.code).toBe('23505');
    expect(a.rpc).toHaveBeenCalledTimes(1);
    const b = rpcSeq([new Error('socket hang up')]);
    expect((await callLateStep(b.sb, 'svc_record_order_payment_stage1', {}, noWait)).error?.message).toBe('socket hang up');
  });
});

describe('helpers', () => {
  it('linkedOrderId: order_id, else metadata.order_id', () => {
    expect(linkedOrderId({ order_id: 'a', metadata: { order_id: 'b' } })).toBe('a');
    expect(linkedOrderId({ order_id: null, metadata: { order_id: 'b' } })).toBe('b');
    expect(linkedOrderId({ order_id: null, metadata: { order_id: 5 } })).toBeNull();
    expect(linkedOrderId({})).toBeNull();
  });
  it('latePaymentInfo maps every recorded answer and nothing else', () => {
    expect(latePaymentInfo({ outcome: 'late', record_id: 'r', reason: 'order_closed' })).toEqual({ kind: 'late', recordId: 'r', reason: 'order_closed' });
    expect(latePaymentInfo({ outcome: 'payment_review', record_id: 'r' })).toEqual({ kind: 'payment_review', recordId: 'r' });
    expect(latePaymentInfo({ outcome: 'already_recorded', record_id: 'r', kind: 'internal_review' })).toEqual({ kind: 'internal_review', recordId: 'r' });
    expect(latePaymentInfo({ outcome: 'paid' })).toBeNull();
    expect(latePaymentInfo({ outcome: 'late' })).toBeNull();
  });
});
