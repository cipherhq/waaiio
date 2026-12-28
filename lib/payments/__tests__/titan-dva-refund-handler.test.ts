import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { SupabaseClient } from '@supabase/supabase-js';

const mocks = vi.hoisted(() => ({
  service: { from: vi.fn(), rpc: vi.fn() }, dispatch: vi.fn(), recover: vi.fn(),
  gateway: vi.fn(), rebuild: vi.fn(), accepted: vi.fn(),
}));
vi.hoisted(() => { process.env.TOKEN_ENCRYPTION_KEY = 'c'.repeat(64); });
vi.mock('@/lib/supabase/service', () => ({ createServiceClient: () => mocks.service }));
vi.mock('../factory', () => ({ getPaymentGatewayByName: mocks.gateway }));
vi.mock('../titan-dva/refund-service', () => ({
  dispatchTitanDvaRefund: mocks.dispatch, recoverTitanDvaRefund: mocks.recover,
}));
vi.mock('@/lib/payouts/rebuild', () => ({ rebuildStoppedPayouts: mocks.rebuild }));
vi.mock('@/lib/payouts/refund-emails', () => ({ onRefundAccepted: mocks.accepted }));

import { dispatchApprovedRefund, finishUnfinishedRefund, processRefund, settleCutOffApprovedRefund } from '../refund-handler';

const ledgerId = '00000000-0000-4000-8000-000000000001';
const refundId = '00000000-0000-4000-8000-000000000002';
const transferId = '00000000-0000-4000-8000-000000000003';
const requestId = '00000000-0000-4000-8000-000000000004';
const businessId = '00000000-0000-4000-8000-000000000005';
const paymentId = '00000000-0000-4000-8000-000000000006';
const owner = '00000000-0000-4000-8000-000000000007';
const payment = { id: paymentId, amount: 500, currency: 'NGN', refund_amount: 0, status: 'success', business_id: businessId,
  gateway: 'paystack', gateway_reference: 'dva_synthetic', metadata: { dva: true, dva_transfer_id: transferId, payment_origin: 'platform' }, tax_allocation: null };
const row = { id: refundId, payment_id: paymentId, business_id: businessId, status: 'pending', gateway: 'paystack', approved_at: '2026-12-19T00:00:00Z', dispatched_at: null };

function chain(data: unknown, error: unknown = null) {
  const q = { select: vi.fn(), eq: vi.fn(), single: vi.fn().mockResolvedValue({ data, error }) };
  q.select.mockReturnValue(q); q.eq.mockReturnValue(q);
  return q;
}

function setup(options: { payment?: Record<string, unknown>; row?: Record<string, unknown>; durableState?: string; ledgerState?: string; lookup?: unknown; reservation?: unknown } = {}) {
  const sourcePayment = options.payment ?? payment;
  const refundRow = { ...row, ...(options.row ?? {}) };
  const supabase = { from: vi.fn(() => chain(sourcePayment)) } as unknown as SupabaseClient;
  const lookup = options.lookup ?? { status: 'found', ledger_id: ledgerId, state: options.ledgerState ?? 'reserved', refund_id: refundId };
  const reservation = options.reservation ?? { status: 'reserved', ledger_id: ledgerId, refund_id: refundId };
  mocks.service.from.mockImplementation((table: string) => {
    if (table === 'payments') return chain(sourcePayment);
    if (table === 'outside_refund_events') { // chargeback pickup F17: no open provider event
      const q = { select: vi.fn(), eq: vi.fn(), in: vi.fn(), limit: vi.fn().mockResolvedValue({ data: [], error: null }) };
      q.select.mockReturnValue(q); q.eq.mockReturnValue(q); q.in.mockReturnValue(q);
      return q;
    }
    if (table === 'refunds') {
      const q = chain(refundRow);
      q.select.mockImplementation((fields: string) => fields === 'status' ? chain({ status: options.durableState ?? 'success' }) : q);
      return q;
    }
    throw new Error('unexpected table');
  });
  mocks.service.rpc.mockImplementation(async name => {
    if (name === 'svc_dva_reserve_owner_refund') return { data: reservation, error: null };
    if (name === 'svc_dva_lookup_standard_refund') return { data: lookup, error: null };
    throw new Error('generic money RPC forbidden');
  });
  return { supabase, go: (extra: Partial<Parameters<typeof processRefund>[0]> = {}) => processRefund({
    supabase, paymentId, businessId, initiatedBy: owner, initiatedByRole: 'business', amount: 20,
    reason: 'Requested refund', dvaRequestId: requestId, ...extra,
  }) };
}

beforeEach(() => {
  vi.clearAllMocks();
  mocks.dispatch.mockResolvedValue({ status: 'returned' });
  mocks.recover.mockResolvedValue({ status: 'returned' });
});

