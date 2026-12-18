import { randomUUID } from 'node:crypto';
import { NextRequest } from 'next/server';
import { beforeEach,describe,expect,it,vi } from 'vitest';
const f=vi.hoisted(()=>({user:true,owner:true,rpc:vi.fn(),info:vi.fn(),sign:vi.fn(),offer:null as any}));
vi.mock('@/lib/supabase/server',()=>({createClient:async()=>({auth:{getUser:async()=>({data:{user:f.user?{id:'owner-fixture'}:null}})},from:()=>{const q:any={select:()=>q,eq:()=>q,maybeSingle:async()=>({data:f.owner?{id:'owned'}:null})};return q;}})}));
vi.mock('@/lib/supabase/service',()=>({createServiceClient:()=>({from:()=>{const q:any={select:()=>q,eq:()=>q,maybeSingle:async()=>({data:f.offer,error:null})};return q;},rpc:f.rpc,storage:{from:()=>({info:f.info,createSignedUrl:f.sign})}})}));
import { GET as view } from '@/app/api/dashboard/pending-transfers/[id]/managed-proof/route';
import { GET as late, POST as saveLate } from '@/app/api/dashboard/pending-transfers/[id]/late-funds/route';
const biz=randomUUID(),order=randomUUID(),offer=randomUUID(),transfer=randomUUID(),proof=randomUUID(),object=randomUUID();
const params={params:Promise.resolve({id:transfer})};
const req=(path:string,body?:object)=>new NextRequest(`https://fixture.test/api/dashboard/pending-transfers/${transfer}/${path}?business_id=${biz}`,{method:body?'POST':'GET',headers:{'Content-Type':'application/json'},...(body?{body:JSON.stringify(body)}:{})});
const path=`${biz}/${order}/${offer}/${randomUUID()}`;
beforeEach(()=>{f.user=true;f.owner=true;f.offer={id:offer,business_id:biz,order_id:order,transfer_id:transfer,revision:1,state:'expired',accepted_proof_id:proof};f.rpc.mockReset().mockResolvedValue({data:{path,object_id:object,version:'v1',bytes:20,mime_type:'image/png'},error:null});f.info.mockReset().mockResolvedValue({data:{id:object,version:'v1',size:20,contentType:'image/png'},error:null});f.sign.mockReset().mockResolvedValue({data:{signedUrl:'https://storage.fixture/signed-file'},error:null});});
describe('current-owner private proof and late funds authority',()=>{
 it('owner uses audited exact proof identity and signs only matching immutable file for 60 seconds',async()=>{
  const response=await view(req('managed-proof'),params);expect(response.status).toBe(200);expect(await response.json()).toEqual({url:'https://storage.fixture/signed-file'});expect(f.rpc).toHaveBeenCalledWith('svc_web_bank_proof_view_647',{p_business:biz,p_order:order,p_offer:offer,p_proof:proof,p_owner:'owner-fixture'});expect(f.sign).toHaveBeenCalledWith(path,60);
 });
 it('wrong owner and mismatched file version cannot sign a proof',async()=>{
  f.owner=false;expect((await view(req('managed-proof'),params)).status).toBe(404);expect(f.rpc).not.toHaveBeenCalled();f.owner=true;f.info.mockResolvedValue({data:{id:object,version:'wrong',size:20,contentType:'image/png'},error:null});expect((await view(req('managed-proof'),params)).status).toBe(404);expect(f.sign).not.toHaveBeenCalled();
 });
 it('late funds list and disposition are bound to historical managed offer and current owner',async()=>{
  f.rpc.mockResolvedValueOnce({data:{records:[],next_cursor:null},error:null});expect((await late(req('late-funds'),params)).status).toBe(200);expect(f.rpc).toHaveBeenCalledWith('svc_web_bank_late_funds_list_650',{p_business:biz,p_order:order,p_offer:offer,p_owner:'owner-fixture',p_limit:20,p_after_created_at:null,p_after_id:null});
  const requestId=randomUUID();f.rpc.mockResolvedValueOnce({data:'recorded',error:null});expect((await saveLate(req('late-funds',{requestId,disposition:'received',amountMinor:10000,reference:'BANK'}),params)).status).toBe(200);expect(f.rpc).toHaveBeenCalledWith('svc_web_bank_late_disposition_647',{p_business:biz,p_order:order,p_offer:offer,p_owner:'owner-fixture',p_request:requestId,p_disposition:'received',p_amount:10000,p_reference:'BANK',p_received:null});
  f.owner=false;expect((await saveLate(req('late-funds',{requestId,disposition:'received',amountMinor:10000,reference:'BANK'}),params)).status).toBe(404);
 });
});
