import { describe,expect,it } from 'vitest';
import { readCatalogPage, candidateFromData } from '../catalog-parse';
import { validateCatalogConsent,validateCatalogRows } from '../catalog-input';
import { catalogUrl } from '../catalog-fetch';
import { isPublicAddress,validateWebhookDestination } from '@/lib/webhooks/public-destination';
const source='https://merchant.example/menu';
const product={ '@type':'Product',name:'Fixture meal',description:'<p>Made today</p>',category:'Meals',
  image:'/meal.png',offers:{'@type':'Offer',price:'42',priceCurrency:'USD'} };
const reviewed={candidate_id:'fixture_1',kind:'product',name:'Fixture meal',price:42,currency:'USD',
  price_confirmed:true,description:'Made today',category:'Meals',source_image_url:null};
describe('catalogue structured extraction and reviewed inputs',()=>{

  it.each(['string','numeric'])('preserves an unrepresentable %s source price without integer rounding',kind=>{
    const raw=kind==='string'?'"2147483647.0000001"':'2147483647.0000001';
    const body=JSON.stringify(product).replace('"price":"42"','"price":'+raw);
    const candidate=readCatalogPage(body,source,'application/ld+json').candidates[0];
    expect(candidate.price).toBeNull();expect(candidate.source_price_raw).toBe('2147483647.0000001');
  });
  it.each(['structured','feed'])('discloses a 51-item %s catalogue and retains the approved 50-item bound',kind=>{
    const items=Array.from({length:51},(_,i)=>({...product,name:'Product '+i}));
    const body=kind==='structured'?JSON.stringify({'@graph':items}):JSON.stringify({currency:'USD',products:items.map(item=>({title:item.name,price:42}))});
    const page=readCatalogPage(body,source,'application/json');
    expect(page.candidates).toHaveLength(50);expect(page.truncated).toBe(true);
  });

  it('reports visible-text truncation independently of structured candidate limits',()=>{
    const page=readCatalogPage('<p>'+'x'.repeat(50_001)+'</p>',source,'text/html');
    expect(page.text).toHaveLength(50_000);expect(page.text_truncated).toBe(true);
  });
  it('uses Product structured fields without price-unit conversion or hotlink rendering',()=>{
    const html='<script type="application/ld+json">'+JSON.stringify(product)+'</script><a href="/menu/tomorrow">More</a>';
    const result=readCatalogPage(html,source,'text/html');
    expect(result.candidates).toHaveLength(1);
    expect(result.candidates[0]).toMatchObject({name:'Fixture meal',price:42,currency:'USD',description:'Made today',
      source_image_url:'https://merchant.example/meal.png',method:'structured',price_confirmed:false});
    expect(result.links).toContain('/menu/tomorrow');
  });
  it('extracts inactive service candidates without inferred booking essentials',()=>{
    const candidate=candidateFromData({...product,'@type':'Service',duration_minutes:30,available_days:['monday']},source,'structured')!;
    expect(candidate.kind).toBe('service');expect(candidate).not.toHaveProperty('duration_minutes');expect(candidate).not.toHaveProperty('available_days');
  });
  it('reads Product/Service in graphs while omitting unrelated organization data',()=>{
    const html='<script type="application/ld+json">'+JSON.stringify({'@graph':[
      {'@type':'Organization',name:'Merchant'},product,{...product,'@type':'Service',name:'Haircut'}]})+'</script>';
    expect(readCatalogPage(html,source,'text/html').candidates.map(x=>x.kind).sort()).toEqual(['product','service']);
  });
  it('uses product Open Graph with explicit amount, not a generic site title',()=>{
    const html='<meta property="og:type" content="product"><meta property="og:title" content="Fixture &amp; meal"><meta property="product:price:amount" content="0"><meta property="product:price:currency" content="USD">';
    expect(readCatalogPage(html,source,'text/html').candidates[0]).toMatchObject({name:'Fixture & meal',price:0,currency:'USD'});
    expect(readCatalogPage('<meta property="og:title" content="Generic site">',source,'text/html').candidates).toEqual([]);
  });
  it('supports explicit public storefront product JSON feeds',()=>{
    const body=JSON.stringify({currency:'USD',products:[{title:'Meal',body_html:'<b>Fresh</b>',variants:[{price:'42'}],image:{src:'/meal.png'}}]});
    expect(readCatalogPage(body,source,'application/json').candidates[0]).toMatchObject({name:'Meal',price:42,description:'Fresh'});
  });
  it('retains unknown prices/currency as unresolved instead of guessed zero',()=>{
    expect(candidateFromData({'@type':'Product',name:'Unknown'},source,'structured')).toMatchObject({price:null,currency:''});
    expect(candidateFromData({...product,currency:'USDA'},source,'structured')).toMatchObject({currency:''});
    expect(candidateFromData({...product,offers:[{price:'10'},{price:'20'}]},source,'structured')).toMatchObject({price:null});
  });
  it('retains fractional source information but rejects it at the existing storage boundary',()=>{
    expect(candidateFromData({...product,price:'12.50'},source,'structured')!.price).toBe(12.5);
    expect(validateCatalogRows([{...reviewed,price:12.5}],source,'USD').errors).toHaveLength(1);
  });
  it('ignores malformed structured blocks and never executes source scripts',()=>{
    const result=readCatalogPage('<script>throw new Error("never execute")</script><script type="application/ld+json">{bad}</script><p>Visible</p>',source,'text/html');
    expect(result.candidates).toEqual([]);expect(result.text).toBe('Visible');
  });
  it('returns stable candidate correlation across equivalent extracted items',()=>{
    expect(candidateFromData(product,source,'structured')!.candidate_id).toBe(candidateFromData(product,source,'structured')!.candidate_id);
  });
  it('accepts reviewed product and service rows, strips unrelated write fields',()=>{
    const result=validateCatalogRows([{...reviewed,business_id:'foreign',is_active:true,kind:'service',duration_minutes:30}],source,'USD');
    expect(result.errors).toEqual([]);expect(result.rows[0]).toMatchObject({kind:'service',price:42});
    expect(result.rows[0]).not.toHaveProperty('business_id');expect(result.rows[0]).not.toHaveProperty('is_active');
    expect(result.rows[0]).not.toHaveProperty('duration_minutes');
  });
  it.each([null,'42',-1,1.25,Infinity,2147483648])('rejects unrepresentable reviewed price %s',price=>{
    const result=validateCatalogRows([{...reviewed,price}],source,'USD');
    expect(result.rows).toEqual([]);expect(result.errors[0].row).toBe(1);
  });
  it('allows explicit zero but requires exact currency and human confirmation',()=>{
    expect(validateCatalogRows([{...reviewed,price:0}],source,'USD').rows).toHaveLength(1);
    expect(validateCatalogRows([{...reviewed,currency:'GBP'}],source,'USD').rows).toEqual([]);
    expect(validateCatalogRows([{...reviewed,price_confirmed:false}],source,'USD').rows).toEqual([]);
  });
  it('fails image rows explicitly until the operator removes/corrects the image',()=>{
    expect(validateCatalogRows([{...reviewed,source_image_url:'https://cdn.example/photo.jpg'}],source,'USD').errors[0].reason).toContain('image');
    expect(validateCatalogRows([{...reviewed,source_image_url:null}],source,'USD').rows).toHaveLength(1);
  });
  it('rejects repeated IDs even when the first row is invalid',()=>{
    const result=validateCatalogRows([{...reviewed,name:''},reviewed],source,'USD');
    expect(result.rows).toEqual([]);expect(result.errors).toHaveLength(2);
  });
  it.each(['file:///etc/passwd','ftp://merchant.example/file','https://user:pass@merchant.example'])('rejects unsupported source %s',url=>{
    expect(()=>catalogUrl(url)).toThrow();
  });
  it.each(['127.0.0.1','10.0.0.1','169.254.169.254','::1','::ffff:127.0.0.1'])('rejects nonpublic destination %s',async address=>{
    expect(isPublicAddress(address)).toBe(false);
    await expect(validateWebhookDestination('http://'+(address.includes(':')?'['+address+']':address))).rejects.toThrow('not public');
  });
  it('requires immutable permission fields and a concrete evidence locator',()=>{
    const consent={merchant_name:'Fixture merchant',merchant_contact:'fixture@example.test',permission_at:'2026-01-01T00:00:00Z',
      evidence_reference:'message:fixture-1352',source_rights_confirmed:true};
    expect(validateCatalogConsent(consent)).toMatchObject({...consent,permission_at:new Date(consent.permission_at).toISOString()});
    expect(()=>validateCatalogConsent({...consent,evidence_reference:'yes'})).toThrow('evidence');
    expect(()=>validateCatalogConsent({...consent,permission_at:'2999-01-01'})).toThrow('permission');
    expect(()=>validateCatalogConsent({...consent,source_rights_confirmed:false})).toThrow('permission');
  });
});
