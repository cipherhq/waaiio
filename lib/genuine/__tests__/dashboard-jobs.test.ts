import { afterEach,beforeEach,describe,expect,it,vi } from 'vitest';
import type { SupabaseClient } from '@supabase/supabase-js';
const h=vi.hoisted(()=>({email:vi.fn(),capture:vi.fn()}));
vi.mock('@/lib/email/client',()=>({sendEmail:h.email}));
vi.mock('@sentry/nextjs',()=>({captureMessage:h.capture}));
import { runVerifyDigest,runVerifyRetention,runVerifyCeilingAlerts,runVerifyCeilingCleanup } from '@/lib/genuine/dashboard-jobs';
const job={job_id:'10000000-0000-4000-8000-000000000001',business_id:'10000000-0000-4000-8000-000000000002',lease_token:'10000000-0000-4000-8000-000000000003',local_day:'2026-12-18',lease_until:'2026-12-18T08:15:00Z',flag_count:1};
const row={event_id:'10000000-0000-4000-8000-000000000004',flagged_at:'2026-12-17T20:00:00Z',product_name:'<Coffee>',masked_code:'••••N2WF',distinct_checkers:3,first_checked_at:'2026-12-17T00:00:00Z',reports:1};
const dispatch={job_id:job.job_id,business_id:job.business_id,local_day:job.local_day,owner_id:'10000000-0000-4000-8000-000000000005',email:'owner@example.test'};
function fixture(values:Record<string,unknown>={}){
 const rpc=vi.fn(async(name:string)=>({data:Object.hasOwn(values,name)?values[name]:({'svc_genuine_digest_claim_655':job,'svc_genuine_digest_rows_655':[row],'svc_genuine_digest_dispatch_655':dispatch,'svc_genuine_digest_finish_655':true} as Record<string,unknown>)[name]??null,error:null}));
 const service={rpc,from:()=>({select:()=>({eq:()=>({maybeSingle:async()=>({data:{name:'Test & Biz',timezone:'Africa/Lagos'},error:null})})})})} as unknown as SupabaseClient;
 return {service,rpc};
}
beforeEach(()=>{vi.stubEnv('WAAIIO_VERIFY_ENABLED','true');vi.stubEnv('WAAIIO_VERIFY_MAINTENANCE_ENABLED','true');vi.stubEnv('MERCHANT_NOTIFICATIONS_ENABLED','true');vi.stubEnv('RESEND_API_KEY','test-only');h.email.mockReset().mockResolvedValue({success:true,id:'receipt'});h.capture.mockReset();});
afterEach(()=>vi.unstubAllEnvs());
describe('Verify retention and daily owner digest',()=>{
 it('skips all merchant notification work while feature or notifications are off',async()=>{const {service,rpc}=fixture();vi.stubEnv('MERCHANT_NOTIFICATIONS_ENABLED','false');expect(await runVerifyDigest(service,Date.now()+10000)).toBe('disabled');expect(rpc).not.toHaveBeenCalled();expect(h.email).not.toHaveBeenCalled();});
 it('requires the exact dispatch authorization, uses only masked content and records the actual receipt',async()=>{const {service,rpc}=fixture();expect(await runVerifyDigest(service,Date.now()+10000)).toBe('sent');expect(h.email).toHaveBeenCalledTimes(1);const email=h.email.mock.calls[0][0];expect(email).toMatchObject({to:'owner@example.test',subject:'Flagged codes for Test & Biz today: 1',noRetry:true,idempotencyKey:`verify-digest-${job.job_id}`});expect(email.html).toContain('&lt;Coffee&gt;');expect(email.html).toContain('••••N2WF');expect(rpc).toHaveBeenCalledWith('svc_genuine_digest_finish_655',{p_job_id:job.job_id,p_lease:job.lease_token,p_outcome:'sent',p_receipt:'receipt'});});
 it('does not send after denied dispatch, changed scope, or unreadable masked rows',async()=>{for(const values of [{'svc_genuine_digest_dispatch_655':null},{'svc_genuine_digest_dispatch_655':{...dispatch,business_id:job.lease_token}},{'svc_genuine_digest_rows_655':[{...row,masked_code:'RAW-CODE'}]}]){const {service}=fixture(values);expect(await runVerifyDigest(service,Date.now()+10000)).toBe('retry_pending');}expect(h.email).not.toHaveBeenCalled();});
 it('does not repeat uncertain provider sends or mark a receipt without provider evidence',async()=>{const {service,rpc}=fixture();h.email.mockResolvedValueOnce({success:false});expect(await runVerifyDigest(service,Date.now()+10000)).toBe('retry_pending');expect(h.email).toHaveBeenCalledTimes(1);expect(rpc).not.toHaveBeenCalledWith('svc_genuine_digest_finish_655',expect.anything());});
 it('retention remains available while Verify is off, reports failed-run status to monitoring without raw rows',async()=>{vi.stubEnv('WAAIIO_VERIFY_ENABLED','false');const {service,rpc}=fixture({'svc_genuine_retention_step_655':{day:'2026-12-18',state:'failed',reports_cleared:0,ages_expired:0,error_code:'42501'}});expect(await runVerifyRetention(service)).toBe('retry_pending');expect(rpc).toHaveBeenCalledWith('svc_genuine_retention_step_655',{p_limit:1000});expect(h.capture).toHaveBeenCalledWith('Waaiio Verify retention run failed',expect.objectContaining({fingerprint:['verify-retention','2026-12-18']}));});
 it('ceiling alerts use the known admin inbox, exact audience lease and provider receipt fence',async()=>{
  const ceilingJob={...job,event_id:row.event_id,audience:'admin',hour_start:'2026-12-18T10:00:00Z',alert_at:'2026-12-18T10:05:00Z',not_found_count:2000};
  const ceilingDispatch={...ceilingJob,owner_id:null,email:'injected@example.test',idempotency_key:'ceiling-exact'};
  const {service,rpc}=fixture({'svc_genuine_ceiling_claim_656':ceilingJob,'svc_genuine_ceiling_dispatch_656':ceilingDispatch,'svc_genuine_ceiling_finish_656':true});
  rpc.mockImplementationOnce(async()=>({data:ceilingJob,error:null})).mockImplementationOnce(async()=>({data:ceilingDispatch,error:null})).mockImplementationOnce(async()=>({data:true,error:null})).mockImplementationOnce(async()=>({data:null,error:null}));
  expect(await runVerifyCeilingAlerts(service,Date.now()+10000)).toBe('sent');expect(h.email).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({to:'hello@waaiio.com',noRetry:true,idempotencyKey:'ceiling-exact'}));
  expect(h.email.mock.calls[0][0].subject).toBe('Unknown-code checks for Test & Biz reached the hourly limit at 2026-12-18 11:05:00 (Africa/Lagos)');
  expect(h.email.mock.calls[0][0].html).toContain('Further unknown codes get a short reply until 2026-12-18 12:00:00 (Africa/Lagos).');
  expect(rpc).toHaveBeenCalledWith('svc_genuine_ceiling_claim_656',{p_notifications_enabled:true});expect(rpc).toHaveBeenCalledWith('svc_genuine_ceiling_dispatch_656',{p_job_id:job.job_id,p_lease:job.lease_token,p_notifications_enabled:true});expect(rpc).toHaveBeenCalledWith('svc_genuine_ceiling_finish_656',{p_job_id:job.job_id,p_lease:job.lease_token,p_outcome:'sent',p_receipt:'receipt'});
 });
 it('ceiling notification gate and refused dispatch prevent any email, cleanup continues OFF',async()=>{
  const ceilingJob={...job,event_id:row.event_id,audience:'owner',hour_start:'2026-12-18T10:00:00Z',alert_at:'2026-12-18T10:05:00Z',not_found_count:2000};
  const {service,rpc}=fixture({'svc_genuine_ceiling_claim_656':ceilingJob,'svc_genuine_ceiling_dispatch_656':null,'svc_genuine_ceiling_cleanup_656':2});
  expect(await runVerifyCeilingAlerts(service,Date.now()+10000)).toBe('retry_pending');expect(h.email).not.toHaveBeenCalled();vi.stubEnv('WAAIIO_VERIFY_ENABLED','false');expect(await runVerifyCeilingAlerts(service,Date.now()+10000)).toBe('disabled');expect(await runVerifyCeilingCleanup(service)).toBe('complete');expect(rpc).toHaveBeenCalledWith('svc_genuine_ceiling_cleanup_656',{p_limit:1000});
 });
});
