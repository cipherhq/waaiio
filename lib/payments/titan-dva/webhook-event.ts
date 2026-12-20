/**
 * Interprets already-authenticated Paystack events for the Titan DVA workflow.
 * Provider event details are evidence, never authority to create a payment.
 * Only the separate provider verification and locked database intake can admit money.
 */

export type TitanDvaDomain = 'test' | 'live';

export interface TitanDvaChargeFacts {
  transactionId: string;
  reference: string;
  amountKobo: number;
  feeKobo: number;
  customerCode: string;
  accountNumber: string;
  domain: TitanDvaDomain;
}

export type TitanDvaWebhookInspection =
  | { kind: 'ordinary' }
  | { kind: 'identity_notification' }
  | { kind: 'review'; reason: 'invalid_charge' | 'unsupported_split' | 'invalid_assignment' }
  | { kind: 'charge'; facts: TitanDvaChargeFacts }
  | {
      kind: 'assignment';
      customerCode: string;
      providerAccountId: number;
      accountNumber: string;
      accountName: string;
      integrationId: number;
      domain: TitanDvaDomain;
      bankSlug: 'test-bank' | 'titan-paystack';
    }
  | { kind: 'assignment_failed'; customerCode: string }
  | { kind: 'refund_hint'; transactionReference: string; refundId: string; domain: TitanDvaDomain };

export interface TitanDvaWebhookAuthority {
  domain: TitanDvaDomain;
  integrationId: number;
}

type RecordValue = Record<string, unknown>;

function object(value: unknown): RecordValue | undefined {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
    ? value as RecordValue
    : undefined;
}

function positiveId(value: unknown): number | undefined {
  if (typeof value === 'number' && Number.isSafeInteger(value) && value > 0) return value;
  if (typeof value !== 'string' || !/^[1-9][0-9]{0,15}$/.test(value)) return undefined;
  const parsed = Number(value);
  return Number.isSafeInteger(parsed) ? parsed : undefined;
}

function boundedText(value: unknown, limit: number): string | undefined {
  return typeof value === 'string' && value.length > 0 && value.length <= limit &&
    value === value.trim() && !/[\x00-\x1f\x7f]/.test(value) ? value : undefined;
}

function customerCode(value: unknown): string | undefined {
  const code = boundedText(value, 80);
  return code && /^CUS_[a-zA-Z0-9]+$/.test(code) ? code : undefined;
}

function accountNumber(value: unknown): string | undefined {
  return typeof value === 'string' && /^\d{10}$/.test(value) ? value : undefined;
}

function isEmptySplit(value: unknown): boolean {
  return value === undefined || value === null ||
    (object(value) !== undefined && Object.keys(value as RecordValue).length === 0);
}

/**
 * The caller must resolve a previously recorded, ordinary payment reference before
 * calling this function. The receipt authority resolves the exact receiving number
 * under the authenticated provider integration and domain, regardless of DVA state.
 */
