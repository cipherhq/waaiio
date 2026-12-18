/** Actual inbound BotService routing with recording mocked database/provider.
 * Native PostgreSQL authority and delivery billing are certified in their own suites. */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { BotService } from '../bot.service';
import type { BotSession } from '../bot-types';
import { createCaptureSender } from './bot-harness';
import { classifyVerifyInbound } from '@/lib/genuine/bot-routing';
import { hashGenuineCode, hashGenuinePhone } from '@/lib/genuine/crypto';
import { openVerifyDraft, sealVerifyDraft, type VerifyDraftScope } from '@/lib/genuine/session-draft';
import { hashPromoCode } from '@/lib/promotions/crypto';
import type { VerifyCheckResult } from '@/lib/genuine/check';

const promo = vi.hoisted(() => vi.fn(async () => ({ handled: true })));
const promoActive = vi.hoisted(() => vi.fn(async () => false));
const rules = vi.hoisted(() => vi.fn(async () => undefined));
vi.mock('../handlers/promo-verification', () => ({ handlePromoVerification: promo }));
vi.mock('@/lib/promotions/entry', async importOriginal => ({ ...await importOriginal<typeof import('@/lib/promotions/entry')>(), hasActivePromoCampaigns: promoActive, getActivePromoEntryCampaigns: vi.fn(async () => [{ id: 'campaign' }]), renderPromoEntryMessage: vi.fn(() => 'Enter your promo code') }));
vi.mock('../automation/rules-engine', () => ({ evaluateRules: rules }));
vi.mock('@/lib/posthog/flags', () => ({ isFeatureEnabledServer: vi.fn().mockResolvedValue(false), FLAGS: {} }));
vi.mock('@/lib/trial-status', () => ({ resolveFeatureTrialEndsAt: vi.fn().mockResolvedValue(null), resolveLimitTier: vi.fn().mockResolvedValue('business'), resolveTrialCredit: vi.fn().mockResolvedValue(false), resolveTrialStatus: vi.fn().mockResolvedValue(false) }));
vi.mock('@/lib/rate-limit', () => ({ checkRateLimitAsync: vi.fn().mockResolvedValue({ allowed: true, remaining: 10 }), checkRateLimit: vi.fn(() => ({ allowed: true, remaining: 10 })) }));
vi.mock('@/lib/countries', () => ({ loadCountries: vi.fn().mockResolvedValue([]), getCountry: vi.fn(), getCountryList: vi.fn().mockReturnValue([]), isValidCountryCode: vi.fn().mockReturnValue(true), getDialingCodeMap: vi.fn().mockReturnValue({}) }));
vi.mock('@/lib/platformSettings', () => ({ loadPlatformSettings: vi.fn().mockResolvedValue({ bot_rate_limit_per_minute: 30, conversation_limits: { business: 10000 } }), getPlatformSettingsSync: vi.fn(() => ({ customer_repeat_message_limit: 3, abuse_cooldown_soft_minutes: 5 })) }));
vi.mock('@sentry/nextjs', () => ({ captureException: vi.fn(), captureMessage: vi.fn() }));
vi.mock('../transaction-followups', async importOriginal => ({ ...await importOriginal<typeof import('../transaction-followups')>(), dismissTransactionFollowups: vi.fn(async () => undefined) }));
// M653 supplies this billing purpose in ordered integration. Here the provider
// is an in-memory sender and never calls billing or WhatsApp endpoints.
vi.mock('@/lib/messaging/reply-fair-use', async importOriginal => ({ ...await importOriginal<typeof import('@/lib/messaging/reply-fair-use')>(), isBillingPurpose: (value: unknown) => value === 'genuine_check' }));

