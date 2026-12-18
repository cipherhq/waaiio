import { createHash } from 'crypto';
import type { SupabaseClient } from '@supabase/supabase-js';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createVerifyStorage } from '../storage';
import { VERIFY_EXPORTS, VERIFY_IMPORTS } from '../service';
import { hashVerifyFile, uploadVerifyCsv } from '../upload';

const path = '10000000-0000-4000-8000-000000000001/20000000-0000-4000-8000-000000000001/source.csv';
const endpoint = 'https://example.storage.supabase.co/storage/v1/upload/resumable';
const locator = '/storage/v1/upload/resumable/mock-session';
const grant = { token: 'test-upload-token', endpoint, path, bucket: VERIFY_IMPORTS, maxBytes: 16 * 1024 * 1024 };
const fetchMock = vi.fn();
beforeEach(() => {
  vi.stubEnv('NEXT_PUBLIC_SUPABASE_URL', 'https://example.supabase.co');
  vi.stubEnv('SUPABASE_SERVICE_ROLE_KEY', 'test-service-only');
  fetchMock.mockReset(); vi.stubGlobal('fetch', fetchMock);
});
afterEach(() => { vi.unstubAllGlobals(); vi.unstubAllEnvs(); });
const storage = () => createVerifyStorage({} as SupabaseClient);

describe('private storage transport boundaries', () => {
  it('requires a strong object identity and exact range version/content length', async () => {
    fetchMock.mockResolvedValueOnce(new Response(null, { headers: { 'content-length': '3', etag: '"immutable"' } }));
    expect(await storage().identity(VERIFY_IMPORTS,path)).toEqual({ bytes: 3, version: '"immutable"' });
    fetchMock.mockResolvedValueOnce(new Response('bc', { status: 206, headers: { etag: '"immutable"', 'content-range': 'bytes 1-2/3', 'content-length': '2' } }));
    expect(await storage().range(VERIFY_IMPORTS,path,{ bytes: 3, version:'"immutable"' },1,2)).toEqual(Buffer.from('bc'));
    expect(fetchMock.mock.calls[1][1]).toMatchObject({ method:'GET', redirect:'error', cache:'no-store', headers: expect.objectContaining({ Range:'bytes=1-2','If-Match':'"immutable"' }) });
    fetchMock.mockResolvedValueOnce(new Response('abc', { headers: { etag:'"immutable"','content-length':'3' } }));
    await expect(storage().range(VERIFY_IMPORTS,path,{ bytes:3,version:'"immutable"' },1,2)).rejects.toMatchObject({ kind:'changed' });
    fetchMock.mockResolvedValueOnce(new Response(null,{headers:{ 'content-length':'3', etag:'W/"weak"' }}));
    await expect(storage().identity(VERIFY_IMPORTS,path)).rejects.toMatchObject({ kind:'changed' });
  });
  it('rejects cross-host TUS redirects/session locators and never forwards the server credential to them', async () => {
    fetchMock.mockResolvedValueOnce(new Response(null,{ status:201, headers:{ location:'https://foreign.test/storage/v1/upload/resumable/stolen' } }));
    await expect(storage().beginArtifact(path,123)).rejects.toMatchObject({ kind:'changed' });
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(String(fetchMock.mock.calls[0][0])).toBe(endpoint);
    await expect(storage().artifactOffset('https://foreign.test/' + locator)).rejects.toMatchObject({ kind:'changed' });
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });
  it('uses no-upsert resumable session, exact offsets and private authenticated provider origin', async () => {
    fetchMock.mockResolvedValueOnce(new Response(null,{ status:201, headers:{ location: locator } }));
    expect(await storage().beginArtifact(path,3)).toBe(locator);
    expect(fetchMock.mock.calls[0][1].headers['x-upsert']).toBeUndefined();
    fetchMock.mockResolvedValueOnce(new Response(null,{ status:204, headers:{ 'Upload-Offset':'0' } }));
    expect(await storage().artifactOffset(locator)).toBe(0);
    fetchMock.mockResolvedValueOnce(new Response(null,{ status:204, headers:{ 'Upload-Offset':'3' } }));
    expect(await storage().appendArtifact(locator,0,Buffer.from('abc'))).toBe(3);
    expect(fetchMock.mock.calls[2][1].headers).toMatchObject({ 'Upload-Offset':'0','Content-Type':'application/offset+octet-stream' });
    expect(String(fetchMock.mock.calls[2][0])).toBe('https://example.storage.supabase.co' + locator);
  });
  it('requires actual absence for session cleanup and explicit certification for unknown-session expiry', async () => {
    fetchMock.mockResolvedValueOnce(new Response(null,{status:200}));
    fetchMock.mockResolvedValueOnce(new Response(null,{status:204}));
    fetchMock.mockResolvedValueOnce(new Response(null,{status:200}));
    expect(await storage().abortArtifact(locator)).toBe(false);
    fetchMock.mockResolvedValueOnce(new Response(null,{status:404}));
    expect(await storage().abortArtifact(locator)).toBe(true);
    const past = new Date(Date.now()-26*3600_000).toISOString();
    vi.stubEnv('WAAIIO_VERIFY_TUS_EXPIRY_CERTIFIED','false');
    expect(storage().unknownArtifactSessionGone(past)).toBe(false);
    vi.stubEnv('WAAIIO_VERIFY_TUS_EXPIRY_CERTIFIED','true');
    expect(storage().unknownArtifactSessionGone(past)).toBe(true);
    expect(storage().unknownArtifactSessionGone(new Date().toISOString())).toBe(false);
    vi.stubEnv('WAAIIO_VERIFY_SIGNED_TUS_EXPIRY_CERTIFIED','false');
    expect(storage().signedImportSessionGone(past)).toBe(false);
    expect(storage().signedImportSessionGone(null)).toBe(true);
    vi.stubEnv('WAAIIO_VERIFY_SIGNED_TUS_EXPIRY_CERTIFIED','true');
    expect(storage().signedImportSessionGone(past)).toBe(true);
    expect(storage().signedImportSessionGone(new Date(Date.now()+60_000).toISOString())).toBe(false);
  });
});

