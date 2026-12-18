import { NextResponse, type NextRequest } from 'next/server';
import { authenticateRequest } from '@/lib/api-auth';
import { verifyDurableRolloutEnabled, exportPath, importPath, isUuid, MAX_BATCH_ROWS, MAX_IMPORT_BYTES, productLineArgs, VerifyServiceError, VERIFY_EXPORTS, VERIFY_IMPORTS, verifyRolloutEnabled, verifyRpc } from '@/lib/genuine/service';
import { createVerifyStorage, resumableUploadEndpoint } from '@/lib/genuine/storage';
import { validImportSize } from '@/lib/genuine/limits';
import type { ExportStatus, VerifyBatch, VerifyAccess } from '@/lib/genuine/types';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';
export const maxDuration = 120;

const response = (data: unknown, status = 200) => NextResponse.json(data, { status, headers: { 'Cache-Control': 'private, no-store' } });
const denied = () => response({ error: 'Verify access unavailable' }, 403);
const invalid = () => response({ error: 'Invalid Verify request' }, 400);

// Merchant JSON commands contain IDs and short fields only. Files travel
// through private TUS, never this route's request body.
async function readCommand(request: NextRequest): Promise<Record<string, unknown>> {
  if (request.headers.get('content-type')?.split(';')[0].trim().toLowerCase() !== 'application/json') throw new Error('Invalid command');
  const reader = request.body?.getReader();
  if (!reader) throw new Error('Invalid command');
  const chunks: Uint8Array[] = [];
  let length = 0;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      length += value.byteLength;
      if (length > 8192) throw new Error('Invalid command');
      chunks.push(value);
    }
  } finally { await reader.cancel().catch(() => {}); }
  return JSON.parse(Buffer.concat(chunks, length).toString('utf8')) as Record<string, unknown>;
}


