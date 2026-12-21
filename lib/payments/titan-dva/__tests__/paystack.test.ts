import { describe, expect, it, vi } from 'vitest';
import {
  TitanDvaPaystack,
  TitanDvaProviderError,
  type TitanDvaChargeExpectation,
  type TitanDvaCustomerIdentity,
} from '../paystack';

const testKey = ['sk_test', 'syntheticfixture'].join('_');
const restrictedTestKey = ['rk_test', 'syntheticfixture'].join('_');
const liveKey = ['sk_live', 'syntheticfixture'].join('_');
const restrictedLiveKey = ['rk_live', 'syntheticfixture'].join('_');
const testKeys = [testKey, restrictedTestKey];
const integrationId = 1234;
const customerCode = 'CUS_synthetic';
const identity: TitanDvaCustomerIdentity = {
  email: 'fixture@example.invalid',
  phone: '+2348100000000',
  firstName: 'Sample',
  lastName: 'Customer',
  emailVerified: true,
};

const scopedCustomer = {
  id: 101,
  customer_code: customerCode,
  domain: 'test',
  integration: integrationId,
  email: identity.email,
  phone: identity.phone,
  dedicated_account: null,
};

const providers = [{ provider_slug: 'titan-paystack', bank_name: 'Paystack-Titan' }];
const accountNumber = '1234567890';

const account = {
  id: 202,
  account_number: accountNumber,
  account_name: 'SYNTHETIC-ACCOUNT',
  active: true,
  assigned: true,
  bank: { slug: 'test-bank' },
  currency: 'NGN',
  split_config: '{}',
  customer: { id: 101, customer_code: customerCode },
  assignment: {
    integration: integrationId,
    assignee_id: 101,
    assignee_type: 'Customer',
    expired: false,
  },
};

const charge: TitanDvaChargeExpectation = {
  transactionId: '303',
  reference: 'synthetic-dva-payment',
  domain: 'test',
  amountKobo: 1234500,
  feeKobo: 12345,
  customerCode,
  accountNumber,
};

const verifiedCharge = {
  id: 303,
  domain: 'test',
  status: 'success',
  reference: charge.reference,
  amount: charge.amountKobo,
  fees: charge.feeKobo,
  currency: 'NGN',
  channel: 'dedicated_nuban',
  customer: { customer_code: customerCode, email: identity.email },
  authorization: {
    channel: 'dedicated_nuban',
    receiver_bank_account_number: accountNumber,
    sender_bank_account_number: 'XXXXXX1234',
  },
  metadata: { receiver_account_number: accountNumber },
  split: {},
  subaccount: {},
  fees_split: null,
  paid_at: '2026-12-19T14:00:00.000Z',
  paidAt: '2026-12-19T14:00:00.000Z',
};

function response(data: unknown, status = 200, code?: string): Response {
  return new Response(JSON.stringify({ status: status < 400, data, ...(code ? { code } : {}) }), { status });
}

function mockClient(domain: 'test' | 'live' = 'test', secretKey = domain === 'test' ? testKey : liveKey) {
  const request = vi.fn<typeof fetch>();
  request.mockResolvedValueOnce(response([{ integration: integrationId, domain }]));
  const client = new TitanDvaPaystack({
    domain, integrationId, secretKey,
  }, request);
  return { client, request };
}

function calledPath(request: ReturnType<typeof vi.fn<typeof fetch>>, index: number): string {
  return new URL(String(request.mock.calls[index][0])).pathname;
}

function body(request: ReturnType<typeof vi.fn<typeof fetch>>, index: number): unknown {
  return JSON.parse(String(request.mock.calls[index][1]?.body));
}

