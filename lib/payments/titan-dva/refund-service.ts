import type { SupabaseClient } from '@supabase/supabase-js';
import { titanDvaStagingConfig } from './config';
import {
  findTitanDvaRefundCandidate,
  TitanDvaRefundProvider,
  type TitanDvaRefundAttempt,
  type TitanDvaRefundRecord,
  type TitanDvaRefundSource,
} from './refund-provider';

export type TitanDvaRefundServiceResult = {
  status: 'unavailable' | 'missing' | 'awaiting_approval' | 'not_claimable' | 'reserved'
    | 'processing' | 'provider_unclear' | 'returning' | 'review' | 'accounting_pending'
    | 'returned' | 'refund_failed' | 'declined';
};

export interface TitanDvaRefundRuntime {
  domain: 'test' | 'live';
  integrationId: number;
  provider: Pick<TitanDvaRefundProvider, 'dispatchOnce' | 'verifyRefund' | 'listRefunds'>;
}

const UUID = '[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}';
const UUID_PATTERN = new RegExp('^' + UUID + '$');
const LEDGER_KEY = new RegExp('^' + UUID + ':' + UUID + ':[1-9][0-9]{0,9}$');
const PROVIDER_REFUND_ID = /^[1-9][0-9]{0,15}$/;
const TRANSACTION_ID = /^[1-9][0-9]{0,18}$/;
const MAX_RECOVERY_BATCH = 10;
const EARLY_WINDOW_MS = 5 * 60 * 1000;

type JsonObject = Record<string, unknown>;
type ScopedAttempt = { source: TitanDvaRefundSource; attempt: TitanDvaRefundAttempt };

function stagingRuntime(): TitanDvaRefundRuntime | null {
  try {
    const config = titanDvaStagingConfig();
    if (!config || config.provider.domain !== 'test') return null;
    return {
      domain: config.provider.domain,
      integrationId: config.provider.integrationId,
      provider: new TitanDvaRefundProvider(config.provider),
    };
  } catch {
    return null;
  }
}

function object(value: unknown): JsonObject | null {
  return value !== null && typeof value === 'object' && !Array.isArray(value) ? value as JsonObject : null;
}

function isUuid(value: unknown): value is string {
  return typeof value === 'string' && UUID_PATTERN.test(value);
}

function isRefundId(value: unknown): value is string {
  return typeof value === 'string' && PROVIDER_REFUND_ID.test(value);
}

function positiveMinor(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value > 0;
}

function timestamp(value: unknown): string | null {
  if (typeof value !== 'string' || !/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?(?:Z|[+-]\d{2}:\d{2})$/.test(value)) return null;
  const ms = Date.parse(value);
  return Number.isFinite(ms) ? new Date(ms).toISOString() : null;
}

function scope(runtime: TitanDvaRefundRuntime) {
  return { p_domain: runtime.domain, p_integration_id: runtime.integrationId };
}

function parseAttempt(work: JsonObject, runtime: TitanDvaRefundRuntime): ScopedAttempt | null {
  const s = object(work.source);
  if (!s || s.domain !== runtime.domain || s.integrationId !== runtime.integrationId
    || typeof s.transactionId !== 'string' || !TRANSACTION_ID.test(s.transactionId)
    || typeof s.reference !== 'string' || !/^[A-Za-z0-9.=_-]{1,100}$/.test(s.reference) || s.reference.startsWith('dva_')
    || typeof s.accountNumber !== 'string' || !/^\d{10}$/.test(s.accountNumber)
    || typeof s.customerCode !== 'string' || !/^CUS_[A-Za-z0-9]{1,100}$/.test(s.customerCode)
    || !positiveMinor(s.amountKobo) || typeof s.feeKobo !== 'number' || !Number.isSafeInteger(s.feeKobo)
    || s.feeKobo < 0 || s.feeKobo > s.amountKobo
    || !positiveMinor(work.amount_kobo) || work.amount_kobo > s.amountKobo
    || typeof work.ledger_key !== 'string' || !LEDGER_KEY.test(work.ledger_key)) return null;
  return {
    source: {
      domain: runtime.domain, integrationId: runtime.integrationId,
      transactionId: s.transactionId, reference: s.reference, customerCode: s.customerCode,
      accountNumber: s.accountNumber, amountKobo: s.amountKobo, feeKobo: s.feeKobo,
    },
    attempt: { amountKobo: work.amount_kobo, ledgerKey: work.ledger_key },
  };
}

async function finalizeVerified(db: SupabaseClient, ledgerId: string): Promise<TitanDvaRefundServiceResult> {
  try {
    const { data, error } = await db.rpc('svc_dva_finalize_verified_refund', { p_ledger_id: ledgerId });
    return { status: !error && data?.status === 'returned' ? 'returned' : 'accounting_pending' };
  } catch {
    return { status: 'accounting_pending' };
  }
}

