import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const m = vi.hoisted(() => {
  process.env.TOKEN_ENCRYPTION_KEY = 'ab'.repeat(32);
  return {
    rpc: vi.fn(), guard: vi.fn(), markSending: vi.fn(), markFailed: vi.fn(),
    ownLive: vi.fn(), noteFailure: vi.fn(), provider: vi.fn(), reportFailure: vi.fn(),
  };
});
vi.mock('@/lib/supabase/service', () => ({ createServiceClient: () => ({ rpc: m.rpc }) }));
vi.mock('@/lib/channels/send-guard', async original => ({ ...await original<typeof import('@/lib/channels/send-guard')>(), assertMessagingAllowed:m.guard }));
vi.mock('@/lib/channels/attempt-recording', async original => ({ ...await original<typeof import('@/lib/channels/attempt-recording')>(),
  createAttempt: vi.fn(async ()=>'attempt'), updateAttemptContext: vi.fn(), markSending:m.markSending,
  markFailed:m.markFailed, markAccepted:vi.fn(), markAmbiguous:vi.fn(),
}));
vi.mock('@/lib/channels/own-number-health', async original => ({...await original<typeof import('@/lib/channels/own-number-health')>(),
  assertOwnNumberLive:m.ownLive, noteOwnNumberSendFailure:m.noteFailure,
}));
vi.mock('@/lib/observability/report-failure', () => ({reportFailure:m.reportFailure}));

import { MetaCloudSender } from '@/lib/channels/message-sender';
import { MetaCloudService } from '@/lib/channels/meta-cloud';
import { GateBlockError } from '@/lib/channels/attempt-recording';
import { encryptToken } from '@/lib/encryption';

const original = { accessToken:'synthetic-merchant-key', phoneNumberId:'10001', wabaId:'20002' };
const newAccount = '20003';
const PHONE = '2348012345678';
const BUSINESS = 'synthetic-business';
const CHANNEL = 'synthetic-channel';

function makeSender(own = false) {
  const cloud = new MetaCloudService(original);
  const stored = own ? encryptToken(original.accessToken) : undefined;
  const sender = new MetaCloudSender(cloud, {} as never, {
    id: CHANNEL, phoneNumberId:original.phoneNumberId,
    ...(own ? { ownKey: stored, shopId:BUSINESS } : {}),
  });
  sender.bindBusiness(BUSINESS);
  if (own) m.ownLive.mockResolvedValue({ stored,wabaId:original.wabaId });
  return { sender, cloud, stored };
}

beforeEach(()=>{
  vi.resetAllMocks();
  vi.stubEnv('TOKEN_ENCRYPTION_KEY','ab'.repeat(32));
  m.guard.mockResolvedValue(undefined);
  m.rpc.mockImplementation(async name => name==='check_or_authorize_send'
    ? {data:{enforcement_required:true,authorized:true},error:null}
    : {data:{settled:true},error:null});
  m.markSending.mockResolvedValue(undefined);
  m.markFailed.mockResolvedValue(undefined);
  m.provider.mockResolvedValue(new Response(JSON.stringify({messages:[{id:'wamid.synthetic'}]}), {status:200}));
  vi.stubGlobal('fetch',m.provider);
});
afterEach(()=>{ vi.unstubAllEnvs(); vi.unstubAllGlobals(); });

type Kind = 'template'|'text'|'document';
function send(sender:MetaCloudSender,kind:Kind,allowed:()=>Promise<boolean>) {
  const common = {to:PHONE,noRetry:true,billingPurpose:'bill_sent' as const,currentEmissionAllowed:allowed};
  if (kind==='template') return sender.sendTemplate({...common,templateName:'invoice_payment_request',languageCode:'en_US',
    headerParams:['Shop'],templateParams:['Buyer','Shop','INV-1','NGN 100','On receipt'],buttonParams:['a'.repeat(48)],messageCategory:'utility'});
  if (kind==='text') return sender.sendText({...common,text:'Synthetic invoice',messageCategory:'service'});
  return sender.sendDocument({...common,documentUrl:'https://files.example.invalid/invoice.pdf',filename:'invoice.pdf',messageCategory:'service'});
}
function expectDenial() {
  expect(m.provider).not.toHaveBeenCalled();
  expect(m.markSending).toHaveBeenCalledTimes(1);
  expect(m.markFailed).toHaveBeenCalledTimes(1);
  expect(m.rpc.mock.calls.filter(([name])=>name==='settle_message_cost')).toEqual([
    ['settle_message_cost',{p_attempt_id:'attempt',p_outcome:'released'}],
  ]);
  expect(m.noteFailure).not.toHaveBeenCalled();
  expect(m.reportFailure).not.toHaveBeenCalled();
}

