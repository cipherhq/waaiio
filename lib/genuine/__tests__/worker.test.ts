import { createHash } from 'crypto';
import type { SupabaseClient } from '@supabase/supabase-js';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { STAGING_APP_PROJECT_ID, STAGING_SUPABASE_URL } from '@/lib/staging-test-mode';
vi.hoisted(() => {
  process.env.TOKEN_ENCRYPTION_KEY = 'ab'.repeat(32);
  process.env.PROMO_HMAC_KEY = 'promo-key-mock-only-0000000000000';
  process.env.GENUINE_CODE_HMAC_KEY = 'genuine-code-key-mock-only-000000';
  process.env.GENUINE_PHONE_HMAC_KEY = 'genuine-phone-key-mock-only-00000';
});
import { runBatchJob, runExportJob, runOrphanExportJob, runOrphanImportJob, runVoidJob, printerCsvPart, exportPartPath } from '../worker';
import { decryptVerifyItem, encryptedRow } from '../crypto';
import { exportPath, importPath, VERIFY_EXPORTS, VERIFY_IMPORTS } from '../service';
import { VerifyStorageError, type VerifyStorage } from '../storage';

const business = '10000000-0000-4000-8000-000000000001';
const batch = '20000000-0000-4000-8000-000000000001';
const job = '30000000-0000-4000-8000-000000000001';
const token = '40000000-0000-4000-8000-000000000001';
const lease = () => new Date(Date.now() + 120_000).toISOString();
const stop = () => Date.now() + 30_000;
const sha = (data: Buffer) => createHash('sha256').update(data).digest('hex');
type Args = Record<string, any>;
function service(handler: (name: string, args: Args) => unknown) {
  const rpc = vi.fn(async (name: string, args: Args) => ({ data: handler(name, args), error: null }));
  return { client: { rpc } as unknown as SupabaseClient, rpc };
}
function memoryStorage() {
  const objects = new Map<string, Buffer>();
  const versions = new Map<string, string>();
  const key = (bucket: string, path: string) => bucket + '/' + path;
  const set = (bucket: string, path: string, bytes: Buffer) => {
    objects.set(key(bucket, path), Buffer.from(bytes));
    versions.set(key(bucket, path), '"immutable-' + sha(bytes) + '"');
  };
  let upload: Buffer<ArrayBufferLike> = Buffer.alloc(0);
  let finalPath = '', total = 0, lostPatch = false;
  const storage: VerifyStorage = {
    identity: vi.fn(async (bucket, path) => {
      const bytes = objects.get(key(bucket, path));
      if (!bytes) throw new VerifyStorageError('missing');
      return { bytes: bytes.length, version: versions.get(key(bucket, path))! };
    }),
    range: vi.fn(async (bucket, path, identity, start, end) => {
      const obj = objects.get(key(bucket, path));
      if (!obj || versions.get(key(bucket, path)) !== identity.version || obj.length !== identity.bytes) throw new VerifyStorageError('changed');
      return obj.subarray(start, end + 1);
    }),
    putPart: vi.fn(async (path, bytes) => {
      const old = objects.get(key(VERIFY_EXPORTS, path));
      if (old && !old.equals(bytes)) throw new VerifyStorageError('changed');
      if (!old) set(VERIFY_EXPORTS, path, bytes);
    }),
    remove: vi.fn(async (bucket, path) => { objects.delete(key(bucket, path)); }),
    beginArtifact: vi.fn(async (path, bytes) => {
      finalPath = path; total = bytes; upload = Buffer.alloc(0);
      return '/storage/v1/upload/resumable/mock-session';
    }),
    artifactOffset: vi.fn(async () => upload.length),
    appendArtifact: vi.fn(async (_locator, offset, bytes) => {
      expect(offset).toBe(upload.length);
      upload = Buffer.concat([upload, bytes]);
      if (upload.length === total) set(VERIFY_EXPORTS, finalPath, upload);
      if (lostPatch) { lostPatch = false; throw new VerifyStorageError('unavailable'); }
      return upload.length;
    }),
    abortArtifact: vi.fn(async () => true),
    unknownArtifactSessionGone: vi.fn(() => false),
    signedImportSessionGone: vi.fn(() => true),
    removeExportParts: vi.fn(async prefix => {
      for (const object of objects.keys()) if (object.startsWith(key(VERIFY_EXPORTS, prefix) + '/')) objects.delete(object);
      return true;
    }),
  };
  return { storage, objects, versions, set, key, loseNextPatch: () => { lostPatch = true; } };
}

