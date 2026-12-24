import { beforeEach, afterEach, describe, expect, it, vi } from 'vitest';
import type { SupabaseClient } from '@supabase/supabase-js';
import type { MessageSender } from '@/lib/channels/message-sender';
import type { PickupContext } from '../customer-pickup';
import { GateBlockError } from '@/lib/channels/attempt-recording';
import { MetaApiError } from '@/lib/channels/meta-api-error';

const m = vi.hoisted(()=>({ readBinding: vi.fn(), sameBinding:vi.fn(), window:vi.fn(), suspended:vi.fn(), blocked:vi.fn(),
  configured:vi.fn(),policy:vi.fn(),trial:vi.fn(),generate:vi.fn(),hash:vi.fn(),send:vi.fn() }));
vi.mock('@/lib/channels/template-sender-binding',()=>({readBinding:m.readBinding,sameBinding:m.sameBinding}));
vi.mock('@/lib/forms/form-send',()=>({businessChatWindowState:m.window}));
vi.mock('@/lib/customer-suspension',()=>({customerSuspensionStatus:m.suspended}));
vi.mock('@/lib/bot/card-pin-guard',()=>({isPhoneBlockedByShop:m.blocked}));
vi.mock('@/lib/capabilities/service',()=>({getConfiguredCapabilities:m.configured}));
vi.mock('@/lib/capabilities/policy',()=>({getEffectiveCapabilities:m.policy}));
vi.mock('@/lib/trial-status',()=>({resolveFeatureTrialEndsAt:m.trial}));
vi.mock('@/lib/promotions/crypto',()=>({generatePickupOtp:m.generate,hashPickupToken:m.hash}));

import { handleCustomerPickup } from '../customer-pickup';
import { isPickupCommand, parsePickupReference } from '../pickup-intent';

const phone='2348012345678', business='business', claim='WAA-AB12-CD34-EF56-AB78', text=`PICKUP ${claim}`,
  verification='verification-675', attempt='attempt-675', wamid='wamid.synthetic-pickup';
const syntheticCode=String(654_321), hmac='b'.repeat(64);

function setup() {
  const timestamp=new Date().toISOString(),future=new Date(Date.now()+600_000).toISOString();
  const session={id:'session',version:2,business_id:business,whatsapp_number:phone,user_id:'user',current_step:'select_capability',
    is_active:true,expires_at:future,session_data:{biz_resolution:'pre_resolved',_inbound_channel_id:'channel'}};
  const ctx:PickupContext={inbound:{messageId:'wamid.inbound',claimToken:'claim-token',providerTimestamp:timestamp,text,phone,
    channelId:'channel',phoneNumberId:'12345',wabaId:'23456'},session,bindingVersion:3,guardSender:s=>s};
  const rows:Record<string,{data?:unknown;count?:number;error?:unknown}>={
    businesses:{data:{id:business,status:'active',messaging_suspended:false,metadata:{},category:'other',subscription_tier:'growth'}},
    capability_overrides:{data:[]}, messaging_opt_outs:{count:0},
    bot_sessions:{data:[]},
    processed_webhook_events:{data:{gateway:'meta_cloud',event_type:'text',status:'processing',attempts:1,claim_token:ctx.inbound.claimToken,last_attempted_at:timestamp}},
    whatsapp_inbound_receipts:{data:{sender_phone:phone,provider_timestamp:timestamp,promo_pickup_verification_id:verification,promo_pickup_claimed_at:timestamp}},
    promo_redemptions:{data:{id:'winner',business_id:business,campaign_id:'campaign',claim_reference:claim,phone_e164:`+${phone}`,
      outcome:'winner',prize_id:'prize',promo_code_id:'code',fulfillment_status:'pending',verification_mode:'secure_pickup',verification_status:'phone_verified'}},
    promo_campaigns:{data:{id:'campaign'}},promo_prizes:{data:{name:'Synthetic prize'}},
    promo_pickup_verifications:{data:{id:verification,expires_at:future}},
    message_send_attempts:{data:{id:attempt}},
  };
  const hooks:Record<string,()=>void>={};
  const rpc=vi.fn(async(name:string,_args:unknown)=>({data:name==='get_shared_conversation'?{session,version:3,business_id:business}
    :name==='issue_customer_promo_pickup'?{success:true,verification_id:verification}:{success:true},error:null}));
  const db={rpc,from:(table:string)=>{
    const get=()=>{hooks[table]?.();return Promise.resolve({error:null,...rows[table]});};
    const chain={select:()=>chain,eq:()=>chain,in:()=>chain,or:()=>chain,is:()=>chain,gt:()=>chain,limit:()=>chain,maybeSingle:get,
      then:(resolve:(x:unknown)=>void)=>get().then(resolve)};
    return chain;
  }} as unknown as SupabaseClient;
  const binding={business:{id:business,name:'Synthetic sponsor',assigned_channel_id:'channel',wa_method:'shared'},
    channel:{id:'channel',channel_type:'shared',phone_number_id:'12345',waba_id:'23456'},credential:'fixture',
    resolved:{cloud:{matchesCredentials:()=>true},sender:{sendText:m.send,bindBusiness:vi.fn(),matchesTransport:vi.fn(()=>true)} as unknown as MessageSender}};
  m.readBinding.mockResolvedValue(binding);
  m.send.mockImplementation(async(input:Parameters<MessageSender['sendText']>[0])=>{
    if (!await input.currentEmissionAllowed?.(attempt))throw new GateBlockError('denied');
    return {success:true,messageId:wamid};
  });
  const reply=vi.fn(async()=>{});
  return {db,rpc,ctx,rows,reply,binding,hooks};
}

