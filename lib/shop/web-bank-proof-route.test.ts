import { randomUUID, createHash } from 'node:crypto';
import sharp from 'sharp';
import { NextRequest } from 'next/server';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { newReceiptSecret } from '@/lib/shop/web-bank-service';
const f=vi.hoisted(()=>({rpc:vi.fn(),info:vi.fn(),download:vi.fn(),signed:vi.fn(),tender:null as any}));
vi.mock('@/lib/supabase/service',()=>({createServiceClient:()=>({from:()=>{const b:any={select:()=>b,eq:()=>b,maybeSingle:async()=>({data:f.tender,error:null})};return b;},rpc:f.rpc,storage:{from:()=>({info:f.info,download:f.download,createSignedUploadUrl:f.signed})}})}));
vi.mock('@/lib/rate-limit',()=>({getRateLimitKey:()=> 'fixture',rateLimitResponseAsync:async()=>null}));
import { POST } from '@/app/api/web-shop/order/[id]/proof/route';
const order=randomUUID(),business=randomUUID(),customer=randomUUID(),offer=randomUUID(),upload=randomUUID(),object=randomUUID(),lease=randomUUID(),proof=randomUUID();
let secret:string, path:string, bytes:Buffer;
const future=()=>new Date(Date.now()+60000).toISOString();
const info=(version='v1')=>({error:null,data:{id:object,version,size:bytes.length,contentType:'image/png'}});
const body=(other:object={})=>({revision:1,offerId:offer,requestId:randomUUID(),...other});
const call=(b:object)=>POST(new NextRequest(`https://fixture.test/api/web-shop/order/${order}/proof`,{method:'POST',headers:{'Content-Type':'application/json',cookie:`__Secure-waaiio-bank-${order}=${secret}`},body:JSON.stringify(b)}),{params:Promise.resolve({id:order})});
const status=(accepted:string|null=null)=>({order_id:order,order_status:'pending',method:'bank_transfer',revision:1,state:'open',offer_id:offer,offer_state:'open',accepted_proof_id:accepted,bank_deadline:future()});
beforeEach(async()=>{secret=newReceiptSecret();path=`${business}/${order}/${offer}/${upload}`;bytes=await sharp({create:{width:2,height:2,channels:3,background:'white'}}).png().toBuffer();f.tender={order_id:order,business_id:business,customer_user_id:customer,winner_payment_id:null,verified_phone:'+2348011111111'};f.rpc.mockReset();f.info.mockReset().mockImplementation(async()=>info());f.download.mockReset().mockImplementation(async()=>({error:null,data:new Blob([new Uint8Array(bytes)])}));f.signed.mockReset().mockResolvedValue({error:null,data:{token:'signed-fixture'}});f.rpc.mockImplementation(async(name:string)=>({error:null,data:name.includes('_status_')?status():name.includes('_upload_admit_650')?{upload_id:upload,path,expires_at:future(),provider_grant_until:new Date(Date.now()+2*60*60*1000+300000).toISOString()}:name.includes('_upload_lease_')?{path}:name.includes('_proof_accept_')?{proof_id:proof}:null}));});
afterEach(()=>vi.unstubAllEnvs());
describe('private proof HTTP storage boundary',()=>{
 it('only returns signed non-upsert token inside durable provider grant bound and exact order path',async()=>{
  const response=await call(body({action:'upload',mime:'image/png',bytes:bytes.length}));expect(response.status).toBe(200);expect(await response.json()).toMatchObject({uploadId:upload,path,token:'signed-fixture'});expect(f.signed).toHaveBeenCalledWith(path,{upsert:false});
 });
 it('does not expose a signed token whose provider lifetime would exceed the recorded grant',async()=>{
  f.rpc.mockResolvedValueOnce({data:status(),error:null}).mockResolvedValueOnce({error:null,data:{upload_id:upload,path,expires_at:future(),provider_grant_until:future()}});
  const response=await call(body({action:'upload',mime:'image/png',bytes:bytes.length}));expect(response.status).toBe(409);expect(await response.text()).not.toContain('signed-fixture');
 });
 it('reads the actual object, decodes it, compares version before and after, and passes only server-derived digest and byte evidence',async()=>{
  const response=await call(body({action:'accept',uploadId:upload,leaseId:lease,p_content_digest:'browser-lie'}));expect(response.status).toBe(200);
  expect(f.info).toHaveBeenCalledTimes(2);expect(f.download).toHaveBeenCalledWith(path);
  const args=f.rpc.mock.calls.find(c=>c[0]==='svc_web_bank_proof_accept_647')?.[1];expect(args).toMatchObject({p_object:object,p_version:'v1',p_actual_bytes:bytes.length,p_actual_mime:'image/png',p_content_digest:createHash('sha256').update(bytes).digest('hex'),p_lease:lease,p_upload:upload});
 });
 it('rejects undecodable bytes, wrong version, and client-mislabeled content without accepting proof',async()=>{
  bytes=Buffer.from('not an image');expect((await call(body({action:'accept',uploadId:upload,leaseId:lease}))).status).toBe(400);
  bytes=await sharp({create:{width:2,height:2,channels:3,background:'white'}}).png().toBuffer();f.info.mockResolvedValueOnce(info('v1')).mockResolvedValueOnce(info('v2'));expect((await call(body({action:'accept',uploadId:upload,leaseId:lease}))).status).toBe(409);
  expect(f.rpc.mock.calls.some(c=>c[0]==='svc_web_bank_proof_accept_647')).toBe(false);
 });
 it('accepted file replay validates immutable object again without leasing after acceptance',async()=>{
  f.rpc.mockResolvedValueOnce({data:status(proof),error:null});const response=await call(body({action:'accept',uploadId:upload,leaseId:lease}));expect(response.status).toBe(200);
  expect(f.rpc.mock.calls.some(c=>c[0]==='svc_web_bank_upload_lease_647')).toBe(false);expect(f.download).toHaveBeenCalledOnce();
 });
});
