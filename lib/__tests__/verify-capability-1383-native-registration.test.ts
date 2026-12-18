import { describe, expect, it, vi } from 'vitest';
import type { SupabaseClient } from '@supabase/supabase-js';
import { createMemoryDb } from './helpers/memory-db';
const fixture=vi.hoisted(()=>({send:vi.fn(),execute:vi.fn()}));
vi.mock('@/lib/channels/channel-resolver',()=>({ChannelResolver:class {
  async resolveByBusinessId(){return {channel:{id:'channel',phone_number_id:'pnid'},sender:{sendText:fixture.send,bindBusiness:vi.fn()}};}
}}));
vi.mock('@/lib/forms/form-send',()=>({serviceWindowState:async()=>'open'}));
vi.mock('@/lib/whatsapp-forms/runtime',()=>({nativeReplyAllowed:async()=>true}));
vi.mock('@/lib/whatsapp-forms/release-gate',()=>({nativeFormsEnabled:()=>true}));
vi.mock('@/lib/trial-status',()=>({resolveFeatureTrialEndsAt:async()=>null}));
vi.mock('@/lib/bot/flows/executor',()=>({FlowExecutor:class{execute=fixture.execute;}}));
vi.mock('@/lib/bot/translations',()=>({loadBusinessOverrides:async()=>({}),loadPlatformOverrides:async()=>({}),runWithTranslationOverrides:async(_opts:unknown,fn:()=>Promise<unknown>)=>fn()}));
import { continueNativeRegistration } from '@/lib/whatsapp-forms/registration';

const registrationId='aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
describe('Verify managed-row isolation in real native registration',()=>{
  it.each([true,false])('retains the legacy ticketing claim after grant/revoke enabled=%s',async is_enabled=>{
    fixture.send.mockClear();fixture.execute.mockClear();
    const memory=createMemoryDb({native_form_registrations:[{id:registrationId,phone:'12025550123',business_id:'biz',channel_id:'channel'}],businesses:[{id:'biz',status:'active',category:'church',subscription_tier:'business'}],business_capabilities:[{business_id:'biz',capability:'genuine_check',is_enabled,sort_order:0}],capability_overrides:is_enabled?[{business_id:'biz',capability:'genuine_check'}]:[]});
    const rpc=vi.fn().mockResolvedValue({data:{event_id:'event',session:{id:'session'}},error:null});
    await continueNativeRegistration({db:{from:memory.from,rpc} as unknown as SupabaseClient,from:'12025550123',text:`native_register:${registrationId}`,messageType:'button',phoneNumberId:'pnid',channelBusinessId:'biz',standalone:{checkTierLimitsFromBusiness:vi.fn().mockResolvedValue({allowed:true})} as never,intelligence:{} as never,guardSender:sender=>sender});
    const call=rpc.mock.calls.find(([name])=>name==='claim_native_registration_591');
    expect(call).toBeDefined();expect(call![1].p_capabilities).toContain('ticketing');expect(call![1].p_capabilities).not.toContain('genuine_check');
    expect(fixture.execute).toHaveBeenCalledOnce();
  });
});
