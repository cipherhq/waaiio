import { describe, expect, it, vi } from 'vitest';
import { createMemoryDb } from '@/lib/__tests__/helpers/memory-db';
import { handleChatStart, handleChatHandoff } from '../handlers/chat-handoff';
import { type DedicatedVoiceDelivery, storeDedicatedVoiceAudio, voiceChatCapabilities, VOICE_CHAT_PLACEHOLDER } from '../dedicated-voice';
import { sweepVoiceAudio } from '@/lib/storage/voice-audio-retention';
import type { SupabaseClient } from '@supabase/supabase-js';
import type { MessageSender } from '@/lib/channels/message-sender';

const BIZ='00000000-0000-4000-a000-000000000001';
const OTHER='00000000-0000-4000-a000-000000000002';
const PHONE='2348012345678';
const path=`${BIZ}/chat-audio/voice-inbound-00000000-0000-4000-a000-000000000003.ogg`;
const faq=vi.hoisted(()=>vi.fn(async()=>null));
vi.mock('@/lib/bot/faq-responder',()=>({ tryFaqResponse:faq }));

function fixture(){
  const db=createMemoryDb({ businesses:[{id:BIZ,owner_id:'owner',name:'fixture',subscription_tier:'business'}], business_capabilities:[{business_id:BIZ,capability:'chat',is_enabled:true,sort_order:0}],
    profiles:[], bot_sessions:[{id:'session'}], chat_messages:[], chat_conversations:[] });
  const upload=vi.fn(async()=>({error:null}));
  const supabase={...db,rpc:vi.fn(async()=>({data:null,error:null})),storage:{from:()=>({upload})}} as unknown as SupabaseClient;
  const sender={sendText:vi.fn(async()=>({success:true}))} as unknown as MessageSender;
  const send=vi.fn(async()=>{}), deactivate=vi.fn(async()=>{}), reenter=vi.fn(async()=>{}), forward=vi.fn(async()=>{});
  const session={id:'session',business_id:BIZ,session_data:{capabilities:['chat'],_last_chat_email_at:Date.now(),_inactivity_warned:true}};
  return {db,supabase,sender,send,deactivate,reenter,forward,session,upload};
}
function delivery():DedicatedVoiceDelivery { return {businessId:BIZ,channelId:'channel',sessionId:'session',sessionVersion:1,currentStep:'chat_start',chatOnly:false,text:null,guidance:'type please',media:{buffer:Buffer.from([1,2,3]),mimeType:'audio/ogg'}}; }

describe('private voice chat (#1414)',()=>{
  it.each([true, false])('legacy restaurant retains ordering and chat with managed-only Verify enabled=%s', async (enabled)=>{
    const f=fixture();
    f.db.tables.businesses[0].category='restaurant';
    f.db.tables.business_capabilities=[{business_id:BIZ,capability:'genuine_check',is_enabled:enabled,sort_order:0}];
    f.db.tables.capability_overrides=enabled?[{business_id:BIZ,capability:'genuine_check'}]:[];
    const capabilities=await voiceChatCapabilities(f.supabase,BIZ);
    expect(capabilities).toEqual(expect.arrayContaining(['ordering','chat']));
    expect(capabilities).not.toContain('genuine_check');
  });
  it('explicit public chat disablement still denies chat instead of restoring legacy defaults',async()=>{
    const f=fixture();
    f.db.tables.businesses[0].category='restaurant';
    f.db.tables.business_capabilities=[
      {business_id:BIZ,capability:'genuine_check',is_enabled:true,sort_order:0},
      {business_id:BIZ,capability:'ordering',is_enabled:true,sort_order:1},
      {business_id:BIZ,capability:'chat',is_enabled:false,sort_order:2},
    ];
    f.db.tables.capability_overrides=[{business_id:BIZ,capability:'genuine_check'}];
    expect(await voiceChatCapabilities(f.supabase,BIZ)).toEqual(['ordering']);
  });
  it('first human chat note retains private media without treating unreadable audio as FAQ/commerce',async()=>{
    const f=fixture();faq.mockClear();
    await handleChatStart(f.supabase,f.sender,f.send,PHONE,f.session,VOICE_CHAT_PLACEHOLDER,'audio',path,f.deactivate,f.reenter,f.forward);
    expect(f.db.tables.chat_messages).toHaveLength(1);expect(f.db.tables.chat_messages[0]).toMatchObject({business_id:BIZ,media_url:path,media_type:'audio',message_text:VOICE_CHAT_PLACEHOLDER});
    expect(faq).not.toHaveBeenCalled();expect(f.reenter).not.toHaveBeenCalled();expect(f.send).toHaveBeenCalledOnce();
  });
  it('spoken cancel in active human chat stays a playable message instead of a control',async()=>{
    const f=fixture();f.db.tables.chat_conversations=[{id:'conversation',business_id:BIZ,customer_phone:PHONE,created_at:new Date().toISOString()}];
    await handleChatHandoff(f.supabase,f.sender,f.send,PHONE,f.session,'cancel','audio',path,f.deactivate,f.reenter,f.forward);
    expect(f.db.tables.chat_messages[0]).toMatchObject({business_id:BIZ,media_url:path,media_type:'audio',message_text:'cancel'});
    expect(f.deactivate).not.toHaveBeenCalled();expect(f.reenter).not.toHaveBeenCalled();
    await handleChatHandoff(f.supabase,f.sender,f.send,PHONE,f.session,'cancel','text',undefined,f.deactivate,f.reenter,f.forward);
    expect(f.deactivate).toHaveBeenCalledOnce();expect(f.reenter).toHaveBeenCalledOnce();
  });
  it('rejects foreign private media paths and uploads only into the authorized business folder',async()=>{
    const f=fixture();
    await handleChatStart(f.supabase,f.sender,f.send,PHONE,f.session,VOICE_CHAT_PLACEHOLDER,'audio',path.replace(BIZ,OTHER),f.deactivate,f.reenter,f.forward);
    expect(f.db.tables.chat_messages[0].media_url).toBeNull();
    const result=await storeDedicatedVoiceAudio(f.supabase,delivery());
    expect(result).toMatch(new RegExp(`^${BIZ}/chat-audio/voice-inbound-`));expect(f.upload).toHaveBeenCalledOnce();
  });
  it('retention storage failure keeps durable work, successful replay clears it and invalid paths never reach Storage',async()=>{
    const remove=vi.fn().mockResolvedValueOnce({error:{message:'storage unavailable'}}).mockResolvedValueOnce({error:null});
    const rpc=vi.fn(async(name:string)=>name==='claim_voice_audio_cleanup'?{data:[{path,business_id:BIZ},{path:path.replace(BIZ,OTHER),business_id:BIZ}],error:null}:{data:1,error:null});
    const db={rpc,storage:{from:()=>({remove})}} as unknown as SupabaseClient;
    expect(await sweepVoiceAudio(db)).toEqual({removed:0,failed:2});
    expect(rpc.mock.calls.map(x=>x[0])).not.toContain('complete_voice_audio_cleanup');
    expect(await sweepVoiceAudio(db)).toEqual({removed:1,failed:1});
    expect(remove.mock.calls.every(x=>JSON.stringify(x[0])===JSON.stringify([path]))).toBe(true);
    expect(rpc.mock.calls.map(x=>x[0])).toContain('complete_voice_audio_cleanup');
  });
});