beforeEach(()=>{
  vi.resetAllMocks();vi.stubEnv('WHATSAPP_PROMO_PICKUP_SERVICE_APPROVED','true');
  m.sameBinding.mockReturnValue(true);m.window.mockResolvedValue('open');m.blocked.mockResolvedValue(false);
  m.suspended.mockResolvedValue('clear');m.configured.mockResolvedValue({ok:true,rows:[]});m.policy.mockReturnValue({effective:['promo_verification']});
  m.trial.mockResolvedValue(null);m.generate.mockReturnValue(syntheticCode);m.hash.mockReturnValue(hmac);
});
afterEach(()=>vi.unstubAllEnvs());

describe('customer initiated secure pickup',()=>{
  it('preserves ordinary ordering pickup text while reserving explicit reference commands',()=>{
    expect(isPickupCommand('pickup')).toBe(false);expect(isPickupCommand('pickup tomorrow')).toBe(false);
    expect(isPickupCommand(text)).toBe(true);expect(isPickupCommand('PICKUP WAA-INVALID')).toBe(true);
  });
  it.each([[text,claim],['pickup waa-abcdef','WAA-ABCDEF'],['PICKUP WAA-ABCD',null],['PICKUP WAA-AB12-CD34-EF56-AB78 more',null],['CLAIM '+claim,null]])('parses exact claim syntax %s',(input,out)=>{
    expect(parsePickupReference(input as string)).toBe(out);
  });
  it('default-off and first-message paths do not read or issue confidential data',async()=>{
    const s=setup();vi.stubEnv('WHATSAPP_PROMO_PICKUP_SERVICE_APPROVED','false');
    await handleCustomerPickup(s.db,phone,text,business,s.ctx,s.reply);expect(s.reply).toHaveBeenCalledTimes(1);
    vi.stubEnv('WHATSAPP_PROMO_PICKUP_SERVICE_APPROVED','true');
    await handleCustomerPickup(s.db,phone,text,business,undefined,s.reply);
    expect(s.reply).toHaveBeenCalledTimes(2);expect(s.rpc).not.toHaveBeenCalled();expect(m.generate).not.toHaveBeenCalled();expect(m.send).not.toHaveBeenCalled();
  });
  it('sends exactly once from current binding with private code and real attempt proof',async()=>{
    const s=setup();await handleCustomerPickup(s.db,phone,text,business,s.ctx,s.reply);
    expect(m.send).toHaveBeenCalledTimes(1);expect(m.send).toHaveBeenCalledWith(expect.objectContaining({to:phone,noRetry:true,messageCategory:'service',transactionRef:`promo_pickup:${verification}`}));
    expect(m.send.mock.calls[0][0].text).toContain(syntheticCode);expect(m.send.mock.calls[0][0].text).toContain('sponsoring business staff');
    const issue=s.rpc.mock.calls.find(call=>call[0]==='issue_customer_promo_pickup')!;
    expect(issue[1]).toMatchObject({p_token_hmac:hmac,p_message_id:s.ctx.inbound.messageId,p_claim_token:s.ctx.inbound.claimToken});
    expect(JSON.stringify(s.rpc.mock.calls)).not.toContain(syntheticCode);
    expect(s.rpc.mock.calls.find(call=>call[0]==='finalize_customer_promo_pickup')?.[1]).toMatchObject({p_attempt_id:attempt,p_wamid:wamid,p_outcome:'sent'});
    expect(s.reply).not.toHaveBeenCalled();
  });
  it('normalizes only the verified signed text outer whitespace before locked issuance',async()=>{
    const s=setup();s.ctx.inbound.text=`\t${text.toLowerCase()}\n`;
    await handleCustomerPickup(s.db,phone,s.ctx.inbound.text,business,s.ctx,s.reply);
    expect(s.rpc.mock.calls.find(call=>call[0]==='issue_customer_promo_pickup')?.[1]).toMatchObject({p_command:text});
    expect(m.send).toHaveBeenCalledOnce();
  });
  it.each(['suspension','optout','window','missing proof','capability','foreign recipient'])('denies %s before code generation and issue',async(reason)=>{
    const s=setup();
    if(reason==='suspension')m.suspended.mockResolvedValue('unknown');
    if(reason==='optout')s.rows.messaging_opt_outs={count:1};
    if(reason==='window')m.window.mockResolvedValue('closed');
    if(reason==='missing proof')s.rows.processed_webhook_events={data:null};
    if(reason==='capability')m.policy.mockReturnValue({effective:[]});
    if(reason==='foreign recipient')s.rows.promo_redemptions={data:null};
    await handleCustomerPickup(s.db,phone,text,business,s.ctx,s.reply);
    expect(m.generate).not.toHaveBeenCalled();expect(m.send).not.toHaveBeenCalled();expect(s.rpc.mock.calls.some(call=>call[0]==='issue_customer_promo_pickup')).toBe(false);
  });
  it('changed winner during actual post-admission guard emits no code and finalizes proven no-send only',async()=>{
    const s=setup();const emitted=vi.fn();
    m.send.mockImplementation(async(input:Parameters<MessageSender['sendText']>[0])=>{
      s.rows.promo_redemptions={data:null};if(!await input.currentEmissionAllowed?.(attempt))throw new GateBlockError('denied');
      emitted();return {messageId:wamid};
    });
    await handleCustomerPickup(s.db,phone,text,business,s.ctx,s.reply);
    expect(emitted).not.toHaveBeenCalled();expect(s.rpc.mock.calls.find(call=>call[0]==='finalize_customer_promo_pickup')?.[1]).toMatchObject({p_attempt_id:attempt,p_wamid:null,p_outcome:'failed'});
  });
  it('a channel move during late async verification prevents the original sender from emitting',async()=>{
    const s=setup();let reads=0;
    s.hooks.promo_pickup_verifications=()=>{
      if(++reads===2)m.readBinding.mockResolvedValue({...s.binding,channel:{...s.binding.channel,id:'new-channel'}});
    };
    const emitted=vi.fn();m.send.mockImplementation(async(input:Parameters<MessageSender['sendText']>[0])=>{
      if(!await input.currentEmissionAllowed?.(attempt))throw new GateBlockError('denied');
      emitted();return {messageId:wamid};
    });
    await handleCustomerPickup(s.db,phone,text,business,s.ctx,s.reply);
    expect(reads).toBeGreaterThanOrEqual(2);expect(emitted).not.toHaveBeenCalled();
    expect(s.rpc.mock.calls.find(call=>call[0]==='finalize_customer_promo_pickup')?.[1]).toMatchObject({p_attempt_id:attempt,p_wamid:null,p_outcome:'failed'});
  });
  it('a mismatched actual transport credential fails the final sender guard',async()=>{
    const s=setup();vi.mocked(s.binding.resolved.sender.matchesTransport!).mockReturnValue(false);
    await handleCustomerPickup(s.db,phone,text,business,s.ctx,s.reply);
    expect(s.binding.resolved.sender.matchesTransport).toHaveBeenCalledWith('channel',business,expect.objectContaining({phoneNumberId:'12345',wabaId:'23456'}));
    expect(s.rpc.mock.calls.find(call=>call[0]==='finalize_customer_promo_pickup')?.[1]).toMatchObject({p_attempt_id:attempt,p_wamid:null,p_outcome:'failed'});
    expect(s.reply).not.toHaveBeenCalled();
  });
  it('a tenantless pending STOP that opens after issue denies code even with the merchant session unchanged',async()=>{
    const s=setup(),emitted=vi.fn();
    m.send.mockImplementation(async(input:Parameters<MessageSender['sendText']>[0])=>{
      s.rows.bot_sessions={data:[{session_data:{_pending_stop_choice:null}}]};
      if(!await input.currentEmissionAllowed?.(attempt))throw new GateBlockError('denied');
      emitted();return {messageId:wamid};
    });
    await handleCustomerPickup(s.db,phone,text,business,s.ctx,s.reply);
    expect(emitted).not.toHaveBeenCalled();
    expect(s.rpc.mock.calls.find(call=>call[0]==='finalize_customer_promo_pickup')?.[1]).toMatchObject({p_attempt_id:attempt,p_wamid:null,p_outcome:'failed'});
  });
  it.each(['transport','prefix-only','negative','definite'])('keeps uncertainty pending, only definitive rejection can finalize (%s)',async(mode)=>{
    const s=setup();m.send.mockImplementation(async(input:Parameters<MessageSender['sendText']>[0])=>{
      expect(await input.currentEmissionAllowed?.(attempt)).toBe(true);
      if(mode==='transport')throw new Error('timeout');if(mode==='definite')throw new MetaApiError('rejected',400);
      return mode==='prefix-only'?{success:true,messageId:'wamid.'}:{success:false};
    });
    await handleCustomerPickup(s.db,phone,text,business,s.ctx,s.reply);
    const final=s.rpc.mock.calls.find(call=>call[0]==='finalize_customer_promo_pickup');
    if(mode==='definite')expect(final?.[1]).toMatchObject({p_outcome:'failed'});else expect(final).toBeUndefined();
    expect(m.send).toHaveBeenCalledTimes(1);expect(s.reply).not.toHaveBeenCalled();
  });
});
