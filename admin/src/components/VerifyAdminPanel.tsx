import { useEffect, useRef, useState } from 'react';
import { useStepUp } from '@/hooks/useStepUp';
import { StepUpDialog } from '@/components/StepUpDialog';
import { adminApiFetch, adminApiGet } from '@/lib/adminApi';
interface VerifyAdminMonth { business_id:string; month:string; billable_checks:number; not_found_checks:number; not_found_ceiling:number }
export function VerifyAdminPanel({businessId}:{businessId:string}){
  const stepUp=useStepUp();
  const authorized=useRef<((id:string)=>Promise<void>)|null>(null);
  const current=useRef(true);
  useEffect(()=>{current.current=true;return()=>{current.current=false;authorized.current=null;};},[]);
  const [open,setOpen]=useState(false);const [month,setMonth]=useState(()=>new Date().toISOString().slice(0,7));
  const [figures,setFigures]=useState<VerifyAdminMonth|null>(null);const [ceiling,setCeiling]=useState('');const [loading,setLoading]=useState(false);const [message,setMessage]=useState('');
  useEffect(()=>{if(!open)return;let current=true;setLoading(true);setFigures(null);setMessage('');void adminApiGet(`/api/admin/businesses/${businessId}/verify?month=${month}`).then(async response=>{const body=await response.json();if(!response.ok)throw new Error(body.error||'Verify data unavailable');if(current&&body.data.business_id===businessId){setFigures(body.data);setCeiling(String(body.data.not_found_ceiling));}}).catch(error=>{if(current)setMessage(error instanceof Error?error.message:'Verify data unavailable');}).finally(()=>{if(current)setLoading(false);});return()=>{current=false;};},[open,businessId,month]);
  async function save(){
    const value=Number(ceiling);if(!figures||!ceiling.trim()||!Number.isInteger(value)||value<0||value>2147483647)return;
    setLoading(true);setMessage('');
    const onAuthorized=async(stepUpId:string)=>{
      if(!current.current)return;
      const res=await adminApiFetch(`/api/admin/businesses/${businessId}/verify`,{perHour:value,stepUpId});const body=await res.json();
      if(!res.ok)throw new Error(body.error||'Unable to save');
      if(current.current){setFigures(previous=>previous?{...previous,not_found_ceiling:body.data.new_per_hour}:previous);setMessage('Hourly ceiling updated.');}
      authorized.current=null;
    };
    authorized.current=onAuthorized;
    try{await stepUp.execute({actionType:'messaging_config',targetId:businessId,params:{operation:'verify_hourly_ceiling',per_hour:value},description:'Update Verify hourly unknown-code ceiling',onAuthorized});}
    catch(e){if(current.current)setMessage(e instanceof Error?e.message:'Unable to save');authorized.current=null;stepUp.reset();}
    finally{if(current.current)setLoading(false);}
  }
  const stepPending=['preparing','awaiting-code','verifying','executing'].includes(stepUp.state.phase);
  return <section className="mt-3 border-t pt-3 text-xs"><button type="button" className="rounded border px-3 py-1" aria-expanded={open} onClick={()=>setOpen(v=>!v)}>{open?'Hide Verify activity':'View Verify activity'}</button>{open&&<div className="mt-3 space-y-2"><label className="flex gap-2 items-center">Month <input className="rounded border px-2 py-1" type="month" value={month} onChange={event=>setMonth(event.target.value)}/></label>{loading&&<p role="status">Loading…</p>}{figures&&<><dl className="grid grid-cols-2 gap-2"><div><dt>Billable checks</dt><dd className="font-semibold">{figures.billable_checks.toLocaleString()}</dd></div><div><dt>Unknown code checks</dt><dd className="font-semibold">{figures.not_found_checks.toLocaleString()}</dd></div></dl><div className="flex flex-wrap items-center gap-2"><label>Unknown checks per hour <input className="w-28 rounded border px-2 py-1" type="number" min={0} max={2147483647} value={ceiling} onChange={event=>setCeiling(event.target.value)}/></label><button type="button" className="rounded border px-3 py-1 disabled:opacity-50" disabled={loading||stepPending||!ceiling.trim()||!Number.isInteger(Number(ceiling))||Number(ceiling)===figures.not_found_ceiling} onClick={()=>void save()}>Save ceiling</button></div></>}{message&&<p role="status">{message}</p>}</div>}<StepUpDialog open={!!authorized.current&&(stepUp.state.phase==='awaiting-code'||stepUp.state.phase==='verifying')} description={stepUp.state.description} method={stepUp.state.method} error={stepUp.state.error} loading={stepUp.state.phase==='verifying'} onSubmit={async code=>{if(authorized.current)await stepUp.submitCode(code,authorized.current);}} onCancel={()=>{authorized.current=null;stepUp.reset();}} /></section>;
}
