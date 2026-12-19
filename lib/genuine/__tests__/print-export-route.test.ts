import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { NextRequest, NextResponse } from 'next/server';
import { PDFDocument } from 'pdf-lib';
import { buildVerifyUrl } from '../links';

const h=vi.hoisted(()=>({
  auth:vi.fn(),rpc:vi.fn(),identity:vi.fn(),range:vi.fn(),signed:vi.fn(),from:vi.fn(),eq:vi.fn(),botCode:vi.fn(),
}));
vi.mock('@/lib/api-auth',()=>({authenticateRequest:h.auth}));
vi.mock('@/lib/genuine/storage',()=>({
  createVerifyStorage:()=>({identity:h.identity,range:h.range}),
  resumableUploadEndpoint:()=> 'https://example.test/storage/v1/upload/resumable',
}));
import { POST } from '@/app/api/genuine-check/route';

const businessId='10000000-0000-4000-8000-000000000001';
const actor='20000000-0000-4000-8000-000000000001';
const lineId='30000000-0000-4000-8000-000000000001';
const batchId='40000000-0000-4000-8000-000000000001';
const exportId='50000000-0000-4000-8000-000000000001';
const auditId='60000000-0000-4000-8000-000000000001';
const foreign='70000000-0000-4000-8000-000000000001';
const path=businessId+'/'+exportId+'/codes.csv';
const bot='TEST-BIZ';
const code='ABC234567890';
const owner={active_contract:true,has_history:true,owner:true,can_create_line:true,can_generate:true,can_manage_existing:true,can_export:true};
let access:typeof owner|null;
let status:Record<string,unknown>|null;
let sourceLine:Record<string,unknown>;
let sourceBatch:Record<string,unknown>;
let bytes:Buffer;
let rollout:boolean;
let confirm:boolean;
let statusReads:number;
let lineReads:number;
let onFinalStatus:(()=>Record<string,unknown>|null)|null;
let onFinalLine:(()=>Record<string,unknown>)|null;

function post(params:Record<string,unknown>={}, cookie?:string) {
  return new NextRequest('https://local.test/api/genuine-check',{
    method:'POST',headers:{'content-type':'application/json',...(cookie?{cookie}:{})},
    body:JSON.stringify({op:'print_export',businessId,lineId,batchId,exportId,
      size:'medium',layout:'individual',paper:'a4',format:'pdf',count:1,...params}),
  });
}
function setCsv(url=buildVerifyUrl(bot,code)) {
  bytes=Buffer.from('code,qr_url\r\n"'+code+'","'+url+'"\r\n');
  h.identity.mockResolvedValue({bytes:bytes.length,version:'"immutable-etag"'});
}

