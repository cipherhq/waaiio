import { describe, it, expect, vi, beforeEach } from 'vitest';
const mocks=vi.hoisted(()=>({execute:vi.fn().mockResolvedValue(undefined)}));
vi.mock('@/lib/bot/flows/executor',()=>({FlowExecutor:class {execute=mocks.execute;}}));
vi.mock('@/lib/countries',()=>({loadCountries:vi.fn().mockResolvedValue([])}));
vi.mock('@/lib/rate-limit',()=>({checkRateLimitAsync:vi.fn().mockResolvedValue({allowed:true})}));
vi.mock('@/lib/platformSettings',()=>({loadPlatformSettings:vi.fn().mockResolvedValue({bot_rate_limit_per_minute:30})}));
vi.mock('@/lib/bot/launch-optin',()=>({handleLaunchOptIn:vi.fn().mockResolvedValue(false)}));
vi.mock('@/lib/bot/translations',()=>({createOverridesLoader:()=>({get:async()=>({}),empty:{}}),runWithTranslationOverrides:(_x:unknown,fn:()=>unknown)=>fn()}));
vi.mock('@/lib/bot/flows/shared/notify-owner',()=>({notifyOwnerGeneric:vi.fn().mockResolvedValue(undefined)}));
vi.mock('@sentry/nextjs',()=>({captureException:vi.fn(),captureMessage:vi.fn()}));
import { BotService } from '@/lib/bot/bot.service';
const biz={id:'business',name:'Host',slug:'host',category:'events',flow_type:'ticketing',subscription_tier:'business',metadata:{},country_code:'US'};
const party={id:'party',name:'Party',date:'2027-01-01',allow_plus_ones:false,ask_dietary:false,question_definitions:[{id:'access',label:'Access?',type:'yes_no',required:true}],question_revision:1,businesses:biz};
function harness(phone='15551234567', channel?: 'shared' | 'dedicated', protectedChat=false, boundCustomBusiness?: string) {
 const calls:Record<string,unknown>[]=[]; const updates:string[]=[]; const eqs:[string,string,unknown][]=[];
 const sender={sendText:vi.fn().mockResolvedValue({success:true}),bindBusiness:vi.fn()};
 let row: Record<string, any> | null=null;
 let binding=0;
 const rpc=vi.fn(async (fn: string,args?: any) => {
   if (!channel) return {data:{status:'maybe'},error:null};
   if (fn==='get_shared_conversation' || fn==='get_bot_context') return {data:{version:binding,business_id:row?.business_id??(fn==='get_shared_conversation' ? boundCustomBusiness??null : null),session: protectedChat ? {id:'protected', current_step:'chat_handoff',session_data:{}} : row,has_session:!!row},error:null};
   if (fn==='select_shared_conversation') { if (args.p_expected_version!==binding) return {data:false,error:null}; binding++; return {data:true,error:null}; }
   if (fn==='update_session_cas') { row={...row,version:(row?.version??0)+1,current_step:args.p_current_step,session_data:args.p_session_data}; return {data:{success:true,version:row.version},error:null}; }
   return {data:{status:'maybe'},error:null};
 });
 const db={rpc,from:(table:string)=>{
   const filters:Record<string,unknown>={}; let columns=''; let inserted:Record<string,unknown>|undefined;
   const data=()=> table==='platform_settings'?{value:false}:table==='businesses'&&channel?{id:'business',status:'active',wa_method:channel,assigned_channel_id:'channel',metadata:{}}:table==='custom_flow_sessions'?(boundCustomBusiness && filters.business_id===boundCustomBusiness && filters.whatsapp_number===phone && filters.is_active===true ? {id:'custom-active'} : null):table==='bot_sessions'?(inserted?{id:'session',version:0,...inserted}:null):table==='event_invites'?(filters.event_id?null:{id:'00000000-0000-4000-a489-000000000007',party_id:'party',business_id:'business',guest_phone:phone,invite_token:'a'.repeat(24),status:'maybe',plus_ones:0,custom_answers:{},parties:party}):null;
   const q:any={select:(s:string)=>{columns=s;return q;},eq:(k:string,v:unknown)=>{filters[k]=v;eqs.push([table,k,v]);return q;},not:(k:string)=>{filters[k]=true;return q;},neq:()=>q,or:()=>q,in:()=>q,order:()=>q,limit:()=>q,gte:()=>q,lt:(k:string,v:unknown)=>{filters[k]=v;return q;},is:()=>q,update:()=>{updates.push(table);return q;},insert:(v:Record<string,unknown>)=>{inserted=v;calls.push(v);if(table==='bot_sessions') row={id:'session',version:0,...v};return q;},single:async()=>({data:data(),error:null}),maybeSingle:async()=>({data:data(),error:null}),then:(resolve:(v:unknown)=>unknown)=>Promise.resolve({data:data(),error:null}).then(resolve)};
   return q;
 }};
 const intelligence={isTimedOut:()=>({timedOut:false}),containsProfanity:()=>false};
 const bot=new BotService(db as never,sender as never,{} as never,intelligence as never,undefined,channel?{id:'channel',channel_type:channel,business_id:channel==='dedicated'?'business':null}:null);
 return {bot,sender,rpc,calls,updates,eqs,session:()=>row};
}
beforeEach(()=>vi.clearAllMocks());
describe('real BotService Party RSVP entry',()=>{
 // Owner decision 2026-11-29 "Friendly + code at end": the RSVP page link now pre-fills a sentence.
 it.each([
  ['friendly link text',`Hi! I'd like to RSVP to Party. (Ref: ${'a'.repeat(24)})`],
  ['old link text',`RSVP ${'a'.repeat(24)}`],
  ['old friendly RSVP for wording',`Hi! I'd like to RSVP for Party. (Ref: ${'a'.repeat(24)})`],
 ])('%s starts the RSVP flow for exactly that invite token and the sender phone',async(_label,text)=>{
   const h=harness(); await h.bot.handleMessage('15551234567',text,'text');
   expect(h.eqs).toContainEqual(['event_invites','invite_token','a'.repeat(24)]);
   expect(h.calls[0]).toMatchObject({business_id:'business',current_step:'rsvp_welcome',session_data:{rsvp_token:'a'.repeat(24),rsvp_party_id:'party'}});
   expect(mocks.execute).toHaveBeenCalledTimes(1);
 });
 it('a fake ref inside the party name is ignored; only the final ref is looked up',async()=>{
   const h=harness(); await h.bot.handleMessage('15551234567',`Hi! I'd like to RSVP to Party (Ref: ${'b'.repeat(24)}). (Ref: ${'a'.repeat(24)})`,'text');
   expect(h.eqs.filter(e=>e[1]==='invite_token').map(e=>e[2])).toEqual(['a'.repeat(24),'a'.repeat(24)]);
 });
 it('rejects mismatched sender before shared completion or session creation',async()=>{
   const h=harness('15559999999'); await h.bot.handleMessage('15551234567','rsvp_yes_00000000-0000-4000-a489-000000000007','text');
   expect(h.rpc.mock.calls.filter((call: unknown[]) => call[0] !== 'record_customer_inbound')).toEqual([]); expect(h.calls).toHaveLength(0); expect(mocks.execute).not.toHaveBeenCalled();
   expect(h.sender.sendText).toHaveBeenCalledWith(expect.objectContaining({text:expect.stringContaining('Invitation unavailable')}));
 });
 it('#1005 PR 3a: Accepted button on a party with questions sends one RSVP page link and starts no chat questions',async()=>{
   const h=harness(); await h.bot.handleMessage('15551234567','rsvp_yes_00000000-0000-4000-a489-000000000007','text');
   expect(h.rpc.mock.calls.filter((call: unknown[]) => call[0] !== 'record_customer_inbound')).toEqual([]); expect(h.updates).not.toContain('event_invites');
   expect(h.calls).toHaveLength(0); expect(mocks.execute).not.toHaveBeenCalled();
   expect(h.sender.bindBusiness).toHaveBeenCalledWith('business');
   expect(h.sender.sendText).toHaveBeenCalledTimes(1);
   expect(h.sender.sendText).toHaveBeenCalledWith({to:'15551234567',text:expect.stringContaining(`/rsvp/${'a'.repeat(24)}?rsvp=yes`)});
 });
 it('#1005 PR 3a: if the link cannot be sent, falls back to question collection without direct RSVP mutation',async()=>{
   const h=harness(); h.sender.sendText.mockRejectedValueOnce(new Error('send failed'));
   await h.bot.handleMessage('15551234567','rsvp_yes_00000000-0000-4000-a489-000000000007','text');
   expect(h.rpc.mock.calls.filter((call: unknown[]) => call[0] !== 'record_customer_inbound')).toEqual([]); expect(mocks.execute).toHaveBeenCalledTimes(1); expect(h.updates).not.toContain('event_invites');
   expect(h.calls[0]).toMatchObject({business_id:'business',current_step:'rsvp_plus_ones',session_data:{rsvp_token:'a'.repeat(24),rsvp_response:'accepted',rsvp_revision:1,rsvp_questions:party.question_definitions}});
 });
});

