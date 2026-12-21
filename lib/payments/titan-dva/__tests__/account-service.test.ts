import { createHash, createHmac } from 'node:crypto';
import { describe, expect, it, vi } from 'vitest';
import {
  TitanDvaAccountService,
  type TitanDvaConsent,
  type TitanDvaCustomerScope,
  type TitanDvaRpcClient,
} from '../account-service';
import { TitanDvaProviderError, type TitanDvaAccount, type TitanDvaCustomerIdentity } from '../paystack';

const scope: TitanDvaCustomerScope = {
  businessId: '11111111-1111-4111-8111-111111111111',
  customerId: '22222222-2222-4222-8222-222222222222',
  phone: '+2348100000000',
};
const otherBusinessId = '33333333-3333-4333-8333-333333333333';
const challengeId = '44444444-4444-4444-8444-444444444444';
const accountId = '55555555-5555-4555-8555-555555555555';
const identity: TitanDvaCustomerIdentity = {
  email: 'synthetic@demo.com', phone: scope.phone, firstName: 'Sample', lastName: 'Customer', emailVerified: true,
};
const secret = 'synthetic-email-key-fixture-only-32-chars';
const consent: TitanDvaConsent = {
  decision: 'agree', version: 'v1', renderedText: 'Synthetic approved consent\nExample.', inboundMessageId: 'wamid.synthetic',
};
const customer = { id: 123, customerCode: 'CUS_synthetic' };
const account: TitanDvaAccount = {
  id: 456, accountNumber: '1234567890', accountName: 'Synthetic account', bankSlug: 'test-bank',
  customerCode: customer.customerCode, integrationId: 789, domain: 'test',
};
const admitted = {
  status: 'created', account_id: accountId, first_name: identity.firstName, last_name: identity.lastName,
  email: identity.email, phone: identity.phone, country: 'NG', bank_slug: account.bankSlug,
  provider_domain: account.domain, provider_integration_id: account.integrationId,
};
const recovered = {
  ...admitted, status: 'pending', paystack_customer_code: customer.customerCode,
  provider_create_started_at: '2026-12-19T15:00:01.000Z',
};
const recorded = { status: 'recorded', account_id: accountId };
const claimed = { status: 'claimed', account_id: accountId };
const active = { status: 'active', account_id: accountId };
const readable = { ...active, account_number: account.accountNumber, account_name: account.accountName, bank_slug: account.bankSlug };

function setup(overrides: Record<string, unknown> = {}) {
  const defaults: Record<string, unknown> = {
    svc_dva_eligibility: { available: true, can_enroll: true },
    svc_dva_fee_preflight: {ready:true},
    svc_dva_issue_email_challenge: { status: 'issued', challenge_id: challengeId },
    svc_dva_verify_email_challenge: { status: 'verified' },
    svc_dva_begin: admitted,
    svc_dva_record_customer: recorded,
    svc_dva_claim_provider_create: claimed,
    svc_dva_record_assignment: active,
    svc_dva_reconcile_identity: recovered,
    svc_dva_read_account: readable,
    svc_dva_withdraw: { status: 'withdrawn' },
  };
  const responses = { ...defaults, ...overrides };
  const rpc = vi.fn<TitanDvaRpcClient['rpc']>(async name => ({ data: responses[name], error: null }));
  const createDispatch = vi.fn(async () => account);
  const provider = {
    domain: account.domain, integrationId: account.integrationId, bankSlug: account.bankSlug,
    checkAvailability: vi.fn(async () => true),
    findCustomer: vi.fn(async (): Promise<typeof customer | null> => customer),
    createCustomer: vi.fn(async () => customer),
    createAccount: vi.fn(async (_code: string, authorize: () => Promise<boolean>, _identity: TitanDvaCustomerIdentity) => {
      if (!await authorize()) throw new TitanDvaProviderError('dispatch_denied');
      return createDispatch();
    }),
    fetchCustomerAccount: vi.fn(async (_code: string, _identity?: TitanDvaCustomerIdentity): Promise<TitanDvaAccount | null> => account),
  };
  const service = new TitanDvaAccountService({ rpc }, provider, secret);
  const begin = () => service.begin(scope, challengeId, identity.firstName, identity.lastName, consent);
  const reconcile = () => service.reconcile(scope, accountId);
  const called = () => rpc.mock.calls.map(([name]) => name);
  return { service, rpc, provider, begin, reconcile, called, createDispatch };
}

