import {parseCatalogJson,sourcePrice} from './catalog-price';
import { createHash } from 'node:crypto';
import { parse, type DefaultTreeAdapterMap } from 'parse5';
type Node = DefaultTreeAdapterMap['node'];
type Element = DefaultTreeAdapterMap['element'];
export type CatalogCandidate = {
  candidate_id: string; kind: 'product' | 'service'; name: string; price: number | null;
  currency: string; description: string; category: string; source_image_url: string | null;
  source_price_raw: string; source_url: string; method: 'structured' | 'ai'; price_confirmed: boolean;
};
function elements(root: Node) {
  const result: Element[] = []; const stack = [root];
  while (stack.length) {
    const node = stack.pop()!;
    if ('tagName' in node) result.push(node);
    if ('childNodes' in node) stack.push(...node.childNodes);
  }
  return result;
}
function attr(node: Element, key: string) { return node.attrs.find(a => a.name === key)?.value || ''; }
function visibleText(root: Node, limit = 50_000, onTruncate?:()=>void) {
  const parts: string[] = []; const stack = [root]; let size = 0;
  while (stack.length && size < limit) {
    const node = stack.pop()!;
    if ('tagName' in node && ['script','style','noscript','template','svg'].includes(node.tagName)) continue;
    if ('value' in node && typeof node.value === 'string') { parts.push(node.value); size += node.value.length; }
    if ('childNodes' in node) stack.push(...[...node.childNodes].reverse());
  }
  const text=parts.join(' ').replace(/\s+/g, ' ').trim();
  if(stack.length||text.length>limit)onTruncate?.();
  return text.slice(0,limit);
}
const clean = (v: unknown, max: number) => typeof v === 'string' ? visibleText(parse(v),max) : '';
type Data = Record<string, unknown>;
function object(v: unknown): Data { return v && typeof v === 'object' && !Array.isArray(v) ? v as Data : {}; }
export function candidateFromData(value: unknown, source: string, method: 'structured' | 'ai'): CatalogCandidate | null {
  const item = object(value); const name = clean(item.name,200);
  if (!name) return null;
  const types = Array.isArray(item['@type']) ? item['@type'] : [item['@type']];
  const kind = item.kind === 'service' || types.includes('Service') ? 'service' : 'product';
  const offer = object(Array.isArray(item.offers) ? (item.offers.length === 1 ? item.offers[0] : null) : item.offers);
  let image: unknown = item.source_image_url ?? item.image;
  if (Array.isArray(image)) image = image[0];
  if (image && typeof image === 'object') image = object(image).url ?? object(image).contentUrl;
  let imageUrl: string | null = typeof image === 'string' ? image.slice(0,2048) : null;
  if (imageUrl) { try { imageUrl = new URL(imageUrl,source).href; } catch { /* Keep invalid source visible for human correction. */ } }
  const parsedPrice=sourcePrice(item.price ?? offer.price),price=parsedPrice.price;
  const rawCurrency=item.currency ?? item.priceCurrency ?? offer.priceCurrency;
  const currency=typeof rawCurrency==='string'&&/^[a-z]{3}$/i.test(rawCurrency.trim())?rawCurrency.trim().toUpperCase():'';
  const candidate_id = 'cat_' + createHash('sha256').update([kind,name,parsedPrice.raw||String(price),currency,imageUrl || ''].join('\n')).digest('hex').slice(0,24);
  return { candidate_id, kind, name, price, source_price_raw:parsedPrice.raw, currency, description: clean(item.description,4000),
    category: clean(item.category,100), source_image_url: imageUrl, source_url: source, method, price_confirmed: false };
}
export function readCatalogPage(body: string, url: string, contentType: string) {
  const candidates: CatalogCandidate[] = []; const links: string[] = [];let truncated=false; const document = parse(body);
  const nodes = elements(document);
  function add(value: unknown) { const candidate = candidateFromData(value,url,'structured'); if(candidate){if(candidates.length<51)candidates.push(candidate);else truncated=true;} }
  function structured(value: unknown) {
    const stack = [{ value,depth:0 }]; let visited = 0;
    while (stack.length && visited++ < 5000 && candidates.length < 51) {
      const entry = stack.pop()!; if(entry.depth>24){truncated=true;continue;}if(!entry.value||typeof entry.value!=='object')continue;
      if (Array.isArray(entry.value)) { for(const child of entry.value) stack.push({value:child,depth:entry.depth+1}); continue; }
      const item = object(entry.value); const types = Array.isArray(item['@type']) ? item['@type'] : [item['@type']];
      if (types.some(t => ['Product','Service'].includes(String(t)))) { add(item); continue; }
      if (types.includes('Offer') && object(item.itemOffered).name) { add({...object(item.itemOffered),offers:item}); continue; }
      for (const child of Object.values(item)) if(child && typeof child === 'object') stack.push({value:child,depth:entry.depth+1});
    }
    if(stack.length)truncated=true;
  }
  if (['application/json','application/ld+json'].includes(contentType)) {
    try {
      const data = parseCatalogJson(body) as Record<string,unknown>; structured(data);if(Array.isArray(data?.products)&&data.products.length>50)truncated=true;
      // Public storefront JSON feeds have explicit product objects; no generic name/price scraping.
      if (Array.isArray(data.products)) for(const product of data.products.slice(0,51)) {
        const item = object(product), variant = object(Array.isArray(item.variants) ? item.variants[0] : null);
        add({name:item.title ?? item.name,price:item.price ?? variant.price,currency:data.currency ?? item.currency,
          description:item.body_html ?? item.description,category:item.product_type ?? item.category,
          image:object(item.image).src ?? item.image});
      }
    } catch { /* Invalid feeds produce no candidates, never a partial catalogue write. */ }
  } else {
    for(const node of nodes) {
      if (node.tagName === 'script' && attr(node,'type').toLowerCase() === 'application/ld+json') {
        try { structured(parseCatalogJson(visibleRaw(node))); } catch { /* Other valid structured blocks remain reviewable. */ }
      }
      if(node.tagName === 'a') { const href=attr(node,'href'); if(href) links.push(href); }
    }
    const meta = new Map(nodes.filter(n=>n.tagName==='meta').map(n=>[attr(n,'property') || attr(n,'name'),attr(n,'content')]));
    if (meta.get('og:type') === 'product' && meta.has('product:price:amount')) add({
      name:meta.get('og:title'),description:meta.get('og:description'),image:meta.get('og:image'),
      price:meta.get('product:price:amount'),currency:meta.get('product:price:currency'),
    });
  }
  let textTruncated=false;const text=visibleText(document,50_000,()=>{textTruncated=true;});
  return {candidates:candidates.slice(0,50),links,text,text_truncated:textTruncated,truncated:truncated||candidates.length>50};
}
function visibleRaw(node: Node): string {
  if ('value' in node) return String(node.value);
  return 'childNodes' in node ? node.childNodes.map(visibleRaw).join('') : '';
}