describe('merchant sale DVA refunds enter exact receipt authority', () => {
  it('reserves with minor units and a stable request ID, then sends through DVA only', async () => {
    const f = setup();
    expect(await f.go()).toMatchObject({ state: 'success', refundId, success: true, isDirectSplit: false });
    expect(mocks.service.rpc).toHaveBeenCalledExactlyOnceWith('svc_dva_reserve_owner_refund', {
      p_transfer_id: transferId, p_business_id: businessId, p_request_id: requestId,
      p_amount_kobo: 2000, p_owner_id: owner, p_reason: 'Requested refund', p_tax_selection: null,
    });
    expect(mocks.dispatch).toHaveBeenCalledExactlyOnceWith(mocks.service, ledgerId);
    expect(mocks.recover).not.toHaveBeenCalled();
    expect(mocks.gateway).not.toHaveBeenCalled();
    expect(mocks.rebuild).toHaveBeenCalledWith(mocks.service, { refundId });
    expect(mocks.accepted).toHaveBeenCalledWith(mocks.service, refundId);
  });
  it('preserves the exact tax selection with the stable DVA request ID', async () => {
    const f = setup({ payment: { ...payment, tax_allocation: { version: 1 } } });
    const selection = { mode: 'lines' as const, lines: [{ id: 'line', grossAmount: 2000 }] };
    expect(await f.go({ taxSelection: selection, requestId, dvaRequestId: ledgerId })).toMatchObject({ state: 'success' });
    expect(mocks.service.rpc).toHaveBeenCalledWith('svc_dva_reserve_owner_refund', expect.objectContaining({
      p_tax_selection: selection, p_request_id: ledgerId,
    }));
  });
  it.each([
    { dvaRequestId: undefined }, { businessId: 'another-business' }, { initiatedByRole: 'admin' as const },
    { amount: 1.001 }, { amount: 0 }, { dvaRequestId: 'invalid' },
  ])('refuses invalid or non-owner requests before any reservation', async extra => {
    const f = setup();
    expect(await f.go(extra)).toMatchObject({ success: false, state: 'failed' });
    expect(mocks.service.rpc).not.toHaveBeenCalled();
    expect(mocks.dispatch).not.toHaveBeenCalled();
    expect(mocks.gateway).not.toHaveBeenCalled();
  });
  it('refuses a DVA marker without an exact source transfer or platform custody', async () => {
    for (const metadata of [{ dva: true, payment_origin: 'platform' }, { ...payment.metadata, payment_origin: 'byo' }]) {
      const f = setup({ payment: { ...payment, metadata } });
      expect(await f.go()).toMatchObject({ state: 'failed' });
      expect(mocks.service.rpc).not.toHaveBeenCalled();
      expect(mocks.dispatch).not.toHaveBeenCalled();
    }
  });
  it('preserves awaiting approval and does not infer terminal success from tentative result', async () => {
    let f = setup({ durableState: 'awaiting_approval' });
    mocks.dispatch.mockResolvedValueOnce({ status: 'awaiting_approval' });
    expect(await f.go()).toMatchObject({ success: true, state: 'awaiting_approval', refundId });
    expect(mocks.accepted).not.toHaveBeenCalled();
    f = setup({ durableState: 'provider_ambiguous' });
    expect(await f.go()).toMatchObject({ success: false, state: 'provider_ambiguous' });
  });
  it('retries existing uncertain work read-only, never a generic replay', async () => {
    const f = setup({ reservation: { status: 'provider_unclear', ledger_id: ledgerId, refund_id: refundId }, durableState: 'provider_pending' });
    expect(await f.go()).toMatchObject({ success: false, state: 'provider_pending' });
    expect(mocks.recover).toHaveBeenCalledExactlyOnceWith(mocks.service, ledgerId);
    expect(mocks.dispatch).not.toHaveBeenCalled();
    expect(mocks.gateway).not.toHaveBeenCalled();
  });
});

describe('existing standard DVA refund paths', () => {
  it('approved unsent work uses scoped ledger lookup and dedicated dispatch', async () => {
    setup();
    expect(await dispatchApprovedRefund(refundId)).toMatchObject({ success: true, state: 'success' });
    expect(mocks.service.rpc).toHaveBeenCalledExactlyOnceWith('svc_dva_lookup_standard_refund', { p_refund_id: refundId });
    expect(mocks.dispatch).toHaveBeenCalledExactlyOnceWith(mocks.service, ledgerId);
    expect(mocks.gateway).not.toHaveBeenCalled();
  });
  it('hourly finish polls existing DVA work even when generic provider id is missing', async () => {
    setup({ row: { status: 'provider_ambiguous', dispatched_at: '2026-12-19T01:00:00Z', provider_refund_id: null }, ledgerState: 'provider_unclear' });
    expect(await finishUnfinishedRefund(refundId)).toMatchObject({ success: true, state: 'success' });
    expect(mocks.recover).toHaveBeenCalledExactlyOnceWith(mocks.service, ledgerId);
    expect(mocks.dispatch).not.toHaveBeenCalled();
    expect(mocks.gateway).not.toHaveBeenCalled();
  });
  it('cutoff approved Paystack DVA work is read-only recovery rather than generic Tier-2 mutation', async () => {
    setup({ row: { dispatched_at: '2026-12-19T01:00:00Z' }, ledgerState: 'provider_unclear', durableState: 'provider_ambiguous' });
    expect(await settleCutOffApprovedRefund(refundId)).toMatchObject({ success: false, state: 'provider_ambiguous' });
    expect(mocks.recover).toHaveBeenCalledExactlyOnceWith(mocks.service, ledgerId);
    expect(mocks.dispatch).not.toHaveBeenCalled();
    expect(mocks.gateway).not.toHaveBeenCalled();
  });
  it.each([{ status: 'none' }, { status: 'found', ledger_id: ledgerId, refund_id: 'other', state: 'returning' }])(
    'missing or mismatched ledger leaves the durable state without touching a provider', async lookup => {
    setup({ lookup, row: { status: 'provider_pending' }, durableState: 'provider_pending' });
    expect(await finishUnfinishedRefund(refundId)).toMatchObject({ success: false, state: 'provider_pending' });
    expect(mocks.dispatch).not.toHaveBeenCalled();
    expect(mocks.recover).not.toHaveBeenCalled();
    expect(mocks.gateway).not.toHaveBeenCalled();
  });
});