beforeEach(()=>{
  vi.stubEnv('WAAIIO_VERIFY_ENABLED','true');vi.stubEnv('WAAIIO_VERIFY_MAINTENANCE_ENABLED','true');
  vi.stubEnv('WAAIIO_ENVIRONMENT','production');vi.stubEnv('TOKEN_ENCRYPTION_KEY','ca'.repeat(32));
  access={...owner};rollout=true;confirm=true;statusReads=0;lineReads=0;onFinalStatus=null;onFinalLine=null;
  status={id:exportId,line_id:lineId,batch_id:batchId,state:'complete',expected_rows:1,exported_rows:1,link_available:true,expires_at:new Date(Date.now()+600_000).toISOString()};
  sourceLine={id:lineId,code_placement:'hidden',status:'active'};
  sourceBatch={id:batchId,status:'completed',logical_void:false};
  h.identity.mockReset();setCsv();
  h.range.mockReset().mockImplementation(async(bucket:string,p:string,identity:{bytes:number;version:string},start:number,end:number)=>{
    expect(bucket).toBe('genuine-exports');expect(p).toBe(path);
    expect(identity.version).toBe('"immutable-etag"');expect(identity.bytes).toBe(bytes.length);
    expect(end-start+1).toBeLessThanOrEqual(1024*1024);
    return bytes.subarray(start,end+1);
  });
  h.botCode.mockReset().mockResolvedValue({data:{bot_code:bot},error:null});
  h.eq.mockReset().mockReturnValue({maybeSingle:h.botCode});
  h.from.mockReset().mockReturnValue({select:()=>({eq:h.eq})});
  h.signed.mockReset();
  h.auth.mockReset().mockResolvedValue({user:{id:actor},service:{
    rpc:h.rpc,from:h.from,storage:{from:()=>({createSignedUrl:h.signed})},
  }});
  h.rpc.mockReset().mockImplementation(async(name:string,args:Record<string,unknown>)=>{
    let data:unknown;
    switch(name){
      case 'svc_genuine_rollout_649':data=rollout;break;
      case 'svc_genuine_access_645': expect(args).toMatchObject({p_business_id:businessId,p_actor:actor});data=access;break;
      case 'svc_genuine_export_status_645': expect(args).toMatchObject({p_business_id:businessId,p_actor:actor,p_line_id:lineId,p_export_id:exportId}); data=++statusReads>1&&onFinalStatus?onFinalStatus():status;break;
      case 'svc_genuine_list_lines_645':expect(args).toMatchObject({p_business_id:businessId,p_actor:actor,p_limit:1}); data=[++lineReads>1&&onFinalLine?onFinalLine():sourceLine];break;
      case 'svc_genuine_list_batches_646':expect(args).toMatchObject({p_business_id:businessId,p_actor:actor,p_line_id:lineId,p_limit:1});data=[sourceBatch];break;
      case 'svc_genuine_export_audit_link_649':expect(args).toMatchObject({p_business_id:businessId,p_actor:actor,p_export_id:exportId});data={audit_id:auditId,object_path:path};break;
      case 'svc_genuine_export_confirm_link_649':expect(args).toMatchObject({p_business_id:businessId,p_actor:actor,p_export_id:exportId,p_audit_id:auditId});data=confirm;break;
      default:throw new Error('Unexpected RPC');
    }
    return {data,error:null};
  });
});
afterEach(()=>{vi.unstubAllEnvs();vi.restoreAllMocks();});

