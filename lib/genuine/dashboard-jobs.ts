import type { SupabaseClient } from '@supabase/supabase-js';
import * as Sentry from '@sentry/nextjs';
import { sendEmail } from '@/lib/email/client';
import { wrap } from '@/lib/email/templates';
import { isMerchantNotificationsEnabled } from '@/lib/merchant-notifications/types';
import { isUuid, verifyRolloutEnabled, verifyRpc } from './service';

interface RetentionRun {day:string;state:'running'|'complete'|'failed';reports_cleared:number;ages_expired:number}
interface DigestJob {job_id:string;business_id:string;local_day:string;lease_token:string;lease_until:string;flag_count:number}
interface DigestRow {event_id:string;flagged_at:string;product_name:string;masked_code:string;distinct_checkers:number;first_checked_at:string;reports:number}
interface DigestDispatch {job_id:string;business_id:string;owner_id:string;email:string;local_day:string}
const escape=(value:string)=>value.replace(/[&<>"']/g,c=>({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[c]!));
const same=(job:DigestJob,dispatch:DigestDispatch)=>job.job_id===dispatch.job_id&&job.business_id===dispatch.business_id&&job.local_day===dispatch.local_day&&isUuid(dispatch.owner_id);
const digestLimit=100;

/** The database fixes each day's cutoff and records failures for next-day retry. */
export async function runVerifyRetention(service:SupabaseClient):Promise<'running'|'complete'|'retry_pending'> {
  try{
    const run=await verifyRpc<RetentionRun|null>(service,'retention_step',{p_limit:1000},655);
    if(!run||!['running','complete','failed'].includes(run.state))throw new Error('Verify retention unavailable');
    if(run.state==='failed'){
      Sentry.captureMessage('Waaiio Verify retention run failed',{level:'error',fingerprint:['verify-retention',run.day],tags:{cron:'genuine-retention'}});
      return 'retry_pending';
    }
    return run.state;
  }catch{
    Sentry.captureMessage('Waaiio Verify retention authority unavailable',{level:'error',fingerprint:['verify-retention-authority'],tags:{cron:'genuine-retention'}});
    return 'retry_pending';
  }
}

function digestCopy(name:string,timezone:string,rows:DigestRow[],total:number){
  const subject=`Flagged codes for ${name.replace(/[\r\n]/g,' ')} today: ${total}`;
  let dateFormat:Intl.DateTimeFormat;try{dateFormat=new Intl.DateTimeFormat('en-GB',{timeZone:timezone,day:'numeric',month:'short',year:'numeric'});}catch{dateFormat=new Intl.DateTimeFormat('en-GB',{timeZone:'UTC',day:'numeric',month:'short',year:'numeric'});}
  const table=rows.map(row=>`<tr><td>${escape(row.product_name)}</td><td>${escape(row.masked_code)}</td><td>${row.distinct_checkers}</td><td>${escape(dateFormat.format(new Date(row.first_checked_at)))}</td><td>${row.reports}</td></tr>`).join('');
  const summary=total>rows.length?`<p>Showing ${rows.length} of ${total} flag events. Open Waaiio to see all flagged codes.</p>`:'';
  return {subject,html:wrap(`<h1>${escape(subject)}</h1><table><thead><tr><th>Product line</th><th>Code</th><th>Phones</th><th>First check</th><th>Reports</th></tr></thead><tbody>${table}</tbody></table>${summary}<p><a href="https://www.waaiio.com/dashboard/genuine-check">Open flagged codes</a></p>`)};
}

/** A claimed lease merely allows reading a masked summary. Exactly one positive
 * dispatch CAS is required immediately before the external email attempt. */
export async function runVerifyDigest(service:SupabaseClient,deadline:number):Promise<'disabled'|'idle'|'sent'|'retry_pending'>{
  if(!verifyRolloutEnabled()||!isMerchantNotificationsEnabled()||!process.env.RESEND_API_KEY)return 'disabled';
  try{
    const job=await verifyRpc<DigestJob|null>(service,'digest_claim',{},655);if(!job)return 'idle';
    if(!isUuid(job.job_id)||!isUuid(job.business_id)||!isUuid(job.lease_token)||!Number.isSafeInteger(job.flag_count)||job.flag_count<1||Date.now()>=deadline)return 'retry_pending';
    const {data:business,error}=await service.from('businesses').select('name,timezone').eq('id',job.business_id).maybeSingle();
    if(error||!business||typeof business.name!=='string'||!business.name)return 'retry_pending';
    const rows=await verifyRpc<DigestRow[]|null>(service,'digest_rows',{p_job_id:job.job_id,p_lease:job.lease_token,p_after_at:null,p_after_id:null,p_limit:digestLimit},655);
    if(!rows||rows.length!==Math.min(job.flag_count,digestLimit)||rows.some(row=>!isUuid(row.event_id)||!/^••••[A-Za-z0-9]{4}$/.test(row.masked_code)||!Number.isSafeInteger(row.distinct_checkers)||!Number.isSafeInteger(row.reports)||!Number.isFinite(Date.parse(row.first_checked_at))))return 'retry_pending';
    const copy=digestCopy(business.name,business.timezone||'UTC',rows,job.flag_count);
    if(!verifyRolloutEnabled()||!isMerchantNotificationsEnabled()||Date.now()>=deadline)return 'retry_pending';
    const dispatch=await verifyRpc<DigestDispatch|null>(service,'digest_dispatch',{p_job_id:job.job_id,p_lease:job.lease_token},655);
    if(!dispatch||!same(job,dispatch)||typeof dispatch.email!=='string'||!dispatch.email)return 'retry_pending';
    // Delivery is now fenced, even when provider acknowledgement is ambiguous.
    const sent=await sendEmail({...copy,to:dispatch.email,noRetry:true,idempotencyKey:`verify-digest-${job.job_id}`});
    if(!sent.success||!('id' in sent)||typeof sent.id!=='string'||!sent.id)return 'retry_pending';
    const finish={p_job_id:job.job_id,p_lease:job.lease_token,p_outcome:'sent',p_receipt:sent.id};
    const recorded=await verifyRpc<boolean>(service,'digest_finish',finish,655).catch(()=>false);
    if(!recorded){const retried=await verifyRpc<boolean>(service,'digest_finish',finish,655).catch(()=>false);if(!retried)return 'retry_pending';}
    return 'sent';
  }catch{return 'retry_pending';}
}