const PHONE = '2348011112222';
const A = '00000000-0000-0000-0000-000000000001';
const B = '00000000-0000-0000-0000-000000000002';
const EVENT = '00000000-0000-0000-0000-000000000003';
const CODE = 'ABCD12345678';
const CH = 'channel-123';
const MSG = 'wamid.synthetic-verify-message';
const config = [{capability:'genuine_check',is_enabled:true,sort_order:0},{capability:'scheduling',is_enabled:true,sort_order:1},{capability:'promo_verification',is_enabled:true,sort_order:2}];
function shop(id: string, channel: string) { return { id, name: id === A ? 'Brand A' : 'Brand B', bot_code: id === A ? 'BRANDA' : 'BRANDB', status:'active', messaging_suspended:false, assigned_channel_id:CH, wa_method:channel === 'shared' ? 'shared' : 'own', metadata:{}, category:'salon', flow_type:'scheduling', subscription_tier:'business', timezone:'UTC', trial_ends_at:null, is_whitelabel:false }; }
function sess(id: string, step: string, extra: Record<string, unknown> = {}): BotSession {
  return { id: `session-${id}`, whatsapp_number: PHONE, user_id:null, business_id:id, current_step:step, is_active:true, expires_at:'2099-01-01T00:00:00Z', version:4,
    session_data:{ _inbound_channel_id:CH, business_id:id, capabilities:['scheduling','promo_verification'], biz_resolution:'dedicated_number', ...extra } };
}
type RpcCall = { name:string; args:Record<string, unknown> };
function fixture(initial: BotSession | null, opts: { channel?: 'shared'|'dedicated'; cas?: boolean; granted?: boolean; result?: VerifyCheckResult; blocked?:boolean; off?:boolean; switchAfterCheck?:boolean; reportStatus?:'eligible'|'already'|'unavailable'; menuCaps?:string[]; serviceCount?:number; menuLabel?:string; tappedFrom?:string; autoReply?:boolean; exactCode?:boolean; rejectMenuCas?:boolean; grantReadError?:boolean; cancelOrder?:boolean; tappedRecipient?:string; tappedChannel?:string; switchOnMenuClaim?:boolean; pausedMenu?:boolean } = {}) {
  const channel=opts.channel ?? 'shared';
  const effectiveConfig = opts.menuCaps ? opts.menuCaps.map((capability,sort_order)=>({capability,is_enabled:true,sort_order})) : config;
  // A previously configured Verify-only shop explicitly disabled public
  // capabilities. A lone managed row otherwise preserves legacy defaults.
  if (opts.menuCaps?.length === 1 && opts.menuCaps[0] === 'genuine_check') effectiveConfig.push({capability:'scheduling',is_enabled:false,sort_order:1});
  const sessions=new Map<string, BotSession>(); if (initial?.business_id) sessions.set(initial.business_id, initial);
  let selected=initial?.business_id ?? null;
  let bindingVersion=initial ? 7 : 0;
  let reported = false;
  const calls: RpcCall[]=[];
  const reads: Array<{ table:string; filters:Record<string,unknown>; action:string; payload?:unknown }>=[];
  let result=opts.result ?? { result:'first', replay:false, check_event_id:EVENT, product_name:'Milk', batch_label:'Batch X' };
  const response = (data:unknown,count?:number) => ({ data, error:null, count });
  const client = {
    from: vi.fn((table: string) => {
      const record = {table,filters:{} as Record<string,unknown>,action:'select',payload:undefined as unknown}; reads.push(record);
      const chain: Record<string, any> = {};
      for(const action of ['eq','neq','ilike','is','not','lt','gt','gte','lte','in','or','order','limit','range','filter','contains','match']) chain[action]=vi.fn((column:string,value:unknown)=>{record.filters[column]=value;return chain;});
      chain.select=vi.fn(()=>chain);
      for(const action of ['insert','update','upsert','delete']) chain[action]=vi.fn((payload?:unknown)=>{record.action=action;record.payload=payload;return chain;});
      const data=()=>{
        if(table==='platform_settings')return {value:false};
        if(table==='ai_conversation_config')return {enabled_languages:['en']};
        if(table==='whatsapp_channels')return {id:CH,channel_type:channel,business_id:channel==='shared'?null:A};
        if(table==='businesses'){
          if(record.filters.bot_code){const code=String(record.filters.bot_code).toUpperCase(); return code==='BRANDA'?shop(A,channel):code==='BRANDB'||(code===CODE&&opts.exactCode)?shop(B,channel):null;}
          return record.filters.id===B?shop(B,channel):shop(A,channel);
        }
        if(table==='business_capabilities') return opts.granted===false?effectiveConfig.filter(c=>c.capability!=='genuine_check'):effectiveConfig;
        if(table==='capability_overrides') return opts.granted===false?[]:[{capability:'genuine_check'}];
        if(table==='bot_translation_overrides') return opts.menuLabel ? [{lang:'en',key:'cap.genuine_check',value:opts.menuLabel},{lang:'en',key:'genuine.button_check',value:'Should not override'}] : [];
        if(table==='message_send_attempts' && record.filters.meta_message_id) return record.filters.business_id===opts.tappedFrom
          && (!record.filters.recipient_phone || record.filters.recipient_phone===(opts.tappedRecipient??PHONE))
          && (!record.filters.channel_id || record.filters.channel_id===(opts.tappedChannel??CH))?{id:'attempt'}:null;
        if(table==='bot_sessions' && record.action==='insert'){
          const row=record.payload as Partial<BotSession>;const next={id:`new-${row.business_id}`,version:0,...row} as BotSession; sessions.set(next.business_id!,next);return next;
        }
        if(table==='bot_sessions' && record.action==='select')return null;
        return null;
      };
      chain.single=vi.fn(async()=>response(data()));chain.maybeSingle=vi.fn(async()=>response(data()));
      chain.then=(ok:(value:unknown)=>unknown,bad:(error:unknown)=>unknown)=>Promise.resolve(
        opts.grantReadError && table==='business_capabilities' ? {data:null,error:{message:'unreadable'}}
          : response(data(),table==='blocked_phones'?opts.blocked?1:0:table==='services'?opts.serviceCount??0:0)).then(ok,bad);
      return chain;
    }),
    rpc: vi.fn(async (name:string,args:Record<string,unknown>={})=>{
      calls.push({name,args});
      if(name==='get_shared_conversation')return response({business_id:selected,version:bindingVersion,session:selected?sessions.get(selected):null,moved:false});
      if(name==='get_bot_context'){
        const row=sessions.get(String(args.p_business_id));return response({has_session:!!row,session:row??null,business:shop(String(args.p_business_id),channel),capabilities:effectiveConfig,capability_overrides:opts.granted===false?[]:['genuine_check']});
      }
      if(name==='select_shared_conversation'){
        if(opts.cas===false || args.p_expected_version!==bindingVersion)return response(false);
        const row=[...sessions.values()].find(v=>v.id===args.p_session_id); if(!row)return response(false);selected=row.business_id;bindingVersion++;return response(true);
      }
      if(name==='update_session_cas'){
        const nextData = args.p_session_data as {_verify?: {mode?: string}; _force_capability_menu?:boolean}|undefined;
        if(opts.rejectMenuCas && (nextData?._verify?.mode==='ask_code' || nextData?._force_capability_menu===true)) return response({success:false,reason:'version_conflict'});
        const row=[...sessions.values()].find(s=>s.id===args.p_session_id);
        if(!row || args.p_expected_version!==row.version)return response({success:false,reason:'version_conflict'});
        const next={...row,version:row.version+1,current_step:String(args.p_current_step),session_data:args.p_session_data as Record<string,unknown>}; sessions.set(next.business_id!,next);
        if(opts.switchOnMenuClaim) {selected=B;bindingVersion++;}
        return response({success:true,version:next.version});
      }
      if(name==='cancel_order_immediate' && opts.cancelOrder) return response({cancelled:true});
      if(name==='deactivate_session_atomic' && opts.cancelOrder) {
        const row=[...sessions.values()].find(s=>s.id===args.p_session_id);
        if(row) {row.is_active=false;row.version++;}
        return response({success:true});
      }
      if(name==='svc_genuine_bot_ready_653')return response(!opts.off);
      if(name==='svc_genuine_report_status_654')return response(reported ? 'already' : opts.reportStatus ?? 'eligible');
      if(name==='svc_genuine_submit_report_654'){ if(reported)return response('already'); reported=true;return response('created'); }
      if(name==='svc_genuine_check_v2_649'){ if(opts.switchAfterCheck)bindingVersion++; return response(result); }
      if(name==='record_customer_inbound')return response({repeat_count:1,paused:!!opts.pausedMenu});
      if(name==='svc_claim_bot_visit_start')return response(true);
      return response(null);
    }),
  };
  const sender=createCaptureSender();
  sender.bindBusiness=vi.fn();sender.enterPlatformDiscovery=vi.fn();
  const standalone={loadWhatsAppConfigBundle:vi.fn(async()=>({auto_reply_enabled:!!opts.autoReply,business_hours:opts.autoReply?{timezone:'UTC'}:null,away_message:'We are closed right now.',templates:{greeting:'Welcome'},welcome_buttons:[],alias:null})),checkTierLimitsFromBusiness:vi.fn(async()=>({allowed:true})),fillTemplate:vi.fn((t:string)=>t),getBotAlias:vi.fn(async()=>null)};
  const intel={getHelpText:vi.fn(()=>''),getPersonaGreeting:vi.fn(()=>''),getContextualHelp:vi.fn(()=>''),isTimedOut:vi.fn(()=>({timedOut:false,remaining:0})),containsProfanity:vi.fn(()=>false),recordProfanity:vi.fn(()=>({timeout:false,warn:false})),resetAbuse:vi.fn()};
  const inbound=(text:string,type='text',messageId=MSG,location?:{latitude:number,longitude:number})=>{
    const bot=new BotService(client as never,sender,standalone as never,intel as never,undefined,{id:CH,channel_type:channel,business_id:channel==='dedicated'?A:null},opts.tappedFrom?'wamid.menu-source':undefined);bot.markSuspensionGated();
    if(location) bot.setInboundLocation(location);
    return bot.handleMessage(PHONE,text,type,'provider-number',channel==='dedicated'?A:undefined,undefined,messageId);
  };
  const check=()=>calls.filter(c=>c.name==='svc_genuine_check_v2_649');
  return {inbound,client,sender,sessions,calls,reads,check,setResult:(next:VerifyCheckResult)=>{result=next;}};
}


function storedDraft(f:ReturnType<typeof fixture>,id=A) {
  const session=f.sessions.get(id)!;
  const marker=session.session_data._verify as {mode:VerifyDraftScope['kind'];challengeId:string;eventId?:string;sealed:string};
  const scope={kind:marker.mode,businessId:id,sessionId:session.id,channelId:CH,from:PHONE,version:session.version,challengeId:marker.challengeId,eventId:marker.eventId};
  return {session,marker,scope,draft:openVerifyDraft(scope,marker.sealed)};
}

beforeEach(()=>{vi.clearAllMocks();promoActive.mockResolvedValue(false);vi.stubEnv('WAAIIO_VERIFY_ENABLED','true');vi.stubEnv('WAAIIO_VERIFY_MAINTENANCE_ENABLED','true');vi.stubEnv('GENUINE_CODE_HMAC_KEY','synthetic-verify-code-key-aaaaaaaaaaaa');vi.stubEnv('GENUINE_PHONE_HMAC_KEY','synthetic-verify-phone-key-bbbbbbbbbbbb');vi.stubEnv('PROMO_HMAC_KEY','synthetic-promo-hmac-key-cccccccccccc');vi.stubEnv('TOKEN_ENCRYPTION_KEY','00'.repeat(32));});
afterEach(()=>vi.unstubAllEnvs());

