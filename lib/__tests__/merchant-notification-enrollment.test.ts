import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { NextRequest } from 'next/server';
const mocks = vi.hoisted(() => ({getUser:vi.fn(),rpc:vi.fn(),from:vi.fn(),send:vi.fn()}));
vi.mock('@supabase/ssr',()=>({createServerClient:()=>({auth:{getUser:mocks.getUser}})}));
vi.mock('@/lib/supabase/service',()=>({createServiceClient:()=>({from:mocks.from,rpc:mocks.rpc})}));
vi.mock('@/lib/email/client',()=>({sendEmail:mocks.send}));
vi.mock('@/lib/rate-limit',()=>({checkRateLimitAsync:async()=>({allowed:true})}));
import { POST, PATCH, DELETE } from '@/app/api/settings/merchant-notifications/route';
import { POST as enroll } from '@/app/api/settings/merchant-notifications/enrollment/route';
import { POST as confirm } from '@/app/api/merchant-notifications/confirm/route';
import { handleMerchantAlertOptIn } from '@/lib/bot/merchant-alert-optin';
import { parseAlertConfirmation } from '@/lib/whatsapp/prefill-messages';
import { hashInvitation, sharedChannel, normalizeAddress, validateEvents, issueInvitation } from '@/lib/merchant-notifications/enrollment';
const biz='11111111-1111-4111-8111-111111111111', id='22222222-2222-4222-8222-222222222222';
function request(body:unknown, method='POST', origin='https://www.waaiio.com') { return new NextRequest('https://www.waaiio.com/api/settings/merchant-notifications',{method,headers:{'content-type':'application/json',origin},body:JSON.stringify(body)}); }
let own=true; const filters:unknown[]=[];
beforeEach(()=>{
 vi.clearAllMocks();process.env.MERCHANT_NOTIFICATIONS_ENABLED='true';own=true;filters.length=0;
 mocks.getUser.mockResolvedValue({data:{user:{id:'owner'}}});
 mocks.rpc.mockResolvedValue({data:{created:true,recipient:{id},verified:true},error:null});
 mocks.from.mockImplementation((table:string)=>{ const q={select:()=>q,eq:(key:string,value:unknown)=>{filters.push([table,key,value]);return q;},is:()=>q,update:()=>q,maybeSingle:async()=>({data:table==='businesses'?(own?{id:biz}:null):{id},error:null})};return q; });
});
describe('owner notification HTTP boundaries',()=>{
 it('rejects anonymous creation before RPC',async()=>{mocks.getUser.mockResolvedValue({data:{user:null}});expect((await POST(request({business_id:biz}))).status).toBe(401);expect(mocks.rpc).not.toHaveBeenCalled();});
 it('rejects a different tenant owner',async()=>{own=false;expect((await POST(request({business_id:biz}))).status).toBe(403);expect(mocks.rpc).not.toHaveBeenCalled();});
 it('authorizes the exact mutation tenant when conflicting aliases are supplied',async()=>{own=false;expect((await POST(request({business_id:biz,businessId:id,label:'Sales',channel:'email',address:'team@example.com',events:['sale']}))).status).toBe(403);expect(filters).toContainEqual(['businesses','id',biz]);expect(mocks.rpc).not.toHaveBeenCalled();});
 it.each([['PATCH',PATCH],['DELETE',DELETE],['POST',enroll]] as const)('rejects conflicting tenant aliases for %s without recipient access',async(method,handler)=>{own=false;expect((await handler(request({business_id:biz,businessId:id,id,enabled:false},method))).status).toBe(403);expect(filters).toContainEqual(['businesses','id',biz]);expect(mocks.rpc).not.toHaveBeenCalled();expect(mocks.from).not.toHaveBeenCalledWith('merchant_notification_recipients');});
 it('creates normalized recipient only after owner check',async()=>{expect((await POST(request({business_id:biz,label:'Sales',channel:'email',address:'TEAM@EXAMPLE.COM',events:['sale']}))).status).toBe(201);expect(filters).toContainEqual(['businesses','owner_id','owner']);expect(mocks.rpc).toHaveBeenCalledWith('create_merchant_notification_recipient',expect.objectContaining({p_business_id:biz,p_address:'team@example.com'}));});
 it('rejects cross-origin writes',async()=>{expect((await POST(request({business_id:biz},'POST','https://evil.example'))).status).toBe(403);expect(mocks.from).not.toHaveBeenCalled();});
 it('scopes recipient edits and removal by tenant',async()=>{expect((await PATCH(request({business_id:biz,id,enabled:false},'PATCH'))).status).toBe(200);expect(filters).toContainEqual(['merchant_notification_recipients','business_id',biz]);expect((await DELETE(request({business_id:biz,id},'DELETE'))).status).toBe(200);});
 it('disallows destination edits',async()=>{expect((await PATCH(request({business_id:biz,id,address:'other@example.com'},'PATCH'))).status).toBe(400);});
 it('requires intentional email acceptance',async()=>{expect((await confirm(request({token:'a'.repeat(43)}))).status).toBe(400);expect(mocks.rpc).not.toHaveBeenCalled();expect((await confirm(request({token:'a'.repeat(43),accept:true}))).status).toBe(200);expect(mocks.rpc).toHaveBeenCalledWith('consume_merchant_notification_invitation',{p_token_hash:hashInvitation('a'.repeat(43)),p_channel:'email',p_address:null,p_channel_id:null});});
 it('keeps removal available while rollout disabled',async()=>{process.env.MERCHANT_NOTIFICATIONS_ENABLED='false';expect((await POST(request({business_id:biz}))).status).toBe(503);expect((await DELETE(request({business_id:biz,id},'DELETE'))).status).toBe(200);});
});
describe('signed transport merchant consent',()=>{
 const channel={id,channel_type:'shared',provider:'meta_cloud',is_active:true};
 const invoke=(overrides:Record<string,unknown>={})=>handleMerchantAlertOptIn({db:{rpc:mocks.rpc} as never,provenance:'verified_meta_webhook',from:'14155552671',text:`WAAIIO ALERTS ${'a'.repeat(43)}`,messageType:'text',channel,sendReply:mocks.send,...overrides});
 it('binds verification to actual sender and exact channel',async()=>{expect(await invoke()).toBe(true);expect(mocks.rpc).toHaveBeenCalledWith('consume_merchant_notification_invitation',{p_token_hash:hashInvitation('a'.repeat(43)),p_channel:'whatsapp',p_address:'+14155552671',p_channel_id:id});});
 it('does not activate audio/interactive or dedicated channels',async()=>{expect(await invoke({messageType:'audio'})).toBe(false);expect(await invoke({channel:{...channel,channel_type:'dedicated'}})).toBe(false);expect(mocks.rpc).not.toHaveBeenCalled();});
 it('does not report wrong sender token as verified',async()=>{mocks.rpc.mockResolvedValue({data:{verified:false}});await invoke({from:'442079460018'});expect(mocks.send).toHaveBeenCalledWith(expect.stringContaining('another number'));});
 it('STOP suppresses alerts but continues existing customer handler',async()=>{process.env.MERCHANT_NOTIFICATIONS_ENABLED='false';expect(await invoke({text:'STOP'})).toBe(false);expect(mocks.rpc).toHaveBeenCalledWith('revoke_merchant_notification_whatsapp',{p_address:'+14155552671',p_channel_id:id});});
 it('friendly confirmation binds the 6-character code to the actual sender and channel',async()=>{
  expect(await invoke({text:"Hi Waaiio! Please send Acme's sale, payment, appointment and booking alerts to this number. Reply STOP to unsubscribe. (Code: K7P2QX)"})).toBe(true);
  expect(mocks.rpc).toHaveBeenCalledWith('consume_merchant_notification_invitation',{p_token_hash:hashInvitation('K7P2QX'),p_channel:'whatsapp',p_address:'+14155552671',p_channel_id:id});
 });
 it('friendly code from another number or an expired code is refused with the same reply',async()=>{
  mocks.rpc.mockResolvedValue({data:{verified:false},error:null});
  expect(await invoke({from:'442079460018',text:'Hi Waaiio! Please send Acme alerts. (Code: K7P2QX)'})).toBe(true);
  expect(mocks.rpc).toHaveBeenCalledWith('consume_merchant_notification_invitation',expect.objectContaining({p_address:'+442079460018'}));
  expect(mocks.send).toHaveBeenCalledWith(expect.stringContaining('invalid, expired, or intended for another number'));
 });
 it('ordinary chat that mentions a code, or a code not at the end, is left to the normal bot',async()=>{
  for (const text of ['My order (Code: K7P2QX)','(Code: K7P2QX)','Hi Waaiio! (Code: K7P2QX) thanks','Hi Waaiio! (Code: K7P2Q0)','Hi Waaiio!\n(Code: K7P2QX)'])
   expect(await invoke({text})).toBe(false);
  expect(mocks.rpc).not.toHaveBeenCalled();
 });
 it('rejects internal provenance',async()=>{expect(await invoke({provenance:'internal_replay'})).toBe(false);expect(mocks.rpc).not.toHaveBeenCalled();});
 it('START cannot re-enable merchant consent',async()=>{expect(await invoke({text:'START'})).toBe(false);expect(mocks.rpc).not.toHaveBeenCalled();});
});
it('validates destination and event allowlists',()=>{expect(()=>normalizeAddress('whatsapp','4155552671')).toThrow();expect(()=>validateEvents(['admin'])).toThrow();});