describe('actual MetaCloudSender invoice pre-emission pin',()=>{
  it.each(['template','text','document'] as const)('revalidates %s after admission and marker, refuses stale scope and releases reserved cost',async kind=>{
    const {sender}=makeSender();
    let current = true;
    m.markSending.mockImplementationOnce(async()=>{current=false;});
    const allowed=vi.fn(async()=>current);
    await expect(send(sender,kind,allowed)).rejects.toBeInstanceOf(GateBlockError);
    expect(allowed).toHaveBeenCalledTimes(1);
    expectDenial();
  });

  it('rejects own key refresh after admission without sending using the refreshed provider account',async ()=>{
    const {sender}=makeSender(true);
    m.ownLive.mockResolvedValue({stored:encryptToken('different-synthetic-key'),wabaId:newAccount});
    const allowed=vi.fn(async()=>true);
    await expect(send(sender,'template',allowed)).rejects.toBeInstanceOf(GateBlockError);
    expect(m.ownLive).toHaveBeenCalledTimes(1);
    expectDenial();
  });

  it('rejects a current account identity change even if its stored key did not rotate',async ()=>{
    const {sender,stored}=makeSender(true);
    let currentAccount=original.wabaId;
    m.ownLive.mockImplementationOnce(async()=>{currentAccount=newAccount;return {stored,wabaId:newAccount};});
    const allowed=vi.fn(async()=>currentAccount===original.wabaId);
    await expect(send(sender,'template',allowed)).rejects.toBeInstanceOf(GateBlockError);
    expect(allowed).toHaveBeenCalledTimes(1);
    expectDenial();
  });

  it('emits once when the actual seller credential pin and authorization are unchanged',async()=>{
    const {sender,cloud}=makeSender();
    expect(cloud.matchesCredentials(original)).toBe(true);
    expect(cloud.matchesCredentials({...original,wabaId:newAccount})).toBe(false);
    expect(cloud.matchesCredentials({...original,phoneNumberId:'10002'})).toBe(false);
    expect(cloud.matchesCredentials({...original,accessToken:'different-fixture-key'})).toBe(false);
    const allowed=vi.fn(async()=>true);
    await expect(send(sender,'template',allowed)).resolves.toEqual({success:true,messageId:'wamid.synthetic'});
    expect(m.provider).toHaveBeenCalledTimes(1);
    expect(m.markFailed).not.toHaveBeenCalled();
    expect(m.rpc.mock.calls.some(([name])=>name==='settle_message_cost')).toBe(false);
  });

  it('rechecks an invoice PDF after actual Meta media preparation and releases a stale send without a message POST',async()=>{
    const {sender}=makeSender();
    const storageOrigin='https://fixture.supabase.co';
    vi.stubEnv('NEXT_PUBLIC_SUPABASE_URL',storageOrigin);
    let current=true;
    m.provider.mockImplementation(async (input: string | URL)=>{
      const url=String(input);
      if (url.endsWith('/media')) { current=false; return new Response(JSON.stringify({id:'synthetic-media'}),{status:200}); }
      if (url.startsWith(storageOrigin)) return new Response(new Uint8Array(64),{status:200,headers:{'content-type':'application/pdf'}});
      return new Response(JSON.stringify({messages:[{id:'unexpected'}]}),{status:200});
    });
    const allowed=vi.fn(async()=>current);
    await expect(sender.sendDocument({
      to:PHONE, documentUrl:`${storageOrigin}/storage/v1/object/sign/customer-reports/invoice.pdf?token=fixture`,
      filename:'invoice.pdf',messageCategory:'service',noRetry:true,billingPurpose:'bill_sent',currentEmissionAllowed:allowed,
    })).rejects.toBeInstanceOf(GateBlockError);
    expect(m.provider.mock.calls.some(([url])=>String(url).endsWith('/media'))).toBe(true);
    expect(m.provider.mock.calls.some(([url])=>String(url).endsWith('/messages'))).toBe(false);
    expect(allowed).toHaveBeenCalledTimes(2);
    expect(m.markFailed).toHaveBeenCalledTimes(1);
    expect(m.rpc.mock.calls.filter(([name])=>name==='settle_message_cost')).toEqual([
      ['settle_message_cost',{p_attempt_id:'attempt',p_outcome:'released'}],
    ]);
    expect(m.noteFailure).not.toHaveBeenCalled();
  });

  it('existing callers without the optional pin retain their ordinary send path',async()=>{
    const {sender}=makeSender();
    await expect(sender.sendText({to:PHONE,text:'Legacy message',messageCategory:'service',noRetry:true}))
      .resolves.toEqual({success:true,messageId:'wamid.synthetic'});
    expect(m.provider).toHaveBeenCalledTimes(1);
    expect(m.markFailed).not.toHaveBeenCalled();
  });
});