export function inspectTitanDvaCharge(
  payload: unknown,
  authority: TitanDvaWebhookAuthority,
  ordinaryReferenceExists: boolean,
): TitanDvaWebhookInspection {
  const event = object(payload);
  const data = object(event?.data);
  if (event?.event !== 'charge.success' || ordinaryReferenceExists || !data) return { kind: 'ordinary' };
  const authorization = object(data.authorization);
  const metadata = object(data.metadata);
  if (data.channel !== 'dedicated_nuban' && authorization?.channel !== 'dedicated_nuban') {
    return { kind: 'ordinary' };
  }
  const channels = [data.channel, authorization?.channel].filter(channel => channel !== undefined && channel !== null);
  const receiver = accountNumber(authorization?.receiver_bank_account_number);
  const metadataReceiver = accountNumber(metadata?.receiver_account_number);
  const number = receiver ?? metadataReceiver;
  const id = positiveId(data.id);
  const reference = boundedText(data.reference, 256);
  const code = customerCode(object(data.customer)?.customer_code);
  const amount = data.amount;
  const fee = data.fees;
  if (channels.some(channel => channel !== 'dedicated_nuban') ||
      data.domain !== authority.domain ||
      (data.integration != null && positiveId(data.integration) !== authority.integrationId) || data.status !== 'success' || data.currency !== 'NGN' ||
      !id || !reference || !code || !number ||
      (authorization?.receiver_bank_account_number != null && receiver === undefined) ||
      (metadata?.receiver_account_number != null && metadataReceiver === undefined) ||
      (receiver && metadataReceiver && receiver !== metadataReceiver) ||
      typeof amount !== 'number' || !Number.isSafeInteger(amount) || amount <= 0 ||
      typeof fee !== 'number' || !Number.isSafeInteger(fee) || fee < 0 || fee > amount) {
    return { kind: 'review', reason: 'invalid_charge' };
  }
  if (!isEmptySplit(data.split) || !isEmptySplit(data.subaccount) || !isEmptySplit(data.fees_split) || !isEmptySplit(data.connect)) {
    return { kind: 'review', reason: 'unsupported_split' };
  }
  return {
    kind: 'charge',
    facts: {
      transactionId: String(id),
      reference,
      amountKobo: amount,
      feeKobo: fee,
      customerCode: code,
      accountNumber: number,
      domain: authority.domain,
    },
  };
}

/** Special event routing before ordinary Paystack reference and payment processing. */
export function inspectTitanDvaNonCharge(
  payload: unknown,
  authority: TitanDvaWebhookAuthority,
): TitanDvaWebhookInspection {
  const event = object(payload);
  const type = event?.event;
  if (type === 'customeridentification.success' || type === 'customeridentification.failed') {
    // Deliberately discard all identification fields before any event claim or storage.
    return { kind: 'identity_notification' };
  }
  const data = object(event?.data);
  if (!data) return { kind: 'ordinary' };
  if (type === 'dedicatedaccount.assign.failed') {
    const code = customerCode(object(data.customer)?.customer_code ?? data.customer_code);
    if (!code || (data.domain !== undefined && data.domain !== authority.domain)) {
      return { kind: 'review', reason: 'invalid_assignment' };
    }
    return { kind: 'assignment_failed', customerCode: code };
  }
  if (type === 'dedicatedaccount.assign.success') {
    const account = object(data.dedicated_account);
    const integration = positiveId(object(account?.assignment)?.integration);
    const code = customerCode(object(data.customer)?.customer_code);
    const id = positiveId(account?.id);
    const number = accountNumber(account?.account_number);
    const name = boundedText(account?.account_name, 256);
    const bankSlug = authority.domain === 'test' ? 'test-bank' : 'titan-paystack';
    // Actual assignment callbacks omit data.domain. The verified signing
    // authority supplies it, and the event must match the exact integration.
    if ((data.domain !== undefined && data.domain !== authority.domain) ||
        integration !== authority.integrationId || !code || !id || !number || !name ||
        account?.active !== true || account.assigned !== true || account.currency !== 'NGN' ||
        object(account.bank)?.slug !== bankSlug) {
      return { kind: 'review', reason: 'invalid_assignment' };
    }
    return {
      kind: 'assignment',
      customerCode: code,
      providerAccountId: id,
      accountNumber: number,
      accountName: name,
      integrationId: integration,
      domain: authority.domain,
      bankSlug,
    };
  }
  if (type === 'refund.pending' || type === 'refund.processing' || type === 'refund.processed' ||
      type === 'refund.failed' || type === 'refund.needs-attention') {
    const reference = boundedText(data.transaction_reference, 256);
    const id = positiveId(data.id);
    if (reference && id && data.domain === authority.domain &&
        positiveId(data.integration) === authority.integrationId) {
      return { kind: 'refund_hint', transactionReference: reference, refundId: String(id), domain: authority.domain };
    }
  }
  return { kind: 'ordinary' };
}