describe('signed browser TUS upload', () => {
  it('hashes exact bounded slices, reconciles a lost patch acknowledgement, and sends only signed token', async () => {
    const bytes = Buffer.alloc(6 * 1024 * 1024 + 27,65);
    const file = new File([new Uint8Array(bytes)], 'codes.csv', {type:'text/csv'});
    let acknowledged = 0, lost = false;
    fetchMock.mockImplementation(async (_url,init) => {
      if (init.method === 'POST') return new Response(null,{status:201,headers:{location:locator}});
      if (init.method === 'HEAD') return new Response(null,{status:204,headers:{'Upload-Offset':String(acknowledged)}});
      expect(init.method).toBe('PATCH'); expect(init.headers['Upload-Offset']).toBe(String(acknowledged));
      acknowledged += init.body.size;
      if (!lost) { lost=true; throw new Error('lost provider reply'); }
      return new Response(null,{status:204,headers:{'Upload-Offset':String(acknowledged)}});
    });
    const progress = vi.fn();
    expect(await uploadVerifyCsv(file,grant,progress)).toBe(createHash('sha256').update(bytes).digest('hex'));
    expect(await hashVerifyFile(file)).toBe(createHash('sha256').update(bytes).digest('hex'));
    expect(progress).toHaveBeenLastCalledWith(bytes.length);
    expect(fetchMock.mock.calls.filter(([,init])=>init.method==='PATCH')).toHaveLength(2);
    expect(fetchMock.mock.calls.every(([,init])=>init.headers['x-signature']==='test-upload-token' && !init.headers.Authorization && !init.headers['x-upsert'])).toBe(true);
  });
  it('does not recreate an upload session after an uncertain initial POST',async()=>{
    const file=new File(['code\nABC234567890'],'codes.csv');
    const state:{locator?:string;startAttempted?:boolean}={};
    fetchMock.mockRejectedValueOnce(new Error('lost POST acknowledgement'));
    await expect(uploadVerifyCsv(file,grant,vi.fn(),state)).rejects.toThrow();
    expect(state.startAttempted).toBe(true);
    await expect(uploadVerifyCsv(file,grant,vi.fn(),state)).rejects.toThrow('Previous upload session status is unknown');
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });
  it('rejects an untrusted provider endpoint or foreign session without sending credentials', async () => {
    const file = new File(['code\nABC234567890'],'codes.csv');
    await expect(uploadVerifyCsv(file,{...grant,endpoint:'https://foreign.test/storage/v1/upload/resumable'},vi.fn())).rejects.toThrow();
    expect(fetchMock).not.toHaveBeenCalled();
    fetchMock.mockResolvedValueOnce(new Response(null,{status:201,headers:{location:'https://foreign.test/storage/v1/upload/resumable/hijack'}}));
    await expect(uploadVerifyCsv(file,grant,vi.fn())).rejects.toThrow();
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });
});