// The same sender boundary also carries a real attempt identity when a delivery
// or pickup operation must fence its provider send durably.
describe('operation-scoped pre-emission pin', () => {
  it.each(['text', 'buttons', 'template'] as const)('passes the initial attempt to the %s operation guard', async kind => {
    const { sender } = makeSender();
    const { createAttempt } = await import('@/lib/channels/attempt-recording');
    const currentEmissionAllowed = vi.fn(async (attemptId?: string) => {
      expect(attemptId).toBe('attempt');
      expect(m.markSending).toHaveBeenCalledTimes(1);
      expect(m.provider).not.toHaveBeenCalled();
      return true;
    });
    const common = { to: PHONE, noRetry: true, transactionRef: 'synthetic-operation:1', currentEmissionAllowed };
    const result = kind === 'text' ? await sender.sendText({ ...common, text: 'Test', messageCategory: 'service' })
      : kind === 'buttons' ? await sender.sendButtons({ ...common, body: 'Test', buttons: [{ id: 'track', title: 'Track' }], messageCategory: 'service' })
      : await sender.sendTemplate({ ...common, templateName: 'synthetic_status', templateParams: ['Test'], messageCategory: 'utility' });
    expect(createAttempt).toHaveBeenCalledWith(expect.anything(), expect.objectContaining({ transactionRef: common.transactionRef }));
    expect(currentEmissionAllowed).toHaveBeenCalledTimes(1);
    expect(result.messageId).toBe('wamid.synthetic');
    expect(m.provider).toHaveBeenCalledTimes(1);
  });

  it('rechecks the actual transport and deadline after the confidential operation guard', async () => {
    const { sender } = makeSender();
    expect(sender.matchesTransport(CHANNEL, BUSINESS, original)).toBe(true);
    expect(sender.matchesTransport(CHANNEL, BUSINESS, { ...original, wabaId: newAccount })).toBe(false);
    let deadlineExpired = false;
    sender.beforeEachAttempt = () => { if (deadlineExpired) throw new Error('deadline expired'); };
    await expect(sender.sendText({ to: PHONE, text: 'Synthetic confidential reply', messageCategory: 'service', noRetry: true,
      transactionRef: 'synthetic-operation:1', currentEmissionAllowed: async () => { deadlineExpired = true; return true; },
    })).rejects.toBeInstanceOf(GateBlockError);
    expectDenial();
  });

  it('does not expose confidential body values echoed in a Meta error', async () => {
    const { sender } = makeSender(true);
    const { MetaApiError } = await import('@/lib/channels/meta-api-error');
    const code = 'synthetic-private-code';
    m.provider.mockResolvedValueOnce(new Response(JSON.stringify({ error: { message: code, code: 100 } }), { status: 400 }));
    const send = sender.sendText({ to: PHONE, text: code, messageCategory: 'service', noRetry: true,
      transactionRef: 'synthetic-operation:1', currentEmissionAllowed: async () => true });
    await expect(send).rejects.toMatchObject({ name: 'MetaApiError', httpStatus: 400, metaErrorCode: 100 });
    await expect(send).rejects.not.toThrow(code);
    expect(m.reportFailure.mock.calls[0][0]).toBeInstanceOf(MetaApiError);
    expect(m.reportFailure.mock.calls[0][0].message).not.toContain(code);
    expect(m.noteFailure.mock.calls[0][1].error.message).not.toContain(code);
    expect(m.provider).toHaveBeenCalledTimes(1);
  });

  it('refuses a fenced message without a recorded attempt or without a single-attempt guard', async () => {
    const { sender } = makeSender();
    const { createAttempt } = await import('@/lib/channels/attempt-recording');
    const currentEmissionAllowed = vi.fn(async () => true);
    const common = { to: PHONE, text: 'Test', transactionRef: 'synthetic-operation:1', messageCategory: 'service' };
    await expect(sender.sendText({ ...common, noRetry: true })).rejects.toBeInstanceOf(GateBlockError);
    await expect(sender.sendText({ ...common, currentEmissionAllowed })).rejects.toBeInstanceOf(GateBlockError);
    vi.mocked(createAttempt).mockResolvedValueOnce(null);
    await expect(sender.sendText({ ...common, currentEmissionAllowed, noRetry: true })).rejects.toBeInstanceOf(GateBlockError);
    expect(currentEmissionAllowed).not.toHaveBeenCalled();
    expect(m.provider).not.toHaveBeenCalled();
  });

  it('releases reserved cost when an operation cannot record its pre-emission marker', async () => {
    const { sender } = makeSender();
    const currentEmissionAllowed = vi.fn(async () => true);
    m.markSending.mockRejectedValueOnce(new GateBlockError('synthetic marker failure'));
    await expect(sender.sendText({ to: PHONE, text: 'Test', messageCategory: 'service', noRetry: true,
      transactionRef: 'synthetic-operation:1', currentEmissionAllowed })).rejects.toBeInstanceOf(GateBlockError);
    expect(currentEmissionAllowed).not.toHaveBeenCalled();
    expect(m.provider).not.toHaveBeenCalled();
    expect(m.rpc.mock.calls.filter(([name]) => name === 'settle_message_cost')).toEqual([
      ['settle_message_cost', { p_attempt_id: 'attempt', p_outcome: 'released' }],
    ]);
  });
});
