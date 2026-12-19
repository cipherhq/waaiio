/**
 * Stage 1 Paystack DVA provider boundary. The caller owns consent, merchant
 * eligibility, first-shop allocation and durable operation claims. This client
 * deliberately has no default key, merchant fallback or payment-writing code.
 *
 * Paystack API contract:
 * https://paystack.com/docs/api/customer/
 * https://paystack.com/docs/api/dedicated-virtual-account/
 * https://paystack.com/docs/api/transaction/
 */

export type TitanDvaDomain = 'test' | 'live';
export type TitanDvaBankSlug = 'test-bank' | 'titan-paystack';

export type TitanDvaProviderErrorCode =
  | 'configuration'
  | 'identity_mismatch'
  | 'ineligible'
  | 'invalid_input'
  | 'provider_rejected'
  | 'provider_unavailable'
  | 'invalid_response'
  | 'account_exists'
  | 'dispatch_denied'
  | 'not_ready'
  | 'charge_mismatch';

/** Never retain provider response bodies, exception causes or request data. */
export class TitanDvaProviderError extends Error {
  constructor(
    readonly code: TitanDvaProviderErrorCode,
    readonly httpStatus?: number,
  ) {
    super(`Titan DVA provider: ${code}`);
    this.name = 'TitanDvaProviderError';
  }
}

export interface TitanDvaPaystackConfig {
  domain: TitanDvaDomain;
  integrationId: number;
  secretKey: string;
}

export interface TitanDvaCustomerIdentity {
  email: string;
  phone: string;
  firstName: string;
  lastName: string;
  /** This is a trusted server-side assertion, not customer-submitted input. */
  emailVerified: true;
}

export interface TitanDvaCustomer {
  id: number;
  customerCode: string;
}

export interface TitanDvaAccount {
  id: number;
  accountNumber: string;
  accountName: string;
  bankSlug: TitanDvaBankSlug;
  customerCode: string;
  integrationId: number;
  domain: TitanDvaDomain;
}

export interface TitanDvaChargeExpectation {
  transactionId: string;
  reference: string;
  amountKobo: number;
  feeKobo: number;
  customerCode: string;
  accountNumber: string;
  domain: TitanDvaDomain;
}

export interface TitanDvaVerifiedCharge extends TitanDvaChargeExpectation {
  paidAt: string;
}

type ProviderObject = Record<string, unknown>;

const PAYSTACK_API = 'https://api.paystack.co';
const E164 = /^\+[1-9]\d{7,14}$/;
const ACCOUNT_NUMBER = /^\d{10}$/;
const CUSTOMER_CODE = /^CUS_[A-Za-z0-9]{1,100}$/;
const REFERENCE = /^[A-Za-z0-9.=_-]{1,100}$/;
const EMAIL = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
const EXPECTED_ABSENCE = Symbol('expected provider absence');

function fail(code: TitanDvaProviderErrorCode, httpStatus?: number): never {
  throw new TitanDvaProviderError(code, httpStatus);
}

function object(value: unknown): ProviderObject | null {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
    ? value as ProviderObject
    : null;
}

function positiveId(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value > 0;
}

/** Provider identifiers may be JSON numbers or decimal strings, but never rounded. */
function transactionId(value: unknown): string | null {
  if (positiveId(value)) return String(value);
  if (typeof value !== 'string' || !/^[1-9]\d{0,19}$/.test(value)) return null;
  if (value.length === 20 && value > '18446744073709551615') return null;
  return value;
}

function minorUnits(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0;
}

function requireCustomerCode(value: string): void {
  if (!CUSTOMER_CODE.test(value)) fail('invalid_input');
}

function hasText(value: unknown, maxLength: number): value is string {
  return typeof value === 'string' && value.length > 0 && value.length <= maxLength
    && value.trim().length > 0 && !/[\u0000-\u001f\u007f]/.test(value);
}

function requireIdentity(identity: TitanDvaCustomerIdentity): void {
  if (identity.emailVerified !== true || !hasText(identity.email, 254)
    || !EMAIL.test(identity.email) || !E164.test(identity.phone)
    || !hasText(identity.firstName, 100) || !hasText(identity.lastName, 100)) {
    fail('invalid_input');
  }
}

/** Exact international number, or documented Nigerian national formats. */
function phoneMatches(raw: unknown, expected: string, callingCode: unknown): boolean {
  if (typeof raw !== 'string') return false;
  if (raw === expected || raw === expected.slice(1)) return true;
  if (!expected.startsWith('+234')) return false;
  const national = expected.slice(4);
  return raw === `0${national}` || (callingCode === '+234' && raw === national);
}

