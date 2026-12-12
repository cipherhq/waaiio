import { isDeepStrictEqual } from 'node:util';
import type { SupabaseClient } from '@supabase/supabase-js';
import { catalogUrl,createCatalogFetcher } from './catalog-fetch';
import { validateCatalogConsent,validateCatalogRows,fullCatalogReview,type ReviewedCatalogRow,type CatalogRowError } from './catalog-input';
import { prepareProductImage,storeProductImage } from '@/lib/products/import-image';
type PreparedRow=ReviewedCatalogRow & {entity_id:string};
export type CatalogSnapshot={business_id:string;owner_id:string;request_id:string;recorded_at:string;rows:PreparedRow[];
 input:{actor_id:string;source_url:string;storage_origin:string;consent:ReturnType<typeof validateCatalogConsent>;rows:ReviewedCatalogRow[];review:{rows:Record<string,unknown>[];errors:CatalogRowError[]}}};
export type CatalogOutcome={candidate_id:string;entity_id:string;kind:'product'|'service';committed_at:string;already_imported?:boolean};
type CatalogFence={request_id:string;abandoned_at:string;actor_id:string};
type Invite={id:string;business_id:string|null;target_user_id:string|null;status:string;
 catalog_imports:Record<string,CatalogSnapshot>;catalog_import_results:Record<string,CatalogOutcome|CatalogFence>};
