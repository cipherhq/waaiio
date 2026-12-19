'use client';

import { useCallback, useEffect, useRef, useState } from 'react';
import type { ProductLine, VerifyAccess } from '@/lib/genuine/types';
import type { VerifyDashboardCounts, VerifyFlagRow, VerifyReportContact, VerifyReportRow } from '@/lib/genuine/dashboard-types';

const card='rounded-xl border border-gray-200 bg-white p-5 dark:border-gray-700 dark:bg-gray-800';
const control='rounded-lg border border-gray-300 px-3 py-2 text-sm font-medium hover:bg-gray-50 disabled:opacity-50 dark:border-gray-600 dark:hover:bg-gray-700';
const fmt=(n:number)=>n.toLocaleString();
const when=(value:string|null)=>value?new Date(value).toLocaleString():'—';
const pageSize=100;
async function dashboardRequest<T>(businessId:string,op:string,params:Record<string,unknown>={},mutation=false):Promise<T>{
  const query=new URLSearchParams({businessId,op});
  if(!mutation)for(const [k,v] of Object.entries(params))if(v!=null)query.set(k,String(v));
  const response=await fetch('/api/genuine-check/dashboard'+(mutation?'':'?'+query.toString()),{method:mutation?'POST':'GET',cache:'no-store',...(mutation?{headers:{'Content-Type':'application/json'},body:JSON.stringify({businessId,op,...params})}:{})});
  const data=await response.json();if(!response.ok)throw new Error(data.error||'Verify dashboard unavailable');return data.data as T;
}

function Metric({label,value}:{label:string;value:number}){return <div className="rounded-lg border border-gray-200 p-3 dark:border-gray-700"><dt className="text-sm text-gray-600 dark:text-gray-300">{label}</dt><dd className="mt-1 text-xl font-semibold tabular-nums">{fmt(value)}</dd></div>;}