function batchFixture(source: 'generated' | 'uploaded', file?: Buffer) {
  const store = memoryStorage();
  const path = importPath(business, batch);
  if (file) store.set(VERIFY_IMPORTS, path, file);
  const ctx: Args = {
    business_id: business, batch_id: batch, source, phase: source === 'generated' ? 'inserting' : 'validating',
    source_path: source === 'uploaded' ? path : null,
    object_bytes: file?.length ?? null, object_digest: file ? sha(file) : null,
    object_version: file ? store.versions.get(store.key(VERIFY_IMPORTS, path)) : null,
    reserved_rows: 1500, scan_cursor: 0, scan_byte: 0, scan_error_count: 0, scan_errors: [],
    discard_record_start:null,discard_offset:null,discard_state:null,discard_reason:null,
    scan_hash_offset: 0, scan_hash_state_hex: null, scan_hash_verified: false,
    insert_hash_offset: 0, insert_hash_state_hex: null, insert_hash_verified: false,
    insertion_cursor: 0, insertion_byte: 0, total_rows: 1500,
    maintenance_only: false, publishable: true, may_delete_upload: true, upload_token_valid_until: null,
  };
  const inserted: Args[] = [], validation: Args[] = [], failed: Args[] = [];
  let staleAfterInsert = false;
  let claimToken=token;
  const { client, rpc } = service((name, args) => {
    switch (name) {
      case 'svc_genuine_worker_claim_batch_649': return { batch_id: batch, lease_token: claimToken, lease_until: lease(), maintenance_only:false };
      case 'svc_genuine_worker_batch_context_649': return staleAfterInsert && inserted.length ? null : { ...ctx };
      case 'svc_genuine_worker_validate_chunk_649':
        expect(args.p_expected_cursor).toBe(ctx.scan_cursor);
        expect(args.p_expected_byte).toBe(ctx.scan_byte);
        if(args.p_rows.length===1&&args.p_rows[0].row_number===5_000_001){
          ctx.phase='failed_cleanup';return {advanced:true,state:'failed'};
        }
        validation.push(...args.p_rows);
        ctx.scan_cursor += args.p_rows.length; ctx.scan_byte = args.p_next_byte;
        ctx.scan_error_count += args.p_rows.filter((row: Args) => row.reason).length;
        ctx.scan_errors.push(...args.p_rows.filter((row: Args)=>row.reason).map((row: Args)=>({row:row.row_number,reason:row.reason})));
        return { advanced: true };
      case 'svc_genuine_worker_discard_progress_649': {
        expect(args.p_token).toBe(claimToken);
        expect(args.p_object_version).toBe(ctx.object_version);
        expect(args.p_record_start).toBe(ctx.scan_byte);
        expect(args.p_expected_offset).toBe(ctx.discard_offset??ctx.scan_byte);
        expect(args.p_expected_state).toBe(ctx.discard_state);
        if(args.p_terminal_structure){
          ctx.scan_error_count++;
          ctx.scan_errors.push({row:ctx.scan_cursor+1,reason:'invalid_csv'});
          failed.push({p_reason:'invalid_csv_structure',p_error_count:ctx.scan_error_count,p_errors:ctx.scan_errors});
          ctx.phase='failed_cleanup';
          return {advanced:true,state:'failed'};
        }
        if(args.p_boundary){
          ctx.scan_cursor++;ctx.scan_byte=args.p_next_offset;ctx.scan_error_count++;
          ctx.scan_errors.push({row:ctx.scan_cursor,reason:'invalid_csv'});
          validation.push({row_number:ctx.scan_cursor,reason:'invalid_csv'});
          ctx.discard_record_start=null;ctx.discard_offset=null;ctx.discard_state=null;ctx.discard_reason=null;
          return {advanced:true,state:'record_committed'};
        }
        ctx.discard_record_start=args.p_record_start;ctx.discard_offset=args.p_next_offset;ctx.discard_state=args.p_parser_state;ctx.discard_reason=args.p_reason;
        return {advanced:true,state:'discarding'};
      }
      case 'svc_genuine_worker_source_hash_checkpoint_649': {
        const prefix = args.p_phase === 'validating' ? 'scan' : 'insert';
        expect(args.p_object_version).toBe(ctx.object_version);
        expect(args.p_expected_offset).toBe(ctx[prefix + '_hash_offset']);
        ctx[prefix + '_hash_offset'] = args.p_next_offset;
        ctx[prefix + '_hash_state_hex'] = args.p_sha256_state_hex;
        if (args.p_final_digest) {
          expect(args.p_final_digest).toBe(ctx.object_digest);
          ctx[prefix + '_hash_verified'] = true;
        }
        return { advanced: true };
      }
      case 'svc_genuine_worker_finish_validation_649':
        expect(ctx.scan_hash_verified).toBe(true);
        if (ctx.scan_error_count) { ctx.phase = 'failed_cleanup'; return { state: 'failed' }; }
        ctx.phase = 'inserting'; ctx.total_rows = ctx.scan_cursor;
        return { state: 'inserting' };
      case 'svc_genuine_worker_insert_chunk_649':
        expect(args.p_expected_cursor).toBe(ctx.insertion_cursor);
        expect(args.p_expected_byte).toBe(ctx.insertion_byte);
        inserted.push(...args.p_rows); ctx.insertion_cursor += args.p_rows.length; ctx.insertion_byte = args.p_next_byte;
        return true;
      case 'svc_genuine_worker_complete_batch_649':
        if (source === 'uploaded') expect(ctx.insert_hash_verified).toBe(true);
        expect(ctx.insertion_cursor).toBe(ctx.total_rows);
        ctx.phase = 'completed_cleanup'; return { state: 'completed' };
      case 'svc_genuine_worker_fail_batch_649':
        failed.push(args); ctx.phase = 'failed_cleanup'; return true;
      case 'svc_genuine_worker_cleanup_batch_646':
        if (source === 'uploaded' && !args.p_object_deleted) return { done:false, storage_cleanup_pending:true };
        expect(args.p_object_deleted).toBe(source === 'uploaded');
        ctx.phase = 'completed'; return { done: true };
      default: throw new Error('Unexpected RPC ' + name);
    }
  });
  return { client, rpc, ctx, inserted, validation, failed, store,
    stale: () => { staleAfterInsert = true; }, reclaim: () => { staleAfterInsert = false; }, renew:(next:string)=>{claimToken=next;} };
}