describe('Verify inbound typed routes through actual BotService',()=>{
  it('binds a new shared scan to the exact merchant before a dual-domain check, preserving deferred first contact',async()=>{
    const f=fixture(null);await f.inbound(`BRANDA:verify:${CODE}`);
    expect(f.check()).toHaveLength(1);
    expect(f.check()[0].args).toMatchObject({p_business_id:A,p_genuine_hash:hashGenuineCode(CODE),p_promo_hash:null,p_phone_key:hashGenuinePhone('+'+PHONE),p_mode:'explicit',p_inbound_message_id:MSG});
    expect(f.calls.findIndex(c=>c.name==='select_shared_conversation')).toBeLessThan(f.calls.findIndex(c=>c.name==='svc_genuine_check_v2_649'));
    expect(f.sessions.get(A)?.session_data).toMatchObject({_verify_created_by_check:true,_verify:{mode:'after_check',eventId:EVENT}});
    expect(f.calls.some(c=>c.name==='svc_claim_bot_visit_start')).toBe(false);
    expect(f.sender.sendButtons).toHaveBeenCalledWith(expect.objectContaining({billingPurpose:'genuine_check',messageCategory:'service',noRetry:true}));
    expect(JSON.stringify(f.sessions.get(A))).not.toContain(CODE);expect(rules).not.toHaveBeenCalled();expect(promo).not.toHaveBeenCalled();
  });
  it('a shared B session switches only through canonical CAS and keeps the B flow step',async()=>{
    const f=fixture(sess(B,'collect_name'));await f.inbound(`BRANDA:verify:${CODE}`);
    expect(f.check().map(c=>c.args.p_business_id)).toEqual([A]);expect(f.sessions.get(B)?.current_step).toBe('collect_name');
    expect(f.calls.find(c=>c.name==='select_shared_conversation')?.args).toMatchObject({p_channel_id:CH,p_expected_version:7});
  });
  it('a shared switch does not copy the previous shop language to the scanned merchant',async()=>{
    const f=fixture(sess(B,'collect_name',{_detected_language:'yo'}));await f.inbound(`BRANDA:verify:${CODE}`);
    expect(f.sessions.get(A)?.session_data._detected_language).toBeUndefined();
    expect(f.sender.getMessages().some(m=>(m.body??m.text??'').includes('Genuine product from Brand A'))).toBe(true);
  });
  it('stale shared binding cannot check or send a result',async()=>{
    const f=fixture(sess(B,'collect_name'),{cas:false});await f.inbound(`BRANDA:verify:${CODE}`);
    expect(f.check()).toHaveLength(0);expect(f.sender.sendButtons).not.toHaveBeenCalled();expect(promo).not.toHaveBeenCalled();
  });
  it.each(['dedicated','shared'] as const)('unavailable %s QR binds the exact target and renders ordinary choices without checking inventory',async channel=>{
    const f=fixture(channel==='shared'?sess(B,'collect_name'):null,{channel,granted:false,menuCaps:['scheduling'],serviceCount:1});
    await f.inbound(`BRANDA:verify:${CODE}`);
    expect(f.check()).toHaveLength(0);
    expect(f.sender.sendText).toHaveBeenCalledWith(expect.objectContaining({text:"Genuine checks aren't available for Brand A right now. Please contact Brand A.",billingPurpose:'genuine_check',noRetry:true}));
    expect(f.sender.hasButtonWithId('cap_scheduling')||f.sender.getMessages().some(m=>m.items?.some(i=>i.postbackText==='cap_scheduling'))).toBe(true);
    expect(f.sender.hasButtonWithId('cap_genuine_check')).toBe(false);
    expect(f.sessions.get(A)?.current_step).toBe('select_capability');
    expect(f.sessions.get(A)?.session_data._verify).toBeUndefined();
    expect(f.sessions.get(A)?.session_data.capabilities).not.toContain('genuine_check');
    expect(f.sender.bindBusiness).toHaveBeenCalledWith(A);
    expect(JSON.stringify(f.sessions.get(A))).not.toContain(CODE);
    if(channel==='shared') {
      expect(f.calls.find(c=>c.name==='select_shared_conversation')?.args).toMatchObject({p_channel_id:CH,p_expected_version:7});
      expect(f.sessions.get(B)?.current_step).toBe('collect_name');
    }
    expect(promo).not.toHaveBeenCalled();expect(rules).not.toHaveBeenCalled();
  });
  it('an unreadable grant cannot authorize a scanned merchant binding or menu',async()=>{
    const f=fixture(sess(B,'collect_name'),{grantReadError:true});await f.inbound(`BRANDA:verify:${CODE}`);
    expect(f.check()).toHaveLength(0);expect(f.calls.some(c=>c.name==='select_shared_conversation')).toBe(false);
    expect(f.sender.sendText).not.toHaveBeenCalled();expect(f.sender.sendButtons).not.toHaveBeenCalled();
  });
  it('unavailable QR with stale shared binding sends nothing',async()=>{
    const f=fixture(sess(B,'collect_name'),{granted:false,cas:false});await f.inbound(`BRANDA:verify:${CODE}`);
    expect(f.check()).toHaveLength(0);expect(f.sender.sendText).not.toHaveBeenCalled();expect(f.sender.sendButtons).not.toHaveBeenCalled();
  });
  it('unavailable QR with a stale target session CAS emits no unavailable or menu reply',async()=>{
    const f=fixture(null,{channel:'dedicated',granted:false,rejectMenuCas:true});await f.inbound(`BRANDA:verify:${CODE}`);
    expect(f.check()).toHaveLength(0);expect(f.sender.sendText).not.toHaveBeenCalled();expect(f.sender.sendButtons).not.toHaveBeenCalled();
  });
  it('ordinary input at an ungranted brand still reaches the existing promo route',async()=>{
    const f=fixture(sess(A,'select_capability'),{channel:'dedicated',granted:false});await f.inbound(CODE);
    expect(f.check()).toHaveLength(0);expect(promo).toHaveBeenCalledTimes(1);
    expect(f.sender.sendText).not.toHaveBeenCalled();
  });
  it('unavailable QR during an active target checkout offers scoped Menu without implicit cancellation',async()=>{
    const f=fixture(sess(A,'await_payment',{active_capability:'ordering',order_id:EVENT}),{granted:false,channel:'dedicated'});
    await f.inbound(`BRANDA:verify:${CODE}`);
    expect(f.sender.sendButtons).toHaveBeenCalledWith(expect.objectContaining({body:"Genuine checks aren't available for Brand A right now. Please contact Brand A.",buttons:[{id:`verify_unavailable_menu:${A}:session-${A}:4:0`,title:'Menu'}],billingPurpose:'genuine_check',noRetry:true}));
    expect(f.sessions.get(A)?.current_step).toBe('await_payment');
    expect(f.sessions.get(A)?.session_data.order_id).toBe(EVENT);
    expect(f.calls.some(c=>c.name.startsWith('cancel_'))).toBe(false);
    expect(f.check()).toHaveLength(0);
  });
  it('stale unavailable Menu tap from A after shared switch to B leaves both pending checkouts untouched',async()=>{
    const f=fixture(sess(A,'await_payment',{active_capability:'ordering',order_id:EVENT}),{granted:false,tappedFrom:A,cancelOrder:true});
    await f.inbound(`BRANDA:verify:${CODE}`);
    const tap=f.sender.getMessages().flatMap(m=>m.buttons??[]).find(b=>b.id.startsWith('verify_unavailable_menu:'))?.id;
    expect(tap).toBe(`verify_unavailable_menu:${A}:session-${A}:4:7`);
    f.sessions.set(B,sess(B,'await_payment',{active_capability:'ordering',order_id:B}));
    await f.client.rpc('select_shared_conversation',{p_phone:PHONE,p_channel_id:CH,p_session_id:`session-${B}`,p_expected_version:7});
    f.sender.clear();await f.inbound(tap!,'button','wamid.stale-a-menu');
    expect(f.calls.some(c=>c.name==='cancel_order_immediate')).toBe(false);
    expect(f.sessions.get(A)?.session_data.order_id).toBe(EVENT);
    expect(f.sessions.get(B)?.session_data.order_id).toBe(B);
    expect(f.sessions.get(B)?.current_step).toBe('await_payment');
    expect(f.sender.getMessages()).toHaveLength(0);expect(rules).not.toHaveBeenCalled();expect(promo).not.toHaveBeenCalled();
  });
  it.each(['shared','dedicated'] as const)('same target %s unavailable Menu tap authorizes explicit cleanup once only',async channel=>{
    const f=fixture(sess(A,'await_payment',{active_capability:'ordering',order_id:EVENT}),{channel,granted:false,tappedFrom:A,cancelOrder:true});
    await f.inbound(`BRANDA:verify:${CODE}`);
    const tap=f.sender.getMessages().flatMap(m=>m.buttons??[]).find(b=>b.id.startsWith('verify_unavailable_menu:'))?.id;
    expect(tap).toBe(`verify_unavailable_menu:${A}:session-${A}:4:${channel==='shared'?7:0}`);
    expect(f.calls.some(c=>c.name==='cancel_order_immediate')).toBe(false);
    await f.inbound(tap!,'button','wamid.explicit-menu');
    expect(f.calls.filter(c=>c.name==='cancel_order_immediate')).toEqual([{name:'cancel_order_immediate',args:{p_order_id:EVENT,p_reason:'customer_cancel'}}]);
    expect(f.reads.some(r=>r.table==='message_send_attempts'&&r.filters.meta_message_id==='wamid.menu-source'
      &&r.filters.business_id===A&&r.filters.recipient_phone===PHONE&&r.filters.channel_id===CH&&r.filters.billing_purpose==='genuine_check')).toBe(true);
    await f.inbound(tap!,'button','wamid.replayed-menu');
    expect(f.calls.filter(c=>c.name==='cancel_order_immediate')).toHaveLength(1);
  });
  it('switch during valid Menu CAS stops before any cleanup of either business',async()=>{
    const f=fixture(sess(A,'await_payment',{active_capability:'ordering',order_id:EVENT}),{granted:false,tappedFrom:A,cancelOrder:true,switchOnMenuClaim:true});
    f.sessions.set(B,sess(B,'await_payment',{active_capability:'ordering',order_id:B}));
    await f.inbound(`verify_unavailable_menu:${A}:session-${A}:4:7`,'button','wamid.race');
    expect(f.calls.some(c=>c.name==='update_session_cas')).toBe(true);
    expect(f.calls.some(c=>c.name==='cancel_order_immediate')).toBe(false);
    expect(f.sessions.get(A)?.session_data.order_id).toBe(EVENT);
    expect(f.sessions.get(B)?.session_data.order_id).toBe(B);
    expect(f.sender.getMessages()).toHaveLength(0);expect(rules).not.toHaveBeenCalled();expect(promo).not.toHaveBeenCalled();
  });
  it.each([
    ['blocked recipient',{blocked:true},'await_payment',{}],
    ['paused recipient',{pausedMenu:true},'await_payment',{}],
    ['PIN step',{},'verify_card_pin',{}],
    ['live staff chat',{},'chat_handoff',{}],
  ] as const)('reserved Menu preserves %s protection',async(_label,options,step,extra)=>{
    const f=fixture(sess(A,step,{active_capability:'ordering',order_id:EVENT,...extra}),{...options,granted:false,cancelOrder:true,tappedFrom:A});
    await f.inbound(`verify_unavailable_menu:${A}:session-${A}:4:7`,'button','wamid.protected');
    expect(f.calls.some(c=>c.name==='cancel_order_immediate')).toBe(false);
    expect(f.calls.some(c=>c.name==='update_session_cas')).toBe(false);
    expect(f.sessions.get(A)?.session_data.order_id).toBe(EVENT);
    expect(f.sender.getMessages()).toHaveLength(0);
  });
  it.each([
    ['typed',`verify_unavailable_menu:${A}:session-${A}:4:7`,'text',A,PHONE,CH],
    ['malformed',`verify_unavailable_menu:${A}`,'button',A,PHONE,CH],
    ['foreign message',`verify_unavailable_menu:${A}:session-${A}:4:7`,'button',B,PHONE,CH],
    ['foreign recipient',`verify_unavailable_menu:${A}:session-${A}:4:7`,'button',A,'2348000000000',CH],
    ['foreign channel',`verify_unavailable_menu:${A}:session-${A}:4:7`,'button',A,PHONE,'wrong-channel'],
    ['stale version',`verify_unavailable_menu:${A}:session-${A}:3:7`,'button',A,PHONE,CH],
    ['stale session',`verify_unavailable_menu:${A}:session-old:4:7`,'button',A,PHONE,CH],
  ] as const)('reserved unavailable Menu rejects %s without ordinary input or cleanup',async(_label,tap,type,tappedFrom,tappedRecipient,tappedChannel)=>{
    const f=fixture(sess(A,'await_payment',{active_capability:'ordering',order_id:EVENT}),{granted:false,cancelOrder:true,tappedFrom,tappedRecipient,tappedChannel});
    await f.inbound(tap,type,'wamid.untrusted');
    expect(f.calls.some(c=>c.name==='cancel_order_immediate')).toBe(false);
    expect(f.sessions.get(A)?.session_data.order_id).toBe(EVENT);
    expect(f.sender.getMessages()).toHaveLength(0);expect(rules).not.toHaveBeenCalled();expect(promo).not.toHaveBeenCalled();
  });
  it('unavailable QR remains silent for blocked or protected recipients',async()=>{
    const blocked=fixture(null,{granted:false,blocked:true});await blocked.inbound(`BRANDA:verify:${CODE}`);
    expect(blocked.sender.sendText).not.toHaveBeenCalled();expect(blocked.check()).toHaveLength(0);
    const protectedChat=fixture(sess(B,'chat_handoff'),{granted:false});await protectedChat.inbound(`BRANDA:verify:${CODE}`);
    expect(protectedChat.calls.some(c=>c.name==='select_shared_conversation')).toBe(false);
    expect(protectedChat.check()).toHaveLength(0);
    expect(protectedChat.sender.getTextMessages().join(' ')).not.toContain('Genuine checks aren');
  });
  it('dedicated wrong chat performs no target business lookup and no check',async()=>{
    const f=fixture(sess(A,'select_capability'),{channel:'dedicated'});await f.inbound(`BRANDB:verify:${CODE}`);
    expect(f.check()).toHaveLength(0);expect(f.reads.some(r=>r.table==='businesses'&&(r.filters.id===B||r.filters.bot_code==='BRANDB'))).toBe(false);
    expect(f.sender.sendText).toHaveBeenCalledWith(expect.objectContaining({text:expect.stringContaining('another business'),billingPurpose:'genuine_check'}));
  });
  it.each(['chat_handoff','verify_card_pin'])('cannot switch or relay a scan during protected %s',async step=>{
    const f=fixture(sess(B,step));await f.inbound(`BRANDA:verify:${CODE}`);
    expect(f.check()).toHaveLength(0);expect(f.reads.some(r=>r.table==='businesses'&&r.filters.bot_code==='BRANDA')).toBe(false);
    expect(f.reads.some(r=>r.table==='chat_messages'||r.table==='custom_flow_sessions')).toBe(false);expect(rules).not.toHaveBeenCalled();
  });
  it('explicit VERIFY checks only the selected tenant and preserves the typing step',async()=>{
    const f=fixture(sess(B,'collect_name'));await f.inbound(`VERIFY ${CODE}`);
    expect(f.check().map(c=>c.args.p_business_id)).toEqual([B]);expect(f.sessions.get(B)?.current_step).toBe('collect_name');
    expect(f.calls.some(c=>c.name==='select_shared_conversation')).toBe(false);
  });
  it('a bare product candidate at a menu passes through to the unchanged promo handler for a silent miss',async()=>{
    const f=fixture(sess(A,'select_capability'),{result:{result:'pass_through',replay:false,silent_miss:true}});await f.inbound(CODE);
    expect(f.check()[0]?.args).toMatchObject({p_mode:'bare',p_business_id:A});expect(promo).toHaveBeenCalledOnce();
    expect(f.sender.sendButtons).not.toHaveBeenCalled();
  });
  it('an ask-code promo hit is handed to the existing handler once',async()=>{
    const f=fixture(sess(A,'select_capability',{_verify:{mode:'ask_code'}}),{result:{result:'promo_hit',replay:false,campaign_id:EVENT}});await f.inbound(CODE);
    expect(f.check()[0]?.args).toMatchObject({p_mode:'ask_code',p_promo_phone:PHONE});expect(promo).toHaveBeenCalledOnce();expect(f.sender.sendButtons).not.toHaveBeenCalled();
  });
  it('replayed result produces no second result message or session mutation',async()=>{
    const f=fixture(sess(A,'select_capability'),{result:{result:'first',replay:true,check_event_id:EVENT}});await f.inbound(`VERIFY ${CODE}`);
    expect(f.check()).toHaveLength(1);expect(f.sender.sendButtons).not.toHaveBeenCalled();expect(f.calls.some(c=>c.name==='update_session_cas')).toBe(false);
  });
  it('durable OFF blocks lookup, binding, result, and charge before a reserved scan',async()=>{
    const f=fixture(null,{off:true});await f.inbound(`BRANDA:verify:${CODE}`);
    expect(f.calls.some(c=>c.name==='svc_genuine_bot_ready_653')).toBe(true);
    expect(f.calls.some(c=>c.name==='select_shared_conversation')).toBe(false);
    expect(f.reads.some(c=>c.table==='businesses'&&c.filters.bot_code==='BRANDA')).toBe(false);
    expect(f.check()).toHaveLength(0);expect(f.sender.sendButtons).not.toHaveBeenCalled();expect(f.sender.sendText).not.toHaveBeenCalled();
  });
  it('rollout shutoff between readiness and check produces no reply or result-state write',async()=>{
    const f=fixture(sess(A,'select_capability'),{result:{result:'rollout_off',replay:false}});await f.inbound(`VERIFY ${CODE}`);
    expect(f.check()).toHaveLength(1);expect(f.sender.sendButtons).not.toHaveBeenCalled();expect(f.sender.sendText).not.toHaveBeenCalled();
    expect(f.calls.some(c=>c.name==='update_session_cas')).toBe(false);
  });
  it('age challenge uses stored digests and a fresh provider message identity, refusing a stale challenge',async()=>{
    const f=fixture(sess(A,'select_capability'),{result:{result:'age_question',replay:false}});await f.inbound(`VERIFY ${CODE}`);
    const {marker:state,draft,session}=storedDraft(f);
    expect(state.challengeId).toMatch(/^[0-9a-f-]{36}$/);
    const browserJson=JSON.stringify(session.session_data);
    expect(browserJson).not.toContain(CODE);expect(browserJson).not.toContain(hashGenuineCode(CODE));expect(browserJson).not.toContain(hashPromoCode(CODE));
    expect(draft).toMatchObject({kind:'age',digests:{genuineHash:hashGenuineCode(CODE)}});
    await f.inbound(`verify_age_yes:${B}`,'button','wamid.stale');expect(f.check()).toHaveLength(1);
    f.setResult({result:'first',replay:false,check_event_id:EVENT,product_name:'Milk'});
    await f.inbound(`verify_age_yes:${state.challengeId}`,'button','wamid.age-answer');
    expect(f.check()).toHaveLength(2);expect(f.check()[1].args).toMatchObject({p_inbound_message_id:'wamid.age-answer',p_age_answer:'yes',p_genuine_hash:hashGenuineCode(CODE),p_business_id:A});
    expect(f.sessions.get(A)?.session_data._verify).toEqual({mode:'after_check',eventId:EVENT});
    const completed=f.sessions.get(A)!;completed.session_data._verify=state; // simulate restoring the browser-visible old marker
    await f.inbound(`verify_age_yes:${state.challengeId}`,'button','wamid.replayed');expect(f.check()).toHaveLength(2);
  });
  it('bare age confirmation keeps both genuine and legacy promo digests out of browser-readable session JSON',async()=>{
    const f=fixture(sess(A,'select_capability'),{result:{result:'age_question',replay:false}});await f.inbound(CODE);
    const {session,marker,draft}=storedDraft(f);
    const browserJson=JSON.stringify(session.session_data);
    expect(browserJson).not.toContain(hashGenuineCode(CODE));expect(browserJson).not.toContain(hashPromoCode(CODE));expect(browserJson).not.toContain(CODE);
    expect(draft).toEqual({kind:'age',digests:{mode:'bare',genuineHash:hashGenuineCode(CODE),promoHash:hashPromoCode(CODE)}});
    f.setResult({result:'first',replay:false,check_event_id:EVENT,product_name:'Milk'});
    await f.inbound(`verify_age_yes:${marker.challengeId}`,'button','wamid.age-bare');
    expect(f.check()[1].args).toMatchObject({p_mode:'bare',p_genuine_hash:hashGenuineCode(CODE),p_promo_hash:hashPromoCode(CODE),p_age_answer:'yes'});
  });
  it('new check-created session runs ordinary visit start exactly once on the subsequent message',async()=>{
    const f=fixture(null);await f.inbound(`BRANDA:verify:${CODE}`);
    expect(f.calls.filter(c=>c.name==='svc_claim_bot_visit_start')).toHaveLength(0);
    await f.inbound('Menu','text','wamid.menu');
    expect(f.calls.filter(c=>c.name==='svc_claim_bot_visit_start')).toHaveLength(1);
    expect(f.sessions.get(A)?.session_data._verify_created_by_check).toBeUndefined();
    expect(f.sender.getMessages().length).toBeGreaterThan(1);
    if(f.sender.hasListItem('English'))await f.inbound('lang_pick_en','list','wamid.language');
    expect(f.sender.getMessages().some(m=>(m.body??m.text??'').includes('Welcome'))).toBe(true);
    expect(f.calls.filter(c=>c.name==='svc_claim_bot_visit_start')).toHaveLength(1);
  });
  it('same dedicated number checks its own exact item without shared CAS',async()=>{
    const f=fixture(sess(A,'collect_name'),{channel:'dedicated'});await f.inbound(`BRANDA:verify:${CODE}`);
    expect(f.check().map(c=>c.args.p_business_id)).toEqual([A]);expect(f.sessions.get(A)?.current_step).toBe('collect_name');
    expect(f.calls.some(c=>c.name==='select_shared_conversation')).toBe(false);
  });
  it('a binding-version change while checking never sends or persists a stale event',async()=>{
    const f=fixture(sess(A,'select_capability'),{switchAfterCheck:true});await f.inbound(`VERIFY ${CODE}`);
    expect(f.check()).toHaveLength(1);expect(f.sender.sendButtons).not.toHaveBeenCalled();
    expect(f.calls.some(c=>c.name==='update_session_cas')).toBe(false);
  });
  it('unbound explicit VERIFY gives the QR hint with no check or tenant binding',async()=>{
    const f=fixture(null);await f.inbound(`VERIFY ${CODE}`);
    expect(f.check()).toHaveLength(0);expect(f.calls.some(c=>c.name==='select_shared_conversation')).toBe(false);
    expect(f.sender.getTextMessages().join(' ')).toContain('scan the QR code');
  });
  it('unbound exact product-shaped text gets only the neutral hint, while exact business discovery is not taken over',async()=>{
    const f=fixture(null);await f.inbound(CODE);expect(f.sender.getTextMessages().join(' ')).toContain('scan the QR code');
    expect(f.check()).toHaveLength(0);expect(f.calls.some(c=>c.name==='select_shared_conversation')).toBe(false);
    const exact=fixture(null,{exactCode:true});await exact.inbound(CODE);
    expect(exact.sender.getTextMessages().join(' ')).not.toContain('scan the QR code');expect(exact.check()).toHaveLength(0);
  });
  it('a dedicated unbound first item-shaped message uses its ordinary first-contact flow, not Verify',async()=>{
    const f=fixture(null,{channel:'dedicated',menuCaps:['genuine_check','scheduling'],serviceCount:1});await f.inbound(CODE);
    expect(f.check()).toHaveLength(0);
    expect(f.sessions.get(A)?.session_data._verify_created_by_check).toBeUndefined();
    expect(f.sessions.get(A)?.session_data._verify).toBeUndefined();
    expect(f.sessions.get(A)?.business_id).toBe(A);
    expect(f.sender.getMessages().length).toBeGreaterThan(0);
    expect(f.sender.getTextMessages().join(' ')).not.toContain('scan the QR code');
  });
  it('shared QR session provenance remains untrusted while the dedicated number retains its authority',async()=>{
    const f=fixture(null);await f.inbound(`BRANDA:verify:${CODE}`);expect(f.sessions.get(A)?.session_data.biz_resolution).toBe('fuzzy');
    const g=fixture(null,{channel:'dedicated'});await g.inbound(`BRANDA:verify:${CODE}`);expect(g.sessions.get(A)?.session_data.biz_resolution).toBe('dedicated_number');
  });
  it('Talk only clears the deferred marker and sends due away reply, without greeting, picker or visit claim',async()=>{
    const f=fixture(sess(A,'select_capability',{_verify_created_by_check:true,_verify:{mode:'after_check',eventId:EVENT}}),{menuCaps:['genuine_check','chat','auto_reply'],autoReply:true});
    await f.inbound(`verify_talk:${EVENT}`,'button','wamid.talk');
    expect(f.sessions.get(A)?.session_data._verify_created_by_check).toBeUndefined();expect(f.sender.getTextMessages().join(' ')).toContain('We are closed right now.');
    expect(f.sender.hasListItem('English')).toBe(false);expect(f.calls.filter(c=>c.name==='svc_claim_bot_visit_start')).toHaveLength(0);expect(f.sender.getTextMessages()).not.toContain('Welcome');
  });
  it('first nonrestart ordinary text preserves the pending input across picker and emits a once-only welcome and visit',async()=>{
    const f=fixture(null,{autoReply:true,menuCaps:['genuine_check','scheduling','auto_reply']});await f.inbound(`BRANDA:verify:${CODE}`);
    await f.inbound('I want a haircut','text','wamid.ordinary');
    expect(f.sessions.get(A)?.session_data._pending_first_message).toBe('I want a haircut');expect(f.sender.hasListItem('English')).toBe(true);
    expect(f.calls.filter(c=>c.name==='svc_claim_bot_visit_start')).toHaveLength(1);await f.inbound('lang_pick_en','list','wamid.lang');
    expect(f.sessions.get(A)?.session_data._pending_first_message).toBeUndefined();expect(f.sender.getTextMessages().join(' ')).toContain('Welcome');
    expect(f.calls.filter(c=>c.name==='svc_claim_bot_visit_start')).toHaveLength(1);expect(f.sender.getTextMessages().filter(t=>t==='We are closed right now.')).toHaveLength(1);
    expect(promo.mock.calls.some(call=>(call as unknown[]).includes('I want a haircut'))).toBe(true);
  });
  it('first ordinary text with a saved language sends greeting and does not repeat first-contact claim',async()=>{
    const f=fixture(sess(A,'select_capability',{_verify_created_by_check:true,_detected_language:'en',_verify:{mode:'after_check',eventId:EVENT}}),{autoReply:true,menuCaps:['genuine_check','scheduling','auto_reply']});
    await f.inbound('I want a haircut','text','wamid.ordinary');
    expect(f.sender.hasListItem('English')).toBe(false);expect(f.sender.getTextMessages().join(' ')).toContain('Welcome');
    expect(f.sender.getTextMessages().filter(t=>t==='We are closed right now.')).toHaveLength(1);
    expect(f.calls.filter(c=>c.name==='svc_claim_bot_visit_start')).toHaveLength(1);
    expect(promo.mock.calls.some(call=>(call as unknown[]).includes('I want a haircut'))).toBe(true);
    await f.inbound('Another question','text','wamid.next');expect(f.calls.filter(c=>c.name==='svc_claim_bot_visit_start')).toHaveLength(1);
  });
  it('blocked shop cannot check or reply',async()=>{
    const f=fixture(null,{blocked:true});await f.inbound(`BRANDA:verify:${CODE}`);
    expect(f.check()).toHaveLength(0);expect(f.sender.sendButtons).not.toHaveBeenCalled();expect(f.sender.sendText).not.toHaveBeenCalled();
  });
});

