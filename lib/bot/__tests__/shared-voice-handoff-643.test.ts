import { beforeEach, describe, expect, it, vi } from 'vitest';
import { escalateToHuman } from '../handoff.service';
import type { SupabaseClient } from '@supabase/supabase-js';
import type { MessageSender } from '@/lib/channels/message-sender';
import { resolveProactiveLocalization } from '@/lib/payments/proactive-localization';
import { dispatchWebhook } from '@/lib/webhooks/dispatcher';
import { queueMerchantAlert } from '@/lib/merchant-notifications/alerts';

vi.mock('@/lib/payments/proactive-localization',()=>({resolveProactiveLocalization:vi.fn()}));
vi.mock('@/lib/webhooks/dispatcher',()=>({dispatchWebhook:vi.fn(async()=>{})}));
vi.mock('@/lib/merchant-notifications/alerts',()=>({queueMerchantAlert:vi.fn(async()=>{})}));

describe('shared voice scoped human escalation M643',()=>{
  let selected:boolean;
  const sender={sendText:vi.fn(async()=>({success:true}))};
  const insert=vi.fn(async()=>({data:null,error:null}));
  const rpc=vi.fn(async (name:string,args:Record<string,unknown>)=>{
    if(name!=='escalate_shared_voice') throw new Error('unfenced handoff');
    return {data:selected?{success:true,outcome:'created',conversation_id:'conversation-id',session_version:Number(args.p_session_version)+1}
      :{success:false,reason:'stale_voice'},error:null};
  });
  const db={rpc,from:vi.fn(()=>({insert}))};
  let version:number;
  const run=()=>escalateToHuman({
    supabase:db as unknown as SupabaseClient,sender:sender as unknown as MessageSender,from:'234800000001',
    businessId:'merchant-a',businessName:'Merchant A',sessionId:'session-a',sessionData:{_inbound_channel_id:'shared-channel'},
    currentStep:'select_service',customerName:null,
    sharedVoice:{messageId:'signed-voice',claimToken:'claim-token',sessionVersion:version,
      onCommitted:value=>{version=value;},recheck:async()=>selected},
  });
  beforeEach(()=>{
    vi.clearAllMocks();selected=true;version=4;
    vi.mocked(resolveProactiveLocalization).mockImplementation(async()=>({language:'en'} as Awaited<ReturnType<typeof resolveProactiveLocalization>>));
  });
  it('passed localization and wrapper create only an authorized handoff and recheck on the committed version',async()=>{
    expect(await run()).toEqual({success:true});expect(version).toBe(5);
    expect(rpc).toHaveBeenCalledWith('escalate_shared_voice',expect.objectContaining({
      p_message_id:'signed-voice',p_claim_token:'claim-token',p_session_version:4,p_session_id:'session-a',p_business_id:'merchant-a',
    }));
    expect(sender.sendText).toHaveBeenCalledOnce();expect(insert).toHaveBeenCalledOnce();
    expect(dispatchWebhook).toHaveBeenCalledOnce();expect(queueMerchantAlert).toHaveBeenCalledOnce();
  });
  it('a merchant switch during asynchronous localization causes no handoff confirmation or downstream notification',async()=>{
    vi.mocked(resolveProactiveLocalization).mockImplementationOnce(async()=>{
      await Promise.resolve();selected=false;
      return {language:'en'} as Awaited<ReturnType<typeof resolveProactiveLocalization>>;
    });
    expect(await run()).toEqual({success:false,reason:'stale_voice'});
    expect(rpc).toHaveBeenCalledOnce();expect(version).toBe(4);
    expect(sender.sendText).not.toHaveBeenCalled();expect(insert).not.toHaveBeenCalled();
    expect(dispatchWebhook).not.toHaveBeenCalled();expect(queueMerchantAlert).not.toHaveBeenCalled();
  });
  it('a switch after valid commit but before confirmation suppresses customer and merchant sends',async()=>{
    rpc.mockImplementationOnce(async()=>{selected=false;return {data:{success:true,outcome:'created',conversation_id:'conversation-id',session_version:5},error:null};});
    expect(await run()).toEqual({success:true});expect(version).toBe(5);
    expect(sender.sendText).not.toHaveBeenCalled();expect(insert).not.toHaveBeenCalled();
    expect(dispatchWebhook).not.toHaveBeenCalled();expect(queueMerchantAlert).not.toHaveBeenCalled();
  });
});