async function lookupUnclear(db: SupabaseClient, ledgerId: string, runtime: TitanDvaRefundRuntime): Promise<TitanDvaRefundServiceResult> {
  try {
    // An unsuccessful lookup is still a checked work item. Preserve scheduling
    // fairness without changing the durable state or asserting provider absence.
    await db.rpc('svc_dva_record_refund_lookup', { p_ledger_id: ledgerId, ...scope(runtime) });
  } catch { /* The bounded recovery job can retry the existing check. */ }
  return { status: 'provider_unclear' };
}

async function verifyAndObserve(
  db: SupabaseClient,
  ledgerId: string,
  runtime: TitanDvaRefundRuntime,
  work: ScopedAttempt,
  refundId: string,
  candidate?: TitanDvaRefundRecord,
): Promise<TitanDvaRefundServiceResult> {
  try {
    const read = await runtime.provider.verifyRefund(work.source, { ...work.attempt, refundId });
    if (read.status !== 'verified') return lookupUnclear(db, ledgerId, runtime);
    const refund = read.refund;
    if (refund.refundId !== refundId || refund.transactionId !== work.source.transactionId
      || refund.amountKobo !== work.attempt.amountKobo || (refund.merchantNotePresent && refund.merchantNote !== work.attempt.ledgerKey)) {
      return lookupUnclear(db, ledgerId, runtime);
    }
    // A listing candidate (as opposed to an already durably recorded POST hint)
    // requires the exact merchant note in BOTH reads. No unproven note fallback.
    if (candidate && (candidate.refundId !== refund.refundId || candidate.transactionId !== refund.transactionId
      || candidate.amountKobo !== refund.amountKobo || candidate.createdAt !== refund.createdAt
      || candidate.merchantNote !== work.attempt.ledgerKey || refund.merchantNote !== work.attempt.ledgerKey)) {
      return lookupUnclear(db, ledgerId, runtime);
    }
    const { data, error } = await db.rpc('svc_dva_observe_refund', {
      p_ledger_id: ledgerId, ...scope(runtime), p_refund_id: refund.refundId,
      p_transaction_id: work.source.transactionId, p_reference: work.source.reference,
      p_amount_kobo: refund.amountKobo, p_status: refund.status, p_ledger_note: refund.merchantNote,
    });
    if (error || !data) return lookupUnclear(db, ledgerId, runtime);
    // The provider status is provisional until the database records that exact
    // observation. Only a committed processed observation can reach finalization.
    if (refund.status === 'processed' && data.status === 'verified_processed') return finalizeVerified(db, ledgerId);
    if (refund.status === 'failed' && data.status === 'refund_failed') return { status: 'refund_failed' };
    if (refund.status === 'needs-attention' && data.status === 'review') return { status: 'review' };
    if ((refund.status === 'pending' || refund.status === 'processing') && data.status === 'returning') return { status: 'returning' };
    return lookupUnclear(db, ledgerId, runtime);
  } catch {
    return lookupUnclear(db, ledgerId, runtime);
  }
}

/** Initial attempt only. An unclear claim response can never authorize a send. */
export async function dispatchTitanDvaRefund(
  db: SupabaseClient,
  ledgerId: string,
  runtime: TitanDvaRefundRuntime | null = stagingRuntime(),
): Promise<TitanDvaRefundServiceResult> {
  if (!runtime || !isUuid(ledgerId)) return { status: 'unavailable' };
  let claim: JsonObject | null;
  try {
    const { data, error } = await db.rpc('svc_dva_claim_refund_dispatch', { p_ledger_id: ledgerId, ...scope(runtime) });
    if (error) return { status: 'provider_unclear' };
    claim = object(data);
  } catch {
    return { status: 'provider_unclear' };
  }
  if (claim?.status === 'awaiting_approval' || claim?.status === 'not_claimable'
    || claim?.status === 'unavailable' || claim?.status === 'missing') return { status: claim.status };
  if (claim?.status !== 'claimed' || !isUuid(claim.lease_token)) return { status: 'provider_unclear' };

  const token = claim.lease_token;
  const work = parseAttempt(claim, runtime);
  let refundHint: string | null = null;
  if (work) {
    let leaseValidated = false;
    try {
      const dispatch = await runtime.provider.dispatchOnce(work.source, work.attempt, async () => {
        // The provider adapter calls this after its source READs, immediately before POST.
        // A lost/expired lease or unavailable certification must prevent dispatch.
        if (leaseValidated) return false;
        try {
          const { data, error } = await db.rpc('svc_dva_validate_refund_dispatch', {
            p_ledger_id: ledgerId, p_token: token, ...scope(runtime),
          });
          leaseValidated = !error && data === true;
          return leaseValidated;
        } catch {
          return false;
        }
      });
      if (leaseValidated && dispatch.status === 'submitted' && isRefundId(dispatch.refundId)) refundHint = dispatch.refundId;
    } catch {
      // A provider/transport exception is indistinguishable from a lost answer.
      // Release this attempt as unclear; only read-only reconciliation follows.
    }
  }
  try {
    const { data, error } = await db.rpc('svc_dva_record_refund_dispatch', {
      p_ledger_id: ledgerId, p_token: token, p_refund_hint: refundHint,
    });
    if (error || data !== true || refundHint === null || !work) return { status: 'provider_unclear' };
  } catch {
    // A failed hint write cannot be bypassed by finalization using local memory.
    return { status: 'provider_unclear' };
  }
  return verifyAndObserve(db, ledgerId, runtime, work, refundHint);
}

