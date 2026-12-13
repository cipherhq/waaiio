import {useEffect,useState} from 'react';
import {adminApiFetch} from '@/lib/adminApi';
type Row={candidate_id:string;kind:'product'|'service';name:string;price:number|string|null;price_text?:string;currency:string;
 description:string;category:string;source_image_url:string|null;price_confirmed:boolean;method?:string;source_price?:number|null;source_price_raw?:string;source_currency?:string};
type Outcome={candidate_id:string;entity_id:string;kind:string};
type Consent={merchant_name:string;merchant_contact:string;permission_at:string;evidence_reference:string;source_rights_confirmed:boolean};
type Payload={source_url:string;rows:Row[];consent:Consent};
type Snapshot={request_id:string;input:Payload&{review?:{rows:Row[];errors:Array<{candidate_id:string;reason:string}>}};rows:Row[]};
type ImportState={snapshot:Snapshot|null;outcomes:Outcome[];errors?:Array<{candidate_id:string;reason:string}>;abandoned?:boolean};
function unfinished(states:ImportState[],exclude?:string) {
 return states.find(state=>state.snapshot&&state.snapshot.request_id!==exclude&&!state.abandoned&&
  (state.snapshot.input.review?.rows||state.snapshot.rows).some(row=>!state.outcomes.some(done=>done.candidate_id===row.candidate_id)));
}
const inputClass='mt-1 w-full rounded-lg border border-gray-300 px-3 py-2';
export default function OnboardingCatalog({onboardingId,customer,onClose}:{onboardingId:string;customer:string;onClose:()=>void}) {
 const [reviewSource,setReviewSource]=useState(''),[readOnly,setReadOnly]=useState(false);
 const [source,setSource]=useState(''),[rows,setRows]=useState<Row[]>([]);
 const [currency,setCurrency]=useState(''),[capabilities,setCapabilities]=useState<string[]>([]);
 const [merchant,setMerchant]=useState(''),[contact,setContact]=useState(''),[permissionAt,setPermissionAt]=useState(''),
  [evidence,setEvidence]=useState(''),[rights,setRights]=useState(false);
 const [busy,setBusy]=useState(false),[ready,setReady]=useState(false),[message,setMessage]=useState('');
 const [errors,setErrors]=useState<Record<string,string>>({}),[history,setHistory]=useState<ImportState[]>([]);
 const [pending,setPending]=useState<{id:string;payload?:Payload}|null>(null);
 const storageKey='onboarding-catalog:'+onboardingId;
 async function call(body:Record<string,unknown>) {
  const response=await adminApiFetch('/api/admin/onboarding/'+onboardingId+'/catalog',body);
  const result=await response.json();if(!response.ok)throw new Error(result.error||'The catalogue request failed.');
  return result;
 }
 useEffect(()=>{
  let current=true;
  const saved=sessionStorage.getItem(storageKey);if(saved)setPending({id:saved});
  void call({action:'status'}).then(result=>{
   if(!current)return;setCurrency(result.currency);setCapabilities(result.capabilities||[]);
   const states:ImportState[]=(result.imports||[]).filter((item:ImportState)=>item.snapshot);
   setHistory(states);setReadOnly(!!result.read_only);setReady(!result.read_only);
   if(result.read_only){setPending(null);sessionStorage.removeItem(storageKey);setMessage('Catalogue history is read-only. Further imports are unavailable for this onboarding.');}
   else{
    const id=saved||unfinished(states)?.snapshot?.request_id;
    if(id){sessionStorage.setItem(storageKey,id);setPending({id});setMessage('Check the previous import status before continuing.');}
   }
  }).catch(error=>{if(current)setMessage(error.message);});
  return()=>{current=false;};
 // The keyed parent remounts this component when the selected invitation changes.
 // eslint-disable-next-line react-hooks/exhaustive-deps
 },[onboardingId]);
 function edit(id:string,patch:Partial<Row>){setRows(current=>current.map(row=>row.candidate_id===id?{...row,...patch}:row));}
 async function extract(){
  setBusy(true);setMessage('');setErrors({});setRows([]);setReviewSource('');
  try{const result=await call({action:'extract',source_url:source});setSource(result.source_url);setReviewSource(result.source_url);setRows(result.candidates.map((row:Row)=>({...row,price_text:row.source_price_raw||(row.price==null?'':String(row.price)),source_price:row.price,source_currency:row.currency})));
   setMessage(['Review and confirm each price before importing.',...(result.warnings||[])].join(' '));}
  catch(error){setMessage(error instanceof Error?error.message:'No items were imported.');}finally{setBusy(false);}
 }
 function finish(result:{outcomes:Outcome[];errors?:Array<{candidate_id:string;reason:string}>;uncertain?:boolean;abandoned?:boolean}) {
  const completed=new Set(result.outcomes.map(item=>item.candidate_id));
  setRows(current=>current.filter(row=>!completed.has(row.candidate_id)));
  setErrors(Object.fromEntries((result.errors||[]).map(error=>[error.candidate_id,error.reason])));
  if(result.uncertain)setMessage('We could not confirm the result. Check this import’s status before retrying.');
  else{
   const next=unfinished(history,pending?.id);
   if(next?.snapshot){sessionStorage.setItem(storageKey,next.snapshot.request_id);setPending({id:next.snapshot.request_id});setMessage('Check the previous import status before continuing.');return;}
   sessionStorage.removeItem(storageKey);setPending(null);
   setMessage(result.abandoned&&!result.errors?.length?'This import was stopped. Confirmed items were preserved. Review only the remaining items.':result.errors?.length?'Some items could not be imported. Review the errors before retrying.':result.outcomes.length+' items imported. The owner reviews, edits or deletes them at activation.');}
 }
 async function submit(){
  if(!rows.length||readOnly||source!==reviewSource)return;setBusy(true);setMessage('');
  try{
   const current=await call({action:'status'});const states:ImportState[]=current.imports||[];
   const previous=unfinished(states);
   if(previous?.snapshot){setHistory(states);sessionStorage.setItem(storageKey,previous.snapshot.request_id);setPending({id:previous.snapshot.request_id});
    setMessage('Check the previous import status before continuing.');return;}
   if(current.read_only){setReadOnly(true);setReady(false);throw new Error('Further imports are unavailable for this onboarding.');}
   const payload:Payload={source_url:source,rows,consent:{merchant_name:merchant,merchant_contact:contact,
    permission_at:new Date(permissionAt).toISOString(),evidence_reference:evidence,source_rights_confirmed:rights}};
   const id=crypto.randomUUID();sessionStorage.setItem(storageKey,id);setPending({id,payload});
   finish(await call({action:'import',request_id:id,...payload}));
  }catch(error){setMessage(error instanceof Error?error.message:'Check import status before retrying.');}
  finally{setBusy(false);}
 }
 async function check(id:string){
  setBusy(true);setMessage('');
  try{
   const result=await call({action:'status',request_id:id});
   if(result.read_only||readOnly||['active','cancelled'].includes(result.status)){
    if(result.snapshot){
     const original=originalReview(result.snapshot);restoreErrors(result as ImportState);
     setSource(original.source_url);setReviewSource(original.source_url);setRows(original.rows);
     setMerchant(original.consent.merchant_name);setContact(original.consent.merchant_contact);
     const when=new Date(original.consent.permission_at);
     setPermissionAt(new Date(when.getTime()-when.getTimezoneOffset()*60_000).toISOString().slice(0,16));
     setEvidence(original.consent.evidence_reference);setRights(original.consent.source_rights_confirmed);
    }
    setReadOnly(true);setReady(false);sessionStorage.removeItem(storageKey);setPending(null);
    setMessage((result.outcomes?.length||0)+' items confirmed. This onboarding is '+result.status+'; further imports are unavailable.');
   }else if(!result.found){
    setMessage('No prepared import was found. Resume the same request or stop it before correcting items.');
   }else if(result.abandoned){
    applyAbandoned(result as ImportState);
   }else{
    const state=result as ImportState;const original=originalReview(state.snapshot!);
    const done=new Set(state.outcomes.map(item=>item.candidate_id));
    restoreErrors(state);setSource(original.source_url);setReviewSource(original.source_url);setRows(original.rows.filter(row=>!done.has(row.candidate_id)));
    setMerchant(original.consent.merchant_name);setContact(original.consent.merchant_contact);
    setEvidence(original.consent.evidence_reference);setRights(original.consent.source_rights_confirmed);
    setPending({id,payload:original});
    if(original.rows.length>0&&done.size===original.rows.length){sessionStorage.removeItem(storageKey);setPending(null);setMessage(done.size+' items already imported.');}
    else setMessage(done.size+' items confirmed. Resume the original import or stop it before correcting the remaining items.');
   }
  }catch(error){setMessage(error instanceof Error?error.message:'Status could not be confirmed.');}
  finally{setBusy(false);}
 }
 function originalReview(snapshot:Snapshot):Payload {
  const original=snapshot.input;
  return {...original,rows:original.review?.rows||original.rows};
 }
 function restoreErrors(state:ImportState) {
  const done=new Set(state.outcomes.map(row=>row.candidate_id));
  setErrors(Object.fromEntries((state.errors||state.snapshot?.input.review?.errors||[]).filter(error=>!done.has(error.candidate_id)).map(error=>[error.candidate_id,error.reason])));
 }
 function applyAbandoned(state:ImportState) {
  restoreErrors(state);
  const original=state.snapshot?originalReview(state.snapshot):pending?.payload;
  const done=new Set(state.outcomes.map(item=>item.candidate_id));
  if(original){
   setSource(original.source_url);setReviewSource(original.source_url);setRows(original.rows.filter(row=>!done.has(row.candidate_id)));
   setMerchant(original.consent.merchant_name);setContact(original.consent.merchant_contact);
   const when=new Date(original.consent.permission_at);
   setPermissionAt(new Date(when.getTime()-when.getTimezoneOffset()*60_000).toISOString().slice(0,16));
   setEvidence(original.consent.evidence_reference);setRights(original.consent.source_rights_confirmed);
  }
  const next=unfinished(history,state.snapshot?.request_id||pending?.id);
  setHistory(current=>current.map(item=>item.snapshot?.request_id===(state.snapshot?.request_id||pending?.id)?{...item,...state}:item));
  if(next?.snapshot){sessionStorage.setItem(storageKey,next.snapshot.request_id);setPending({id:next.snapshot.request_id});}
  else{sessionStorage.removeItem(storageKey);setPending(null);}
  setMessage(next?'Check the previous import status before continuing.':'This import was stopped. Confirmed items were preserved. Review only the remaining items.');
 }
 async function stop(){
  if(!pending)return;setBusy(true);
  try{const state=await call({action:'abandon',request_id:pending.id});applyAbandoned(state);}
  catch(error){setMessage(error instanceof Error?error.message:'Check import status before correcting items.');}
  finally{setBusy(false);}
 }
 async function resume(){
  if(!pending?.payload)return;setBusy(true);
  try{finish(await call({action:'import',request_id:pending.id,...pending.payload}));}
  catch(error){setMessage(error instanceof Error?error.message:'Check import status before retrying.');}
  finally{setBusy(false);}
 }
 const locked=busy||!!pending||!ready||readOnly;
 const shown=(value:unknown)=>typeof value==='string'||typeof value==='number'?String(value):'unknown';
 return <section aria-label={'Catalogue import for '+customer} className="space-y-5 rounded-xl border border-gray-200 bg-white p-5">
  <div className="flex items-start justify-between gap-3"><div><h2 className="text-lg font-semibold">{readOnly ? 'Catalogue import history' : 'Import catalogue from website'}</h2>
   <p className="text-sm text-gray-600">{customer}. The preload is provisional. The owner activates the account and reviews, edits or deletes the catalogue.</p></div>
   <button type="button" onClick={onClose} disabled={busy} className="underline">Close</button></div>
  {message&&<p role="status" className="rounded-lg bg-blue-50 p-3 text-sm text-blue-900">{message}</p>}
  {pending&&<div className="flex flex-wrap gap-3"><button disabled={busy} onClick={()=>void check(pending.id)} className="font-semibold underline">Check import status</button>
   <button disabled={busy||readOnly} onClick={()=>void stop()} className="font-semibold underline">Correct remaining items</button>
   {pending.payload&&<button disabled={busy||readOnly} onClick={()=>void resume()} className="font-semibold underline">Resume original import</button>}</div>}
  {!readOnly&&<form onSubmit={event=>{event.preventDefault();void extract();}} className="flex flex-wrap items-end gap-3">
   <label className="min-w-64 flex-1 text-sm">Merchant website or booking link<input type="url" required maxLength={2048} disabled={locked}
    value={source} onChange={event=>{setSource(event.target.value);setRows([]);setReviewSource('');setErrors({});setRights(false);}} className={inputClass}/></label>
   <button disabled={locked} className="rounded-lg bg-brand px-4 py-2 font-semibold text-white">Extract for review</button></form>}
  {!!history.length&&<details><summary className="cursor-pointer text-sm underline">Previous imports</summary><ul className="space-y-2 pt-2">
   {history.map(item=><li key={item.snapshot!.request_id} className="text-sm"><button disabled={busy||!!pending} onClick={()=>void check(item.snapshot!.request_id)} className="underline">
    Check import: {item.outcomes.length}/{(item.snapshot!.input.review?.rows||item.snapshot!.rows).length} items confirmed</button></li>)}</ul></details>}
  {!!rows.length&&<form onSubmit={event=>{event.preventDefault();void submit();}} className="space-y-5">
   <div><h3 className="font-semibold">Review items</h3><p className="text-xs text-gray-500">Review from {reviewSource}</p><p className="text-sm text-gray-600">Business currency: {currency||'unavailable in historical view'}. Correct unknown or mismatched prices; no conversion or rounding is applied.</p></div>
   {rows.map((row,index)=><fieldset disabled={locked} key={row.candidate_id} className="space-y-3 rounded-lg border border-gray-200 p-4">
    <legend className="px-1 font-semibold">Item {index+1}</legend>
    {errors[row.candidate_id]&&<p role="alert" className="text-sm text-red-700">{errors[row.candidate_id]}</p>}
    <div className="grid gap-3 md:grid-cols-3">
     <label className="text-sm">Name<input required maxLength={200} className={inputClass} value={typeof row.name==='string'?row.name:''} onChange={event=>edit(row.candidate_id,{name:event.target.value})}/></label>
     <label className="text-sm">Type<select required className={inputClass} value={typeof row.kind==='string'?row.kind:''} onChange={event=>edit(row.candidate_id,{kind:event.target.value as Row['kind']})}>
      <option value="">Choose type</option><option value="product">Product</option><option value="service">Service — inactive until configured</option></select></label>
     <label className="text-sm">Price<input type="number" required min={0} max={2147483647} step={1} className={inputClass} value={typeof row.price_text==='string'?row.price_text:row.price_text!==undefined?'':row.price==null?'':shown(row.price)}
      onChange={event=>edit(row.candidate_id,{price_text:event.target.value,price_confirmed:false})}/></label>
    </div>
    <p className="text-xs text-gray-600">{row.source_currency!==undefined?'Source currency':'Reviewed currency'}: {shown(row.source_currency??row.currency)||'unknown'} · {row.source_price!==undefined&&<>Source price: {shown(row.source_price_raw??row.source_price)} · </>}{row.method==='ai'?'AI suggestion — verify against the source':'Website data — verify against the source'}</p>
    <label className="flex items-center gap-2 text-sm"><input type="checkbox" required checked={row.price_confirmed} onChange={event=>edit(row.candidate_id,{price_confirmed:event.target.checked,currency:event.target.checked?currency:row.currency})}/>I confirm this price in {currency}</label>
    {((row.kind==='product'&&!capabilities.includes('ordering'))||(row.kind==='service'&&!capabilities.includes('scheduling')))&&
     <p className="text-sm text-amber-800">The business has no {row.kind==='product'?'Ordering':'Scheduling'} capability selected. Review its setup so the owner can find this catalogue.</p>}
    {row.kind==='service'&&<p className="text-sm text-amber-800">Set duration and availability before activating this imported service.</p>}
    <label className="block text-sm">Description<textarea maxLength={4000} className={inputClass} value={typeof row.description==='string'?row.description:''} onChange={event=>edit(row.candidate_id,{description:event.target.value})}/></label>
    <label className="block text-sm">Category<input maxLength={100} className={inputClass} value={typeof row.category==='string'?row.category:''} onChange={event=>edit(row.candidate_id,{category:event.target.value})}/></label>
    <label className="block text-sm">Source image URL (optional)<input type="url" maxLength={2048} className={inputClass} value={typeof row.source_image_url==='string'?row.source_image_url:''} onChange={event=>edit(row.candidate_id,{source_image_url:event.target.value||null})}/></label>
    <div className="flex gap-4"><button type="button" className="text-sm underline" onClick={()=>edit(row.candidate_id,{source_image_url:null})}>Remove image</button>
     <button type="button" className="text-sm text-red-700 underline" onClick={()=>setRows(current=>current.filter(item=>item.candidate_id!==row.candidate_id))}>Remove item</button></div>
   </fieldset>)}
   <fieldset disabled={locked} className="space-y-3 rounded-lg bg-gray-50 p-4"><legend className="font-semibold">Merchant permission</legend>
    <div className="grid gap-3 md:grid-cols-2">
     <label className="text-sm">Merchant who gave permission<input required maxLength={200} className={inputClass} value={merchant} onChange={event=>setMerchant(event.target.value)}/></label>
     <label className="text-sm">Merchant contact<input required maxLength={200} className={inputClass} value={contact} onChange={event=>setContact(event.target.value)}/></label>
     <label className="text-sm">When permission was given<input type="datetime-local" required className={inputClass} value={permissionAt} onChange={event=>setPermissionAt(event.target.value)}/></label>
     <label className="text-sm">Evidence link to the merchant’s setup request<input required maxLength={2048} className={inputClass} value={evidence} onChange={event=>setEvidence(event.target.value)}/></label>
    </div><label className="flex items-start gap-2 text-sm"><input type="checkbox" required checked={rights} onChange={event=>setRights(event.target.checked)}/>
     I confirm this is the merchant’s own site and permission and site terms allow this import</label>
    <p className="text-xs text-gray-600">The permission and original reviewed items are recorded permanently before any catalogue or image write.</p></fieldset>
   {!readOnly&&<button disabled={locked} className="rounded-lg bg-brand px-4 py-2 font-semibold text-white">Record permission and import reviewed items</button>}
  </form>}
 </section>;
}