function existingCustomerMatches(data: ProviderObject, identity: TitanDvaCustomerIdentity): boolean {
  const international = data.international_format_phone;
  return typeof data.email === 'string'
    && data.email.toLowerCase() === identity.email.toLowerCase()
    && phoneMatches(data.phone, identity.phone, object(data.metadata)?.calling_code)
    && (international == null || phoneMatches(international, identity.phone, undefined));
}

/**
 * Paystack's verified transactions can represent no split/subaccount as an
 * empty object. Any populated structure, including malformed values, is
 * disallowed in Stage 1.
 */
function noAllocation(value: unknown): boolean {
  return value == null || (object(value) !== null && Object.keys(value as ProviderObject).length === 0);
}

function noAccountSplit(value: unknown): boolean {
  if (typeof value === 'string') {
    try {
      return noAllocation(JSON.parse(value));
    } catch {
      return false;
    }
  }
  return noAllocation(value);
}

function paidTimestamp(data: ProviderObject): string {
  const parse = (value: unknown) => typeof value === 'string'
    && /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?(?:Z|[+-]\d{2}:\d{2})$/.test(value)
    ? Date.parse(value) : NaN;
  const snake = data.paid_at;
  const camel = data.paidAt;
  const timestamp = parse(snake ?? camel);
  if (!Number.isFinite(timestamp)
    || (snake != null && camel != null && parse(snake) !== parse(camel))) {
    fail('charge_mismatch');
  }
  return new Date(timestamp).toISOString();
}

export class TitanDvaPaystack {
  readonly domain: TitanDvaDomain;
  readonly integrationId: number;
  readonly bankSlug: TitanDvaBankSlug;

  #secretKey: string;
  #fetcher: typeof fetch;
  #identityProof: Promise<void> | undefined;

  constructor(config: TitanDvaPaystackConfig, fetcher: typeof fetch = fetch) {
    if ((config.domain !== 'test' && config.domain !== 'live') || !positiveId(config.integrationId)
      || typeof config.secretKey !== 'string'
      || !new RegExp(`^sk_${config.domain}_[A-Za-z0-9]+$`).test(config.secretKey)) {
      fail('configuration');
    }
    this.domain = config.domain;
    this.integrationId = config.integrationId;
    this.bankSlug = config.domain === 'test' ? 'test-bank' : 'titan-paystack';
    this.#secretKey = config.secretKey;
    this.#fetcher = fetcher;
  }

