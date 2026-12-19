// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { PrintBatchLabels } from '@/components/genuine/PrintBatchLabels';
import { VerifyManager } from '@/components/genuine/VerifyManager';

const scope={businessId:'business',lineId:'line',batchId:'batch',exportId:'export',expectedRows:3,placement:'hidden' as const,disabled:false};
const cursor='e30.'+'a'.repeat(43);
const createObjectURL=vi.fn(()=> 'blob:https://example.test/private-download');
const revokeObjectURL=vi.fn();
let linkClick:ReturnType<typeof vi.spyOn>;
const fetchMock=vi.fn();

function downloadResponse(format:'pdf'|'png', printed:number, through:number, next:string|null) {
  const headers:Record<string,string>={
    'Content-Type':format==='pdf'?'application/pdf':'image/png',
    'X-Verify-Printed-Rows':String(printed),
    'X-Verify-Printed-Through':String(through),
  };
  if(next)headers['X-Verify-Next-Cursor']=next;
  return new Response('PRIVATE-SYNTHETIC-CODE',{headers});
}
function command(index:number) {
  return JSON.parse(String(fetchMock.mock.calls[index][1].body));
}

beforeEach(()=>{
  fetchMock.mockReset();createObjectURL.mockClear();revokeObjectURL.mockClear();
  vi.stubGlobal('fetch',fetchMock);
  vi.stubGlobal('URL', class extends URL {
    static createObjectURL=createObjectURL;
    static revokeObjectURL=revokeObjectURL;
  });
  linkClick=vi.spyOn(HTMLAnchorElement.prototype,'click').mockImplementation(()=>{});
  sessionStorage.clear();localStorage.clear();
});
afterEach(()=>{cleanup();vi.restoreAllMocks();vi.unstubAllGlobals();sessionStorage.clear();localStorage.clear();});

