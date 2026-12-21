import { beforeEach, afterEach, describe, expect, it, vi } from 'vitest';
import type { SupabaseClient } from '@supabase/supabase-js';

const mock=vi.hoisted(()=>({enabled:true,resolve:vi.fn(),allowed:vi.fn(),reconcile:vi.fn(),templates:vi.fn(),send:vi.fn()}));
vi.mock('@/lib/channels/channel-resolver',()=>({ChannelResolver:class {resolveByBusinessId=mock.resolve;}}));
vi.mock('@/lib/rider-dispatch/recipients',()=>({customerMayGetUpdates:mock.allowed}));
vi.mock('../account-service',()=>({TitanDvaAccountService:class {reconcile=mock.reconcile;}}));
vi.mock('../paystack',()=>({TitanDvaPaystack:class {}}));
vi.mock('../config',()=>({titanDvaEntryEnabled:()=>mock.enabled,titanDvaStagingConfig:()=>({provider:{integrationId:67001},emailHmacSecret:'synthetic'})}));
import { DVA_READY_BODY,DVA_READY_TEMPLATE,authorizeDvaInlineReady,prepareDvaReadyPrompt,sweepTitanDvaReadyNotices } from '../ready-notice';
import { buildMerchantLink } from '@/lib/url';

const scope={accountId:'11111111-1111-4111-8111-111111111111',businessId:'22222222-2222-4222-8222-222222222222',customerId:'33333333-3333-4333-8333-333333333333',phone:'+2348100000000'};
const channelId='44444444-4444-4444-8444-444444444444';
const token='55555555-5555-4555-8555-555555555555';
const channel={id:channelId,channel_type:'shared',business_id:null,provider:'meta_cloud',is_active:true,connection_status:'active',waba_id:'12345',phone_number_id:'67890'};
const template=()=>({name:DVA_READY_TEMPLATE,language:'en_US',category:'UTILITY',status:'APPROVED',parameter_format:'POSITIONAL',components:[
  {type:'BODY',text:DVA_READY_BODY},{type:'BUTTONS',buttons:[{type:'URL',text:'Open shop',url:buildMerchantLink('{{1}}')}]},
]});
function fixture() {
  const rpc=vi.fn(async(name:string,_args:unknown):Promise<{data:unknown;error:null}>=>{
    switch(name) {
      case 'svc_dva_ready_candidates':return {data:[{account_id:scope.accountId,business_id:scope.businessId,customer_id:scope.customerId,phone:scope.phone}],error:null};
      case 'svc_dva_ready_claim':return {data:{status:'claimed',token,account_status:'pending'},error:null};
      case 'svc_dva_ready_dispatch':return {data:{status:'authorized',shop:'Synthetic shop'},error:null};
      case 'svc_dva_ready_prompt':return {data:{status:'pending',token},error:null};
      case 'svc_dva_ready_prompt_done':case 'svc_dva_ready_finish':return {data:true,error:null};
      default:throw Error(name);
    }
  });
  const from=vi.fn((table:string)=>({select:()=>({eq:()=>({maybeSingle:async()=>({data:table==='businesses'?{id:scope.businessId,assigned_channel_id:channelId}:channel,error:null})})})}));
  return {db:{rpc,from} as unknown as SupabaseClient,rpc};
}
beforeEach(()=>{
  vi.resetAllMocks();vi.stubEnv('TITAN_DVA_READY_NOTICES_ENABLED','true');
  mock.enabled=true;mock.resolve.mockResolvedValue({channel,cloud:{getTemplates:mock.templates},sender:{sendTemplate:mock.send}});
  mock.allowed.mockResolvedValue(true);mock.templates.mockResolvedValue({data:[template()]});
  mock.reconcile.mockResolvedValue({status:'active',accountId:scope.accountId});
  mock.send.mockResolvedValue({success:true,messageId:'wamid.synthetic'});
});
afterEach(()=>vi.unstubAllEnvs());

