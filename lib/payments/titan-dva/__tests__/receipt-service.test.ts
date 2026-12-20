import { describe, expect, it, vi } from 'vitest';
import { captureAuthenticatedTitanDvaCharge } from '../receipt-service';

const token = '07598850-fa41-4e8a-a061-185af49eeedd';
const transferId = 'f957059a-3ed5-4de9-85ed-c156f8f6a677';
const evidence = {
  transactionId: '123456', reference: 'synthetic-dva', amountKobo: 10000,
  feeKobo: 100, accountNumber: '1230000001', customerCode: 'CUS_synthetic', domain: 'test' as const,
};
const eventId = 'paystack-dva-charge-test-1001-123456';
const payload = { event: 'charge.success', data: {
  id: 123456, reference: evidence.reference, status: 'success', currency: 'NGN', domain: 'test',
  channel: 'dedicated_nuban', amount: evidence.amountKobo, fees: evidence.feeKobo,
  customer: { customer_code: evidence.customerCode }, authorization: { receiver_bank_account_number: evidence.accountNumber },
} };
const claim = { data: { claimed: true, claim_token: token }, error: null };
const verified = { ...evidence, paidAt: '2026-12-19T12:00:00Z' };

function fixture() {
  const rpc = vi.fn();
  const verifyCharge = vi.fn().mockResolvedValue(verified);
  const provider = { domain: 'test' as const, integrationId: 1001, verifyCharge };
  return { rpc, verifyCharge, capture: (ordinary = false) => captureAuthenticatedTitanDvaCharge({ rpc }, provider, payload, ordinary) };
}

describe('Titan DVA receipt orchestration', () => {
  it('preserves ordinary reference precedence before provider or claim calls', async () => {
    const { capture, rpc, verifyCharge } = fixture();
    expect(await capture(true)).toEqual({ status: 'ordinary' });
    expect(rpc).not.toHaveBeenCalled(); expect(verifyCharge).not.toHaveBeenCalled();
  });
  it('keeps the exact claim open following independent verification and durable receipt', async () => {
    const { capture, rpc, verifyCharge } = fixture();
    rpc.mockResolvedValueOnce(claim).mockResolvedValueOnce({ data: { status: 'recorded', transfer_id: transferId, state: 'received' }, error: null });
    expect(await capture()).toEqual({ status: 'receipt', eventId, claimToken: token, transferId, state: 'received' });
    expect(verifyCharge).toHaveBeenCalledExactlyOnceWith(evidence);
    expect(rpc.mock.calls).toEqual([
      ['claim_webhook_event', { p_event_id: eventId, p_gateway: 'paystack', p_event_type: 'charge.success' }],
      ['svc_dva_record_verified_transfer', { p_event_id: eventId, p_claim_token: token,
        p_provider_domain: 'test', p_provider_integration_id: 1001, p_transaction_id: '123456',
        p_reference: evidence.reference, p_customer_code: evidence.customerCode, p_receiver_number: evidence.accountNumber,
        p_amount_kobo: 10000, p_fee_kobo: 100, p_paid_at: verified.paidAt }],
    ]);
  });
  it('leaves a retried internal-review receipt and token for the review worker', async () => {
    const { capture, rpc } = fixture();
    rpc.mockResolvedValueOnce(claim).mockResolvedValueOnce({ data: { status: 'already_recorded', transfer_id: transferId, state: 'internal_review' }, error: null });
    expect(await capture()).toMatchObject({ status: 'receipt', state: 'internal_review', transferId, claimToken: token });
    expect(rpc).toHaveBeenCalledTimes(2);
  });
  it.each(['already_completed', 'active_processing', 'not_found'])('handles unavailable claim %s without verifying provider', async reason => {
    const { capture, rpc, verifyCharge } = fixture();
    rpc.mockResolvedValueOnce({ data: { claimed: false, reason }, error: null });
    expect(await capture()).toEqual({ status: reason === 'already_completed' ? 'complete' : 'retry' });
    expect(verifyCharge).not.toHaveBeenCalled();
  });
  it('fails only its own claim when provider verification fails and discards provider error text', async () => {
    const { capture, rpc, verifyCharge } = fixture();
    rpc.mockResolvedValueOnce(claim).mockResolvedValueOnce({ data: true, error: null });
    verifyCharge.mockRejectedValueOnce(new Error('secret-like-response'));
    expect(await capture()).toEqual({ status: 'retry' });
    expect(rpc).toHaveBeenLastCalledWith('fail_webhook_event', { p_event_id: eventId, p_claim_token: token, p_error: 'dva_receipt_retry' });
    expect(JSON.stringify(rpc.mock.calls)).not.toContain('secret-like-response');
  });
  it('preserves ordinary processing if the exact reference is concurrently discovered by the database', async () => {
    const { capture, rpc } = fixture();
    rpc.mockResolvedValueOnce(claim).mockResolvedValueOnce({ data: { status: 'ordinary_reference' }, error: null }).mockResolvedValueOnce({ data: true, error: null });
    expect(await capture()).toEqual({ status: 'ordinary' });
    expect(rpc).toHaveBeenLastCalledWith('fail_webhook_event', { p_event_id: eventId, p_claim_token: token, p_error: 'ordinary_reference' });
  });
  it('does not complete a claim on conflicting receipt evidence', async () => {
    const { capture, rpc } = fixture();
    rpc.mockResolvedValueOnce(claim).mockResolvedValueOnce({ data: { status: 'conflicting_evidence' }, error: null }).mockResolvedValueOnce({ data: true, error: null });
    expect(await capture()).toEqual({ status: 'retry' });
    expect(rpc.mock.calls.map(([name]) => name)).toEqual(['claim_webhook_event','svc_dva_record_verified_transfer','fail_webhook_event']);
  });
});