describe('Titan DVA email verification and explicit consent', () => {
  it('uses a dedicated non-empty server secret', () => {
    const { provider, rpc } = setup();
    expect(() => new TitanDvaAccountService({ rpc }, provider, '')).toThrow('configuration missing');
  });

  it('returns ordinary fallback for an ineligible merchant without any provider contact', async () => {
    const { service, provider, called } = setup({ svc_dva_eligibility: { available: false, can_enroll: false } });
    await expect(service.issueEmailChallenge(scope, identity.email)).resolves.toEqual({ status: 'fallback' });
    expect(called()).toEqual(['svc_dva_eligibility']);
    expect(provider.checkAvailability).not.toHaveBeenCalled();
  });

  it('does not create the provider customer if fee authority rotates after enrollment admission',async()=>{
    const {begin,provider,called}=setup({svc_dva_fee_preflight:{ready:false}});
    expect(await begin()).toEqual({status:'review',accountId});
    expect(called()).toEqual(['svc_dva_begin','svc_dva_fee_preflight']);
    expect(provider.createCustomer).not.toHaveBeenCalled();
    expect(provider.createAccount).not.toHaveBeenCalled();
  });

  it('never contacts Paystack before verified-email consent', async () => {
    const { service, provider, called } = setup();
    provider.checkAvailability.mockResolvedValueOnce(false);
    await expect(service.issueEmailChallenge(scope, identity.email)).resolves.toMatchObject({ status: 'issued' });
    expect(called()).toEqual(['svc_dva_eligibility', 'svc_dva_issue_email_challenge']);
    expect(provider.checkAvailability).not.toHaveBeenCalled();
    expect(provider.createAccount).not.toHaveBeenCalled();
  });

  it('issues a six-digit code only to the server, passing only an HMAC to SQL', async () => {
    const { service, rpc, called } = setup();
    const issued = await service.issueEmailChallenge(scope, '  SYNTHETIC@DEMO.COM  ');
    expect(issued).toEqual({ status: 'issued', challengeId, code: expect.stringMatching(/^\d{6}$/) });
    if (issued.status !== 'issued') throw new Error('fixture must issue code');
    const expected = createHmac('sha256', secret)
      .update(JSON.stringify(['titan-dva-email-v1', scope.businessId, scope.customerId, scope.phone, identity.email, issued.code]))
      .digest('hex');
    expect(rpc).toHaveBeenNthCalledWith(2, 'svc_dva_issue_email_challenge', {
      p_business_id: scope.businessId, p_customer_id: scope.customerId, p_phone: scope.phone,
      p_email: identity.email, p_code_hash: expected,
    });
    await expect(service.verifyEmailChallenge(scope, identity.email, challengeId, issued.code)).resolves.toEqual({ status: 'verified' });
    expect(rpc).toHaveBeenNthCalledWith(3, 'svc_dva_verify_email_challenge', {
      p_business_id: scope.businessId, p_customer_id: scope.customerId, p_phone: scope.phone,
      p_challenge_id: challengeId, p_code_hash: expected,
    });
    expect(called()).toEqual(['svc_dva_eligibility', 'svc_dva_issue_email_challenge', 'svc_dva_verify_email_challenge']);
  });

  it('binds challenges to the exact tenant, customer, phone and normalized email', async () => {
    const { service, rpc } = setup();
    await service.verifyEmailChallenge(scope, identity.email, challengeId, '123456');
    await service.verifyEmailChallenge({ ...scope, businessId: otherBusinessId }, identity.email, challengeId, '123456');
    await service.verifyEmailChallenge({ ...scope, customerId: otherBusinessId }, identity.email, challengeId, '123456');
    await service.verifyEmailChallenge({ ...scope, phone: '+2348100000001' }, identity.email, challengeId, '123456');
    await service.verifyEmailChallenge(scope, 'other@demo.com', challengeId, '123456');
    const hashes = rpc.mock.calls.map(([, args]) => args.p_code_hash);
    expect(new Set(hashes).size).toBe(5);
  });

  it.each([
    { decision: 'withdraw' },
    { version: '' },
    { renderedText: ' ' },
    { inboundMessageId: '' },
  ])('rejects invalid consent before any write (%j)', async invalid => {
    const { service, rpc, provider } = setup();
    await expect(service.begin(scope, challengeId, identity.firstName, identity.lastName, { ...consent, ...invalid } as TitanDvaConsent))
      .resolves.toEqual({ status: 'invalid' });
    expect(rpc).not.toHaveBeenCalled();
    expect(provider.createCustomer).not.toHaveBeenCalled();
  });

  it('does not permit withdrawal through an agree decision and never deactivates provider accounts', async () => {
    const { service, rpc, provider } = setup();
    await expect(service.withdrawConsent(scope, consent)).resolves.toEqual({ status: 'invalid' });
    await expect(service.withdrawConsent(scope, { ...consent, decision: 'withdraw' })).resolves.toEqual({ status: 'withdrawn' });
    expect(rpc).toHaveBeenCalledExactlyOnceWith('svc_dva_withdraw', {
      p_business_id: scope.businessId, p_customer_id: scope.customerId, p_phone: scope.phone,
      p_consent_version: consent.version,
      p_consent_hash: createHash('sha256').update(consent.renderedText).digest('hex'),
      p_message_id: consent.inboundMessageId,
    });
    expect(provider.createAccount).not.toHaveBeenCalled();
  });
});

