/** HTTP handlers against the real full replay PG17 authority. WhatsApp delivery is a mock; no live APIs. */
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { Client } from 'pg';
import sharp from 'sharp';
import { createHash, randomUUID } from 'node:crypto';
import { NextRequest } from 'next/server';
import { newReceiptSecret, receiptDigest } from '@/lib/shop/web-bank-service';
import { verifyManagedCard } from '@/lib/shop/web-bank-card';
import type { SupabaseClient } from '@supabase/supabase-js';

const url=process.env.WEB_BANK_CUSTOMER_APP_TEST_DATABASE_URL;
if(!url)throw Error('WEB_BANK_CUSTOMER_APP_TEST_DATABASE_URL required');
const parsed=new URL(url);
if(!['localhost','127.0.0.1'].includes(parsed.hostname)||parsed.pathname!=='/waaiio_web_bank_customer_app_test')throw Error('Dedicated disposable local PG17 required');
const m=vi.hoisted(()=>({client:null as unknown,send:vi.fn(),owner:'' as string,sign:vi.fn()}));
vi.mock('@/lib/supabase/service',()=>({createServiceClient:()=>m.client}));
vi.mock('@/lib/supabase/server',()=>({createClient:async()=>({auth:{getUser:async()=>({data:{user:{id:m.owner}}})},from:(m.client as SupabaseClient).from})}));
vi.mock('@/lib/rate-limit',()=>({getRateLimitKey:()=> 'fixture',rateLimitResponseAsync:async()=>null}));
vi.mock('@/lib/shop/web-checkout-otp-send',()=>({sendWhatsAppCode:m.send}));
vi.mock('@/lib/bot/automation/order-status-automation',()=>({fireCustomerOrderCancelled:vi.fn(async()=>{})}));
vi.mock('@/lib/bot/automation/proactive-sender',()=>({proactiveRuleSender:()=>async()=>{}}));
import { POST as recovery } from '@/app/api/web-shop/order/[id]/recovery/route';
import { POST as decision } from '@/app/api/web-shop/order/[id]/tender/route';
import { POST as cancel } from '@/app/api/web-shop/order/[id]/cancel/route';
import { POST as proof } from '@/app/api/web-shop/order/[id]/proof/route';
import { GET as orderView } from '@/app/api/web-shop/order/[id]/route';
import { GET as receipt } from '@/app/api/web-shop/order/[id]/receipt/route';
import { GET as reorder } from '@/app/api/web-shop/order/[id]/reorder/route';
import { GET as merchantProof } from '@/app/api/dashboard/pending-transfers/[id]/managed-proof/route';
let db:Client;
const storageFiles = new Map<string, Buffer>();
const q=async(sql:string,args:unknown[]=[]) => (await db.query(sql,args)).rows;
const one=async(sql:string,args:unknown[]=[]) => (await q(sql,args))[0];
async function rpc(name:string,args:Record<string,unknown>){
 if(!/^svc_web_bank_[a-z_]+_\d+$/.test(name)||!Object.keys(args).every(k=>/^p_[a-z_]+$/.test(k)))throw Error('Unexpected RPC');
 await db.query('SET ROLE service_role');
 try {const sql=`SELECT public.${name}(${Object.keys(args).map((k,i)=>`${k}:=$${i+1}`).join(',')}) r`;
  return {data:(await one(sql,Object.values(args))).r,error:null};
 } catch(error){return {data:null,error:{message:String(error)}};}
 finally{await db.query('RESET ROLE');}
}
function dbFrom(table:string){
 if(!['web_order_tenders','businesses','countries','business_payment_credentials','web_order_bank_offers'].includes(table))throw Error(`Unexpected unscoped read ${table}`);
 let columns='';const filters:string[]=[],values:unknown[]=[];
 const read=async()=>{if(!/^[a-z_0-9,]+$/.test(columns)||filters.length===0)throw Error('Invalid columns');await db.query('SET ROLE service_role');
  try{return {data:(await one(`SELECT ${columns} FROM public.${table} WHERE ${filters.join(' AND ')}`,values))||null,error:null};}
  finally{await db.query('RESET ROLE');}};
 const builder={select(value:string){columns=value.replace(/\s+/g,'');return builder;},eq(k:string,v:unknown){if(!/^[a-z_]+$/.test(k))throw Error('Invalid filter');values.push(v);filters.push(`${k}=$${values.length}`);return builder;},
  not(k:string,operator:string,v:unknown){if(!/^[a-z_]+$/.test(k)||operator!=='is'||v!==null)throw Error('Invalid filter');filters.push(`${k} IS NOT NULL`);return builder;},maybeSingle:read,single:read};return builder;
}
async function placed(method='bank_transfer'){
 const [biz,owner,product,account]=Array.from({length:4},()=>randomUUID());
 const phone='+234801'+String(Math.floor(Math.random()*1_000_000)).padStart(6,'0'),email=owner+'@example.test';
 await q('INSERT INTO auth.users(id,email,email_confirmed_at,phone,phone_confirmed_at) VALUES($1,$2,now(),$3,now())',[owner,email,phone.slice(1)]);
 await q("INSERT INTO businesses(id,owner_id,name,slug,address,city,phone,country_code,status,category,subscription_tier,metadata,bot_code) VALUES($1,$2,'Bank test',$1::uuid::text,'Addr','City',$3,'NG','active','restaurant','growth','{\"bank_transfer_enabled\":true}',$4)",[biz,owner,phone,'T'+biz.replaceAll('-','').slice(0,16).toUpperCase()]);
 await q("INSERT INTO business_capabilities(business_id,capability,is_enabled) VALUES($1,'ordering',true) ON CONFLICT(business_id,capability) DO UPDATE SET is_enabled=true",[biz]);
 await q("INSERT INTO products(id,business_id,name,price,is_active,track_inventory,stock_quantity) VALUES($1,$2,'Meal',100,true,true,10)",[product,biz]);
 await q("INSERT INTO business_bank_accounts(id,business_id,bank_name,account_number,account_name) VALUES($1,$2,'Bank A','1234567890','Merchant A')",[account,biz]);
 const token=(await one("INSERT INTO web_checkout_tokens(business_id,phone_e164,phone_verified,name_first,name_last,email,email_verified,code_hash,expires_at) VALUES($1,$2,true,'Ada','Obi',$3,true,'hash',now()+interval '10 minutes') RETURNING id",[biz,phone,email])).id;
 const secret=newReceiptSecret();
 const result=await rpc('svc_web_bank_place_647',{p_token:token,p_business:biz,p_customer:owner,p_order:{total_amount:200,items:[{product_id:product,quantity:2,unit_price:100}]},p_method:method,p_digest:receiptDigest(secret)});
 expect(result.error).toBeNull();expect(result.data).toMatchObject({created:true,method,revision:1});
 return {biz,owner,product,phone,order:result.data.order_id as string,offer:result.data.offer_id as string,secret,token};
}
const cookie=(id:string,secret:string)=>`__Secure-waaiio-bank-${id}=${secret}`;
const request=(id:string,suffix:string,body?:unknown,credential?:string)=>new NextRequest(`https://fixture.example.test/api/web-shop/order/${id}${suffix}`,{method:body===undefined?'GET':'POST',headers:{...(credential?{cookie:credential}:{}),'Content-Type':'application/json'},...(body===undefined?{}:{body:JSON.stringify(body)})});
const params=(id:string)=>({params:Promise.resolve({id})});
const stock=async(id:string)=>Number((await one('SELECT stock_quantity FROM products WHERE id=$1',[id])).stock_quantity);