describe('private batch label downloads',()=>{
  it('provides physical preset and layout controls, sequential private PDF and individual QR download without storing raw codes',async()=>{
    render(<PrintBatchLabels {...scope}/>);
    expect(screen.getByText(/opaque scratch-off coating or seal/)).toBeTruthy();
    expect(screen.getByText(/actual size \(100%\)/)).toBeTruthy();
    fireEvent.change(screen.getByLabelText('Label size'),{target:{value:'small'}});
    fireEvent.change(screen.getByLabelText('PDF layout'),{target:{value:'individual'}});
    expect(screen.getByLabelText('Paper size')).toHaveProperty('disabled',true);
    fireEvent.change(screen.getByLabelText('Labels in next PDF (1–250)'),{target:{value:'2'}});
    let release!:(value:Response)=>void;
    fetchMock.mockReturnValueOnce(new Promise(resolve=>{release=resolve;}));
    fireEvent.click(screen.getByRole('button',{name:'Download next label PDF'}));
    expect(screen.getByText(/Preparing private download/)).toBeTruthy();
    expect(screen.getByRole('button',{name:'Download next QR image'})).toHaveProperty('disabled',true);
    expect(command(0)).toEqual({businessId:scope.businessId,lineId:scope.lineId,batchId:scope.batchId,exportId:scope.exportId,
      op:'print_export',size:'small',layout:'individual',paper:'a4',count:2,format:'pdf',cursor:null});
    await act(async()=>{release(downloadResponse('pdf',2,2,cursor));await Promise.resolve();});
    await screen.findByText(/2 of 3 codes prepared/);
    expect(linkClick).toHaveBeenCalledOnce();
    expect(createObjectURL).toHaveBeenCalledOnce();
    fetchMock.mockResolvedValueOnce(downloadResponse('png',1,3,null));
    fireEvent.click(screen.getByRole('button',{name:'Download next QR image'}));
    await screen.findByText(/3 of 3 codes prepared/);
    expect(command(1)).toMatchObject({cursor,count:1,format:'png',businessId:scope.businessId,batchId:scope.batchId});
    expect(screen.getByRole('button',{name:'Download next label PDF'})).toHaveProperty('disabled',true);
    expect(screen.queryByText('PRIVATE-SYNTHETIC-CODE')).toBeNull();
    expect(sessionStorage.length).toBe(0);expect(localStorage.length).toBe(0);
    fireEvent.click(screen.getByRole('button',{name:'Start over'}));
    await screen.findByText(/0 of 3 codes prepared/);
    expect(screen.getByRole('button',{name:'Download next label PDF'})).toHaveProperty('disabled',false);
  });

  it('aborts and discards a late download after the export scope changes',async()=>{
    let release!:(value:Response)=>void;
    fetchMock.mockReturnValueOnce(new Promise(resolve=>{release=resolve;}));
    const view=render(<PrintBatchLabels key="old" {...scope}/>);
    fireEvent.click(screen.getByRole('button',{name:'Download next label PDF'}));
    const signal=fetchMock.mock.calls[0][1].signal as AbortSignal;
    view.rerender(<PrintBatchLabels key="new" {...scope} exportId="other-export"/>);
    expect(signal.aborted).toBe(true);
    await act(async()=>{release(downloadResponse('pdf',3,3,null));await Promise.resolve();});
    expect(linkClick).not.toHaveBeenCalled();expect(createObjectURL).not.toHaveBeenCalled();
    expect(screen.getByText(/0 of 3 codes prepared/)).toBeTruthy();
  });

  it('cancels an in-progress download without advancing its cursor or delivering late bytes',async()=>{
    let release!:(value:Response)=>void;
    fetchMock.mockReturnValueOnce(new Promise(resolve=>{release=resolve;}));
    render(<PrintBatchLabels {...scope}/>);
    fireEvent.click(screen.getByRole('button',{name:'Download next label PDF'}));
    const signal=fetchMock.mock.calls[0][1].signal as AbortSignal;
    fireEvent.click(screen.getByRole('button',{name:'Cancel download'}));
    expect(signal.aborted).toBe(true);
    await act(async()=>{release(downloadResponse('pdf',3,3,null));await Promise.resolve();});
    expect(linkClick).not.toHaveBeenCalled();
    expect(screen.getByText(/0 of 3 codes prepared/)).toBeTruthy();
    fetchMock.mockResolvedValueOnce(downloadResponse('png',1,1,cursor));
    fireEvent.click(screen.getByRole('button',{name:'Download next QR image'}));
    await screen.findByText(/1 of 3 codes prepared/);
    expect(command(1).cursor).toBeNull();
  });

  it('withholds invalid response headers and shows actionable larger-label guidance without raw errors',async()=>{
    render(<PrintBatchLabels {...scope} placement="visible"/>);
    expect(screen.queryByText(/opaque scratch-off coating/)).toBeNull();
    fetchMock.mockResolvedValueOnce(new Response('PRIVATE-RAW-ERROR',{status:422}));
    fireEvent.click(screen.getByRole('button',{name:'Download next label PDF'}));
    await screen.findByText('Labels do not fit. Choose a larger label or fewer labels per file.');
    expect(screen.queryByText('PRIVATE-RAW-ERROR')).toBeNull();
    fetchMock.mockResolvedValueOnce(downloadResponse('pdf',2,2,'invalid'));
    fireEvent.click(screen.getByRole('button',{name:'Download next label PDF'}));
    await screen.findByText(/Printer labels unavailable/);
    expect(createObjectURL).not.toHaveBeenCalled();expect(linkClick).not.toHaveBeenCalled();
  });

  it('shows print controls only for owner batch-specific completed exports and preserves full CSV download for both scopes',async()=>{
    const access={active_contract:true,has_history:true,owner:true,can_create_line:true,can_generate:true,can_manage_existing:true,can_export:true};
    const line={id:'line',product_name:'Test product',batch_label:'Lot',made_on:null,made_at:null,best_before:null,
      best_before_precision:null,note:null,code_placement:'hidden',flag_threshold:2,age_check:false,status:'active',admission_generation:1};
    const batch={id:'batch',source:'generated',status:'completed',phase:'completed',total_rows:3,inserted_rows:3,
      error_count:0,error_rows:null,failure_reason:null,validation_cursor:0,scan_cursor:0,scan_error_count:0,insertion_cursor:3,logical_void:false};
    let exportBatch:string|null=null;
    let exportId='line-export';
    fetchMock.mockImplementation(async(url:string,init?:RequestInit)=>{
      const params=init?.method==='POST'?JSON.parse(String(init.body)):Object.fromEntries(new URL(url,'https://local.test').searchParams);
      let data:unknown;
      switch(params.op){
        case 'access':data=access;break;
        case 'lines':data=[line];break;
        case 'batches':data=[batch];break;
        case 'request_export':exportBatch=params.batchId||null;exportId=exportBatch?'batch-export':'line-export';data={export_id:exportId};break;
        case 'export_status':data={id:exportId,line_id:line.id,batch_id:exportBatch,state:'complete',expected_rows:3,exported_rows:3,expires_at:new Date(Date.now()+60_000).toISOString(),link_available:true};break;
        case 'download_export':data={url:'https://example.invalid/private-csv'};break;
        default:throw new Error('Unexpected operation '+params.op);
      }
      return new Response(JSON.stringify({data}),{headers:{'content-type':'application/json'}});
    });
    render(<VerifyManager businessId="business"/>);
    await screen.findByText('Choose Printer export on a completed batch to prepare its CSV and printable QR labels.');
    fireEvent.click(await screen.findByRole('button',{name:'Printer export'}));
    await screen.findByRole('heading',{name:'Print QR labels'});
    fireEvent.click(screen.getByRole('button',{name:'Download printer CSV'}));
    await waitFor(()=>expect(linkClick).toHaveBeenCalledOnce());
    expect(fetchMock.mock.calls.some(([,init])=>init?.method==='POST'&&JSON.parse(init.body).op==='download_export')).toBe(true);
    await waitFor(()=>expect(screen.getByRole('button',{name:'Export completed codes'})).toHaveProperty('disabled',false));
    fireEvent.click(screen.getByRole('button',{name:'Export completed codes'}));
    await waitFor(()=>expect(screen.queryByRole('heading',{name:'Print QR labels'})).toBeNull());
    expect(screen.getByRole('button',{name:'Download printer CSV'})).toBeTruthy();
    expect(createObjectURL).not.toHaveBeenCalled();
  });
});
