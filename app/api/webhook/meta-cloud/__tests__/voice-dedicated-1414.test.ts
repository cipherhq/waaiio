import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createHmac } from 'node:crypto';
import { NextRequest } from 'next/server';
import { voiceRecording } from '@/lib/__tests__/helpers/voice-ogg';
import { logger } from '@/lib/logger';
import { STAGING_APP_PROJECT_ID, STAGING_SUPABASE_URL } from '@/lib/staging-test-mode';
import type { DedicatedVoiceDelivery, SharedVoicePreparation, SharedVoiceSelection } from '@/lib/bot/dedicated-voice';

const m = vi.hoisted(() => ({
  rpcs: [] as Array<{ name: string; args?: Record<string, unknown> }>, claimed: new Set<string>(),
  reason: 'ok', step: null as string | null, channelType: 'dedicated', business: 'test-biz' as string | null,
  capabilities: null as Array<{ capability: string; is_enabled: boolean; sort_order: number }> | null,
  overrides: [] as Array<{ capability: string }>,
  hasMetaKey: true, metaExpires: null as string | null, deliveries: [] as DedicatedVoiceDelivery[], ordinary: vi.fn(),
  download: vi.fn(), legacyDownload: vi.fn(), sent: vi.fn(), provider: vi.fn(),
  sharedSelection: null as SharedVoiceSelection | null, sharedCheck: true,
  beginAllowed: true, settlementResult: null as string | null,
}));
vi.mock('@/lib/supabase/service', () => ({ createServiceClient: () => ({
  from(table: string) {
    const data = table === 'businesses' ? { category: 'restaurant', subscription_tier: 'business', feature_trial_ends_at: null }
      : table === 'business_capabilities' ? (m.capabilities ?? [{ capability: m.step?.startsWith('chat') ? 'chat' : 'ordering', is_enabled: true, sort_order: 0 }])
        : table === 'capability_overrides' ? m.overrides : null;
    const query: unknown = new Proxy(() => query, {
      get: (_target, key) => key === 'then' ? (resolve: (value: unknown) => void) => resolve({ data, error: null }) : query,
      apply: () => query,
    });
    return query;
  },
  async rpc(name: string, args?: Record<string, unknown>) {
    m.rpcs.push({ name, args });
    if (name === 'claim_webhook_event') {
      const id = String(args?.p_event_id);
      if (m.claimed.has(id)) return { data: { claimed: false, reason: 'already_completed' }, error: null };
      m.claimed.add(id); return { data: { claimed: true, claim_token: 'fixture-token' }, error: null };
    }
    if (name === 'check_shared_voice_dispatch') return {data:m.sharedCheck,error:null};
    if (name === 'reserve_shared_voice_transcription') return {data:{reason:m.reason,current_step:m.step,session_id:m.sharedSelection?.sessionId,session_version:m.sharedSelection?.sessionVersion},error:null};
    if (name === 'reserve_voice_transcription') return { data: { reason: m.reason, current_step: m.step, session_id: m.step ? 'session-fixture' : null, session_version: m.step ? 1 : null }, error: null };
    if (name === 'begin_voice_transcription') return { data: m.beginAllowed, error: null };
    if (name === 'settle_voice_transcription') return { data: m.settlementResult ?? (args?.p_accepted ? 'accepted' : 'fallback'), error: null };
    return { data: null, error: null };
  },
}) }));
vi.mock('@/lib/channels/channel-resolver', () => ({ ChannelResolver: class {
  async resolveByPhoneNumberId() {
    return { channel: { id: 'fixture-channel', business_id: m.business, channel_type: m.channelType, provider: 'meta_cloud', phone_number_id: 'pnid', phone_number:'2340000000000', waba_id:'fixture-waba', connection_method:'embedded_signup', meta_token_expires_at:m.metaExpires },
      sender: { bindBusiness: vi.fn(), sendText: m.sent },
      cloud: m.hasMetaKey ? { downloadMediaWithin: m.download, downloadMedia: m.legacyDownload, markAsRead: vi.fn().mockResolvedValue(undefined) } : undefined };
  }
}}));
vi.mock('@/lib/channels/inbound-receipts', async (importOriginal) => ({ ...await importOriginal<typeof import('@/lib/channels/inbound-receipts')>(), recordInboundReceipt: vi.fn(async () => {}) }));
vi.mock('@/lib/messaging/customer-message-guard', () => ({ installCustomerReplyGuard: () => ({ finish: async () => {} }) }));
vi.mock('@/lib/messaging/reply-turn', () => ({ installReplyTurn: () => ({ finish: async () => {} }) }));
vi.mock('@/lib/customer-suspension', () => ({ gateSuspendedCustomer: vi.fn(async () => false) }));
// The signed HTTP route and real provider/admission adapter run end to end;
// BotService's downstream dispatch is a separate mocked boundary here.
vi.mock('@/lib/bot/bot.service', () => ({ BotService: class {
  private loader?: () => Promise<DedicatedVoiceDelivery | null>;
  private sharedLoader?: (selection: SharedVoiceSelection) => Promise<SharedVoicePreparation>;
  markSuspensionGated() {}
  setInboundLocation() {}
  setDedicatedVoiceLoader(loader: () => Promise<DedicatedVoiceDelivery | null>) { this.loader = loader; }
  setSharedVoiceLoader(loader: (selection: SharedVoiceSelection) => Promise<SharedVoicePreparation>) { this.sharedLoader=loader; }
  async handleMessage(...args: unknown[]) {
    if (this.sharedLoader && m.sharedSelection) {
      const delivery=await this.sharedLoader(m.sharedSelection);
      if(delivery==='selection_required') { m.sent({to:args[0],text:'selection_required'}); }
      else if(delivery){m.deliveries.push(delivery);m.sent({to:args[0],text:delivery.text??delivery.guidance});}
      return;
    }
    if (!this.loader) { m.ordinary(...args); return; }
    const delivery = await this.loader();
    if (delivery) { m.deliveries.push(delivery); m.sent({ to: args[0], text: delivery.text ?? delivery.guidance }); }
  }
}}));

