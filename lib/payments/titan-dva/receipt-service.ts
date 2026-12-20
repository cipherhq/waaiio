/**
 * Inert Stage 1 receipt orchestration. The existing webhook must authenticate
 * the signing integration and check ordinary payment precedence before calling.
 * A committed receipt does not mean a payment was applied or finalized.
 */
import type { TitanDvaRpcClient } from './account-service';
import type { TitanDvaPaystack } from './paystack';
import { inspectTitanDvaCharge } from './webhook-event';

export type TitanDvaReceiptState = 'received' | 'internal_review' | 'applied' | 'late' | 'held_unmatched' | 'held_mismatch' | 'held_order_type' | 'review';
const RECEIPT_STATES = new Set<TitanDvaReceiptState>(['received','internal_review','applied','late','held_unmatched','held_mismatch','held_order_type','review']);

type ReceiptProvider = Pick<TitanDvaPaystack, 'domain' | 'integrationId' | 'verifyCharge'>;
export type TitanDvaReceiptResult =
  | { status: 'ordinary' | 'complete' | 'retry' | 'invalid_evidence' }
  | { status: 'review'; reason: string }
  | { status: 'receipt'; eventId: string; claimToken: string; transferId: string; state: TitanDvaReceiptState };

function record(value: unknown): Record<string, unknown> | undefined {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
    ? value as Record<string, unknown> : undefined;
}

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/**
 * Provider verification is independently fetched using the exact signing account.
 * The M362 token is passed into M658 and remains outstanding for the later apply
 * worker. It must never be marked complete on receipt alone.
 */
export async function captureAuthenticatedTitanDvaCharge(
  db: TitanDvaRpcClient,
  provider: ReceiptProvider,
  payload: unknown,
  ordinaryReferenceExists: boolean,
): Promise<TitanDvaReceiptResult> {
  const inspected = inspectTitanDvaCharge(payload, provider, ordinaryReferenceExists);
  if (inspected.kind === 'ordinary') return { status: 'ordinary' };
  if (inspected.kind === 'review') return { status: 'review', reason: inspected.reason };
  if (inspected.kind !== 'charge') return { status: 'invalid_evidence' };

  const { facts } = inspected;
  const eventId = `paystack-dva-charge-${provider.domain}-${provider.integrationId}-${facts.transactionId}`;
  let token: string | undefined;
  try {
    const claim = await db.rpc('claim_webhook_event', {
      p_event_id: eventId, p_gateway: 'paystack', p_event_type: 'charge.success',
    });
    if (claim.error) return { status: 'retry' };
    const claimed = record(claim.data);
    if (claimed?.claimed === false && claimed.reason === 'already_completed') return { status: 'complete' };
    if (claimed?.claimed !== true || typeof claimed.claim_token !== 'string' || !UUID.test(claimed.claim_token)) {
      return { status: 'retry' };
    }
    token = claimed.claim_token;
    const verified = await provider.verifyCharge(facts);
    const result = await db.rpc('svc_dva_record_verified_transfer', {
      p_event_id: eventId,
      p_claim_token: token,
      p_provider_domain: provider.domain,
      p_provider_integration_id: provider.integrationId,
      p_transaction_id: verified.transactionId,
      p_reference: verified.reference,
      p_customer_code: verified.customerCode,
      p_receiver_number: verified.accountNumber,
      p_amount_kobo: verified.amountKobo,
      p_fee_kobo: verified.feeKobo,
      p_paid_at: verified.paidAt,
    });
    if (result.error) throw new Error('receipt_rpc_failed');
    const receipt = record(result.data);
    if (receipt?.status === 'ordinary_reference') {
      await db.rpc('fail_webhook_event', { p_event_id: eventId, p_claim_token: token, p_error: 'ordinary_reference' });
      return { status: 'ordinary' };
    }
    if ((receipt?.status === 'recorded' || receipt?.status === 'already_recorded') &&
        typeof receipt.transfer_id === 'string' && UUID.test(receipt.transfer_id) &&
        RECEIPT_STATES.has(receipt.state as TitanDvaReceiptState)) {
      return { status: 'receipt', eventId, claimToken: token, transferId: receipt.transfer_id, state: receipt.state as TitanDvaReceiptState };
    }
    throw new Error('receipt_not_admitted');
  } catch {
    if (token) {
      // Never retain provider response bodies, account numbers or exception text.
      try {
        await db.rpc('fail_webhook_event', { p_event_id: eventId, p_claim_token: token, p_error: 'dva_receipt_retry' });
      } catch {
        // The M362 stale-claim fence permits recovery even when releasing fails.
      }
    }
    return { status: 'retry' };
  }
}
