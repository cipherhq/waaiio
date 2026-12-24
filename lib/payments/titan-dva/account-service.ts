/**
 * Server-side Stage 1 account orchestration. The M657 service RPCs own
 * eligibility, verified-email consumption, consent, first-shop allocation
 * and creation dispatch claims. Never instantiate this from a browser.
 */
import { createHash, createHmac } from 'node:crypto';
import { newWebCode, normaliseEmail } from '../../shop/web-checkout-code';
import {
  TitanDvaProviderError,
  type TitanDvaAccount,
  type TitanDvaCustomerIdentity,
  type TitanDvaPaystack,
} from './paystack';

type RpcArguments = Record<string, string | number>;
export interface TitanDvaRpcClient {
  rpc(name: string, arguments_: RpcArguments): PromiseLike<{ data: unknown; error: unknown }>;
}

export type AccountProvider = Pick<TitanDvaPaystack,
  'domain' | 'integrationId' | 'bankSlug' | 'checkAvailability' | 'findCustomer' |
  'createCustomer' | 'createAccount' | 'fetchCustomerAccount'>;

export interface TitanDvaCustomerScope {
  businessId: string;
  customerId: string;
  /** Authenticated inbound WhatsApp identity in canonical +E.164 form. */
  phone: string;
}

export interface TitanDvaConsent {
  /** Trusted bot flow decision, not a free-text classification. */
  decision: 'agree' | 'withdraw';
  version: string;
  /** Exact approved wording rendered by the server before the tap. */
  renderedText: string;
  inboundMessageId: string;
}

export type TitanDvaAccountResult =
  | { status: 'fallback' | 'verification_required' | 'invalid' | 'limited' | 'unavailable' }
  | { status: 'pending' | 'review'; accountId: string }
  | {
      status: 'active';
      accountId: string;
      accountNumber: string;
      accountName: string;
      bankSlug: 'test-bank' | 'titan-paystack';
    };

export type TitanDvaIssueCodeResult =
  | { status: 'issued'; challengeId: string; code: string }
  | { status: 'fallback' | 'limited' | 'invalid' | 'unavailable' };

export type TitanDvaVerifyCodeResult = { status: 'verified' | 'fallback' | 'invalid' | 'unavailable' };

type DvaRow = Record<string, unknown>;
const UUID = /^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/i;
const E164 = /^\+[1-9]\d{7,14}$/;
const CUSTOMER_CODE = /^CUS_[A-Za-z0-9]{1,100}$/;

function row(value: unknown): DvaRow | null {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
    ? value as DvaRow
    : null;
}

function uuid(value: unknown): value is string {
  return typeof value === 'string' && UUID.test(value);
}

function safeText(value: unknown, limit: number): value is string {
  return typeof value === 'string' && value.trim().length > 0
    && value.length <= limit && !/[\u0000-\u001f\u007f]/.test(value);
}

function validScope(scope: TitanDvaCustomerScope): boolean {
  return uuid(scope.businessId) && uuid(scope.customerId) && E164.test(scope.phone);
}

function scopeArgs(scope: TitanDvaCustomerScope): RpcArguments {
  return { p_business_id: scope.businessId, p_customer_id: scope.customerId, p_phone: scope.phone };
}

function accountArgs(scope: TitanDvaCustomerScope, accountId: string): RpcArguments {
  return { p_business_id: scope.businessId, p_customer_id: scope.customerId, p_account_id: accountId };
}

function consentArgs(consent: TitanDvaConsent, decision: TitanDvaConsent['decision']): RpcArguments | null {
  if (consent.decision !== decision || !safeText(consent.version, 80)
    || !safeText(consent.inboundMessageId, 500) || typeof consent.renderedText !== 'string'
    || consent.renderedText.trim().length === 0 || consent.renderedText.length > 8192) {
    return null;
  }
  return {
    p_consent_version: consent.version.trim(),
    p_consent_hash: createHash('sha256').update(consent.renderedText, 'utf8').digest('hex'),
    p_message_id: consent.inboundMessageId,
  };
}

function emailIdentity(scope: TitanDvaCustomerScope, data: DvaRow): TitanDvaCustomerIdentity | null {
  if (data.phone !== scope.phone || !safeText(data.email, 254)
    || normaliseEmail(data.email) !== data.email || !safeText(data.first_name, 100)
    || !safeText(data.last_name, 100)) return null;
  return {
    email: data.email,
    phone: scope.phone,
    firstName: data.first_name,
    lastName: data.last_name,
    emailVerified: true,
  };
}

