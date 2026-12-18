import { beforeEach, afterEach, describe, expect, it, vi } from 'vitest';
import { NextRequest, NextResponse } from 'next/server';

const h = vi.hoisted(() => ({
  auth: vi.fn(), rpc: vi.fn(), signedUpload: vi.fn(), signDownload: vi.fn(), identity: vi.fn(),
}));
vi.mock('@/lib/api-auth', () => ({ authenticateRequest: h.auth }));
vi.mock('@/lib/genuine/storage', () => ({
  createVerifyStorage: () => ({ identity: h.identity }),
  resumableUploadEndpoint: () => 'https://example.storage.supabase.co/storage/v1/upload/resumable',
}));
import { GET, POST } from '@/app/api/genuine-check/route';

const businessId = '10000000-0000-4000-8000-000000000001';
const foreign = '10000000-0000-4000-8000-000000000002';
const userId = '20000000-0000-4000-8000-000000000001';
const lineId = '30000000-0000-4000-8000-000000000001';
const batchId = '40000000-0000-4000-8000-000000000001';
const exportId = '50000000-0000-4000-8000-000000000001';
const requestId = '60000000-0000-4000-8000-000000000001';
const owner = { active_contract: true, has_history: true, owner: true, can_create_line: true, can_generate: true, can_manage_existing: true, can_export: true };
const manager = { ...owner, owner: false, can_generate: false, can_export: false };
let access: typeof owner | null;
const values = new Map<string, unknown>();
const calls: string[] = [];
const get = (op: string, params: Record<string, string> = {}, cookie?: string) => new NextRequest(
  'https://local.test/api/genuine-check?' + new URLSearchParams({ businessId, op, ...params }),
  cookie ? { headers: { cookie } } : undefined,
);
const post = (op: string, body: Record<string, unknown> = {}, cookie?: string) => new NextRequest('https://local.test/api/genuine-check', {
  method: 'POST', headers: { 'content-type': 'application/json', ...(cookie ? { cookie } : {}) },
  body: JSON.stringify({ businessId, op, ...body }),
});
beforeEach(() => {
  vi.stubEnv('WAAIIO_VERIFY_ENABLED', 'true');
  vi.stubEnv('WAAIIO_VERIFY_MAINTENANCE_ENABLED','true');
  access = owner; values.clear(); calls.length = 0;
  values.set('svc_genuine_rollout_649',true);
  values.set('svc_genuine_confirm_upload_grant_649',true);
  h.auth.mockReset().mockResolvedValue({ user: { id: userId }, service: { rpc: h.rpc, storage: { from: () => ({ createSignedUploadUrl: h.signedUpload, createSignedUrl: h.signDownload }) } } });
  h.rpc.mockReset().mockImplementation(async (name: string, args: Record<string, unknown>) => {
    calls.push(name);
    if (name === 'svc_genuine_access_645') return { data: args.p_business_id === businessId && args.p_actor === userId ? access : null, error: null };
    return { data: values.get(name) ?? null, error: null };
  });
  h.signedUpload.mockReset().mockResolvedValue({ data: { token: 'test-only-token' }, error: null });
  h.signDownload.mockReset().mockImplementation(async () => {
    calls.push('sign'); return { data: { signedUrl: 'https://local.test/private-link' }, error: null };
  });
  h.identity.mockReset().mockResolvedValue({ bytes: 123, version: '"strong-etag"' });
});
afterEach(() => vi.unstubAllEnvs());

