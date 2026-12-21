import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { STAGING_APP_PROJECT_ID, STAGING_SUPABASE_URL } from '@/lib/staging-test-mode';
import { logger } from '@/lib/logger';
import { TitanDvaAccountService, type TitanDvaRpcClient } from '../account-service';
import { titanDvaStagingConfig } from '../config';
import { TitanDvaPaystack, type TitanDvaCustomerIdentity } from '../paystack';
import { withDvaReadyQaLostResponse } from '../ready-notice-qa';

const pinKey = 'TITAN_DVA_READY_QA_LOST_ACK_PIN';
const now = new Date('2026-12-21T18:00:00.000Z');
const scope = {businessId: '11111111-1111-4111-8111-111111111111', customerId: '22222222-2222-4222-8222-222222222222', phone: '+2348100000000'};
const integrationId = 1234;
const accountId = '33333333-3333-4333-8333-333333333333';
const challengeId = '44444444-4444-4444-8444-444444444444';
const identity: TitanDvaCustomerIdentity = {email: 'fixture@example.invalid', phone: scope.phone, firstName: 'Sample', lastName: 'Customer', emailVerified: true};
const customerCode = 'CUS_synthetic';
const customer = {id: 101, customer_code: customerCode, domain: 'test', integration: integrationId, email: identity.email, phone: scope.phone, dedicated_account: null};
const providers = [{provider_slug: 'test-bank'}];
const account = {
  id: 202, account_number: '1234567890', account_name: 'SYNTHETIC-ACCOUNT', active: true, assigned: true,
  bank: {slug: 'test-bank'}, currency: 'NGN', split_config: '{}', customer: {id: 101, customer_code: customerCode},
  assignment: {integration: integrationId, assignee_id: 101, assignee_type: 'Customer', expired: false},
};
const assigned = {id: 202, accountNumber: account.account_number, accountName: account.account_name, bankSlug: 'test-bank', customerCode, domain: 'test', integrationId};
const pin = {businessId: scope.businessId, customerId: scope.customerId, integrationId, expiresAt: '2026-12-21T19:00:00.000Z'};
const response = (data: unknown, status = 200) => new Response(JSON.stringify({status: status < 400, data}), {status});

beforeEach(() => {
  vi.useFakeTimers();
  vi.setSystemTime(now);
  vi.stubEnv('WAAIIO_ENVIRONMENT', 'staging');
  vi.stubEnv('VERCEL_PROJECT_ID', STAGING_APP_PROJECT_ID);
  vi.stubEnv('NEXT_PUBLIC_SUPABASE_URL', STAGING_SUPABASE_URL);
  vi.stubEnv('PAYSTACK_DVA_TEST_SECRET_KEY', ['rk_test','syntheticfixture'].join('_'));
  vi.stubEnv('PAYSTACK_DVA_TEST_INTEGRATION_ID', String(integrationId));
  vi.stubEnv('TITAN_DVA_EMAIL_HMAC_SECRET', 'synthetic-test-only-key-with-more-than-32-bytes');
  vi.stubEnv('PAYSTACK_DVA_TEST_WEBHOOK_SIGNING_SECRET', 'whsec_fixture_only');
  vi.stubEnv('TITAN_DVA_ENABLED', 'true');
  vi.stubEnv('TITAN_DVA_READY_NOTICES_ENABLED', 'true');
  vi.stubEnv('TITAN_DVA_STAGING_TEST_BUSINESS_ID', scope.businessId);
  vi.stubEnv(pinKey, JSON.stringify(pin));
  vi.spyOn(logger, 'info').mockImplementation(() => {});
});
afterEach(() => {vi.unstubAllEnvs(); vi.useRealTimers(); vi.restoreAllMocks();});