describe('fenced batch worker', () => {
  it('generates bounded encrypted chunks, completes once and cleans up', async () => {
    const f = batchFixture('generated');
    expect(await runBatchJob(f.client, f.store.storage, stop(),false)).toBe('completed');
    expect(f.inserted).toHaveLength(1500);
    expect(f.rpc.mock.calls.filter(([name]) => name === 'svc_genuine_worker_insert_chunk_649').map(([,args]) => args.p_rows.length)).toEqual([1000,500]);
    expect(new Set(f.inserted.map(row => row.item_hash)).size).toBe(1500);
    expect(await runBatchJob(f.client, f.store.storage, stop(),false)).toBe('cleanup');
  });
  it('resumes generation from committed cursor after lost lease', async () => {
    const f = batchFixture('generated');
    f.stale();
    expect(await runBatchJob(f.client, f.store.storage, stop(),false)).toBe('yield');
    expect(f.inserted).toHaveLength(1000);
    f.reclaim();
    expect(await runBatchJob(f.client, f.store.storage, stop(),false)).toBe('completed');
    expect(f.inserted.map(row => row.row_number)).toEqual(Array.from({ length: 1500 }, (_, index) => index + 1));
  });
  it('validates and hashes immutable full file before encrypted insertion and verifies both passes', async () => {
    const f = batchFixture('uploaded', Buffer.from('code\r\n"ABC-234567890"\r\nDEF987654321\n'));
    expect(await runBatchJob(f.client, f.store.storage, stop(),false)).toBe('completed');
    expect(f.validation).toHaveLength(2);
    expect(f.validation.every(row => Object.keys(row).sort().join(',') === 'item_hash,promo_hash,row_number')).toBe(true);
    expect(f.inserted.map(row => decryptVerifyItem(row as ReturnType<typeof encryptedRow>))).toEqual(['ABC234567890','DEF987654321']);
    expect(JSON.stringify(f.validation)).not.toContain('ABC234567890');
    expect(f.ctx.scan_hash_verified && f.ctx.insert_hash_verified).toBe(true);
    expect(await runBatchJob(f.client, f.store.storage, stop(),false)).toBe('cleanup');
    expect(f.store.storage.remove).toHaveBeenCalledWith(VERIFY_IMPORTS, importPath(business, batch));
  });
  it('sends invalid-row ordinals only to durable summary, never inserts any part of invalid file', async () => {
    const f = batchFixture('uploaded', Buffer.from('code\ninvalid-sensitive-value\nDEF987654321\n"oops",bad\n'));
    expect(await runBatchJob(f.client, f.store.storage, stop(),false)).toBe('failed');
    expect(f.validation[0]).toEqual({ row_number: 1, reason: 'invalid_code' });
    expect(f.validation[2]).toEqual({ row_number: 3, reason: 'invalid_csv' });
    expect(JSON.stringify(f.validation)).not.toContain('invalid-sensitive-value');
    expect(f.inserted).toEqual([]);
  });
  it('resumes a long invalid record across new leases and hashes only committed bytes',async()=>{
    const f=batchFixture('uploaded',Buffer.from('code\n"'+ 'Z'.repeat(2*1024*1024)+'"\r\nABC234567890\nwrong\n'));
    let now=Date.now();
    const clock=vi.spyOn(Date,'now').mockImplementation(()=>now);
    const range=f.store.storage.range.bind(f.store.storage);
    f.store.storage.range=async(...args)=>{now+=10;return range(...args);};
    try{
      let leases=0,result='yield';
      while(result==='yield'&&leases<30){
        f.renew('lease-'+leases);
        result=await runBatchJob(f.client,f.store.storage,now+35,false);
        if(f.ctx.discard_record_start!==null){
          expect(f.ctx.scan_cursor).toBe(0);expect(f.ctx.scan_byte).toBe(5);expect(f.ctx.scan_hash_offset).toBe(0);
        }
        leases++;
      }
      expect(leases).toBeGreaterThan(2);expect(result).toBe('failed');
      expect(f.ctx.scan_errors).toEqual([{row:1,reason:'invalid_csv'},{row:3,reason:'invalid_code'}]);
      expect(f.ctx.scan_cursor).toBe(3);expect(f.ctx.scan_hash_verified).toBe(true);expect(f.inserted).toEqual([]);
    }finally{clock.mockRestore();}
  });
  it('uses one actual byte for the exact overflow sentinel without rescanning an oversized extra record',async()=>{
    const f=batchFixture('uploaded',Buffer.from('code\nX'));
    f.ctx.scan_cursor=5_000_000;f.ctx.scan_byte=5;
    expect(await runBatchJob(f.client,f.store.storage,stop(),false)).toBe('failed');
    expect(f.store.storage.range).toHaveBeenCalledWith(VERIFY_IMPORTS,importPath(business,batch),expect.any(Object),5,5);
    expect(f.rpc.mock.calls.find(([name])=>name==='svc_genuine_worker_validate_chunk_649')?.[1]).toMatchObject({
      p_expected_cursor:5_000_000,p_expected_byte:5,p_next_byte:6,p_rows:[{row_number:5_000_001,reason:'row_limit'}],
    });
  });
  it('reports known invalid ordinals and the unclosed record without guessing later lines',async()=>{
    const f=batchFixture('uploaded',Buffer.from('code\nwrong\n"unclosed\nvalid-looking-123'));
    expect(await runBatchJob(f.client,f.store.storage,stop(),false)).toBe('failed');
    expect(f.failed[0]).toMatchObject({p_reason:'invalid_csv_structure',p_error_count:2,p_errors:[{row:1,reason:'invalid_code'},{row:2,reason:'invalid_csv'}]});
    expect(f.inserted).toEqual([]);
  });
  it('refuses changed immutable source and never inserts', async () => {
    const f = batchFixture('uploaded', Buffer.from('code\nABC234567890\n'));
    f.store.set(VERIFY_IMPORTS, importPath(business, batch), Buffer.from('code\nXYZ234567890\n'));
    expect(await runBatchJob(f.client, f.store.storage, stop(),false)).toBe('failed');
    expect(f.failed[0].p_reason).toBe('object_changed');
    expect(f.inserted).toEqual([]);
  });
  it('refuses nonpublishable job, and does not delete upload before signed token expires', async () => {
    const f = batchFixture('uploaded', Buffer.from('code\nABC234567890\n'));
    f.ctx.publishable = false;
    expect(await runBatchJob(f.client, f.store.storage, stop(),false)).toBe('failed');
    expect(f.inserted).toEqual([]);
    expect(f.store.storage.remove).not.toHaveBeenCalled();
  });
});