export class TitanDvaAccountService {
  #db: TitanDvaRpcClient;
  #provider: AccountProvider;
  #emailHmacSecret: string;

  constructor(db: TitanDvaRpcClient, provider: AccountProvider, emailHmacSecret: string) {
    if (typeof emailHmacSecret !== 'string' || Buffer.byteLength(emailHmacSecret, 'utf8') < 32) {
      throw new Error('Titan DVA email challenge configuration missing');
    }
    this.#db = db;
    this.#provider = provider;
    this.#emailHmacSecret = emailHmacSecret;
  }

  async #rpc(name: string, arguments_: RpcArguments): Promise<DvaRow | null> {
    try {
      const result = await this.#db.rpc(name, arguments_);
      if (result.error) return null;
      return row(result.data);
    } catch {
      // DB and provider failures may contain customer data. The caller gets a
      // bounded status, never exception text or a raw database result.
      return null;
    }
  }

  #emailCodeHash(scope: TitanDvaCustomerScope, email: string, code: string): string {
    return createHmac('sha256', this.#emailHmacSecret)
      .update(JSON.stringify(['titan-dva-email-v1', scope.businessId, scope.customerId, scope.phone, email, code]))
      .digest('hex');
  }

  #providerScopeMatches(data: DvaRow): boolean {
    return data.provider_domain === this.#provider.domain
      && data.provider_integration_id === this.#provider.integrationId
      && data.bank_slug === this.#provider.bankSlug;
  }

  /**
   * Only trusted server email delivery may consume the returned code. A bot
   * must never put the code in a WhatsApp reply, session record or client DTO.
   * SQL receives the server-keyed hash alone and owns expiry/rate limiting.
   */
  async issueEmailChallenge(scope: TitanDvaCustomerScope, rawEmail: string): Promise<TitanDvaIssueCodeResult> {
    const email = normaliseEmail(rawEmail);
    if (!validScope(scope) || email === null || email.length > 254) return { status: 'invalid' };

    const eligible = await this.#rpc('svc_dva_eligibility', {
      p_business_id: scope.businessId,
      p_customer_id: scope.customerId,
    });
    if (eligible === null || typeof eligible.available !== 'boolean' || typeof eligible.can_enroll !== 'boolean') return { status: 'unavailable' };
    if (eligible.available !== true || eligible.can_enroll !== true) return { status: 'fallback' };

    // The verified email challenge comes before consent. Do not contact
    // Paystack until the customer has explicitly agreed and SQL admits setup.
    const code = newWebCode();
    const result = await this.#rpc('svc_dva_issue_email_challenge', {
      ...scopeArgs(scope),
      p_email: email,
      p_code_hash: this.#emailCodeHash(scope, email, code),
    });
    if (result?.status === 'issued' && uuid(result.challenge_id)) {
      return { status: 'issued', challengeId: result.challenge_id, code };
    }
    if (result?.status === 'ineligible') return { status: 'fallback' };
    if (result?.status === 'limited') return { status: 'limited' };
    return { status: 'unavailable' };
  }

  async verifyEmailChallenge(
    scope: TitanDvaCustomerScope,
    rawEmail: string,
    challengeId: string,
    code: string,
  ): Promise<TitanDvaVerifyCodeResult> {
    const email = normaliseEmail(rawEmail);
    if (!validScope(scope) || email === null || email.length > 254
      || !uuid(challengeId) || !/^\d{6}$/.test(code)) return { status: 'invalid' };

    const result = await this.#rpc('svc_dva_verify_email_challenge', {
      ...scopeArgs(scope),
      p_challenge_id: challengeId,
      p_code_hash: this.#emailCodeHash(scope, email, code),
    });
    if (result?.status === 'verified') return { status: 'verified' };
    if (result?.status === 'invalid') return { status: 'invalid' };
    if (result?.status === 'ineligible') return { status: 'fallback' };
    return { status: 'unavailable' };
  }

  /**
   * Only the newly admitted account may progress through provider creation.
   * Replays/restarts are read-only. They cannot resume by executing another
   * provider mutation, even when a previous response was lost.
   */
  async begin(
    scope: TitanDvaCustomerScope,
    challengeId: string,
    firstName: string,
    lastName: string,
    consent: TitanDvaConsent,
  ): Promise<TitanDvaAccountResult> {
    const approvedConsent = consentArgs(consent, 'agree');
    if (!validScope(scope) || !uuid(challengeId) || !approvedConsent
      || !safeText(firstName, 100) || !safeText(lastName, 100)) return { status: 'invalid' };

    const admission = await this.#rpc('svc_dva_begin', {
      ...scopeArgs(scope),
      ...approvedConsent,
      p_challenge_id: challengeId,
      p_first_name: firstName.trim(),
      p_last_name: lastName.trim(),
    });
    if (admission?.status === 'ineligible') return { status: 'fallback' };
    if (admission?.status === 'limited') return { status: 'limited' };
    if (admission?.status === 'verification_required') return { status: 'verification_required' };
    if (admission?.status === 'invalid') return { status: 'invalid' };

    if (admission?.status === 'existing' && uuid(admission.account_id)) {
      if (admission.account_status === 'active') return this.readAccount(scope);
      if (admission.account_status === 'pending') return { status: 'pending', accountId: admission.account_id };
      return { status: 'fallback' };
    }

    if (admission?.status !== 'created' || !uuid(admission.account_id)) return { status: 'unavailable' };
    const accountId = admission.account_id;
    const identity = emailIdentity(scope, admission);
    if (!identity || !this.#providerScopeMatches(admission) || admission.country !== 'NG'
      || identity.firstName !== firstName.trim() || identity.lastName !== lastName.trim()) {
      return { status: 'review', accountId };
    }

    // Fee authority can rotate between database enrollment and the first
    // provider write. A failed fresh check leaves the admitted row pending
    // for read-only reconciliation and prevents customer creation.
    const fee = await this.#rpc('svc_dva_fee_preflight', {p_business_id: scope.businessId});
    if (fee?.ready !== true) return { status: 'review', accountId };

    try {
      const customer = await this.#provider.createCustomer(identity);
      if (!CUSTOMER_CODE.test(customer.customerCode)) return { status: 'review', accountId };
      const recorded = await this.#recordCustomer(scope, accountId, customer.customerCode, identity);
      if (!recorded) return { status: 'review', accountId };

      // The adapter invokes this only after the fresh provider pre-read has
      // established that no account exists. The durable claim is the last
      // step before direct create and is never issued on a recovery read.
      const assigned = await this.#provider.createAccount(customer.customerCode, async () => {
        const claim = await this.#rpc('svc_dva_claim_provider_create', {
          ...accountArgs(scope, accountId),
          p_phone: scope.phone,
        });
        return claim?.status === 'claimed' && claim.account_id === accountId;
      }, identity);
      return this.#recordAssignment(scope, accountId, customer.customerCode, assigned);
    } catch (error) {
      // An ambiguous write can only be reconciled by fresh provider reads.
      if (error instanceof TitanDvaProviderError && error.code === 'ineligible') return { status: 'fallback' };
      if (error instanceof TitanDvaProviderError && error.code === 'account_exists') return { status: 'review', accountId };
      if (error instanceof TitanDvaProviderError && !['provider_unavailable', 'invalid_response', 'dispatch_denied'].includes(error.code)) {
        return { status: 'review', accountId };
      }
      return { status: 'pending', accountId };
    }
  }

  async #recordCustomer(
    scope: TitanDvaCustomerScope,
    accountId: string,
    customerCode: string,
    identity: TitanDvaCustomerIdentity,
  ): Promise<boolean> {
    const result = await this.#rpc('svc_dva_record_customer', {
      ...accountArgs(scope, accountId),
      p_customer_code: customerCode,
      p_provider_email: identity.email,
      p_provider_phone: identity.phone,
    });
    return result?.status === 'recorded' && result.account_id === accountId;
  }

  async #recordAssignment(
    scope: TitanDvaCustomerScope,
    accountId: string,
    customerCode: string,
    assigned: TitanDvaAccount,
  ): Promise<TitanDvaAccountResult> {
    if (assigned.customerCode !== customerCode || assigned.domain !== this.#provider.domain
      || assigned.integrationId !== this.#provider.integrationId || assigned.bankSlug !== this.#provider.bankSlug
      || !Number.isSafeInteger(assigned.id) || assigned.id <= 0
      || !/^\d{10}$/.test(assigned.accountNumber) || !safeText(assigned.accountName, 200)) {
      return { status: 'review', accountId };
    }

    const result = await this.#rpc('svc_dva_record_assignment', {
      ...accountArgs(scope, accountId),
      p_provider_domain: assigned.domain,
      p_provider_integration_id: assigned.integrationId,
      p_paystack_customer_code: customerCode,
      p_paystack_account_id: assigned.id,
      p_account_number: assigned.accountNumber,
      p_bank_slug: assigned.bankSlug,
      p_account_name: assigned.accountName,
    });
    // Never display the provider's response directly. DB must still verify
    // consent, eligibility and inbound phone at the account read boundary.
    if (result?.status === 'active' && result.account_id === accountId) return this.readAccount(scope);
    if (result?.status === 'paused' && result.account_id === accountId) return { status: 'fallback' };
    return { status: result === null ? 'pending' : 'review', accountId };
  }

  /**
   * Read-only provider reconciliation for the original, durably reserved
   * identity. A missing provider customer or DVA leaves the request pending.
   * Reconciliation can save verified evidence but never create or reactivate.
   */
  async reconcile(scope: TitanDvaCustomerScope, accountId: string): Promise<TitanDvaAccountResult> {
    if (!validScope(scope) || !uuid(accountId)) return { status: 'invalid' };

    const reserved = await this.#rpc('svc_dva_reconcile_identity', {
      ...accountArgs(scope, accountId),
      p_phone: scope.phone,
    });
    if (!reserved || !['pending', 'paused'].includes(String(reserved.status))
      || reserved.account_id !== accountId || !this.#providerScopeMatches(reserved)) {
      return { status: 'fallback' };
    }
    const identity = emailIdentity(scope, reserved);
    if (!identity) return { status: 'review', accountId };

    try {
      const customer = await this.#provider.findCustomer(identity);
      if (!customer) return { status: 'pending', accountId };
      if (!CUSTOMER_CODE.test(customer.customerCode)
        || (reserved.paystack_customer_code != null && reserved.paystack_customer_code !== customer.customerCode)) {
        return { status: 'review', accountId };
      }
      if (!(await this.#recordCustomer(scope, accountId, customer.customerCode, identity))) {
        return { status: 'review', accountId };
      }

      // If the original dispatcher never claimed account creation, any
      // provider account may be unrelated. Do not bind it on reconciliation.
      if (typeof reserved.provider_create_started_at !== 'string'
        || !Number.isFinite(Date.parse(reserved.provider_create_started_at))) return { status: 'pending', accountId };

      const assigned = await this.#provider.fetchCustomerAccount(customer.customerCode, identity);
      if (!assigned) return { status: 'pending', accountId };
      return this.#recordAssignment(scope, accountId, customer.customerCode, assigned);
    } catch (error) {
      if (error instanceof TitanDvaProviderError && ['identity_mismatch', 'account_exists'].includes(error.code)) {
        return { status: 'review', accountId };
      }
      return { status: 'pending', accountId };
    }
  }

  /** Only the trusted WhatsApp caller may display the returned active account. */
  async readAccount(scope: TitanDvaCustomerScope): Promise<TitanDvaAccountResult> {
    if (!validScope(scope)) return { status: 'invalid' };
    const result = await this.#rpc('svc_dva_read_account', scopeArgs(scope));
    if (result?.status === 'active' && uuid(result.account_id)
      && typeof result.account_number === 'string' && /^\d{10}$/.test(result.account_number)
      && safeText(result.account_name, 200) && result.bank_slug === this.#provider.bankSlug) {
      return {
        status: 'active', accountId: result.account_id, accountNumber: result.account_number,
        accountName: result.account_name, bankSlug: this.#provider.bankSlug,
      };
    }
    if (result?.status === 'pending' && uuid(result.account_id)) {
      return { status: 'pending', accountId: result.account_id };
    }
    return { status: result === null ? 'unavailable' : 'fallback' };
  }

  /** Records withdrawal only. A later provider deactivation needs its own authority. */
  async withdrawConsent(scope: TitanDvaCustomerScope, consent: TitanDvaConsent): Promise<{ status: 'withdrawn' | 'invalid' | 'fallback' | 'unavailable' }> {
    const approvedConsent = consentArgs(consent, 'withdraw');
    if (!validScope(scope) || !approvedConsent) return { status: 'invalid' };
    const result = await this.#rpc('svc_dva_withdraw', { ...scopeArgs(scope), ...approvedConsent });
    if (result?.status === 'withdrawn') return { status: 'withdrawn' };
    if (result?.status === 'invalid') return { status: 'invalid' };
    if (result?.status === 'ineligible' || result?.status === 'missing') return { status: 'fallback' };
    return { status: 'unavailable' };
  }
}