export function VerifyDashboard({businessId,access,lines,onBack}:{businessId:string;access:VerifyAccess;lines:ProductLine[];onBack:()=>void}){
  const [lineId,setLineId]=useState(lines[0]?.id??'');
  const [counts,setCounts]=useState<VerifyDashboardCounts|null>(null);
  const [flags,setFlags]=useState<VerifyFlagRow[]>([]);
  const [reports,setReports]=useState<VerifyReportRow[]>([]);
  const [contact,setContact]=useState<VerifyReportContact|null>(null);
  const [loading,setLoading]=useState(true);
  const [busy,setBusy]=useState(false);
  const [error,setError]=useState('');
  const [moreFlags,setMoreFlags]=useState(false);
  const [moreReports,setMoreReports]=useState(false);
  const sequence=useRef(0);
  const revealSequence=useRef(0);
  const canReveal=access.active_contract&&counts?.permissions.can_reveal_contact===true;

  const refresh=useCallback(async()=>{
    const generation=++sequence.current;setLoading(true);setError('');setCounts(null);setFlags([]);setReports([]);setContact(null);revealSequence.current++;
    try{
      const [nextCounts,nextFlags,nextReports]=await Promise.all([dashboardRequest<VerifyDashboardCounts>(businessId,'counts',{lineId:lineId||null}),dashboardRequest<VerifyFlagRow[]>(businessId,'flags'),dashboardRequest<VerifyReportRow[]>(businessId,'reports')]);
      if(sequence.current!==generation)return;
      setCounts(nextCounts);setFlags(nextFlags);setReports(nextReports);setMoreFlags(nextFlags.length===pageSize);setMoreReports(nextReports.length===pageSize);
    }catch{if(sequence.current===generation)setError('Verify dashboard could not be loaded.');}
    finally{if(sequence.current===generation)setLoading(false);}
  },[businessId,lineId]);
  const invalidate = useCallback(() => { sequence.current++; revealSequence.current++; }, []);
  useEffect(()=>{void refresh();return invalidate;},[refresh,invalidate,access.active_contract,access.can_generate,access.can_manage_existing]);
  useEffect(()=>{if(!canReveal){revealSequence.current++;setContact(null);}},[canReveal]);
  useEffect(()=>{if(lineId&&!lines.some(line=>line.id===lineId))setLineId(lines[0]?.id??'');},[lineId,lines]);

  async function action(work:()=>Promise<unknown>,reload=true){
    setBusy(true);setError('');try{await work();if(reload)await refresh();}catch{setError('This Verify action could not be completed. Refresh and try again.');}finally{setBusy(false);}
  }
  async function reveal(report:VerifyReportRow){
    if(!canReveal||!report.contact_available)return;
    const generation=++revealSequence.current;setContact(null);setError('');setBusy(true);
    try{const revealed=await dashboardRequest<VerifyReportContact>(businessId,'contact',{reportId:report.id},true);if(revealSequence.current===generation&&revealed.report_id===report.id)setContact(revealed);}
    catch{if(revealSequence.current===generation)setError('Contact details are no longer available.');}finally{setBusy(false);}
  }
  async function loadMoreFlags(){const last=flags.at(-1);if(!last)return;const generation=sequence.current;await action(async()=>{const next=await dashboardRequest<VerifyFlagRow[]>(businessId,'flags',{afterAt:last.flagged_at,afterId:last.id});if(sequence.current===generation){setFlags(old=>[...old,...next]);setMoreFlags(next.length===pageSize);}},false);}
  async function loadMoreReports(){const last=reports.at(-1);if(!last)return;const generation=sequence.current;await action(async()=>{const next=await dashboardRequest<VerifyReportRow[]>(businessId,'reports',{afterAt:last.created_at,afterId:last.id});if(sequence.current===generation){setReports(old=>[...old,...next]);setMoreReports(next.length===pageSize);}},false);}
  const download=(kind:'checks'|'reports'|'flags')=>'/api/genuine-check/dashboard?'+new URLSearchParams({businessId,op:'download',kind}).toString();

  return <div className="space-y-5">
    <header className="flex flex-wrap items-center justify-between gap-3"><div><h1 className="text-2xl font-bold">Waaiio Verify</h1><p className="text-sm text-gray-600 dark:text-gray-300">Check activity, flagged items and customer reports.</p></div><button className={control} onClick={onBack}>Product inventory</button></header>
    {!access.active_contract&&<p role="status" className="rounded-lg border border-amber-400 p-3 text-sm">Historical activity is available. Personal contact and precise report locations require an active Verify contract.</p>}
    {error&&<p role="alert" className="rounded-lg border border-red-300 p-3 text-sm text-red-700 dark:text-red-300">{error}</p>}
    <section className={card+' space-y-3'}>
      <div className="flex flex-wrap items-center justify-between gap-2"><h2 className="text-lg font-semibold">Check activity</h2><button className={control} onClick={()=>void refresh()} disabled={loading||busy}>Refresh</button></div>
      {loading&&<p role="status">Loading Verify activity…</p>}
      {counts&&<><dl className="grid gap-3 sm:grid-cols-3"><Metric label="Billable checks" value={counts.business.billable_checks}/><Metric label="Unknown codes" value={counts.business.not_found_checks}/><Metric label="Unknown-code reports" value={counts.business.not_found_reports}/></dl>
        <label className="block text-sm font-medium">Product line <select className={control+' ml-2 max-w-full'} value={lineId} onChange={e=>setLineId(e.target.value)}><option value="">Select a product line</option>{lines.map(line=><option key={line.id} value={line.id}>{line.product_name}</option>)}</select></label>
        {counts.line&&<dl className="grid gap-3 sm:grid-cols-2 lg:grid-cols-4"><Metric label="Codes loaded" value={counts.line.codes_loaded}/><Metric label="Checks" value={counts.line.checks}/><Metric label="Distinct checkers" value={counts.line.distinct_checkers}/><Metric label="Genuine first checks" value={counts.line.genuine_first_checks}/><Metric label="Warnings" value={counts.line.warnings}/><Metric label="Reports" value={counts.line.reports}/><Metric label="Currently flagged" value={counts.line.flagged_codes}/><Metric label="Flag events" value={counts.line.flag_events}/></dl>}
      </>}
    </section>
    {counts?.permissions.can_export_data&&<section className={card+' flex flex-wrap items-center gap-3'}><h2 className="mr-auto text-lg font-semibold">Export activity</h2><a className={control} href={download('checks')} download>Checks CSV</a><a className={control} href={download('reports')} download>Reports CSV</a><a className={control} href={download('flags')} download>Flags CSV</a></section>}
    <section className={card+' space-y-3'}><h2 className="text-lg font-semibold">Flagged codes</h2>
      {!loading&&!flags.length&&<p className="text-sm">No flagged codes.</p>}
      <ul className="divide-y divide-gray-200 dark:divide-gray-700">{flags.map(flag=><li key={flag.id} className="space-y-2 py-3"><div className="flex flex-wrap justify-between gap-2"><div className="font-semibold">{flag.product_name} · <span className="font-mono">{flag.masked_code}</span></div><span className="text-sm capitalize">{flag.status==='void'?'Void':flag.review_state}</span></div><p className="text-sm text-gray-600 dark:text-gray-300">{fmt(flag.distinct_checkers)} distinct checkers · {fmt(flag.reports)} reports · First checked {when(flag.first_checked_at)}</p><p className="text-sm">Flagged {when(flag.flagged_at)}{flag.reviewed_at&&' · Reviewed '+when(flag.reviewed_at)}</p>
        {access.can_manage_existing&&flag.status==='active'&&<div className="flex flex-wrap gap-2">{counts?.permissions.can_flag_action&&<><button className={control} disabled={busy} onClick={()=>void action(()=>dashboardRequest(businessId,'flag_action',{itemId:flag.id,expected:flag.state_changed_at,action:'mark_reviewed'},true))}>Mark reviewed</button><button className={control} disabled={busy} onClick={()=>void action(()=>dashboardRequest(businessId,'flag_action',{itemId:flag.id,expected:flag.state_changed_at,action:'dismiss'},true))}>Dismiss flag</button></>}
          <button className={control+' text-red-700 dark:text-red-300'} disabled={busy} onClick={()=>{if(window.confirm('Void this code? Future checks will identify it as invalid.'))void action(()=>dashboardRequest(businessId,'void_flag',{lineId:flag.product_line_id,batchId:flag.batch_id,itemId:flag.id},true));}}>Void code</button></div>}
      </li>)}</ul>{moreFlags&&<button className={control} disabled={busy} onClick={()=>void loadMoreFlags()}>Load more flags</button>}
    </section>
    <section className={card+' space-y-3'}><h2 className="text-lg font-semibold">Customer reports</h2>
      {!loading&&!reports.length&&<p className="text-sm">No customer reports.</p>}
      <ul className="divide-y divide-gray-200 dark:divide-gray-700">{reports.map(report=><li className="space-y-2 py-3" key={report.id}>
        <div className="flex flex-wrap justify-between gap-2"><span className="font-semibold">{report.product_name||'Unknown code'} {report.masked_code&&<>· <span className="font-mono">{report.masked_code}</span></>}</span><span className="text-sm">{when(report.created_at)}</span></div>
        <p className="text-sm">Reporter {report.masked_phone||'Details unavailable'}</p>
        {access.active_contract&&report.shop_text&&<p className="text-sm">Shop or area: {report.shop_text}</p>}
        {access.active_contract&&report.location_lat!==null&&report.location_lng!==null&&<p className="text-sm">Shop location: {report.location_lat}, {report.location_lng}</p>}
        {canReveal&&report.contact_available&&<button className={control} disabled={busy} onClick={()=>contact?.report_id===report.id?setContact(null):void reveal(report)}>{contact?.report_id===report.id?'Hide contact':'Reveal contact'}</button>}
        {canReveal&&contact?.report_id===report.id&&<p role="status" className="rounded-lg bg-gray-50 p-2 font-mono text-sm dark:bg-gray-900">{contact.phone}{contact.name&&' · '+contact.name}</p>}
      </li>)}</ul>{moreReports&&<button className={control} disabled={busy} onClick={()=>void loadMoreReports()}>Load more reports</button>}
    </section>
  </div>;
}
