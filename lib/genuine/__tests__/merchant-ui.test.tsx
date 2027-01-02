// @vitest-environment jsdom
import { beforeEach, afterEach, describe, expect, it, vi } from 'vitest';
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { VerifyManager } from '@/components/genuine/VerifyManager';
import { TeamVerifyManager } from '@/components/genuine/TeamVerifyManager';
import { MAX_IMPORT_BYTES } from '../limits';
const uploads=vi.hoisted(()=>({hash:vi.fn(),upload:vi.fn()}));
vi.mock('../upload',()=>({hashVerifyFile:uploads.hash,uploadVerifyCsv:uploads.upload}));
import type { VerifyAccess, ProductLine, VerifyBatch, MaskedItem } from '../types';

const business = 'test-business';
const line: ProductLine = {
  id: 'line-1', product_name: 'Sample product', batch_label: 'March lot',
  made_on: '2026-03-01', made_at: 'Factory', best_before: '2027-02-28', best_before_precision: 'month',
  note: 'Keep sealed', code_placement: 'hidden', flag_threshold: 2, age_check: true,
  status: 'active', admission_generation: 4,
};
const completed: VerifyBatch = {
  id: 'batch-1', source: 'generated', status: 'completed', total_rows: 123, inserted_rows: 123,
  error_count: 0, error_rows: null, failure_reason: null, phase: 'completed',
  validation_cursor: 0, scan_cursor: 0, scan_error_count: 0, insertion_cursor: 123, logical_void: false,
};
const failed: VerifyBatch = {
  ...completed, id: 'batch-2', status: 'failed', phase: 'failed', error_count: 2, error_rows: [{ row: 1, reason: 'duplicate_code' }, { row: 2, reason: 'invalid_code' }], failure_reason: 'validation_failed',
};
const validating: VerifyBatch = {
  ...completed, id: 'batch-3', status: 'validating', phase: 'validating', scan_cursor: 500, total_rows: 1000,
};
const item: MaskedItem = { id: 'item-1', display_suffix: '1234', distinct_checkers: 1, status: 'active', review_state: 'none', flagged_at: null };
const owner: VerifyAccess = { active_contract: true, has_history: true, owner: true, can_create_line: true, can_generate: true, can_manage_existing: true, can_export: true };

let access: VerifyAccess | null;
let lines: ProductLine[];
let batches: VerifyBatch[];
let captured: Record<string,unknown>[];
let answerExport: 'queued' | 'complete';
let rejectBotCode: boolean;
let uploadFailed:boolean;
let batchStatus:VerifyBatch;
let delayedBatch: {businessId:string; lineId?:string; promise:Promise<VerifyBatch[]>} | null;
let delayedMutation: Promise<boolean> | null;
let delayedAdmission: Promise<{ batch_id: string }> | null;
let delayedStatus: { batchId: string; promise: Promise<VerifyBatch> } | null;
let admittedBatchId: string;
let batchesByLine: Map<string,VerifyBatch[]> | null;