describe('Titan DVA account admission and single-dispatch authority', () => {
  it('consumes admitted identity and consent, dispatches once, and returns only the DB revalidated account', async () => {
    const { begin, provider, rpc, called, createDispatch } = setup();
    await expect(begin()).resolves.toEqual({
      status: 'active', accountId, accountNumber: account.accountNumber, accountName: account.accountName, bankSlug: account.bankSlug,
    });
    expect(called()).toEqual([
      'svc_dva_begin', 'svc_dva_fee_preflight', 'svc_dva_record_customer', 'svc_dva_claim_provider_create',
      'svc_dva_record_assignment', 'svc_dva_read_account',
    ]);
    expect(provider.createCustomer).toHaveBeenCalledExactlyOnceWith(identity);
    expect(createDispatch).toHaveBeenCalledTimes(1);
    expect(rpc).toHaveBeenNthCalledWith(1, 'svc_dva_begin', {
      p_business_id: scope.businessId, p_customer_id: scope.customerId, p_phone: scope.phone, p_challenge_id: challengeId,
      p_first_name: identity.firstName, p_last_name: identity.lastName, p_consent_version: consent.version,
      p_consent_hash: createHash('sha256').update(consent.renderedText).digest('hex'), p_message_id: consent.inboundMessageId,
    });
    expect(rpc).toHaveBeenNthCalledWith(4, 'svc_dva_claim_provider_create', {
      p_business_id: scope.businessId, p_customer_id: scope.customerId, p_account_id: accountId, p_phone: scope.phone,
    });
    expect(rpc).toHaveBeenNthCalledWith(5, 'svc_dva_record_assignment', {
      p_business_id: scope.businessId, p_customer_id: scope.customerId, p_account_id: accountId,
      p_provider_domain: account.domain, p_provider_integration_id: account.integrationId, p_paystack_customer_code: account.customerCode,
      p_paystack_account_id: account.id, p_account_number: account.accountNumber, p_bank_slug: account.bankSlug, p_account_name: account.accountName,
    });
  });

  it.each([
    ['ineligible', 'fallback'],
    ['limited', 'limited'],
    ['verification_required', 'verification_required'],
    ['invalid', 'invalid'],
  ])('does not call the provider for DB admission %s', async (status, returned) => {
    const { begin, provider, called } = setup({ svc_dva_begin: { status } });
    await expect(begin()).resolves.toEqual({ status: returned });
    expect(called()).toEqual(['svc_dva_begin']);
    expect(provider.createCustomer).not.toHaveBeenCalled();
  });

  it.each([
    { provider_domain: 'live' }, { provider_integration_id: 999 }, { bank_slug: 'titan-paystack' },
    { phone: '+2348100000001' }, { country: 'US' }, { email: 'NOT-AN-EMAIL' }, { first_name: 'Wrong' },
  ])('does not create for a mismatched reserved identity (%j)', async mismatch => {
    const { begin, provider } = setup({ svc_dva_begin: { ...admitted, ...mismatch } });
    await expect(begin()).resolves.toEqual({ status: 'review', accountId });
    expect(provider.createCustomer).not.toHaveBeenCalled();
  });

  it('does not repeat provider writes on replay, even with parallel begins', async () => {
    const { begin, rpc, provider, createDispatch } = setup();
    rpc.mockImplementationOnce(async () => ({ data: admitted, error: null }));
    rpc.mockImplementationOnce(async () => ({ data: { status: 'existing', account_id: accountId, account_status: 'pending' }, error: null }));
    const results = await Promise.all([begin(), begin()]);
    expect(results.map(result => result.status).sort()).toEqual(['active', 'pending']);
    expect(provider.createCustomer).toHaveBeenCalledTimes(1);
    expect(createDispatch).toHaveBeenCalledTimes(1);
  });

  it('does not resume provider writes for a paused account', async () => {
    const { begin, provider } = setup({ svc_dva_begin: { status: 'existing', account_id: accountId, account_status: 'paused' } });
    await expect(begin()).resolves.toEqual({ status: 'fallback' });
    expect(provider.createCustomer).not.toHaveBeenCalled();
  });

  it('stops before account create if customer code recording conflicts', async () => {
    const { begin, provider, called } = setup({ svc_dva_record_customer: { status: 'review' } });
    await expect(begin()).resolves.toEqual({ status: 'review', accountId });
    expect(called()).toEqual(['svc_dva_begin', 'svc_dva_fee_preflight', 'svc_dva_record_customer']);
    expect(provider.createAccount).not.toHaveBeenCalled();
  });

  it('never POSTs when the operation claim is denied after a provider pre-read', async () => {
    const { begin, createDispatch, called } = setup({ svc_dva_claim_provider_create: { status: 'unavailable' } });
    await expect(begin()).resolves.toEqual({ status: 'pending', accountId });
    expect(createDispatch).not.toHaveBeenCalled();
    expect(called()).toEqual(['svc_dva_begin', 'svc_dva_fee_preflight', 'svc_dva_record_customer', 'svc_dva_claim_provider_create']);
  });

  it('does not assign or repeat a provider mutation after an uncertain create', async () => {
    const { begin, createDispatch, provider, called } = setup();
    createDispatch.mockRejectedValueOnce(new Error('synthetic provider response lost'));
    await expect(begin()).resolves.toEqual({ status: 'pending', accountId });
    expect(createDispatch).toHaveBeenCalledTimes(1);
    expect(provider.createCustomer).toHaveBeenCalledTimes(1);
    expect(called()).toEqual(['svc_dva_begin', 'svc_dva_fee_preflight', 'svc_dva_record_customer', 'svc_dva_claim_provider_create']);
  });

  it('does not bind an unrelated provider account discovered before the operation claim', async () => {
    const { begin, provider, called } = setup();
    provider.createAccount.mockRejectedValueOnce(new TitanDvaProviderError('account_exists'));
    await expect(begin()).resolves.toEqual({ status: 'review', accountId });
    expect(called()).toEqual(['svc_dva_begin', 'svc_dva_fee_preflight', 'svc_dva_record_customer']);
  });

  it('does not expose the account number when rollout or consent changes before assignment', async () => {
    const { begin, called } = setup({ svc_dva_record_assignment: { status: 'paused', account_id: accountId } });
    await expect(begin()).resolves.toEqual({ status: 'fallback' });
    expect(called()).not.toContain('svc_dva_read_account');
  });

  it('does not expose the account number if read-side authorization changes after assignment', async () => {
    const { begin } = setup({ svc_dva_read_account: { status: 'ineligible' } });
    await expect(begin()).resolves.toEqual({ status: 'fallback' });
  });
});

