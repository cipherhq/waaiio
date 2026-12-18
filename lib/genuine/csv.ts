import { isImportablePromoCode, normalizePromoCode } from '@/lib/promotions/normalize';
import { VERIFY_IMPORTS } from './service';
import type { ObjectIdentity, VerifyStorage } from './storage';

const MAX_RECORD_BYTES = 256;
export const CHUNK_ROWS = 1000;
export interface ImportRow { row: number; code: string | null; reason?: 'invalid_code' | 'invalid_csv' }

/**
 * Read one bounded page from the last committed record boundary. Quoted
 * records and CRLF are scanned as bytes; UTF-8 is decoded only when a
 * complete record is available. A row over limit is consumed without
 * retaining its contents. No record is returned with an uncommitted cursor.
 */
export async function readImportChunk(storage: VerifyStorage, path: string, identity: ObjectIdentity,
  byte: number, offset: number, maxRows = CHUNK_ROWS, deadline = Infinity) {
  const rows: ImportRow[] = [];
  let record: number[] = [];
  let oversized = false, quoted = false, afterQuote = false, malformed = false, pendingCR = false;
  let current = byte;
  let recordEnd = byte;
  let header = byte === 0;
  let headerInvalid = false;
  if (header && identity.bytes >= 3) {
    const bom = await storage.range(VERIFY_IMPORTS, path, identity, 0, 2);
    if (bom.equals(Buffer.from([0xef, 0xbb, 0xbf]))) current = 3;
  }

  const emit = () => {
    let field = '';
    if (!oversized && !malformed && (!quoted || afterQuote)) {
      try { field = new TextDecoder('utf-8', { fatal: true }).decode(Uint8Array.from(record)); }
      catch { malformed = true; }
    }
    if (header) {
      header = false;
      headerInvalid = oversized || malformed || field.trim().toLowerCase() !== 'code';
    } else {
      const normalized = normalizePromoCode(field);
      const reason = oversized || malformed || (quoted && !afterQuote) ? 'invalid_csv'
        : !isImportablePromoCode(normalized) ? 'invalid_code' : undefined;
      rows.push({ row: offset + rows.length + 1, code: reason ? null : normalized, ...(reason ? { reason } : {}) });
    }
    record = []; oversized = false; quoted = false; afterQuote = false; malformed = false;
    recordEnd = current;
  };
  const append = (value: number) => {
    if (record.length < MAX_RECORD_BYTES) record.push(value);
    else oversized = true;
  };

  while (current < identity.bytes && rows.length < maxRows && !headerInvalid) {
    if (Date.now() >= deadline) {
      if (recordEnd > byte) return { rows, nextByte: recordEnd, headerInvalid, eof: false };
      throw new Error('Verify parser retry pending');
    }
    const block = await storage.range(VERIFY_IMPORTS, path, identity, current, Math.min(identity.bytes - 1, current + 256 * 1024 - 1));
    for (const value of block) {
      if (pendingCR) {
        pendingCR = false;
        if (value === 10) {
          current++;
          emit();
          if (rows.length >= maxRows || headerInvalid) break;
          continue;
        }
        // A bare carriage return terminates the previous record. Reprocess
        // this byte as part of the next record on resume.
        emit();
        if (rows.length >= maxRows || headerInvalid) break;
      }
      current++;
      if (quoted && !afterQuote) {
        if (value === 34) afterQuote = true;
        else append(value);
      } else if (quoted && afterQuote && value === 34) {
        append(value); afterQuote = false;
      } else if (value === 13) {
        pendingCR = true;
      } else if (value === 10) {
        emit();
        if (rows.length >= maxRows || headerInvalid) break;
      } else if (quoted && afterQuote) {
        malformed = true;
      } else if (value === 34 && record.length === 0 && !oversized) {
        quoted = true;
      } else {
        if (value === 34 || value === 44) malformed = true;
        append(value);
      }
      if (header && oversized) return { rows, nextByte: recordEnd, headerInvalid:true, eof:false };
    }
  }
  // A quoted record with no closing quote has no reliable later row
  // boundaries. First commit any known earlier records, then report exactly
  // the unclosed record ordinal rather than guessing subsequent rows.
  if (current === identity.bytes && quoted && !afterQuote) {
    if (header) return {rows,nextByte:recordEnd,headerInvalid:true,eof:false};
    if (recordEnd > byte) return {rows,nextByte:recordEnd,headerInvalid:false,eof:false};
    return {rows,nextByte:byte,headerInvalid:false,eof:false,structureInvalidRow:offset+1};
  }
  if (current === identity.bytes && rows.length < maxRows && !headerInvalid && (current > recordEnd || header)) emit();
  return { rows, nextByte: recordEnd, headerInvalid, eof: recordEnd === identity.bytes };
}