describe('new authenticated RSVP entry', () => {
  const text = `Hi! I'd like to RSVP to Party. Tap Send to continue. (Ref: ${'a'.repeat(24)})`;
  it.each(['shared','dedicated'] as const)('binds the invited business and launches RSVP on %s', async channel => {
    const h=harness('15551234567',channel);
    await h.bot.handleMessage('15551234567',text,'text','number',channel==='dedicated'?'business':undefined,undefined,'wamid.rsvp');
    expect(h.session()).toMatchObject({business_id:'business',current_step:'rsvp_welcome',session_data:{rsvp_token:'a'.repeat(24),_inbound_channel_id:'channel'}});
    if (channel==='shared') expect(h.rpc).toHaveBeenCalledWith('select_shared_conversation',expect.objectContaining({p_channel_id:'channel',p_session_id:'session',p_expected_version:0}));
    expect(mocks.execute).toHaveBeenCalledTimes(1);
  });
  it('keeps the current bound custom flow when the ordinary session has expired', async () => {
    const h=harness('15551234567','shared',false,'other-business');
    await h.bot.handleMessage('15551234567',text,'text','number',undefined,undefined,'wamid.rsvp.boundcustom');
    expect(h.eqs).toContainEqual(['custom_flow_sessions','business_id','other-business']);
    expect(h.calls).toHaveLength(0);
    expect(h.updates).not.toContain('custom_flow_sessions');
    expect(h.rpc).not.toHaveBeenCalledWith('select_shared_conversation',expect.anything());
    expect(h.rpc).not.toHaveBeenCalledWith('update_session_cas',expect.anything());
    expect(h.sender.bindBusiness).not.toHaveBeenCalled();
    expect(mocks.execute).not.toHaveBeenCalled();
    expect(h.sender.sendText).toHaveBeenCalledExactlyOnceWith({to:'15551234567',text:expect.stringContaining('Please finish your current conversation')});
  });
  it('keeps protected staff chat without looking up an invite or creating a session', async () => {
    const h=harness('15551234567','shared',true);
    await h.bot.handleMessage('15551234567',text,'text','number',undefined,undefined,'wamid.rsvp.protected');
    expect(h.eqs.some(e=>e[0]==='event_invites')).toBe(false);
    expect(h.calls).toHaveLength(0);
    expect(mocks.execute).not.toHaveBeenCalled();
  });
});