describe('private Verify print export HTTP authority',()=>{
  it('delivers a private PDF only after current owner, exact batch, immutable storage and audit confirmation; no signed URL',async()=>{
    const result=await POST(post());
    expect(result.status).toBe(200);
    expect(result.headers.get('cache-control')).toBe('private, no-store');
    expect(result.headers.get('content-type')).toBe('application/pdf');
    expect(result.headers.get('content-disposition')).toBe('attachment; filename="verify-labels.pdf"');
    expect(result.headers.get('X-Verify-Printed-Through')).toBe('1');
    expect(result.headers.get('X-Verify-Next-Cursor')).toBeNull();
    expect((await PDFDocument.load(await result.arrayBuffer())).getPageCount()).toBe(1);
    expect(h.eq.mock.calls).toEqual([['id',businessId],['id',businessId]]);
    expect(h.identity).toHaveBeenCalledTimes(2);
    expect(h.range).toHaveBeenCalledTimes(1);
    expect(h.rpc.mock.calls.at(-1)?.[0]).toBe('svc_genuine_export_confirm_link_649');
    expect(h.signed).not.toHaveBeenCalled();
  });
  it('allows historical owner print for completed voided and archived records after contract ends',async()=>{
    access={...owner,active_contract:false,can_generate:false,can_manage_existing:false};
    sourceLine.status='archived';sourceBatch.logical_void=true;
    expect((await POST(post({format:'png'}))).status).toBe(200);
    expect(h.signed).not.toHaveBeenCalled();
  });
  it('denies manager, impersonation, missing auth and rollout before private range reads',async()=>{
    access={...owner,owner:false};
    expect((await POST(post())).status).toBe(403);
    access={...owner};
    expect((await POST(post({},'impersonate_business_id='+businessId))).status).toBe(403);
    h.auth.mockResolvedValueOnce(NextResponse.json({error:'denied'},{status:401}));
    expect((await POST(post())).status).toBe(401);
    rollout=false;expect((await POST(post())).status).toBe(404);
    expect(h.range).not.toHaveBeenCalled();expect(h.identity).not.toHaveBeenCalled();
  });
  it('denies all-line, foreign, unavailable, expired and noncompleted export/batch relationships before storage access',async()=>{
    const initial={...status};
    for(const change of [{batch_id:null},{batch_id:foreign},{line_id:foreign},{id:foreign},{link_available:false},{state:'queued'},
      {exported_rows:0},{expires_at:new Date(Date.now()-1000).toISOString()}]){
      status={...initial,...change};
      expect((await POST(post())).status).toBe(403);
    }
    status=initial;sourceBatch.status='failed';
    expect((await POST(post())).status).toBe(403);
    sourceBatch.status='completed';sourceLine.id=foreign;
    expect((await POST(post())).status).toBe(403);
    expect(h.range).not.toHaveBeenCalled();
  });
  it('rejects foreign same-host merchant URLs, changed code URLs and invalid cursor without exposing private raw values',async()=>{
    for(const url of [buildVerifyUrl('FOREIGN-BIZ',code),buildVerifyUrl(bot,'ABC234567891'),'https://evil.example/m/TEST-BIZ/v/'+code]){
      setCsv(url);
      const response=await POST(post());expect(response.status).toBe(503);
      expect(await response.text()).not.toContain(code);
    }
    setCsv();
    const invalid=await POST(post({cursor:'forged-token'}));expect(invalid.status).toBe(400);
    expect(await invalid.text()).not.toContain('forged-token');
    expect(h.rpc.mock.calls.some(([name])=>name==='svc_genuine_export_confirm_link_649')).toBe(false);
  });
  it('returns a position-only continuation and allows the next exact row, never a signed URL',async()=>{
    bytes=Buffer.from('code,qr_url\r\n'+[code,'ABC234567891'].map(c=>`"${c}","${buildVerifyUrl(bot,c)}"\r\n`).join(''));
    h.identity.mockResolvedValue({bytes:bytes.length,version:'"immutable-etag"'});
    status={...status,expected_rows:2,exported_rows:2};
    const first=await POST(post());expect(first.status).toBe(200);
    const cursor=first.headers.get('X-Verify-Next-Cursor');expect(cursor).toBeTruthy();
    const second=await POST(post({cursor,format:'png'}));
    expect(second.status).toBe(200);expect(second.headers.get('content-type')).toBe('image/png');
    expect(second.headers.get('X-Verify-Printed-Through')).toBe('2');
    expect(second.headers.get('X-Verify-Next-Cursor')).toBeNull();
    expect(h.signed).not.toHaveBeenCalled();
  });
  it.each(['owner','identity','placement','expiry','rollout','confirmation'])(
    'withholds an already rendered response after %s changes',async(kind)=>{
      if(kind==='owner')onFinalStatus=()=>null;
      if(kind==='identity')h.identity.mockResolvedValueOnce({bytes:bytes.length,version:'"immutable-etag"'}).mockResolvedValueOnce({bytes:bytes.length,version:'"other-etag"'});
      if(kind==='placement')onFinalLine=()=>({...sourceLine,code_placement:'visible'});
      if(kind==='expiry')onFinalStatus=()=>({...status,expires_at:new Date(Date.now()-1000).toISOString()});
      if(kind==='rollout')h.range.mockImplementationOnce(async()=>{rollout=false;return bytes;});
      if(kind==='confirmation')confirm=false;
      const result=await POST(post());
      expect(result.status).toBe(403);expect(await result.text()).not.toContain(code);
      expect(h.range).toHaveBeenCalledOnce();
      if(kind!=='confirmation')expect(h.rpc.mock.calls.some(([name])=>name==='svc_genuine_export_confirm_link_649')).toBe(false);
      expect(h.signed).not.toHaveBeenCalled();
    });
});