async function handle(request: NextRequest) {
  if (!verifyRolloutEnabled()) return response({ error: 'Verify is unavailable' }, 404);
  if (request.cookies.has('impersonate_business_id') || request.cookies.has('impersonate_admin_id')) return denied();

  let auth: Awaited<ReturnType<typeof authenticateRequest>>;
  try { auth = await authenticateRequest(request); } catch { return response({ error: 'Verify operation temporarily unavailable' }, 503); }
  if (auth instanceof NextResponse) return auth;
  const { service, user } = auth;
  const read = request.method === 'GET';
  let body: Record<string, unknown>;
  try {
    body = read ? Object.fromEntries(request.nextUrl.searchParams) : await readCommand(request);
    if (!body || typeof body !== 'object' || Array.isArray(body)) return invalid();
  } catch { return invalid(); }
  const { businessId, lineId, batchId, itemId, exportId, after, op } = body;
  if (!isUuid(businessId) || [lineId, batchId, itemId, exportId, after].some(id => id != null && !isUuid(id))) return invalid();

  try {
    if (!await verifyDurableRolloutEnabled(service)) return response({error:'Verify is unavailable'},404);
    const access = await verifyRpc<VerifyAccess|null>(service,'access',{p_business_id:businessId,p_actor:user.id});
    if (!access) return denied();
    const scope = { p_business_id: businessId, p_actor: user.id };
    const line = { ...scope, p_line_id: lineId };
    const batch = { ...line, p_batch_id: batchId };
    const page = { p_after: after ?? null, p_limit: 50 };
    const rpc = <T,>(name: string, args: Record<string, unknown>, version: 645 | 646 | 649 = 645) => verifyRpc<T>(service, name, args, version);
    const result = (data: unknown) => data == null || data === false ? denied() : response({ data });

    if (read) {
      switch (op) {
        case 'access': return result(access);
        case 'lines': return result(await rpc('list_lines', { ...scope, ...page }));
        case 'batches': return lineId ? result(await rpc('list_batches', { ...line, ...page }, 646)) : invalid();
        case 'batch_status': {
          if (!lineId || !isUuid(batchId)) return invalid();
          // The existing scoped facade orders UUID keysets by id. Its
          // predecessor lets us read exactly this row without an unbounded
          // page scan or a new direct table authority.
          const target = BigInt('0x' + batchId.replace(/-/g, ''));
          const hex = target === BigInt(0) ? null : (target - BigInt(1)).toString(16).padStart(32, '0');
          const predecessor = hex && [hex.slice(0, 8),hex.slice(8, 12),hex.slice(12,16),hex.slice(16,20),hex.slice(20)].join('-');
          const matches = await rpc<VerifyBatch[] | null>('list_batches', { ...line, p_after: predecessor, p_limit: 1 },646);
          const status = matches?.[0];
          return status?.id.toLowerCase() === batchId.toLowerCase() ? result(status) : denied();
        }
        case 'items': return lineId && batchId ? result(await rpc('list_items', { ...batch, ...page })) : invalid();
        case 'export_status': return access.can_export && lineId && exportId
          ? result(await rpc('export_status', { ...line, p_export_id: exportId })) : denied();
        default: return invalid();
      }
    }

    switch (op) {
      case 'create_line':
      case 'edit_line': {
        const create = op === 'create_line';
        if (create ? !access.can_create_line : !access.can_manage_existing || !lineId) return denied();
        let details: Record<string, unknown>;
        try { details = productLineArgs(body); } catch { return invalid(); }
        return result(await rpc(create ? 'create_line' : 'edit_line', { ...(create ? scope : line), ...details },649));
      }
      case 'admit_batch': {
        if (!access.can_generate || !lineId || !isUuid(body.requestId) || !['generated', 'uploaded'].includes(String(body.source)) ||
          typeof body.rows !== 'number' || !Number.isInteger(body.rows) || body.rows < 1 || body.rows > MAX_BATCH_ROWS) return denied();
        if (body.source === 'uploaded' && !validImportSize(body.bytes)) return response({ error: 'Choose a nonempty CSV within the upload size limit.' },400);
        const admitted = await rpc<{ batch_id?: string; error?: string }>('admit_batch', {
          ...line, p_request_id: body.requestId, p_source: body.source, p_reserved_rows: body.rows,
        }, 649);
        if (admitted?.error === 'bot_code_unavailable') {
          return response({ error: 'Contact Waaiio Support to set a valid WhatsApp name before adding Verify codes.', code: 'bot_code_unavailable' }, 409);
        }
        return admitted?.batch_id ? response({ data: { batch_id: admitted.batch_id } }) : response({ error: 'Batch could not be admitted' }, 409);
      }
      case 'upload_token': {
        if (!access.can_generate || !lineId || !isUuid(batchId)) return denied();
        const grant = await rpc<{ object_path: string; token_valid_until: string; deadline: string } | null>('upload_grant', batch, 649);
        if (!grant || grant.object_path !== importPath(businessId, batchId)) return denied();
        const validUntil = Date.parse(grant.token_valid_until);
        const jobDeadline = Date.parse(grant.deadline);
        // Supabase signed upload authorization lasts two hours. The durable
        // DB grant must cover signing time plus clock safety; a late signer
        // produces no token response and the existing cleanup duty survives.
        const enoughLifetime = () => Number.isFinite(validUntil) && Number.isFinite(jobDeadline) &&
          validUntil <= jobDeadline && validUntil >= Date.now() + 2 * 3600_000 + 30_000;
        if (!enoughLifetime() || !verifyRolloutEnabled()) return response({ error: 'Upload authorization has expired. Please retry.' }, 503);
        const endpoint = resumableUploadEndpoint();
        const { data, error } = await service.storage.from(VERIFY_IMPORTS).createSignedUploadUrl(grant.object_path, { upsert: false });
        if (error || !data?.token || !enoughLifetime() || !verifyRolloutEnabled()) return response({ error: 'Upload unavailable. Please retry.' }, 503);
        const confirmed = await rpc<boolean>('confirm_upload_grant',{...batch,p_token_valid_until:grant.token_valid_until},649);
        if (!confirmed || !enoughLifetime() || !verifyRolloutEnabled()) return denied();
        return response({ data: { token: data.token, endpoint, path: grant.object_path, bucket: VERIFY_IMPORTS, maxBytes: MAX_IMPORT_BYTES } });
      }
      case 'finalize_upload': {
        if (!access.can_generate || !lineId || !isUuid(batchId)) return denied();
        if (typeof body.bytes !== 'number' || !Number.isSafeInteger(body.bytes) || body.bytes < 1 || body.bytes > MAX_IMPORT_BYTES ||
          typeof body.digest !== 'string' || !/^[0-9a-f]{64}$/.test(body.digest)) return invalid();
        // Authorize and bind the exact original actor without perpetually
        // extending signed-token lifetime on finalize retries.
        const status = await rpc<{ phase: string; source_path: string; object_bytes: number | null; object_digest: string | null } | null>('upload_status', batch, 649);
        if (!status || status.source_path !== importPath(businessId, batchId)) return denied();
        if (status.phase !== 'awaiting_upload') {
          const replayable = ['validating', 'inserting', 'completed_cleanup', 'completed'].includes(status.phase);
          return replayable && status.object_bytes === body.bytes && status.object_digest === body.digest
            ? response({ data: true }) : response({ error: 'Upload status conflicts with this request.' }, 409);
        }
        const storage = createVerifyStorage(service);
        const identity = await storage.identity(VERIFY_IMPORTS, status.source_path);
        if (identity.bytes !== body.bytes) return invalid();
        // Browser commitment is independently reverified over immutable
        // provider ranges in both fenced worker passes before publication.
        return result(await rpc('finalize_upload', { ...batch, p_bytes: identity.bytes, p_digest: body.digest, p_object_version: identity.version },649));
      }
      case 'void_line':
        return access.can_manage_existing && lineId && Number.isSafeInteger(body.generation) && typeof body.archive === 'boolean'
          ? result(await rpc('void_line', { ...line, p_expected_generation: body.generation, p_archive: body.archive },649)) : denied();
      case 'void_batch': return access.can_manage_existing && lineId && batchId ? result(await rpc('void_batch', batch,649)) : denied();
      case 'void_item': return access.can_manage_existing && lineId && batchId && itemId ? result(await rpc('void_item', { ...batch, p_item_id: itemId },649)) : denied();
      case 'request_export':
        return access.can_export && lineId && isUuid(body.requestId)
          ? result(await rpc('request_export', { ...line, p_batch_id: batchId ?? null, p_request_id: body.requestId },649)) : denied();
      case 'download_export': {
        if (!access.can_export || !lineId || !isUuid(exportId)) return denied();
        const status = await rpc<ExportStatus | null>('export_status', { ...line, p_export_id: exportId });
        if (!status?.link_available) return denied();
        // Give the signing round trip a bounded margin inside the audit and
        // artifact lifetimes. The URL is never logged or stored client-side.
        const expiresAt = Math.min(Date.now() + 3600_000, Date.parse(status.expires_at));
        if (!Number.isFinite(expiresAt) || expiresAt <= Date.now() + 60_000) return denied();
        const audit = await rpc<{ audit_id?: string; object_path?: string }>('export_audit_link', {
          ...scope, p_export_id: exportId, p_expires_at: new Date(expiresAt).toISOString(),
        },649);
        if (!audit?.audit_id || audit.object_path !== exportPath(businessId, exportId)) return denied();
        const seconds = Math.floor((expiresAt - Date.now()) / 1000) - 30;
        if (seconds < 1 || !verifyRolloutEnabled()) return denied();
        const { data, error } = await service.storage.from(VERIFY_EXPORTS).createSignedUrl(audit.object_path, seconds, { download: 'verification-codes.csv' });
        if (error || !data?.signedUrl || Date.now()+seconds*1000>expiresAt || !verifyRolloutEnabled()) return response({ error: 'Download unavailable' }, 503);
        const confirmed = await rpc<boolean>('export_confirm_link', { ...scope, p_export_id: exportId, p_audit_id: audit.audit_id },649);
        return confirmed === true && Date.now()<expiresAt && verifyRolloutEnabled() ? response({ data: { url: data.signedUrl } }) : denied();
      }
      default: return invalid();
    }
  } catch (error) {
    // Raw provider, SQL and uploaded-code errors must not appear in HTTP or logs.
    const unavailable = error instanceof VerifyServiceError && error.code === '42501';
    return response({ error: unavailable ? 'Verify access unavailable' : 'Verify operation temporarily unavailable' }, unavailable ? 403 : 503);
  }
}

export const GET = handle;
export const POST = handle;
