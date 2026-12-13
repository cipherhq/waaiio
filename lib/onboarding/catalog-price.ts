import {randomUUID} from 'node:crypto';
/** Internal marker: quoted client strings can never become this class through JSON input. */
export class CatalogPriceNumber {constructor(public readonly raw:string) {}}
export function parseCatalogJson(text:string):unknown {
 const prefix='\u0000catalog-price:'+randomUUID()+':',tokens=new Map<string,string>();
 let output='',cursor=0,index=0;
 while(index<text.length) {
  if(text[index]!=='"'){index++;continue;}
  const start=index++;
  while(index<text.length){if(text[index]==='\\'){index+=2;continue;}if(text[index++]==='"')break;}
  const end=index;
  let next=end;while(/\s/.test(text[next]||'')&&next<text.length)next++;
  if(text[next]!==':'||JSON.parse(text.slice(start,end))!=='price')continue;
  next++;while(/\s/.test(text[next]||'')&&next<text.length)next++;
  const match=/^-?(?:0|[1-9]\d*)(?:\.\d+)?(?:[eE][+-]?\d+)?/.exec(text.slice(next));
  if(!match)continue;
  let after=next+match[0].length;while(/\s/.test(text[after]||'')&&after<text.length)after++;
  if(![',','}',']'].includes(text[after]))continue;
  const marker=prefix+tokens.size;tokens.set(marker,match[0]);
  output+=text.slice(cursor,next)+JSON.stringify(marker);cursor=next+match[0].length;index=cursor;
 }
 return JSON.parse(output+text.slice(cursor),(_key,value)=>
  typeof value==='string'&&tokens.has(value)?new CatalogPriceNumber(tokens.get(value)!):value);
}
/** Decimal arithmetic happens on digits; Number is used only after the 32-bit integer is proven. */
export function exactCatalogInteger(value:unknown):number|null {
 if(typeof value!=='string'||value.length>256)return null;
 const match=/^([+-]?)(?:(\d+)(?:\.(\d*))?|\.(\d+))(?:[eE]([+-]?\d+))?$/.exec(value.trim());
 if(!match)return null;
 const fraction=match[3]??match[4]??'';
 let digits=((match[2]||'0')+fraction).replace(/^0+/,'');
 if(!digits)return 0;
 if(match[1]==='-')return null;
 const exponentText=match[5]||'0';if(exponentText.length>6)return null;
 const scale=fraction.length-Number(exponentText);
 if(scale>0){
  if(scale>=digits.length||/[^0]/.test(digits.slice(-scale)))return null;
  digits=digits.slice(0,-scale);
 }else if(scale<0){
  if(digits.length-scale>10)return null;
  digits+='0'.repeat(-scale);
 }
 if(digits.length>10||(digits.length===10&&digits>'2147483647'))return null;
 return Number(digits);
}
export function reviewedCatalogPrice(item:Record<string,unknown>):number|null {
 if(Object.prototype.hasOwnProperty.call(item,'price_text'))return exactCatalogInteger(item.price_text);
 if(item.price instanceof CatalogPriceNumber)return exactCatalogInteger(item.price.raw);
 return typeof item.price==='number'&&Number.isSafeInteger(item.price)&&item.price>=0&&item.price<=2147483647?item.price:null;
}
export function sourcePrice(value:unknown) {
 const raw=value instanceof CatalogPriceNumber?value.raw:typeof value==='string'?value:typeof value==='number'?String(value):'';
 if(!raw||raw.length>256)return {price:null,raw:raw.length>256?raw.slice(0,256)+'…':raw};
 const exact=exactCatalogInteger(raw);if(exact!==null)return {price:exact,raw};
 const number=/^[+-]?(?:\d+(?:\.\d*)?|\.\d+)(?:[eE][+-]?\d+)?$/.test(raw.trim())?Number(raw):NaN;
 return {price:Number.isFinite(number)&&number>=0&&!Number.isInteger(number)?number:null,raw};
}
