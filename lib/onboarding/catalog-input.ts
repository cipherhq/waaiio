import { CatalogPriceNumber,reviewedCatalogPrice } from './catalog-price';
import { productCoreError } from '@/lib/products/import-validation';
import { catalogUrl } from './catalog-fetch';
export type ReviewedCatalogRow = {
  candidate_id: string; kind: 'product' | 'service'; name: string; price: number; currency: string;
  price_confirmed: true; description: string; category: string; source_image_url: string | null;
};
export type CatalogRowError = {candidate_id:string;row:number;reason:string};
export function validateCatalogRows(value: unknown, source: string, currency: string) {
  if(!Array.isArray(value) || value.length < 1 || value.length > 50) throw new Error('Review between 1 and 50 items.');
  const hostname = catalogUrl(source).hostname;
  const rows: ReviewedCatalogRow[] = []; const errors: CatalogRowError[] = []; const seen = new Set<string>();
  for(let index=0;index<value.length;index++) {
    const item = value[index] && typeof value[index]==='object' ? value[index] as Record<string,unknown> : {};
    const id = typeof item.candidate_id==='string' ? item.candidate_id : '';
    let reason = '';
    const text = (key:string,max:number) => item[key] == null ? '' : typeof item[key]==='string' ? String(item[key]).trim().slice(0,max+1) : '';
    const price=reviewedCatalogPrice(item);
    const name=text('name',200),description=text('description',4000),category=text('category',100);
    const repeated=seen.has(id); seen.add(id);
    if(!/^[A-Za-z0-9_-]{1,100}$/.test(id) || repeated) reason='Invalid or repeated item identity. Reload the review.';
    else if(item.kind!=='product' && item.kind!=='service') reason='Select Product or Service.';
    else if(!name || name.length>200) reason='Enter an item name of 1–200 characters.';
    else if((item.description!=null && typeof item.description!=='string') || (item.category!=null && typeof item.category!=='string')) reason='Description and category must be text.';
    else if(description.length>4000 || category.length>100) reason='Shorten the description or category before importing.';
    else if(productCoreError({name,price},true))
      reason='This price cannot be stored exactly. Correct it or remove the item.';
    else if(item.currency!==currency || item.price_confirmed!==true) reason='Confirm this price in the business currency.';
    let image:string|null = null;
    if(item.source_image_url!=null && item.source_image_url!=='') {
      try {
        if(typeof item.source_image_url!=='string') throw new Error();
        image=catalogUrl(item.source_image_url,hostname,source).href;
        if(image.length>2048) throw new Error();
      } catch { reason ||= 'This image could not be imported. Replace or remove it before retrying this item.'; }
    }
    if(reason) errors.push({candidate_id:id,row:index+1,reason});
    else { rows.push({candidate_id:id,kind:item.kind as 'product'|'service',name,description,category,
      price:price!,currency,price_confirmed:true,source_image_url:image}); }
  }
  return {rows,errors};
}
export function validateCatalogConsent(value: unknown) {
  if(!value || typeof value!=='object') throw new Error('Record the merchant permission and evidence reference.');
  const input=value as Record<string,unknown>;
  const text=(key:string)=>typeof input[key]==='string' ? String(input[key]).trim() : '';
  const merchant_name=text('merchant_name'),merchant_contact=text('merchant_contact'),
    permission_at=text('permission_at'),evidence_reference=text('evidence_reference');
  if(!merchant_name || merchant_name.length>200 || !merchant_contact || merchant_contact.length>200
    || !permission_at || !Number.isFinite(Date.parse(permission_at)) || Date.parse(permission_at)>Date.now()+300_000
    || evidence_reference.length>2048 || !/^(https?:\/\/|message:|email:|screenshot:).{5,}$/.test(evidence_reference)
    || input.source_rights_confirmed!==true) throw new Error('Record the merchant permission and evidence reference.');
  return {merchant_name,merchant_contact,permission_at:new Date(permission_at).toISOString(),
    evidence_reference,source_rights_confirmed:true};
}

export function fullCatalogReview(value:unknown) {
 if(!Array.isArray(value)||value.length<1||value.length>50)throw new Error('Review between 1 and 50 items.');
 const ids=new Set<string>();
 const keys=['candidate_id','kind','name','price','price_text','currency','price_confirmed','description','category',
  'source_image_url','source_url','method','source_price','source_price_raw','source_currency'];
 return value.map(raw=>{
  if(!raw||typeof raw!=='object'||Array.isArray(raw))throw new Error('Invalid review. Reload the items.');
  const item=raw as Record<string,unknown>,id=item.candidate_id;
  if(typeof id!=='string'||!/^[A-Za-z0-9_-]{1,100}$/.test(id)||ids.has(id))throw new Error('Invalid or repeated item identity. Reload the review.');
  ids.add(id);
  const copy=Object.fromEntries(keys.filter(key=>Object.prototype.hasOwnProperty.call(item,key)).map(key=>[key,item[key]]));
  if(copy.price instanceof CatalogPriceNumber){
   const rawPrice=copy.price.raw;copy.price=rawPrice;
   if(!Object.prototype.hasOwnProperty.call(copy,'price_text'))copy.price_text=rawPrice;
  }
  return JSON.parse(JSON.stringify(copy)) as Record<string,unknown>;
 });
}