function exportFixture() {
  const store = memoryStorage();
  const final = exportPath(business, job);
  // More than one 6MiB TUS patch, with unsynchronized manifest and 64-byte boundaries.
  const contents = Array.from({ length: 12 }, (_, index) => Buffer.alloc(600_001 + index, 65 + index));
  const expected = Buffer.concat(contents);
  const manifests = contents.map((bytes, i) => {
    store.set(VERIFY_EXPORTS, exportPartPath(business, job, i + 1), bytes);
    return { part_number: i + 1, object_bytes: bytes.length, object_digest: sha(bytes), deleted_at: null };
  });
  const state: Args = {
    expected_bytes: expected.length, object_path: final, provider_locator: null, provider_attempt_started_at: null,
    provider_dispatched_at:null,dispatch_rollout_revision:null,
    assembly_offset: 0, next_part: 1, assembly_part_offset: 0,
    verification_offset: 0, verification_next_part: 1, verification_part_offset: 0,
    verification_state_hex: null, object_version: null, verified_digest: null,
    manifest_complete: true, maintenance_only:false,
  };
  let completed = false, failed = false;
  let paused=false, pauseAfterPrepare=false, refuseReceipt=false, nullManifestOnce=false, loseReceiptAck=false;
  const { client, rpc } = service((name, a) => {
    switch (name) {
      case 'svc_genuine_worker_claim_export_649': return paused || a.p_maintenance_only ? null : { id: job, business_id: business, state: 'queued', owner_current: true, maintenance_only:false, expected_rows: 12000, exported_rows: 12000, part_count: manifests.length, lease_token: token, lease_until: lease(), expires_at: new Date(Date.now() + 3600_000).toISOString() };
      case 'svc_genuine_worker_export_assembly_context_649': return paused ? null : { ...state };
      case 'svc_genuine_worker_export_parts_649':
        if(nullManifestOnce){nullManifestOnce=false;return null;}
        return paused ? null : manifests.filter(part => part.part_number > a.p_after).slice(0, a.p_limit);
      case 'svc_genuine_worker_prepare_assembly_649': {
        if (paused) return {prepared:false};
        if (state.provider_attempt_started_at) return {prepared:true,replay:true,provider_attempt_started_at:state.provider_attempt_started_at};
        state.provider_attempt_started_at = new Date().toISOString();
        if(pauseAfterPrepare) paused=true;
        return {prepared:true,replay:false,provider_attempt_started_at:state.provider_attempt_started_at};
      }
      case 'svc_genuine_worker_dispatch_assembly_649':
        expect(a).toMatchObject({p_attempt_started_at:state.provider_attempt_started_at,p_object_path:final,p_expected_bytes:expected.length});
        if(paused || state.provider_dispatched_at) return {dispatched:false};
        state.provider_dispatched_at='2026-12-18T20:31:00.123456+00:00';
        state.dispatch_rollout_revision='9007199254740993';
        return {dispatched:true,provider_dispatched_at:state.provider_dispatched_at,dispatch_rollout_revision:state.dispatch_rollout_revision};
      case 'svc_genuine_worker_record_assembly_receipt_649':
        expect(a).toMatchObject({p_attempt_started_at:state.provider_attempt_started_at,p_dispatched_at:state.provider_dispatched_at,p_dispatch_rollout_revision:state.dispatch_rollout_revision,p_object_path:final,p_expected_bytes:expected.length});
        if(refuseReceipt) return false;
        state.provider_locator = a.p_provider_locator;
        if(loseReceiptAck){loseReceiptAck=false;throw new VerifyStorageError('unavailable');}
        return true;
      case 'svc_genuine_worker_advance_assembly_649':
        expect(a.p_expected_offset).toBe(state.assembly_offset);
        state.assembly_offset = a.p_next_offset; state.next_part = a.p_next_part; state.assembly_part_offset = a.p_next_part_offset; return true;
      case 'svc_genuine_worker_verify_assembly_649':
        expect(a.p_expected_offset).toBe(state.verification_offset);
        state.verification_offset = a.p_next_offset; state.verification_next_part = a.p_next_part; state.verification_part_offset = a.p_next_part_offset;
        state.verification_state_hex = a.p_sha256_state_hex; state.object_version = a.p_object_version;
        if (a.p_final_digest) state.verified_digest = a.p_final_digest;
        return true;
      case 'svc_genuine_worker_export_finish_649':
        expect(a.p_digest).toBe(sha(expected)); expect(a.p_bytes).toBe(expected.length); completed = true; return true;
      case 'svc_genuine_worker_export_fail_649': if(paused) return false; failed = true; return true;
      default: throw new Error('Unexpected RPC ' + name);
    }
  });
  return { client, rpc, store, state, expected, final, isComplete: () => completed, isFailed: () => failed,
    pause:(value:boolean)=>{paused=value;}, pauseAfterPrepare:()=>{pauseAfterPrepare=true;},
    refuseReceipt:()=>{refuseReceipt=true;}, nullManifestOnce:()=>{nullManifestOnce=true;}, loseReceiptAck:()=>{loseReceiptAck=true;},
  };
}