export class CatalogRequestError extends Error {constructor(message:string,public status=400){super(message);}}
export async function readCatalogInvite(service:SupabaseClient,id:string) {
 const {data,error}=await service.from('admin_onboarding_invites')
  .select('id,business_id,target_user_id,status,catalog_imports,catalog_import_results').eq('id',id).maybeSingle();
 if(error) throw new CatalogRequestError('Catalogue storage is unavailable. No import was started.',503);
 if(!data) throw new CatalogRequestError('Onboarding not found.',404);
 return data as Invite;
}
export function catalogStatus(invite:Invite,requestId:string) {
 const snapshot=invite.catalog_imports[requestId]||null;
 const marker=invite.catalog_import_results[requestId+'/!abandoned'] as CatalogFence|undefined;
 if(!snapshot&&!marker)return null;
 const outcomes=snapshot?snapshot.rows.flatMap(row=>{
  const result=invite.catalog_import_results[requestId+'/'+row.candidate_id];
  return result&&'candidate_id' in result?[result]:[];
 }):[];
 const done=new Set(outcomes.map(row=>row.candidate_id));
 const errors:CatalogRowError[]=(snapshot?.input.review?.errors||[]).filter(error=>!done.has(error.candidate_id)).map(error=>({...error}));
 if(marker&&snapshot)for(const row of snapshot.rows){
  if(!row.source_image_url||done.has(row.candidate_id)||errors.some(error=>error.candidate_id===row.candidate_id))continue;
  const position=(snapshot.input.review?.rows||snapshot.input.rows).findIndex(item=>item.candidate_id===row.candidate_id)+1;
  errors.push({candidate_id:row.candidate_id,row:position,
   reason:'This image was not imported. Review, replace or remove it before retrying this item.'});
 }
 return {snapshot,outcomes,errors,abandoned:!!marker,marker:marker||null};
}
export async function abandonCatalogImport(service:SupabaseClient,invite:Invite,requestId:string,actorId:string) {
 try {
  const result=await service.rpc('svc_abandon_onboarding_catalog',{
   p_onboarding_id:invite.id,p_request_id:requestId,p_actor_id:actorId});
  if(!result.error) {
   const state=catalogStatus(await readCatalogInvite(service,invite.id),requestId);
   if(state?.abandoned)return state;
  }
 } catch { /* Reconcile a lost abandonment response without issuing a replacement request. */ }
 const state=catalogStatus(await readCatalogInvite(service,invite.id),requestId);
 if(state?.abandoned)return state;
 throw new CatalogRequestError('The import could not be stopped. Check its status before correcting items.',503);
}
export async function catalogTarget(service:SupabaseClient,invite:Invite) {
 if(!invite.business_id || !invite.target_user_id) throw new CatalogRequestError('This onboarding changed. Reload it before importing.',409);
 const {data:business,error}=await service.from('businesses').select('id,owner_id,status,country_code')
  .eq('id',invite.business_id).maybeSingle();
 if(error || !business || business.owner_id!==invite.target_user_id || business.status!=='pending'
  || invite.status!=='customer_action_required') throw new CatalogRequestError('This onboarding changed. Reload it before importing.',409);
 const {data:country,error:countryError}=await service.from('countries').select('currency_code').eq('code',business.country_code).maybeSingle();
 if(countryError || !country?.currency_code) throw new CatalogRequestError('Business currency is unavailable.',503);
 const {data:capabilities,error:capabilityError}=await service.from('business_capabilities')
  .select('capability,is_enabled').eq('business_id',business.id);
 if(capabilityError) throw new CatalogRequestError('Could not verify business capabilities.',503);
 return {business,currency:country.currency_code as string,capabilities:(capabilities||[]).filter(c=>c.is_enabled).map(c=>c.capability as string)};
}
function storageOrigin() {
 try {
  const url=new URL(process.env.NEXT_PUBLIC_SUPABASE_URL||'');
  if(!['http:','https:'].includes(url.protocol)||url.username||url.password||url.pathname!=='/'||url.search||url.hash) throw new Error();
  return url.origin;
 } catch {throw new CatalogRequestError('Trusted catalogue storage is unavailable.',503);}
}
export async function runCatalogImport(service:SupabaseClient,invite:Invite,actorId:string,
 requestId:string,source:string,rawRows:unknown,rawConsent:unknown) {
 const target=await catalogTarget(service,invite);
 const sourceUrl=catalogUrl(source).href;
 let consent:ReturnType<typeof validateCatalogConsent>,validation:ReturnType<typeof validateCatalogRows>,reviewedRows:ReturnType<typeof fullCatalogReview>;
 try{consent=validateCatalogConsent(rawConsent);reviewedRows=fullCatalogReview(rawRows);validation=validateCatalogRows(reviewedRows,sourceUrl,target.currency);}
 catch(error){throw new CatalogRequestError(error instanceof Error?error.message:'Review the catalogue inputs.');}
 const errors:CatalogRowError[]=[...validation.errors];
 const input={actor_id:actorId,source_url:sourceUrl,storage_origin:storageOrigin(),consent,rows:validation.rows,review:{rows:reviewedRows,errors:validation.errors}};
 let snapshot:CatalogSnapshot|null=null;
 try {
  const prepared=await service.rpc('svc_prepare_onboarding_catalog',{
   p_onboarding_id:invite.id,p_request_id:requestId,p_actor_id:actorId,p_source_url:sourceUrl,
   p_storage_origin:input.storage_origin,p_consent:consent,p_rows:validation.rows,p_review:input.review});
  if(!prepared.error) snapshot=prepared.data as CatalogSnapshot;
 } catch { /* Reconcile a response lost after the transaction committed. */ }
 if(!snapshot) {
  const state=catalogStatus(await readCatalogInvite(service,invite.id),requestId);
  if(state?.abandoned)throw new CatalogRequestError('This import was stopped. Review only its remaining items.',409);
  if(state?.snapshot && isDeepStrictEqual(state.snapshot.input,input)) snapshot=state.snapshot;
  else if(state) throw new CatalogRequestError('Import request already has different reviewed content.',409);
  else throw new CatalogRequestError('Permission persistence could not be confirmed. Check import status before retrying.',503);
 }
 if(!isDeepStrictEqual(snapshot.input,input)) throw new CatalogRequestError('Import request already has different reviewed content.',409);
 const prior=catalogStatus(await readCatalogInvite(service,invite.id),requestId)!;
 const completed=new Set(prior.outcomes.map(row=>row.candidate_id));
 const images:Array<{candidate_id:string;image_url:string|null}>=[];
 const uploaded:string[]=[];
 const fetcher=createCatalogFetcher(sourceUrl,AbortSignal.timeout(45_000));
 for(const row of snapshot.rows) {
  if(completed.has(row.candidate_id)) continue;
  try {
   let imageUrl:string|null=null;
   if(row.source_image_url) {
    const response=await fetcher.image(row.source_image_url);
    const clean=await prepareProductImage(response.body,response.contentType);
    const path=snapshot.business_id+'/catalog-imports/'+requestId+'/'+row.entity_id+'.'+clean.ext;
    try { imageUrl=await storeProductImage(service,path,clean.buffer,clean.contentType);uploaded.push(path); }
    catch {
     // A retry may find this exact prepared object after losing an upload response.
     const existing=await service.storage.from('business-documents').download(path);
     if(existing.error||!existing.data) throw new Error('Image upload could not be confirmed');
     await prepareProductImage(Buffer.from(await existing.data.arrayBuffer()),clean.contentType);
     imageUrl=input.storage_origin+'/storage/v1/object/public/business-documents/'+path;
    }
    const expected=input.storage_origin+'/storage/v1/object/public/business-documents/'+path;
    if(imageUrl!==expected) throw new Error('Unexpected storage URL');
   }
   images.push({candidate_id:row.candidate_id,image_url:imageUrl});
  } catch { errors.push({candidate_id:row.candidate_id,row:validation.rows.findIndex(r=>r.candidate_id===row.candidate_id)+1,
    reason:'This image could not be imported. Replace or remove it before retrying this item.'}); }
 }
 let outcomes:CatalogOutcome[]=[...prior.outcomes],uncertain=false,abandoned=prior.abandoned;
 if(images.length) {
  try {
   const result=await service.rpc('svc_commit_onboarding_catalog',{
    p_onboarding_id:invite.id,p_request_id:requestId,p_actor_id:actorId,p_images:images});
   if(result.error) throw result.error;
   outcomes=[...prior.outcomes,...result.data as CatalogOutcome[]];
  } catch {
   try {
    const current=await readCatalogInvite(service,invite.id);
    const state=catalogStatus(current,requestId)!;
    outcomes=state.outcomes;abandoned=state.abandoned;
    const done=new Set(outcomes.map(row=>row.candidate_id));
    const missing=images.filter(row=>!done.has(row.candidate_id));
    uncertain=missing.length>0&&!abandoned;
    // Terminal invite state prevents every competing commit. Only then is cleanup provable.
    if(missing.length && (abandoned||['cancelled','active'].includes(current.status))) {
     const kept=new Set(state.snapshot!.rows.filter(row=>done.has(row.candidate_id)).map(row=>row.entity_id));
     const unused=uploaded.filter(path=>![...kept].some(id=>path.includes('/'+id+'.')));
     if(unused.length) await service.storage.from('business-documents').remove(unused);
    }
   } catch {uncertain=true;}
  }
 }
 // A definitive failed-row response fences remaining work before allowing edited/new-key retries.
 if(errors.length&&!uncertain&&!abandoned) {
  try{const state=await abandonCatalogImport(service,invite,requestId,actorId);outcomes=state.outcomes;abandoned=true;}
  catch{uncertain=true;}
 }
 if(abandoned&&uploaded.length) {
  const kept=new Set(outcomes.map(row=>row.entity_id));
  const unused=uploaded.filter(path=>![...kept].some(id=>path.includes('/'+id+'.')));
  if(unused.length)try{await service.storage.from('business-documents').remove(unused);}catch{/* A process/storage failure can leave an unreferenced object. */}
 }
 const finalErrors=errors.filter(error=>!outcomes.some(row=>row.candidate_id===error.candidate_id));
 return {request_id:requestId,outcomes,errors:finalErrors,uncertain,abandoned};
}