describe('Titan account-ready notice',()=>{
  it('stays inert with feature disabled',async()=>{
    vi.stubEnv('TITAN_DVA_READY_NOTICES_ENABLED','false');const f=fixture();
    expect(await prepareDvaReadyPrompt(f.db,scope,channelId)).toEqual({status:'manual'});
    expect(await sweepTitanDvaReadyNotices(f.db)).toEqual({processed:0,failed:0});
    expect(f.rpc).not.toHaveBeenCalled();expect(mock.send).not.toHaveBeenCalled();
  });
  it.each(['missing','PENDING','wrong-body','named'])('does not promise with %s template evidence',async issue=>{
    const t=template();if(issue==='PENDING') t.status='PENDING';
    if(issue==='wrong-body') t.components[0].text='Wrong';
    if(issue==='named') t.parameter_format='NAMED';
    mock.templates.mockResolvedValueOnce({data:issue==='missing'?[]:[t]});const f=fixture();
    expect(await prepareDvaReadyPrompt(f.db,scope,channelId)).toEqual({status:'manual'});
    expect(f.rpc).not.toHaveBeenCalled();
  });
  it('checks sender, exact template and durable admission before promising',async()=>{
    const f=fixture();expect(await prepareDvaReadyPrompt(f.db,scope,channelId)).toEqual({status:'pending',token});
    expect(f.rpc).toHaveBeenNthCalledWith(1,'svc_dva_ready_prompt',expect.objectContaining({p_prompt_token:null,p_channel_id:channelId,p_waba_id:'12345'}));
    expect(f.rpc).toHaveBeenNthCalledWith(2,'svc_dva_ready_prompt',expect.objectContaining({p_prompt_token:token}));
  });
  it('handles the pending-to-active race as inline, never a misleading pending promise',async()=>{
    const f=fixture();f.rpc.mockResolvedValueOnce({data:{status:'pending',token},error:null}).mockResolvedValueOnce({data:{status:'inline',token},error:null});
    expect(await prepareDvaReadyPrompt(f.db,scope,channelId)).toEqual({status:'inline',token});
  });
  it('will not cross the inline dispatch barrier if the final private session check fails',async()=>{
    const f=fixture();expect(await authorizeDvaInlineReady(f.db,scope,channelId,token,async()=>false)).toBe(false);
    expect(f.rpc).not.toHaveBeenCalled();
    expect(await authorizeDvaInlineReady(f.db,scope,channelId,token,async()=>true)).toBe(true);
    expect(f.rpc).toHaveBeenLastCalledWith('svc_dva_ready_dispatch',expect.objectContaining({p_token:token,p_channel_id:channelId}));
  });
  it('falls back if original claim was unavailable',async()=>{
    const f=fixture();f.rpc.mockResolvedValueOnce({data:{status:'unavailable'},error:null});
    expect(await prepareDvaReadyPrompt(f.db,scope,channelId)).toEqual({status:'manual'});
    expect(f.rpc).toHaveBeenCalledTimes(1);
  });
  it('recovers original pending account, rechecks exact sender and sends one utility template after barrier',async()=>{
    const f=fixture();expect(await sweepTitanDvaReadyNotices(f.db)).toEqual({processed:1,failed:0});
    expect(mock.reconcile).toHaveBeenCalledWith(scope,scope.accountId);
    expect(mock.resolve).toHaveBeenCalledTimes(2);
    expect(mock.send).toHaveBeenCalledOnce();
    expect(mock.send).toHaveBeenCalledWith({to:scope.phone.slice(1),templateName:DVA_READY_TEMPLATE,languageCode:'en_US',templateParams:['Synthetic shop'],buttonParams:[scope.businessId],messageCategory:'utility',noRetry:true});
    expect(f.rpc).toHaveBeenLastCalledWith('svc_dva_ready_finish',{p_account_id:scope.accountId,p_token:token,p_outcome:'sent',p_message_id:'wamid.synthetic'});
  });
  it('will not switch to a different channel between claim and dispatch',async()=>{
    const f=fixture();mock.resolve.mockResolvedValueOnce({channel,cloud:{getTemplates:mock.templates},sender:{sendTemplate:mock.send}}).mockResolvedValueOnce({channel:{...channel,id:scope.customerId},cloud:{getTemplates:mock.templates},sender:{sendTemplate:mock.send}});
    expect(await sweepTitanDvaReadyNotices(f.db)).toEqual({processed:1,failed:0});
    expect(mock.send).not.toHaveBeenCalled();expect(f.rpc).toHaveBeenLastCalledWith('svc_dva_ready_finish',expect.objectContaining({p_outcome:'pending'}));
  });
  it('never sends if authoritative dispatch denies',async()=>{
    const f=fixture();f.rpc.mockResolvedValueOnce({data:[{account_id:scope.accountId,business_id:scope.businessId,customer_id:scope.customerId,phone:scope.phone}],error:null}).mockResolvedValueOnce({data:{status:'claimed',token,account_status:'active'},error:null}).mockResolvedValueOnce({data:{status:'unavailable'},error:null});
    expect(await sweepTitanDvaReadyNotices(f.db)).toEqual({processed:1,failed:0});
    expect(mock.send).not.toHaveBeenCalled();
  });
  it('terminalizes an explicit provider review rather than silently repeating it',async()=>{
    const f=fixture();mock.reconcile.mockResolvedValueOnce({status:'review',accountId:scope.accountId});
    expect(await sweepTitanDvaReadyNotices(f.db)).toEqual({processed:1,failed:0});
    expect(mock.send).not.toHaveBeenCalled();
    expect(f.rpc).toHaveBeenLastCalledWith('svc_dva_ready_finish',expect.objectContaining({p_outcome:'review'}));
  });
  it('records indeterminate send once on a transport error',async()=>{
    const f=fixture();mock.send.mockRejectedValueOnce(Error('synthetic timeout'));
    expect(await sweepTitanDvaReadyNotices(f.db)).toEqual({processed:1,failed:1});
    expect(mock.send).toHaveBeenCalledOnce();expect(f.rpc).toHaveBeenLastCalledWith('svc_dva_ready_finish',expect.objectContaining({p_outcome:'indeterminate',p_message_id:null}));
  });
});
