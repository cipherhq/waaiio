import type { SupabaseClient } from '@supabase/supabase-js';
import * as Sentry from '@sentry/nextjs';
import { sendEmail } from '@/lib/email/client';
import { wrap } from '@/lib/email/templates';
import { isMerchantNotificationsEnabled } from '@/lib/merchant-notifications/types';
import { ADMIN_ALERT_ADDRESS } from '@/lib/payments/refund-approval-notify';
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

interface CeilingJob {job_id:string;event_id:string;business_id:string;audience:'owner'|'admin';hour_start:string;alert_at:string;not_found_count:number;lease_token:string;lease_until:string}
interface CeilingDispatch {job_id:string;event_id:string;business_id:string;audience:'owner'|'admin';owner_id:string|null;email:string|null;hour_start:string;alert_at:string;not_found_count:number;idempotency_key:string}

export async function runVerifyCeilingCleanup(service:SupabaseClient):Promise<'complete'|'retry_pending'>{
  try{const count=await verifyRpc<number|null>(service,'ceiling_cleanup',{p_limit:1000},656);return typeof count==='number'&&count>=0?'complete':'retry_pending';}catch{return 'retry_pending';}
}

function ceilingCopy(name:string,timezone:string,job:CeilingJob){
  let time: Intl.DateTimeFormat;
  const options: Intl.DateTimeFormatOptions = {year:'numeric',month:'2-digit',day:'2-digit',hour:'2-digit',minute:'2-digit',second:'2-digit',hourCycle:'h23'};
  try {
    time = new Intl.DateTimeFormat('en-GB', {...options,timeZone:timezone});
  } catch {
    timezone = 'UTC';
    time = new Intl.DateTimeFormat('en-GB', {...options,timeZone:timezone});
  }
  const local = (value: Date) => {
    const parts = Object.fromEntries(time.formatToParts(value).map(part=>[part.type,part.value]));
    return `${parts.year}-${parts.month}-${parts.day} ${parts.hour}:${parts.minute}:${parts.second} (${timezone})`;
  };
  const at=local(new Date(job.alert_at)),next=local(new Date(Date.parse(job.hour_start)+3600000));
  const subject=`Unknown-code checks for ${name.replace(/[\r\n]/g,' ')} reached the hourly limit at ${at}`;
  const href=job.audience==='admin'?'https://admin.waaiio.com':'https://www.waaiio.com/dashboard/genuine-check';
  return {subject,html:wrap(`<h1>${escape(subject)}</h1><p>Further unknown codes get a short reply until ${escape(next)}.</p><p><a href="${href}">Open Waaiio Verify</a></p>`)};
}

/** One dashboard occurrence has at most one leased and dispatched email per
 * audience/hour. Ambiguous email outcomes leave the durable marker fenced. */
export async function runVerifyCeilingAlerts(service:SupabaseClient,deadline:number):Promise<'disabled'|'idle'|'sent'|'retry_pending'>{
  if(!verifyRolloutEnabled()||!isMerchantNotificationsEnabled()||!process.env.RESEND_API_KEY)return 'disabled';
  let sentAny=false;
  try{
    for(let n=0;n<20&&Date.now()<deadline;n++){
      if(!verifyRolloutEnabled()||!isMerchantNotificationsEnabled())return sentAny?'sent':'disabled';
      const job=await verifyRpc<CeilingJob|null>(service,'ceiling_claim',{p_notifications_enabled:true},656);if(!job)return sentAny?'sent':'idle';
      if(!isUuid(job.job_id)||!isUuid(job.event_id)||!isUuid(job.business_id)||!isUuid(job.lease_token)||!['owner','admin'].includes(job.audience)||!Number.isFinite(Date.parse(job.hour_start))||!Number.isFinite(Date.parse(job.alert_at)))return 'retry_pending';
      const {data:business,error}=await service.from('businesses').select('name,timezone').eq('id',job.business_id).maybeSingle();
      if(error||!business||typeof business.name!=='string'||!business.name||Date.now()>=deadline||!verifyRolloutEnabled()||!isMerchantNotificationsEnabled())return 'retry_pending';
      const copy=ceilingCopy(business.name,business.timezone||'UTC',job);
      const dispatch=await verifyRpc<CeilingDispatch|null>(service,'ceiling_dispatch',{p_job_id:job.job_id,p_lease:job.lease_token,p_notifications_enabled:true},656);
      if(!dispatch||dispatch.job_id!==job.job_id||dispatch.event_id!==job.event_id||dispatch.business_id!==job.business_id||dispatch.audience!==job.audience||dispatch.hour_start!==job.hour_start||typeof dispatch.idempotency_key!=='string'||!dispatch.idempotency_key)return 'retry_pending';
      const to=job.audience==='admin'?ADMIN_ALERT_ADDRESS:dispatch.email;
      if(typeof to!=='string'||!to||(job.audience==='owner'&&!isUuid(dispatch.owner_id)))return 'retry_pending';
      const sent=await sendEmail({...copy,to,noRetry:true,idempotencyKey:dispatch.idempotency_key});
      if(!sent.success||!('id' in sent)||typeof sent.id!=='string'||!sent.id)return 'retry_pending';
      const finish={p_job_id:job.job_id,p_lease:job.lease_token,p_outcome:'sent',p_receipt:sent.id};
      const recorded=await verifyRpc<boolean>(service,'ceiling_finish',finish,656).catch(()=>false);
      if(!recorded&&!await verifyRpc<boolean>(service,'ceiling_finish',finish,656).catch(()=>false))return 'retry_pending';
      sentAny=true;
    }
    return sentAny?'sent':'retry_pending';
  }catch{return 'retry_pending';}
}
