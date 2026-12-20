import { describe, expect, it, vi } from 'vitest';
import type { SupabaseClient } from '@supabase/supabase-js';
import {
  dispatchTitanDvaRefund,
  recoverTitanDvaRefund,
  recoverTitanDvaRefunds,
  type TitanDvaRefundRuntime,
} from '../refund-service';
import type {
  RefundDispatchResult, RefundVerificationResult, RefundListingResult,
  TitanDvaRefundAttempt, TitanDvaRefundRecord, TitanDvaRefundSource,
} from '../refund-provider';

const ledger = '00000000-0000-4000-8000-000000000001';
const token = '00000000-0000-4000-8000-000000000002';
const transfer = '00000000-0000-4000-8000-000000000003';
const request = '00000000-0000-4000-8000-000000000004';
const key = [transfer, request, '1'].join(':');
const refundId = '501';
const domain = 'test' as const;
const integrationId = 1234;
const scope = { p_domain: domain, p_integration_id: integrationId };
const source: TitanDvaRefundSource = {
  domain, integrationId, transactionId: '333', reference: 'provider-ref-333', accountNumber: '1234567890',
  customerCode: 'CUS_fixture', amountKobo: 100000, feeKobo: 1000,
};
const attempt: TitanDvaRefundAttempt = { amountKobo: 20000, ledgerKey: key };
const sentAt = new Date(Date.now() - 60000).toISOString();
const createdAt = new Date(Date.parse(sentAt) + 1000).toISOString();
const refund: TitanDvaRefundRecord = {
  refundId, transactionId: source.transactionId, amountKobo: attempt.amountKobo, status: 'processed',
  createdAt, refundedAt: createdAt, merchantNote: key, merchantNotePresent: true,
};
const claim = { status: 'claimed', lease_token: token, ledger_key: key, amount_kobo: attempt.amountKobo, source };
const recovery = {
  status: 'ready', state: 'provider_unclear', ledger_key: key, amount_kobo: attempt.amountKobo,
  attempted_at: sentAt, source, provider_refund_id: null, provider_refund_hint: null, adopted_refund_ids: [],
};
const observe = {
  p_ledger_id: ledger, ...scope, p_refund_id: refundId, p_transaction_id: '333', p_reference: source.reference,
  p_amount_kobo: attempt.amountKobo, p_status: 'processed', p_ledger_note: key,
};
const ok = (data: unknown) => ({ data, error: null });
const err = () => ({ data: null, error: { message: 'private details never exposed' } });

function fixture(responses: Record<string, unknown | (() => unknown)> = {}) {
  const defaults: Record<string, unknown> = {
    svc_dva_claim_refund_dispatch: ok(claim), svc_dva_validate_refund_dispatch: ok(true),
    svc_dva_record_refund_dispatch: ok(true), svc_dva_observe_refund: ok({ status: 'verified_processed' }),
    svc_dva_finalize_verified_refund: ok({ status: 'returned' }), svc_dva_expire_refund_lease: ok(false),
    svc_dva_read_refund_work: ok(recovery), svc_dva_record_refund_lookup: ok(true), svc_dva_list_refund_recovery: ok([{ ledger_id: ledger }]),
  };
  const dbRpc = vi.fn(async (name: string, _args: unknown) => {
    const result = name in responses ? responses[name] : defaults[name];
    if (result === undefined) throw new Error('Unexpected RPC');
    return typeof result === 'function' ? result() : result;
  });
  const dispatchOnce = vi.fn(async (_source: TitanDvaRefundSource, _attempt: TitanDvaRefundAttempt, authorize: () => Promise<boolean>): Promise<RefundDispatchResult> =>
    await authorize() ? { status: 'submitted', refundId } : { status: 'blocked', reason: 'lease_denied' });
  const verifyRefund = vi.fn(async (_source: TitanDvaRefundSource, _expectation: TitanDvaRefundAttempt & { refundId: string }): Promise<RefundVerificationResult> => ({ status: 'verified', refund }));
  const listRefunds = vi.fn(async (_source: TitanDvaRefundSource, _window: { from: string; to: string }): Promise<RefundListingResult> => ({ status: 'complete', refunds: [refund] }));
  const runtime: TitanDvaRefundRuntime = { domain, integrationId, provider: { dispatchOnce, verifyRefund, listRefunds } };
  return { db: { rpc: dbRpc } as unknown as SupabaseClient, dbRpc, dispatchOnce, verifyRefund, listRefunds, runtime };
}