describe('fenced export assembly and cleanup', () => {
  afterEach(() => vi.unstubAllEnvs());

  it('exports the same canonical printer rows on staging with the staging QR origin', () => {
    vi.stubEnv('WAAIIO_ENVIRONMENT', 'staging');
    vi.stubEnv('VERCEL_PROJECT_ID', STAGING_APP_PROJECT_ID);
    vi.stubEnv('NEXT_PUBLIC_SUPABASE_URL', STAGING_SUPABASE_URL);
    vi.stubEnv('NEXT_PUBLIC_APP_URL', 'https://untrusted.example');
    const row = { item_id: batch, ...encryptedRow('ABC234567890', 1) };
    expect(printerCsvPart([row], 'TESTBIZ', true).toString()).toBe('code,qr_url\r\n"ABC234567890","https://staging.waaiio.com/m/TESTBIZ/v/ABC234567890"\r\n');
  });

  it('decrypts only worker rows and produces canonical printer format with checked hash/suffix', () => {
    vi.stubEnv('WAAIIO_ENVIRONMENT', 'production');
    const row = { item_id: batch, ...encryptedRow('ABC234567890', 1) };
    expect(printerCsvPart([row], 'TESTBIZ', true).toString()).toBe('code,qr_url\r\n"ABC234567890","https://waaiio.com/m/TESTBIZ/v/ABC234567890"\r\n');
    expect(() => printerCsvPart([{ ...row, item_hash: '0'.repeat(64) }], 'TESTBIZ', true)).toThrow();
    expect(() => printerCsvPart([row], 'invalid/path', true)).toThrow();
    expect(printerCsvPart([row], 'test-biz', false).toString()).toContain('/m/TEST-BIZ/v/ABC234567890');
    expect(printerCsvPart([row], 'a', false).toString()).toContain('/m/A/v/ABC234567890');
    expect(() => printerCsvPart([row], '---', true)).toThrow();
  });
  it('reconciles lost TUS acknowledgement, resumes full digest and finishes only canonical assembled bytes', async () => {
    const f = exportFixture();
    f.store.loseNextPatch();
    await expect(runExportJob(f.client, f.store.storage, stop(),false)).rejects.toThrow('Verify storage unavailable');
    expect(f.state.assembly_offset).toBe(0);
    expect(await runExportJob(f.client, f.store.storage, stop(),false)).toBe('complete');
    expect(f.isComplete()).toBe(true);
    expect(f.store.objects.get(f.store.key(VERIFY_EXPORTS, f.final))?.equals(f.expected)).toBe(true);
    expect(f.state.verified_digest).toBe(sha(f.expected));
    expect(f.store.storage.beginArtifact).toHaveBeenCalledTimes(1);
    expect(f.store.storage.appendArtifact).toHaveBeenCalledTimes(2);
  });
  it('fails closed on unknown POST acknowledgement rather than creating duplicate session', async () => {
    const f = exportFixture();
    f.state.provider_attempt_started_at = new Date().toISOString();
    f.state.provider_dispatched_at = new Date().toISOString();
    expect(await runExportJob(f.client, f.store.storage, stop(),false)).toBe('failed');
    expect(f.store.storage.beginArtifact).not.toHaveBeenCalled();
    expect(f.isFailed()).toBe(true);
  });
  it('resumes a prepared but provably unsent POST after pause without re-preparing',async()=>{
    const f=exportFixture();f.pauseAfterPrepare();
    expect(await runExportJob(f.client,f.store.storage,stop(),false)).toBe('yield');
    expect(f.state.provider_attempt_started_at).not.toBeNull();
    expect(f.state.provider_dispatched_at).toBeNull();
    expect(f.store.storage.beginArtifact).not.toHaveBeenCalled();
    f.pause(false);
    expect(await runExportJob(f.client,f.store.storage,stop(),false)).toBe('complete');
    expect(f.rpc.mock.calls.filter(([name])=>name==='svc_genuine_worker_prepare_assembly_649')).toHaveLength(1);
    expect(f.store.storage.beginArtifact).toHaveBeenCalledTimes(1);
  });
  it('records the known successful POST while paused and resumes the same session once',async()=>{
    const f=exportFixture();
    const begin=f.store.storage.beginArtifact;
    const original=vi.mocked(begin).getMockImplementation()!;
    vi.mocked(begin).mockImplementationOnce(async(...args)=>{const locator=await original(...args);f.pause(true);return locator;});
    expect(await runExportJob(f.client,f.store.storage,stop(),false)).toBe('yield');
    expect(f.state.provider_locator).toBe('/storage/v1/upload/resumable/mock-session');
    expect(f.store.storage.abortArtifact).not.toHaveBeenCalled();
    expect(f.store.storage.appendArtifact).not.toHaveBeenCalled();
    f.pause(false);
    expect(await runExportJob(f.client,f.store.storage,stop(),false)).toBe('complete');
    expect(f.store.storage.beginArtifact).toHaveBeenCalledTimes(1);
  });
  it('retries an uncertain receipt acknowledgement with identical arguments and preserves the recorded session',async()=>{
    const f=exportFixture();f.loseReceiptAck();
    expect(await runExportJob(f.client,f.store.storage,stop(),false)).toBe('complete');
    const receipts=f.rpc.mock.calls.filter(([name])=>name==='svc_genuine_worker_record_assembly_receipt_649');
    expect(receipts).toHaveLength(2);
    expect(receipts[0]).toEqual(receipts[1]);
    expect(f.store.storage.beginArtifact).toHaveBeenCalledTimes(1);
    expect(f.store.storage.abortArtifact).not.toHaveBeenCalled();
  });
  it('aborts only the exact newly created locator on a proven receipt refusal',async()=>{
    const f=exportFixture();f.refuseReceipt();
    expect(await runExportJob(f.client,f.store.storage,stop(),false)).toBe('yield');
    expect(f.state.provider_locator).toBeNull();
    expect(f.store.storage.abortArtifact).toHaveBeenCalledWith('/storage/v1/upload/resumable/mock-session');
    expect(f.store.storage.appendArtifact).not.toHaveBeenCalled();
    expect(await runExportJob(f.client,f.store.storage,stop(),false)).toBe('failed');
    expect(f.store.storage.beginArtifact).toHaveBeenCalledTimes(1);
  });
  it('yields on a null manifest fence even when rollout has resumed before failure handling',async()=>{
    const f=exportFixture();f.nullManifestOnce();
    expect(await runExportJob(f.client,f.store.storage,stop(),false)).toBe('yield');
    expect(f.isFailed()).toBe(false);
    expect(f.rpc.mock.calls.some(([name])=>name==='svc_genuine_worker_export_fail_649')).toBe(false);
    expect(await runExportJob(f.client,f.store.storage,stop(),false)).toBe('complete');
    expect(f.store.storage.beginArtifact).toHaveBeenCalledTimes(1);
  });
  it('fails if completed artifact bytes diverge from committed manifest', async () => {
    const f = exportFixture();
    f.state.provider_locator = '/storage/v1/upload/resumable/mock';
    f.state.assembly_offset = f.expected.length;
    const tampered = Buffer.from(f.expected); tampered[0] ^= 1;
    f.store.set(VERIFY_EXPORTS, f.final, tampered);
    expect(await runExportJob(f.client, f.store.storage, stop(),false)).toBe('failed');
    expect(f.isComplete()).toBe(false);
    expect(f.isFailed()).toBe(true);
  });
  it('orphan registry does not acknowledge uncertain provider expiry; confirms deletion and prefix only when safe', async () => {
    const store = memoryStorage();
    const prepared='2026-12-17T01:00:00Z',dispatched='2026-12-18T01:00:00Z';
    let actualDispatch:string|null=dispatched;
    const { client, rpc } = service(name => {
      if (name === 'svc_genuine_worker_claim_orphan_assembly_649') return { export_id: job, business_id: business, object_path: exportPath(business, job), provider_locator: null, provider_attempt_started_at: prepared, provider_dispatched_at:actualDispatch, lease_token: token, lease_until: lease() };
      if (name === 'svc_genuine_worker_orphan_assembly_cleanup_646') return true;
      throw new Error('Unexpected RPC ' + name);
    });
    expect(await runOrphanExportJob(client, store.storage, stop())).toBe('cleanup_pending');
    expect(store.storage.remove).not.toHaveBeenCalled();
    expect(store.storage.unknownArtifactSessionGone).toHaveBeenCalledWith(dispatched);
    vi.mocked(store.storage.unknownArtifactSessionGone).mockReturnValue(true);
    expect(await runOrphanExportJob(client, store.storage, stop())).toBe('cleanup');
    expect(store.storage.removeExportParts).toHaveBeenCalledWith(exportPath(business, job).replace(/codes\.csv$/, 'parts'), expect.any(Number));
    expect(rpc).toHaveBeenLastCalledWith('svc_genuine_worker_orphan_assembly_cleanup_646', {
      p_export_id: job, p_token: token, p_session_gone: true, p_artifact_deleted: true, p_parts_deleted: true,
    });
    actualDispatch=null;
    vi.mocked(store.storage.unknownArtifactSessionGone).mockClear().mockReturnValue(false);
    expect(await runOrphanExportJob(client,store.storage,stop())).toBe('cleanup');
    expect(store.storage.unknownArtifactSessionGone).not.toHaveBeenCalled();
  });
  it('retains import cleanup duty until certified signed expiry and proves exact source absence before ack', async () => {
    const store=memoryStorage();
    const source=importPath(business,batch);
    const validUntil=new Date(Date.now()-60_000).toISOString();
    store.set(VERIFY_IMPORTS,source,Buffer.from('code\nABC234567890\n'));
    vi.mocked(store.storage.signedImportSessionGone).mockReturnValue(false);
    const { client,rpc }=service(name=>{
      if(name==='svc_genuine_worker_claim_orphan_import_646') return {batch_id:batch,business_id:business,source_path:source,upload_token_valid_until:validUntil,lease_token:token,lease_until:lease()};
      if(name==='svc_genuine_worker_orphan_import_cleanup_646') return true;
      throw new Error('Unexpected RPC '+name);
    });
    expect(await runOrphanImportJob(client,store.storage,stop())).toBe('cleanup_pending');
    expect(store.storage.remove).not.toHaveBeenCalled();
    expect(rpc).toHaveBeenCalledTimes(1);
    vi.mocked(store.storage.signedImportSessionGone).mockReturnValue(true);
    expect(await runOrphanImportJob(client,store.storage,stop())).toBe('cleanup');
    expect(store.storage.remove).toHaveBeenCalledWith(VERIFY_IMPORTS,source);
    expect(rpc).toHaveBeenLastCalledWith('svc_genuine_worker_orphan_import_cleanup_646',{p_batch_id:batch,p_token:token,p_object_deleted:true});
  });
  it('normal import cleanup refuses an active or uncertified signed session and waits for verified deletion',async()=>{
    const f=batchFixture('uploaded',Buffer.from('code\nABC234567890\n'));
    f.ctx.phase='completed_cleanup'; f.ctx.upload_token_valid_until=new Date(Date.now()+10_000).toISOString();
    vi.mocked(f.store.storage.signedImportSessionGone).mockReturnValue(false);
    expect(await runBatchJob(f.client,f.store.storage,stop(),false)).toBe('cleanup_pending');
    expect(f.store.storage.remove).not.toHaveBeenCalled();
    vi.mocked(f.store.storage.signedImportSessionGone).mockReturnValue(true);
    expect(await runBatchJob(f.client,f.store.storage,stop(),false)).toBe('cleanup');
    expect(f.store.storage.remove).toHaveBeenCalledWith(VERIFY_IMPORTS,importPath(business,batch));
  });
  it('void worker advances fenced cursor until complete', async () => {
    const { client, rpc } = service((name, a) => {
      if (name === 'svc_genuine_worker_claim_void_645') return { id: job, lease_token: token, lease_until: lease(), cursor_id: null };
      if (name === 'svc_genuine_worker_void_chunk_645') return a.p_expected_cursor === null ? { done: false, cursor: batch } : { done: true };
      throw new Error('Unexpected RPC ' + name);
    });
    expect(await runVoidJob(client, stop())).toBe('complete');
    expect(rpc).toHaveBeenLastCalledWith('svc_genuine_worker_void_chunk_645', { p_job_id: job, p_token: token, p_expected_cursor: batch });
  });
});
