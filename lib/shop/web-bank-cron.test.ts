import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { SupabaseClient } from '@supabase/supabase-js';
const f=vi.hoisted(()=>({redis: {set:vi.fn(),get:vi.fn(),eval:vi.fn()},cancel:vi.fn(),attempt:vi.fn(),verify:vi.fn(),reconcile:vi.fn()}));
vi.mock('@/lib/rate-limit',()=>({getSharedRedis:()=>f.redis}));
vi.mock('@/app/api/web-shop/order/[id]/cancel/route',()=>({POST:f.cancel}));
vi.mock('@/lib/shop/web-bank-card',()=>({managedAttempt:f.attempt,verifyManagedCard:f.verify}));
vi.mock('@/lib/payments/reconcile',()=>({reconcilePayment:f.reconcile}));
import { runWebBankMaintenance } from '@/lib/shop/web-bank-cron';
const order='11111111-1111-4111-8111-111111111111',biz='22222222-2222-4222-8222-222222222222',upload='33333333-3333-4333-8333-333333333333',obj='44444444-4444-4444-8444-444444444444';
const dt='2026-12-18T10:00:00.123456+00:00';
const legacy={order_id:order,business_id:biz,deadline:dt,action:'legacy_check',attempt_id:null,payment_id:null,attempt_state:null};
const safe={order_id:order,business_id:biz,revision:1,offer_id:null,deadline:dt};
function fixture(page:unknown[]=[],claims:unknown[]=[]){const calls=vi.fn(async(name:string,_args:unknown)=>({error:null,data:name.includes('cleanup_candidates')?[safe]:name.includes('bank_expiry_candidates')?[]:name.includes('_expire_')?{cancelled:true}:name.includes('expiry_reconciliation_candidates')?page:name.includes('notification_claim')?[]:name.includes('proof_cleanup_claim')?claims:name.includes('proof_cleanup_complete')?true:null}));const info=vi.fn(),remove=vi.fn();const sb={rpc:calls,from:()=>({select:()=>({limit:async()=>({error:null,data:[safe]})})}),storage:{from:()=>({info,remove})}} as unknown as SupabaseClient;return {sb,calls,info,remove};}
beforeEach(()=>{vi.stubEnv('NEXT_PUBLIC_SUPABASE_URL','https://fixture.example.test');vi.stubEnv('CRON_SECRET','fixture');f.redis.set.mockReset().mockResolvedValue('OK');f.redis.get.mockReset().mockResolvedValue(null);f.redis.eval.mockReset().mockResolvedValue(1);f.cancel.mockReset().mockResolvedValue(new Response('{}'));});
afterEach(()=>vi.unstubAllEnvs());
describe('managed expiry cursor and cleanup boundary',()=>{
 it('safe expiry independent of legacy provider check, persists full timestamp and UUID cursor across ticks',async()=>{
  const a=fixture([legacy]);expect(await runWebBankMaintenance(a.sb)).toMatchObject({expired:1,reconciliation:{examined:1}});
  expect(f.cancel).toHaveBeenCalledOnce();expect(f.cancel.mock.calls[0][0].headers.get('authorization')).toBe('Bearer fixture');
  expect(f.redis.eval.mock.calls[0][2][1]).toBe(JSON.stringify({deadline:dt,order}));
  f.redis.get.mockResolvedValue({deadline:dt,order});const b=fixture([]);await runWebBankMaintenance(b.sb);
  expect(b.calls.mock.calls.find(c=>c[0].includes('expiry_reconciliation_candidates'))?.[1]).toEqual({p_limit:20,p_after_deadline:dt,p_after_order:order});
  expect(f.redis.eval.mock.calls.at(-2)?.[2][1]).toBe('');
 });
 it('deletes only exact claimed immutable orphan identity and confirms provider absence before completing',async()=>{
  const claim={upload_id:upload,path:'exact/path',object_id:obj,version:'v1',lease_until:new Date(Date.now()+60000).toISOString()};const a=fixture([],[claim]);
  a.info.mockResolvedValueOnce({data:{id:obj,version:'wrong'},error:null});await runWebBankMaintenance(a.sb);expect(a.remove).not.toHaveBeenCalled();expect(a.calls.mock.calls.some(c=>c[0].includes('cleanup_complete'))).toBe(false);
  a.info.mockResolvedValueOnce({data:{id:obj,version:'v1'},error:null}).mockResolvedValueOnce({data:null,error:{statusCode:'404'}});a.remove.mockResolvedValue({error:null,data:[]});await runWebBankMaintenance(a.sb);
  expect(a.remove).toHaveBeenCalledWith(['exact/path']);expect(a.calls.mock.calls.find(c=>c[0].includes('cleanup_complete'))?.[1]).toMatchObject({p_upload:upload,p_object:obj,p_version:'v1',p_provider_absent:true});
 });
});