const secret = 'fixture-signing-secret';
async function post(id='wamid.voice.fixture', valid = true, message?:Record<string,unknown>) {
  const { POST } = await import('@/app/api/webhook/meta-cloud/route');
  const body = JSON.stringify({ object: 'whatsapp_business_account', entry: [{ id:'waba', changes:[{ field:'messages', value:{
    messaging_product:'whatsapp', metadata:{ phone_number_id:'pnid', display_phone_number:'1' },
    messages:[{ from:'2348012345678', id, timestamp:String(Math.floor(Date.now()/1000)), ...(message ?? {type:'audio', audio:{ id:'audio-ref', mime_type:'audio/ogg' }}) }],
  }}]}] });
  const signature = `sha256=${createHmac('sha256', valid ? secret : 'wrong-secret').update(body).digest('hex')}`;
  return POST(new NextRequest('https://example.test/api/webhook/meta-cloud', { method:'POST', headers:{ 'content-type':'application/json', 'x-hub-signature-256':signature }, body }));
}
const calls = () => m.rpcs.map(x=>x.name);

beforeEach(() => {
  m.rpcs.length=0; m.claimed.clear(); m.deliveries.length=0; m.reason='ok'; m.step=null; m.channelType='dedicated'; m.business='test-biz'; m.hasMetaKey=true; m.metaExpires=null; m.capabilities=null; m.overrides=[];m.sharedSelection=null;m.sharedCheck=true;m.beginAllowed=true;m.settlementResult=null;
  m.ordinary.mockClear(); m.sent.mockReset().mockResolvedValue({success:true});
  m.download.mockReset().mockResolvedValue({ok:true,buffer:voiceRecording(),mimeType:'audio/ogg'});
  m.legacyDownload.mockReset().mockResolvedValue(null);
  m.provider.mockReset().mockImplementation(async()=>new Response(JSON.stringify({text:'Book a table for five'})));
  vi.stubGlobal('fetch',m.provider);vi.stubEnv('META_APP_SECRET',secret);vi.stubEnv('OPENAI_API_KEY','test-only-key');
});
afterEach(() => { vi.unstubAllGlobals();vi.unstubAllEnvs();vi.restoreAllMocks(); });