describe('Verify report journey uses the current authenticated event through BotService',()=>{
  const reportSession=(id=A)=>sess(id,'select_capability',{_verify_created_by_check:true,_verify:{mode:'after_check',eventId:EVENT}});
  const submits=(f:ReturnType<typeof fixture>)=>f.calls.filter(c=>c.name==='svc_genuine_submit_report_654');
  it('privacy notice precedes place and a location report saves only the exact current tenant and event',async()=>{
    const f=fixture(reportSession());await f.inbound(`verify_report:${EVENT}`,'button','wamid.report');
    expect(f.sender.getTextMessages().join(' ')).toContain('may contact you on this number');
    expect(storedDraft(f).draft).toEqual({kind:'report_place',noticeSent:true});
    expect(submits(f)).toHaveLength(0);
    await f.inbound('TK-ABC123','text','wamid.place'); // Must be a report place, never the ticket-code route.
    expect(storedDraft(f).draft).toEqual({kind:'report_location',place:'TK-ABC123'});
    expect(JSON.stringify(storedDraft(f).session.session_data)).not.toContain('TK-ABC123');
    expect(submits(f)).toHaveLength(0);
    await f.inbound('[Location]','location','wamid.location',{latitude:5.25,longitude:3.1});
    expect(submits(f)).toHaveLength(1);
    expect(submits(f)[0].args).toMatchObject({p_business_id:A,p_event_id:EVENT,p_phone_key:hashGenuinePhone('+'+PHONE),p_reporter_phone:'+'+PHONE,p_shop_text:'TK-ABC123',p_location_lat:5.25,p_location_lng:3.1});
    expect(f.sessions.get(A)?.session_data._verify).toEqual({mode:'after_check',eventId:EVENT});
    expect(f.sessions.get(A)?.session_data._verify_created_by_check).toBe(true);
    expect(JSON.stringify(f.sessions.get(A)?.session_data)).not.toContain('5.25');
    expect(f.calls.some(c=>c.name==='svc_claim_bot_visit_start')).toBe(false);
    expect(rules).not.toHaveBeenCalled();expect(promo).not.toHaveBeenCalled();
  });
  it('explicit Skip saves place and no location; stale skip and typed forged button do not submit',async()=>{
    const f=fixture(reportSession());await f.inbound(`verify_report:${EVENT}`,'button','wamid.report');
    await f.inbound('Market Stall','text','wamid.place');
    await f.inbound(`verify_report_skip:${B}`,'button','wamid.stale');expect(submits(f)).toHaveLength(0);
    await f.inbound(`verify_report_skip:${EVENT}`,'text','wamid.fake');expect(submits(f)).toHaveLength(0);
    await f.inbound(`verify_report_skip:${EVENT}`,'button','wamid.skip');
    expect(submits(f)).toHaveLength(1);expect(submits(f)[0].args).toMatchObject({p_shop_text:'Market Stall',p_location_lat:null,p_location_lng:null});
  });
  it('failed contact-notice delivery cannot accept a place until a fresh confirmed notice',async()=>{
    const f=fixture(reportSession());vi.mocked(f.sender.sendText).mockResolvedValueOnce({success:false});
    await f.inbound(`verify_report:${EVENT}`,'button','wamid.report');
    expect(storedDraft(f).draft).toEqual({kind:'report_place',noticeSent:false});
    await f.inbound('First attempt','text','wamid.place1');
    expect(storedDraft(f).draft).toEqual({kind:'report_place',noticeSent:true});
    expect(submits(f)).toHaveLength(0);
    await f.inbound('Second attempt','text','wamid.place2');await f.inbound(`verify_report_skip:${EVENT}`,'button','wamid.skip');
    expect(submits(f)[0].args.p_shop_text).toBe('Second attempt');
  });
  it('wrong or duplicate report event cannot submit',async()=>{
    const f=fixture(reportSession(),{reportStatus:'already'});await f.inbound(`verify_report:${B}`,'button','wamid.stale');
    expect(f.calls.filter(c=>c.name==='svc_genuine_report_status_654')).toHaveLength(0);
    await f.inbound(`verify_report:${EVENT}`,'button','wamid.report');
    expect(f.calls.filter(c=>c.name==='svc_genuine_report_status_654')).toHaveLength(1);
    expect(f.sender.getMessages().some(m=>(m.body??m.text??'').includes('already reported'))).toBe(true);
    expect(submits(f)).toHaveLength(0);
  });
  it('an ordinary cancel discards the report draft with no save',async()=>{
    const f=fixture(reportSession());await f.inbound(`verify_report:${EVENT}`,'button','wamid.report');await f.inbound('Market','text','wamid.place');
    await f.inbound('cancel','text','wamid.cancel');
    // Cancel still discards the report (no event/challenge/ciphertext). The
    // Verify-only menu now immediately opens a fresh ask-code prompt, F15b.
    expect(f.sessions.get(A)?.session_data._verify).toEqual({mode:'ask_code'});expect(submits(f)).toHaveLength(0);
  });
  it('scanning another merchant supersedes the prior merchant report without saving it',async()=>{
    const f=fixture(reportSession(B));await f.inbound(`verify_report:${EVENT}`,'button','wamid.report');await f.inbound('Market','text','wamid.place');
    await f.inbound(`BRANDA:verify:${CODE}`,'text','wamid.scan');
    expect(f.sessions.get(B)?.session_data._verify).toBeUndefined();expect(f.check().map(x=>x.args.p_business_id)).toEqual([A]);expect(submits(f)).toHaveLength(0);
  });
  it('a report draft from a different channel cannot save a location on this channel',async()=>{
    const f=fixture(sess(A,'select_capability',{_verify:{mode:'report_location',eventId:EVENT,challengeId:B,sealed:sealVerifyDraft({kind:'report_location',eventId:EVENT,challengeId:B,businessId:A,sessionId:`session-${A}`,channelId:'other-channel',from:PHONE,version:4},{kind:'report_location',place:'Old shop'})}}));
    await f.inbound('[Location]','location','wamid.location',{latitude:5,longitude:3});
    expect(submits(f)).toHaveLength(0);
  });
  it('an OFF rollout consumes persisted private report input and retains explicit ordinary escape',async()=>{
    const f=fixture(reportSession());await f.inbound(`verify_report:${EVENT}`,'button','wamid.report');
    vi.stubEnv('WAAIIO_VERIFY_ENABLED','false');f.sender.clear();await f.inbound('TK-ABC123','text','wamid.off-report');
    expect(submits(f)).toHaveLength(0);expect(f.sender.getMessages()).toHaveLength(0);expect(promo).not.toHaveBeenCalled();expect(rules).not.toHaveBeenCalled();
    await f.inbound('fagilé','text','wamid.cancel');expect(f.sessions.get(A)?.session_data._verify).toBeUndefined();expect(submits(f)).toHaveLength(0);
  });
  it('tampering with the persisted report ciphertext never reaches save or ordinary routing',async()=>{
    const f=fixture(reportSession());await f.inbound(`verify_report:${EVENT}`,'button','wamid.report');await f.inbound('Private stall','text','wamid.place');
    const {marker,session}=storedDraft(f);session.session_data._verify={...marker,sealed:marker.sealed.slice(0,-1)+(marker.sealed.endsWith('0')?'1':'0')};
    await f.inbound(`verify_report_skip:${EVENT}`,'button','wamid.tamper');expect(submits(f)).toHaveLength(0);expect(promo).not.toHaveBeenCalled();
  });
  it('location outside the report never reaches the Verify report RPC',async()=>{
    const f=fixture(reportSession());await f.inbound('[Location]','location','wamid.location',{latitude:5,longitude:3});
    expect(submits(f)).toHaveLength(0);
  });
});

