import { describe, expect, it, vi, beforeEach, afterEach } from 'vitest';
import type { DvaEntryRequest } from '../account-entry';
import type { BotSession } from '../../bot-types';
import type { SupabaseClient } from '@supabase/supabase-js';
import type { MessageSender } from '@/lib/channels/message-sender';

const mocks = vi.hoisted(() => ({
  enabled: true, readAccount: vi.fn(), reconcile: vi.fn(), issueEmailChallenge: vi.fn(), verifyEmailChallenge: vi.fn(),
  begin: vi.fn(), withdrawConsent: vi.fn(), email: vi.fn(),
}));
vi.mock('@/lib/payments/titan-dva/config', () => ({
  titanDvaEntryEnabled: () => mocks.enabled,
  titanDvaStagingConfig: () => ({ provider: { domain: 'test', integrationId: 123, secretKey: 'synthetic' }, emailHmacSecret: 'synthetic' }),
}));
vi.mock('@/lib/payments/titan-dva/account-service', () => ({
  TitanDvaAccountService: class {
    readAccount = mocks.readAccount;
    reconcile = mocks.reconcile;
    issueEmailChallenge = mocks.issueEmailChallenge;
    verifyEmailChallenge = mocks.verifyEmailChallenge;
    begin = mocks.begin;
    withdrawConsent = mocks.withdrawConsent;
  },
}));
vi.mock('@/lib/payments/titan-dva/paystack', () => ({ TitanDvaPaystack: class {} }));
vi.mock('@/lib/encryption', () => ({
  encryptToken: (text: string) => 'iv:tag:' + Buffer.from(text).toString('hex'),
  decryptStoredToken: (text: string) => Buffer.from(text.split(':')[2], 'hex').toString(),
  isEncryptedToken: (text: string) => text.startsWith('iv:tag:'),
}));
vi.mock('resend', () => ({
  Resend: class { emails = { send: mocks.email }; },
}));
import * as readyNotice from '@/lib/payments/titan-dva/ready-notice';
import * as readyQa from '@/lib/payments/titan-dva/ready-notice-qa';
import { dvaAccountMenuRow, dvaPaidOrderOffer, dvaCheckoutHint, handleDvaAccountEntry } from '../account-entry';

const shopId = '11111111-1111-4111-8111-111111111111';
const customerId = '22222222-2222-4222-8222-222222222222';
const sessionId = '33333333-3333-4333-8333-333333333333';
const channelId = '44444444-4444-4444-8444-444444444444';
const orderId = '55555555-5555-4555-8555-555555555555';
const phone = '2348100000000';
const email = 'sample@merchant.com';
const code = '654321';
const account = { status: 'active', accountId: 'account', accountNumber: '1234567890',
  accountName: 'Synthetic account', bankSlug: 'test-bank' };
const scope = { businessId: shopId, customerId, phone: '+' + phone };