beforeEach(() => {
  access = { ...owner }; lines = [line]; batches = [completed,failed,validating]; captured = [];
  answerExport = 'queued'; rejectBotCode = false;
  delayedBatch=null;delayedMutation=null;delayedAdmission=null;delayedStatus=null;admittedBatchId='new-batch';batchesByLine=null;uploadFailed=true;batchStatus={...completed,id:'new-batch',source:'uploaded',status:'pending',phase:'awaiting_upload'};
  uploads.hash.mockReset().mockResolvedValue('a'.repeat(64));
  uploads.upload.mockReset().mockImplementation(async(_file,_grant,_progress,state)=>{
    state.startAttempted=true;
    if(uploadFailed)throw new Error('uncertain provider POST');
    return 'a'.repeat(64);
  });
  sessionStorage.clear();
  vi.stubGlobal('confirm', () => true);
  vi.stubGlobal('fetch', vi.fn(async (url: string, init?: RequestInit) => {
    const mutation = init?.method === 'POST';
    const params: Record<string, unknown> = mutation ? JSON.parse(String(init.body)) :
      Object.fromEntries(new URL(url, 'https://local.test').searchParams);
    captured.push(params);
    let data: unknown;
    switch (params.op) {
      case 'access': if (!access) return { ok: false, status: 403, json: async () => ({ error: 'denied' }) }; data = access; break;
      case 'lines': data = lines; break;
      case 'batches': {
        const delayed=delayedBatch;
        if(delayed && delayed.businessId===params.businessId && (!delayed.lineId || delayed.lineId===params.lineId)){
          delayedBatch=null;data=await delayed.promise;break;
        }
        const list=batchesByLine?.get(String(params.lineId))||batches;
        const offset=params.after?list.findIndex(row=>row.id===params.after)+1:0;data=list.slice(offset,offset+50);break;
      }
      case 'batch_status': {
        const delayed=delayedStatus;
        if(delayed && delayed.batchId===params.batchId){delayedStatus=null;data=await delayed.promise;break;}
        data=params.batchId===batchStatus.id ? batchStatus : batches.find(row=>row.id===params.batchId);
        if(!data)return {ok:false,status:403,json:async()=>({error:'denied'})};
        break;
      }
      case 'upload_token': data={token:'mock',maxBytes:MAX_IMPORT_BYTES};break;
      case 'finalize_upload': if(uploadFailed)return {ok:false,status:503,json:async()=>({error:'pending'})};data=true;break;
      case 'items': data = [item]; break;
      case 'create_line': data = 'new-line'; break;
      case 'edit_line': data = true; break;
      case 'admit_batch': {
        if(rejectBotCode) return {ok:false,status:409,json:async()=>({error:'Contact Waaiio Support to set a valid WhatsApp name before adding Verify codes.',code:'bot_code_unavailable'})};
        // Match the generated admission's authoritative queued status, while
        // preserving the existing uploaded fixture and explicit batch states.
        if(params.source==='generated' && batchStatus.source==='uploaded') {
          batchStatus={...completed,id:admittedBatchId,status:'pending',phase:'inserting',
            total_rows:Number(params.rows),inserted_rows:0,insertion_cursor:0};
        }
        const delayed=delayedAdmission;delayedAdmission=null;
        data=delayed?await delayed:{batch_id:admittedBatchId};break;
      }
      case 'void_item': data = true; break;
      case 'void_batch': {
        const mutation=delayedMutation;delayedMutation=null;data=mutation?await mutation:true;break;
      }
      case 'void_line': data = true; break;
      case 'request_export': data = { export_id: 'export-1' }; break;
      case 'export_status': data = { id: 'export-1', state: answerExport, expected_rows: 123, exported_rows: answerExport === 'complete' ? 123 : 12, expires_at: new Date(Date.now() + 3600_000).toISOString(), link_available: answerExport === 'complete' }; break;
      default: return { ok: false, status: 400, json: async () => ({ error: 'unexpected' }) };
    }
    return { ok: true, status: 200, json: async () => ({ data }) };
  }));
});
afterEach(() => { cleanup(); vi.unstubAllGlobals(); sessionStorage.clear(); });

function manualPoll() {
  let callback:(()=>void)|undefined;
  const schedule=globalThis.setInterval.bind(globalThis);
  const cancel=globalThis.clearInterval.bind(globalThis);
  const intervals=vi.spyOn(globalThis,'setInterval').mockImplementation(((cb:()=>void,delay:number,...args:unknown[])=>{
    if(delay===5000){callback=cb;return -12345;}
    return schedule(cb,delay,...args);
  }) as typeof setInterval);
  const clear=vi.spyOn(globalThis,'clearInterval').mockImplementation((id)=>{if(id===-12345)return;cancel(id);});
  const tick=async()=>{await act(async()=>{callback?.();await Promise.resolve();});};
  // VerifyManager skips a poll while an earlier refresh is still settling, and that
  // refresh can settle after its rows have already rendered. A tick in that gap sends
  // nothing, exactly as the real 5-second timer would, and the page waits for the next
  // one. This ticks until a fresh first-page read (no page cursor) is sent after the
  // fixture change. Deeper page reads carry a cursor and never count. A refresh cycle that
  // is still running reads the same first page of the same, already updated fixture, so
  // either way the assertions that follow check what the next poll would show.
  const takenTick=async()=>{
    const start=captured.length;
    const taken=()=>captured.slice(start).some(c=>c.op==='batches'&&c.after===undefined);
    await waitFor(async()=>{if(!taken())await tick();expect(taken()).toBe(true);});
  };
  return { tick, takenTick, restore(){intervals.mockRestore();clear.mockRestore();} };
}
const windowRows=(count:number)=>Array.from({length:count},(_,i)=>({
  ...completed,id:'A'+String(i+1).padStart(3,'0'),total_rows:i+100,
}));
const pendingRow=(row:VerifyBatch,progress:number):VerifyBatch=>({...row,status:'validating',phase:'validating',scan_cursor:progress});
async function readyGenerateButton() {
  const generate=await screen.findByRole('button',{name:'Generate codes'});
  await waitFor(()=>expect(generate).toHaveProperty('disabled',false));
  return generate;
}