describe('managed Bank customer HTTP routes through real PG17',()=>{
 beforeAll(async()=>{db=new Client({connectionString:url});await db.connect();expect(Number((await one('SHOW server_version_num')).server_version_num)).toBeGreaterThanOrEqual(170000);expect(Number((await one('SHOW server_version_num')).server_version_num)).toBeLessThan(180000);
  await q('ALTER TABLE auth.users ADD COLUMN IF NOT EXISTS email_confirmed_at timestamptz');await q('ALTER TABLE auth.users ADD COLUMN IF NOT EXISTS phone text');await q('ALTER TABLE auth.users ADD COLUMN IF NOT EXISTS phone_confirmed_at timestamptz');
  await q("INSERT INTO platform_settings(key,value) VALUES('minimum_bank_transfer','{\"NG\":1}'::jsonb) ON CONFLICT(key) DO UPDATE SET value=EXCLUDED.value");await q('UPDATE private.web_bank_admission_647 SET enabled=true');
  await q('INSERT INTO platform_config_versions(config_snapshot,effective_from) VALUES($1,clock_timestamp())',[JSON.stringify({fee_policy_enabled:true,pricing_tiers:{growth:{feePercentage:2.5,feeFlat:0},business:{feePercentage:2,feeFlat:0},free:{feePercentage:3,feeFlat:0}},category_fee_rates:{ordering:{feePercentage:2.5}}})]);
  await q('ALTER TABLE storage.objects ADD COLUMN IF NOT EXISTS version text');
  await q('ALTER TABLE storage.objects ADD COLUMN IF NOT EXISTS metadata jsonb');
  m.client={rpc,from:dbFrom,storage:{from:()=>({
    createSignedUploadUrl:async()=>({data:{token:'fixture-signed-token'},error:null}),
    createSignedUrl:m.sign,
    info:async(path:string)=>{const row=await one("SELECT id,version,metadata FROM storage.objects WHERE bucket_id='web-bank-proof' AND name=$1",[path]);return row?{data:{id:row.id,version:row.version,size:row.metadata.size,contentType:row.metadata.mimetype},error:null}:{data:null,error:{statusCode:'404'}};},
    download:async(path:string)=>({data:storageFiles.has(path)?new Blob([new Uint8Array(storageFiles.get(path)!)]):null,error:null}),
  })}};
 });
 beforeEach(()=>{vi.stubEnv('WAAIIO_WEB_BANK_ENABLED','true');m.send.mockReset().mockResolvedValue(true);m.sign.mockReset().mockResolvedValue({data:{signedUrl:'https://storage.fixture/proof'},error:null});});
 afterEach(()=>{vi.unstubAllEnvs();vi.unstubAllGlobals();});afterAll(async()=>{await db?.end();});
 it('bare managed UUID cannot read order, receipt, reorder or cancel even when app admission is off',async()=>{
  const b=await placed();vi.stubEnv('WAAIIO_WEB_BANK_ENABLED','false');
  for(const fn of [orderView,receipt,reorder]) expect((await fn(request(b.order,''),params(b.order))).status).toBe(404);
  expect((await cancel(request(b.order,'/cancel',{revision:1,noFundsSent:true}),params(b.order))).status).toBe(404);
  expect(await stock(b.product)).toBe(8);
 });
 it('a receipt cookie from another order or an altered receipt cannot switch or cancel this order',async()=>{
  const b=await placed(),foreign=await placed();
  for(const invalid of [cookie(foreign.order,foreign.secret),cookie(b.order,foreign.secret)]){
   expect((await decision(request(b.order,'/tender',{action:'switch_to_card',revision:1,noFundsSent:true},invalid),params(b.order))).status).toBe(404);
   expect((await cancel(request(b.order,'/cancel',{revision:1,noFundsSent:true},invalid),params(b.order))).status).toBe(404);
  }
  expect(await stock(b.product)).toBe(8);expect(await stock(foreign.product)).toBe(8);
 });
 it('purpose-bound recovery is neutral for wrong phone and rotates prior receipt with actual fresh OTP',async()=>{
  const b=await placed();vi.stubEnv('WAAIIO_WEB_BANK_ENABLED','false');
  const wrong=await recovery(request(b.order,'/recovery',{action:'send',phone:'+2348000000000'}),params(b.order));expect(wrong.status).toBe(200);expect((await wrong.json()).expiresIn).toBe(300);expect(m.send).not.toHaveBeenCalled();
  const sent=await recovery(request(b.order,'/recovery',{action:'send',phone:b.phone}),params(b.order));const {tokenId}=await sent.json();expect(sent.status).toBe(200);expect(m.send).toHaveBeenCalledTimes(1);
  const code=m.send.mock.calls[0][2];const wrongCode=code==='111111'?'222222':'111111';
  expect((await recovery(request(b.order,'/recovery',{action:'check',phone:b.phone,tokenId,code:wrongCode}),params(b.order))).status).toBe(400);
  const verified=await recovery(request(b.order,'/recovery',{action:'check',phone:b.phone,tokenId,code}),params(b.order));expect(verified.status).toBe(200);
  expect(await verified.json()).toEqual({verified:true});const header=verified.headers.get('set-cookie')!;expect(header).toMatch(/HttpOnly/i);expect(header).toMatch(/Secure/i);expect(header).toMatch(/SameSite=lax/i);expect(header).toMatch(/Path=\/api\/web-shop\//);
  expect((await cancel(request(b.order,'/cancel',{revision:1,noFundsSent:true},cookie(b.order,b.secret)),params(b.order))).status).toBe(404);
  expect((await cancel(request(b.order,'/cancel',{revision:1,noFundsSent:true},header.split(';')[0]),params(b.order))).status).toBe(200);expect(await stock(b.product)).toBe(10);
 });
 it('explicit no-funds switch is required, exact old revision is refused after successful switch',async()=>{
  const b=await placed(),c=cookie(b.order,b.secret);
  expect((await decision(request(b.order,'/tender',{action:'switch_to_card',revision:1},c),params(b.order))).status).toBe(409);
  expect((await decision(request(b.order,'/tender',{action:'switch_to_card',revision:1,noFundsSent:true},c),params(b.order))).status).toBe(200);
  expect((await one('SELECT method,revision FROM web_order_tenders WHERE order_id=$1',[b.order]))).toEqual({method:'card',revision:2});
  expect((await decision(request(b.order,'/tender',{action:'switch_to_bank',revision:1},c),params(b.order))).status).toBe(409);expect(await stock(b.product)).toBe(8);
 });
 it('typed proof acceptance and exact replay use real receipt scope; protected payment cannot switch or cancel',async()=>{
  const b=await placed(),c=cookie(b.order,b.secret), body={action:'accept',revision:1,offerId:b.offer,requestId:randomUUID(),reference:'BANK-FIXTURE'};
  const first=await proof(request(b.order,'/proof',body,c),params(b.order));expect(first.status).toBe(200);const accepted=await first.json();expect(accepted.accepted).toBe(true);
  const repeat=await proof(request(b.order,'/proof',body,c),params(b.order));expect(await repeat.json()).toEqual(accepted);
  expect((await proof(request(b.order,'/proof',{...body,reference:'different'},c),params(b.order))).status).toBe(409);
  expect((await decision(request(b.order,'/tender',{action:'switch_to_card',revision:1,noFundsSent:true},c),params(b.order))).status).toBe(409);
  expect((await cancel(request(b.order,'/cancel',{revision:1,noFundsSent:true},c),params(b.order))).status).toBe(409);expect(await stock(b.product)).toBe(8);
 });
 it('real M650 scoped upload grant and M644 immutable accepted image evidence through HTTP with storage transport mocked',async()=>{
  const b=await placed(),credential=cookie(b.order,b.secret),image=await sharp({create:{width:2,height:2,channels:3,background:'white'}}).png().toBuffer();
  const admitted=await proof(request(b.order,'/proof',{action:'upload',revision:1,offerId:b.offer,requestId:randomUUID(),mime:'image/png',bytes:image.length},credential),params(b.order));
  expect(admitted.status).toBe(200);const grant=await admitted.json();expect(grant.token).toBe('fixture-signed-token');
  const maint=await one('SELECT provider_grant_until FROM private.web_bank_upload_maintenance_650 WHERE upload_id=$1',[grant.uploadId]);
  expect(new Date(maint.provider_grant_until).getTime()).toBeGreaterThan(Date.now()+2*60*60*1000);
  // Emulate a successful authenticated Storage upload in the real disposable object table.
  // The real M650 trigger must authorize this exact, timely, nonaccepted path.
  const oid=randomUUID();await db.query('SET ROLE service_role');
  try{await q("INSERT INTO storage.objects(id,bucket_id,name,metadata,version) VALUES($1,'web-bank-proof',$2,$3,'provider-v1')",[oid,grant.path,JSON.stringify({size:image.length,mimetype:'image/png'})]);}finally{await db.query('RESET ROLE');}
  storageFiles.set(grant.path,image);
  const body={action:'accept',revision:1,offerId:b.offer,requestId:randomUUID(),uploadId:grant.uploadId,leaseId:randomUUID()};
  const accepted=await proof(request(b.order,'/proof',body,credential),params(b.order));expect(accepted.status).toBe(200);const result=await accepted.json();
  const evidence=await one('SELECT object_id,object_version,content_digest FROM private.web_bank_proofs_644 WHERE id=$1',[result.proofId]);
  expect(evidence).toEqual({object_id:oid,object_version:'provider-v1',content_digest:createHash('sha256').update(image).digest('hex')});
  expect(await (await proof(request(b.order,'/proof',body,credential),params(b.order))).json()).toEqual(result);
  await db.query('SET ROLE service_role');try{await expect(q('DELETE FROM storage.objects WHERE id=$1',[oid])).rejects.toThrow('web_bank_proof_storage_immutable');}finally{await db.query('RESET ROLE');}
  const transfer=(await one('SELECT transfer_id FROM web_order_bank_offers WHERE id=$1',[b.offer])).transfer_id;
  const merchantRequest=()=>new NextRequest(`https://fixture.example.test/api/dashboard/pending-transfers/${transfer}/managed-proof?business_id=${b.biz}`);
  m.owner=b.owner;const valid=await merchantProof(merchantRequest(),params(transfer));expect(valid.status).toBe(200);expect(await valid.json()).toEqual({url:'https://storage.fixture/proof'});
  const newOwner=randomUUID();await q('INSERT INTO auth.users(id,email) VALUES($1,$2)',[newOwner,newOwner+'@example.test']);
  m.sign.mockImplementationOnce(async()=>{await q('UPDATE businesses SET owner_id=$2 WHERE id=$1',[b.biz,newOwner]);return {data:{signedUrl:'https://storage.fixture/proof'},error:null};});
  const revoked=await merchantProof(merchantRequest(),params(transfer));expect(revoked.status).toBe(404);expect(await revoked.json()).not.toHaveProperty('url');
  const audits=await one('SELECT count(*)::integer AS count FROM private.web_bank_proof_views_644 WHERE proof_id=$1 AND owner_id=$2',[result.proofId,b.owner]);expect(audits.count).toBe(3);
 });
 it('real M651 binds the read credential revision and dispatches one connected Paystack attempt with provider transport mocked',async()=>{
  const b=await placed('card'),credentialId=randomUUID(),account='connect-fixture',scope=cookie(b.order,b.secret),requestId=randomUUID();
  await q("INSERT INTO business_payment_credentials(id,business_id,gateway,connect_account_id,is_active,connection_type,verified_at) VALUES($1,$2,'paystack',$3,true,'connect',now())",[credentialId,b.biz,account]);
  const snapshot=await one('SELECT web_bank_revision_651 FROM business_payment_credentials WHERE id=$1',[credentialId]);
  expect(snapshot.web_bank_revision_651).toBeTruthy();
  vi.stubEnv('PAYSTACK_SECRET_KEY','sk_test_fixture');vi.stubEnv('WAAIIO_BANK_VERIFIED_PROVIDER_ACCOUNTS',JSON.stringify({paystack:{[credentialId]:{id:'456',live:false}}}));
  const url='https://checkout.paystack.com/fixture';
  const fakeFetch=vi.fn(async(input:string,options:RequestInit)=>{
    const headers=options.headers as Record<string,string>;expect(headers['X-Connect-Account']).toBe(account);
    if(input==='https://api.paystack.co/customer?perPage=1')return Response.json({status:true,data:[{integration:456,domain:'test'}]});
    expect(input).toBe('https://api.paystack.co/transaction/initialize');const body=JSON.parse(String(options.body));
    expect(body).toMatchObject({reference:`WB-${b.order}-${requestId}`,amount:20000,currency:'NGN'});
    return Response.json({status:true,data:{reference:body.reference,authorization_url:url,access_code:'fixture'}});
  });vi.stubGlobal('fetch',fakeFetch);
  const result=await decision(request(b.order,'/tender',{action:'pay_card',revision:1,requestId},scope),params(b.order));
  expect(result.status).toBe(200);expect(await result.json()).toEqual({paymentUrl:url});expect(fakeFetch).toHaveBeenCalledTimes(2);
  const attempt=await one('SELECT id,state,payment_id,intent_reference FROM web_order_card_attempts WHERE order_id=$1',[b.order]);
  expect(attempt).toMatchObject({state:'dispatched',intent_reference:`WB-${b.order}-${requestId}`});
  const context=await rpc('svc_web_bank_card_context_651',{p_business:b.biz,p_order:b.order,p_attempt:attempt.id,p_payment:attempt.payment_id});
  expect(context.error).toBeNull();expect(context.data).toMatchObject({credential_revision:snapshot.web_bank_revision_651,payment_origin:'connect',account_identity:account,provider_reference:attempt.intent_reference});
  const payment=await one('SELECT status,provider_init_state,gateway_reference FROM payments WHERE id=$1',[attempt.payment_id]);
  expect(payment).toEqual({status:'pending',provider_init_state:'provider_confirmed',gateway_reference:attempt.intent_reference});
  const replay=await decision(request(b.order,'/tender',{action:'pay_card',revision:1,requestId},scope),params(b.order));
  expect(replay.status).toBe(200);expect(await replay.json()).toEqual({paymentUrl:url});expect(fakeFetch).toHaveBeenCalledTimes(2);
 });
 it('rotated BYO credential recovers a real dispatched historical attempt only on its original authenticated account',async()=>{
  const b=await placed('card'),old=randomUUID(),replacement=randomUUID(),requestId=randomUUID(),intent=`WB-${b.order}-${requestId}`;
   const originalKey='sk_test_old_fixture',replacementKey='sk_test_rotated_fixture';
  const connectCredential=async(id:string,key:string,split:string)=>q("INSERT INTO business_payment_credentials(id,business_id,gateway,secret_key,platform_subaccount_code,is_active,connection_type,verified_at) VALUES($1,$2,'paystack',$3,$4,true,'connect',now())",[id,b.biz,key,split]);
  await connectCredential(old,originalKey,'ACCT_platform');vi.stubEnv('WAAIIO_BANK_VERIFIED_PROVIDER_ACCOUNTS',JSON.stringify({paystack:{[old]:{id:'456',live:false},[replacement]:{id:'456',live:false}}}));
  const launchFetch=vi.fn(async(input:string,options:RequestInit)=>{
    expect((options.headers as Record<string,string>).Authorization).toBe(`Bearer ${originalKey}`);
    if(input==='https://api.paystack.co/customer?perPage=1')return Response.json({status:true,data:[{integration:456,domain:'test'}]});
    expect(input).toBe('https://api.paystack.co/transaction/initialize');expect(JSON.parse(String(options.body))).toMatchObject({reference:intent,subaccount:'ACCT_platform'});throw new Error('fixture timeout');
  });vi.stubGlobal('fetch',launchFetch);
  const launched=await decision(request(b.order,'/tender',{action:'pay_card',revision:1,requestId},cookie(b.order,b.secret)),params(b.order));expect(launched.status).toBe(409);expect(launchFetch).toHaveBeenCalledTimes(2);
  const attempt=await one('SELECT id,business_id,order_id,payment_id,gateway,intent_reference,state FROM web_order_card_attempts WHERE order_id=$1',[b.order]);expect(attempt.state).toBe('dispatched');
  const ctxScope={p_business:b.biz,p_order:b.order,p_attempt:attempt.id,p_payment:attempt.payment_id};
  const frozen=(await rpc('svc_web_bank_card_context_651',ctxScope)).data;expect(frozen).toMatchObject({locator_id:old,payment_origin:'byo',account_identity:'paystack:456:test',byo_platform_subaccount:'ACCT_platform',provider_reference:null});
  await q('UPDATE business_payment_credentials SET is_active=false WHERE id=$1',[old]);await connectCredential(replacement,replacementKey,'ACCT_new_platform');
  vi.stubEnv('WAAIIO_WEB_BANK_ENABLED','false');
  const oldStillValid=vi.fn(async(input:string,options:RequestInit)=>{
    expect(options.method).toBe('GET');expect((options.headers as Record<string,string>).Authorization).toBe(`Bearer ${originalKey}`);
    if(input==='https://api.paystack.co/customer?perPage=1')return Response.json({status:true,data:[{integration:456,domain:'test'}]});
    expect(input).toBe(`https://api.paystack.co/transaction/verify/${intent}`);
    return Response.json({status:true,data:{reference:intent,amount:20000,currency:'NGN',domain:'test',integration:456,status:'pending'}});
  });vi.stubGlobal('fetch',oldStillValid);
  expect((await verifyManagedCard(m.client as SupabaseClient,attempt)).status).toBe('retryable_error');expect(oldStillValid).toHaveBeenCalledTimes(2);
  const readFetch=vi.fn(async(input:string,options:RequestInit)=>{
    expect(options.method).toBe('GET');const authorization=(options.headers as Record<string,string>).Authorization;
    if(authorization===`Bearer ${originalKey}`){expect(input).toBe('https://api.paystack.co/customer?perPage=1');return Response.json({error:'fixture key rejected'},{status:401});}
    expect(authorization).toBe(`Bearer ${replacementKey}`);
    if(input==='https://api.paystack.co/customer?perPage=1')return Response.json({status:true,data:[{integration:456,domain:'test'}]});
    expect(input).toBe(`https://api.paystack.co/transaction/verify/${intent}`);
    return Response.json({status:true,data:{reference:intent,amount:20000,currency:'NGN',domain:'test',integration:456,status:'failed'}});
  });vi.stubGlobal('fetch',readFetch);
  expect((await verifyManagedCard(m.client as SupabaseClient,attempt)).status).toBe('not_paid');expect(readFetch).toHaveBeenCalledTimes(3);
  const recovered=(await rpc('svc_web_bank_card_context_651',ctxScope)).data;
  expect(recovered).toMatchObject({locator_id:old,credential_revision:frozen.credential_revision,account_identity:frozen.account_identity,byo_platform_subaccount:frozen.byo_platform_subaccount,provider_reference:intent,state:'terminal'});
  expect(await one('SELECT count(*)::integer AS count FROM payments WHERE order_id=$1',[b.order])).toEqual({count:1});
 });
 it('a cross-origin browser request cannot mutate a receipt even with the right cookie',async()=>{
  const b=await placed();const r=new NextRequest(`https://fixture.example.test/api/web-shop/order/${b.order}/cancel`,{method:'POST',headers:{Origin:'https://other.example.test',cookie:cookie(b.order,b.secret),'Content-Type':'application/json'},body:JSON.stringify({revision:1,noFundsSent:true})});
  expect((await cancel(r,params(b.order))).status).toBe(404);expect(await stock(b.product)).toBe(8);
 });
 it('legacy cron bearer cannot use the managed customer cancellation route; admission-off customer can close unproved historical hold',async()=>{
  const b=await placed(),c=cookie(b.order,b.secret);vi.stubEnv('WAAIIO_WEB_BANK_ENABLED','false');vi.stubEnv('CRON_SECRET','fixture-cron');
  const cron=new NextRequest(`https://fixture.example.test/api/web-shop/order/${b.order}/cancel`,{method:'POST',headers:{Authorization:'Bearer fixture-cron',cookie:c}});
  expect((await cancel(cron,params(b.order))).status).toBe(404);expect(await stock(b.product)).toBe(8);
  expect((await decision(request(b.order,'/tender',{action:'switch_to_card',revision:1,noFundsSent:true},c),params(b.order))).status).toBe(409);
  expect((await cancel(request(b.order,'/cancel',{revision:1,noFundsSent:true},c),params(b.order))).status).toBe(200);expect(await stock(b.product)).toBe(10);
 });
});