describe('Verify live customer menu inclusion through actual BotService',()=>{
  const openMenu=async(f:ReturnType<typeof fixture>)=>{
    await f.inbound('Hi','text','wamid.hi');
    if(f.sender.hasListItem('English')) await f.inbound('lang_pick_en','list','wamid.language');
  };
  it.each(['dedicated','shared'] as const)('Verify-only %s greeting and Menu enter ask-code directly with the Verify purpose',async channel=>{
    const f=fixture(channel==='dedicated'?null:sess(A,'select_capability',{capabilities:['genuine_check']}),{channel,menuCaps:['genuine_check']});await openMenu(f);
    expect(f.sender.sendText).toHaveBeenCalledWith(expect.objectContaining({text:expect.stringContaining('Send the code printed on the product, or scan its QR code.'),billingPurpose:'genuine_check',messageCategory:'service',noRetry:true}));
    expect(f.sender.hasButtonWithId('cap_genuine_check')).toBe(false);
    expect(f.sessions.get(A)?.current_step).toBe('select_capability');
    expect(f.sessions.get(A)?.session_data._verify).toEqual({mode:'ask_code'});
    expect(f.sessions.get(A)?.session_data.active_capability).toBeUndefined();
    expect(f.check()).toHaveLength(0);
    f.sender.clear();await f.inbound('Menu','text','wamid.menu');
    if(f.sender.hasListItem('English')) await f.inbound('lang_pick_en','list','wamid.menu-language');
    expect(f.sessions.get(A)?.session_data._verify).toEqual({mode:'ask_code'});
    expect(f.sender.hasButtonWithId('cap_genuine_check')).toBe(false);
    await f.inbound(CODE,'text','wamid.code');expect(f.check().at(-1)?.args).toMatchObject({p_mode:'ask_code',p_business_id:A});
  });
  it('Verify-only with live chat asks directly and offers only Talk to us',async()=>{
    const f=fixture(null,{channel:'dedicated',menuCaps:['genuine_check','chat']});await openMenu(f);
    expect(f.sender.sendButtons).toHaveBeenCalledWith(expect.objectContaining({body:expect.stringContaining('Send the code printed on the product, or scan its QR code.'),
      buttons:[{id:'cap_chat',title:'Talk to us'}],billingPurpose:'genuine_check',messageCategory:'service',noRetry:true}));
    expect(f.sessions.get(A)?.session_data._verify).toEqual({mode:'ask_code'});
    expect(f.sessions.get(A)?.session_data.active_capability).toBeUndefined();
    // The real Instant Win handler ignores machine postbacks; model that
    // here instead of the fixture's default synthetic promo-hit response.
    promo.mockResolvedValueOnce({handled:false});
    await f.inbound('cap_chat','button','wamid.talk');
    expect(f.sessions.get(A)?.session_data._verify).toBeUndefined();
    expect(f.sessions.get(A)?.session_data.active_capability).toBe('chat');
    expect(f.check()).toHaveLength(0);
  });
  it('a stale direct ask-code menu state CAS emits no Verify prompt',async()=>{
    const f=fixture(null,{channel:'dedicated',menuCaps:['genuine_check'],rejectMenuCas:true});await openMenu(f);
    const attempt=f.calls.filter(c=>c.name==='update_session_cas'&&(c.args.p_session_data as {_verify?:{mode?:string}}|undefined)?._verify?.mode==='ask_code').at(-1);
    expect(attempt).toBeDefined();
    expect(f.sender.sendText).not.toHaveBeenCalledWith(expect.objectContaining({billingPurpose:'genuine_check'}));
    // The capture fixture shares an object with the executor's local session;
    // its local fields reflect the prompt, but the rejected CAS never advances
    // the stored version and therefore never authorizes delivery.
    expect(f.sessions.get(A)?.version).toBe(attempt?.args.p_expected_version);
  });
  it('Verify plus live Instant Win-only greeting uses exact fixed two buttons, ignoring a merchant generic override',async()=>{
    promoActive.mockResolvedValue(true);
    const f=fixture(null,{channel:'dedicated',menuCaps:['genuine_check','promo_verification'],menuLabel:'Check my brand'});await openMenu(f);
    const menu=f.sender.getMessages().find(m=>m.buttons?.some(b=>b.id==='cap_genuine_check'));
    expect(menu?.buttons).toEqual([{id:'cap_genuine_check',title:'Check a product'},{id:'cap_promo_verification',title:'Enter a promo code'}]);
    expect(menu?.body).toContain('Welcome');
    expect(f.sessions.get(A)?.current_step).toBe('select_capability');
  });
  it('the fixed Verify and Instant Win menu can add only the available live-chat action',async()=>{
    promoActive.mockResolvedValue(true);
    const f=fixture(null,{channel:'dedicated',menuCaps:['genuine_check','promo_verification','chat']});await openMenu(f);
    const buttons=f.sender.getMessages().find(m=>m.buttons?.some(b=>b.id==='cap_genuine_check'))?.buttons;
    expect(buttons?.map(b=>b.id)).toEqual(['cap_genuine_check','cap_promo_verification','cap_chat']);
    expect(buttons?.[2].title).toBe('Talk to us');
  });
  it('mixed Verify and ordinary scheduling menu retains both using the editable generic label',async()=>{
    const f=fixture(null,{channel:'dedicated',menuCaps:['genuine_check','scheduling'],serviceCount:1,menuLabel:'Verify my brand'});await openMenu(f);
    const shown=f.sender.getMessages().find(m=>m.buttons?.some(b=>b.id==='cap_genuine_check')||m.items?.some(i=>i.postbackText==='cap_genuine_check'));
    expect(JSON.stringify(shown)).toContain('Verify my brand');expect(JSON.stringify(shown)).toContain('cap_scheduling');
  });
  it('durable OFF or no grant omits Verify entry even when prior session contains it',async()=>{
    const stale=sess(A,'select_capability',{capabilities:['genuine_check','scheduling']});
    const f=fixture(stale,{channel:'dedicated',menuCaps:['genuine_check','scheduling'],off:true,serviceCount:1});await f.inbound('Menu','text','wamid.menu');
    expect(f.sender.hasButtonWithId('cap_genuine_check')).toBe(false);
    expect(f.sessions.get(A)?.session_data.capabilities).not.toContain('genuine_check');
  });
  it('a revoked managed grant never renders a Verify entry while ordinary scheduling remains',async()=>{
    const f=fixture(null,{channel:'dedicated',menuCaps:['genuine_check','scheduling'],granted:false,serviceCount:1});await openMenu(f);
    expect(f.sender.hasButtonWithId('cap_genuine_check')).toBe(false);
    expect(f.sessions.get(A)?.session_data.capabilities).not.toContain('genuine_check');
    expect(f.sessions.get(A)?.session_data.capabilities).toContain('scheduling');
  });
  it('Verify with an inactive promo campaign goes to the fixed ask-code prompt',async()=>{
    const f=fixture(null,{channel:'dedicated',menuCaps:['genuine_check','promo_verification'],menuLabel:'Verify my brand'});await openMenu(f);
    expect(f.sender.sendText).toHaveBeenCalledWith(expect.objectContaining({text:expect.stringContaining('Send the code printed on the product, or scan its QR code.'),billingPurpose:'genuine_check'}));
    expect(f.sender.hasButtonWithId('cap_genuine_check')).toBe(false);
    expect(f.sender.hasButtonWithId('cap_promo_verification')).toBe(false);
    expect(f.sessions.get(A)?.session_data._verify).toEqual({mode:'ask_code'});
  });
  it('exact displayed menu number or generic label reaches ask-code, without starting an ordinary transaction',async()=>{
    const menu={businessId:A,sessionId:`session-${A}`,postbacks:['cap_genuine_check','cap_scheduling']};
    const f=fixture(sess(A,'select_capability',{_custom_flow_menu:menu,_verify_menu_label:'Verify my brand'}),{channel:'dedicated'});
    await f.inbound('1','text','wamid.number');expect(f.sessions.get(A)?.session_data._verify).toEqual({mode:'ask_code'});
    expect(f.sender.getTextMessages().join(' ')).toContain('Send the code printed');
    const g=fixture(sess(A,'select_capability',{_custom_flow_menu:menu,_verify_menu_label:'Verify my brand'}),{channel:'dedicated'});
    await g.inbound('Verify my brand','text','wamid.label');expect(g.sessions.get(A)?.session_data._verify).toEqual({mode:'ask_code'});
    expect(g.check()).toHaveLength(0);
  });
  it('old menu postback from another business cannot open Verify in the selected business',async()=>{
    const f=fixture(sess(A,'select_capability'),{tappedFrom:B});await f.inbound('cap_genuine_check','button','wamid.oldmenu');
    expect(f.sessions.get(A)?.session_data._verify).toBeUndefined();expect(f.sender.sendText).not.toHaveBeenCalled();
  });
});

