import { NextResponse, type NextRequest } from 'next/server';
import { authenticateRequest } from '@/lib/api-auth';
import { isUuid, verifyDurableRolloutEnabled, verifyRolloutEnabled, verifyRpc } from '@/lib/genuine/service';
import type { VerifyAccess } from '@/lib/genuine/types';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';
export const maxDuration = 120;
const pageSize = 100;
const headers = { 'Cache-Control': 'private, no-store' };
const json = (body: unknown, status = 200) => NextResponse.json(body, { status, headers });
const invalid = () => json({ error: 'Invalid Verify dashboard request' }, 400);
const denied = () => json({ error: 'Verify access unavailable' }, 403);
const result = (data: unknown) => data == null || data === false ? denied() : json({ data });
const dateString = (value: unknown): value is string => typeof value === 'string' && value.length <= 64 && /^\d{4}-\d{2}-\d{2}T/.test(value) && Number.isFinite(Date.parse(value));

const fields = {
  checks: ['id','result','created_at','item_code_id','product_line_id','product_name','masked_code'],
  reports: ['id','item_code_id','product_line_id','product_name','masked_code','masked_phone','created_at','cleared_at','shop_text','location_lat','location_lng'],
  flags: ['id','product_line_id','batch_id','product_name','masked_code','distinct_checkers','first_checked_at','flagged_at','review_state','reviewed_at','dismissed_at','state_changed_at','status','reports'],
} as const;
type ExportKind = keyof typeof fields;
const exportKind = (value: unknown): value is ExportKind => typeof value === 'string' && Object.hasOwn(fields, value);
function csvCell(value: unknown): string {
  const text = value == null ? '' : String(value);
  const escaped = /^[\s\uFEFF]*[=+\-@]/.test(text) || /^[\t\r\n]/.test(text) ? "'" + text : text;
  return '"' + escaped.replaceAll('"','""') + '"';
}

async function command(request: NextRequest): Promise<Record<string, unknown>> {
  if (request.method === 'GET') return Object.fromEntries(request.nextUrl.searchParams);
  if (request.headers.get('content-type')?.split(';')[0].trim().toLowerCase() !== 'application/json' || !request.body) throw new Error('Invalid command');
  const reader=request.body.getReader(); const chunks:Uint8Array[]=[]; let length=0;
  try { while(true) { const {done,value}=await reader.read(); if(done) break; length+=value.byteLength; if(length>8192) throw new Error('Invalid command'); chunks.push(value); } }
  finally { await reader.cancel().catch(()=>{}); }
  const body: unknown=JSON.parse(Buffer.concat(chunks,length).toString('utf8'));
  if(!body || typeof body!=='object' || Array.isArray(body)) throw new Error('Invalid command');
  return body as Record<string,unknown>;
}

async function handle(request: NextRequest) {
  if (!verifyRolloutEnabled()) return json({ error: 'Verify is unavailable' }, 404);
  if (request.cookies.has('impersonate_business_id') || request.cookies.has('impersonate_admin_id')) return denied();
  try {
    const auth = await authenticateRequest(request);
    if (auth instanceof NextResponse) return auth;
    const { service, user } = auth;
    let body: Record<string,unknown>;
    try { body=await command(request); } catch { return invalid(); }
    const { businessId, lineId, batchId, itemId, reportId, afterAt, afterId, op } = body;
    if (!isUuid(businessId) || [lineId,batchId,itemId,reportId,afterId].some(id=>id!=null&&!isUuid(id)) ||
        ((afterAt == null) !== (afterId == null)) || (afterAt != null && !dateString(afterAt))) return invalid();
    if (!await verifyDurableRolloutEnabled(service)) return json({error:'Verify is unavailable'},404);
    const scope={p_business_id:businessId,p_actor:user.id};
    const access=await verifyRpc<VerifyAccess|null>(service,'access',scope);
    if(!access) return denied();
    const rpc=<T,>(name:string,args:Record<string,unknown>)=>verifyRpc<T>(service,name,args,655);
    const cursor={p_after_at:afterAt??null,p_after_id:afterId??null,p_limit:pageSize};
    if(request.method==='GET') {
      if(op==='counts') return result(await rpc('dashboard_counts',{...scope,p_line_id:lineId??null}));
      if(op==='flags'||op==='reports') return result(await rpc(`dashboard_${op}`,{...scope,...cursor}));
      if(op==='download') {
        if(!exportKind(body.kind)||afterAt!=null) return invalid();
        const kind=body.kind;
        const page=(at:string|null,id:string|null)=>rpc<Record<string,unknown>[]|null>('data_export',{...scope,p_kind:kind,p_after_at:at,p_after_id:id,p_limit:pageSize});
        const initial=await page(null,null); if(!initial) return denied();
        const encoder=new TextEncoder(); const columns=fields[kind]; let current=initial; let previous=''; let sentHeader=false;
        const stream=new ReadableStream<Uint8Array>({ async pull(controller) {
          try {
            if(request.signal.aborted){controller.close();return;}
            if(!sentHeader){ controller.enqueue(encoder.encode(columns.map(csvCell).join(',')+'\r\n')); sentHeader=true; }
            if(!current.length){controller.close();return;}
            controller.enqueue(encoder.encode(current.map(row=>columns.map(column=>csvCell(row[column])).join(',')).join('\r\n')+'\r\n'));
            if(current.length<pageSize){controller.close();return;}
            const last=current[current.length-1], time=kind==='flags'?last.flagged_at:last.created_at;
            if(!dateString(time)||!isUuid(last.id)||`${time}:${last.id}`===previous) throw new Error('Invalid export page');
            previous=`${time}:${last.id}`;
            const next=await page(time,last.id); if(!next) throw new Error('Export authorization changed'); current=next;
          } catch(error){controller.error(error);}
        } });
        return new NextResponse(stream,{headers:{...headers,'Content-Type':'text/csv; charset=utf-8','Content-Disposition':`attachment; filename="waaiio-verify-${kind}.csv"`,'X-Content-Type-Options':'nosniff'}});
      }
      return invalid();
    }
    if(op==='contact') return reportId&&access.active_contract?result(await rpc('contact',{...scope,p_report_id:reportId})):denied();
    if(op==='flag_action') {
      if(!access.active_contract||!access.can_manage_existing)return denied();
      if(!itemId||!dateString(body.expected)||!['mark_reviewed','dismiss'].includes(String(body.action)))return invalid();
      return result(await rpc('flag_action',{...scope,p_item_id:itemId,p_expected:body.expected,p_action:body.action}));
    }
    if(op==='void_flag') {
      if(!access.can_manage_existing||!lineId||!batchId||!itemId)return denied();
      // Reuse the existing exact merchant item authority; no client-side status mutation.
      return result(await verifyRpc(service,'void_item',{...scope,p_line_id:lineId,p_batch_id:batchId,p_item_id:itemId},649));
    }
    return invalid();
  } catch { return json({error:'Verify dashboard temporarily unavailable'},503); }
}
export async function GET(request: NextRequest) { return handle(request); }
export async function POST(request: NextRequest) { return handle(request); }