function fixture() {
  const config = titanDvaStagingConfig()!;
  const fetcher = vi.fn<typeof fetch>();
  const actual = new TitanDvaPaystack(config.provider, fetcher);
  const current = vi.fn(async () => true);
  const authorize = vi.fn(async () => true);
  const queueCreate = (result = () => response(account)) => fetcher.mockResolvedValueOnce(response([{integration: integrationId, domain: 'test'}]))
    .mockResolvedValueOnce(response(providers)).mockResolvedValueOnce(response(customer)).mockImplementationOnce(async () => result());
  const postCount = () => fetcher.mock.calls.filter(([url, init]) => new URL(String(url)).pathname === '/dedicated_account' && init?.method === 'POST').length;
  return {config, fetcher, actual, current, authorize, queueCreate, postCount,
    wrap: (testScope = scope) => withDvaReadyQaLostResponse(actual, config, testScope, current)};
}

describe('one scoped staging account-ready response-loss test', () => {
  it('withholds one real parsed assignment, then reads the same account without another POST', async () => {
    const f = fixture();
    f.queueCreate();
    const wrapped = f.wrap();
    await expect(wrapped.createAccount(customerCode, f.authorize, identity)).rejects.toMatchObject({code: 'provider_unavailable'});
    expect(f.authorize).toHaveBeenCalledTimes(1);
    expect(f.current).toHaveBeenCalledTimes(2);
    expect(f.postCount()).toBe(1);
    expect(logger.info).toHaveBeenCalledTimes(1);
    expect(logger.info).toHaveBeenCalledWith('[Titan DVA QA] Validated sandbox assignment response withheld for one controlled reconciliation test');
    f.fetcher.mockResolvedValueOnce(response({...customer,dedicated_account:account}));
    await expect(wrapped.fetchCustomerAccount(customerCode, identity)).resolves.toEqual(assigned);
    expect(f.postCount()).toBe(1);
  });

  it.each([
    ['missing', undefined], ['malformed', '{'], ['missing fields', '{}'], ['foreign business', JSON.stringify({...pin,businessId:accountId})],
    ['foreign customer', JSON.stringify({...pin,customerId:accountId})], ['foreign integration', JSON.stringify({...pin,integrationId:9999})],
    ['ambiguous extra field', JSON.stringify({...pin,extra:true})], ['expired', JSON.stringify({...pin,expiresAt:'2026-12-21T17:59:59.000Z'})],
    ['invalid date', JSON.stringify({...pin,expiresAt:'2026-02-30T18:00:00.000Z'})], ['unbounded', JSON.stringify({...pin,expiresAt:'2026-12-22T00:00:00.000Z'})],
  ])('preserves ordinary assignment for %s pin', async (_label, raw) => {
    const f = fixture();
    vi.stubEnv(pinKey, raw);
    f.queueCreate();
    const wrapped = f.wrap();
    expect(wrapped).toBe(f.actual);
    await expect(wrapped.createAccount(customerCode,f.authorize,identity)).resolves.toEqual(assigned);
    expect(f.current).not.toHaveBeenCalled();
    expect(logger.info).not.toHaveBeenCalled();
    expect(f.postCount()).toBe(1);
  });

  it.each([
    ['WAAIIO_ENVIRONMENT','production'], ['VERCEL_PROJECT_ID','other-project'], ['NEXT_PUBLIC_SUPABASE_URL','https://foreign.invalid'],
    ['PAYSTACK_DVA_TEST_INTEGRATION_ID','9999'], ['PAYSTACK_DVA_TEST_SECRET_KEY',['rk_test','differentfixture'].join('_')],
    ['TITAN_DVA_ENABLED','false'], ['TITAN_DVA_READY_NOTICES_ENABLED','false'], ['TITAN_DVA_STAGING_TEST_BUSINESS_ID',accountId],
  ])('never arms when current environment/authority differs: %s', async (key, value) => {
    const f = fixture();
    vi.stubEnv(key,value);
    f.queueCreate();
    expect(f.wrap()).toBe(f.actual);
    await expect(f.wrap().createAccount(customerCode,f.authorize,identity)).resolves.toEqual(assigned);
    expect(f.current).not.toHaveBeenCalled();
    expect(logger.info).not.toHaveBeenCalled();
  });

  it.each(['revoked','expired','new pin','stage changed','scope unavailable','scope read failed'])(
    'returns the real provider assignment when the authorization becomes %s during POST', async (change) => {
      const f = fixture();
      f.queueCreate(() => {
        if (change === 'revoked') vi.stubEnv(pinKey, undefined);
        if (change === 'expired') vi.setSystemTime(new Date(pin.expiresAt));
        if (change === 'new pin') vi.stubEnv(pinKey, JSON.stringify({...pin,expiresAt:'2026-12-21T19:30:00.000Z'}));
        if (change === 'stage changed') vi.stubEnv('WAAIIO_ENVIRONMENT','production');
        if (change === 'scope unavailable') f.current.mockResolvedValueOnce(false);
        if (change === 'scope read failed') f.current.mockRejectedValueOnce(new Error('unavailable'));
        return response(account);
      });
      await expect(f.wrap().createAccount(customerCode,f.authorize,identity)).resolves.toEqual(assigned);
      expect(f.authorize).toHaveBeenCalledTimes(1);
      expect(f.postCount()).toBe(1);
      expect(logger.info).not.toHaveBeenCalled();
    },
  );

  it('rechecks the fixed expiry after the final private scope read itself', async () => {
    const f = fixture();
    f.queueCreate();
    f.current.mockResolvedValueOnce(true).mockImplementationOnce(async () => {
      vi.setSystemTime(new Date(pin.expiresAt));
      return true;
    });
    await expect(f.wrap().createAccount(customerCode,f.authorize,identity)).resolves.toEqual(assigned);
    expect(f.current).toHaveBeenCalledTimes(2);
    expect(f.postCount()).toBe(1);
    expect(logger.info).not.toHaveBeenCalled();
  });

  it('does not wrap a live provider or intercept normal customer creation', async () => {
    const f = fixture();
    const liveFetcher = vi.fn<typeof fetch>();
    const live = new TitanDvaPaystack({domain:'live',integrationId,secretKey:['sk_live','syntheticfixture'].join('_')},liveFetcher);
    expect(withDvaReadyQaLostResponse(live,f.config,scope,f.current)).toBe(live);
    expect(liveFetcher).not.toHaveBeenCalled();
    f.fetcher.mockResolvedValueOnce(response([{integration:integrationId,domain:'test'}]))
      .mockResolvedValueOnce(response(providers)).mockResolvedValueOnce(response(null,404))
      .mockResolvedValueOnce(response(customer)).mockResolvedValueOnce(response(customer));
    await expect(f.wrap().createCustomer(identity)).resolves.toEqual({id:101,customerCode});
    expect(f.fetcher.mock.calls.filter(([url,init])=>new URL(String(url)).pathname==='/customer'&&init?.method==='POST')).toHaveLength(1);
    expect(f.postCount()).toBe(0);
    expect(f.current).not.toHaveBeenCalled();
    expect(logger.info).not.toHaveBeenCalled();
  });

  it('does not arm for a stale private session, an unverified recipient, or a denied claim', async () => {
    const f = fixture();
    f.current.mockResolvedValueOnce(false);
    f.queueCreate();
    await expect(f.wrap().createAccount(customerCode,f.authorize,identity)).resolves.toEqual(assigned);
    expect(logger.info).not.toHaveBeenCalled();
    const denied = fixture();
    denied.authorize.mockResolvedValueOnce(false);
    denied.queueCreate();
    await expect(denied.wrap().createAccount(customerCode,denied.authorize,identity)).rejects.toMatchObject({code:'dispatch_denied'});
    expect(denied.postCount()).toBe(0);
    const other = fixture();
    other.fetcher.mockResolvedValueOnce(response([{integration:integrationId,domain:'test'}]))
      .mockResolvedValueOnce(response(providers)).mockResolvedValueOnce(response({...customer,phone:'+2348100000001'}))
      .mockResolvedValueOnce(response(account));
    await expect(other.wrap().createAccount(customerCode,other.authorize,{...identity,phone:'+2348100000001'})).resolves.toEqual(assigned);
    expect(other.current).not.toHaveBeenCalled();
    expect(logger.info).not.toHaveBeenCalled();
  });

  it.each([
    ['non-2xx', () => response({},503),'provider_unavailable'],
    ['false 2xx', () => new Response(JSON.stringify({status:false,data:account})),'invalid_response'],
    ['invalid JSON', () => new Response('not JSON'),'invalid_response'],
    ['unready', () => response({...account,active:false}),'not_ready'],
    ['wrong integration', () => response({...account,assignment:{...account.assignment,integration:9999}}),'identity_mismatch'],
  ] as const)('preserves the actual adapter failure for %s with no deliberate loss', async (_label,result,code) => {
    const f = fixture();
    f.queueCreate(result);
    await expect(f.wrap().createAccount(customerCode,f.authorize,identity)).rejects.toMatchObject({code});
    expect(f.postCount()).toBe(1);
    expect(logger.info).not.toHaveBeenCalled();
  });

  it('uses original durable begin/reconciliation RPCs, not fake pending or repeated creation', async () => {
    const f = fixture();
    f.fetcher.mockResolvedValueOnce(response([{integration:integrationId,domain:'test'}]))
      .mockResolvedValueOnce(response(providers)).mockResolvedValueOnce(response(customer))
      .mockResolvedValueOnce(response(providers)).mockResolvedValueOnce(response(customer)).mockResolvedValueOnce(response(account))
      .mockResolvedValueOnce(response({...customer,dedicated_account:account})).mockResolvedValueOnce(response({...customer,dedicated_account:account}));
    const admitted = {status:'created', account_id:accountId, first_name:identity.firstName,last_name:identity.lastName,email:identity.email,phone:identity.phone,country:'NG',bank_slug:'test-bank',provider_domain:'test',provider_integration_id:integrationId};
    const responses: Record<string,unknown> = {
      svc_dva_begin:admitted, svc_dva_fee_preflight:{ready:true}, svc_dva_record_customer:{status:'recorded',account_id:accountId},
      svc_dva_claim_provider_create:{status:'claimed',account_id:accountId},
      svc_dva_reconcile_identity:{...admitted,status:'pending',paystack_customer_code:customerCode,provider_create_started_at:now.toISOString()},
      svc_dva_record_assignment:{status:'active',account_id:accountId},
      svc_dva_read_account:{status:'active',account_id:accountId,account_number:account.account_number,account_name:account.account_name,bank_slug:'test-bank'},
    };
    const rpc = vi.fn<TitanDvaRpcClient['rpc']>(async (name) => ({data:responses[name],error:null}));
    const service = new TitanDvaAccountService({rpc}, f.wrap(), f.config.emailHmacSecret);
    const consent = {decision:'agree' as const,version:'fixture',renderedText:'Synthetic consent',inboundMessageId:'wamid.synthetic'};
    await expect(service.begin(scope,challengeId,identity.firstName,identity.lastName,consent)).resolves.toEqual({status:'pending',accountId});
    expect(rpc.mock.calls.map(([name]) => name)).not.toContain('svc_dva_record_assignment');
    responses.svc_dva_begin = {status:'existing',account_id:accountId,account_status:'pending'};
    await expect(service.begin(scope,challengeId,identity.firstName,identity.lastName,consent)).resolves.toEqual({status:'pending',accountId});
    await expect(service.reconcile(scope,accountId)).resolves.toMatchObject({status:'active',accountId});
    expect(rpc.mock.calls.filter(([name]) => name==='svc_dva_claim_provider_create')).toHaveLength(1);
    expect(rpc.mock.calls.filter(([name]) => name==='svc_dva_record_assignment')).toHaveLength(1);
    expect(f.postCount()).toBe(1);
    expect(logger.info).toHaveBeenCalledTimes(1);
  });
});
