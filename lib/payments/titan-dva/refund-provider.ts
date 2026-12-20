/**
 * Stage 1 Paystack-DVA refunds use the verified provider transaction and a
 * durable, single-attempt lease owned by the caller. Paystack's legacy API
 * accepts merchant_note; its custom reference and idempotency header behavior
 * are uncertified. No response from POST or a webhook is a terminal decision.
 */
import type { TitanDvaChargeExpectation, TitanDvaPaystackConfig } from './paystack';

export interface TitanDvaRefundSource extends TitanDvaChargeExpectation {
  integrationId: number;
}

export interface TitanDvaRefundAttempt {
  amountKobo: number;
  ledgerKey: string;
}

export type TitanDvaRefundStatus = 'pending' | 'processing' | 'processed' | 'failed' | 'needs-attention';

/** Private provider evidence only. Never return arbitrary merchant notes or provider payloads. */
export interface TitanDvaRefundRecord {
  refundId: string;
  transactionId: string;
  amountKobo: number;
  status: TitanDvaRefundStatus;
  createdAt: string;
  refundedAt: string | null;
  merchantNote: string | null;
  merchantNotePresent: boolean;
}

export type RefundDispatchResult =
  | { status: 'submitted'; refundId: string }
  | { status: 'blocked'; reason: 'invalid_input' | 'source_unverified' | 'source_reversed' | 'lease_denied' }
  | { status: 'provider_unclear' };

export type RefundVerificationResult =
  | { status: 'verified'; refund: TitanDvaRefundRecord }
  | { status: 'verification_failed' };

export type RefundListingResult =
  | { status: 'complete'; refunds: TitanDvaRefundRecord[] }
  | { status: 'lookup_failed' };

const PAYSTACK_API = 'https://api.paystack.co';
const UUID = '[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}';
const LEDGER_KEY = new RegExp(`^${UUID}:${UUID}:[1-9]\\d{0,9}$`);
const REFERENCE = /^[A-Za-z0-9.=_-]{1,100}$/;
const CUSTOMER_CODE = /^CUS_[A-Za-z0-9]{1,100}$/;
const ACCOUNT_NUMBER = /^\d{10}$/;
const PAGINATION_SIZE = 50;
const MAX_PAGES = 100;
const REFUND_STATUSES: ReadonlySet<string> = new Set(['pending', 'processing', 'processed', 'failed', 'needs-attention']);

type ProviderObject = Record<string, unknown>;

function object(value: unknown): ProviderObject | null {
  return value !== null && typeof value === 'object' && !Array.isArray(value) ? value as ProviderObject : null;
}

function id(value: unknown): string | null {
  if (typeof value === 'number' && Number.isSafeInteger(value) && value > 0) return String(value);
  if (typeof value !== 'string' || !/^[1-9]\d{0,19}$/.test(value)) return null;
  if (value.length === 20 && value > '18446744073709551615') return null;
  return value;
}

function integral(value: unknown): number | null {
  if (typeof value === 'string' && /^\d+$/.test(value)) value = Number(value);
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0 ? value : null;
}

function validTimestamp(value: unknown): string | null {
  if (typeof value !== 'string' || !/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?(?:Z|[+-]\d{2}:\d{2})$/.test(value)) return null;
  const time = Date.parse(value);
  return Number.isFinite(time) ? new Date(time).toISOString() : null;
}

function noAllocation(value: unknown): boolean {
  return value == null || (object(value) !== null && Object.keys(value as ProviderObject).length === 0);
}

function validAttempt(source: TitanDvaRefundSource, attempt: TitanDvaRefundAttempt): boolean {
  return Number.isSafeInteger(attempt.amountKobo) && attempt.amountKobo > 0
    && attempt.amountKobo <= source.amountKobo && LEDGER_KEY.test(attempt.ledgerKey);
}

function scopedId(value: unknown): string | null {
  return id(object(value)?.id ?? value);
}

export class TitanDvaRefundProvider {
  readonly #config: TitanDvaPaystackConfig;
  readonly #fetcher: typeof fetch;

  constructor(config: TitanDvaPaystackConfig, fetcher: typeof fetch = fetch) {
    if ((config.domain !== 'test' && config.domain !== 'live') || !Number.isSafeInteger(config.integrationId)
      || config.integrationId <= 0 || !new RegExp(`^sk_${config.domain}_[A-Za-z0-9]+$`).test(config.secretKey)) {
      throw new Error('DVA refund configuration invalid');
    }
    this.#config = { ...config };
    this.#fetcher = fetcher;
  }