function setup() {
  let session: BotSession = {
    id: sessionId, whatsapp_number: phone, user_id: customerId, business_id: shopId,
    current_step: 'my_account_menu', session_data: { _inbound_channel_id: channelId }, conversation_log: [],
    version: 2, is_active: true, expires_at: new Date(Date.now()+60_000).toISOString(),
  };
  let binding = 1;
  let eligible = true;
  let feeReady = true;
  let attempt = true;
  let paid = true;
  let missingAccount = true;
  const reads = vi.fn((name: string) => {
    if (name === 'get_shared_conversation') return { data: { version: binding, business_id: shopId, session: structuredClone(session) }, error: null };
    if (name === 'get_bot_context') return { data: { session: structuredClone(session) }, error: null };
    if (name === 'svc_dva_fee_preflight') return { data: {ready: feeReady}, error: null };
    if (name === 'svc_dva_eligibility') return { data: { available: eligible, can_enroll: eligible && feeReady }, error: null };
    if (name === 'svc_dva_read_account') return { data: { status: missingAccount ? 'missing' : 'active' }, error: null };
    throw new Error(name);
  });
  const cas = vi.fn((args: { p_expected_version: number; p_current_step: string; p_session_data: Record<string, unknown> }) => {
    if (args.p_expected_version !== session.version) return { data: { success: false }, error: null };
    session = { ...session, version: session.version+1, current_step: args.p_current_step, session_data: structuredClone(args.p_session_data) };
    return { data: { success: true, version: session.version }, error: null };
  });
  const profile = vi.fn(() => ({ data: { first_name: 'Sample', last_name: 'Customer' }, error: null }));
  const rpc = vi.fn(async (name: string, args: never) => name === 'update_session_cas' ? cas(args) : reads(name));
  const from = vi.fn((table: string) => {
    const query = { select: vi.fn(), eq: vi.fn(), limit: vi.fn(), not: vi.fn(), gte: vi.fn(), maybeSingle: vi.fn(async () => {
      if (table === 'profiles') return profile();
      if (table === 'orders') return { data: { id: orderId, total_amount: 1000 }, error: null };
      if (table === 'payments') return { data: paid ? { id: 'payment' } : null, error: null };
      return { data: attempt ? { id: 'attempt' } : null, error: null };
    }) };
    for (const method of [query.select,query.eq,query.limit,query.not,query.gte]) method.mockReturnValue(query);
    return query;
  });
  const db = { rpc, from } as unknown as SupabaseClient;
  const sender = { bindBusiness: vi.fn(), sendText: vi.fn(async (): Promise<{success?:boolean;messageId?:string}> => ({ success: true })),
    sendButtons: vi.fn(async (_msg: { to: string; body: string; buttons: Array<{ id: string; title: string }> }) => ({ success: true })),
    sendList: vi.fn(async (_msg: { to: string; items: Array<{ title: string; postbackText: string }> }) => ({ success: true })),
  };
  const resumeMenu = vi.fn(async () => {});
  const navigate = vi.fn(async () => {});
  const allowed = vi.fn(async () => true);
  const request = async (text: string, messageType = 'text', overrides: Partial<DvaEntryRequest> = {}) => {
    await handleDvaAccountEntry({ db, sender: sender as unknown as MessageSender, session: structuredClone(session), from: phone,
      text, messageType, messageId: 'wamid.synthetic', tappedMessageId: 'sent-message', channelId, sharedVersion: binding,
      shopName: 'Synthetic shop', allowed, resumeMenu, navigate, ...overrides });
  };
  const open = () => request(`dva:open:${shopId}:${sessionId}`, 'list');
  const draft = () => session.session_data._titan_dva;
  return { db, rpc, cas, from, sender, reads, profile, request, open, draft, allowed, resumeMenu, navigate,
    session: () => structuredClone(session), setBinding: (v: number) => { binding=v; },
    setLanguage: (language: string) => { session.session_data._detected_language=language; },
    setEligible: (v: boolean) => { eligible=v; }, setFeeReady: (v: boolean) => { feeReady=v; }, setAttempt: (v: boolean) => { attempt=v; },
    setPaid: (v: boolean) => { paid=v; }, setMissingAccount: (v: boolean) => { missingAccount=v; },
    setPaidSession: () => { session = { ...session, current_step: 'post_completion', session_data: {
      ...session.session_data, order_id: orderId, _titan_dva_offer_order_id: orderId } }; } };
}

beforeEach(() => {
  vi.clearAllMocks();
  mocks.enabled = true;
  vi.stubEnv('RESEND_API_KEY', 'synthetic');
  mocks.readAccount.mockResolvedValue({ status: 'fallback' });
  mocks.reconcile.mockResolvedValue({ status: 'pending', accountId: 'account' });
  mocks.issueEmailChallenge.mockResolvedValue({ status: 'issued', challengeId: 'challenge', code });
  mocks.verifyEmailChallenge.mockResolvedValue({ status: 'verified' });
  mocks.begin.mockResolvedValue(account);
  mocks.withdrawConsent.mockResolvedValue({ status: 'withdrawn' });
  mocks.email.mockResolvedValue({ data: { id: 'sent' }, error: null });
});