describe('Verify handler classification preserves other flows',()=>{
  it.each(['collect_name','enter_amount','await_payment','verify_card_pin','chat_handoff'])('bare candidates are ordinary at %s',step=>{
    expect(classifyVerifyInbound(CODE,'text',false,sess(A,step,{_verify:{mode:'after_check',eventId:EVENT}}))).toEqual({kind:'ordinary'});
  });
  it('transcribed and internal scan text cannot become a prefill or rebind',()=>{
    expect(classifyVerifyInbound(`BRANDA:verify:${CODE}`,'audio',false,sess(B,'select_capability'))).toEqual({kind:'ordinary'});
    expect(classifyVerifyInbound(`BRANDA:verify:${CODE}`,'text',true,sess(B,'select_capability'))).toEqual({kind:'ordinary'});
  });
  it('a scoped event action must match the current result and machine transport',()=>{
    const s=sess(A,'select_capability',{_verify:{mode:'after_check',eventId:EVENT}});
    expect(classifyVerifyInbound(`verify_another:${EVENT}`,'button',false,s)).toEqual({kind:'ask'});
    expect(classifyVerifyInbound(`verify_menu:${EVENT}`,'button',false,s)).toEqual({kind:'event_navigation',action:'menu'});
    expect(classifyVerifyInbound(`verify_talk:${EVENT}`,'button',false,s)).toEqual({kind:'event_navigation',action:'talk'});
    expect(classifyVerifyInbound(`verify_another:${B}`,'button',false,s)).toEqual({kind:'stale'});
    expect(classifyVerifyInbound(`verify_another:${EVENT}`,'text',false,s)).toEqual({kind:'ordinary'});
  });
});