describe('Original signed pickup command provenance',{timeout:60_000},()=>{
  const command='PICKUP WAA-AB12-CD34-EF56-AB78';
  it('passes only signature-verified original typed receipt and claim to ordinary dispatch, once',async()=>{
    const original=`\t${command.toLowerCase()}\n`;
    expect((await post('wamid.pickup.fixture',true,{type:'text',text:{body:original}})).status).toBe(200);
    expect(m.ordinary).toHaveBeenCalledOnce();
    expect(m.ordinary.mock.calls[0][11]).toMatchObject({messageId:'wamid.pickup.fixture',claimToken:'fixture-token',text:original,
      phone:'2348012345678',channelId:'fixture-channel',phoneNumberId:'pnid',wabaId:'fixture-waba'});
    await post('wamid.pickup.fixture',true,{type:'text',text:{body:command}});
    expect(m.ordinary).toHaveBeenCalledOnce();
  });
  it('rejects invalid signature and never attaches pickup provenance to interactive reply',async()=>{
    expect((await post('wamid.pickup.invalid',false,{type:'text',text:{body:command}})).status).toBe(401);
    expect(m.ordinary).not.toHaveBeenCalled();
    expect((await post('wamid.pickup.tap',true,{type:'interactive',interactive:{type:'button_reply',button_reply:{id:command,title:command}}})).status).toBe(200);
    expect(m.ordinary).toHaveBeenCalledOnce();expect(m.ordinary.mock.calls[0]).toHaveLength(7);
  });
});