afterEach(() => { vi.restoreAllMocks();vi.unstubAllEnvs(); });

describe('Titan private account entry', () => {
  it('passes the authenticated tenant and fresh private pending-account guard to the QA provider seam', async () => {
    const f = setup();
    const wrap = vi.spyOn(readyQa, 'withDvaReadyQaLostResponse');
    await f.open();
    expect(wrap).toHaveBeenCalledTimes(1);
    const [, , actualScope, currentPrivateScope] = wrap.mock.calls[0];
    expect(actualScope).toEqual(scope);
    const original = f.reads.getMockImplementation()!;
    f.reads.mockImplementation(name => name === 'svc_dva_read_account'
      ? {data:{status:'pending',account_id:orderId},error:null} : original(name));
    await expect(currentPrivateScope()).resolves.toBe(true);
    expect(f.rpc).toHaveBeenCalledWith('svc_dva_read_account', {
      p_business_id:shopId, p_customer_id:customerId, p_phone:scope.phone,
    });
    f.setBinding(2);
    await expect(currentPrivateScope()).resolves.toBe(false);
  });
  it('keeps management for an existing active account when fee authority is unavailable and omits transfer instructions', async()=>{
    const f=setup();
    f.setFeeReady(false);
    await expect(dvaAccountMenuRow(f.db,shopId,customerId,sessionId,phone)).resolves.toBeNull();
    f.setMissingAccount(false);
    mocks.readAccount.mockResolvedValue(account);
    await expect(dvaAccountMenuRow(f.db,shopId,customerId,sessionId,phone)).resolves.toMatchObject({description:'Manage your payment number'});
    await f.open();
    expect(f.sender.sendText).toHaveBeenCalledWith(expect.objectContaining({text:expect.stringContaining(account.accountNumber)}));
    expect(f.sender.sendText).not.toHaveBeenCalledWith(expect.objectContaining({text:expect.stringContaining('transfer the exact order amount')}));
    expect(f.sender.sendList).toHaveBeenCalled();
    expect(mocks.issueEmailChallenge).not.toHaveBeenCalled();
  });
  it('does not offer enrollment or send verification after fee authority becomes unavailable',async()=>{
    const f=setup();
    await f.open();
    f.setFeeReady(false);
    await f.request('synthetic@example.invalid');
    expect(mocks.issueEmailChallenge).not.toHaveBeenCalled();
    expect(f.resumeMenu).toHaveBeenCalled();
    expect(await dvaPaidOrderOffer(f.db,{businessId:shopId,shopName:'Synthetic shop',customerId,phone,sessionId,orderId})).toBeNull();
  });
  it('keeps an ordinary default-off menu unchanged without any SQL read', async () => {
    const f = setup();
    mocks.enabled = false;
    await expect(dvaAccountMenuRow(f.db, shopId, customerId, sessionId, phone)).resolves.toBeNull();
    await f.open();
    expect(f.rpc).not.toHaveBeenCalled();
    expect(mocks.readAccount).not.toHaveBeenCalled();
  });

  it('shows a tenant-scoped row only for eligible customers', async () => {
    const f = setup();
    f.setEligible(false);
    await expect(dvaAccountMenuRow(f.db, shopId, customerId, sessionId, phone)).resolves.toBeNull();
    f.setEligible(true);
    await expect(dvaAccountMenuRow(f.db, shopId, customerId, sessionId, phone)).resolves.toMatchObject({
      title: 'My account number', postbackText: `dva:open:${shopId}:${sessionId}`,
    });
  });

  it('keeps existing account management reachable after a language change without allowing new enrollment', async()=>{
    const f=setup();f.setLanguage('fr');f.setMissingAccount(true);
    await expect(dvaAccountMenuRow(f.db,shopId,customerId,sessionId,phone,false)).resolves.toBeNull();
    mocks.readAccount.mockResolvedValueOnce({status:'fallback'});
    await f.open();expect(mocks.issueEmailChallenge).not.toHaveBeenCalled();expect(f.draft()).toBeUndefined();
    f.setMissingAccount(false);mocks.readAccount.mockResolvedValue(account);
    await expect(dvaAccountMenuRow(f.db,shopId,customerId,sessionId,phone,false)).resolves.toMatchObject({title:'My account number'});
    await f.open();expect(f.sender.sendList.mock.calls.at(-1)?.[0].items.some(item=>item.title==='Stop my account number')).toBe(true);
  });
  it.each(['menu','restart','exit'] as const)('removes private draft before routing %s through ordinary navigation', async command=>{
    const f=setup();await f.open();expect(f.draft()).toBeDefined();f.resumeMenu.mockClear();
    await f.request(command);
    expect(f.draft()).toBeUndefined();expect(f.navigate).toHaveBeenCalledWith(expect.objectContaining({id:sessionId}),command);
    expect(f.resumeMenu).not.toHaveBeenCalled();
  });
  it('does not offer an account after an unfinalized or already allocated payment', async () => {
    const f = setup();
    const args = { businessId: shopId, shopName: 'Shop', customerId, phone, sessionId, orderId };
    f.setPaid(false);
    await expect(dvaPaidOrderOffer(f.db, args)).resolves.toBeNull();
    f.setPaid(true);
    f.setMissingAccount(false);
    await expect(dvaPaidOrderOffer(f.db, args)).resolves.toBeNull();
    f.setMissingAccount(true);
    await expect(dvaPaidOrderOffer(f.db, args)).resolves.toMatchObject({
      orderId, buttons: [{ id: `dva:offer:${shopId}:${sessionId}:${orderId}`, title: 'Yes, set it up' },
        { id: `dva:no:${shopId}:${sessionId}:${orderId}`, title: 'No thanks' }],
    });
  });

  it('accepts an exact signed, still-finalized paid-order offer and moves only that session to account setup', async () => {
    const f = setup();
    f.setPaidSession();
    const action = `dva:offer:${shopId}:${sessionId}:${orderId}`;
    await f.request(action); // typed ID is not an offer tap
    expect(mocks.readAccount).not.toHaveBeenCalled();
    f.setPaid(false);
    await f.request(action, 'button');
    expect(mocks.readAccount).not.toHaveBeenCalled();
    f.setPaid(true);
    await f.request(action, 'button');
    expect(f.session().current_step).toBe('my_account_menu');
    expect(f.sender.sendText).toHaveBeenCalledWith(expect.objectContaining({ text: expect.stringContaining('email address') }));
  });

  it('rejects typed, wrong-tenant and unsigned menu actions', async () => {
    const f = setup();
    await f.request(`dva:open:${shopId}:${sessionId}`);
    await f.request(`dva:open:other:${sessionId}`, 'list');
    await f.request(`dva:open:${shopId}:${sessionId}`, 'list', { tappedMessageId: null });
    expect(f.cas).not.toHaveBeenCalled();
    expect(mocks.readAccount).not.toHaveBeenCalled();
  });

  it('verifies an outbound tap and does not activate setup if eligibility changed', async () => {
    const f = setup();
    f.setEligible(false);
    await f.open();
    expect(mocks.readAccount).not.toHaveBeenCalled();
    expect(f.sender.sendText).not.toHaveBeenCalled();
  });

  it('uses profile name, emails the OTP privately and requires signed explicit consent after verification', async () => {
    const f = setup();
    await f.open();
    expect(f.sender.sendText).toHaveBeenCalledWith(expect.objectContaining({ text: expect.stringContaining("email address") }));
    await f.request(email);
    expect(mocks.email).toHaveBeenCalledWith(expect.objectContaining({ to: email, text: expect.stringContaining(code) }),
      { idempotencyKey: 'titan-dva-email-challenge' });
    expect(JSON.stringify(f.cas.mock.calls)).not.toContain(email);
    expect(JSON.stringify(f.cas.mock.calls)).not.toContain(code);
    expect(mocks.begin).not.toHaveBeenCalled();
    await f.request(code);
    expect(mocks.verifyEmailChallenge).toHaveBeenCalledWith(scope, email, 'challenge', code);
    const prompt = f.sender.sendButtons.mock.calls.at(-1)![0];
    const agree = prompt.buttons.find(b => b.title === 'I agree')!.id;
    await f.request(agree); // Typed ID cannot grant consent.
    await f.request(agree, 'button', { messageId: undefined });
    expect(mocks.begin).not.toHaveBeenCalled();
    await f.request(agree, 'button');
    expect(mocks.begin).toHaveBeenCalledExactlyOnceWith(scope, 'challenge', 'Sample', 'Customer', {
      decision: 'agree', version: 'dv-w2-2026-12-16', renderedText: prompt.body, inboundMessageId: 'wamid.synthetic',
    });
    expect(f.sender.sendText).toHaveBeenCalledWith(expect.objectContaining({ text: expect.stringContaining(account.accountNumber) }));
    expect(f.draft()).toBeUndefined();
    expect(f.resumeMenu).toHaveBeenCalledTimes(1);
    expect(JSON.stringify(f.session().conversation_log)).toBe('[]');
    expect(JSON.stringify(f.cas.mock.calls)).not.toContain(account.accountNumber);
  });

  it('rejects stale buttons and clears an in-progress draft after rollout off', async () => {
    const f = setup();
    await f.open();
    await f.request(email);
    await f.request(code);
    const agree = f.sender.sendButtons.mock.calls.at(-1)![0].buttons[0].id;
    mocks.enabled = false;
    await f.request(agree, 'button');
    expect(mocks.begin).not.toHaveBeenCalled();
    expect(f.draft()).toBeUndefined();
  });

  it('does not proceed after a shared conversation binding changes', async () => {
    const f = setup();
    await f.open();
    const original = f.session();
    f.setBinding(2);
    await f.request(email, 'text', { session: original, sharedVersion: 1 });
    expect(mocks.issueEmailChallenge).not.toHaveBeenCalled();
    expect(mocks.email).not.toHaveBeenCalled();
  });

  it('refuses to persist or display the OTP on an unsuccessful email delivery', async () => {
    const f = setup();
    await f.open();
    mocks.email.mockResolvedValueOnce({ data: null, error: { message: code } });
    await f.request(email);
    expect(f.draft()).toBeUndefined();
    expect(JSON.stringify(f.sender.sendText.mock.calls)).not.toContain(code);
    expect(JSON.stringify(f.cas.mock.calls)).not.toContain(code);
  });

  it('shows an active account only in its chat and requires a separate signed withdrawal confirmation', async () => {
    const f = setup();
    mocks.readAccount.mockResolvedValue(account);
    await f.open();
    expect(f.sender.sendText).toHaveBeenCalledWith(expect.objectContaining({ text: expect.stringContaining(account.accountNumber) }));
    const stop = f.sender.sendList.mock.calls.at(-1)![0].items[0].postbackText;
    await f.request(stop, 'list');
    const confirmation = f.sender.sendButtons.mock.calls.at(-1)![0];
    const id = confirmation.buttons[0].id;
    expect(mocks.withdrawConsent).not.toHaveBeenCalled();
    await f.request(id, 'button');
    expect(mocks.withdrawConsent).toHaveBeenCalledExactlyOnceWith(scope, {
      decision: 'withdraw', version: 'dv-w12-2026-12-16', renderedText: confirmation.body, inboundMessageId: 'wamid.synthetic',
    });
    expect(f.draft()).toBeUndefined();
  });
});


