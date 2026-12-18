import { createHash } from 'crypto';
import type { SupabaseClient } from '@supabase/supabase-js';
import { CHUNK_ROWS, readImportChunk, readDiscardChunk, type DiscardMode, type DiscardProgress } from './csv';
import { codeHashes, decryptVerifyItem, encryptedRow, generateVerifyRows } from './crypto';
import { exportPath, importPath, MAX_BATCH_ROWS, VERIFY_EXPORTS, VERIFY_IMPORTS, verifyRpc, VerifyServiceError } from './service';
import { type ObjectIdentity, type VerifyStorage, VerifyStorageError } from './storage';

import { restoreHash, saveHash } from './hash-checkpoint';
import { buildVerifyUrl } from './links';

type Claim = { batch_id: string; lease_token: string; lease_until: string; maintenance_only: boolean };
type BatchContext = {
  business_id: string; batch_id: string; source: 'generated' | 'uploaded';
  phase: string; source_path: string | null; object_bytes: number | null;
  object_digest: string | null; object_version: string | null;
  reserved_rows: number; validation_cursor: number; validation_byte: number;
  insertion_cursor: number; insertion_byte: number; total_rows: number;
  maintenance_only: boolean; publishable: boolean; may_delete_upload: boolean; upload_token_valid_until: string | null;
  scan_cursor: number; scan_byte: number; scan_error_count: number; scan_errors: RowError[];
  scan_hash_offset: number; scan_hash_state_hex: string | null; scan_hash_verified: boolean;
  insert_hash_offset: number; insert_hash_state_hex: string | null; insert_hash_verified: boolean;
  discard_record_start: number | null; discard_offset: number | null;
  discard_state: DiscardMode | null; discard_reason: 'invalid_csv' | null;
};
type VoidJob = { id: string; lease_token: string; lease_until: string; cursor_id: string | null };
type OrphanImport = { batch_id: string; business_id: string; source_path: string; upload_token_valid_until: string | null; lease_token: string; lease_until: string };
type OrphanAssembly = { export_id: string; business_id: string; object_path: string; provider_locator: string | null; provider_attempt_started_at: string | null; provider_dispatched_at: string | null; lease_token: string; lease_until: string };
type ExportJob = VoidJob & {
  business_id: string; state: string; owner_current: boolean; expires_at: string; maintenance_only:boolean;
  expected_rows: number; exported_rows: number; part_count: number;
};
type ExportPage = {
  rows?: Array<{ item_id: string; item_hash: string; encrypted_code: string; display_suffix: string }>;
  bot_code?: string;
};
type RowError = { row: number; reason: string };
type Part = { part_number: number; deleted_at: string | null; object_bytes: number; object_digest: string };
type Assembly = {
  expected_bytes: number; object_path: string; provider_locator: string | null; provider_attempt_started_at: string | null;
  provider_dispatched_at: string | null; dispatch_rollout_revision: string | null;
  assembly_offset: number; next_part: number; assembly_part_offset: number;
  verification_offset: number; verification_next_part: number; verification_part_offset: number;
  verification_state_hex: string | null; object_version: string | null; verified_digest: string | null;
  manifest_complete: boolean; maintenance_only:boolean;
};
const TUS_CHUNK_BYTES = 6 * 1024 * 1024;
const VERIFICATION_CHUNK_BYTES = 1024 * 1024;

const digest = (data: Buffer) => createHash('sha256').update(data).digest('hex');