describe('dedicated voice signed webhook (#1414)', { timeout: 60_000 }, () => {
  it('verifies the signed delivery, one admitted provider call and merchant-pinned acceptance', async () => {
    expect((await post()).status).toBe(200);
    expect(m.deliveries).toHaveLength(1);expect(m.deliveries[0]).toMatchObject({businessId:'test-biz',channelId:'fixture-channel',text:'Book a table for five'});
    expect(m.provider).toHaveBeenCalledOnce();expect(m.legacyDownload).not.toHaveBeenCalled();
    expect(m.download.mock.calls[0].slice(0,2)).toEqual(['audio-ref',2*1024*1024]);
    expect(m.rpcs.find(x=>x.name==='reserve_voice_transcription')?.args).toMatchObject({p_business_id:'test-biz',p_channel_id:'fixture-channel',p_message_id:'wamid.voice.fixture',p_claim_token:'fixture-token'});
    expect(calls()).toEqual(expect.arrayContaining(['claim_webhook_event','reserve_voice_transcription','begin_voice_transcription','settle_voice_transcription','complete_webhook_event']));
    expect(m.rpcs.find(x=>x.name==='settle_voice_transcription')?.args?.p_accepted).toBe(true);
  });
  it('identical signed re-delivery has one provider request, one usage acceptance and one dispatch', async () => {
    expect((await post()).status).toBe(200);expect((await post()).status).toBe(200);
    expect(m.provider).toHaveBeenCalledOnce();expect(m.sent).toHaveBeenCalledOnce();
    expect(calls().filter(x=>x==='settle_voice_transcription')).toHaveLength(1);
  });
  it('own number without usable Meta key never downloads, admits, replies or falls back to another channel', async () => {
    m.hasMetaKey=false;
    expect((await post()).status).toBe(200);expect(m.download).not.toHaveBeenCalled();expect(m.provider).not.toHaveBeenCalled();expect(m.sent).not.toHaveBeenCalled();
    expect(calls()).not.toContain('reserve_voice_transcription');expect(calls()).toContain('complete_webhook_event');
  });
  it('known expired own-number Meta credentials fail closed before media or ASR', async () => {
    m.metaExpires=new Date(Date.now()-60_000).toISOString();
    expect((await post()).status).toBe(200);expect(m.download).not.toHaveBeenCalled();expect(m.provider).not.toHaveBeenCalled();
    expect(calls()).not.toContain('reserve_voice_transcription');expect(calls()).toContain('complete_webhook_event');
  });
  it('a rejected Meta media download never dispatches the transcription provider', async () => {
    m.download.mockResolvedValue({ok:false,reason:'unavailable'});
    expect((await post()).status).toBe(200);expect(m.provider).not.toHaveBeenCalled();
    expect(calls()).not.toContain('begin_voice_transcription');expect(m.deliveries[0].text).toBeNull();
  });
  it('invalid signatures never enter the claim gate', async () => {
    expect((await post('wamid.invalid', false)).status).toBe(401);expect(calls()).not.toContain('claim_webhook_event');expect(m.provider).not.toHaveBeenCalled();
  });
  it('Free non-chat receives one typed message without download or provider admission', async () => {
    m.reason='free';
    expect((await post()).status).toBe(200);expect(m.download).not.toHaveBeenCalled();expect(m.provider).not.toHaveBeenCalled();expect(m.sent).toHaveBeenCalledOnce();
    expect(m.rpcs.find(x=>x.name==='settle_voice_transcription')?.args?.p_accepted).toBe(false);
  });
  it('a new WAMID refused by burst control produces one clear guidance, no provider', async () => {
    m.reason='rate_limit';
    expect((await post()).status).toBe(200);expect(m.download).not.toHaveBeenCalled();expect(m.provider).not.toHaveBeenCalled();
    expect(m.sent).toHaveBeenCalledOnce();expect(m.deliveries[0].guidance).toContain('several voice notes');
  });
  it('provider failure in authorized chat keeps playable raw audio and no merchant success acceptance', async () => {
    m.step='chat_start';m.provider.mockImplementation(async()=>new Response('unavailable',{status:503}));
    expect((await post()).status).toBe(200);expect(m.deliveries[0]).toMatchObject({currentStep:'chat_start',text:null,media:{mimeType:'audio/ogg'}});
    expect(m.rpcs.find(x=>x.name==='settle_voice_transcription')?.args?.p_accepted).toBe(false);
  });
  it.each([true, false])('provider failure retains authorized legacy chat media with managed-only Verify enabled=%s', async (enabled) => {
    m.step='chat_start';
    m.capabilities=[{capability:'genuine_check',is_enabled:enabled,sort_order:0}];
    m.overrides=enabled?[{capability:'genuine_check'}]:[];
    m.provider.mockImplementation(async()=>new Response('unavailable',{status:503}));
    expect((await post()).status).toBe(200);
    expect(m.provider).toHaveBeenCalledOnce();
    expect(m.deliveries[0]).toMatchObject({currentStep:'chat_start',text:null,media:{mimeType:'audio/ogg'}});
    expect(m.rpcs.find(x=>x.name==='settle_voice_transcription')?.args?.p_accepted).toBe(false);
  });
  it('explicitly disabled public chat prevents media download and provider dispatch with a managed Verify grant',async()=>{
    m.step='chat_handoff';
    m.capabilities=[
      {capability:'genuine_check',is_enabled:true,sort_order:0},
      {capability:'chat',is_enabled:false,sort_order:1},
    ];
    m.overrides=[{capability:'genuine_check'}];
    expect((await post()).status).toBe(200);
    expect(m.download).not.toHaveBeenCalled();expect(m.provider).not.toHaveBeenCalled();
    expect(m.deliveries[0]).toMatchObject({currentStep:'chat_handoff',text:null,media:null});
    expect(m.rpcs.find(x=>x.name==='settle_voice_transcription')?.args?.p_accepted).toBe(false);
  });
  it('shared-number audio does not enter the dedicated provider workflow', async () => {
    m.channelType='shared';m.business=null;
    expect((await post()).status).toBe(200);expect(calls()).not.toContain('reserve_voice_transcription');expect(m.provider).not.toHaveBeenCalled();
    expect(m.ordinary).toHaveBeenCalledOnce();
  });
});

