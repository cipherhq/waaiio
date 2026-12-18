import { isImportablePromoCode, normalizePromoCode } from '@/lib/promotions/normalize';
import { VERIFY_IMPORTS } from './service';
import type { ObjectIdentity, VerifyStorage } from './storage';

const MAX_RECORD_BYTES = 256;
const RANGE_BYTES = 256 * 1024;
const DISCARD_STEP_BYTES = 4 * RANGE_BYTES;
export type DiscardMode = 'unquoted' | 'quoted' | 'after_quote' | 'cr';
export interface DiscardProgress {
  recordStart: number;
  expectedOffset: number;
  nextOffset: number;
  expectedState: DiscardMode | null;
  parserState: DiscardMode;
  boundary: boolean;
  terminalStructure: boolean;
}
interface ImportChunk {
  rows: ImportRow[];
  nextByte: number;
  headerInvalid: boolean;
  eof: boolean;
  discard?: DiscardProgress;
}
export const CHUNK_ROWS = 1000;
export interface ImportRow { row: number; code: string | null; reason?: 'invalid_code' | 'invalid_csv' }

/**
 * Read one bounded page from the last committed record boundary. Quoted
 * records and CRLF are scanned as bytes; UTF-8 is decoded only when a
 * complete record is available. A row over limit is consumed without
 * retaining its contents. No record is returned with an uncommitted cursor.
 */
export async function readImportChunk(storage: VerifyStorage, path: string, identity: ObjectIdentity,
  byte: number, offset: number, maxRows = CHUNK_ROWS, deadline = Infinity): Promise<ImportChunk> {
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

  const mode = (): DiscardMode => pendingCR ? 'cr' : quoted ? afterQuote ? 'after_quote' : 'quoted' : 'unquoted';
  function pauseRecord(terminalStructure = false): ImportChunk {
    if (header) return { rows, nextByte: recordEnd, headerInvalid: true, eof: false };
    // Commit a complete preceding page (including a header-only page) first.
    // M648 can start a discard only at the authoritative scan byte.
    if (recordEnd > byte) return { rows, nextByte: recordEnd, headerInvalid: false, eof: false };
    return {
      rows, nextByte: byte, headerInvalid: false, eof: false,
      discard: {
        recordStart: byte, expectedOffset: byte, nextOffset: current, expectedState: null,
        parserState: mode(), boundary: false, terminalStructure,
      },
    };
  }

  while (current < identity.bytes && rows.length < maxRows && !headerInvalid) {
    if (Date.now() >= deadline) {
      if (recordEnd > byte) return { rows, nextByte: recordEnd, headerInvalid, eof: false };
      if ((oversized || malformed) && current>byte) return pauseRecord();
      throw new Error('Verify parser retry pending');
    }
    const block = await storage.range(VERIFY_IMPORTS, path, identity, current, Math.min(identity.bytes - 1, current + RANGE_BYTES - 1));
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
      if (header && (oversized || malformed)) return { rows, nextByte: recordEnd, headerInvalid:true, eof:false };
    }
    // Complete ordinary/short invalid rows within the bounded page as before.
    // Once a bad record spans a range, its finite parser mode is sufficient;
    // persist progress instead of repeatedly rereading a growing prefix.
    if (current < identity.bytes && rows.length < maxRows && (oversized || malformed)) return pauseRecord();
  }
  // A quoted record with no closing quote has no reliable later row
  // boundaries. First commit any known earlier records, then report exactly
  // the unclosed record ordinal rather than guessing subsequent rows.
  if (current === identity.bytes && quoted && !afterQuote) {
    return pauseRecord(true);
  }
  if (current === identity.bytes && rows.length < maxRows && !headerInvalid && (current > recordEnd || header)) emit();
  return { rows, nextByte: recordEnd, headerInvalid, eof: recordEnd === identity.bytes };
}

/**
 * Resume a record already known to be invalid. No field bytes are retained:
 * only the finite CSV mode and exact immutable source byte offset survive.
 * A persisted CR needs at most one next byte to resolve CRLF vs bare CR.
 */
export async function readDiscardChunk(
  storage: VerifyStorage, path: string, identity: ObjectIdentity, recordStart: number,
  offset: number, state: DiscardMode, deadline: number,
): Promise<DiscardProgress | null> {
  if (Date.now() >= deadline) return null;
  let current = offset;
  let mode = state;
  const result = (boundary: boolean, terminalStructure = false): DiscardProgress => ({
    recordStart, expectedOffset: offset, nextOffset: current, expectedState: state,
    parserState: mode, boundary, terminalStructure,
  });
  const end = Math.min(identity.bytes, offset + DISCARD_STEP_BYTES);
  // A known CR is already a record boundary except for a possible following LF.
  if (mode === 'cr') {
    if (current < identity.bytes) {
      const next = await storage.range(VERIFY_IMPORTS, path, identity, current, current);
      if (next[0] === 10) current++;
    }
    return result(true);
  }
  while (current < end && Date.now() < deadline) {
    const block = await storage.range(VERIFY_IMPORTS, path, identity, current, Math.min(end-1, current+RANGE_BYTES-1));
    for (const value of block) {
      if (mode === 'cr') {
        if (value === 10) current++;
        return result(true);
      }
      current++;
      if (mode === 'quoted') {
        if (value === 34) mode = 'after_quote';
      } else if (mode === 'after_quote' && value === 34) {
        mode = 'quoted';
      } else if (value === 13) {
        mode = 'cr';
      } else if (value === 10) {
        return result(true);
      }
      // Already invalid: unquoted quotes/commas and text after a closed
      // quote stay in the same mode. They cannot start a new quoted field.
    }
    if (mode === 'cr') {
      // Resolve immediately at EOF; otherwise checkpoint the consumed CR.
      // The next call is constrained to one separator byte or zero advance.
      if (current === identity.bytes) return result(true);
      return result(false);
    }
  }
  if (current === identity.bytes) return mode === 'quoted' ? result(false,true) : result(true);
  return current > offset ? result(false) : null;
}
