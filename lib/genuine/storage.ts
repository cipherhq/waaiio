import type { SupabaseClient } from '@supabase/supabase-js';
import { VERIFY_IMPORTS, VERIFY_EXPORTS } from './service';

type VerifyBucket = typeof VERIFY_IMPORTS | typeof VERIFY_EXPORTS;
export interface ObjectIdentity { bytes: number; version: string }
export interface VerifyStorage {
  identity(bucket: VerifyBucket, path: string): Promise<ObjectIdentity>;
  range(bucket: VerifyBucket, path: string, identity: ObjectIdentity, start: number, end: number): Promise<Buffer>;
  putPart(path: string, bytes: Buffer): Promise<void>;
  remove(bucket: VerifyBucket, path: string): Promise<void>;
  beginArtifact(path: string, bytes: number): Promise<string>;
  artifactOffset(locator: string): Promise<number | null>;
  appendArtifact(locator: string, offset: number, bytes: Buffer): Promise<number>;
  abortArtifact(locator: string): Promise<boolean>;
  unknownArtifactSessionGone(startedAt: string): boolean;
  signedImportSessionGone(validUntil: string | null): boolean;
  removeExportParts(prefix: string, deadline: number): Promise<boolean>;
}

export class VerifyStorageError extends Error {
  constructor(readonly kind: 'missing' | 'changed' | 'unavailable') { super('Verify storage unavailable'); }
}

function environment() {
  const url = process.env.NEXT_PUBLIC_SUPABASE_URL;
  const key = process.env.SUPABASE_SERVICE_ROLE_KEY;
  if (!url || !key) throw new VerifyStorageError('unavailable');
  return { url: new URL(url), key };
}

function objectUrl(bucket: VerifyBucket, path: string) {
  const { url } = environment();
  return new URL('/storage/v1/object/authenticated/' + bucket + '/' + path.split('/').map(encodeURIComponent).join('/'), url);
}

async function storageFetch(bucket: VerifyBucket, path: string, method: string, headers: Record<string, string> = {}) {
  const { key } = environment();
  let response: Response;
  try {
    response = await fetch(objectUrl(bucket, path), {
      method, headers: { Authorization: 'Bearer ' + key, apikey: key, ...headers },
      cache: 'no-store', redirect: 'error', signal: AbortSignal.timeout(15_000),
    });
  } catch {
    throw new VerifyStorageError('unavailable');
  }
  if (response.status === 404) throw new VerifyStorageError('missing');
  if (response.status === 412 || response.status === 416) throw new VerifyStorageError('changed');
  if (!response.ok) throw new VerifyStorageError('unavailable');
  return response;
}