export function printerCsvPart(rows: NonNullable<ExportPage['rows']>, botCode: string, first: boolean): Buffer {
  // Both fields are constructed from strictly validated uppercase alphanumeric
  // code values. Quotes are still escaped for the printer CSV contract.
  const quote = (value: string) => '"' + value.replace(/"/g, '""') + '"';
  const output = rows.map(row => {
    const code = decryptVerifyItem(row);
    return [quote(code), quote(buildVerifyUrl(botCode, code))].join(',');
  });
  return Buffer.from((first ? 'code,qr_url\r\n' : '') + output.join('\r\n') + '\r\n');
}

export function exportPartPath(businessId: string, exportId: string, part: number) {
  if (!Number.isSafeInteger(part) || part < 1) throw new Error('Invalid part');
  return exportPath(businessId, exportId).replace(/codes\.csv$/, 'parts/' + part + '.csv');
}

export async function runBatchJob(service: SupabaseClient, storage: VerifyStorage, stopAt: number, maintenanceOnly: boolean) {
  const rpc = <T,>(name: string, args?: Record<string, unknown>, version: 645 | 646 | 649 = 649) => verifyRpc<T>(service, 'worker_' + name, args, version);
  const claim = await rpc<Claim | null>('claim_batch',{p_maintenance_only:maintenanceOnly});
  if (!claim) return 'idle';
  const scope = { p_batch_id: claim.batch_id, p_token: claim.lease_token };
  const mode={p_maintenance_only:maintenanceOnly || claim.maintenance_only};
  const deadline = Math.min(stopAt, Date.parse(claim.lease_until) - 5000);
  const current = () => rpc<BatchContext | null>('batch_context', {...scope,...mode});
  const fail = (reason: string, errors: RowError[] = [], total = errors.length) =>
    rpc<boolean>('fail_batch', { ...scope, ...mode, p_reason: reason, p_error_count: total, p_errors: errors.length ? errors.slice(0, 100) : null });
  const discard = (progress: DiscardProgress, objectVersion: string) =>
    rpc<{advanced:boolean;state?:string}>('discard_progress', {
      ...scope, p_object_version:objectVersion,
      p_record_start:progress.recordStart, p_expected_offset:progress.expectedOffset,
      p_next_offset:progress.nextOffset, p_expected_state:progress.expectedState,
      p_parser_state:progress.parserState, p_reason:'invalid_csv',
      p_boundary:progress.boundary, p_terminal_structure:progress.terminalStructure,
    },649);
  let ctx = await current();
  let generationRetries = 0;
  let sourceDeleted = false;
  while (ctx && Date.now() < deadline) {
    if (ctx.phase === 'completed_cleanup' || ctx.phase === 'failed_cleanup') {
      let deleted = false;
      if (ctx.source === 'uploaded' && ctx.may_delete_upload && storage.signedImportSessionGone(ctx.upload_token_valid_until)) {
        if (ctx.source_path !== importPath(ctx.business_id, ctx.batch_id)) throw new Error('Invalid import path');
        if (!sourceDeleted) { await storage.remove(VERIFY_IMPORTS, ctx.source_path); sourceDeleted = true; }
        deleted = true;
      }
      const result = await rpc<{ done?: boolean; deferred_until?: string; storage_cleanup_pending?: boolean; error?: string }>('cleanup_batch', { ...scope, p_object_deleted: deleted }, 646);
      if (result.done) return 'cleanup';
      if (result.deferred_until || result.storage_cleanup_pending || result.error) return 'cleanup_pending';
      ctx = await current();
      continue;
    }
    if (!ctx.publishable || ctx.phase === 'awaiting_upload') {
      return await fail('authority_or_deadline') ? 'failed' : 'yield';
    }
    if (ctx.maintenance_only || mode.p_maintenance_only || (ctx.phase !== 'inserting' && ctx.phase !== 'validating')) return 'yield';
    try {
      if (ctx.source === 'generated') {
        if (ctx.insertion_cursor === ctx.total_rows) {
          const complete = await rpc<{ state: string }>('complete_batch', { ...scope, p_digest: null }, 649);
          return complete.state;
        }
        const count = Math.min(CHUNK_ROWS, ctx.total_rows - ctx.insertion_cursor);
        let inserted = false;
        try {
          inserted = await rpc<boolean>('insert_chunk', {
            ...scope, p_expected_cursor: ctx.insertion_cursor, p_expected_byte: 0, p_next_byte: 0,
            p_rows: generateVerifyRows(count, ctx.insertion_cursor),
          });
        } catch (error) {
          if (!(error instanceof VerifyServiceError && error.code === '23505')) throw error;
        }
        if (!inserted && ++generationRetries >= 3) { return await fail('generation_conflict') ? 'failed' : 'yield'; }
        if (inserted) generationRetries = 0;
      } else {
        if (!ctx.object_bytes || !ctx.object_version || !ctx.object_digest ||
          ctx.source_path !== importPath(ctx.business_id, ctx.batch_id)) throw new VerifyStorageError('changed');
        const identity: ObjectIdentity = { bytes: ctx.object_bytes, version: ctx.object_version };
        const path = ctx.source_path;
        const validating = ctx.phase === 'validating';
        const cursor = validating ? ctx.scan_cursor : ctx.insertion_cursor;
        const byte = validating ? ctx.scan_byte : ctx.insertion_byte;
        const hashOffset = validating ? ctx.scan_hash_offset : ctx.insert_hash_offset;
        const hashState = validating ? ctx.scan_hash_state_hex : ctx.insert_hash_state_hex;
        const verified = validating ? ctx.scan_hash_verified : ctx.insert_hash_verified;
        const hashTarget = byte === identity.bytes ? byte : byte - (byte % 64);
        if (!verified && hashOffset < hashTarget) {
          const next = Math.min(hashTarget, hashOffset + 1024 * 1024);
          const final = next === identity.bytes;
          const hash = restoreHash(hashOffset, hashState);
          hash.update(await storage.range(VERIFY_IMPORTS, path, identity, hashOffset, next - 1));
          const actualDigest = final ? Buffer.from(hash.digest()).toString('hex') : null;
          const nextState = final ? null : saveHash(hash, next);
          hash.clean();
          if (final && actualDigest !== ctx.object_digest) throw new VerifyStorageError('changed');
          const saved = await rpc<{ advanced: boolean } | boolean>('source_hash_checkpoint', {
            ...scope, p_phase: ctx.phase, p_object_version: identity.version,
            p_expected_offset: hashOffset, p_next_offset: next, p_sha256_state_hex: nextState, p_final_digest: actualDigest,
          }, 649);
          if (saved !== true && !(typeof saved === 'object' && saved.advanced)) return 'yield';
        } else if (byte === identity.bytes) {
          if (!verified) return 'yield';
          const result = await rpc<{ state: string }>(validating ? 'finish_validation' : 'complete_batch', { ...scope, p_digest: ctx.object_digest }, 649);
          if (!validating || result.state !== 'inserting') return result.state;
        } else {
          // An extra actual byte beyond the complete five-millionth record
          // proves an overflow row. Its contents/length never need scanning.
          if (validating && cursor === MAX_BATCH_ROWS) {
            await storage.range(VERIFY_IMPORTS, path, identity, byte, byte);
            const overflow=await rpc<{advanced:boolean;state?:string}>('validate_chunk',{
              ...scope,p_expected_cursor:cursor,p_expected_byte:byte,p_next_byte:byte+1,
              p_rows:[{row_number:cursor+1,reason:'row_limit'}],
            },649);
            return overflow.advanced && overflow.state==='failed' ? 'failed' : 'yield';
          }
          if (validating && ctx.discard_record_start !== null) {
            if (ctx.discard_record_start!==byte || ctx.discard_offset===null ||
              ctx.discard_state===null || ctx.discard_reason!=='invalid_csv') throw new VerifyStorageError('changed');
            const progress=await readDiscardChunk(storage,path,identity,byte,ctx.discard_offset,ctx.discard_state,deadline);
            if (!progress) return 'yield';
            const advanced=await discard(progress,identity.version);
            if (!advanced.advanced) return 'yield';
            if (advanced.state==='failed') return 'failed';
            ctx=await current();
            continue;
          }
          const maxRows = validating ? Math.min(CHUNK_ROWS, MAX_BATCH_ROWS - cursor) : CHUNK_ROWS;
          const parsed = await readImportChunk(storage, path, identity, byte, cursor, maxRows, deadline);
          if (parsed.headerInvalid) { return await fail('invalid_header') ? 'failed' : 'yield'; }
          if (parsed.discard) {
            if(!validating)throw new VerifyStorageError('changed');
            const advanced=await discard(parsed.discard,identity.version);
            if (!advanced.advanced) return 'yield';
            if (advanced.state==='failed') return 'failed';
            ctx=await current();
            continue;
          }
          if (parsed.nextByte <= byte) return 'yield';
          if (validating) {
            const reservedRows = ctx.reserved_rows;
            const payload = parsed.rows.map(row => row.row > reservedRows
              ? { row_number: row.row, reason: 'row_limit' }
              : row.code ? codeHashes(row.code, row.row) : { row_number: row.row, reason: row.reason });
            const advanced = await rpc<{ advanced: boolean; state?: string }>('validate_chunk', {
              ...scope, p_expected_cursor: cursor, p_expected_byte: byte, p_next_byte: parsed.nextByte, p_rows: payload,
            }, 649);
            if (!advanced.advanced) return 'yield';
            if (advanced.state === 'failed') return 'failed';
          } else {
            if (parsed.rows.some(row => !row.code)) throw new VerifyStorageError('changed');
            const payload = parsed.rows.map(row => encryptedRow(row.code!, row.row));
            const advanced = await rpc<boolean>('insert_chunk', {
              ...scope, p_expected_cursor: cursor, p_expected_byte: byte, p_next_byte: parsed.nextByte, p_rows: payload,
            });
            if (!advanced) {
              const fresh = await current();
              if (fresh?.insertion_cursor === cursor && fresh.insertion_byte === byte && fresh.publishable) await fail('insertion_conflict');
              return 'yield';
            }
          }
        }
      }
    } catch (error) {
      if (error instanceof VerifyServiceError && error.code === '23505') {
        return await fail('insertion_conflict') ? 'failed' : 'yield';
      }
      if (error instanceof VerifyStorageError && error.kind === 'changed') {
        return await fail('object_changed') ? 'failed' : 'yield';
      }
      // Timeouts or ambiguous network/DB acknowledgements retain the durable
      // cursor and are resumed under a new lease. No raw errors are logged.
      throw error;
    }
    ctx = await current();
  }
  return 'yield';
}

export async function runVoidJob(service: SupabaseClient, stopAt: number) {
  const rpc = <T,>(name: string, args?: Record<string, unknown>) => verifyRpc<T>(service, 'worker_' + name, args);
  const job = await rpc<VoidJob | null>('claim_void');
  if (!job) return 'idle';
  let cursor = job.cursor_id;
  const deadline = Math.min(stopAt, Date.parse(job.lease_until) - 5000);
  while (Date.now() < deadline) {
    const result = await rpc<{ done?: boolean; cursor?: string; error?: string }>('void_chunk', {
      p_job_id: job.id, p_token: job.lease_token, p_expected_cursor: cursor,
    });
    if (result.done) return 'complete';
    if (result.error || !result.cursor || result.cursor === cursor) return 'yield';
    cursor = result.cursor;
  }
  return 'yield';
}

/**
 * Build a bounded byte segment from the committed manifest. Each full part
 * is fetched and compared to its digest before any of its bytes are used.
 * Re-reading a split part is safe and bounded by the 1,000-row manifest page.
 */
async function canonicalSegment(
  fetchParts: (after: number) => Promise<Part[] | null>,
  readPart: (part: Part, globalStart: number) => Promise<Buffer>,
  globalOffset: number, partNumber: number, partOffset: number, length: number, deadline: number,
) {
  const chunks: Buffer[] = [];
  const boundaries: { bytes: number; part: number; inside: number }[] = [{ bytes: 0, part: partNumber, inside: partOffset }];
  let remaining = length, consumed = 0, part = partNumber, inside = partOffset;
  while (remaining > 0) {
    if (Date.now() >= deadline) throw new VerifyStorageError('unavailable');
    const page = await fetchParts(part - 1);
    // A null page is the authority/lease fence, including a pause during
    // this read. A successful empty page is a missing committed part.
    if (page === null) return null;
    if (!page.length) throw new VerifyStorageError('changed');
    for (const item of page) {
      if (Date.now() >= deadline) throw new VerifyStorageError('unavailable');
      if (item.part_number !== part || item.deleted_at || !Number.isSafeInteger(item.object_bytes) ||
        item.object_bytes < 1 || item.object_bytes > 1024 * 1024 || inside >= item.object_bytes) throw new VerifyStorageError('changed');
      const bytes = await readPart(item, globalOffset + consumed - inside);
      if (bytes.length !== item.object_bytes || digest(bytes) !== item.object_digest) throw new VerifyStorageError('changed');
      const count = Math.min(remaining, item.object_bytes - inside);
      chunks.push(bytes.subarray(inside, inside + count));
      consumed += count; remaining -= count; inside += count;
      if (inside === item.object_bytes) { part++; inside = 0; }
      boundaries.push({ bytes: consumed, part, inside });
      if (!remaining) break;
    }
  }
  function position(offset: number) {
    if (offset < 0 || offset > consumed) throw new VerifyStorageError('changed');
    const prior = [...boundaries].reverse().find(point => point.bytes <= offset)!;
    return { part: prior.part, inside: prior.inside + offset - prior.bytes };
  }
  return { bytes: Buffer.concat(chunks, consumed), position };
}

export async function runExportJob(service: SupabaseClient, storage: VerifyStorage, stopAt: number, maintenanceOnly: boolean) {
  const rpc = <T,>(name: string, args?: Record<string, unknown>, version: 645 | 646 | 649 = 649) => verifyRpc<T>(service, 'worker_' + name, args, version);
  const job = await rpc<ExportJob | null>('claim_export',{p_maintenance_only:maintenanceOnly});
  if (!job) return 'idle';
  const scope = { p_export_id: job.id, p_token: job.lease_token };
  const mode={p_maintenance_only:maintenanceOnly || job.maintenance_only};
  const deadline = Math.min(stopAt, Date.parse(job.lease_until) - 5000);
  const expired = Date.parse(job.expires_at) <= Date.now();
  const context = () => rpc<Assembly | null>('export_assembly_context', {...scope,...mode});
  const fetchParts = (after: number) => rpc<Part[] | null>('export_parts', { ...scope, ...mode, p_after: after, p_limit: 100 });
  const finalPath = exportPath(job.business_id, job.id);
  if (job.state === 'queued' && (!job.owner_current || expired)) {
    return await rpc<boolean>('export_fail', {...scope,...mode}) ? 'failed' : 'yield';
  }
  if (job.state === 'failed' || job.state === 'complete') {
    const assembly = await context();
    if (!assembly) return 'yield';
    // Stop or verify expiration of the resumable write before deleting the
    // artifact. Otherwise a stale provider session might recreate it.
    const sessionGone = assembly.provider_locator ? await storage.abortArtifact(assembly.provider_locator)
      : assembly.provider_dispatched_at === null || (typeof assembly.provider_dispatched_at === 'string' && storage.unknownArtifactSessionGone(assembly.provider_dispatched_at));
    if (!sessionGone || Date.now() >= deadline) return 'cleanup_pending';
    await storage.remove(VERIFY_EXPORTS, finalPath);
    const partsDeleted = await storage.removeExportParts(finalPath.replace(/codes\.csv$/, 'parts'), deadline);
    if (!partsDeleted) return 'cleanup_pending';
    if (!await rpc<boolean>('export_assembly_cleanup', { ...scope, p_session_gone: true, p_artifact_deleted: true, p_parts_deleted: true }, 646)) return 'yield';
    while (Date.now() < deadline) {
      const receipt = await rpc<{ done: boolean; error?: string }>('export_cleanup_manifest_chunk', scope, 646);
      if (receipt.error) return 'yield';
      if (receipt.done) {
        return await rpc<boolean>('export_cleanup', { ...scope, p_part: null, p_artifact_deleted: true }, 646) ? 'cleanup' : 'yield';
      }
    }
    return 'yield';
  }

  if (mode.p_maintenance_only) return 'yield';
  let cursor = job.cursor_id;
  let count = job.exported_rows;
  let part = job.part_count;
  try {
    while (Date.now() < deadline && count < job.expected_rows) {
      const page = await rpc<ExportPage>('export_page', { ...scope, p_expected_cursor: cursor });
      if (!page.rows?.length || !page.bot_code) return 'yield';
      let bytes: Buffer;
      try { bytes = printerCsvPart(page.rows, page.bot_code, part === 0); }
      catch {
        return await rpc<boolean>('export_fail', {...scope,...mode}) ? 'failed' : 'yield';
      }
      const next = page.rows[page.rows.length - 1].item_id;
      const permitted=await context();
      if (!permitted || permitted.maintenance_only || Date.now()>=deadline) return 'yield';
      await storage.putPart(exportPartPath(job.business_id, job.id, part + 1), bytes);
      const committed = await rpc<boolean>('export_commit_part', {
        ...scope, p_expected_cursor: cursor, p_end_cursor: next,
        p_count: page.rows.length, p_digest: digest(bytes), p_bytes: bytes.length,
      });
      if (!committed) return 'yield';
      cursor = next;
      count += page.rows.length;
      part++;
    }
    if (count !== job.expected_rows) return 'yield';
    let assembly = await context();
    while (assembly && !assembly.maintenance_only && Date.now() < deadline) {
      if (!assembly.manifest_complete || assembly.object_path !== finalPath ||
        !Number.isSafeInteger(assembly.expected_bytes) || assembly.expected_bytes < 1) throw new VerifyStorageError('changed');
      if (!assembly.provider_locator) {
        // The prepared intent alone proves no dispatch. An already-dispatched
        // attempt without a receipt is genuinely ambiguous and cannot POST again.
        if (assembly.provider_dispatched_at !== null) {
          return await rpc<boolean>('export_fail', {...scope,...mode}) ? 'failed' : 'yield';
        }
        let startedAt = assembly.provider_attempt_started_at;
        if (!startedAt) {
          const intent = await rpc<{ prepared: boolean; provider_attempt_started_at?: string }>('prepare_assembly', scope);
          if (!intent.prepared || !intent.provider_attempt_started_at) return 'yield';
          startedAt = intent.provider_attempt_started_at;
        }
        if (Date.now() >= deadline) return 'yield';
        const attempt = { ...scope, p_attempt_started_at: startedAt, p_object_path: finalPath, p_expected_bytes: assembly.expected_bytes };
        // This atomic gate is immediately before the non-repeatable POST.
        // A denied or unacknowledged dispatch must never cause a provider call.
        const dispatch = await rpc<{ dispatched: boolean; provider_dispatched_at?: string; dispatch_rollout_revision?: string }>('dispatch_assembly', attempt);
        if (!dispatch.dispatched || !dispatch.provider_dispatched_at ||
          typeof dispatch.dispatch_rollout_revision !== 'string' || !/^[1-9]\d*$/.test(dispatch.dispatch_rollout_revision)) return 'yield';
        const locator = await storage.beginArtifact(finalPath, assembly.expected_bytes);
        const receipt = { ...attempt, p_dispatched_at: dispatch.provider_dispatched_at,
          p_dispatch_rollout_revision: dispatch.dispatch_rollout_revision, p_provider_locator: locator };
        // Receipt-only authority can safely record a known result while the
        // rollout is paused. Retrying the exact receipt is idempotent. If
        // acknowledgement is uncertain, never abort a possibly recorded session.
        let stored: boolean;
        try {
          stored = await rpc<boolean>('record_assembly_receipt', receipt);
        } catch {
          if (!await rpc<boolean>('record_assembly_receipt', receipt)) return 'yield';
          stored = true;
        }
        if (!stored) { await storage.abortArtifact(locator); return 'yield'; }
      } else if (assembly.assembly_offset < assembly.expected_bytes) {
        const at = assembly.assembly_offset;
        const segment = await canonicalSegment(fetchParts, async item => {
          const path = exportPartPath(job.business_id, job.id, item.part_number);
          const info = await storage.identity(VERIFY_EXPORTS, path);
          if (info.bytes !== item.object_bytes) throw new VerifyStorageError('changed');
          return storage.range(VERIFY_EXPORTS, path, info, 0, info.bytes - 1);
        }, at, assembly.next_part, assembly.assembly_part_offset, Math.min(TUS_CHUNK_BYTES, assembly.expected_bytes - at), deadline);
        if (!segment) return 'yield';
        const permitted = await context();
        if (Date.now() >= deadline || !permitted || permitted.maintenance_only || permitted.provider_locator !== assembly.provider_locator) return 'yield';
        const expectedNext = at + segment.bytes.length;
        let acknowledged = await storage.artifactOffset(assembly.provider_locator);
        if (acknowledged === null) {
          // TUS can retire a fully completed session. Only exact completed
          // final-object size can advance to verification in that case.
          const info = await storage.identity(VERIFY_EXPORTS, finalPath);
          if (info.bytes !== assembly.expected_bytes || expectedNext !== info.bytes) throw new VerifyStorageError('changed');
          acknowledged = info.bytes;
        }
        if (acknowledged === at) {
          const current = await context();
          if (!current || current.maintenance_only || current.provider_locator !== assembly.provider_locator || current.assembly_offset !== at || Date.now() >= deadline) return 'yield';
          acknowledged = await storage.appendArtifact(assembly.provider_locator, at, segment.bytes);
        }
        // As a TUS provider may only accept complete chunks (except final),
        // accept only the exact prior chunk limit, never unexpected offsets.
        if (acknowledged !== expectedNext) throw new VerifyStorageError('changed');
        const next = segment.position(acknowledged - at);
        if (!await rpc<boolean>('advance_assembly', {
          ...scope, p_expected_offset: at, p_next_offset: acknowledged,
          p_expected_part: assembly.next_part, p_expected_part_offset: assembly.assembly_part_offset,
          p_next_part: next.part, p_next_part_offset: next.inside,
        }, 649)) return 'yield';
      } else if (assembly.verification_offset < assembly.expected_bytes) {
        const info = await storage.identity(VERIFY_EXPORTS, finalPath);
        if (info.bytes !== assembly.expected_bytes || (assembly.object_version && assembly.object_version !== info.version)) throw new VerifyStorageError('changed');
        const at = assembly.verification_offset;
        const next = Math.min(at + VERIFICATION_CHUNK_BYTES, assembly.expected_bytes);
        const segment = await canonicalSegment(fetchParts, async (item, start) => {
          return storage.range(VERIFY_EXPORTS, finalPath, info, start, start + item.object_bytes - 1);
        }, at, assembly.verification_next_part, assembly.verification_part_offset, next - at, deadline);
        if (!segment) return 'yield';
        const hash = restoreHash(at, assembly.verification_state_hex);
        hash.update(segment.bytes);
        const final = next === assembly.expected_bytes;
        const finalDigest = final ? Buffer.from(hash.digest()).toString('hex') : null;
        const state = final ? null : saveHash(hash, next);
        hash.clean();
        const position = segment.position(segment.bytes.length);
        if (!await rpc<boolean>('verify_assembly', {
          ...scope, p_object_version: info.version, p_expected_offset: at, p_next_offset: next,
          p_expected_part: assembly.verification_next_part, p_expected_part_offset: assembly.verification_part_offset,
          p_next_part: position.part, p_next_part_offset: position.inside,
          p_sha256_state_hex: state, p_final_digest: finalDigest,
        }, 649)) return 'yield';
      } else {
        if (!assembly.verified_digest || !assembly.object_version) return 'yield';
        const info = await storage.identity(VERIFY_EXPORTS, finalPath);
        if (info.bytes !== assembly.expected_bytes || info.version !== assembly.object_version) throw new VerifyStorageError('changed');
        return await rpc<boolean>('export_finish', { ...scope, p_digest: assembly.verified_digest, p_bytes: info.bytes }, 649) ? 'complete' : 'yield';
      }
      assembly = await context();
    }
    return 'yield';
  } catch (error) {
    if (error instanceof VerifyStorageError && error.kind === 'changed') {
      return await rpc<boolean>('export_fail', {...scope,...mode}) ? 'failed' : 'yield';
    }
    throw error;
  }
}

export async function runOrphanExportJob(service: SupabaseClient, storage: VerifyStorage, stopAt: number) {
  const rpc = <T,>(name: string, args?: Record<string, unknown>, version: 646 | 649 = 646) => verifyRpc<T>(service, 'worker_' + name, args, version);
  const job = await rpc<OrphanAssembly | null>('claim_orphan_assembly', {}, 649);
  if (!job) return 'idle';
  const deadline = Math.min(stopAt, Date.parse(job.lease_until) - 5000);
  if (job.object_path !== exportPath(job.business_id, job.export_id)) throw new VerifyStorageError('changed');
  const gone = job.provider_locator ? await storage.abortArtifact(job.provider_locator)
    : job.provider_dispatched_at === null || (typeof job.provider_dispatched_at === 'string' && storage.unknownArtifactSessionGone(job.provider_dispatched_at));
  if (!gone || Date.now() >= deadline) return 'cleanup_pending';
  await storage.remove(VERIFY_EXPORTS, job.object_path);
  const partsDeleted = await storage.removeExportParts(job.object_path.replace(/codes\.csv$/, 'parts'), deadline);
  if (!partsDeleted) return 'cleanup_pending';
  return await rpc<boolean>('orphan_assembly_cleanup', {
    p_export_id: job.export_id, p_token: job.lease_token, p_session_gone: true, p_artifact_deleted: true, p_parts_deleted: true,
  }) ? 'cleanup' : 'yield';
}

export async function runOrphanImportJob(service: SupabaseClient, storage: VerifyStorage, stopAt: number) {
  const rpc = <T,>(name: string, args?: Record<string, unknown>) => verifyRpc<T>(service, 'worker_' + name, args, 646);
  const job = await rpc<OrphanImport | null>('claim_orphan_import');
  if (!job) return 'idle';
  const deadline = Math.min(stopAt, Date.parse(job.lease_until) - 5000);
  if (job.source_path !== importPath(job.business_id, job.batch_id)) throw new VerifyStorageError('changed');
  if (!storage.signedImportSessionGone(job.upload_token_valid_until) || Date.now() >= deadline) return 'cleanup_pending';
  await storage.remove(VERIFY_IMPORTS, job.source_path);
  return await rpc<boolean>('orphan_import_cleanup', {
    p_batch_id: job.batch_id, p_token: job.lease_token, p_object_deleted: true,
  }) ? 'cleanup' : 'yield';
}