describe('shared voice signed webhook (#1414 M643)', () => {
  beforeEach(() => {
    m.channelType='shared';m.business=null;m.step='select_capability';
    m.sharedSelection={businessId:'selected-merchant',sessionId:'selected-session',sessionVersion:2,bindingVersion:9};
  });
  function stagingDiagnosticEvents() {
    vi.stubEnv('WAAIIO_ENVIRONMENT', 'staging');
    vi.stubEnv('VERCEL_PROJECT_ID', STAGING_APP_PROJECT_ID);
    vi.stubEnv('NEXT_PUBLIC_SUPABASE_URL', STAGING_SUPABASE_URL);
    const info = vi.spyOn(logger, 'info').mockImplementation(() => {});
    return () => info.mock.calls.filter(args => args[0] === '[VOICE-DIAGNOSTIC]');
  }
  it.each([
    [{ ok: false, reason: 'unavailable' }, 'download_unavailable'],
    [{ ok: false, reason: 'too_large' }, 'download_too_large'],
    [{ ok: true, buffer: Buffer.from('private-audio'), mimeType: 'private-mime' }, 'media_invalid'],
  ])('logs the precise pre-provider media outcome and settles fallback', async (downloaded, reason) => {
    const events = stagingDiagnosticEvents();
    m.download.mockResolvedValueOnce(downloaded);
    expect((await post()).status).toBe(200);
    expect(m.provider).not.toHaveBeenCalled();
    expect(calls()).not.toContain('begin_voice_transcription');
    expect(m.deliveries[0]).toMatchObject({text: null});
    expect(events()).toEqual([
      ['[VOICE-DIAGNOSTIC]', 'reservation_ok'],
      ...(reason === 'media_invalid' ? [['[VOICE-DIAGNOSTIC]', 'download_ok']] : []),
      ['[VOICE-DIAGNOSTIC]', reason],
      ['[VOICE-DIAGNOSTIC]', 'settlement_fallback'],
    ]);
  });
  it.each([
    ['Book a table for five', 'settlement_accepted'],
    ['START', 'settlement_fallback'],
  ])('logs provider and settlement stages without the transcript or claim', async (transcript, settlement) => {
    const events = stagingDiagnosticEvents();
    m.provider.mockResolvedValueOnce(new Response(JSON.stringify({text: transcript})));
    expect((await post()).status).toBe(200);
    expect(m.provider).toHaveBeenCalledOnce();
    expect(events()).toEqual([
      ...['reservation_ok', 'download_ok', 'provider_begin_ok', 'provider_started', 'provider_text_received']
        .map(event => ['[VOICE-DIAGNOSTIC]', event]),
      ...(settlement === 'settlement_fallback' ? [['[VOICE-DIAGNOSTIC]', 'protected_input']] : []),
      ['[VOICE-DIAGNOSTIC]', settlement],
    ]);
    expect(m.deliveries[0]).toMatchObject({ text: settlement === 'settlement_accepted' ? transcript : null });
  });
  it('logs rejected authority stages with fixed events and never dispatches unauthorized audio', async () => {
    const events = stagingDiagnosticEvents();
    m.reason = 'private-reservation-response';
    expect((await post('wamid.fixture.invalid')).status).toBe(200);
    expect(events()).toEqual([['[VOICE-DIAGNOSTIC]', 'reservation_invalid']]);
    m.reason = 'ok'; m.sharedCheck = false;
    expect((await post('wamid.fixture.stale')).status).toBe(200);
    expect(events().slice(-2)).toEqual([
      ['[VOICE-DIAGNOSTIC]', 'reservation_ok'], ['[VOICE-DIAGNOSTIC]', 'shared_dispatch_denied'],
    ]);
    expect(m.download).not.toHaveBeenCalled();
    m.sharedCheck = true; m.beginAllowed = false;
    expect((await post('wamid.fixture.begin')).status).toBe(200);
    expect(events().slice(-3)).toEqual([
      ['[VOICE-DIAGNOSTIC]', 'reservation_ok'], ['[VOICE-DIAGNOSTIC]', 'download_ok'],
      ['[VOICE-DIAGNOSTIC]', 'provider_begin_denied'],
    ]);
    expect(m.provider).not.toHaveBeenCalled();
  });
  it('logs failed settlement without revealing its response or delivering transcription', async () => {
    const events = stagingDiagnosticEvents();
    m.settlementResult = 'private-settlement-response';
    expect((await post()).status).toBe(200);
    expect(m.provider).toHaveBeenCalledOnce();
    expect(m.deliveries).toHaveLength(0);
    expect(events()).toEqual([
      ...['reservation_ok', 'download_ok', 'provider_begin_ok', 'provider_started', 'provider_text_received', 'settlement_failed']
        .map(event => ['[VOICE-DIAGNOSTIC]', event]),
    ]);
  });
  it('passes authenticated shared selection lazily and never invokes the old shared uploader',async()=>{
    expect((await post()).status).toBe(200);
    expect(m.rpcs.find(x=>x.name==='reserve_shared_voice_transcription')?.args).toMatchObject({
      p_business_id:'selected-merchant',p_channel_id:'fixture-channel',p_session_id:'selected-session',
      p_session_version:2,p_binding_version:9,p_message_id:'wamid.voice.fixture',p_claim_token:'fixture-token',
    });
    expect(m.provider).toHaveBeenCalledOnce();expect(m.legacyDownload).not.toHaveBeenCalled();
    expect(m.deliveries[0]).toMatchObject({text:'Book a table for five',businessId:'selected-merchant',bindingVersion:9,sessionId:'selected-session'});
    expect(calls()).not.toContain('reserve_voice_transcription');
    expect(calls()).toEqual(expect.arrayContaining(['reserve_shared_voice_transcription','check_shared_voice_dispatch','begin_voice_transcription','settle_voice_transcription']));
  });
  it('a stale/shared unbound decision gives no provider or download',async()=>{
    m.reason='stale';expect((await post()).status).toBe(200);
    expect(m.provider).not.toHaveBeenCalled();expect(m.download).not.toHaveBeenCalled();
    expect(m.legacyDownload).not.toHaveBeenCalled();expect(m.deliveries).toHaveLength(0);
  });
  it('a pending STOP picker yields selection-required without provider or media admission',async()=>{
    m.reason='selection_required';expect((await post()).status).toBe(200);
    expect(m.provider).not.toHaveBeenCalled();expect(m.download).not.toHaveBeenCalled();expect(m.deliveries).toHaveLength(0);
    expect(m.sent).toHaveBeenCalledWith({to:'2348012345678',text:'selection_required'});
    expect(calls()).not.toContain('begin_voice_transcription');expect(calls()).not.toContain('settle_voice_transcription');
  });
  it('a spoken restart greeting at collect_name requires typed input and consumes no accepted voice allowance',async()=>{
    m.step='collect_name';m.provider.mockImplementation(async()=>new Response(JSON.stringify({text:'Hi.'})));
    expect((await post()).status).toBe(200);
    expect(m.deliveries[0]).toMatchObject({text:null,guidance:'Please type your answer or use the buttons shown.'});
    expect(m.rpcs.find(x=>x.name==='settle_voice_transcription')?.args?.p_accepted).toBe(false);
  });
  it('fences the media download if a newer transport selection wins after reserve',async()=>{
    m.sharedCheck=false;
    expect((await post()).status).toBe(200);
    expect(m.provider).not.toHaveBeenCalled();expect(m.download).not.toHaveBeenCalled();
    expect(m.deliveries).toHaveLength(0);
  });
  it('a same-channel PIN fallback does not open or send the recording to either tenant',async()=>{
    m.reason='pin';expect((await post()).status).toBe(200);
    expect(m.download).not.toHaveBeenCalled();expect(m.provider).not.toHaveBeenCalled();
    expect(m.deliveries[0]).toMatchObject({text:null,media:null});
  });
  it('unsigned or duplicated shared audio does not admit extra media',async()=>{
    expect((await post('wamid.invalid',false)).status).not.toBe(200);
    expect(m.download).not.toHaveBeenCalled();
    expect((await post()).status).toBe(200);expect((await post()).status).toBe(200);
    expect(m.provider).toHaveBeenCalledOnce();expect(m.download).toHaveBeenCalledOnce();
  });
});