describe('Titan DVA read-only provider recovery', () => {
  it('reads a provider account only after the durable create claim and never creates again', async () => {
    const { reconcile, called, provider } = setup();
    await expect(reconcile()).resolves.toMatchObject({ status: 'active', accountId });
    expect(called()).toEqual([
      'svc_dva_reconcile_identity', 'svc_dva_record_customer', 'svc_dva_record_assignment', 'svc_dva_read_account',
    ]);
    expect(provider.findCustomer).toHaveBeenCalledExactlyOnceWith(identity);
    expect(provider.fetchCustomerAccount).toHaveBeenCalledExactlyOnceWith(customer.customerCode, identity);
    expect(provider.createCustomer).not.toHaveBeenCalled();
    expect(provider.createAccount).not.toHaveBeenCalled();
  });

  it('does not bind an existing number if no operation was claimed', async () => {
    const { reconcile, provider, called } = setup({
      svc_dva_reconcile_identity: { ...recovered, provider_create_started_at: null },
    });
    await expect(reconcile()).resolves.toEqual({ status: 'pending', accountId });
    expect(provider.fetchCustomerAccount).not.toHaveBeenCalled();
    expect(provider.createAccount).not.toHaveBeenCalled();
    expect(called()).not.toContain('svc_dva_record_assignment');
  });

  it('keeps an uncertain customer creation pending when it cannot be found', async () => {
    const { reconcile, provider, called } = setup();
    provider.findCustomer.mockResolvedValueOnce(null);
    await expect(reconcile()).resolves.toEqual({ status: 'pending', accountId });
    expect(provider.createCustomer).not.toHaveBeenCalled();
    expect(called()).toEqual(['svc_dva_reconcile_identity']);
  });

  it('does not bind a customer code different from the durable record', async () => {
    const { reconcile, provider, called } = setup();
    provider.findCustomer.mockResolvedValueOnce({ id: 999, customerCode: 'CUS_other' });
    await expect(reconcile()).resolves.toEqual({ status: 'review', accountId });
    expect(called()).toEqual(['svc_dva_reconcile_identity']);
  });

  it('keeps a missing provider account pending after unknown assignment', async () => {
    const { reconcile, provider } = setup();
    provider.fetchCustomerAccount.mockResolvedValueOnce(null);
    await expect(reconcile()).resolves.toEqual({ status: 'pending', accountId });
    expect(provider.createAccount).not.toHaveBeenCalled();
  });

  it('records a recovered paused identity without showing account details', async () => {
    const { reconcile } = setup({
      svc_dva_reconcile_identity: { ...recovered, status: 'paused' },
      svc_dva_record_assignment: { status: 'paused', account_id: accountId },
    });
    await expect(reconcile()).resolves.toEqual({ status: 'fallback' });
  });

  it('denies tenant-mismatched recovery before contacting the provider', async () => {
    const { reconcile, provider } = setup({ svc_dva_reconcile_identity: { status: 'unavailable' } });
    await expect(reconcile()).resolves.toEqual({ status: 'fallback' });
    expect(provider.findCustomer).not.toHaveBeenCalled();
  });

  it('rejects a recovered account with a different provider identity', async () => {
    const { reconcile, provider, called } = setup();
    provider.fetchCustomerAccount.mockResolvedValueOnce({ ...account, integrationId: 999 });
    await expect(reconcile()).resolves.toEqual({ status: 'review', accountId });
    expect(called()).not.toContain('svc_dva_record_assignment');
  });
});
