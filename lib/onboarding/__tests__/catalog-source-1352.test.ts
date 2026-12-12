import {afterAll,beforeAll,beforeEach,describe,expect,it,vi} from 'vitest';
import {createServer,type Server} from 'node:http';
import type {AddressInfo} from 'node:net';
const {destination,createMessage}=vi.hoisted(()=>({destination:vi.fn(),createMessage:vi.fn()}));
vi.mock('@/lib/webhooks/public-destination',()=>({validateWebhookDestination:destination}));
vi.mock('@anthropic-ai/sdk',()=>({default:class {messages={create:createMessage};constructor(public options:unknown){}}}));
import {CATALOG_LIMITS,createCatalogFetcher} from '../catalog-fetch';
import {extractCatalog} from '../catalog-extract';
let server:Server,base:string;
let robots='User-agent: *\nAllow: /',robotsStatus=200,robotsType='text/plain',hits:string[]=[],headers:import('node:http').IncomingHttpHeaders[]=[];
const product={'@type':'Product',name:'Fixture item',offers:{price:'42',priceCurrency:'USD'}};
beforeAll(async()=>{
 server=createServer((req,res)=>{
  hits.push(req.url||'');headers.push(req.headers);
  if(req.url==='/robots.txt'){res.writeHead(robotsStatus,{'content-type':robotsType});res.end(robots);return;}
  if(req.url==='/offdomain'){res.writeHead(302,{location:'http://elsewhere.invalid/product'});res.end();return;}
  if(req.url?.startsWith('/redirect')){res.writeHead(302,{location:'/redirect'+(Number(req.url.slice(9)||0)+1)});res.end();return;}
  if(req.url==='/slow'){setTimeout(()=>{res.writeHead(200,{'content-type':'text/html'});res.end('<p>late</p>');},300);return;}
  if(req.url==='/oversize'){res.writeHead(200,{'content-type':'text/html'});res.end('x'.repeat(CATALOG_LIMITS.htmlBytes+1));return;}
  if(req.url==='/compressed'){res.writeHead(200,{'content-type':'text/html','content-encoding':'gzip'});res.end('x');return;}
  if(req.url==='/image-large'){res.writeHead(200,{'content-type':'image/png'});res.end(Buffer.alloc(CATALOG_LIMITS.imageBytes+1));return;}
  if(req.url==='/image'){res.writeHead(200,{'content-type':'image/png'});res.end(Buffer.from([137,80,78,71]));return;}
  res.writeHead(200,{'content-type':'text/html'});
  if(req.url==='/menu-overflow'||req.url==='/product-overflow'){
   const count=req.url==='/menu-overflow'?40:20,start=req.url==='/menu-overflow'?0:40;
   res.end('<script type="application/ld+json">'+JSON.stringify({'@graph':Array.from({length:count},(_,i)=>({...product,name:'Distinct '+(start+i)}))})+'</script>'+
    (start===0?'<a href="/product-overflow">Menu</a>':''));return;
  }
  if(req.url==='/text-long'){res.end('<p>'+'x'.repeat(10_001)+'</p>');return;}
  if(req.url?.includes('ai-budget')){
   res.end('<p>'+'\\'.repeat(10_000)+'</p>'+Array.from({length:4},(_,i)=>'<a href="/product-ai-budget-'+i+'">Menu</a>').join(''));return;
  }
  if(req.url==='/text')res.end('<p>Merchant meal costs USD 42</p>');
  else res.end('<script type="application/ld+json">'+JSON.stringify(product)+'</script>'+
   Array.from({length:8},(_,i)=>'<a href="/product/'+i+'">Menu</a>').join(''));
 });
 await new Promise<void>(resolve=>server.listen(0,'127.0.0.1',resolve));
 base='http://merchant.example:'+(server.address() as AddressInfo).port;
});
afterAll(async()=>{await new Promise<void>((resolve,reject)=>server.close(error=>error?reject(error):resolve()));});
beforeEach(()=>{
 hits=[];headers=[];robots='User-agent: *\nAllow: /';robotsStatus=200;robotsType='text/plain';
 destination.mockReset();destination.mockResolvedValue({address:'127.0.0.1',family:4});
 createMessage.mockReset();
});
describe('bounded catalogue GET transport against an owned loopback fixture',()=>{
 it('pins the validated address while retaining merchant Host and sends no credentials',async()=>{
  const fetcher=createCatalogFetcher(base,new AbortController().signal);
  expect((await fetcher.page(base+'/product')).status).toBe(200);
  expect(destination).toHaveBeenCalledWith(base+'/robots.txt');
  expect(destination).toHaveBeenCalledWith(base+'/product');
  expect(hits).toEqual(['/robots.txt','/product']);
  expect(headers[1].host).toBe(new URL(base).host);expect(headers[1].authorization).toBeUndefined();expect(headers[1].cookie).toBeUndefined();
 });
 it('obeys robots and refuses the target before a denied fetch',async()=>{
  robots='User-agent: *\nDisallow: /product';
  await expect(createCatalogFetcher(base,new AbortController().signal).page(base+'/product')).rejects.toThrow('does not permit');
  expect(hits).toEqual(['/robots.txt']);
 });
 it.each([401,403,500])('fails closed when robots returns %s',async status=>{
  robotsStatus=status;
  await expect(createCatalogFetcher(base,new AbortController().signal).page(base+'/product')).rejects.toThrow('robots');
  expect(hits).toEqual(['/robots.txt']);
 });
 it('permits absent robots but rejects an HTML challenge',async()=>{
  robotsStatus=404;await expect(createCatalogFetcher(base,new AbortController().signal).page(base+'/product')).resolves.toMatchObject({status:200});
  robotsStatus=200;robotsType='text/html';
  await expect(createCatalogFetcher(base,new AbortController().signal).page(base+'/product')).rejects.toThrow('robots');
 });
 it('blocks off-domain redirects before any destination lookup',async()=>{
  await expect(createCatalogFetcher(base,new AbortController().signal).page(base+'/offdomain')).rejects.toThrow('merchant website');
  expect(destination.mock.calls.every(([url])=>new URL(url).hostname==='merchant.example')).toBe(true);
 });
 it('enforces three redirects and revalidates every same-host hop',async()=>{
  await expect(createCatalogFetcher(base,new AbortController().signal).page(base+'/redirect0')).rejects.toThrow('too many');
  expect(hits.filter(x=>x.startsWith('/redirect'))).toHaveLength(4);
 });
 it('rejects oversized streamed bodies and compressed content',async()=>{
  await expect(createCatalogFetcher(base,new AbortController().signal).page(base+'/oversize')).rejects.toThrow('limits');
  await expect(createCatalogFetcher(base,new AbortController().signal).page(base+'/compressed')).rejects.toThrow('limits');
 });
 it('includes DNS resolution and network body work in cancellation',async()=>{
  destination.mockImplementation(()=>new Promise(()=>{}));
  await expect(createCatalogFetcher(base,AbortSignal.timeout(20)).page(base+'/product')).rejects.toThrow();
  expect(hits).toEqual([]);
  destination.mockResolvedValue({address:'127.0.0.1',family:4});
  await expect(createCatalogFetcher(base,AbortSignal.timeout(30)).page(base+'/slow')).rejects.toThrow('timed out');
 });
 it('applies robots and content-type validation to source images too',async()=>{
  robots='User-agent: *\nDisallow: /image';
  await expect(createCatalogFetcher(base,new AbortController().signal).image(base+'/image')).rejects.toThrow('does not permit');
  robots='User-agent: *\nAllow: /';
  await expect(createCatalogFetcher(base,new AbortController().signal).image(base+'/text')).rejects.toThrow('image');
 });

 it('rejects oversized robots and image bodies at their independent byte limits',async()=>{
  robots='x'.repeat(CATALOG_LIMITS.robotsBytes+1);
  await expect(createCatalogFetcher(base,new AbortController().signal).page(base+'/product')).rejects.toThrow('limits');
  robots='User-agent: *\nAllow: /';
  await expect(createCatalogFetcher(base,new AbortController().signal).image(base+'/image-large')).rejects.toThrow('limits');
 });
 it('refuses a crawl delay exceeding the request deadline rather than ignoring it',async()=>{
  robots='User-agent: *\nCrawl-delay: 60';
  await expect(createCatalogFetcher(base,new AbortController().signal).page(base+'/product')).rejects.toThrow('crawl delay');
  expect(hits).toEqual(['/robots.txt']);
 });

 it('uses structured data first, reads at most five pages and never calls AI',async()=>{
  const result=await extractCatalog(base+'/product');
  expect(result.pages_read).toBe(5);expect(result.warnings.join(' ')).toContain('partial catalogue');expect(result.candidates[0]).toMatchObject({name:'Fixture item',price:42});
  expect(hits.filter(x=>x!=='/robots.txt')).toHaveLength(5);expect(createMessage).not.toHaveBeenCalled();
 });
 it('uses a data-only AI fallback only for missing structured items',async()=>{
  vi.stubEnv('ANTHROPIC_API_KEY','fixture-not-a-real-key');
  createMessage.mockResolvedValue({stop_reason:'end_turn',content:[{type:'text',text:JSON.stringify([
   {kind:'service',name:'Reviewed haircut',price:42,currency:'USD',business_id:'foreign',is_active:true}])}]});
  const result=await extractCatalog(base+'/text');
  expect(result.candidates[0]).toMatchObject({kind:'service',method:'ai',price_confirmed:false});
  expect(result.candidates[0]).not.toHaveProperty('business_id');expect(result.candidates[0]).not.toHaveProperty('is_active');
  expect(createMessage.mock.calls[0][0].tools).toBeUndefined();
  vi.unstubAllEnvs();
 });
 it('rejects malformed or incomplete AI output without a partial result',async()=>{
  vi.stubEnv('ANTHROPIC_API_KEY','fixture-not-a-real-key');
  createMessage.mockResolvedValue({stop_reason:'max_tokens',content:[{type:'text',text:'[]'}]});
  await expect(extractCatalog(base+'/text')).rejects.toThrow('incomplete');
  createMessage.mockResolvedValue({stop_reason:'end_turn',content:[{type:'text',text:'not JSON'}]});
  await expect(extractCatalog(base+'/text')).rejects.toThrow('verified');
  vi.unstubAllEnvs();
 });
 it('discloses global candidate overflow across individually complete pages with an empty final queue',async()=>{
  const result=await extractCatalog(base+'/menu-overflow');
  expect(result.pages_read).toBe(2);expect(result.candidates).toHaveLength(50);
  expect(result.warnings.join(' ')).toContain('partial catalogue');expect(createMessage).not.toHaveBeenCalled();
 });
 it.each(['/text-long','/menu-ai-budget'])('discloses clipped AI source text and preserves valid bounded JSON for %s',async path=>{
  vi.stubEnv('ANTHROPIC_API_KEY','fixture-not-a-real-key');
  try{
   createMessage.mockResolvedValue({stop_reason:'end_turn',content:[{type:'text',text:JSON.stringify([{name:'Bounded item',price:42,currency:'USD'}])}]});
   const result=await extractCatalog(base+path);
   expect(result.warnings.join(' ')).toContain('source text was omitted');
   const content=createMessage.mock.calls[0][0].messages[0].content;
   expect(content.length).toBeLessThanOrEqual(55_000);expect(()=>JSON.parse(content)).not.toThrow();
   expect(JSON.parse(content).length).toBeGreaterThan(0);
  }finally{vi.unstubAllEnvs();}
 });

});