describe('rendered Verify merchant journeys', () => {
  it('renders real product form, month precision, threshold and explicit age', async () => {
    render(<VerifyManager businessId={business} />);
    await screen.findByText('Row 1 · duplicate code');
    fireEvent.click(screen.getByRole('button', { name: 'Edit' }));
    expect((screen.getByLabelText('Product name') as HTMLInputElement).value).toBe('Sample product');
    expect((screen.getByLabelText('Best-before precision') as HTMLSelectElement).value).toBe('month');
    expect((screen.getByLabelText('Best before') as HTMLInputElement).value).toBe('2027-02');
    expect((screen.getByLabelText('Require age confirmation') as HTMLInputElement).checked).toBe(true);
    fireEvent.change(screen.getByLabelText('Flag after distinct checkers'), { target: { value: '4' } });
    fireEvent.click(screen.getByRole('button', { name: 'Save product line' }));
    await waitFor(() => expect(captured.some(c => c.op === 'edit_line' && c.lineId === line.id && c.flag_threshold === 4 && c.age_check === true)).toBe(true));
  });
  it('shows masked item suffix with safe void action and bounded job errors/progress', async () => {
    render(<VerifyManager businessId={business} />);
    await screen.findByText('Row 1 · duplicate code');
    expect(screen.getByRole('progressbar', { name: 'Batch progress' }).getAttribute('value')).toBe('500');
    fireEvent.click(screen.getByRole('button', { name: 'View masked inventory' }));
    await screen.findByText('••••1234');
    expect(screen.queryByText('ABC234567890')).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: 'Void code ending 1234' }));
    await waitFor(() => expect(captured.some(c => c.op === 'void_item' && c.itemId === item.id && c.batchId === completed.id)).toBe(true));
  });
  it('shows actionable support guidance if merchant routing code cannot be frozen, and permits a safe later attempt', async () => {
    rejectBotCode = true;
    render(<VerifyManager businessId={business} />);
    const generate=await readyGenerateButton();
    fireEvent.click(generate);
    await screen.findByText('Contact Waaiio Support to set a valid WhatsApp name before adding Verify codes.');
    rejectBotCode=false;
    fireEvent.click(generate);
    await screen.findByText('Batch queued for processing.');
    const admissions=captured.filter(call=>call.op==='admit_batch');
    expect(admissions).toHaveLength(2);
    expect(admissions[1].requestId).not.toBe(admissions[0].requestId);
  });
  it('announces generation immediately, follows its exact admitted batch and reports the authoritative completed count', async () => {
    batches=windowRows(50);
    batchStatus={...completed,id:'new-batch',status:'pending',phase:'inserting',total_rows:8,inserted_rows:0,insertion_cursor:0};
    const poll=manualPoll();
    try {
      render(<VerifyManager businessId={business}/>);
      const generate=await readyGenerateButton();
      await screen.findByRole('button',{name:'Load more batches'});
      let finishAdmission!:(result:{batch_id:string})=>void;
      delayedAdmission=new Promise(resolve=>{finishAdmission=resolve;});
      fireEvent.click(generate);
      const status=document.getElementById(generate.getAttribute('aria-describedby')!);
      expect(status?.getAttribute('role')).toBe('status');
      expect(status?.getAttribute('aria-live')).toBe('polite');
      expect(status?.textContent).toBe('Starting code generation…');
      expect(generate).toHaveProperty('disabled',true);
      await act(async()=>{finishAdmission({batch_id:'new-batch'});await Promise.resolve();});
      await screen.findByText('Batch queued for processing.');
      await waitFor(()=>expect(generate).toHaveProperty('disabled',false));
      expect(captured.some(c=>c.op==='batch_status'&&c.batchId==='new-batch'&&c.businessId===business&&c.lineId===line.id)).toBe(true);
      expect(screen.getByRole('button',{name:'Load more batches'})).toBeTruthy();

      // The exact batch is visible on the refreshed page: no extra status call.
      batchStatus={...batchStatus,status:'inserting',inserted_rows:3,insertion_cursor:3};
      batches=[batchStatus,...batches];captured.length=0;await poll.takenTick();
      await screen.findByText('Generating codes: 3 of 8 processed.');
      expect(screen.getByRole('progressbar',{name:'Generation progress'}).getAttribute('value')).toBe('3');
      expect(screen.getByRole('progressbar',{name:'Generation progress'}).getAttribute('max')).toBe('8');
      expect(captured.some(c=>c.op==='batch_status'&&c.batchId==='new-batch')).toBe(false);
      // Displace it beyond the loaded page; only its exact scoped status is used.
      batches=batches.filter(row=>row.id!=='new-batch');
      batchStatus={...batchStatus,status:'completed',phase:'completed',inserted_rows:8,insertion_cursor:8};
      captured.length=0;await poll.takenTick();
      await screen.findByText('8 codes generated.');
      expect(screen.queryByRole('progressbar',{name:'Generation progress'})).toBeNull();
      expect(captured.some(c=>c.op==='batch_status'&&c.batchId==='new-batch')).toBe(true);
      expect(captured.filter(c=>c.op==='batches').map(c=>c.after)).toEqual([undefined]);
      expect(screen.getByRole('button',{name:'Load more batches'})).toBeTruthy();
      expect(generate).toHaveProperty('disabled',false);
    } finally { poll.restore(); }
  });
  it('keeps an uncertain generation admission idempotent on retry', async () => {
    batches=[];
    let rejectAdmission!:(reason:Error)=>void;
    delayedAdmission=new Promise((_resolve,reject)=>{rejectAdmission=reject;});
    render(<VerifyManager businessId={business}/>);
    const generate=await readyGenerateButton();
    fireEvent.click(generate);
    await screen.findByText('Starting code generation…');
    await act(async()=>{rejectAdmission(new Error('Network interrupted'));await Promise.resolve();});
    await screen.findByText('Could not confirm code generation. Please retry.');
    expect(generate).toHaveProperty('disabled',false);
    fireEvent.click(generate);
    await screen.findByText('Batch queued for processing.');
    const requests=captured.filter(c=>c.op==='admit_batch');
    expect(requests).toHaveLength(2);
    expect(requests[1].requestId).toBe(requests[0].requestId);
  });
  it('does not show another batch or poll an exact status after it is denied', async () => {
    batches=[];
    batchStatus={...completed,id:'some-other-batch',inserted_rows:99};
    const poll=manualPoll();
    try {
      render(<VerifyManager businessId={business}/>);
      fireEvent.click(await readyGenerateButton());
      await screen.findByText('Generation status is unavailable.');
      expect(screen.queryByText('99 codes generated.')).toBeNull();
      expect(captured.filter(c=>c.op==='batch_status'&&c.batchId==='new-batch')).toHaveLength(1);
      // No displayed pending row and denied exact tracking: do not read it again.
      captured.length=0;await poll.tick();
      expect(captured.some(c=>c.op==='batch_status'&&c.batchId==='new-batch')).toBe(false);
    } finally { poll.restore(); }
  });
  it('shows an authoritative generation failure near the button', async () => {
    batches=[];
    batchStatus={...failed,id:'new-batch',source:'generated',failure_reason:'generation_failed',inserted_rows:0};
    render(<VerifyManager businessId={business}/>);
    const generate=await readyGenerateButton();
    fireEvent.click(generate);
    await screen.findByText('Generation failed: generation failed.');
    expect(generate).toHaveProperty('disabled',false);
    expect(screen.queryByRole('progressbar',{name:'Generation progress'})).toBeNull();
  });
  it('lets a second generation start while the earlier exact progress request is pending', async () => {
    batches=[];
    batchStatus={...completed,id:'new-batch',status:'pending',phase:'inserting',total_rows:2,inserted_rows:0,insertion_cursor:0};
    let releaseStatus!:(value:VerifyBatch)=>void;
    delayedStatus={batchId:'new-batch',promise:new Promise(resolve=>{releaseStatus=resolve;})};
    render(<VerifyManager businessId={business}/>);
    const generate=await readyGenerateButton();
    fireEvent.click(generate);
    await screen.findByText('Batch admitted. Checking generation status…');
    await waitFor(()=>expect(captured.some(c=>c.op==='batch_status'&&c.batchId==='new-batch')).toBe(true));
    await waitFor(()=>expect(generate).toHaveProperty('disabled',false));
    admittedBatchId='second-batch';
    batchStatus={...completed,id:'second-batch',status:'completed',phase:'completed',total_rows:7,inserted_rows:7,insertion_cursor:7};
    fireEvent.click(generate);
    await waitFor(()=>expect(captured.filter(c=>c.op==='admit_batch')).toHaveLength(2));
    await act(async()=>{releaseStatus({...completed,id:'new-batch',total_rows:2,inserted_rows:2});await Promise.resolve();});
    await screen.findByText('7 codes generated.');
    expect(screen.queryByText('2 codes generated.')).toBeNull();
    const admits=captured.filter(c=>c.op==='admit_batch');
    expect(admits[1].requestId).not.toBe(admits[0].requestId);
  });
  it('discards a late generation admission after changing the product line', async () => {
    const other={...line,id:'line-2',product_name:'Other product'};
    lines=[line,other];batches=[];
    let release!:(result:{batch_id:string})=>void;
    delayedAdmission=new Promise(resolve=>{release=resolve;});
    render(<VerifyManager businessId={business}/>);
    fireEvent.click(await readyGenerateButton());
    await screen.findByText('Starting code generation…');
    fireEvent.click(screen.getByRole('button',{name:/Other product/}));
    await screen.findByRole('heading',{name:'Other product'});
    await act(async()=>{release({batch_id:'new-batch'});await Promise.resolve();});
    await waitFor(()=>expect(screen.getByRole('button',{name:'Generate codes'})).toHaveProperty('disabled',false));
    expect(screen.queryByText('Batch admitted. Checking generation status…')).toBeNull();
    expect(screen.queryByText('Batch queued for processing.')).toBeNull();
    expect(captured.some(c=>c.op==='batch_status'&&c.batchId==='new-batch'&&c.lineId===line.id)).toBe(false);
  });
  it('discards an in-flight exact generation status after switching businesses', async () => {
    batches=[];
    batchStatus={...completed,id:'new-batch',status:'pending',phase:'inserting',total_rows:2,inserted_rows:0,insertion_cursor:0};
    let releaseStatus!:(value:VerifyBatch)=>void;
    delayedStatus={batchId:'new-batch',promise:new Promise(resolve=>{releaseStatus=resolve;})};
    render(<TeamVerifyManager shops={[{id:'tenant-a',name:'Business A'},{id:'tenant-b',name:'Business B'}]}/>);
    fireEvent.click(await readyGenerateButton());
    await waitFor(()=>expect(captured.some(c=>c.op==='batch_status'&&c.businessId==='tenant-a')).toBe(true));
    fireEvent.change(screen.getByLabelText('Business'),{target:{value:'tenant-b'}});
    await readyGenerateButton();
    await act(async()=>{releaseStatus({...completed,id:'new-batch',total_rows:2,inserted_rows:2});await Promise.resolve();});
    expect(screen.queryByText('2 codes generated.')).toBeNull();
    expect(screen.queryByText('Batch admitted. Checking generation status…')).toBeNull();
    expect(captured.some(c=>c.op==='batch_status'&&c.businessId==='tenant-b')).toBe(false);
  });
  it('rejects zero and oversized CSV before hash, admission, or provider requests',async()=>{
    render(<VerifyManager businessId={business}/>);
    const field=await screen.findByLabelText(/Import CSV/);
    const submit=screen.getByRole('button',{name:'Upload codes'});
    for(const size of [0,MAX_IMPORT_BYTES+1]){
      const bad=new File([''],'codes.csv');Object.defineProperty(bad,'size',{value:size});
      fireEvent.change(field,{target:{files:[bad]}});
      fireEvent.click(submit);
      await screen.findByText('Choose a nonempty CSV within the upload size limit.');
      expect(uploads.hash).not.toHaveBeenCalled();
      expect(captured.some(c=>c.op==='admit_batch')).toBe(false);
    }
  });
  it('does not restart an uncertain provider session, and permits a new file after authoritative failed terminal status',async()=>{
    render(<VerifyManager businessId={business}/>);
    const field=await screen.findByLabelText(/Import CSV/);
    const submit=screen.getByRole('button',{name:'Upload codes'});
    fireEvent.change(field,{target:{files:[new File(['code\nABC234567890'],'one.csv')]}});
    fireEvent.click(submit);
    await screen.findByRole('button',{name:'Stop local upload attempt'});
    await waitFor(()=>expect(uploads.upload).toHaveBeenCalledTimes(1));
    await waitFor(()=>expect(submit).not.toHaveProperty('disabled',true));
    fireEvent.click(submit);
    await screen.findByText(/previous upload session could not be confirmed/i);
    expect(uploads.upload).toHaveBeenCalledTimes(1);
    batchStatus={...failed,id:'new-batch',source:'uploaded'};
    uploadFailed=false;
    fireEvent.change(field,{target:{files:[new File(['code\nDEF234567890'],'two.csv')]}});
    fireEvent.click(submit);
    await screen.findByText('Batch queued for processing.');
    const attempts=captured.filter(c=>c.op==='admit_batch');
    expect(attempts).toHaveLength(2);expect(attempts[0].requestId).not.toBe(attempts[1].requestId);
  });
  it.each([0,50])('keeps selected page-two batch and polls a pending batch on page %s',async(pendingIndex)=>{
    batches=Array.from({length:52},(_,i)=>({...completed,id:'batch-'+String(i).padStart(3,'0'),total_rows:i+1}));
    batches[pendingIndex]={...batches[pendingIndex],status:'validating',phase:'validating',scan_cursor:2};
    const poll=manualPoll();
    try{
      render(<VerifyManager businessId={business}/>);
      fireEvent.click(await screen.findByRole('button',{name:'Load more batches'}));
      await waitFor(()=>expect(screen.getAllByRole('button',{name:'View masked inventory'})).toHaveLength(51));
      const select=screen.getAllByRole('button',{name:'View masked inventory'}).at(-1)!;
      fireEvent.click(select);await screen.findByText('••••1234');
      batches[pendingIndex]={...batches[pendingIndex],scan_cursor:3};
      await poll.takenTick();
      await waitFor(()=>expect(screen.getByText(/validating · 3 processed/)).toBeTruthy());
      expect(screen.getAllByRole('button',{name:'View masked inventory'})).toHaveLength(51);
      expect(screen.getAllByRole('button',{name:'View masked inventory'}).at(-1)?.getAttribute('aria-pressed')).toBe('true');
    }finally{poll.restore();}
  });
  it('rebuilds both keyset pages after an insert preceding the old first-page boundary',async()=>{
    batches=windowRows(100);
    const boundary=batches[49].id;
    batches[49]=pendingRow(batches[49],21);
    const poll=manualPoll();
    try{
      render(<VerifyManager businessId={business}/>);
      await screen.findByText('validating · 21 processed');
      fireEvent.click(await screen.findByRole('button',{name:'Load more batches'}));
      await waitFor(()=>expect(screen.getAllByRole('button',{name:'View masked inventory'})).toHaveLength(99));
      const selected=screen.getAllByRole('button',{name:'View masked inventory'}).at(-1)!;
      fireEvent.click(selected);await screen.findByText('••••1234');
      batches=[{...completed,id:'A000',total_rows:999},...batches.map(row=>row.id===boundary?pendingRow(row,22):row)];
      captured.length=0;await poll.takenTick();
      await screen.findByText('validating · 22 processed');
      const pageReads=captured.filter(c=>c.op==='batches');
      expect(pageReads.map(c=>c.after)).toEqual([undefined,'A049']);
      expect(screen.getByRole('button',{name:'Load more batches'})).toBeTruthy();
      // A100 was selected and pushed beyond the loaded tail; its exact
      // masked status is retained without changing that tail.
      expect(captured.some(c=>c.op==='batch_status'&&c.batchId==='A100')).toBe(true);
      expect(screen.getAllByRole('button',{name:'View masked inventory'})).toHaveLength(100);
      expect(screen.getAllByRole('button',{name:'View masked inventory'}).at(-1)?.getAttribute('aria-pressed')).toBe('true');
    }finally{poll.restore();}
  });
  it('retains and polls a pending row displaced beyond the two-page tail, including after a deletion changes the boundary',async()=>{
    batches=windowRows(100);
    const last=batches[99].id;batches[99]=pendingRow(batches[99],31);
    const poll=manualPoll();
    try{
      render(<VerifyManager businessId={business}/>);
      fireEvent.click(await screen.findByRole('button',{name:'Load more batches'}));
      await screen.findByText('validating · 31 processed');
      batches=[{...completed,id:'A000',total_rows:999},...batches.map(row=>row.id===last?pendingRow(row,32):row)];
      captured.length=0;await poll.takenTick();
      await screen.findByText('validating · 32 processed');
      expect(captured.some(c=>c.op==='batch_status'&&c.batchId===last&&c.businessId===business&&c.lineId===line.id)).toBe(true);
      expect(screen.getByRole('button',{name:'Load more batches'})).toBeTruthy();
      expect(screen.getAllByRole('button',{name:'View masked inventory'})).toHaveLength(100);
      batches=batches.filter(row=>row.id!=='A001').map(row=>row.id===last?pendingRow(row,33):row);
      captured.length=0;await poll.takenTick();
      await screen.findByText('validating · 33 processed');
      expect(captured.filter(c=>c.op==='batches').map(c=>c.after)).toEqual([undefined,'A050']);
      expect(screen.getAllByRole('button',{name:'View masked inventory'})).toHaveLength(99);
      expect(captured.some(c=>c.op==='batch_status'&&c.batchId===last)).toBe(false);
    }finally{poll.restore();}
  });
  it('queues load more behind an in-flight poll and derives the new page from the refreshed first tail',async()=>{
    batches=windowRows(70);batches[0]=pendingRow(batches[0],41);
    const poll=manualPoll();
    try{
      render(<VerifyManager businessId={business}/>);
      await screen.findByText('validating · 41 processed');
      let release!:(rows:VerifyBatch[])=>void;
      delayedBatch={businessId:business,promise:new Promise(resolve=>{release=resolve;})};
      captured.length=0;
      // The initial refresh can still be settling when its rows first render.
      // Wait for the poll itself to consume the delayed request before clicking.
      await waitFor(async()=>{
        if(delayedBatch)await poll.tick();
        expect(delayedBatch).toBeNull();
        expect(captured.filter(c=>c.op==='batches').map(c=>c.after)).toEqual([undefined]);
      });
      fireEvent.click(screen.getByRole('button',{name:'Load more batches'}));
      // The load-more request is queued; it cannot independently use A050.
      expect(captured.filter(c=>c.op==='batches').map(c=>c.after)).toEqual([undefined]);
      batches=[{...completed,id:'A000',total_rows:999},...batches.map(row=>row.id==='A001'?pendingRow(row,42):row)];
      await act(async()=>{release(batches.slice(0,50));await Promise.resolve();});
      await waitFor(()=>expect(screen.getAllByRole('button',{name:'View masked inventory'})).toHaveLength(70));
      expect(captured.filter(c=>c.op==='batches').map(c=>c.after)).toEqual([undefined,undefined,'A049']);
      expect(screen.queryByRole('button',{name:'Load more batches'})).toBeNull();
    }finally{poll.restore();}
  });
  it('discards a delayed old-business page and makes no follow-on keyset calls for that old scope',async()=>{
    batches=windowRows(60);batches[0]=pendingRow(batches[0],51);
    const poll=manualPoll();
    try{
      render(<TeamVerifyManager shops={[{id:'tenant-a',name:'Business A'},{id:'tenant-b',name:'Business B'}]}/>);
      await screen.findByText('validating · 51 processed');
      fireEvent.click(screen.getByRole('button',{name:'Load more batches'}));
      await waitFor(()=>expect(screen.getAllByRole('button',{name:'View masked inventory'})).toHaveLength(59));
      let release!:(rows:VerifyBatch[])=>void;
      const old=batches.slice(0,50);
      delayedBatch={businessId:'tenant-a',promise:new Promise(resolve=>{release=resolve;})};
      captured.length=0;await poll.takenTick();
      batches=[{...pendingRow(completed,61),id:'B001',total_rows:777}];
      fireEvent.change(screen.getByLabelText('Business'),{target:{value:'tenant-b'}});
      await screen.findByText('validating · 61 processed');
      await act(async()=>{release(old);await Promise.resolve();});
      expect(screen.queryByText('validating · 51 processed')).toBeNull();
      expect(captured.filter(c=>c.op==='batches'&&c.businessId==='tenant-a').map(c=>c.after)).toEqual([undefined]);
      expect(screen.getByText('validating · 61 processed')).toBeTruthy();
    }finally{poll.restore();}
  });
  it('ignores a completed old-line mutation callback before it can replace the held current-line window',async()=>{
    const secondLine={...line,id:'line-2',product_name:'Second product',batch_label:null};
    lines=[line,secondLine];
    const firstBatch={...completed,id:'A001',total_rows:11};
    const secondBatch={...completed,id:'B001',total_rows:777};
    batchesByLine=new Map([[line.id,[firstBatch]],[secondLine.id,[secondBatch]]]);
    render(<VerifyManager businessId={business}/>);
    await screen.findByRole('button',{name:'Edit'});
    await waitFor(()=>expect(captured.filter(c=>c.op==='batches')).toEqual([expect.objectContaining({businessId:business,lineId:line.id})]));
    fireEvent.click(await screen.findByRole('button',{name:'View masked inventory'}));
    await screen.findByText('••••1234');
    let finishMutation!:(value:boolean)=>void;
    delayedMutation=new Promise(resolve=>{finishMutation=resolve;});
    fireEvent.click(screen.getByRole('button',{name:'Void batch'}));
    expect(captured.some(c=>c.op==='void_batch'&&c.lineId===line.id)).toBe(true);
    let finishSecondPage!:(rows:VerifyBatch[])=>void;
    delayedBatch={businessId:business,lineId:secondLine.id,promise:new Promise(resolve=>{finishSecondPage=resolve;})};
    captured.length=0;
    fireEvent.click(screen.getByRole('button',{name:/Second product/}));
    await waitFor(()=>expect(captured.some(c=>c.op==='batches'&&c.lineId===secondLine.id)).toBe(true));
    await act(async()=>{finishMutation(true);await Promise.resolve();});
    await screen.findByText('Inventory status updated.');
    expect(captured.some(c=>['batches','items'].includes(String(c.op))&&c.lineId===line.id)).toBe(false);
    await act(async()=>{finishSecondPage([secondBatch]);await Promise.resolve();});
    await screen.findByText(/generated · 777 codes/i);
    expect(screen.queryByText(/generated · 11 codes/i)).toBeNull();
    expect(screen.getAllByRole('button',{name:'View masked inventory'})).toHaveLength(1);
    fireEvent.click(screen.getByRole('button',{name:'View masked inventory'}));
    await screen.findByText('••••1234');
    expect(captured.some(c=>c.op==='items'&&c.lineId===secondLine.id&&c.batchId===secondBatch.id)).toBe(true);
  });
  it('manager sees edit and safe void yet cannot generate, import or export', async () => {
    access = { ...owner, owner: false, can_generate: false, can_export: false };
    render(<VerifyManager businessId={business} />);
    await screen.findByRole('button', { name: 'Edit' });
    expect(screen.getByRole('button', { name: 'Void current codes' })).toBeTruthy();
    expect(screen.queryByRole('button', { name: 'Generate codes' })).toBeNull();
    expect(screen.queryByRole('button', { name: 'Upload codes' })).toBeNull();
    expect(screen.queryByRole('button', { name: 'Printer export' })).toBeNull();
  });
  it('revoked owner still sees history, export and safe void but no new work', async () => {
    access = { ...owner, active_contract: false, can_create_line: false, can_generate: false };
    batches = [{ ...completed, logical_void: true }];
    answerExport = 'complete';
    render(<VerifyManager businessId={business} />);
    await screen.findByText(/Historical inventory is available/);
    expect(screen.queryByRole('button', { name: 'Create product line' })).toBeNull();
    expect(screen.queryByRole('button', { name: 'Generate codes' })).toBeNull();
    const printer = await screen.findByRole('button', { name: 'Printer export' });
    fireEvent.click(printer);
    await screen.findByRole('button', { name: 'Download printer CSV' });
    expect(screen.getByText(/Voided or archived codes/)).toBeTruthy();
    expect(sessionStorage.getItem('verify-export-' + business + '-' + line.id)).toBe('export-1');
  });
  it('recovers persisted opaque export ID and shows only complete artifact link action', async () => {
    answerExport = 'queued';
    sessionStorage.setItem('verify-export-' + business + '-' + line.id, 'export-1');
    render(<VerifyManager businessId={business} />);
    await screen.findByText(/queued · 12 of 123/);
    expect(screen.queryByRole('button', { name: 'Download printer CSV' })).toBeNull();
  });
  it('shows loading then inaccessible state with no ghost create/export controls', async () => {
    access = null;
    render(<VerifyManager businessId={business} />);
    expect(screen.getByRole('status').textContent).toContain('Loading');
    await screen.findByRole('alert');
    expect(screen.queryByRole('button', { name: 'Create product line' })).toBeNull();
    expect(screen.queryByRole('button', { name: 'Printer export' })).toBeNull();
  });
  it('team entry selects only server-authorized shops and renders shared role controls', async () => {
    access = { ...owner, owner: false, can_export: false };
    render(<TeamVerifyManager shops={[{ id: 'tenant-a', name: 'Business A' }, { id: 'tenant-b', name: 'Business B' }]} />);
    await screen.findByRole('button', { name: 'Edit' });
    fireEvent.change(screen.getByLabelText('Business'), { target: { value: 'tenant-b' } });
    await waitFor(() => expect(captured.some(c => c.op === 'access' && c.businessId === 'tenant-b')).toBe(true));
    expect(screen.queryByRole('button', { name: 'Printer export' })).toBeNull();
  });
});
