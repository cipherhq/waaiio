import {describe,expect,it} from 'vitest';
import {CatalogPriceNumber,exactCatalogInteger,parseCatalogJson,sourcePrice} from '../catalog-price';
import {validateCatalogRows} from '../catalog-input';
const source='https://merchant.example/menu';
const reviewed={candidate_id:'item_1',kind:'product',name:'Fixture',price:42,currency:'USD',price_confirmed:true,source_image_url:null};
describe('exact catalogue price ingress',()=>{
 it.each([['0',0],['42',42],['42.0000',42],['1e2',100],['2147483647',2147483647],['00042.00',42]])('represents %s exactly', (text,expected)=>{
  expect(exactCatalogInteger(text)).toBe(expected);
 });
 it.each(['','yes','-1','2147483648','2147483647.0000001','2147483646.9999999999','1e-400','1e400'])('refuses %s without rounding',text=>{
  expect(exactCatalogInteger(text)).toBeNull();
 });
 it('distinguishes numeric tokens from quoted strings while preserving exact numeric price text',()=>{
  const result=parseCatalogJson('{"price":2147483647.0000001,"quoted":{"price":"42"},"quantity":12.5}') as {price:CatalogPriceNumber;quoted:{price:string};quantity:number};
  expect(result.price).toBeInstanceOf(CatalogPriceNumber);expect(result.price.raw).toBe('2147483647.0000001');
  expect(result.quoted.price).toBe('42');expect(result.quantity).toBe(12.5);
  expect(sourcePrice(result.price)).toEqual({price:null,raw:'2147483647.0000001'});
 });
 it('handles escaped price keys without rewriting quoted JSON-like text',()=>{
  const text=JSON.stringify({description:'text "price": 2147483647.0000001',name:'Fixture'}).replace('}',',"\\u0070rice":42.000}');
  const result=parseCatalogJson(text) as {description:string;price:CatalogPriceNumber};
  expect(result.description).toBe('text "price": 2147483647.0000001');
  expect(result.price.raw).toBe('42.000');
 });
 it('rejects malformed JSON rather than repairing grammar',()=>{
  expect(()=>parseCatalogJson('{"price":01}')).toThrow();
  expect(()=>parseCatalogJson('{"price":42 /* comment */}')).toThrow();
 });
 it('rejects rounded numeric ingress and operator text before catalogue writes',()=>{
  const numeric=parseCatalogJson(JSON.stringify(reviewed).replace('"price":42','"price":2147483647.0000001'));
  expect(validateCatalogRows([numeric],source,'USD').rows).toEqual([]);
  expect(validateCatalogRows([{...reviewed,price_text:'2147483647.0000001'}],source,'USD').rows).toEqual([]);
  expect(validateCatalogRows([{...reviewed,price_text:''}],source,'USD').rows).toEqual([]);
 });
 it('keeps quoted price strings invalid while accepting deliberate exact operator text',()=>{
  expect(validateCatalogRows([{...reviewed,price:'42'}],source,'USD').rows).toEqual([]);
  expect(validateCatalogRows([{...reviewed,price_text:'42.000'}],source,'USD').rows[0].price).toBe(42);
 });
});