describe('Titan DVA pending account recovery',()=>{
 it('shows truthful manual-check guidance when the readiness notice gate is disabled',async()=>{
   vi.stubEnv('TITAN_DVA_READY_NOTICES_ENABLED','false');const f=setup();
   mocks.readAccount.mockResolvedValueOnce({status:'pending',accountId:'account'}).mockResolvedValueOnce({status:'pending',accountId:'account'});
   await f.open();
   expect(f.sender.sendText).toHaveBeenCalledWith(expect.objectContaining({text:'Your account number is still being set up. Check My account number later.'}));
   expect(f.sender.sendText).not.toHaveBeenCalledWith(expect.objectContaining({text:expect.stringContaining("we'll message")}));
   expect(f.sender.sendList).toHaveBeenCalled();
 });
 it('does not show pending after an uncertain admission races with activation',async()=>{
   const f=setup();mocks.readAccount.mockResolvedValueOnce({status:'pending',accountId:'account'}).mockResolvedValueOnce(account);
   vi.spyOn(readyNotice,'prepareDvaReadyPrompt').mockResolvedValueOnce({status:'manual'});
   await f.open();expect(f.sender.sendText).not.toHaveBeenCalled();expect(f.sender.sendList).toHaveBeenCalled();
 });
 it('uses manual review guidance without a notification promise',async()=>{
   const f=setup();mocks.readAccount.mockResolvedValueOnce({status:'review'});
   await f.open();
   expect(f.sender.sendText).toHaveBeenCalledWith(expect.objectContaining({text:'We need to check a few details before we can set up your account number. You can check My account number again later.'}));
   expect(f.sender.sendList).toHaveBeenCalled();
 });
 it('reconciles the existing pending account on a private menu tap without another create',async()=>{
   const f=setup();mocks.readAccount.mockResolvedValueOnce({status:'pending',accountId:'account'}).mockResolvedValueOnce(account);
   mocks.reconcile.mockResolvedValueOnce(account);
   vi.spyOn(readyNotice,'prepareDvaInlineReady').mockResolvedValueOnce({status:'active'});
   await f.open();expect(mocks.reconcile).toHaveBeenCalledWith(scope,'account');expect(mocks.begin).not.toHaveBeenCalled();
   expect(f.sender.sendText).toHaveBeenCalledWith(expect.objectContaining({text:expect.stringContaining('1234567890')}));
 });
 it('does not send an automatic competing reply when durable readiness is unknown',async()=>{
   const f=setup();mocks.readAccount.mockResolvedValueOnce({status:'pending',accountId:'account'}).mockResolvedValueOnce(account);
   mocks.reconcile.mockResolvedValueOnce(account);
   vi.spyOn(readyNotice,'prepareDvaInlineReady').mockResolvedValueOnce({status:'manual'});
   await f.open();expect(f.sender.sendText).not.toHaveBeenCalled();expect(f.sender.sendList).toHaveBeenCalled();
 });
 it('releases an unattempted inline claim when the final account read is unavailable',async()=>{
   const f=setup();mocks.readAccount.mockResolvedValueOnce({status:'pending',accountId:'account'}).mockResolvedValueOnce(account).mockResolvedValueOnce({status:'unavailable'});
   mocks.reconcile.mockResolvedValueOnce(account);
   vi.spyOn(readyNotice,'prepareDvaInlineReady').mockResolvedValueOnce({status:'inline',token:'synthetic-token'});
   const barrier=vi.spyOn(readyNotice,'authorizeDvaInlineReady');
   const finish=vi.spyOn(readyNotice,'completeDvaReadyAttempt').mockResolvedValue(true);
   await f.open();expect(barrier).not.toHaveBeenCalled();expect(f.sender.sendText).not.toHaveBeenCalled();
   expect(finish).toHaveBeenCalledWith(f.db,'account','synthetic-token','pending',undefined);
 });
 it('releases an unattempted inline claim when the customer switches shops before the barrier',async()=>{
   const f=setup();mocks.readAccount.mockResolvedValueOnce({status:'pending',accountId:'account'}).mockResolvedValueOnce(account).mockResolvedValueOnce(account);
   mocks.reconcile.mockResolvedValueOnce(account);
   vi.spyOn(readyNotice,'prepareDvaInlineReady').mockResolvedValueOnce({status:'inline',token:'synthetic-token'});
   vi.spyOn(readyNotice,'authorizeDvaInlineReady').mockImplementationOnce(async(_db,_scope,_channel,_token,check)=>{f.setBinding(2);return check();});
   const finish=vi.spyOn(readyNotice,'completeDvaReadyAttempt').mockResolvedValue(true);
   await f.open();expect(f.sender.sendText).not.toHaveBeenCalled();
   expect(finish).toHaveBeenCalledWith(f.db,'account','synthetic-token','pending',undefined);
 });
 it.each([true,false])('stamps the authorized inline send without retry (acceptance %s)',async accepted=>{
   const f=setup();mocks.readAccount.mockResolvedValueOnce({status:'pending',accountId:'account'}).mockResolvedValueOnce(account).mockResolvedValueOnce(account);
   mocks.reconcile.mockResolvedValueOnce(account);
   vi.spyOn(readyNotice,'prepareDvaInlineReady').mockResolvedValueOnce({status:'inline',token:'synthetic-token'});
   vi.spyOn(readyNotice,'authorizeDvaInlineReady').mockResolvedValueOnce(true);
   const finish=vi.spyOn(readyNotice,'completeDvaReadyAttempt').mockResolvedValue(true);
   if(accepted) f.sender.sendText.mockResolvedValueOnce({success:true,messageId:'wamid.inline'});
   else f.sender.sendText.mockRejectedValueOnce(Error('synthetic uncertainty'));
   await f.open();expect(f.sender.sendText).toHaveBeenCalledOnce();
   expect(finish).toHaveBeenCalledWith(f.db,'account','synthetic-token',accepted?'sent':'indeterminate',accepted?'wamid.inline':undefined);
 });
});