describe('Verify merchant HTTP authority', () => {
  it('is inert by default before auth or service access', async () => {
    vi.stubEnv('WAAIIO_VERIFY_ENABLED', 'false');
    expect((await GET(get('access'))).status).toBe(404);
    expect(h.auth).not.toHaveBeenCalled();
    expect(h.rpc).not.toHaveBeenCalled();
  });
  it('requires both deployment readiness and durable rollout before merchant operations',async()=>{
    vi.stubEnv('WAAIIO_VERIFY_MAINTENANCE_ENABLED','false');
    expect((await GET(get('access'))).status).toBe(404);
    expect(h.auth).not.toHaveBeenCalled();
    vi.stubEnv('WAAIIO_VERIFY_MAINTENANCE_ENABLED','true');
    values.set('svc_genuine_rollout_649',false);
    expect((await POST(post('upload_token',{lineId,batchId}))).status).toBe(404);
    expect(calls).toEqual(['svc_genuine_rollout_649']);
    expect(h.signedUpload).not.toHaveBeenCalled();
  });
  it('does not return a newly signed upload token after durable rollout pause',async()=>{
    const path=businessId+'/'+batchId+'/source.csv';
    values.set('svc_genuine_upload_grant_649',{object_path:path,token_valid_until:new Date(Date.now()+7500000).toISOString(),deadline:new Date(Date.now()+86400000).toISOString()});
    h.signedUpload.mockImplementationOnce(async()=>{
      values.set('svc_genuine_rollout_649',false);
      values.set('svc_genuine_confirm_upload_grant_649',false);
      return {data:{token:'private-paused-token'},error:null};
    });
    const denied=await POST(post('upload_token',{lineId,batchId}));
    expect(denied.status).toBe(403);
    expect(await denied.text()).not.toContain('private-paused-token');
    expect(calls.at(-1)).toBe('svc_genuine_confirm_upload_grant_649');
  });
  it('rejects unauthenticated, impersonating, foreign and never-contracted tenants', async () => {
    h.auth.mockResolvedValueOnce(NextResponse.json({ error: 'unauthorized' }, { status: 401 }));
    expect((await GET(get('access'))).status).toBe(401);
    expect((await POST(post('void_line', { lineId, generation: 0, archive: true }, 'impersonate_business_id=forbidden'))).status).toBe(403);
    expect((await GET(get('lines', { businessId: foreign }))).status).toBe(403);
    access = null;
    expect((await GET(get('lines'))).status).toBe(403);
    expect(calls).toEqual(['svc_genuine_rollout_649','svc_genuine_access_645','svc_genuine_rollout_649','svc_genuine_access_645']);
  });
  it('scopes role-authorized reads and mutations to authenticated actor, tenant and exact resource', async () => {
    access = manager;
    values.set('svc_genuine_list_batches_646', []);
    expect((await GET(get('batches', { lineId }))).status).toBe(200);
    expect(h.rpc).toHaveBeenLastCalledWith('svc_genuine_list_batches_646', { p_business_id: businessId, p_actor: userId, p_line_id: lineId, p_after: null, p_limit: 50 });
    values.set('svc_genuine_create_line_649', lineId);
    const result = await POST(post('create_line', { actor: foreign, product_name: 'Product line', code_placement: 'visible', age_check: false, best_before_precision: 'month', best_before: '2028-02' }));
    expect(result.status).toBe(200);
    expect(h.rpc).toHaveBeenLastCalledWith('svc_genuine_create_line_649', expect.objectContaining({ p_actor: userId, p_business_id: businessId, p_best_before: '2028-02-29', p_precision: 'month' }));
    expect((await POST(post('admit_batch', { lineId, source: 'generated', rows: 1, requestId }))).status).toBe(403);
    expect((await POST(post('request_export', { lineId, requestId }))).status).toBe(403);
    expect((await POST(post('download_export', { lineId, exportId }))).status).toBe(403);
    expect(h.signDownload).not.toHaveBeenCalled();
  });
  it('revoked contract permits scoped masked history and safe void but no new work', async () => {
    access = { ...owner, active_contract: false, can_create_line: false, can_generate: false };
    values.set('svc_genuine_list_items_645', [{ id: requestId, display_suffix: '9876', status: 'void' }]);
    values.set('svc_genuine_void_batch_649', requestId);
    expect(await (await GET(get('items', { lineId, batchId }))).json()).toEqual({ data: [{ id: requestId, display_suffix: '9876', status: 'void' }] });
    expect((await POST(post('void_batch', { lineId, batchId }))).status).toBe(200);
    expect((await POST(post('admit_batch', { lineId, requestId, rows: 5, source: 'generated' }))).status).toBe(403);
    expect((await POST(post('create_line', { product_name: 'new', code_placement: 'hidden', age_check: false }))).status).toBe(403);
    values.set('svc_genuine_request_export_649', { export_id: exportId });
    expect((await POST(post('request_export', { lineId, batchId, requestId }))).status).toBe(200);
  });
  it('uses the locked bot-code admission guard and returns the existing support action for invalid code', async () => {
    values.set('svc_genuine_admit_batch_649', { error: 'bot_code_unavailable' });
    const refused = await POST(post('admit_batch', { lineId, source:'generated', rows:5, requestId }));
    expect(refused.status).toBe(409);
    expect(await refused.json()).toEqual({ error:'Contact Waaiio Support to set a valid WhatsApp name before adding Verify codes.', code:'bot_code_unavailable' });
    expect(h.rpc).toHaveBeenLastCalledWith('svc_genuine_admit_batch_649', { p_business_id: businessId, p_line_id: lineId, p_actor: userId, p_request_id: requestId, p_source:'generated', p_reserved_rows:5 });
    values.set('svc_genuine_admit_batch_649', { batch_id: batchId, replay:true });
    expect(await (await POST(post('admit_batch', { lineId, source:'generated', rows:5, requestId }))).json()).toEqual({ data:{ batch_id:batchId } });
  });
  it('bounds merchant command bodies and refuses non-JSON before any data operation', async () => {
    expect((await POST(post('create_line',{ product_name:'X'.repeat(9000) }))).status).toBe(400);
    const form = new NextRequest('https://local.test/api/genuine-check',{method:'POST',headers:{'content-type':'text/plain'},body:'{}'});
    expect((await POST(form)).status).toBe(400);
    expect(h.rpc).not.toHaveBeenCalled();
  });
  it('refuses blank or oversized declared CSV before admission and reads exact scoped batch status',async()=>{
    for(const bytes of [0,-1,1.5,1_290_000_259,undefined]){
      expect((await POST(post('admit_batch',{lineId,source:'uploaded',rows:1,bytes,requestId}))).status).toBe(400);
    }
    expect(calls).not.toContain('svc_genuine_admit_batch_649');
    values.set('svc_genuine_list_batches_646',[{id:batchId,status:'failed',phase:'failed_cleanup'}]);
    expect((await GET(get('batch_status',{lineId,batchId}))).status).toBe(200);
    expect(h.rpc.mock.lastCall?.[1]).toMatchObject({p_business_id:businessId,p_line_id:lineId,p_actor:userId,p_limit:1});
    values.set('svc_genuine_list_batches_646',[{id:lineId,status:'failed'}]);
    expect((await GET(get('batch_status',{lineId,batchId}))).status).toBe(403);
  });
  it('refuses arbitrary object path, signs no-upsert only after scoped upload grant', async () => {
    values.set('svc_genuine_upload_grant_649', { object_path: foreign + '/wrong.csv' });
    expect((await POST(post('upload_token', { lineId, batchId }))).status).toBe(403);
    expect(h.signedUpload).not.toHaveBeenCalled();
    const path = businessId + '/' + batchId + '/source.csv';
    values.set('svc_genuine_upload_grant_649', { object_path: path, token_valid_until: new Date(Date.now()+2*3600_000+5*60_000).toISOString(), deadline: new Date(Date.now()+7*86400_000).toISOString() });
    const response = await POST(post('upload_token', { lineId, batchId, path: 'ignored' }));
    expect(response.status).toBe(200);
    expect(response.headers.get('cache-control')).toBe('private, no-store');
    expect(h.signedUpload).toHaveBeenCalledWith(path, { upsert: false });
  });
  it('never releases a signed token whose durable DB envelope is too short or exhausted during signing', async () => {
    const path = businessId + '/' + batchId + '/source.csv';
    const start = Date.now();
    values.set('svc_genuine_upload_grant_649', {object_path:path,token_valid_until:new Date(start+2*3600_000).toISOString(),deadline:new Date(start+7*86400_000).toISOString()});
    expect((await POST(post('upload_token',{lineId,batchId}))).status).toBe(503);
    expect(h.signedUpload).not.toHaveBeenCalled();
    let now = start;
    const clock = vi.spyOn(Date,'now').mockImplementation(()=>now);
    try {
      values.set('svc_genuine_upload_grant_649',{object_path:path,token_valid_until:new Date(start+2*3600_000+5*60_000).toISOString(),deadline:new Date(start+7*86400_000).toISOString()});
      h.signedUpload.mockImplementationOnce(async()=>{now=start+4*60_000+45_000;return{data:{token:'late-private-token'},error:null};});
      const response=await POST(post('upload_token',{lineId,batchId}));
      expect(response.status).toBe(503);
      expect(await response.text()).not.toContain('late-private-token');
    } finally { clock.mockRestore(); }
  });
  it('finalizes only exact provider file identity, supports safe digest-bound replay without token renewal', async () => {
    const path = businessId + '/' + batchId + '/source.csv';
    const digest = 'a'.repeat(64);
    values.set('svc_genuine_upload_status_649', { phase: 'awaiting_upload', source_path: path });
    values.set('svc_genuine_finalize_upload_649', true);
    expect((await POST(post('finalize_upload', { lineId, batchId, bytes: 120, digest }))).status).toBe(400);
    expect((await POST(post('finalize_upload', { lineId, batchId, bytes: 123, digest }))).status).toBe(200);
    expect(h.rpc).toHaveBeenLastCalledWith('svc_genuine_finalize_upload_649', {
      p_business_id: businessId, p_actor: userId, p_line_id: lineId, p_batch_id: batchId,
      p_bytes: 123, p_digest: digest, p_object_version: '"strong-etag"',
    });
    h.identity.mockClear();
    values.set('svc_genuine_upload_status_649', { phase: 'validating', source_path: path, object_bytes: 123, object_digest: digest });
    expect((await POST(post('finalize_upload', { lineId, batchId, bytes: 123, digest }))).status).toBe(200);
    expect((await POST(post('finalize_upload', { lineId, batchId, bytes: 123, digest: 'b'.repeat(64) }))).status).toBe(409);
    expect(h.identity).not.toHaveBeenCalled();
    expect(calls).not.toContain('svc_genuine_upload_grant_649');
  });
  it('audits before signing, rechecks actual owner after signing, never releases denied or incomplete artifact link', async () => {
    const path = businessId + '/' + exportId + '/codes.csv';
    values.set('svc_genuine_export_status_645', { link_available: false });
    expect((await POST(post('download_export', { lineId, exportId }))).status).toBe(403);
    expect(h.signDownload).not.toHaveBeenCalled();
    values.set('svc_genuine_export_status_645', { link_available: true, expires_at: new Date(Date.now() + 10 * 60_000).toISOString() });
    values.set('svc_genuine_export_audit_link_649', { error: 'audit_denied' });
    expect((await POST(post('download_export', { lineId, exportId }))).status).toBe(403);
    expect(h.signDownload).not.toHaveBeenCalled();
    values.set('svc_genuine_export_audit_link_649', { audit_id: requestId, object_path: path });
    values.set('svc_genuine_export_confirm_link_649', false);
    const denied = await POST(post('download_export', { lineId, exportId }));
    expect(denied.status).toBe(403);
    expect(await denied.text()).not.toContain('private-link');
    expect(calls.slice(-3)).toEqual(['svc_genuine_export_audit_link_649', 'sign', 'svc_genuine_export_confirm_link_649']);
    values.set('svc_genuine_export_confirm_link_649', true);
    const allowed = await POST(post('download_export', { lineId, exportId }));
    expect(await allowed.json()).toEqual({ data: { url: 'https://local.test/private-link' } });
    expect(h.signDownload.mock.calls[0][1]).toBeLessThanOrEqual(600);
    expect(allowed.headers.get('cache-control')).toBe('private, no-store');
  });
  it('discards a delayed relative export URL outside its audited expiry without confirming',async()=>{
    const start=Date.now();let now=start;
    const clock=vi.spyOn(Date,'now').mockImplementation(()=>now);
    try{
      values.set('svc_genuine_export_status_645',{link_available:true,expires_at:new Date(start+600_000).toISOString()});
      values.set('svc_genuine_export_audit_link_649',{audit_id:requestId,object_path:businessId+'/'+exportId+'/codes.csv'});
      values.set('svc_genuine_export_confirm_link_649',true);
      h.signDownload.mockImplementationOnce(async()=>{now+=45_000;return{data:{signedUrl:'https://local.test/too-late'},error:null};});
      const response=await POST(post('download_export',{lineId,exportId}));
      expect(response.status).toBe(503);
      expect(await response.text()).not.toContain('too-late');
      expect(calls).not.toContain('svc_genuine_export_confirm_link_649');
    }finally{clock.mockRestore();}
  });
  it('sanitizes provider/SQL failures and never discloses transport details', async () => {
    values.set('svc_genuine_upload_status_649', { phase: 'awaiting_upload', source_path: businessId + '/' + batchId + '/source.csv' });
    h.identity.mockRejectedValueOnce(new Error('TEST_SECRET_RAW_CODE_TOKEN_VALUE'));
    const failed = await POST(post('finalize_upload', { lineId, batchId, bytes: 123, digest: 'a'.repeat(64) }));
    expect(failed.status).toBe(503);
    expect(await failed.text()).not.toContain('TEST_SECRET');
  });
});