/** Read-only provider recovery. No code path here invokes dispatchOnce. */
export async function recoverTitanDvaRefund(
  db: SupabaseClient,
  ledgerId: string,
  runtime: TitanDvaRefundRuntime | null = stagingRuntime(),
): Promise<TitanDvaRefundServiceResult> {
  if (!runtime || !isUuid(ledgerId)) return { status: 'unavailable' };
  try {
    const expired = await db.rpc('svc_dva_expire_refund_lease', { p_ledger_id: ledgerId, ...scope(runtime) });
    if (expired.error || typeof expired.data !== 'boolean') return { status: 'provider_unclear' };
    const { data, error } = await db.rpc('svc_dva_read_refund_work', { p_ledger_id: ledgerId, ...scope(runtime) });
    const row = object(data);
    if (error || !row) return { status: 'provider_unclear' };
    if (row.status === 'missing' || row.status === 'unavailable' || row.status === 'processing'
      || row.status === 'reserved' || row.status === 'returned' || row.status === 'refund_failed'
      || row.status === 'declined' || row.status === 'awaiting_approval') return { status: row.status };
    if (row.status !== 'ready') return { status: 'provider_unclear' };
    const work = parseAttempt(row, runtime);
    const sentAt = timestamp(row.attempted_at);
    if (!work || !sentAt || Date.parse(sentAt) > Date.now()) return { status: 'provider_unclear' };
    const adopted = row.provider_refund_id;
    const hint = row.provider_refund_hint;
    if ((adopted != null && !isRefundId(adopted)) || (hint != null && !isRefundId(hint))
      || (adopted != null && hint != null && adopted !== hint)) return { status: 'provider_unclear' };
    if (row.state === 'verified_processed' && isRefundId(adopted)) {
      // Independent provider evidence was already durably recorded. Retry only accounting.
      return finalizeVerified(db, ledgerId);
    }
    if (row.state !== 'returning' && row.state !== 'provider_unclear' && row.state !== 'review') {
      return { status: 'provider_unclear' };
    }
    const knownId = isRefundId(adopted) ? adopted : isRefundId(hint) ? hint : null;
    if (knownId) return verifyAndObserve(db, ledgerId, runtime, work, knownId);

    const adoptedIds = row.adopted_refund_ids;
    if (!Array.isArray(adoptedIds) || adoptedIds.some(value => !isRefundId(value))) return { status: 'provider_unclear' };
    let listing;
    try {
      listing = await runtime.provider.listRefunds(work.source, {
        from: new Date(Date.parse(sentAt) - EARLY_WINDOW_MS).toISOString(),
        to: new Date().toISOString(),
      });
    } catch {
      return lookupUnclear(db, ledgerId, runtime);
    }
    const candidate = findTitanDvaRefundCandidate(work.source, { ...work.attempt, sentAt }, listing, new Set(adoptedIds), false);
    // Listing latency, idempotency, and the exact note round-trip contract have
    // not all been certified. A note-less match or empty list is still unclear.
    if (candidate.status !== 'candidate' || candidate.refund.merchantNote !== work.attempt.ledgerKey
       || !isRefundId(candidate.refund.refundId)) return lookupUnclear(db, ledgerId, runtime);
    return verifyAndObserve(db, ledgerId, runtime, work, candidate.refund.refundId, candidate.refund);
  } catch {
    return { status: 'provider_unclear' };
  }
}

/** Bounded recovery/sweep of existing ledgers in this exact provider account. */
export async function recoverTitanDvaRefunds(
  db: SupabaseClient,
  runtime: TitanDvaRefundRuntime | null = stagingRuntime(),
): Promise<{ status: 'completed'; checked: number; returned: number } | { status: 'unavailable' }> {
  if (!runtime) return { status: 'unavailable' };
  try {
    const { data, error } = await db.rpc('svc_dva_list_refund_recovery', { ...scope(runtime), p_limit: MAX_RECOVERY_BATCH });
    if (error || !Array.isArray(data) || data.length > MAX_RECOVERY_BATCH
      || data.some(item => !isUuid(item?.ledger_id))) return { status: 'unavailable' };
    const ids = [...new Set<string>(data.map(item => item.ledger_id))];
    let returned = 0;
    for (const ledgerId of ids) {
      if ((await recoverTitanDvaRefund(db, ledgerId, runtime)).status === 'returned') returned++;
    }
    return { status: 'completed', checked: ids.length, returned };
  } catch {
    return { status: 'unavailable' };
  }
}