  #validSource(source: TitanDvaRefundSource): boolean {
    return source.domain === this.#config.domain && source.integrationId === this.#config.integrationId
      && id(source.transactionId) === source.transactionId && REFERENCE.test(source.reference)
      && !source.reference.startsWith('dva_') && CUSTOMER_CODE.test(source.customerCode)
      && ACCOUNT_NUMBER.test(source.accountNumber) && Number.isSafeInteger(source.amountKobo) && source.amountKobo > 0
      && Number.isSafeInteger(source.feeKobo) && source.feeKobo >= 0 && source.feeKobo <= source.amountKobo;
  }

  async #request(path: string, body?: ProviderObject): Promise<ProviderObject> {
    // Do not retain response data, causes, headers or customer information on errors.
    try {
      const response = await this.#fetcher(PAYSTACK_API + path, {
        method: body ? 'POST' : 'GET',
        headers: { Authorization: `Bearer ${this.#config.secretKey}`, 'Content-Type': 'application/json' },
        ...(body && { body: JSON.stringify(body) }),
        redirect: 'error',
        cache: 'no-store',
        signal: AbortSignal.timeout(15_000),
      });
      if (!response.ok) throw new Error();
      const envelope = object(await response.json());
      if (envelope?.status !== true) throw new Error();
      return envelope;
    } catch {
      throw new Error('DVA refund provider response uncertain');
    }
  }

  #scopeMatches(row: ProviderObject): boolean {
    return row.domain === this.#config.domain && scopedId(row.integration) === String(this.#config.integrationId);
  }

  async #verifySource(source: TitanDvaRefundSource): Promise<'success' | 'reversed'> {
    if (!this.#validSource(source)) throw new Error('DVA refund source invalid');
    // The verify endpoint does not always include the integration ID. Establish the
    // exact account using the authenticated customer-list proof on this same key.
    const scoped = (await this.#request('/customer?perPage=1')).data;
    if (!Array.isArray(scoped) || scoped.length !== 1 || !object(scoped[0]) || !this.#scopeMatches(object(scoped[0])!)) {
      throw new Error('DVA refund integration unverified');
    }
    const row = object((await this.#request(`/transaction/verify/${encodeURIComponent(source.reference)}`)).data);
    const authorization = object(row?.authorization);
    const receiver = authorization?.receiver_bank_account_number;
    const metadataReceiver = object(row?.metadata)?.receiver_account_number;
    if (!row || row.domain !== this.#config.domain
      || (row.integration != null && scopedId(row.integration) !== String(this.#config.integrationId))
      || (row.status !== 'success' && row.status !== 'reversed')
      || row.currency !== 'NGN' || id(row.id) !== source.transactionId || row.reference !== source.reference
      || row.amount !== source.amountKobo || row.fees !== source.feeKobo
      || object(row.customer)?.customer_code !== source.customerCode
      || (row.channel !== 'dedicated_nuban' && authorization?.channel !== 'dedicated_nuban')
      || (row.channel != null && row.channel !== 'dedicated_nuban')
      || (authorization?.channel != null && authorization.channel !== 'dedicated_nuban')
      || (receiver !== source.accountNumber && metadataReceiver !== source.accountNumber)
      || (receiver != null && receiver !== source.accountNumber)
      || (metadataReceiver != null && metadataReceiver !== source.accountNumber)
      || !noAllocation(row.split) || !noAllocation(row.subaccount) || !noAllocation(row.fees_split) || !noAllocation(row.connect)) {
      throw new Error('DVA refund source verification mismatch');
    }
    return row.status;
  }

  /** Exactly one POST after the caller has committed/claimed this attempt. */
  async dispatchOnce(
    source: TitanDvaRefundSource,
    attempt: TitanDvaRefundAttempt,
    authorizeDispatch: () => Promise<boolean>,
  ): Promise<RefundDispatchResult> {
    if (!this.#validSource(source) || !validAttempt(source, attempt)) return { status: 'blocked', reason: 'invalid_input' };
    try {
      // Stage 0 returned reversed even after a partial refund; another refund on
      // that transaction is uncertified. Do not attempt it blindly.
      if (await this.#verifySource(source) !== 'success') return { status: 'blocked', reason: 'source_reversed' };
    } catch {
      return { status: 'blocked', reason: 'source_unverified' };
    }
    try {
      if (await authorizeDispatch() !== true) return { status: 'blocked', reason: 'lease_denied' };
    } catch {
      return { status: 'blocked', reason: 'lease_denied' };
    }
    try {
      const row = object((await this.#request('/refund', {
        transaction: source.reference,
        amount: attempt.amountKobo,
        currency: 'NGN',
        merchant_note: attempt.ledgerKey,
      })).data);
      if (!row || !this.#scopeMatches(row) || row.currency !== 'NGN' || scopedId(row.transaction) !== source.transactionId
        || integral(row.amount) !== attempt.amountKobo || !id(row.id)) return { status: 'provider_unclear' };
      const note = row.merchant_note;
      if (note != null && note !== attempt.ledgerKey) return { status: 'provider_unclear' };
      // Even processed in the POST response is only a hint. Persist the ID, then
      // obtain exact authenticated GET /refund/{id} before terminal handling.
      return { status: 'submitted', refundId: id(row.id)! };
    } catch {
      // Including a 4xx: the legacy/v2 contract is contradictory; do not infer
      // absence, declare failure, or retry a request that reached the provider.
      return { status: 'provider_unclear' };
    }
  }

  #parseRefund(value: unknown): { refund: TitanDvaRefundRecord; currency: string; transactionReference: unknown } | null {
    const row = object(value);
    if (!row || !this.#scopeMatches(row) || typeof row.currency !== 'string' || !/^[A-Z]{3}$/.test(row.currency)) return null;
    const refundId = id(row.id);
    const transactionId = scopedId(row.transaction);
    const amountKobo = integral(row.amount);
    const createdAt = validTimestamp(row.createdAt);
    const refundedAt = row.refunded_at == null ? null : validTimestamp(row.refunded_at);
    if (!refundId || !transactionId || amountKobo === null || amountKobo <= 0 || !createdAt
      || typeof row.status !== 'string' || !REFUND_STATUSES.has(row.status)
      || (row.refunded_at != null && !refundedAt) || (row.status === 'processed' && !refundedAt)) return null;
    const note = row.merchant_note;
    if (note != null && typeof note !== 'string') return null;
    return {
      currency: row.currency,
      transactionReference: object(row.transaction)?.reference,
      refund: {
        refundId, transactionId, amountKobo, status: row.status as TitanDvaRefundStatus,
        createdAt, refundedAt,
        merchantNote: typeof note === 'string' && LEDGER_KEY.test(note) ? note : null,
        merchantNotePresent: typeof note === 'string' && note.length > 0,
      },
    };
  }

  /** Use a recorded refund ID; a signed refund webhook is a hint, never evidence. */
  async verifyRefund(source: TitanDvaRefundSource, expectation: TitanDvaRefundAttempt & { refundId: string }): Promise<RefundVerificationResult> {
    if (!this.#validSource(source) || !validAttempt(source, expectation) || id(expectation.refundId) !== expectation.refundId) {
      return { status: 'verification_failed' };
    }
    try {
      await this.#verifySource(source);
      const parsed = this.#parseRefund((await this.#request(`/refund/${expectation.refundId}`)).data);
      if (!parsed || parsed.currency !== 'NGN' || parsed.refund.refundId !== expectation.refundId
        || parsed.refund.transactionId !== source.transactionId || parsed.refund.amountKobo !== expectation.amountKobo
        || (parsed.transactionReference != null && parsed.transactionReference !== source.reference)
        || (parsed.refund.merchantNotePresent && parsed.refund.merchantNote !== expectation.ledgerKey)) {
        return { status: 'verification_failed' };
      }
      return { status: 'verified', refund: parsed.refund };
    } catch {
      return { status: 'verification_failed' };
    }
  }

  /**
   * Complete date-window read; legacy docs omit the transaction filter, so use
   * full pagination and client-side source filtering. A partial, drifting or
   * malformed list is lookup_failed, never an empty-result proof.
   */
  async listRefunds(source: TitanDvaRefundSource, window: { from: string; to: string }): Promise<RefundListingResult> {
    const from = validTimestamp(window.from);
    const to = validTimestamp(window.to);
    if (!this.#validSource(source) || !from || !to || from > to) return { status: 'lookup_failed' };
    try {
      await this.#verifySource(source);
      // Stage 0 proved date-only filters. Widen to UTC days, then enforce the
      // narrower timestamp window after verifying completeness of all pages.
      const nextDay = new Date(Date.parse(to.slice(0, 10)) + 86_400_000).toISOString().slice(0, 10);
      const refunds: TitanDvaRefundRecord[] = [];
      const seen = new Set<string>();
      let total: number | null = null;
      let pages = 1;
      for (let page = 1; page <= pages; page++) {
        const query = new URLSearchParams({ from: from.slice(0, 10), to: nextDay, perPage: String(PAGINATION_SIZE), page: String(page) });
        const envelope = await this.#request(`/refund?${query}`);
        const meta = object(envelope.meta);
        const count = integral(meta?.total);
        const pageCount = integral(meta?.pageCount);
        if (!Array.isArray(envelope.data) || count === null || pageCount === null
          || pageCount > MAX_PAGES || integral(meta?.page) !== page
          || (count === 0 ? pageCount > 1 : pageCount !== Math.ceil(count / PAGINATION_SIZE))
          || (total !== null && (total !== count || pages !== Math.max(pageCount, 1)))) return { status: 'lookup_failed' };
        total = count;
        pages = Math.max(pageCount, 1);
        const expectedLength = Math.min(PAGINATION_SIZE, Math.max(0, total - ((page - 1) * PAGINATION_SIZE)));
        if (envelope.data.length !== expectedLength) return { status: 'lookup_failed' };
        for (const value of envelope.data) {
          const parsed = this.#parseRefund(value);
          if (!parsed || seen.has(parsed.refund.refundId)) return { status: 'lookup_failed' };
          seen.add(parsed.refund.refundId);
          if (parsed.refund.transactionId !== source.transactionId) continue;
          if (parsed.currency !== 'NGN' || (parsed.transactionReference != null && parsed.transactionReference !== source.reference)) {
            return { status: 'lookup_failed' };
          }
          if (parsed.refund.createdAt >= from && parsed.refund.createdAt <= to) refunds.push(parsed.refund);
        }
      }
      return seen.size === total ? { status: 'complete', refunds } : { status: 'lookup_failed' };
    } catch {
      return { status: 'lookup_failed' };
    }
  }
}

/**
 * DV67d: adopt no more than one exact candidate. The database still owns
 * uniqueness of adopted IDs and the write-ahead attempt/lease. Before the
 * note round-trip proof, require the attempt's actual send time and an
 * unadopted ID; do not loosen the comparison for provider clock skew.
 */
export function findTitanDvaRefundCandidate(
  source: TitanDvaRefundSource,
  attempt: TitanDvaRefundAttempt & { sentAt: string },
  listed: RefundListingResult,
  adoptedRefundIds: ReadonlySet<string>,
  merchantNoteProven: boolean,
): { status: 'candidate'; refund: TitanDvaRefundRecord } | { status: 'none' | 'unclear' } {
  const sentAt = validTimestamp(attempt.sentAt);
  if (!sentAt || !validAttempt(source, attempt) || listed.status !== 'complete') return { status: 'unclear' };
  const matches = listed.refunds.filter(refund => refund.transactionId === source.transactionId
    && refund.amountKobo === attempt.amountKobo && !adoptedRefundIds.has(refund.refundId));
  const candidates = merchantNoteProven
    ? matches.filter(refund => refund.merchantNote === attempt.ledgerKey)
    : matches.filter(refund => refund.createdAt >= sentAt);
  if (merchantNoteProven && matches.some(refund => refund.merchantNote !== attempt.ledgerKey)) return { status: 'unclear' };
  if (candidates.length > 1 || (!merchantNoteProven && candidates.some(refund => refund.merchantNotePresent
    && refund.merchantNote !== attempt.ledgerKey))) return { status: 'unclear' };
  if (candidates.length === 1) return { status: 'candidate', refund: candidates[0] };
  // Unadopted equal-amount refunds before the exact send time are visible
  // to the administrator; clock skew must not turn them into proof of absence.
  return { status: matches.length ? 'unclear' : 'none' };
}