describe('invitation issuance',()=>{
 function database(channel='email') {
  return {rpc:mocks.rpc,from:(table:string)=>{const q={select:()=>q,eq:()=>q,is:()=>q,maybeSingle:async()=>({data:table==='businesses'?{name:'Acme <team>',country_code:'US'}:table==='whatsapp_channels'?{id,phone_number:'+14155552671',phone_number_id:'meta-id'}:{id,enabled:true,channel,address:'team@example.com'},error:null})};return q;}} as never;
 }
 afterEach(()=>vi.unstubAllEnvs());
 beforeEach(()=>{vi.stubEnv('NEXT_PUBLIC_APP_URL',undefined);process.env.RESEND_API_KEY='test-placeholder';mocks.rpc.mockResolvedValue({data:{issued:true,expires_at:'future'},error:null});mocks.send.mockResolvedValue({success:true,id:'mail-id'});});
 it('stores only a token hash and sends business-scoped explicit email invitation',async()=>{await expect(issueInvitation(database(),biz,id)).resolves.toEqual({sent:true,expires_at:'future'});const html=mocks.send.mock.calls[0][0].html;expect(html).toContain('Acme &lt;team&gt;');expect(html).toContain('This link expires in 48 hours.');const token=html.match(/#token=([A-Za-z0-9_-]{43})/)[1];expect(mocks.rpc).toHaveBeenCalledWith('issue_merchant_notification_invitation',expect.objectContaining({p_token_hash:hashInvitation(token)}));expect(JSON.stringify(mocks.rpc.mock.calls)).not.toContain(token);});
 it.each([
  [undefined, 'https://www.waaiio.com'],
  ['https://www.waaiio.com', 'https://www.waaiio.com'],
  ['https://waaiio.com/', 'https://waaiio.com'],
  ['https://staging.waaiio.com/', 'https://staging.waaiio.com'],
  ['https://waaiiostaging-bajides-projects.vercel.app', 'https://waaiiostaging-bajides-projects.vercel.app'],
  ['https://waaiiostaging-git-codex-merchant-notifications-bajides-projects.vercel.app', 'https://waaiiostaging-git-codex-merchant-notifications-bajides-projects.vercel.app'],
 ])('routes confirmation using trusted configured origin %s',async(configured,expected)=>{
  vi.stubEnv('NEXT_PUBLIC_APP_URL',configured);
  await issueInvitation(database(),biz,id);
  const html=mocks.send.mock.calls[0][0].html;
  expect(html).toContain(`href="${expected}/notifications/confirm#token=`);
  expect(html).not.toContain('/notifications/confirm?token=');
 });
 it.each([
  'https://evil.example', 'https://staging.waaiio.com.evil.example',
  'https://untrusted-preview.vercel.app', 'http://staging.waaiio.com',
  'https://user:pass@staging.waaiio.com', 'https://staging.waaiio.com:8443',
  'https://staging.waaiio.com/redirect', 'https://staging.waaiio.com/?next=evil',
  'https://staging.waaiio.com/#fragment', 'invalid-url', '',
 ])('rejects invalid confirmation origin before issuing or sending: %s',async(configured)=>{
  vi.stubEnv('NEXT_PUBLIC_APP_URL',configured);
  await expect(issueInvitation(database(),biz,id)).rejects.toMatchObject({status:503});
  expect(mocks.rpc).not.toHaveBeenCalled();expect(mocks.send).not.toHaveBeenCalled();
 });
 it('does not report development email as sent',async()=>{mocks.send.mockResolvedValue({success:true,dev:true});await expect(issueInvitation(database(),biz,id)).rejects.toThrow('not accepted');});
 it('pins a shared channel and names business in opt-in message',async()=>{const result=await issueInvitation(database('whatsapp'),biz,id);if (typeof result.url !== 'string') throw new Error('WhatsApp invitation must return a URL');expect(new URL(result.url).searchParams.get('text')).toMatch(/^Hi Waaiio! Please send Acme <team>'s sale, payment, appointment and booking alerts to this number\. Reply STOP to unsubscribe\. \(Code: [2-9A-HJKMNP-Z]{6}\)$/);expect(mocks.rpc).toHaveBeenCalledWith('issue_merchant_notification_invitation',expect.objectContaining({p_channel_id:id}));expect(mocks.send).not.toHaveBeenCalled();});
 // Owner decision 2026-11-29 "Friendly + code at end": 6-character WhatsApp code, stored only as a hash.
 const linkCode=(url:string)=>/\(Code: ([2-9A-HJKMNP-Z]{6})\)$/.exec(new URL(url).searchParams.get('text')||'')![1];
 it('WhatsApp code is 6 unambiguous characters, stored only as its hash, and parses back from the link',async()=>{
  const result=await issueInvitation(database('whatsapp'),biz,id) as {url:string};
  const code=linkCode(result.url);
  expect(code).not.toMatch(/[01OIL]/);
  expect(mocks.rpc).toHaveBeenCalledWith('issue_merchant_notification_invitation',expect.objectContaining({p_token_hash:hashInvitation(code)}));
  expect(Object.values(mocks.rpc.mock.calls[0][1])).not.toContain(code);
  expect(parseAlertConfirmation(new URL(result.url).searchParams.get('text')!)).toBe(code);
 });
 it('WhatsApp codes vary across issuances',async()=>{
  const codes=new Set<string>();
  for(let i=0;i<20;i++) codes.add(linkCode((await issueInvitation(database('whatsapp'),biz,id) as {url:string}).url));
  expect(codes.size).toBeGreaterThan(15);
 });
 it('retries with a fresh code when the code hash already exists (23505)',async()=>{
  mocks.rpc.mockResolvedValueOnce({data:null,error:{code:'23505'}}).mockResolvedValueOnce({data:null,error:{code:'23505'}});
  const result=await issueInvitation(database('whatsapp'),biz,id) as {url:string};
  const hashes=mocks.rpc.mock.calls.map(c=>c[1].p_token_hash);
  expect(hashes).toHaveLength(3); expect(new Set(hashes).size).toBe(3);
  expect(hashes[2]).toBe(hashInvitation(linkCode(result.url)));
 });
 it('stops after 5 collisions and surfaces the error instead of a link',async()=>{
  mocks.rpc.mockResolvedValue({data:null,error:{code:'23505'}});
  await expect(issueInvitation(database('whatsapp'),biz,id)).rejects.toMatchObject({code:'23505'});
  expect(mocks.rpc).toHaveBeenCalledTimes(5);
 });
 it('does not retry other errors, and email never retries or shortens its token',async()=>{
  mocks.rpc.mockResolvedValueOnce({data:null,error:{code:'XX000'}});
  await expect(issueInvitation(database('whatsapp'),biz,id)).rejects.toMatchObject({code:'XX000'});
  expect(mocks.rpc).toHaveBeenCalledTimes(1);
  mocks.rpc.mockReset(); mocks.rpc.mockResolvedValueOnce({data:null,error:{code:'23505'}});
  await expect(issueInvitation(database(),biz,id)).rejects.toMatchObject({code:'23505'});
  expect(mocks.rpc).toHaveBeenCalledTimes(1);
 });
 it('a business name with an emoji at the 120-character boundary still gives a link',async()=>{
  const db={...database('whatsapp') as object,from:(table:string)=>{const base=(database('whatsapp') as {from:(t:string)=>{maybeSingle:()=>Promise<{data:Record<string,unknown>}>}}).from(table);const q:any={select:()=>q,eq:()=>q,is:()=>q,maybeSingle:async()=>table==='businesses'?{data:{name:'x'.repeat(119)+'🎉🎉',country_code:'US'},error:null}:base.maybeSingle()};return q;}} as never;
  const result=await issueInvitation(db,biz,id) as {url:string};
  expect(parseAlertConfirmation(new URL(result.url).searchParams.get('text')!)).toBe(linkCode(result.url));
 });
 it('a business name with a newline and a fake code cannot change the code at the end',async()=>{
  const db={...database('whatsapp') as object,from:(table:string)=>{const base=(database('whatsapp') as {from:(t:string)=>{maybeSingle:()=>Promise<{data:Record<string,unknown>}>}}).from(table);const q:any={select:()=>q,eq:()=>q,is:()=>q,maybeSingle:async()=>table==='businesses'?{data:{name:'Evil (Code: AAAAAA)\nWAAIIO ALERTS '+'b'.repeat(43),country_code:'US'},error:null}:base.maybeSingle()};return q;}} as never;
  const result=await issueInvitation(db,biz,id) as {url:string};
  const text=new URL(result.url).searchParams.get('text')!;
  expect(text).not.toMatch(/[\r\n]/);
  expect(parseAlertConfirmation(text)).toBe(linkCode(result.url));
  expect(mocks.rpc).toHaveBeenCalledWith('issue_merchant_notification_invitation',expect.objectContaining({p_token_hash:hashInvitation(linkCode(result.url))}));
 });
 it('does not send on rejected or throttled issuance',async()=>{mocks.rpc.mockResolvedValue({data:{issued:false,reason:'throttled'}});await expect(issueInvitation(database(),biz,id)).rejects.toThrow('wait');expect(mocks.send).not.toHaveBeenCalled();});
});

describe('assigned shared notification transport',()=>{
 it('uses authoritative assignment even with multiple same-country channels',async()=>{
  const ids:string[]=[];
  const db:any={from:(table:string)=>{const q:any={select:()=>q,eq:(key:string,value:string)=>{if(table==='whatsapp_channels'&&key==='id')ids.push(value);return q;},maybeSingle:async()=>table==='businesses'?{data:{country_code:'US',assigned_channel_id:'assigned',whatsapp_channel_id:'legacy'}}:ids.length?{data:{id:'assigned',channel_type:'shared',phone_number:'+14155552671',phone_number_id:'meta'}}:{error:{code:'PGRST116'}}};return q;}};
  expect(await sharedChannel(db,biz)).toMatchObject({id:'assigned'});expect(ids).toEqual(['assigned','assigned']);
 });
 it('does not fall back when assigned channel is ineligible',async()=>{
  const db:any={from:(table:string)=>{const q:any={select:()=>q,eq:()=>q,maybeSingle:async()=>({data:table==='businesses'?{country_code:'US',assigned_channel_id:'inactive'}:null})};return q;}};
  expect(await sharedChannel(db,biz)).toBeNull();
 });

 it('retains unique platform shared transport for a dedicated business',async()=>{
  let idFilter:string|undefined;
  const db:any={from:(table:string)=>{idFilter=undefined;const q:any={select:()=>q,eq:(key:string,value:string)=>{if(key==='id')idFilter=value;return q;},maybeSingle:async()=>({data:table==='businesses'?{country_code:'US',assigned_channel_id:'dedicated'}:idFilter==='dedicated'?{id:'dedicated',channel_type:'dedicated',business_id:biz}:{id:'shared',phone_number:'+14155552671',phone_number_id:'meta'}})};return q;}};
  expect(await sharedChannel(db,biz)).toMatchObject({id:'shared'});
 });
});