export function createVerifyStorage(service: SupabaseClient): VerifyStorage {
  return {
    async identity(bucket, path) {
      const response = await storageFetch(bucket, path, 'HEAD');
      const bytes = Number(response.headers.get('content-length'));
      const version = response.headers.get('etag');
      if (!Number.isSafeInteger(bytes) || bytes < 1 || !version || version.length > 200 || version.startsWith('W/')) {
        throw new VerifyStorageError('changed');
      }
      return { bytes, version };
    },
    async range(bucket, path, identity, start, end) {
      if (start < 0 || end < start || end >= identity.bytes || end - start >= 1024 * 1024) throw new VerifyStorageError('changed');
      const response = await storageFetch(bucket, path, 'GET', { Range: 'bytes=' + start + '-' + end, 'If-Match': identity.version });
      if (response.status !== 206 || response.headers.get('etag') !== identity.version ||
          response.headers.get('content-range') !== 'bytes ' + start + '-' + end + '/' + identity.bytes) {
        await response.body?.cancel();
        throw new VerifyStorageError('changed');
      }
      if (Number(response.headers.get('content-length')) !== end - start + 1) {
        await response.body?.cancel();
        throw new VerifyStorageError('changed');
      }
      // Refuse unexpectedly large responses even if the provider sent a bad Content-Length.
      const reader = response.body?.getReader();
      if (!reader) throw new VerifyStorageError('changed');
      const chunks: Buffer[] = [];
      let length = 0;
      try {
        while (true) {
          const { done, value } = await reader.read();
          if (done) break;
          length += value.byteLength;
          if (length > end - start + 1) throw new VerifyStorageError('changed');
          chunks.push(Buffer.from(value));
        }
      } finally {
        await reader.cancel().catch(() => {});
      }
      if (length !== end - start + 1) throw new VerifyStorageError('changed');
      return Buffer.concat(chunks, length);
    },
    async putPart(path, bytes) {
      const result = await service.storage.from(VERIFY_EXPORTS).upload(path, bytes, { contentType: 'text/csv', upsert: false });
      if (!result.error) return;
      // A retry may follow a successful write whose acknowledgement was lost.
      const info = await this.identity(VERIFY_EXPORTS, path);
      if (info.bytes !== bytes.length) throw new VerifyStorageError('changed');
      const stored = await this.range(VERIFY_EXPORTS, path, info, 0, info.bytes - 1);
      if (!stored.equals(bytes)) throw new VerifyStorageError('changed');
    },
    async beginArtifact(path, bytes) {
      const endpoint = new URL(resumableUploadEndpoint());
      const metadata = ['bucketName ' + Buffer.from(VERIFY_EXPORTS).toString('base64'),
        'objectName ' + Buffer.from(path).toString('base64'),
        'contentType ' + Buffer.from('text/csv').toString('base64')].join(',');
      const response = await tusFetch(endpoint, 'POST', { 'Upload-Length': String(bytes), 'Upload-Metadata': metadata });
      const location = response.headers.get('location');
      if (!response.ok || !location) throw new VerifyStorageError('unavailable');
      const session = new URL(location, endpoint);
      if (session.origin !== endpoint.origin || session.search || session.hash) throw new VerifyStorageError('changed');
      return artifactSession(session.pathname).pathname;
    },
    async artifactOffset(locator) {
      const response = await tusFetch(artifactSession(locator), 'HEAD');
      if (response.status === 404 || response.status === 410) return null;
      return offset(response);
    },
    async appendArtifact(locator, at, bytes) {
      const response = await tusFetch(artifactSession(locator), 'PATCH', {
        'Upload-Offset': String(at), 'Content-Type': 'application/offset+octet-stream',
      }, bytes);
      return offset(response);
    },
    async abortArtifact(locator) {
      const session = artifactSession(locator);
      const before = await tusFetch(session, 'HEAD');
      if (before.status === 404 || before.status === 410) return true;
      if (!before.ok) return false;
      const deleted = await tusFetch(session, 'DELETE');
      if (!deleted.ok && deleted.status !== 404 && deleted.status !== 410) return false;
      const after = await tusFetch(session, 'HEAD');
      return after.status === 404 || after.status === 410;
    },
    unknownArtifactSessionGone(startedAt) {
      // Supabase documents a 24-hour resumable session lifetime and permits
      // an already authorized final request to finish after expiry. The
      // additional grace and actual platform behavior require certification.
      const started = Date.parse(startedAt);
      return process.env.WAAIIO_VERIFY_TUS_EXPIRY_CERTIFIED === 'true' &&
        Number.isFinite(started) && Date.now() >= started + 24 * 3600_000 + 5 * 60_000;
    },
    signedImportSessionGone(validUntil) {
      // No grant means no signed client upload could have begun. Otherwise
      // separately certify that signed TUS authorization expires on each
      // request (including the in-flight completion grace) before cleanup.
      if (validUntil === null) return true;
      const expires = Date.parse(validUntil);
      return process.env.WAAIIO_VERIFY_SIGNED_TUS_EXPIRY_CERTIFIED === 'true' &&
        Number.isFinite(expires) && Date.now() >= expires;
    },
    async removeExportParts(prefix, deadline) {
      const bucket = service.storage.from(VERIFY_EXPORTS);
      while (Date.now() < deadline) {
        const { data, error } = await bucket.list(prefix, { limit: 100, offset: 0, sortBy: { column: 'name', order: 'asc' } });
        if (error || !data) throw new VerifyStorageError('unavailable');
        if (data.length === 0) return true;
        if (data.some(item => !/^[1-9]\d*\.csv$/.test(item.name) || !item.id)) throw new VerifyStorageError('changed');
        const removed = await bucket.remove(data.map(item => prefix + '/' + item.name));
        if (removed.error) throw new VerifyStorageError('unavailable');
      }
      return false;
    },
    async remove(bucket, path) {
      const { error } = await service.storage.from(bucket).remove([path]);
      if (error) throw new VerifyStorageError('unavailable');
      try {
        await this.identity(bucket, path);
      } catch (err) {
        if (err instanceof VerifyStorageError && err.kind === 'missing') return;
        throw err;
      }
      throw new VerifyStorageError('unavailable');
    },
  };
}

export function resumableUploadEndpoint() {
  const { url } = environment();
  if (url.protocol !== 'https:' || !/^[a-z0-9]+\.supabase\.co$/i.test(url.hostname)) throw new VerifyStorageError('unavailable');
  return 'https://' + url.hostname.replace('.supabase.co', '.storage.supabase.co') + '/storage/v1/upload/resumable';
}

function artifactSession(locator: string) {
  const endpoint = new URL(resumableUploadEndpoint());
  if (locator.length > 1024 || !locator.startsWith(endpoint.pathname + '/') || /[?#\\]/.test(locator)) {
    throw new VerifyStorageError('changed');
  }
  const session = new URL(locator, endpoint);
  if (session.origin !== endpoint.origin || session.pathname !== locator) throw new VerifyStorageError('changed');
  return session;
}

async function tusFetch(url: URL, method: string, headers: Record<string, string> = {}, body?: Buffer) {
  const { key } = environment();
  try {
    return await fetch(url, { method,
      headers: { Authorization: 'Bearer ' + key, apikey: key, 'Tus-Resumable': '1.0.0', ...headers },
      ...(body ? { body: new Uint8Array(body) } : {}),
      cache: 'no-store', redirect: 'error', signal: AbortSignal.timeout(15_000),
    });
  } catch { throw new VerifyStorageError('unavailable'); }
}

function offset(response: Response): number {
  const value = response.headers.get('upload-offset');
  if (!response.ok || value == null || !/^\d+$/.test(value)) throw new VerifyStorageError('unavailable');
  const n = Number(value);
  if (!Number.isSafeInteger(n)) throw new VerifyStorageError('changed');
  return n;
}
