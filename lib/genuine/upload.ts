import { Hash } from 'fast-sha256';
import { validImportSize } from './limits';
interface UploadGrant { token: string; endpoint: string; path: string; bucket: string; maxBytes: number }

const PART_BYTES = 6 * 1024 * 1024;

/** Private signed TUS upload; retry only from the provider's acknowledged offset. */
export async function uploadVerifyCsv(file: File, grant: UploadGrant, onProgress: (bytes: number) => void, state: { locator?: string; startAttempted?: boolean } = {}) {
  const endpoint = new URL(grant.endpoint);
  if (endpoint.protocol !== 'https:' || !/^[a-z0-9]+\.storage\.supabase\.co$/i.test(endpoint.hostname) ||
    endpoint.pathname !== '/storage/v1/upload/resumable' || grant.bucket !== 'genuine-imports' || !validImportSize(file.size) || file.size > grant.maxBytes) {
    throw new Error('Upload is unavailable');
  }
  const common = { 'Tus-Resumable': '1.0.0', 'x-signature': grant.token };
  const metadata = ['bucketName ' + btoa(grant.bucket), 'objectName ' + btoa(grant.path), 'contentType ' + btoa('text/csv')].join(',');
  if (!state.locator) {
    if (state.startAttempted) throw new Error('Previous upload session status is unknown');
    state.startAttempted = true;
    const start = await fetch(endpoint, { method: 'POST', redirect: 'error', signal: AbortSignal.timeout(60_000), headers: {
      ...common, 'Upload-Length': String(file.size), 'Upload-Metadata': metadata,
    } });
    const location = start.headers.get('location');
    if (!start.ok || !location) throw new Error('Upload could not be started');
    const created = new URL(location, endpoint);
    if (created.origin !== endpoint.origin || !created.pathname.startsWith(endpoint.pathname + '/') || created.search || created.hash) throw new Error('Invalid upload session');
    state.locator = created.pathname;
  }
  const session = new URL(state.locator, endpoint);
  if (session.origin !== endpoint.origin || !session.pathname.startsWith(endpoint.pathname + '/') || session.search || session.hash) throw new Error('Invalid upload session');
  const readOffset = (response: Response) => {
    const value = response.headers.get('upload-offset');
    if (!response.ok || value === null || !/^\d+$/.test(value)) throw new Error('Upload status could not be verified');
    const offset = Number(value);
    if (!Number.isSafeInteger(offset) || offset < 0 || offset > file.size) throw new Error('Invalid upload status');
    return offset;
  };
  const resume = async () => readOffset(await fetch(session, { method: 'HEAD', redirect: 'error', signal: AbortSignal.timeout(60_000), headers: common, cache: 'no-store' }));
  let offset = await resume(), retries = 0;
  // Hash the exact selected file independently of transport retries; each
  // acknowledged byte is added once and buffer size remains one TUS chunk.
  const hash = new Hash();
  let hashed = 0;
  async function hashThrough(end: number) {
    while (hashed < end) {
      const next = Math.min(end, hashed + PART_BYTES);
      hash.update(new Uint8Array(await file.slice(hashed, next).arrayBuffer()));
      hashed = next;
    }
  }
  await hashThrough(offset);
  while (offset < file.size) {
    const end = Math.min(file.size, offset + PART_BYTES);
    const previous = offset;
    try {
      const response = await fetch(session, {
        method: 'PATCH', redirect: 'error', signal: AbortSignal.timeout(60_000),
        headers: { ...common, 'Upload-Offset': String(offset), 'Content-Type': 'application/offset+octet-stream' },
        body: file.slice(offset, end),
      });
      offset = readOffset(response);
      if (offset !== end) throw new Error('Unexpected upload offset');
    } catch {
      offset = await resume();
      if (offset < previous || offset > end || ++retries > 3) throw new Error('Upload interrupted. Please retry.');
    }
    if (offset > previous) retries = 0;
    await hashThrough(offset);
    onProgress(offset);
  }
  const digest = Array.from(hash.digest(), value => value.toString(16).padStart(2, '0')).join('');
  hash.clean();
  return digest;
}

export async function hashVerifyFile(file: File) {
  if (!validImportSize(file.size)) throw new Error('Invalid CSV size');
  const hash = new Hash();
  for (let at = 0; at < file.size; at += PART_BYTES) {
    hash.update(new Uint8Array(await file.slice(at, Math.min(file.size, at + PART_BYTES)).arrayBuffer()));
  }
  const digest = Array.from(hash.digest(), value => value.toString(16).padStart(2, '0')).join('');
  hash.clean();
  return digest;
}