function rpcNames(f: ReturnType<typeof fixture>) {
  return f.dbRpc.mock.calls.map(([name]) => name);
}

describe('DVA refund initial attempt', () => {
  it('claims, revalidates the exact lease, stores the hint, verifies independently and finalizes durable success', async () => {
    const f = fixture();
    expect(await dispatchTitanDvaRefund(f.db, ledger, f.runtime)).toEqual({ status: 'returned' });
    expect(f.dispatchOnce).toHaveBeenCalledTimes(1);
    expect(f.verifyRefund).toHaveBeenCalledWith(source, { ...attempt, refundId });
    expect(f.listRefunds).not.toHaveBeenCalled();
    expect(f.dbRpc.mock.calls).toEqual([
      ['svc_dva_claim_refund_dispatch', { p_ledger_id: ledger, ...scope }],
      ['svc_dva_validate_refund_dispatch', { p_ledger_id: ledger, p_token: token, ...scope }],
      ['svc_dva_record_refund_dispatch', { p_ledger_id: ledger, p_token: token, p_refund_hint: refundId }],
      ['svc_dva_observe_refund', observe],
      ['svc_dva_finalize_verified_refund', { p_ledger_id: ledger }],
    ]);
    expect(f.dbRpc.mock.invocationCallOrder[2]).toBeLessThan(f.verifyRefund.mock.invocationCallOrder[0]);
    expect(f.verifyRefund.mock.invocationCallOrder[0]).toBeLessThan(f.dbRpc.mock.invocationCallOrder[3]);
  });

  it.each(['missing', 'unavailable', 'not_claimable', 'awaiting_approval'] as const)('preserves durable %s without provider activity', async status => {
    const f = fixture({ svc_dva_claim_refund_dispatch: ok({ status }) });
    expect(await dispatchTitanDvaRefund(f.db, ledger, f.runtime)).toEqual({ status });
    expect(f.dispatchOnce).not.toHaveBeenCalled();
    expect(f.verifyRefund).not.toHaveBeenCalled();
    expect(rpcNames(f)).toEqual(['svc_dva_claim_refund_dispatch']);
  });

  it('does not dispatch if the claim response was lost', async () => {
    const f = fixture({ svc_dva_claim_refund_dispatch: err() });
    expect(await dispatchTitanDvaRefund(f.db, ledger, f.runtime)).toEqual({ status: 'provider_unclear' });
    expect(f.dispatchOnce).not.toHaveBeenCalled();
  });

  it('records null hint when scope or lease evidence no longer permits dispatch', async () => {
    const malformed = fixture({ svc_dva_claim_refund_dispatch: ok({ ...claim, source: { ...source, integrationId: 999 } }) });
    expect(await dispatchTitanDvaRefund(malformed.db, ledger, malformed.runtime)).toEqual({ status: 'provider_unclear' });
    expect(malformed.dispatchOnce).not.toHaveBeenCalled();
    expect(malformed.dbRpc).toHaveBeenLastCalledWith('svc_dva_record_refund_dispatch', { p_ledger_id: ledger, p_token: token, p_refund_hint: null });
    const expired = fixture({ svc_dva_validate_refund_dispatch: ok(false) });
    expect(await dispatchTitanDvaRefund(expired.db, ledger, expired.runtime)).toEqual({ status: 'provider_unclear' });
    expect(expired.dbRpc).toHaveBeenLastCalledWith('svc_dva_record_refund_dispatch', { p_ledger_id: ledger, p_token: token, p_refund_hint: null });
    expect(expired.verifyRefund).not.toHaveBeenCalled();
  });

  it('an uncertain POST outcome is durable ambiguity and never resends', async () => {
    const f = fixture();
    f.dispatchOnce.mockImplementationOnce(async (_s, _a, authorize) => {
      await authorize();
      return { status: 'provider_unclear' };
    });
    expect(await dispatchTitanDvaRefund(f.db, ledger, f.runtime)).toEqual({ status: 'provider_unclear' });
    expect(f.dispatchOnce).toHaveBeenCalledTimes(1);
    expect(f.dbRpc).toHaveBeenLastCalledWith('svc_dva_record_refund_dispatch', { p_ledger_id: ledger, p_token: token, p_refund_hint: null });
    expect(f.verifyRefund).not.toHaveBeenCalled();
  });

  it('a thrown provider call is recorded as uncertain, without exposing the error', async () => {
    const f = fixture();
    f.dispatchOnce.mockRejectedValueOnce(new Error('sensitive provider response'));
    expect(await dispatchTitanDvaRefund(f.db, ledger, f.runtime)).toEqual({ status: 'provider_unclear' });
    expect(f.dbRpc).toHaveBeenLastCalledWith('svc_dva_record_refund_dispatch', { p_ledger_id: ledger, p_token: token, p_refund_hint: null });
  });

  it.each([err(), ok(false)])('does not read or finalize when the write of the provider hint is unconfirmed', async response => {
    const f = fixture({ svc_dva_record_refund_dispatch: response });
    expect(await dispatchTitanDvaRefund(f.db, ledger, f.runtime)).toEqual({ status: 'provider_unclear' });
    expect(f.dispatchOnce).toHaveBeenCalledTimes(1);
    expect(f.verifyRefund).not.toHaveBeenCalled();
    expect(rpcNames(f)).not.toContain('svc_dva_finalize_verified_refund');
  });

  it('POST hint is not independent terminal evidence', async () => {
    const f = fixture();
    f.verifyRefund.mockResolvedValueOnce({ status: 'verification_failed' });
    expect(await dispatchTitanDvaRefund(f.db, ledger, f.runtime)).toEqual({ status: 'provider_unclear' });
    expect(rpcNames(f)).not.toContain('svc_dva_observe_refund');
    expect(rpcNames(f)).not.toContain('svc_dva_finalize_verified_refund');
  });

  it.each([
    ['pending', 'returning', 'returning'],
    ['processing', 'returning', 'returning'],
    ['needs-attention', 'review', 'review'],
    ['failed', 'refund_failed', 'refund_failed'],
  ] as const)('records exact non-success observation %s as %s', async (providerStatus, observed, status) => {
    const f = fixture({ svc_dva_observe_refund: ok({ status: observed }) });
    f.verifyRefund.mockResolvedValueOnce({ status: 'verified', refund: { ...refund, status: providerStatus, refundedAt: null } });
    expect(await dispatchTitanDvaRefund(f.db, ledger, f.runtime)).toEqual({ status });
    expect(f.dbRpc).toHaveBeenLastCalledWith('svc_dva_observe_refund', { ...observe, p_status: providerStatus });
    expect(rpcNames(f)).not.toContain('svc_dva_finalize_verified_refund');
  });

  it.each([err(), ok({ status: 'evidence_mismatch' }), ok({ status: 'provider_id_already_adopted' })])('cannot finalize an uncommitted or duplicate observation', async response => {
    const f = fixture({ svc_dva_observe_refund: response });
    expect(await dispatchTitanDvaRefund(f.db, ledger, f.runtime)).toEqual({ status: 'provider_unclear' });
    expect(rpcNames(f)).not.toContain('svc_dva_finalize_verified_refund');
  });

  it('a verified processed refund with failed accounting is still pending accounting', async () => {
    const f = fixture({ svc_dva_finalize_verified_refund: ok({ status: 'accounting_pending' }) });
    expect(await dispatchTitanDvaRefund(f.db, ledger, f.runtime)).toEqual({ status: 'accounting_pending' });
  });
});