describe('Titan DVA checkout hint', () => {
  const args={businessId:shopId,shopName:'Synthetic shop',customerId,phone,sessionId,orderId};
  it('uses the scoped order and verified account for the private exact-amount hint',async()=>{
    const rpc=vi.fn().mockResolvedValue({data:{status:'active',account_number:'1234567890',bank_slug:'test-bank',total_amount:1200},error:null});
    const hint=await dvaCheckoutHint({rpc} as unknown as SupabaseClient,args);
    expect(hint).toMatchObject({kind:'active',body:expect.stringContaining('1234567890')});
    expect(rpc).toHaveBeenCalledWith('svc_dva_checkout_hint',{p_order_id:orderId,p_business_id:shopId,p_customer_id:customerId,p_phone:'+'+phone});
  });
  it('offers only the exact checkout postback when eligible without a number',async()=>{
    const rpc=vi.fn().mockResolvedValue({data:{status:'missing'},error:null});
    expect(await dvaCheckoutHint({rpc} as unknown as SupabaseClient,args)).toEqual({kind:'missing',body:'Get my own account number',button:{id:`dva:checkout:${shopId}:${sessionId}:${orderId}`,title:'Yes, set it up'}});
  });
  it('fails closed for a disabled feature, unavailable order or non-test account',async()=>{
    const rpc=vi.fn().mockResolvedValue({data:{status:'unavailable'},error:null});
    expect(await dvaCheckoutHint({rpc} as unknown as SupabaseClient,args)).toBeNull();
    rpc.mockResolvedValueOnce({data:{status:'active',account_number:'1234567890',bank_slug:'titan-paystack',total_amount:1200},error:null});
    expect(await dvaCheckoutHint({rpc} as unknown as SupabaseClient,args)).toBeNull();
    mocks.enabled=false;rpc.mockClear();expect(await dvaCheckoutHint({rpc} as unknown as SupabaseClient,args)).toBeNull();expect(rpc).not.toHaveBeenCalled();
  });
});