describe('Titan DVA isolated Paystack boundary', () => {
  it('rejects a live key in test mode and never calls a provider', () => {
    const request = vi.fn<typeof fetch>();
    expect(() => new TitanDvaPaystack({ domain: 'test', integrationId, secretKey: liveKey }, request))
      .toThrow('configuration');
    expect(request).not.toHaveBeenCalled();
  });

  it('rejects a missing or invalid explicit integration binding', () => {
    expect(() => new TitanDvaPaystack({ domain: 'test', integrationId: 0, secretKey: testKey }))
      .toThrow('configuration');
  });

  it.each(testKeys)('uses authenticated integration and provider availability evidence (key case %#)', async (key) => {
    const { client, request } = mockClient('test', key);
    request.mockResolvedValueOnce(response(providers));

    await expect(client.checkAvailability()).resolves.toBe(true);
    expect(calledPath(request, 0)).toBe('/customer');
    expect(calledPath(request, 1)).toBe('/dedicated_account/available_providers');
    expect(request.mock.calls[0][1]).toMatchObject({
      headers: { Authorization: `Bearer ${key}` },
      redirect: 'error',
      cache: 'no-store',
    });
    expect(request.mock.calls.every(([, init]) => new Headers(init?.headers).get('Authorization') === `Bearer ${key}`)).toBe(true);
  });

  it.each([
    ['test', restrictedLiveKey], ['live', restrictedLiveKey], ['live', restrictedTestKey],
    ['live', testKey], ['test', 'pk_test_fixture'], ['test', 'rk_test_'],
    ['test', 'rk_test_bad_suffix'], ['test', 'RK_test_fixture'], ['test', 'rk_test_fixture\n'],
    ['test', 'sk_test_fixture\r\n'], ['test', 'rk_test_fixture\u2028'], ['test', 'rk_test_fixture\u0000'],
    ['live', `${liveKey}\n`],
  ] as const)('rejects wrong-domain or malformed credentials (case %#)', (domain, secretKey) => {
    const request = vi.fn<typeof fetch>();
    expect(() => new TitanDvaPaystack({ domain, integrationId, secretKey }, request)).toThrow('configuration');
    expect(request).not.toHaveBeenCalled();
  });

  it.each([
    [response([], 403, 'permission_denied'), 'provider_rejected'],
    [response([{ integration: integrationId + 1, domain: 'test' }]), 'identity_mismatch'],
  ] as const)('restricted-key scope or identity failure prevents account dispatch (case %#)', async (scope, code) => {
    const request = vi.fn<typeof fetch>().mockResolvedValueOnce(scope);
    const client = new TitanDvaPaystack({ domain: 'test', integrationId, secretKey: restrictedTestKey }, request);
    const authorize = vi.fn(async () => true);
    await expect(client.createAccount(customerCode, authorize, identity)).rejects.toMatchObject({ code });
    expect(authorize).not.toHaveBeenCalled();
    expect(request).toHaveBeenCalledTimes(1);
    expect(request.mock.calls[0][1]?.method).toBe('GET');
  });

  it.each([
    { list: [] },
    { list: [{ integration: integrationId + 1, domain: 'test' }] },
    { list: [{ integration: integrationId, domain: 'live' }] },
    { list: [{ domain: 'test' }] },
  ])('fails closed for missing or inconsistent integration identity (case %#)', async ({ list }) => {
    const request = vi.fn<typeof fetch>().mockResolvedValueOnce(response(list));
    const client = new TitanDvaPaystack({ domain: 'test', integrationId, secretKey: testKey }, request);
    await expect(client.checkAvailability()).rejects.toMatchObject({ code: 'identity_mismatch' });
    expect(request).toHaveBeenCalledTimes(1);
  });

  it.each(testKeys)('treats feature-unavailable as ineligible and never creates a customer (key case %#)', async (key) => {
    const { client, request } = mockClient('test', key);
    request.mockResolvedValueOnce(response([], 403, 'feature_unavailable'));
    await expect(client.createCustomer(identity)).rejects.toMatchObject({ code: 'ineligible' });
    expect(request).toHaveBeenCalledTimes(2);
    expect(request.mock.calls.every(([, init]) => init?.method === 'GET')).toBe(true);
  });

  it('does not fall back to Wema or accept a test-only bank for the explicitly scoped live client', async () => {
    const { client, request } = mockClient('live');
    request.mockResolvedValueOnce(response([{ provider_slug: 'wema-bank' }, { provider_slug: 'test-bank' }]));
    await expect(client.checkAvailability()).resolves.toBe(false);
    expect(request).toHaveBeenCalledTimes(2);
  });

  it.each(testKeys)('distinguishes unexpected 403 and malformed success from a disabled provider (key case %#)', async (key) => {
    const { client, request } = mockClient('test', key);
    request.mockResolvedValueOnce(response([], 403, 'permission_denied'));
    await expect(client.checkAvailability()).rejects.toMatchObject({ code: 'provider_rejected' });

    const other = mockClient('test', key);
    other.request.mockResolvedValueOnce(response(null));
    await expect(other.client.checkAvailability()).rejects.toMatchObject({ code: 'invalid_response' });
  });

  it('finds exact verified customer by email and phone without changing names', async () => {
    const { client, request } = mockClient();
    request.mockResolvedValueOnce(response({ ...scopedCustomer, phone: '08100000000', first_name: 'Old' }));
    await expect(client.findCustomer(identity)).resolves.toEqual({ id: 101, customerCode });
    expect(request.mock.calls[1][1]?.method).toBe('GET');
    expect(request).toHaveBeenCalledTimes(2);
  });

  it.each([
    { phone: '+2348100000001' },
    { international_format_phone: '+2348100000001' },
    { email: 'another@example.invalid' },
    { integration: integrationId + 1 },
    { domain: 'live' },
  ])('refuses an existing mismatched customer (case %#)', async (changes) => {
    const { client, request } = mockClient();
    request.mockResolvedValueOnce(response({ ...scopedCustomer, ...changes }));
    await expect(client.findCustomer(identity)).rejects.toMatchObject({ code: 'identity_mismatch' });
  });

  it('does not invoke Paystack for unverified or malformed consent identity', async () => {
    const { client, request } = mockClient();
    await expect(client.createCustomer({ ...identity, emailVerified: false } as unknown as TitanDvaCustomerIdentity))
      .rejects.toMatchObject({ code: 'invalid_input' });
    await expect(client.createCustomer({ ...identity, phone: '0800123' }))
      .rejects.toMatchObject({ code: 'invalid_input' });
    expect(request).not.toHaveBeenCalled();
  });

  it('exposes a missing customer only for an explicit 404 and does not treat null success as missing', async () => {
    const { client, request } = mockClient();
    request.mockResolvedValueOnce(response(null, 404)).mockResolvedValueOnce(response(null));
    await expect(client.findCustomer(identity)).resolves.toBeNull();
    await expect(client.findCustomer(identity)).rejects.toMatchObject({ code: 'invalid_response' });
  });

  it.each(testKeys)('creates a customer once, with only verified identity fields, and independently re-fetches the phone (key case %#)', async (key) => {
    const { client, request } = mockClient('test', key);
    request.mockResolvedValueOnce(response(providers))
      .mockResolvedValueOnce(response(null, 404))
      .mockResolvedValueOnce(response({ id: 101, integration: integrationId, domain: 'test', customer_code: customerCode }))
      .mockResolvedValueOnce(response(scopedCustomer));
    await expect(client.createCustomer(identity)).resolves.toEqual({ id: 101, customerCode });
    expect(calledPath(request, 3)).toBe('/customer');
    expect(body(request, 3)).toEqual({
      email: identity.email, first_name: identity.firstName, last_name: identity.lastName, phone: identity.phone,
    });
    expect(calledPath(request, 4)).toBe(`/customer/${customerCode}`);
    expect(request.mock.calls.filter(call => call[1]?.method === 'POST')).toHaveLength(1);
    expect(request.mock.calls.every(([, init]) => new Headers(init?.headers).get('Authorization') === `Bearer ${key}`)).toBe(true);
  });

  it('never sends another create after an uncertain customer write; redacts provider errors', async () => {
    const { client, request } = mockClient();
    request.mockResolvedValueOnce(response(providers))
      .mockResolvedValueOnce(response(null, 404))
      .mockRejectedValueOnce(new Error(`private data ${testKey} ${identity.email}`));
    const failure = await client.createCustomer(identity).catch((error: unknown) => error);
    expect(failure).toBeInstanceOf(TitanDvaProviderError);
    expect(failure).toMatchObject({ code: 'provider_unavailable' });
    expect(String(failure)).not.toContain(testKey);
    expect(String(failure)).not.toContain(identity.email);
    expect(request.mock.calls.filter(call => call[1]?.method === 'POST')).toHaveLength(1);
  });

  it.each(testKeys)('creates directly with test-bank and no split or other customer fields (key case %#)', async (key) => {
    const { client, request } = mockClient('test', key);
    request.mockResolvedValueOnce(response(providers))
      .mockResolvedValueOnce(response(scopedCustomer))
      .mockResolvedValueOnce(response(account));

    const authorize = vi.fn(async () => true);
    await expect(client.createAccount(customerCode, authorize, identity)).resolves.toEqual({
      id: 202, accountNumber, accountName: account.account_name, bankSlug: 'test-bank',
      customerCode, domain: 'test', integrationId,
    });
    expect(calledPath(request, 3)).toBe('/dedicated_account');
    expect(body(request, 3)).toEqual({ customer: customerCode, preferred_bank: 'test-bank' });
    expect(authorize).toHaveBeenCalledTimes(1);
    expect(request.mock.calls.filter(([, init]) => init?.method === 'POST')).toHaveLength(1);
    expect(request.mock.calls.every(([, init]) => new Headers(init?.headers).get('Authorization') === `Bearer ${key}`)).toBe(true);
  });

  it('obtains the one-time dispatch claim after proving no existing provider account', async () => {
    const { client, request } = mockClient();
    request.mockResolvedValueOnce(response(providers))
      .mockResolvedValueOnce(response(scopedCustomer));
    const authorize = vi.fn(async () => {
      expect(request).toHaveBeenCalledTimes(3);
      return false;
    });
    await expect(client.createAccount(customerCode, authorize, identity)).rejects.toMatchObject({ code: 'dispatch_denied' });
    expect(authorize).toHaveBeenCalledTimes(1);
    expect(request.mock.calls.every(call => call[1]?.method === 'GET')).toBe(true);
  });

  it('refuses a changed provider phone before claiming direct create', async () => {
    const { client, request } = mockClient();
    request.mockResolvedValueOnce(response(providers))
      .mockResolvedValueOnce(response({ ...scopedCustomer, phone: '+2348100000001' }));
    const authorize = vi.fn(async () => true);
    await expect(client.createAccount(customerCode, authorize, identity)).rejects.toMatchObject({ code: 'identity_mismatch' });
    expect(authorize).not.toHaveBeenCalled();
    expect(request.mock.calls.every(call => call[1]?.method === 'GET')).toBe(true);
  });

  it('refuses a changed provider email on recovery read', async () => {
    const { client, request } = mockClient();
    request.mockResolvedValueOnce(response({ ...scopedCustomer, email: 'another@example.invalid', dedicated_account: account }));
    await expect(client.fetchCustomerAccount(customerCode, identity)).rejects.toMatchObject({ code: 'identity_mismatch' });
    expect(request.mock.calls.every(call => call[1]?.method === 'GET')).toBe(true);
  });

  it('refuses to silently reuse an existing account during a create', async () => {
    const { client, request } = mockClient();
    request.mockResolvedValueOnce(response(providers))
      .mockResolvedValueOnce(response({ ...scopedCustomer, dedicated_account: account }));
    const authorize = vi.fn(async () => true);
    await expect(client.createAccount(customerCode, authorize, identity)).rejects.toMatchObject({ code: 'account_exists' });
    expect(authorize).not.toHaveBeenCalled();
    expect(request.mock.calls.every(call => call[1]?.method === 'GET')).toBe(true);
  });

  it.each(testKeys)('reads customer-account assignment after uncertain create without another POST (key case %#)', async (key) => {
    const { client, request } = mockClient('test', key);
    request.mockResolvedValueOnce(response(providers))
      .mockResolvedValueOnce(response(scopedCustomer))
      .mockResolvedValueOnce(response({}, 503))
      .mockResolvedValueOnce(response({ ...scopedCustomer, dedicated_account: account }));
    await expect(client.createAccount(customerCode, async () => true, identity)).rejects.toMatchObject({ code: 'provider_unavailable' });
    await expect(client.fetchCustomerAccount(customerCode)).resolves.toMatchObject({ id: 202, accountNumber });
    expect(request.mock.calls.filter(call => call[1]?.method === 'POST')).toHaveLength(1);
    expect(request.mock.calls.every(([, init]) => new Headers(init?.headers).get('Authorization') === `Bearer ${key}`)).toBe(true);
  });

  it.each([
    { active: false },
    { assigned: false },
    { bank: { slug: 'titan-paystack' } },
    { currency: 'USD' },
    { split_config: '{"subaccount":"ACCT_synthetic"}' },
    { split: { code: 'SPL_synthetic' } },
    { assignment: { ...account.assignment, integration: integrationId + 1 } },
    { assignment: { ...account.assignment, assignee_id: 999 } },
    { assignment: { ...account.assignment, expired: true } },
    { customer: { id: 101, customer_code: 'CUS_another' } },
  ])('refuses unready, split or foreign provider assignment (case %#)', async (changes) => {
    const { client, request } = mockClient();
    request.mockResolvedValueOnce(response({ ...scopedCustomer, dedicated_account: { ...account, ...changes } }));
    await expect(client.fetchCustomerAccount(customerCode)).rejects.toBeInstanceOf(TitanDvaProviderError);
  });

  it('requeries with explicit test-bank slug and does not interpret the provider ack as a credit', async () => {
    const { client, request } = mockClient();
    request.mockResolvedValueOnce(response(undefined));
    await expect(client.requeryAccount(accountNumber, '2026-12-19')).resolves.toBeUndefined();
    const url = new URL(String(request.mock.calls[1][0]));
    expect(url.pathname).toBe('/dedicated_account/requery');
    expect(Object.fromEntries(url.searchParams)).toEqual({
      account_number: accountNumber, provider_slug: 'test-bank', date: '2026-12-19',
    });
  });

  it.each(testKeys)('verifies exact DVA credit and keeps only immutable receipt facts (key case %#)', async (key) => {
    const { client, request } = mockClient('test', key);
    request.mockResolvedValueOnce(response(verifiedCharge));
    await expect(client.verifyCharge(charge)).resolves.toEqual({
      ...charge, paidAt: '2026-12-19T14:00:00.000Z',
    });
    expect(calledPath(request, 1)).toBe('/transaction/verify/synthetic-dva-payment');
    expect(request.mock.calls.every(([, init]) => new Headers(init?.headers).get('Authorization') === `Bearer ${key}`)).toBe(true);
  });

  it('matches a canonical unsigned 64-bit string without rounding', async () => {
    const { client, request } = mockClient();
    const id = '18446744073709551615';
    request.mockResolvedValueOnce(response({ ...verifiedCharge, id }));
    await expect(client.verifyCharge({ ...charge, transactionId: id })).resolves.toMatchObject({ transactionId: id });
  });

  it.each([
    { id: Number.MAX_SAFE_INTEGER + 1 },
    { id: 304 },
    { domain: 'live' },
    { integration: integrationId + 1 },
    { status: 'failed' },
    { reference: 'other' },
    { currency: 'USD' },
    { currency: null },
    { amount: charge.amountKobo + 1 },
    { amount: String(charge.amountKobo) },
    { fees: charge.feeKobo + 1 },
    { fees: null },
    { fees: -1 },
    { customer: { customer_code: 'CUS_another' } },
    { channel: 'bank_transfer' },
    { authorization: { ...verifiedCharge.authorization, channel: 'card' } },
    { authorization: { ...verifiedCharge.authorization, receiver_bank_account_number: '1234567891' } },
    { metadata: { receiver_account_number: '1234567891' } },
    { authorization: { channel: 'dedicated_nuban' }, metadata: null },
    { split: { shares: { integration: 100 } } },
    { subaccount: { code: 'ACCT_synthetic' } },
    { fees_split: { integration: 1 } },
    { connect: { id: 100 } },
    { paid_at: 'invalid' },
    { paidAt: '2026-12-19T14:01:00.000Z' },
  ])('fails closed if verified receipt differs (case %#)', async (changes) => {
    const { client, request } = mockClient();
    request.mockResolvedValueOnce(response({ ...verifiedCharge, ...changes }));
    await expect(client.verifyCharge(charge)).rejects.toMatchObject({ code: 'charge_mismatch' });
  });

  it('fails without provider retry on network loss or malformed verification success', async () => {
    const { client, request } = mockClient();
    request.mockRejectedValueOnce(new Error('internal provider error'));
    await expect(client.verifyCharge(charge)).rejects.toMatchObject({ code: 'provider_unavailable' });
    expect(request).toHaveBeenCalledTimes(2);

    const other = mockClient();
    other.request.mockResolvedValueOnce(new Response('not JSON', { status: 200 }));
    await expect(other.client.verifyCharge(charge)).rejects.toMatchObject({ code: 'invalid_response' });
  });
});