describe('DVA refund recovery only reads provider and advances durable observations', () => {
  it('expires the stale lease, reads the exact existing hint and never invokes dispatch', async () => {
    const f = fixture({ svc_dva_expire_refund_lease: ok(true), svc_dva_read_refund_work: ok({ ...recovery, provider_refund_hint: refundId }) });
    expect(await recoverTitanDvaRefund(f.db, ledger, f.runtime)).toEqual({ status: 'returned' });
    expect(f.dbRpc.mock.calls.slice(0, 2)).toEqual([
      ['svc_dva_expire_refund_lease', { p_ledger_id: ledger, ...scope }],
      ['svc_dva_read_refund_work', { p_ledger_id: ledger, ...scope }],
    ]);
    expect(f.dispatchOnce).not.toHaveBeenCalled();
    expect(f.listRefunds).not.toHaveBeenCalled();
    expect(f.verifyRefund).toHaveBeenCalledWith(source, { ...attempt, refundId });
  });

  it('active leases and reserved rows are not recovered as dispatch work', async () => {
    for (const status of ['processing', 'reserved', 'returned', 'declined', 'refund_failed'] as const) {
      const f = fixture({ svc_dva_read_refund_work: ok({ status }) });
      expect(await recoverTitanDvaRefund(f.db, ledger, f.runtime)).toEqual({ status });
      expect(f.dispatchOnce).not.toHaveBeenCalled();
      expect(f.verifyRefund).not.toHaveBeenCalled();
      expect(f.listRefunds).not.toHaveBeenCalled();
    }
  });

  it('already durably processed refunds retry accounting without provider calls', async () => {
    const f = fixture({ svc_dva_read_refund_work: ok({ ...recovery, state: 'verified_processed', provider_refund_id: refundId }) });
    expect(await recoverTitanDvaRefund(f.db, ledger, f.runtime)).toEqual({ status: 'returned' });
    expect(f.verifyRefund).not.toHaveBeenCalled();
    expect(f.listRefunds).not.toHaveBeenCalled();
    expect(f.dispatchOnce).not.toHaveBeenCalled();
  });

  it('adopts only a complete exact-note list candidate confirmed independently by GET', async () => {
    const f = fixture();
    expect(await recoverTitanDvaRefund(f.db, ledger, f.runtime)).toEqual({ status: 'returned' });
    expect(f.listRefunds).toHaveBeenCalledWith(source, {
      from: new Date(Date.parse(sentAt) - 5 * 60000).toISOString(), to: expect.any(String),
    });
    expect(f.verifyRefund).toHaveBeenCalledWith(source, { ...attempt, refundId });
    expect(f.dbRpc).toHaveBeenCalledWith('svc_dva_observe_refund', observe);
    expect(f.dispatchOnce).not.toHaveBeenCalled();
  });

  it.each([
    { status: 'lookup_failed' as const },
    { status: 'complete' as const, refunds: [] },
    { status: 'complete' as const, refunds: [{ ...refund, merchantNote: null, merchantNotePresent: false }] },
    { status: 'complete' as const, refunds: [refund, { ...refund, refundId: '502' }] },
  ])('no empty, incomplete, note-less or ambiguous listing can cause observation or retry', async listing => {
    const f = fixture();
    f.listRefunds.mockResolvedValueOnce(listing);
    expect(await recoverTitanDvaRefund(f.db, ledger, f.runtime)).toEqual({ status: 'provider_unclear' });
    expect(f.dispatchOnce).not.toHaveBeenCalled();
    expect(f.verifyRefund).not.toHaveBeenCalled();
    expect(rpcNames(f)).not.toContain('svc_dva_observe_refund');
    expect(f.dbRpc).toHaveBeenLastCalledWith('svc_dva_record_refund_lookup', { p_ledger_id: ledger, ...scope });
  });

  it('never adopts a refund ID already linked to another ledger', async () => {
    const f = fixture({ svc_dva_read_refund_work: ok({ ...recovery, adopted_refund_ids: [refundId] }) });
    expect(await recoverTitanDvaRefund(f.db, ledger, f.runtime)).toEqual({ status: 'provider_unclear' });
    expect(f.verifyRefund).not.toHaveBeenCalled();
    expect(f.dispatchOnce).not.toHaveBeenCalled();
  });

  it('rechecks the candidate exact readback and never substitutes a ledger note', async () => {
    const f = fixture();
    f.verifyRefund.mockResolvedValueOnce({ status: 'verified', refund: { ...refund, merchantNote: null, merchantNotePresent: false } });
    expect(await recoverTitanDvaRefund(f.db, ledger, f.runtime)).toEqual({ status: 'provider_unclear' });
    expect(rpcNames(f)).not.toContain('svc_dva_observe_refund');
    expect(f.dispatchOnce).not.toHaveBeenCalled();
  });

  it('bounded recovery list is exact-account, deduplicated and uses the read-only path', async () => {
    const f = fixture({ svc_dva_list_refund_recovery: ok([{ ledger_id: ledger }, { ledger_id: ledger }]) });
    expect(await recoverTitanDvaRefunds(f.db, f.runtime)).toEqual({ status: 'completed', checked: 1, returned: 1 });
    expect(f.dbRpc.mock.calls[0]).toEqual(['svc_dva_list_refund_recovery', { ...scope, p_limit: 10 }]);
    expect(f.dispatchOnce).not.toHaveBeenCalled();
  });

  it('no staging configuration means no database/provider call', async () => {
    const f = fixture();
    expect(await dispatchTitanDvaRefund(f.db, ledger, null)).toEqual({ status: 'unavailable' });
    expect(await recoverTitanDvaRefund(f.db, ledger, null)).toEqual({ status: 'unavailable' });
    expect(await recoverTitanDvaRefunds(f.db, null)).toEqual({ status: 'unavailable' });
    expect(f.dbRpc).not.toHaveBeenCalled();
  });
});