  // A response's message or error can contain identity data. Match only a
  // specifically permitted provider code and return no other error details.
  async #request(
    path: string,
    method: 'GET' | 'POST' = 'GET',
    payload?: ProviderObject,
    allowCustomerNotFound = false,
    allowIneligible = false,
  ): Promise<unknown> {
    let response: Response;
    try {
      response = await this.#fetcher(`${PAYSTACK_API}${path}`, {
        method,
        headers: { Authorization: `Bearer ${this.#secretKey}`, 'Content-Type': 'application/json' },
        ...(payload ? { body: JSON.stringify(payload) } : {}),
        redirect: 'error',
        cache: 'no-store',
        signal: AbortSignal.timeout(15_000),
      });
    } catch {
      fail('provider_unavailable');
    }

    if (response.status >= 500 || response.status === 408 || response.status === 429) {
      fail('provider_unavailable', response.status);
    }

    let envelope: ProviderObject | null;
    try {
      envelope = object(await response.json());
    } catch {
      fail(response.ok ? 'invalid_response' : 'provider_rejected', response.status);
    }

    if (!response.ok) {
      if (allowCustomerNotFound && response.status === 404 && envelope?.status === false) return EXPECTED_ABSENCE;
      if (allowIneligible && response.status === 403 && envelope?.status === false
        && envelope.code === 'feature_unavailable') return EXPECTED_ABSENCE;
      fail('provider_rejected', response.status);
    }

    if (envelope?.status !== true) fail('invalid_response', response.status);
    return envelope.data;
  }

  #requireScope(data: ProviderObject): void {
    if (data.domain !== this.domain || data.integration !== this.integrationId) {
      fail('identity_mismatch');
    }
  }

  /**
   * Prove the key's integration using the same authenticated list-customer call
   * used during the test-mode certification. A missing record is an evidence
   * gap, not permission to create a bootstrap customer.
   */
  async #proveIntegration(): Promise<void> {
    const list = await this.#request('/customer?perPage=1');
    if (!Array.isArray(list) || list.length !== 1) fail('identity_mismatch');
    const record = object(list[0]);
    if (!record) fail('identity_mismatch');
    this.#requireScope(record);
  }

  #requireIntegration(): Promise<void> {
    this.#identityProof ??= this.#proveIntegration();
    return this.#identityProof;
  }

  async checkAvailability(): Promise<boolean> {
    await this.#requireIntegration();
    const providers = await this.#request(
      '/dedicated_account/available_providers', 'GET', undefined, false, true,
    );
    if (providers === EXPECTED_ABSENCE) return false;
    if (!Array.isArray(providers) || providers.some(provider => typeof object(provider)?.provider_slug !== 'string')) {
      fail('invalid_response');
    }
    // The test environment always creates test-bank accounts. Paystack lists
    // live-capable banks in some test-mode integrations' provider lists.
    return providers.some(provider => object(provider)?.provider_slug === this.bankSlug
      || (this.domain === 'test' && object(provider)?.provider_slug === 'titan-paystack'));
  }

  async #requireAvailability(): Promise<void> {
    if (!(await this.checkAvailability())) fail('ineligible');
  }

  #customer(data: ProviderObject): TitanDvaCustomer {
    this.#requireScope(data);
    const code = data.customer_code;
    if (!positiveId(data.id) || typeof code !== 'string' || !CUSTOMER_CODE.test(code)) {
      fail('invalid_response');
    }
    return { id: data.id, customerCode: code };
  }

  async #getCustomer(customerCode: string): Promise<ProviderObject> {
    requireCustomerCode(customerCode);
    await this.#requireIntegration();
    const data = object(await this.#request(`/customer/${encodeURIComponent(customerCode)}`));
    if (!data) fail('invalid_response');
    if (this.#customer(data).customerCode !== customerCode) fail('identity_mismatch');
    return data;
  }

  async findCustomer(identity: TitanDvaCustomerIdentity): Promise<TitanDvaCustomer | null> {
    requireIdentity(identity);
    await this.#requireIntegration();
    const result = await this.#request(`/customer/${encodeURIComponent(identity.email)}`, 'GET', undefined, true);
    if (result === EXPECTED_ABSENCE) return null;
    const data = object(result);
    if (!data) fail('invalid_response');
    const customer = this.#customer(data);
    if (!existingCustomerMatches(data, identity)) fail('identity_mismatch');
    return customer;
  }

  /**
   * One provider write. A failed/uncertain write is never automatically retried.
   * Reconcile by finding the verified customer before another attempt.
   */
  async createCustomer(identity: TitanDvaCustomerIdentity): Promise<TitanDvaCustomer> {
    requireIdentity(identity);
    await this.#requireAvailability();
    // Avoid an upsert of an existing Paystack customer's identity. A durable
    // per-customer creation claim belongs at the calling database boundary.
    const existing = await this.findCustomer(identity);
    if (existing) return existing;

    const data = object(await this.#request('/customer', 'POST', {
      email: identity.email,
      phone: identity.phone,
      first_name: identity.firstName,
      last_name: identity.lastName,
    }));
    if (!data) fail('invalid_response');
    const customer = this.#customer(data);
    // Create's documented response does not always include phone/name. Read
    // the exact customer back and verify ownership before returning its code.
    const verified = await this.#getCustomer(customer.customerCode);
    if (this.#customer(verified).id !== customer.id || !existingCustomerMatches(verified, identity)) {
      fail('identity_mismatch');
    }
    return customer;
  }

  #account(data: ProviderObject, customer: TitanDvaCustomer): TitanDvaAccount {
    const assignment = object(data.assignment);
    const linkedCustomer = object(data.customer);
    if (assignment?.integration !== this.integrationId || assignment.assignee_id !== customer.id
      || assignment.assignee_type !== 'Customer'
      || (linkedCustomer != null
        && (linkedCustomer.customer_code !== customer.customerCode || linkedCustomer.id !== customer.id))
      || (data.domain != null && data.domain !== this.domain)) {
      fail('identity_mismatch');
    }
    if (data.active !== true || data.assigned !== true || assignment.expired !== false) fail('not_ready');
    if (object(data.bank)?.slug !== this.bankSlug || data.currency !== 'NGN'
      || !noAccountSplit(data.split_config)
      || !noAllocation(data.split) || !noAllocation(data.subaccount)) {
      fail('identity_mismatch');
    }
    if (!positiveId(data.id) || typeof data.account_number !== 'string'
      || !ACCOUNT_NUMBER.test(data.account_number) || !hasText(data.account_name, 256)) {
      fail('invalid_response');
    }

    return {
      id: data.id,
      accountNumber: data.account_number,
      accountName: data.account_name,
      bankSlug: this.bankSlug,
      customerCode: customer.customerCode,
      integrationId: this.integrationId,
      domain: this.domain,
    };
  }

  /** Read after uncertainty. This method never creates or reactivates a number. */
  async fetchCustomerAccount(customerCode: string, identity?: TitanDvaCustomerIdentity): Promise<TitanDvaAccount | null> {
    if (identity) requireIdentity(identity);
    const data = await this.#getCustomer(customerCode);
    if (identity && !existingCustomerMatches(data, identity)) fail('identity_mismatch');
    const customer = this.#customer(data);
    if (data.dedicated_account === null) return null;
    const account = object(data.dedicated_account);
    if (!account) fail('invalid_response');
    return this.#account(account, customer);
  }

  /** Direct create for the caller's durably reserved customer/first shop only. */
  async createAccount(
    customerCode: string,
    authorizeDispatch: () => Promise<boolean>,
    identity: TitanDvaCustomerIdentity,
  ): Promise<TitanDvaAccount> {
    requireCustomerCode(customerCode);
    requireIdentity(identity);
    await this.#requireAvailability();
    const before = await this.#getCustomer(customerCode);
    const customer = this.#customer(before);
    if (!existingCustomerMatches(before, identity)) fail('identity_mismatch');
    // Existing numbers may belong to historical or other product flows. They
    // are never silently attached to a new shop or reactivated by this method.
    if (before.dedicated_account !== null) fail('account_exists');
    // The durable operation claim is obtained only after confirming there is
    // no existing provider account. A recovery reader may never claim this.
    let allowed: boolean;
    try { allowed = await authorizeDispatch(); } catch { fail('dispatch_denied'); }
    if (allowed !== true) fail('dispatch_denied');

    const result = object(await this.#request('/dedicated_account', 'POST', {
      customer: customerCode,
      preferred_bank: this.bankSlug,
    }));
    if (!result || !object(result.customer)) fail('invalid_response');
    return this.#account(result, customer);
  }

  async requeryAccount(accountNumber: string, date: string): Promise<void> {
    if (!ACCOUNT_NUMBER.test(accountNumber)
      || !/^\d{4}-\d{2}-\d{2}$/.test(date)
      || !Number.isFinite(Date.parse(date))
      || new Date(date).toISOString().slice(0, 10) !== date) fail('invalid_input');

    await this.#requireIntegration();
    const query = new URLSearchParams({
      account_number: accountNumber, provider_slug: this.bankSlug, date,
    });
    // The provider asynchronously sends a signed charge event. No payment
    // is authorised by the acknowledgement or by this call itself.
    await this.#request(`/dedicated_account/requery?${query}`);
  }

  /** Verify only the authenticated, known DVA receipt facts supplied by the caller. */
  async verifyCharge(expected: TitanDvaChargeExpectation): Promise<TitanDvaVerifiedCharge> {
    if (expected.domain !== this.domain || !REFERENCE.test(expected.reference)
      || transactionId(expected.transactionId) !== expected.transactionId
      || !minorUnits(expected.amountKobo) || expected.amountKobo === 0
      || !minorUnits(expected.feeKobo) || !ACCOUNT_NUMBER.test(expected.accountNumber)) {
      fail('invalid_input');
    }
    requireCustomerCode(expected.customerCode);

    await this.#requireIntegration();
    const data = object(await this.#request(`/transaction/verify/${encodeURIComponent(expected.reference)}`));
    if (!data) fail('invalid_response');
    const authorization = object(data.authorization);
    const metadata = object(data.metadata);
    const receiver = authorization?.receiver_bank_account_number;
    const metadataReceiver = metadata?.receiver_account_number;
    const channel = data.channel;
    const authChannel = authorization?.channel;

    if (data.domain !== this.domain || (data.integration != null && data.integration !== this.integrationId)
      || data.status !== 'success' || data.currency !== 'NGN'
      || data.reference !== expected.reference || transactionId(data.id) !== expected.transactionId
      || !minorUnits(data.amount) || data.amount !== expected.amountKobo
      || !minorUnits(data.fees) || data.fees !== expected.feeKobo
      || object(data.customer)?.customer_code !== expected.customerCode
      || (channel !== 'dedicated_nuban' && authChannel !== 'dedicated_nuban')
      || (channel != null && channel !== 'dedicated_nuban')
      || (authChannel != null && authChannel !== 'dedicated_nuban')
      || (receiver !== expected.accountNumber && metadataReceiver !== expected.accountNumber)
      || (receiver != null && receiver !== expected.accountNumber)
      || (metadataReceiver != null && metadataReceiver !== expected.accountNumber)
      || !noAllocation(data.split) || !noAllocation(data.subaccount) || !noAllocation(data.fees_split)
      || !noAllocation(data.connect)) {
      fail('charge_mismatch');
    }

    // Return only the validated facts, never arbitrary properties of the
    // caller expectation or provider payload. Sender classification is off.
    return {
      transactionId: expected.transactionId,
      reference: expected.reference,
      amountKobo: expected.amountKobo,
      feeKobo: expected.feeKobo,
      accountNumber: expected.accountNumber,
      customerCode: expected.customerCode,
      domain: expected.domain,
      paidAt: paidTimestamp(data),
    };
  }
}
